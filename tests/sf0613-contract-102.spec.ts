/**
 * 0.4.102 · Smart Flash 0.6.12/0.6.13 跨仓契约升级（先红后绿）：
 * 1. BUG-09：LIVE_EFFORTS 对齐 Smart Flash 7 档推理强度（off/minimal/low/medium/high/xhigh/max），非法强度 turbo 仍拒收；
 * 2. BUG-02：跨仓 officialBalanceServesT3?: boolean 契约（INV-04.3），false 时拒收不挂等、不报假扣费提示，undefined 时保持旧版兼容；
 * 3. BUG-10a：meterResetAt 在 mode='exhausted' 且存在 100% 阻断窗口时不被 92% ok 月窗口拖到 25 天后，保留旧版保护线回退；
 * 4. BUG-10b：Smart Flash 可选非阻塞 refresh?(): void 与 { kind: 'read', refresh: true }，默认 read/project 零副作用；
 * 5. 前向兼容 accounts[].endpointIds?: string[] 清洗透传 + formatEndpointName() + routeLine() 友好展示。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { DesktopClient } from '../src/desktop-client.ts'
import { createDesktopHealth, diagnose, NEXT } from '../src/health-report.ts'
import { LIVE_CODES, liveDesktopAgent } from '../src/live-agent.ts'
import { createLiveDesktopPort, installLiveDesktop } from '../src/live-desktop.ts'
import { liveRoute, SUBSCRIPTIONS_SERVICE, subscriptionsOf } from '../src/live-service.ts'
import { parseAction } from '../src/client/remote.ts'
import * as panelMeters from '../src/client/panel-meters.ts'
import { JobStore } from '../src/store.ts'
import { LIVE, never, openLiveHost, type LiveHost } from './r6/agent/live-fixture.ts'

vi.setConfig({ testTimeout: 30_000 })

const T0 = Date.UTC(2026, 11, 27, 12, 0, 0)
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) {
    try { await cleanups.pop()?.() } catch { /* ignore */ }
  }
})

