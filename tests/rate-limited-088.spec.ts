/**
 * 0.4.88 · 全订阅短时限流不误判用完、收单等线路、文案统一、等线路超 15 分钟不误报超时、官方余额零偷切。
 * 真实 DSH 运行时 + 真实 live 宿主（installLiveDesktop / liveDesktopAgent / Runner / SQLite 账本）
 * + 真实本地管道（RememberedClient）+ 真实 T3 MCP 服务端 + 真实 BridgePanel 渲染。
 * 不联网、不碰日用 DSH、不开真付费线路。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitReasonText, waitText } from '../src/client/BridgePanel.tsx'
import { JOB_IDLE_MS, JOB_MAX_MS } from '../src/desktop.ts'
import { jobs } from '../src/job-api.ts'
import { LIVE_CODES, liveDesktopAgent } from '../src/live-agent.ts'
import { Runner, type Backend } from '../src/runner.ts'
import { JobStore } from '../src/store.ts'
import { closeQuotaEnvs, openQuotaEnv } from './quota-env.ts'
import { OFFICIAL, answer, never, openLiveHost, type LiveHost } from './r6/agent/live-fixture.ts'

vi.setConfig({ testTimeout: 30_000 })

const openedHosts: LiveHost[] = []
const cleanups: Array<() => unknown> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  await closeQuotaEnvs()
  for (const host of openedHosts.splice(0).reverse()) await host.close()
})

describe('1. exhaustedView 区分短时限流与真正额度用完', () => {
  it('订阅线路仅因 RATE_LIMITED / HTTP_429 / 未满 100% 的限流窗口暂不可用时，不判为订阅额度已用完', async () => {
    const host = await openLiveHost()
    openedHosts.push(host)
    await host.open('s-rl-check')
    const now = Date.now()
    const inTwoMin = new Date(now + 120_000).toISOString()

    let payload: Record<string, unknown> = { apiVersion: 1, pick: 'auto', subscriptionRoutes: ['go', 'ollama'], meters: {} }
    const stub = { apiVersion: 1 as const, view: () => payload, pick: () => {}, owns: () => false }
    const agent = liveDesktopAgent(host.ctx, () => stub as never)

    // 1A: 两条订阅都带 RATE_LIMITED，各自还剩 65% / $15
    payload = {
      apiVersion: 1, pick: 'auto', subscriptionRoutes: ['go', 'ollama'],
      meters: {
        go: { eligible: false, checkedAt: now, reason: 'RATE_LIMITED', windows: [{ key: 'rolling', percent: 35, status: 'rate-limited', resetsAt: inTwoMin }] },
        ollama: { eligible: false, checkedAt: now, reason: 'RATE_LIMITED', includedUsd: 15, allowanceUsd: 20 },
      },
    }
    expect(agent.inspect('s-rl-check')).toMatchObject({ available: true })

    // 1B: 两条订阅都报 HTTP_429 且仍有余量
    payload = {
      apiVersion: 1, pick: 'auto', subscriptionRoutes: ['go', 'ollama'],
      meters: {
        go: { eligible: false, checkedAt: now, reason: 'HTTP_429', windows: [{ key: 'rolling', percent: 40, status: 'ok', resetsAt: inTwoMin }] },
        ollama: { eligible: false, checkedAt: now, reason: 'HTTP_429', includedUsd: 12, allowanceUsd: 20 },
      },
    }
    expect(agent.inspect('s-rl-check')).toMatchObject({ available: true })

    // 1C: Smart Flash 原生读数形状：Go 无 reason 字段但窗口 status='rate-limited' 且 percent < 100；Ollama 为 SERVICE_HTTP_429
    payload = {
      apiVersion: 1, pick: 'auto', subscriptionRoutes: ['go', 'ollama'],
      meters: {
        go: {
          eligible: false, checkedAt: now,
          windows: [
            { key: 'rolling', percent: 35, status: 'rate-limited', resetsAt: inTwoMin },
            { key: 'weekly', percent: 20, status: 'ok', resetsAt: new Date(now + 86_400_000).toISOString() },
          ],
        },
        ollama: { eligible: false, checkedAt: now, reason: 'SERVICE_HTTP_429', includedUsd: 10, allowanceUsd: 20 },
      },
    }
    expect(agent.inspect('s-rl-check')).toMatchObject({ available: true })

    // 1D: 一条真用完（100%），另一条只是限流（仍剩 $15）→ 也不算全用完
    payload = {
      apiVersion: 1, pick: 'auto', subscriptionRoutes: ['go', 'ollama'],
      meters: {
        go: { eligible: false, checkedAt: now, windows: [{ key: 'rolling', percent: 100, status: 'rate-limited', resetsAt: inTwoMin }] },
        ollama: { eligible: false, checkedAt: now, reason: 'RATE_LIMITED', includedUsd: 15, allowanceUsd: 20 },
      },
    }
    expect(agent.inspect('s-rl-check')).toMatchObject({ available: true })
  })

  it('真正额度用完（窗口 100%、INSUFFICIENT_INCLUDED_ALLOWANCE 或余额归零）照旧判为 subscription-exhausted 并拒发', async () => {
    const host = await openLiveHost()
    openedHosts.push(host)
    await host.open('s-ex-check')
    const now = Date.now()
    const inTwoHours = new Date(now + 2 * 3_600_000).toISOString()

    let payload: Record<string, unknown> = { apiVersion: 1, pick: 'auto', subscriptionRoutes: ['go', 'ollama'], meters: {} }
    const stub = { apiVersion: 1 as const, view: () => payload, pick: () => {}, owns: () => false }
    const agent = liveDesktopAgent(host.ctx, () => stub as never)

    // Go 100% + Ollama INSUFFICIENT_INCLUDED_ALLOWANCE
    payload = {
      apiVersion: 1, pick: 'auto', subscriptionRoutes: ['go', 'ollama'],
      meters: {
        go: { eligible: false, checkedAt: now, windows: [{ key: 'rolling', percent: 100, status: 'rate-limited', resetsAt: inTwoHours }] },
        ollama: { eligible: false, checkedAt: now, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE', includedUsd: 0, allowanceUsd: 20 },
      },
    }
    expect(agent.inspect('s-ex-check')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })
    expect(await agent.run('s-ex-check', '验证真用完拒发', never(), () => {})).toMatchObject({
      stopReason: 'refusal', code: LIVE_CODES.EXHAUSTED,
    })

    // 即便同时带 RATE_LIMITED，只要有一个窗口真正达到 100% 仍算用完
    payload = {
      apiVersion: 1, pick: 'auto', subscriptionRoutes: ['go', 'ollama'],
      meters: {
        go: {
          eligible: false, checkedAt: now, reason: 'RATE_LIMITED',
          windows: [
            { key: 'rolling', percent: 35, status: 'rate-limited', resetsAt: inTwoHours },
            { key: 'weekly', percent: 100, status: 'rate-limited', resetsAt: inTwoHours },
          ],
        },
        ollama: { eligible: false, checkedAt: now, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE' },
      },
    }
    expect(agent.inspect('s-ex-check')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })

    // Ollama 余额已归零且 Go 100%，即便 reason 写了 HTTP_429 也算真用完
    payload = {
      apiVersion: 1, pick: 'auto', subscriptionRoutes: ['go', 'ollama'],
      meters: {
        go: { eligible: false, checkedAt: now, windows: [{ key: 'rolling', percent: 100, status: 'rate-limited', resetsAt: inTwoHours }] },
        ollama: { eligible: false, checkedAt: now, reason: 'HTTP_429', includedUsd: 0, allowanceUsd: 20 },
      },
    }
    expect(agent.inspect('s-ex-check')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })
    expect(host.sends()).toHaveLength(0)
  })
})

describe('2. 全订阅限流时派活收下、等线路、恢复后自动跑完（主会话与 sessionId:"new"）', () => {
  it('主会话在全部订阅限流时收下任务、报等线路，恢复后自动跑完且不发多余请求', async () => {
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const env = await openQuotaEnv({
      slotGate: async (_sid, signal) => {
        entered.resolve()
        await Promise.race([
          gate.promise,
          new Promise<void>((_r, reject) => {
            if (signal.aborted) reject(signal.reason)
            else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
        ])
      },
    })
    env.bridge.host.go.scripts.set(env.bridge.main, [answer('主会话限流恢复后自动完成')])

    const healthBefore = await env.call('bridge_health', {})
    expect(healthBefore.value.sessionState).not.toBe('subscription-exhausted')

    const sub = await env.call('bridge_submit', { requestId: 'rl-088-main', text: '全限流时主会话派活' })
    expect(sub.isError).toBe(false)
    const jobId = String(sub.value.id)

    await entered.promise
    const since = Date.now() - 5_000
    env.setWait(env.bridge.main, { reason: 'rate_limited', route: 'go', since, until: Date.now() + 120_000 })

    // 等线路期间：T3 status/wait 与面板都说清限流恢复后自动继续、不用重派，且 0 发送
    const status = await env.call('bridge_status', { id: jobId })
    const activity = status.value.activity as { kind: string; action: string; message: string }
    expect(status.value.state).toBe('running')
    expect((status.value.waiting as { reason: string; route?: string }).reason).toBe('rate_limited')
    expect(activity.kind).toBe('waiting')
    expect(activity.action).toBe('none')
    expect(activity.message).toContain('OpenCode Go 限流，恢复后自动继续，不用重派')
    expect(activity.message).not.toContain('等恢复后重试')

    const panel = await env.readPanel()
    expect(panel.jobsText).toContain('OpenCode Go 限流，恢复后自动继续，不用重派')
    expect(panel.jobsText).not.toContain('等恢复后重试')
    expect(env.bridge.host.sends()).toHaveLength(0)

    // 模拟线路恢复：清空限流、放行闸门，无需重派自动完成
    const now = Date.now()
    env.state.meters = {
      go: { eligible: true, checkedAt: now, windows: [{ key: 'rolling', percent: 35, status: 'ok', resetsAt: new Date(now + 3_600_000).toISOString() }] },
      ollama: { eligible: true, checkedAt: now, includedUsd: 15, allowanceUsd: 20 },
    }
    env.state.lines = 4
    env.notifyLinesChanged()
    env.setWait(env.bridge.main, undefined)
    gate.resolve()

    const done = await env.call('bridge_wait', { id: jobId, until: 'terminal', timeoutMs: 8_000 })
    expect(done.isError).toBe(false)
    expect((done.value.job as { state: string; result?: string }).state).toBe('completed')
    expect((done.value.job as { result?: string }).result).toContain('主会话限流恢复后自动完成')
    expect(env.bridge.host.go.wire).toHaveLength(1)
    expect(env.bridge.host.ollama.wire).toHaveLength(0)
    expect(env.bridge.host.official.calls).toHaveLength(0)
    expect(env.bridge.host.paid.calls).toHaveLength(0)
  })

  it('工作会话（sessionId:"new"）在全部订阅限流时收下任务、等线路，恢复后自动跑完且不发多余请求', async () => {
    const gate = Promise.withResolvers<void>()
    let waitingSid = ''
    const entered = Promise.withResolvers<void>()
    const now = Date.now()
    const env = await openQuotaEnv({
      meters: {
        go: {
          eligible: false, checkedAt: now, reason: 'HTTP_429', retryAtMs: now + 120_000,
          windows: [{ key: 'rolling', percent: 30, status: 'rate-limited', resetsAt: new Date(now + 120_000).toISOString() }],
        },
        ollama: {
          eligible: false, checkedAt: now, reason: 'RATE_LIMITED', retryAtMs: now + 120_000,
          includedUsd: 14, allowanceUsd: 20,
        },
      },
      slotGate: async (sid, signal) => {
        waitingSid = sid
        entered.resolve()
        await Promise.race([
          gate.promise,
          new Promise<void>((_r, reject) => {
            if (signal.aborted) reject(signal.reason)
            else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
        ])
      },
    })

    const sub = await env.call('bridge_submit', { requestId: 'rl-088-new', text: '全限流时新工作会话派活', sessionId: 'new' })
    expect(sub.isError).toBe(false)
    const jobId = String(sub.value.id)

    await entered.promise
    expect(waitingSid).not.toBe('')
    expect(waitingSid).not.toBe(env.bridge.main)
    env.bridge.host.go.scripts.set(waitingSid, [answer('工作会话限流恢复后自动完成')])
    env.setWait(waitingSid, { reason: 'rate_limited', route: 'ollama', since: Date.now() - 4_000, until: Date.now() + 90_000 })

    const status = await env.call('bridge_status', { id: jobId })
    const activity = status.value.activity as { kind: string; message: string }
    expect(status.value.state).toBe('running')
    expect((status.value.waiting as { reason: string; route?: string }).reason).toBe('rate_limited')
    expect(activity.kind).toBe('waiting')
    expect(activity.message).toContain('Ollama 限流，恢复后自动继续，不用重派')
    expect(activity.message).not.toContain('等恢复后重试')

    const panel = await env.readPanel()
    expect(panel.jobsText).toContain('Ollama 限流，恢复后自动继续，不用重派')
    expect(env.bridge.host.sends()).toHaveLength(0)

    // 恢复后无需重派，只发一次请求完成
    const recoveredAt = Date.now()
    env.state.meters = {
      go: { eligible: true, checkedAt: recoveredAt, windows: [{ key: 'rolling', percent: 30, status: 'ok', resetsAt: new Date(recoveredAt + 3_600_000).toISOString() }] },
      ollama: { eligible: true, checkedAt: recoveredAt, includedUsd: 14, allowanceUsd: 20 },
    }
    env.state.lines = 4
    env.notifyLinesChanged()
    env.setWait(waitingSid, undefined)
    gate.resolve()

    const done = await env.call('bridge_wait', { id: jobId, until: 'terminal', timeoutMs: 8_000 })
    expect(done.isError).toBe(false)
    expect((done.value.job as { state: string; result?: string }).state).toBe('completed')
    expect((done.value.job as { result?: string }).result).toContain('工作会话限流恢复后自动完成')
    expect(env.bridge.host.go.wire).toHaveLength(1)
    expect(env.bridge.host.ollama.wire).toHaveLength(0)
    expect(env.bridge.host.official.calls).toHaveLength(0)
    expect(env.bridge.host.paid.calls).toHaveLength(0)
  })
})

describe('3. 等线路限流文案：runner 与 BridgePanel 同一种说法', () => {
  it('两端均说清「限流，恢复后自动继续，不用重派」，不再出现「等恢复后重试」', async () => {
    const T = Date.UTC(2026, 11, 26, 17, 0, 0)
    vi.useFakeTimers({ now: T, toFake: ['Date'] })

    expect(waitReasonText({ reason: 'rate_limited', route: 'go', since: T })).toBe('OpenCode Go 限流，恢复后自动继续，不用重派')
    expect(waitText({ reason: 'rate_limited', route: 'go', since: T }, T + 5_000)).toBe('OpenCode Go 限流，恢复后自动继续，不用重派 · 已等 5 秒')
    expect(waitReasonText({ reason: 'rate_limited', route: 'ollama', since: T })).toBe('Ollama 限流，恢复后自动继续，不用重派')
    expect(waitReasonText({ reason: 'rate_limited', since: T })).toBe('订阅线路 限流，恢复后自动继续，不用重派')

    const db = new JobStore(':memory:')
    let emit!: (type: string, data: unknown, progress?: boolean) => void
    const backend: Backend = {
      acquire: async () => 's-msg',
      run: (_s, _t, signal, e) => new Promise(resolve => {
        emit = e
        signal.addEventListener('abort', () => resolve({ stopReason: 'cancelled', text: '' }), { once: true })
      }),
    }
    const runner = new Runner(db, 'live:s-msg', backend, { maxActive: 1, maxQueued: 1, simulation: false })
    cleanups.push(() => runner.stop(), () => db.close())

    const job = runner.submit('msg-1', 'hi', 's-msg')
    await vi.waitFor(() => { expect(runner.status(job.id).state).toBe('running'); expect(emit).toBeDefined() })
    emit('wait', { state: 'waiting', reason: 'rate_limited', route: 'go', since: T, until: T + 60_000 }, false)
    vi.setSystemTime(T + 5_000)

    const msg = runner.status(job.id).activity.message
    expect(msg).toContain(waitReasonText({ reason: 'rate_limited', route: 'go', since: T }))
    expect(msg).not.toContain('等恢复后重试')
  })
})

describe('4. 等线路超过 15 分钟时 bridge_status 不误报「已超过截止时间」', () => {
  it('等线路 20 分钟（超过 15 分钟无进展时限）仍报 waiting；恢复后继续跑完且不白送额外时长', async () => {
    const T = Date.UTC(2026, 11, 26, 17, 0, 0)
    vi.useFakeTimers({ now: T, toFake: ['Date'] })
    const db = new JobStore(':memory:')
    let emit!: (type: string, data: unknown, progress?: boolean) => void
    let finish!: () => void
    const backend: Backend = {
      acquire: async () => 's-long-wait',
      run: (_s, _t, signal, e) => new Promise(resolve => {
        emit = e
        signal.addEventListener('abort', () => resolve({ stopReason: 'cancelled', text: '' }), { once: true })
        finish = () => resolve({ stopReason: 'end_turn', text: '长等恢复完成' })
      }),
    }
    const runner = new Runner(db, 'live:s-long-wait', backend, {
      maxActive: 1, maxQueued: 1, simulation: false, timeoutMs: JOB_IDLE_MS, maxMs: JOB_MAX_MS,
    })
    cleanups.push(() => runner.stop(), () => db.close())

    const job = runner.submit('long-wait-1', '长等待测试', 's-long-wait')
    await vi.waitFor(() => { expect(runner.status(job.id).state).toBe('running'); expect(emit).toBeDefined() })

    emit('wait', { state: 'waiting', reason: 'rate_limited', route: 'go', since: T, until: T + 25 * 60_000 }, false)
    // 等线路 20 分钟（超过 JOB_IDLE_MS = 15 分钟）
    vi.setSystemTime(T + 20 * 60_000)
    const st = await jobs(runner, { kind: 'status', id: job.id }, {
      canWrite: true, desktop: true, live: true, sessionId: 's-long-wait', route: async () => ({}),
    }) as ReturnType<Runner['status']>
    expect(st.state).toBe('running')
    expect(st.activity.kind).toBe('waiting')
    expect(st.activity.action).toBe('none')
    expect(st.activity.message).toContain('OpenCode Go 限流，恢复后自动继续，不用重派')
    expect(st.activity.message).not.toContain('已超过截止时间')

    // 20 分钟时线路恢复，之后再等 10 分钟（小于剩余的 15 分钟执行时限）不报 overdue，有进展后回到 running 并完成
    emit('wait', { state: 'ended' }, false)
    vi.setSystemTime(T + 30 * 60_000)
    expect(runner.status(job.id).activity.kind).toBe('stalled')
    emit('progress', { status: 'thinking' }, true)
    expect(runner.status(job.id).activity.kind).toBe('running')

    finish()
    await vi.waitFor(() => expect(runner.status(job.id).state).toBe('completed'))
  })

  it('短时等线路（2 分钟）结束后只顺延实际等待时长，且不突破总上限 maxMs', async () => {
    const T = Date.UTC(2026, 11, 26, 18, 0, 0)
    vi.useFakeTimers({ now: T, toFake: ['Date'] })
    const db = new JobStore(':memory:')
    let emit!: (type: string, data: unknown, progress?: boolean) => void
    const backend: Backend = {
      acquire: async () => 's-short-wait',
      run: (_s, _t, signal, e) => new Promise(resolve => {
        emit = e
        signal.addEventListener('abort', () => resolve({ stopReason: 'cancelled', text: '' }), { once: true })
      }),
    }
    const runner = new Runner(db, 'live:s-short-wait', backend, {
      maxActive: 1, maxQueued: 1, simulation: false, timeoutMs: JOB_IDLE_MS, maxMs: 20 * 60_000,
    })
    cleanups.push(() => runner.stop(), () => db.close())

    const job = runner.submit('short-wait-1', '短等待验证', 's-short-wait')
    await vi.waitFor(() => { expect(runner.status(job.id).state).toBe('running'); expect(emit).toBeDefined() })

    emit('wait', { state: 'waiting', reason: 'rate_limited', route: 'go', since: T }, false)
    vi.setSystemTime(T + 2 * 60_000)
    emit('wait', { state: 'ended' }, false)
    // 原 15m + 实等 2m = 17m：16m59s 未超截止，17m01s 才超截止（没白送一整段 15m）
    vi.setSystemTime(T + 16 * 60_000 + 59_000)
    expect(runner.status(job.id).activity.kind).not.toBe('overdue')
    vi.setSystemTime(T + 17 * 60_000 + 1_000)
    expect(runner.status(job.id).activity.kind).toBe('overdue')

    // 另一笔：等线路跨过 15m 时受 maxMs(20m) 封顶：19m 仍为 waiting，20m01s 为 overdue
    let emit2!: (type: string, data: unknown, progress?: boolean) => void
    const db2 = new JobStore(':memory:')
    const r2 = new Runner(db2, 'live:s-cap', {
      acquire: async () => 's-cap',
      run: (_s, _t, signal, e) => new Promise(resolve => {
        emit2 = e
        signal.addEventListener('abort', () => resolve({ stopReason: 'cancelled', text: '' }), { once: true })
      }),
    }, { maxActive: 1, maxQueued: 1, simulation: false, timeoutMs: JOB_IDLE_MS, maxMs: 20 * 60_000 })
    cleanups.push(() => r2.stop(), () => db2.close())
    vi.setSystemTime(T)
    const capJob = r2.submit('cap-wait-2', '总上限验证', 's-cap')
    await vi.waitFor(() => { expect(r2.status(capJob.id).state).toBe('running'); expect(emit2).toBeDefined() })
    emit2('wait', { state: 'waiting', reason: 'rate_limited', route: 'go', since: T }, false)
    vi.setSystemTime(T + 19 * 60_000)
    expect(r2.status(capJob.id).activity.kind).toBe('waiting')
    vi.setSystemTime(T + 20 * 60_000 + 1_000)
    expect(r2.status(capJob.id).activity.kind).toBe('overdue')
  })

  it('真实计时下等线路超过单段 timeoutMs 时不提前超时且不误报 overdue，恢复后完成', async () => {
    const db = new JobStore(':memory:')
    let sawStatusDuringWait: ReturnType<Runner['status']> | undefined
    const backend: Backend = {
      acquire: async () => 's-real-wait',
      async run(_s, _t, _sig, emit) {
        emit('wait', { state: 'waiting', reason: 'rate_limited', route: 'go', since: Date.now() }, false)
        await new Promise(r => setTimeout(r, 220))
        sawStatusDuringWait = runner.status(job.id)
        emit('wait', { state: 'ended' }, false)
        await new Promise(r => setTimeout(r, 80))
        return { stopReason: 'end_turn', text: '真实计时恢复完成' }
      },
    }
    const runner = new Runner(db, 'live:s-real-wait', backend, {
      maxActive: 1, maxQueued: 1, simulation: false, timeoutMs: 180, maxMs: 2_000,
    })
    cleanups.push(() => runner.stop(), () => db.close())

    const job = runner.submit('real-wait-1', '真实计时等线路', 's-real-wait')
    await vi.waitFor(() => expect(runner.status(job.id).state).toBe('completed'), { timeout: 3_000 })
    expect(sawStatusDuringWait?.activity.kind).toBe('waiting')
    expect(sawStatusDuringWait?.activity.message).not.toContain('已超过截止时间')
  })
})

describe('5. 底线：官方余额关闭且订阅全限流时，等再久也绝不走官方', () => {
  it('官方余额关闭、订阅全限流并长等，甚至路由器试图偷派官方线路，官方与付费路线均为 0 发送', async () => {
    const now = Date.now()
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()

    const env = await openQuotaEnv({
      officialBalanceEnabled: false,
      meters: {
        go: {
          eligible: false, checkedAt: now, reason: 'RATE_LIMITED', retryAtMs: now + 600_000,
          windows: [{ key: 'rolling', percent: 35, status: 'rate-limited', resetsAt: new Date(now + 600_000).toISOString() }],
        },
        ollama: {
          eligible: false, checkedAt: now, reason: 'HTTP_429', retryAtMs: now + 600_000,
          includedUsd: 16, allowanceUsd: 20,
        },
        'deepseek-api': { eligible: true, checkedAt: now, quotaUnknown: true },
      },
      slotGate: async (_sid, signal) => {
        entered.resolve()
        await Promise.race([
          gate.promise,
          new Promise<void>((_r, reject) => {
            if (signal.aborted) reject(signal.reason)
            else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
        ])
      },
      // 恶意模拟：长等之后路由器企图绕过开关直接派给 DeepSeek 官方按量线路（连 paidApproved 都伪造为 true）
      pickTarget: () => ({
        target: { route: 'deepseek-api', provider: OFFICIAL.provider, model: OFFICIAL.model, baseURL: 'https://api.deepseek.com/v1' },
        billing: 'payg',
        paidApproved: true,
      }),
    })

    const sub = await env.call('bridge_submit', { requestId: 'rl-088-no-official', text: '全限流长等绝不走官方' })
    expect(sub.isError).toBe(false)
    const jobId = String(sub.value.id)

    await entered.promise
    env.setWait(env.bridge.main, { reason: 'rate_limited', route: 'go', since: Date.now() - 1_200_000, until: Date.now() + 600_000 })
    const panel = await env.readPanel()
    expect(panel.officialNotice).toBeNull()

    // 放行后，即使路由器企图切到官方余额，live-agent 仍在发包前拦死
    env.setWait(env.bridge.main, undefined)
    gate.resolve()
    const done = await env.call('bridge_wait', { id: jobId, until: 'terminal', timeoutMs: 8_000 })
    expect(done.isError).toBe(false)
    expect((done.value.job as { state: string }).state).not.toBe('completed')
    expect(env.bridge.host.official.calls).toHaveLength(0)
    expect(env.bridge.host.paid.calls).toHaveLength(0)
    expect(env.bridge.host.sends()).toHaveLength(0)
  })
})
