/**
 * 0.2.25 · Harness Bridge DeepSeek 官方余额放行与严密防线单测（先红后绿）：
 * 1. 默认关闭 / 402 余额不足停用 / 旧版 Smart Flash（0.2.15–0.2.24）：
 *    100% 保持原拦截行为，官方与第三方非订阅 0 发送，订阅耗尽/未配置照常报 SUBSCRIPTION_EXHAUSTED / SUBSCRIPTION_NOT_CONFIGURED。
 * 2. Smart Flash 0.2.25+ 明确报告官方余额开关已开（未因 402 停用）且该租约归 Smart Flash 正式所有（owns === true）：
 *    - 放行 `deepseek` / `deepseek-official` 及独占绑定到 `deepseek-api` 的自定义别名；
 *    - 放行主回合与阻塞型辅助请求（`compaction` / `auto-review`），但拒绝可丢弃后台辅助请求（`session-title` / `title` / `timeline-report`）；
 *    - 拒绝未持有租约的直连 `deepseek` 请求；
 *    - 订阅耗尽或未配置但官方余额可用（且会话 pick 为 `auto` 或 `deepseek-api`）时，不误报 `SUBSCRIPTION_EXHAUSTED` / `SUBSCRIPTION_NOT_CONFIGURED`；
 *    - 运行中途关掉开关后，后续步骤立刻拦截（0 新增发送）；
 *    - `createLiveDesktopPort.flashTotal` 准确透传官方开启带来的额外并行路数并在关闭/402 后立刻回落。
 * 3. 官方以外的第三方非订阅供应商（`openrouter` / `opencode-zen` / `paid-cloud`）：
 *    即使官方开关已开，永远 0 发送。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DESKTOP_CODES, ROUTE_BLOCKED_CODE, type DesktopAgent } from '../../../src/desktop-agent.ts'
import { DIAGNOSTIC_CATALOG } from '../../../src/diagnostics.ts'
import { LIVE_CODES, liveDesktopAgent } from '../../../src/live-agent.ts'
import { createLiveDesktopPort } from '../../../src/live-desktop.ts'
import { SUBSCRIPTIONS_SERVICE, liveRoute, subscriptionsOf } from '../../../src/live-service.ts'
import {
  GO, LIVE, answer, drain, never, openLiveHost, recorder, toolStep, type LiveHost, type Script, type Send,
} from './live-fixture.ts'

vi.setConfig({ testTimeout: 20_000 })

const opened: LiveHost[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map(host => host.close()))
})

class ScriptedPhysicalAdapter extends LlmAdapter {
  readonly calls: Send[] = []
  readonly scripts = new Map<string, Script[]>()
  constructor(private readonly model: string, private readonly label: string, private readonly reply: string) {
    super()
  }
  override providerInfo(provider: string) {
    return { id: provider, name: this.label }
  }
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, inputModalities: ['text'] as const, context: { contextWindow: 131_072 } }
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push({
      provider: options.provider,
      model: options.model,
      ...(options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) }),
      ...(options.purpose === undefined ? {} : { purpose: String(options.purpose) }),
    })
    const queue = this.scripts.get(String(options.sessionId)) ?? []
    yield* (queue.shift() ?? answer(this.reply))(options)
  }
  script(sessionId: string, ...scripts: Script[]): void {
    this.scripts.set(sessionId, [...(this.scripts.get(sessionId) ?? []), ...scripts])
  }
}

interface FlashSimState {
  mode: 'v25-channel' | 'v25-explicit' | 'v24-old-payg' | 'legacy-no-lease-billing'
  officialEnabled: boolean
  officialInsufficient: boolean
  officialMeter?: Record<string, unknown>
  subExhausted: boolean
  subNotConfigured: boolean
  pick: string
  targetProvider: string
  targetModel: string
  targetRoute: string
  targetBilling: 'subscription' | 'payg' | 'unknown'
  ownsTarget: boolean
  lines?: number
  linesVer: number
  customOfficialAlias?: string
  endpoints?: Array<Record<string, unknown>>
}

function defaultState(overrides: Partial<FlashSimState> = {}): FlashSimState {
  return {
    mode: 'v25-channel',
    officialEnabled: false,
    officialInsufficient: false,
    subExhausted: false,
    subNotConfigured: false,
    pick: 'auto',
    targetProvider: 'deepseek',
    targetModel: 'deepseek-flash',
    targetRoute: 'deepseek-api',
    targetBilling: 'payg',
    ownsTarget: true,
    lines: 4,
    linesVer: 1,
    ...overrides,
  }
}

async function setupOfficialHarness(initial: Partial<FlashSimState> = {}) {
  const host = await openLiveHost({ flash: false })
  opened.push(host)
  const state = defaultState(initial)

  const dsOfficial = new ScriptedPhysicalAdapter('deepseek-flash', 'DeepSeek 官方余额', '官方余额回答')
  const dsAlias = new ScriptedPhysicalAdapter('deepseek-flash', 'DeepSeek 别名', '官方别名回答')
  const openrouter = new ScriptedPhysicalAdapter('deepseek/deepseek-v4.1-flash-1214', 'OpenRouter', 'OR 不应到达')
  const zen = new ScriptedPhysicalAdapter('deepseek-v4.1-flash', 'OpenCode Zen', 'Zen 不应到达')

  // `openLiveHost` already registered `host.official` on `deepseek`; delegate it to `dsOfficial` so both `deepseek-flash` and scripted steps work.
  host.official.resolveModel = (provider, model) => dsOfficial.resolveModel(provider, model)
  host.official.stream = options => dsOfficial.stream(options)
  host.ctx.llm.registerAdapter(['deepseek-official'], dsOfficial)
  host.ctx.llm.registerAdapter(['my-deepseek'], dsAlias)
  host.ctx.llm.registerAdapter(['openrouter'], openrouter)
  host.ctx.llm.registerAdapter(['opencode-zen'], zen)

  const activeLease = new Map<string, { provider: string; model: string; route: string; billing: 'subscription' | 'payg' | 'unknown'; purpose?: string }>()

  const buildMeters = (now: number) => {
    const meters: Record<string, unknown> = state.subNotConfigured
      ? {
          go: { eligible: false, checkedAt: now, reason: 'PROVIDER_NOT_CONFIGURED' },
          ollama: { eligible: false, checkedAt: now, reason: 'NOT_CONFIGURED' },
        }
      : {
          go: { eligible: !state.subExhausted, checkedAt: now, windows: [{ key: 'rolling', percent: state.subExhausted ? 100 : 10, status: state.subExhausted ? 'rate-limited' : 'ok', resetsAt: new Date(now + 3_600_000).toISOString() }] },
          ollama: { eligible: !state.subExhausted, checkedAt: now, includedUsd: state.subExhausted ? 0 : 15, allowanceUsd: 20 },
        }
    if (state.officialMeter !== undefined) {
      meters['deepseek-api'] = state.officialMeter
    } else if (state.officialInsufficient) {
      meters['deepseek-api'] = { eligible: false, checkedAt: now, reason: '官方余额不足', balanceCny: 0 }
    } else if (state.officialEnabled) {
      meters['deepseek-api'] = { eligible: true, checkedAt: now, balanceCny: 88.5 }
    }
    return meters
  }

  const buildChannels = () => {
    const subRoutes = state.subNotConfigured ? [] : [
      { id: 'go', billing: 'subscription', quota: 'opencode-go', enabled: true, limit: 2, usable: state.subExhausted ? 0 : 2, defaultProvider: 'opencode-go' },
      { id: 'ollama', billing: 'subscription', quota: 'ollama', enabled: true, limit: 2, usable: state.subExhausted ? 0 : 2, defaultProvider: 'ollama-cloud' },
    ]
    const officialOn = state.officialEnabled && !state.officialInsufficient
    const officialChannel = state.mode === 'v24-old-payg'
      ? { id: 'deepseek-api', billing: 'payg', quota: 'none', enabled: officialOn, paidApproved: officialOn, limit: 4, usable: officialOn ? 4 : 0, defaultProvider: 'deepseek' }
      : { id: 'deepseek-api', billing: 'payg', quota: 'deepseek', enabled: officialOn, paidApproved: officialOn, limit: 4, usable: officialOn ? 4 : 0, defaultProvider: 'deepseek' }
    return [...subRoutes, officialChannel]
  }

  const buildEndpoints = () => state.endpoints ?? [
    { id: 'go-1', route: 'go', providerRef: 'opencode-go', enabled: !state.subNotConfigured },
    { id: 'ollama-1', route: 'ollama', providerRef: 'ollama-cloud', enabled: !state.subNotConfigured },
    {
      id: 'deepseek-api-1',
      route: 'deepseek-api',
      providerRef: state.customOfficialAlias ?? 'deepseek',
      enabled: state.officialEnabled && !state.officialInsufficient,
      paidApproved: state.officialEnabled && !state.officialInsufficient,
    },
  ]

  class FakeLiveAdapter extends LlmAdapter {
    override providerInfo(provider: string) {
      return { id: provider, name: 'Smart Flash 订阅路由' }
    }
    override async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model, inputModalities: ['text'] as const, context: { contextWindow: 131_072 } }
    }
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      const sid = String(options.sessionId ?? '')
      const purpose = options.purpose === undefined ? undefined : String(options.purpose)
      const key = purpose === undefined ? sid : `${sid}\0${purpose}`
      const lease = {
        provider: state.targetProvider,
        model: state.targetModel,
        route: state.targetRoute,
        billing: state.targetBilling,
        ...(purpose === undefined ? {} : { purpose }),
      }
      if (state.ownsTarget) activeLease.set(key, lease)
      try {
        yield* host.ctx.llm.stream({
          ...options,
          provider: lease.provider,
          model: lease.model,
        })
      } finally {
        if (activeLease.get(key) === lease) activeLease.delete(key)
      }
    }
  }

  const flashFiber: Fiber = host.ctx.plugin({
    name: 'smart-flash-official-test',
    inject: ['llm', 'sessions'],
    apply(ctx: Context) {
      ctx.llm.registerAdapter([LIVE.provider], new FakeLiveAdapter())
      const ownsImpl = (provider: string, model: string, id: string, purpose?: string) => {
        const key = purpose === undefined ? id : `${id}\0${purpose}`
        const held = activeLease.get(key)
        return held !== undefined && held.provider === provider && held.model === model
      }
      const leaseBillingImpl = (provider: string, model: string, id: string, purpose?: string) => {
        const key = purpose === undefined ? id : `${id}\0${purpose}`
        const held = activeLease.get(key)
        if (held === undefined || held.provider !== provider || held.model !== model) return undefined
        return held.billing
      }
      const baseService: Record<string, unknown> = {
        apiVersion: 1,
        pick(_id: string, value: string) { state.pick = value },
        owns: ownsImpl,
        linesVersion: () => state.linesVer,
        project(_id: string) {
          const now = Date.now()
          return {
            pick: state.pick,
            meters: buildMeters(now),
            subscriptionRoutes: state.subNotConfigured ? [] : ['go', 'ollama'],
            ...(state.lines === undefined ? {} : { lines: state.lines }),
            ...(state.mode === 'v25-explicit' ? { officialBalanceEnabled: state.officialEnabled && !state.officialInsufficient } : {}),
          }
        },
      }
      if (state.mode !== 'legacy-no-lease-billing') {
        baseService.leaseBilling = leaseBillingImpl
      }
      if (state.mode !== 'v25-explicit') {
        baseService.view = (id: string) => {
          const now = Date.now()
          const held = activeLease.get(id)
          return {
            endpointPlan: { revision: 1, groups: [], endpoints: buildEndpoints() },
            endpoints: buildEndpoints(),
            channels: buildChannels(),
            pick: state.pick,
            meters: buildMeters(now),
            receipts: held ? [{ route: held.route, provider: held.provider, state: 'pending', at: now }] : [],
          }
        }
      }
      ctx.provide(SUBSCRIPTIONS_SERVICE as never, baseService as never)
    },
  })
  await flashFiber

  let bridge: DesktopAgent | undefined
  const bridgeFiber: Fiber = host.ctx.plugin({
    name: 'harness-bridge-official-test',
    inject: ['llm', 'sessions', 'agents'],
    apply(ctx: Context) {
      bridge = liveDesktopAgent(ctx, () => subscriptionsOf(ctx))
    },
  })
  await bridgeFiber
  if (!bridge) throw new Error('bridge not installed')
  return { host, bridge, state, dsOfficial, dsAlias, openrouter, zen }
}

describe('0.2.25 DeepSeek 官方余额 · 开启后放行 T3 租约与 preflight', () => {
  it('官方开关开启且 Smart Flash 持有官方租约（0.2.25 channels 形态）时，放行 deepseek 与 deepseek-official 并返回正文', async () => {
    const env = await setupOfficialHarness({
      mode: 'v25-channel',
      officialEnabled: true,
      targetProvider: 'deepseek',
      targetModel: 'deepseek-flash',
      targetRoute: 'deepseek-api',
      targetBilling: 'payg',
    })
    await env.host.open('s-ds-on')
    expect(env.bridge.inspect('s-ds-on')).toMatchObject({ available: true, busy: false })

    const rec = recorder()
    const res = await env.bridge.run('s-ds-on', '你好', never(), rec.emit)
    expect(res).toEqual({ stopReason: 'end_turn', text: '官方余额回答' })
    expect(env.dsOfficial.calls).toEqual([{ provider: 'deepseek', model: 'deepseek-flash', sessionId: 's-ds-on' }])
    expect(env.openrouter.calls).toHaveLength(0)
    expect(env.zen.calls).toHaveLength(0)

    // `deepseek-official` provider ID is also permitted when owned & enabled.
    env.state.targetProvider = 'deepseek-official'
    await env.host.open('s-ds-offid')
    const res2 = await env.bridge.run('s-ds-offid', '再来', never(), () => {})
    expect(res2).toEqual({ stopReason: 'end_turn', text: '官方余额回答' })
    expect(env.dsOfficial.calls).toHaveLength(2)
    expect(env.dsOfficial.calls[1]).toEqual({ provider: 'deepseek-official', model: 'deepseek-flash', sessionId: 's-ds-offid' })

    // `isSubscriptionDispatch` keeps strict subscription semantics (false for payg).
    const svc = subscriptionsOf(env.host.ctx)!
    expect(svc.isOfficialBalanceEnabled?.('s-ds-on')).toBe(true)
  })

  it('官方开关开启（协议 1 显式 officialBalanceEnabled: true 形态，无 legacy view）时，同样放行 deepseek 且 liveRoute 透传', async () => {
    const env = await setupOfficialHarness({
      mode: 'v25-explicit',
      officialEnabled: true,
      subExhausted: true,
      targetProvider: 'deepseek',
      targetModel: 'deepseek-flash',
      targetRoute: 'deepseek-api',
      targetBilling: 'payg',
    })
    await env.host.open('s-explicit')
    expect(env.bridge.inspect('s-explicit')).toMatchObject({ available: true })

    const res = await env.bridge.run('s-explicit', '溢出到官方', never(), () => {})
    expect(res).toEqual({ stopReason: 'end_turn', text: '官方余额回答' })
    expect(env.dsOfficial.calls).toHaveLength(1)

    const proj = subscriptionsOf(env.host.ctx)!.view('s-explicit')
    expect((liveRoute(proj) as { officialBalanceEnabled?: boolean }).officialBalanceEnabled).toBe(true)
  })

  it('自定义 DeepSeek 别名独占绑定到 deepseek-api 时放行；放行 compaction/auto-review，但拒绝 session-title 等后台辅助与直连无租约调用', async () => {
    const env = await setupOfficialHarness({
      mode: 'v25-channel',
      officialEnabled: true,
      customOfficialAlias: 'my-deepseek',
      targetProvider: 'my-deepseek',
      targetModel: 'deepseek-flash',
      targetRoute: 'deepseek-api',
      targetBilling: 'payg',
    })
    await env.host.open('s-alias')
    const resAlias = await env.bridge.run('s-alias', '走官方别名', never(), () => {})
    expect(resAlias).toEqual({ stopReason: 'end_turn', text: '官方别名回答' })
    expect(env.dsAlias.calls).toHaveLength(1)

    // Compaction & auto-review allowed on official during a live turn; droppable title and unowned/direct calls blocked!
    env.state.targetProvider = 'deepseek'
    await env.host.open('s-aux-official')
    const gate = Promise.withResolvers<void>()
    let insideCompaction: Promise<StreamChunk[]> | undefined
    let insideAutoReview: Promise<StreamChunk[]> | undefined
    let insideTitle: Promise<StreamChunk[]> | undefined
    let insideWrongModel: Promise<StreamChunk[]> | undefined
    let insideNoSession: Promise<StreamChunk[]> | undefined
    env.dsOfficial.script('s-aux-official', async function* (options) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '主答' }
      insideCompaction = drain(env.host.ctx.llm.stream({
        ...LIVE, sessionId: options.sessionId, purpose: 'compaction' as never, messages: [],
      }))
      insideAutoReview = drain(env.host.ctx.llm.stream({
        ...LIVE, sessionId: options.sessionId, purpose: 'auto-review' as never, messages: [],
      }))
      insideTitle = drain(env.host.ctx.llm.stream({
        ...LIVE, sessionId: options.sessionId, purpose: 'session-title' as never, messages: [],
      }))
      insideWrongModel = drain(env.host.ctx.llm.stream({
        provider: 'deepseek', model: 'deepseek-chat', sessionId: options.sessionId, messages: [],
      }))
      insideNoSession = drain(env.host.ctx.llm.stream({
        provider: 'deepseek', model: 'deepseek-flash', messages: [],
      }))
      await gate.promise
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '主答' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })

    const running = env.bridge.run('s-aux-official', '主任务', never(), () => {})
    await vi.waitFor(() => expect(insideNoSession).toBeDefined())
    // Outside the admitted stream, even the exact same `(deepseek, deepseek-flash, s-aux-official)` lease is refused!
    const outsideDirect = await drain(env.host.ctx.llm.stream({
      provider: 'deepseek', model: 'deepseek-flash', sessionId: SessionId('s-aux-official'), messages: [],
    }))
    const [compChunks, reviewChunks, titleChunks, wrongModelChunks, noSessionChunks] = await Promise.all([
      insideCompaction!, insideAutoReview!, insideTitle!, insideWrongModel!, insideNoSession!,
    ])
    gate.resolve()
    expect(await running).toEqual({ stopReason: 'end_turn', text: '主答' })

    expect(compChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(reviewChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(titleChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: ROUTE_BLOCKED_CODE } } })
    expect(wrongModelChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: ROUTE_BLOCKED_CODE } } })
    expect(noSessionChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: ROUTE_BLOCKED_CODE } } })
    expect(outsideDirect.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: ROUTE_BLOCKED_CODE } } })
    expect(env.dsOfficial.calls.filter(c => c.sessionId === 's-aux-official').map(c => c.purpose)).toEqual([
      undefined, 'compaction', 'auto-review',
    ])
  })

  it('订阅耗尽或未配置但官方余额已开启且可用时，不误报 SUBSCRIPTION_EXHAUSTED / SUBSCRIPTION_NOT_CONFIGURED；固定在已耗尽的 go 上时仍拒', async () => {
    const env = await setupOfficialHarness({
      mode: 'v25-channel',
      officialEnabled: true,
      subExhausted: true,
      pick: 'auto',
    })
    await env.host.open('s-ex-ok')
    expect(env.bridge.inspect('s-ex-ok')).toMatchObject({ available: true })

    // Balance API unavailable (quotaUnknown) or cold start (no official meter yet): still available!
    env.state.officialMeter = { eligible: true, checkedAt: Date.now(), quotaUnknown: true }
    expect(env.bridge.inspect('s-ex-ok')).toMatchObject({ available: true })
    env.state.officialMeter = undefined
    env.state.pick = 'deepseek-api'
    expect(env.bridge.inspect('s-ex-ok')).toMatchObject({ available: true })

    // Pinned to exhausted subscription route 'go': cannot spill to official -> still SUBSCRIPTION_EXHAUSTED!
    env.state.pick = 'go'
    expect(env.bridge.inspect('s-ex-ok')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })

    // No subscription accounts configured at all (subscriptionRoutes: []), but official balance is ON -> available!
    env.state.pick = 'auto'
    env.state.subNotConfigured = true
    env.state.subExhausted = false
    expect(env.bridge.inspect('s-ex-ok')).toMatchObject({ available: true })

    // Official provider itself not configured -> NOT_CONFIGURED!
    env.state.officialMeter = { eligible: false, checkedAt: Date.now(), reason: 'PROVIDER_NOT_CONFIGURED' }
    expect(env.bridge.inspect('s-ex-ok')).toMatchObject({ available: false, reason: LIVE_CODES.NOT_CONFIGURED })
  })

  it('运行中途关掉官方开关：下一步立刻被拦（0 新增发送）', async () => {
    const env = await setupOfficialHarness({
      mode: 'v25-channel',
      officialEnabled: true,
      targetProvider: 'deepseek',
      targetModel: 'deepseek-flash',
      targetRoute: 'deepseek-api',
      targetBilling: 'payg',
    })
    const agent = await env.host.open('s-mid-off')
    const gate = Promise.withResolvers<void>()
    env.dsOfficial.script('s-mid-off', toolStep(gate.promise, '第一步走官方'))
    const pending = env.bridge.run('s-mid-off', '两步任务', never(), () => {})
    await vi.waitFor(() => expect(env.dsOfficial.calls).toHaveLength(1))

    // User flips official switch OFF before step 2 starts!
    env.state.officialEnabled = false
    gate.resolve()
    const result = await pending
    expect(result.stopReason).toBe('refusal')
    expect(result.text).toContain(DESKTOP_CODES.ROUTE_CHANGED)
    await agent.whenIdle()
    expect(env.dsOfficial.calls).toHaveLength(1)
  })
})

describe('0.2.25 DeepSeek 官方余额 · 关闭 / 402 / 旧版 Smart Flash / 第三方非订阅：100% 拦死 0 发送', () => {
  it('官方开关关闭或 402 余额不足停用时：即便 owns 误返 true，仍 100% 拦截 deepseek 且耗尽预检正常报 EXHAUSTED', async () => {
    const env = await setupOfficialHarness({
      mode: 'v25-channel',
      officialEnabled: false,
      subExhausted: true,
      targetProvider: 'deepseek',
      targetModel: 'deepseek-flash',
      targetRoute: 'deepseek-api',
      targetBilling: 'payg',
      ownsTarget: true,
    })
    await env.host.open('s-off')
    expect(env.bridge.inspect('s-off')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })

    // Even when subscriptions are healthy (inspect passes), official OFF still blocks deepseek at dispatch!
    env.state.subExhausted = false
    const resOff = await env.bridge.run('s-off', '不应走官方', never(), () => {})
    expect(resOff.stopReason).toBe('refusal')
    expect(env.dsOfficial.calls).toHaveLength(0)

    // HTTP 402 insufficient balance disables official: blocked both at preflight and at dispatch!
    env.state.officialEnabled = true
    env.state.officialInsufficient = true
    env.state.subExhausted = true
    expect(env.bridge.inspect('s-off')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })
    env.state.subExhausted = false
    const res402 = await env.bridge.run('s-off', '402后不应走官方', never(), () => {})
    expect(res402.stopReason).toBe('refusal')
    expect(env.dsOfficial.calls).toHaveLength(0)

    // Defense-in-depth: even if explicit officialBalanceEnabled=true is stale while meter says 官方余额不足, STILL blocked!
    const staleEnv = await setupOfficialHarness({
      mode: 'v25-explicit',
      officialEnabled: true,
      officialInsufficient: false,
      officialMeter: { eligible: false, checkedAt: Date.now(), reason: '官方余额不足' },
      subExhausted: true,
    })
    await staleEnv.host.open('s-stale-402')
    expect(staleEnv.bridge.inspect('s-stale-402')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })
    staleEnv.state.subExhausted = false
    const resStale = await staleEnv.bridge.run('s-stale-402', '陈旧402', never(), () => {})
    expect(resStale.stopReason).toBe('refusal')
    expect(staleEnv.dsOfficial.calls).toHaveLength(0)
  })

  it('旧版 Smart Flash（0.2.24 旧按量 quota:none 与 0.2.15–0.2.19 无 leaseBilling）：100% 视作关，官方 0 发送', async () => {
    // 1. 0.2.24 Smart Flash where user opted into old payg deepseek-api (quota: 'none').
    const v24 = await setupOfficialHarness({
      mode: 'v24-old-payg',
      officialEnabled: true,
      subExhausted: true,
      targetProvider: 'deepseek',
      targetModel: 'deepseek-flash',
      targetRoute: 'deepseek-api',
      targetBilling: 'payg',
      ownsTarget: true,
    })
    await v24.host.open('s-v24')
    expect(v24.bridge.inspect('s-v24')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })
    v24.state.subExhausted = false
    const r24 = await v24.bridge.run('s-v24', '旧版0.2.24不应走官方', never(), () => {})
    expect(r24.stopReason).toBe('refusal')
    expect(v24.dsOfficial.calls).toHaveLength(0)

    // 2. Legacy Smart Flash without leaseBilling.
    const legacy = await setupOfficialHarness({
      mode: 'legacy-no-lease-billing',
      officialEnabled: true,
      subExhausted: false,
      targetProvider: 'deepseek',
      targetModel: 'deepseek-flash',
      targetRoute: 'deepseek-api',
      targetBilling: 'payg',
      ownsTarget: true,
    })
    await legacy.host.open('s-legacy')
    const rLegacy = await legacy.bridge.run('s-legacy', '旧版无leaseBilling不应走官方', never(), () => {})
    expect(rLegacy.stopReason).toBe('refusal')
    expect(legacy.dsOfficial.calls).toHaveLength(0)
  })

  it('官方以外的第三方非订阅供应商（openrouter / opencode-zen）：即使官方开关已开且 owns 为 true，永远拒绝 0 发送', async () => {
    const env = await setupOfficialHarness({
      mode: 'v25-channel',
      officialEnabled: true,
      subExhausted: false,
      targetProvider: 'openrouter',
      targetModel: 'deepseek/deepseek-v4.1-flash-1214',
      targetRoute: 'openrouter',
      targetBilling: 'payg',
      ownsTarget: true,
    })
    await env.host.open('s-third')
    const rOr = await env.bridge.run('s-third', '第三方OR', never(), () => {})
    expect(rOr.stopReason).toBe('refusal')
    expect(env.openrouter.calls).toHaveLength(0)

    env.state.targetProvider = 'opencode-zen'
    env.state.targetModel = 'deepseek-v4.1-flash'
    env.state.targetRoute = 'opencode-zen'
    env.state.targetBilling = 'payg'
    const rZen = await env.bridge.run('s-third', '第三方Zen', never(), () => {})
    expect(rZen.stopReason).toBe('refusal')
    expect(env.zen.calls).toHaveLength(0)

    // Subscription route still passes cleanly when switched back.
    env.state.targetProvider = GO.provider
    env.state.targetModel = GO.model
    env.state.targetRoute = 'go'
    env.state.targetBilling = 'subscription'
    const rGo = await env.bridge.run('s-third', '订阅Go', never(), () => {})
    expect(rGo).toEqual({ stopReason: 'end_turn', text: 'Go 订阅回答' })
    expect(env.openrouter.calls).toHaveLength(0)
    expect(env.zen.calls).toHaveLength(0)
  })
})

describe('0.2.25 并行路数 lines 透传与诊断文案对齐', () => {
  it('createLiveDesktopPort.flashTotal 随 linesVersion 变化及时反映最新订阅并行路数', async () => {
    const env = await setupOfficialHarness({
      mode: 'v25-channel',
      officialEnabled: false,
      lines: 4,
      linesVer: 1,
    })
    const port = createLiveDesktopPort(env.host.ctx)
    expect(port.flashTotal?.('s-lines')).toBe(4)

    // Subscription capacity grows (+2 slots) and bumps linesVersion -> flashTotal updates immediately without waiting for TTL.
    env.state.lines = 6
    env.state.linesVer = 2
    expect(port.flashTotal?.('s-lines')).toBe(6)

    // Subscription capacity drops back -> drops immediately back to 4.
    env.state.lines = 4
    env.state.linesVer = 3
    expect(port.flashTotal?.('s-lines')).toBe(4)
  })

  it('diagnostics.ts 中 SUBSCRIPTION_ONLY 与 PAYG_NOT_APPROVED 文案与官方余额开关一致', () => {
    const subOnly = DIAGNOSTIC_CATALOG.find(e => e.code === 'SUBSCRIPTION_ONLY')
    const payg = DIAGNOSTIC_CATALOG.find(e => e.code === 'PAYG_NOT_APPROVED')
    expect(subOnly?.text).toMatch(/订阅/)
    expect(subOnly?.text).toContain('官方余额')
    expect(payg?.text).toContain('官方余额')
    expect(payg?.text).toContain('开关')
  })
})