// ---------------------------------------------------------------------------
// 1. BUG-09: LIVE_EFFORTS 7 档推理强度对齐
// ---------------------------------------------------------------------------
describe('BUG-09 · LIVE_EFFORTS 对齐 Smart Flash 7 档推理强度', () => {
  it('放行 off/minimal/low/medium/high/xhigh/max 全部 7 档并拒收非法强度 turbo', async () => {
    const host: LiveHost = await openLiveHost()
    cleanups.push(() => host.close())
    let bridge: ReturnType<typeof liveDesktopAgent> | undefined
    const fiber: Fiber = host.ctx.plugin({
      name: 'harness-bridge-efforts-102',
      inject: ['llm', 'sessions', 'agents'],
      apply(ctx: Context) { bridge = liveDesktopAgent(ctx, () => subscriptionsOf(ctx)) },
    })
    await fiber
    cleanups.push(() => fiber.dispose())

    const allSeven = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
    host.go.levels = [...allSeven]
    for (const level of allSeven) {
      const sid = `s-eff-${level}`
      await host.open(sid, { ...LIVE, reasoningEffort: level })
      expect(bridge!.inspect(sid), `level=${level}`).toMatchObject({ available: true, busy: false, ...LIVE })
      expect(await bridge!.run(sid, '你好', never(), () => {}), `run level=${level}`).toEqual({
        stopReason: 'end_turn',
        text: 'Go 订阅回答',
      })
    }
    expect(host.go.efforts).toEqual([...allSeven])

    const bad = await host.open('s-eff-turbo', { ...LIVE, reasoningEffort: 'turbo' })
    expect(bridge!.inspect('s-eff-turbo')).toMatchObject({ available: false, ...LIVE, reason: LIVE_CODES.EFFORT })
    expect(await bridge!.run('s-eff-turbo', '你好', never(), () => {})).toMatchObject({ stopReason: 'refusal' })
    expect(bad.inbox.nextTurn).toHaveLength(0)
    expect(host.go.sendsFor('s-eff-turbo')).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 2. BUG-02: officialBalanceServesT3?: boolean 跨仓契约
// ---------------------------------------------------------------------------
describe('BUG-02 · officialBalanceServesT3 跨仓契约（INV-04.3）', () => {
  it('liveRoute 与 subscriptionsOf.view 仅在显式布尔时透传 officialBalanceServesT3', () => {
    const base = { apiVersion: 1, pick: 'auto', meters: {}, officialBalanceEnabled: true }
    expect((liveRoute({ ...base, officialBalanceServesT3: false }) as Record<string, unknown>).officialBalanceServesT3).toBe(false)
    expect((liveRoute({ ...base, officialBalanceServesT3: true }) as Record<string, unknown>).officialBalanceServesT3).toBe(true)
    expect(liveRoute(base)).not.toHaveProperty('officialBalanceServesT3')
    expect(liveRoute({ ...base, officialBalanceServesT3: 'false' })).not.toHaveProperty('officialBalanceServesT3')
    expect(liveRoute({ ...base, officialBalanceServesT3: 0 })).not.toHaveProperty('officialBalanceServesT3')

    const rawService = {
      apiVersion: 1,
      project: () => ({ pick: 'auto', meters: {}, officialBalanceEnabled: true, officialBalanceServesT3: false }),
      pick: () => {},
      owns: () => false,
      officialBalanceEnabled: () => true,
    }
    const wrapped = subscriptionsOf({ get: () => rawService } as unknown as Context)!
    expect((wrapped.view('s1') as Record<string, unknown>).officialBalanceServesT3).toBe(false)
    expect(wrapped.isOfficialBalanceEnabled?.('s1')).toBe(false)
  })

  it('officialBalanceServesT3: false 时，即使 officialBalanceEnabled: true，订阅耗尽或未配置也立即拒收（0 发送）', async () => {
    const host = await openLiveHost()
    cleanups.push(() => host.close())
    await host.open('s-inv043')
    const now = Date.now()

    let payload: Record<string, unknown> = {
      apiVersion: 1,
      pick: 'auto',
      subscriptionRoutes: ['go', 'ollama'],
      officialBalanceEnabled: true,
      officialBalanceServesT3: false,
      meters: {
        go: { eligible: false, checkedAt: now, windows: [{ key: 'rolling', percent: 100, status: 'limited', resetsAt: new Date(now + HOUR).toISOString() }] },
        ollama: { eligible: false, checkedAt: now, includedUsd: 0, allowanceUsd: 20 },
        'deepseek-api': { eligible: true, checkedAt: now, quotaUnknown: true },
      },
    }
    const stub = {
      apiVersion: 1 as const,
      view: () => payload,
      pick: () => {},
      owns: () => false,
      isOfficialBalanceEnabled: () => true,
    }
    const agent = liveDesktopAgent(host.ctx, () => stub as never)

    // 1. 订阅耗尽 + officialBalanceServesT3: false -> 立即拒收 SUBSCRIPTION_EXHAUSTED
    expect(agent.inspect('s-inv043')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })
    const rEx = await agent.run('s-inv043', '不应白发', never(), () => {})
    expect(rEx).toMatchObject({ stopReason: 'refusal' })
    expect(rEx.text).toContain(LIVE_CODES.EXHAUSTED)
    expect(host.sends()).toHaveLength(0)

    // 2. 订阅未配置 + officialBalanceServesT3: false -> 立即拒收 SUBSCRIPTION_NOT_CONFIGURED
    payload = {
      ...payload,
      subscriptionRoutes: [],
      meters: {
        go: { eligible: false, checkedAt: now, reason: 'NOT_CONFIGURED' },
        'deepseek-api': { eligible: true, checkedAt: now, quotaUnknown: true },
      },
    }
    expect(agent.inspect('s-inv043')).toMatchObject({ available: false, reason: LIVE_CODES.NOT_CONFIGURED })
    const rNc = await agent.run('s-inv043', '不应白发', never(), () => {})
    expect(rNc).toMatchObject({ stopReason: 'refusal' })
    expect(rNc.text).toContain(LIVE_CODES.NOT_CONFIGURED)
    expect(host.sends()).toHaveLength(0)

    // 3. 兼容旧版 Smart Flash（未提供 officialBalanceServesT3）-> 保持原放行行为
    const { officialBalanceServesT3: _omit, ...legacyPayload } = payload
    payload = legacyPayload
    expect(agent.inspect('s-inv043')).toMatchObject({ available: true })
  })

  it('linesDown 与 health-report 在 officialBalanceServesT3: false 时不误切「走官方余额 · 会扣费」也不拼接扣费下一步', () => {
    const exhaustedRoute = {
      simulation: false as const,
      protocol: 1 as const,
      mode: 'auto',
      subscriptionRoutes: ['go'],
      officialBalanceEnabled: true,
      meters: {
        go: {
          eligible: false,
          checkedAt: T0 - 5_000,
          windows: [{ key: 'rolling', percent: 100, status: 'limited', resetsAt: new Date(T0 + 30 * MIN).toISOString() }],
        },
      },
    }

    // 0.6.13+ officialBalanceServesT3: false -> 保持真实订阅已用完状态
    const downFalse = panelMeters.linesDown({
      simulation: false,
      available: true,
      route: { ...exhaustedRoute, officialBalanceServesT3: false },
    }, T0)
    expect(downFalse?.kind).toBe('exhausted')
    expect(downFalse?.label).toContain('已用完')
    expect(downFalse?.label).not.toContain('官方余额')

    // 旧版（省略 officialBalanceServesT3）-> 保持兼容
    const downLegacy = panelMeters.linesDown({
      simulation: false,
      available: true,
      route: exhaustedRoute,
    }, T0)
    expect(downLegacy).toMatchObject({ kind: 'official', label: '走官方余额 · 会扣费' })

    // health-report.ts: officialBalanceServesT3: false 时不拼 NEXT.officialBalance
    const hostEv = { status: 'loaded' as const, source: 'bridge' as const, version: '0.4.102', flashAvailable: true }
    const baseReply = {
      simulation: false, mode: 'subscription', target: 'desktop', ready: true, write: true,
      flashAvailable: true, bridgeVersion: '0.4.102', canSendNow: true, officialBalance: true,
    }
    const diagFalse = diagnose({ host: hostEv, probe: { ok: true, reply: { ...baseReply, officialBalanceServesT3: false } } })
    expect(diagFalse.state).toBe('ready')
    expect(diagFalse.next).not.toContain(NEXT.officialBalance)

    const diagLegacy = diagnose({ host: hostEv, probe: { ok: true, reply: baseReply } })
    expect(diagLegacy.next).toContain(NEXT.officialBalance)
  })

  it('desktop + live-desktop 端到端透传 officialBalanceServesT3: false，面板快照保留且 health 不报扣费提示', async () => {
    const host = await openLiveHost({ panel: true })
    const db = new JobStore(':memory:')
    cleanups.push(async () => { await host.close(); db.close() })

    const original = Symbol.for('cordis.original')
    type Svc = { project(id: string): Record<string, unknown>; officialBalanceEnabled?: () => boolean }
    const proxy = host.ctx.get(SUBSCRIPTIONS_SERVICE as never) as unknown as Svc & { [original]?: Svc }
    const svc = proxy[original] ?? proxy
    const origProject = svc.project.bind(svc)
    svc.officialBalanceEnabled = () => true
    const spy = vi.spyOn(svc, 'project').mockImplementation(id => ({
      ...origProject(id),
      officialBalanceEnabled: true,
      officialBalanceServesT3: false,
    }))
    cleanups.push(() => spy.mockRestore())

    let installed!: ReturnType<typeof installLiveDesktop>
    await host.ctx.plugin({
      name: 'hb-live-inv043-e2e',
      inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
      apply(ctx: Context) { installed = installLiveDesktop(ctx, db) },
    })
    await host.open('s-e2e-inv043')
    const enabled = await installed.control('s-e2e-inv043', { kind: 'enable', alias: 'inv043' })
    expect((enabled.route as Record<string, unknown> | undefined)?.officialBalanceEnabled).toBe(true)
    expect((enabled.route as Record<string, unknown> | undefined)?.officialBalanceServesT3).toBe(false)

    const client = new DesktopClient('subscription')
    cleanups.push(() => client.close())
    await client.handle({ kind: 'pair', alias: enabled.alias })
    let pid = ''
    await vi.waitFor(async () => {
      pid = (await installed.control('s-e2e-inv043', { kind: 'read' })).pending?.id ?? ''
      expect(pid).not.toBe('')
    }, { timeout: 5_000 })
    await installed.control('s-e2e-inv043', { kind: 'pair', id: pid, accept: true, allowSend: true })
    await vi.waitFor(async () => {
      expect((await client.handle({ kind: 'connection' }) as { paired: boolean }).paired).toBe(true)
    }, { timeout: 5_000 })

    const healthFn = createDesktopHealth(client, { home: () => host.work })
    const h = await healthFn() as { officialBalance?: boolean; officialBalanceServesT3?: boolean; diagnostics: { next: string } }
    expect(h.officialBalance).toBeUndefined()
    expect(h.officialBalanceServesT3).toBe(false)
    expect(h.diagnostics.next).not.toContain(NEXT.officialBalance)
  })
})

// ---------------------------------------------------------------------------
// 3. BUG-10a: meterResetAt 优先 100% 阻断窗口
// ---------------------------------------------------------------------------
describe('BUG-10a · meterResetAt 优先 100% 阻断窗口而不被 92% 月窗口拉到 25 天后', () => {
  it('rolling=100% (+20m) 且 monthly=92% ok (+25d) 时返回 +20m 而非 +25d', () => {
    const t20m = T0 + 20 * MIN
    const t25d = T0 + 25 * DAY
    const meter = {
      eligible: false,
      checkedAt: T0 - 3_000,
      windows: [
        { key: 'rolling', percent: 100, status: 'limited', resetsAt: new Date(t20m).toISOString() },
        { key: 'monthly', percent: 92, status: 'ok', resetsAt: new Date(t25d).toISOString() },
      ],
    }
    expect(panelMeters.meterResetAt(meter, T0, 'exhausted')).toBe(t20m)

    // 省略 status 字段（undefined）且 monthly=92% 时同样不被拉到 25 天后
    const noStatusMeter = {
      eligible: false,
      checkedAt: T0 - 3_000,
      windows: [
        { key: 'rolling', percent: 100, resetsAt: new Date(t20m).toISOString() },
        { key: 'monthly', percent: 92, resetsAt: new Date(t25d).toISOString() },
      ],
    }
    expect(panelMeters.meterResetAt(noStatusMeter, T0, 'exhausted')).toBe(t20m)

    // used 比例写法（used >= 1）同样生效
    const usedRatioMeter = {
      eligible: false,
      checkedAt: T0 - 3_000,
      windows: [
        { label: '5h', used: 1, status: 'ok', resetsAt: new Date(t20m).toISOString() },
        { label: 'month', used: 0.92, status: 'ok', resetsAt: new Date(t25d).toISOString() },
      ],
    }
    expect(panelMeters.meterResetAt(usedRatioMeter, T0, 'exhausted')).toBe(t20m)

    // 两个 100% 窗口（+20m 和 +2d）+ 一个 92% ok 月窗口（+25d）-> 取两个 100% 的最大者 +2d
    const t2d = T0 + 2 * DAY
    const twoFull = {
      eligible: false,
      checkedAt: T0 - 3_000,
      windows: [
        { key: 'rolling', percent: 100, status: 'limited', resetsAt: new Date(t20m).toISOString() },
        { key: 'weekly', percent: 100, status: 'limited', resetsAt: new Date(t2d).toISOString() },
        { key: 'monthly', percent: 92, status: 'ok', resetsAt: new Date(t25d).toISOString() },
      ],
    }
    expect(panelMeters.meterResetAt(twoFull, T0, 'exhausted')).toBe(t2d)

    // meterModel 生成的恢复文案应为约 HH:MM 恢复，不含月日日期
    const model = panelMeters.meterModel('go', meter, true, T0)
    expect(model.status?.text).toMatch(/^已用完 · 约 \d\d:\d\d 恢复$/)
  })

  it('无任何 100% 窗口时（旧版 90–99% 保护线）仍回退到 GO_BLOCK_PERCENT 判定', () => {
    const t1h = T0 + HOUR
    const t20d = T0 + 20 * DAY
    const protectionMeter = {
      eligible: false,
      checkedAt: T0 - 3_000,
      windows: [
        { key: 'rolling', percent: 95, status: 'ok', resetsAt: new Date(t1h).toISOString() },
        { key: 'monthly', percent: 40, status: 'ok', resetsAt: new Date(t20d).toISOString() },
      ],
    }
    expect(panelMeters.meterResetAt(protectionMeter, T0, 'exhausted')).toBe(t1h)
    expect(panelMeters.meterModel('go', protectionMeter, true, T0).status?.text).toMatch(/^到保护线 · 约 \d\d:\d\d 恢复$/)
  })
})

// ---------------------------------------------------------------------------
// 4. BUG-10b: 可选非阻塞 refresh?(): void 与 { kind: 'read', refresh: true }
// ---------------------------------------------------------------------------
describe('BUG-10b · 可选非阻塞 refresh?(): void 与手动刷新零副作用隔离', () => {
  it('parseAction 支持 { kind: "read", refresh?: boolean } 且保持默认 read 键集不变', () => {
    const plain = parseAction({ kind: 'read' })
    expect(plain).toEqual({ kind: 'read' })
    expect(Object.keys(plain)).toEqual(['kind'])

    expect(parseAction({ kind: 'read', refresh: true })).toEqual({ kind: 'read', refresh: true })
    expect(parseAction({ kind: 'read', refresh: false })).toEqual({ kind: 'read', refresh: false })
    expect(() => parseAction({ kind: 'read', refresh: 'yes' })).toThrow(/boolean refresh/)
  })

  it('仅 { kind: "read", refresh: true } 触发 service.refresh?.()，普通 read/project/snapshot 零副作用，且异常/异步不阻塞', async () => {
    const host = await openLiveHost({ panel: true })
    const db = new JobStore(':memory:')
    cleanups.push(async () => { await host.close(); db.close() })

    const original = Symbol.for('cordis.original')
    type Svc = { project(id: string): Record<string, unknown>; refresh?: () => unknown }
    const proxy = host.ctx.get(SUBSCRIPTIONS_SERVICE as never) as unknown as Svc & { [original]?: Svc }
    const svc = proxy[original] ?? proxy
    const origProject = svc.project.bind(svc)
    let refreshed = 0
    let failMode: 'none' | 'throw' | 'reject' = 'none'
    svc.refresh = () => {
      refreshed++
      if (failMode === 'throw') throw new Error('refresh boom')
      if (failMode === 'reject') return Promise.reject(new Error('async boom'))
      return undefined
    }
    const spy = vi.spyOn(svc, 'project').mockImplementation(id => ({
      ...origProject(id),
      meters: {
        go: { eligible: true, checkedAt: T0 + refreshed * 1000, windows: [{ key: 'rolling', percent: refreshed > 0 ? 15 : 80, status: 'ok' }] },
      },
    }))
    cleanups.push(() => spy.mockRestore())

    let installed!: ReturnType<typeof installLiveDesktop>
    await host.ctx.plugin({
      name: 'hb-live-refresh-102',
      inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
      apply(ctx: Context) { installed = installLiveDesktop(ctx, db) },
    })
    await host.open('s-refresh')
    await installed.control('s-refresh', { kind: 'enable', alias: 'ref-test' })

    // 常规 read、refresh:false 与 port.snapshot 绝不触发 service.refresh
    const v0 = await installed.control('s-refresh', { kind: 'read' })
    await installed.control('s-refresh', { kind: 'read', refresh: false })
    const port = createLiveDesktopPort(host.ctx)
    await port.snapshot('s-refresh')
    expect(refreshed).toBe(0)
    expect(((v0.route?.meters as Record<string, { windows?: Array<{ percent: number }> }> | undefined)?.go?.windows?.[0]?.percent)).toBe(80)

    // 显式手动刷新 { kind: 'read', refresh: true } 先触发 refresh 再读快照
    const v1 = await installed.control('s-refresh', { kind: 'read', refresh: true })
    expect(refreshed).toBe(1)
    expect(((v1.route?.meters as Record<string, { windows?: Array<{ percent: number }> }> | undefined)?.go?.windows?.[0]?.percent)).toBe(15)

    // service.refresh 抛同步错或返回 rejected Promise 时，均安全吞掉不阻塞/不搞崩面板读
    failMode = 'throw'
    const v2 = await installed.control('s-refresh', { kind: 'read', refresh: true })
    expect(refreshed).toBe(2)
    expect(v2.sessionId).toBe('s-refresh')

    failMode = 'reject'
    const v3 = await installed.control('s-refresh', { kind: 'read', refresh: true })
    expect(refreshed).toBe(3)
    expect(v3.sessionId).toBe('s-refresh')

    // port.refresh() 也可直接安全调用
    failMode = 'none'
    port.refresh?.()
    expect(refreshed).toBe(4)
  })
})

// ---------------------------------------------------------------------------
// 5. 前向兼容 accounts[].endpointIds?: string[]、formatEndpointName 与 routeLine
// ---------------------------------------------------------------------------
describe('前向兼容 · accounts[].endpointIds 透传清洗 + formatEndpointName + routeLine', () => {
  it('liveRoute 安全清洗并透传 accounts[].endpointIds，剔除密钥/路径/URL/超长项，未提供时省略', () => {
    const out = liveRoute({
      apiVersion: 1,
      pick: 'auto',
      meters: {},
      accounts: [
        {
          route: 'go', group: 'go-main', label: '主号', limit: 2, limitSource: 'learned', inFlight: 0, usable: true,
          endpointIds: ['go-1', 'go-2-1', 'go-1', 'sk-secret123456', 'https://bad.example/v1', '../etc/passwd', '', 123, 'x'.repeat(80)],
        },
        {
          route: 'ollama', group: 'ol-1', label: '备用', limit: 3, limitSource: 'default', inFlight: 0, usable: true,
          endpointIds: ['sk-only-bad'],
        },
        {
          route: 'go', group: 'go-legacy', label: '旧版无字段', limit: 2, limitSource: 'default', inFlight: 0, usable: true,
        },
      ],
    })
    expect((out.accounts?.[0] as Record<string, unknown> | undefined)?.endpointIds).toEqual(['go-1', 'go-2-1'])
    expect(out.accounts?.[1]).not.toHaveProperty('endpointIds')
    expect(out.accounts?.[2]).not.toHaveProperty('endpointIds')
    const json = JSON.stringify(out)
    expect(json).not.toContain('sk-secret123456')
    expect(json).not.toContain('bad.example')
    expect(json).not.toContain('passwd')
  })

  it('formatEndpointName 命中账号 endpointIds 返回友好账号名，未命中时把 go-1/ollama-2 回退为友好线路名', () => {
    const accounts = [
      { route: 'go', group: 'go-a', label: '主号', endpointIds: ['go-1', 'go-2-1'] },
      { route: 'go', group: 'go-b', label: 'OpenCode Go 备用', endpointIds: ['go-3'] },
      { route: 'go', group: 'go-def', label: '默认额度组', endpointIds: ['go-4'] },
      { route: 'ollama', group: 'ol-a', endpointIds: ['ollama-2'] },
    ]

    expect(panelMeters.formatEndpointName('go-1', accounts)).toBe('OpenCode Go · 主号')
    expect(panelMeters.formatEndpointName('go-2-1', accounts)).toBe('OpenCode Go · 主号')
    expect(panelMeters.formatEndpointName('go-3', accounts)).toBe('OpenCode Go 备用')
    expect(panelMeters.formatEndpointName('go-4', accounts)).toBe('OpenCode Go 默认账号')
    expect(panelMeters.formatEndpointName('ollama-2', accounts)).toBe('Ollama Cloud')

    // 未命中或旧版 Smart Flash 未传 accounts/endpointIds -> 友好回退线路名或原值
    expect(panelMeters.formatEndpointName('go-1')).toBe('OpenCode Go')
    expect(panelMeters.formatEndpointName('go-2-1', [])).toBe('OpenCode Go')
    expect(panelMeters.formatEndpointName('ollama-2')).toBe('Ollama Cloud')
    expect(panelMeters.formatEndpointName('qwen-token-plan-cn-1')).toBe('Qwen Token Plan CN')
    expect(panelMeters.formatEndpointName('custom-ep-9')).toBe('custom-ep-9')
  })

  it('routeLine 保留单参数签名并支持可选 accounts 参数，优先展示友好名称', () => {
    const accounts = [
      { route: 'go', group: 'go-a', label: '主号', endpointIds: ['go-1'] },
      { route: 'ollama', group: 'ol-a', label: '工作号', endpointIds: ['ollama-2'] },
    ]
    // 1. 单参数自带 route.accounts
    const line1 = panelMeters.routeLine({
      simulation: false,
      mode: 'auto',
      active: 'go-1',
      accounts,
    })
    expect(line1).toBe('自动选路 · 正在用 OpenCode Go · 主号')

    // 2. 显式传第二参数 accounts
    const line2 = panelMeters.routeLine(
      { simulation: false, mode: 'auto', lastUsed: 'ollama-2' },
      accounts,
    )
    expect(line2).toBe('自动选路 · 上次 Ollama Cloud · 工作号')

    // 3. 无 accounts 时回退友好线路名，不破坏无 active/lastUsed 的单参数调用
    expect(panelMeters.routeLine({ simulation: false, mode: 'auto', active: 'go-1' })).toBe('自动选路 · 正在用 OpenCode Go')
    expect(panelMeters.routeLine({ simulation: false, mode: 'auto' })).toBe('自动选路')
  })
})
