/**
 * 0.2.21 C6: upstream failure public codes must survive DSH `LlmError.fromFailure`
 * (which strips unknown fields like `publicCode`) and reach the Bridge through
 * Smart Flash's dispatch observation, without altering DSH's own retry judgment
 * and without leaking any raw upstream text.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { LlmError, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  installLiveAdapter, safeFailure, type UpstreamPublicCode,
} from '../../../../dsh-smart-flash/subscription/adapter.ts'
import {
  SUBSCRIPTIONS_API_VERSION, SUBSCRIPTIONS_SERVICE, SubscriptionDispatches,
  type ObserveDispatchOptions, type SmartFlashSubscriptions,
} from '../../../../dsh-smart-flash/subscription/bridge-port.ts'
import type { DesktopAgent } from '../../../src/desktop-agent.ts'
import { liveDesktopAgent } from '../../../src/live-agent.ts'
import { liveRoute, subscriptionsOf } from '../../../src/live-service.ts'
import { GO, OLLAMA, answer, never, openLiveHost, recorder, type LiveHost } from './live-fixture.ts'

vi.setConfig({ testTimeout: 20_000 })

const opened: LiveHost[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map(h => h.close()))
})

function errorStream(failure: { code: string; status?: number; message: string; providerRetryAfterMs?: number }) {
  return async function* (): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'error', failure } }
  }
}

async function setupWithRealAdapter() {
  const host = await openLiveHost({ flash: false })
  opened.push(host)
  const dispatches = new SubscriptionDispatches()
  const observers = new Map<string, Set<(route: string, endpointId: string) => void>>()
  const failureObservers = new Map<string, Set<(code: UpstreamPublicCode | undefined) => void>>()
  const active = new Map<string, { provider: string; model: string; route: string; endpointId: string; state: string }>()
  let bridge: DesktopAgent | undefined

  const flashFiber: Fiber = host.ctx.plugin({
    name: 'smart-flash-c06(test)',
    inject: ['llm', 'sessions'],
    apply(ctx: Context) {
      const access: SmartFlashSubscriptions = {
        apiVersion: SUBSCRIPTIONS_API_VERSION,
        view: () => ({
          endpointPlan: { revision: 1, groups: [], endpoints: [] },
          endpoints: [],
          pick: 'auto',
          meters: { go: { eligible: true, checkedAt: Date.now() }, ollama: { eligible: true, checkedAt: Date.now() } },
          receipts: [],
        }),
        pick: () => {},
        owns: (provider, model, id) => {
          const cur = active.get(id)
          return cur !== undefined && cur.state === 'pending' && cur.provider === provider && cur.model === model
        },
        leaseBilling: (provider, model, id) => {
          const cur = active.get(id)
          return cur !== undefined && cur.state === 'pending' && cur.provider === provider && cur.model === model
            ? 'subscription' : undefined
        },
        project: id => {
          const session = ctx.sessions.get(id as never)
          return dispatches.project(session, {
            pick: 'auto',
            meters: { go: { eligible: true, checkedAt: Date.now() }, ollama: { eligible: true, checkedAt: Date.now() } },
          })
        },
        observeDispatch(id, receive, options?: ObserveDispatchOptions) {
          const set = observers.get(id) ?? new Set()
          observers.set(id, set)
          set.add(receive)
          const onFailure = (options as { onFailure?: (code: UpstreamPublicCode | undefined) => void } | undefined)?.onFailure
          let fSet: Set<(code: UpstreamPublicCode | undefined) => void> | undefined
          if (typeof onFailure === 'function') {
            fSet = failureObservers.get(id) ?? new Set()
            failureObservers.set(id, fSet)
            fSet.add(onFailure)
          }
          return () => {
            set.delete(receive)
            if (!set.size) observers.delete(id)
            if (fSet && onFailure) {
              fSet.delete(onFailure)
              if (!fSet.size) failureObservers.delete(id)
            }
          }
        },
      }
      let nextAttempt = 0
      // A line that refused rests for the rest of that request, as the real router pauses it; a new request starts afresh.
      const resting = new Set<string>()
      let request: AbortSignal | undefined
      const router = {
        async acquire(sessionId: string, signal?: AbortSignal, _provider?: string, _purpose?: string, options?: { excludeEndpoints?: readonly string[] }) {
          // Like the real router: a line this request already tried, or one resting after a refusal, is not handed out.
          // Every lease of one logical request carries the same signal; a new signal is a new request.
          if (signal !== request) {
            request = signal
            resting.clear()
          }
          const order = nextAttempt++ % 2 === 0 ? [GO, OLLAMA] : [OLLAMA, GO]
          const target = order.find(t => !options?.excludeEndpoints?.includes(`${t.route}-1`) && !resting.has(t.route))
          if (!target) throw Error('当前没有其他可用的备用订阅线路')
          const row = {
            route: target.route, endpointId: `${target.route}-1`, label: target.name,
            provider: target.provider, state: 'pending', at: Date.now(),
          }
          const rec = { provider: target.provider, model: target.model, route: target.route, endpointId: row.endpointId, state: 'pending' }
          active.set(sessionId, rec)
          const session = ctx.sessions.get(sessionId as never)
          return {
            endpointId: row.endpointId, provider: target.provider, model: target.model,
            route: target.route, baseURL: target.baseURL, billing: 'subscription' as const,
            admit: () => {
              if (active.get(sessionId) !== rec) return false
              if (session) dispatches.admitted(session, { ...rec, receipt: () => ({ ...row }) })
              for (const fn of observers.get(sessionId) ?? []) fn(rec.route, rec.endpointId)
              return true
            },
            finish: (res: { state: string }) => {
              row.state = res.state
              rec.state = res.state
              if (res.state === 'refused') resting.add(rec.route)
              if (active.get(sessionId) === rec) active.delete(sessionId)
              dispatches.settle(session, { receipt: () => ({ ...row }) })
            },
          }
        },
      }
      ;(installLiveAdapter as (ctx: Context, router: unknown, reg?: unknown, hooks?: {
        onFailure?: (sessionId: string, code: UpstreamPublicCode | undefined, purpose?: string) => void
      }) => void)(ctx, router, undefined, {
        onFailure(sessionId, code, purpose) {
          if (purpose !== undefined) return
          const session = ctx.sessions.get(sessionId as never)
          ;(dispatches as { recordFailure?: (s: unknown, c: UpstreamPublicCode | undefined) => void }).recordFailure?.(session, code)
          for (const fn of failureObservers.get(sessionId) ?? []) fn(code)
        },
      })
      ctx.provide(SUBSCRIPTIONS_SERVICE as never, access as never)
    },
  })
  await flashFiber

  const bridgeFiber: Fiber = host.ctx.plugin({
    name: 'harness-bridge-c06(test)',
    inject: ['llm', 'sessions', 'agents'],
    apply(ctx: Context) { bridge = liveDesktopAgent(ctx, () => subscriptionsOf(ctx)) },
  })
  await bridgeFiber
  if (!bridge) throw new Error('bridge not installed')
  return { host, bridge }
}

describe('0.2.21 C6 · public failure codes survive real LlmError.fromFailure', () => {
  it('verifies DSH LlmError.fromFailure strips publicCode while preserving retry inputs', () => {
    const safe = safeFailure({
      code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 15_000,
      message: 'Weekly limit reached',
    })
    expect(safe.publicCode).toBe('QUOTA_EXCEEDED')
    // DSH retry inputs (code, status, providerRetryAfterMs) are untouched.
    expect(safe.code).toBe('RATE_LIMIT')
    expect(safe.status).toBe(429)
    expect(safe.providerRetryAfterMs).toBe(15_000)
    // Real DSH LlmError.fromFailure drops publicCode.
    const err = LlmError.fromFailure(safe)
    expect((err.failure as unknown as Record<string, unknown>).publicCode).toBeUndefined()
    expect(err.failure.code).toBe('RATE_LIMIT')
    expect(err.failure.status).toBe(429)
  })

  it('delivers QUOTA_EXCEEDED, HTTP_402, and UPSTREAM_UNAVAILABLE through real AgentLoop + LlmError.fromFailure without raw upstream text', async () => {
    const { host, bridge } = await setupWithRealAdapter()
    await host.open('s-c6')

    // 1. HTTP 429 quota exhaustion (both attempts fail so handover settles to final quota error)
    const rawSecret = 'RAW-UPSTREAM-WEEKLY-DETAIL-999'
    host.go.script('s-c6', errorStream({ code: 'RATE_LIMIT', status: 429, message: `Weekly limit reached: ${rawSecret}` }))
    host.ollama.script('s-c6', errorStream({ code: 'RATE_LIMIT', status: 429, message: `Weekly limit reached: ${rawSecret}` }))
    const rec1 = recorder()
    const res1 = await bridge.run('s-c6', '检查额度', never(), rec1.emit)
    expect(res1.stopReason).toBe('error')
    expect(res1.code).toBe('QUOTA_EXCEEDED')
    expect(res1.text).toContain('QUOTA_EXCEEDED')
    expect(res1.text).not.toContain(rawSecret)
    expect(rec1.of('error')).toEqual([{ reason: 'turn-failed', code: 'QUOTA_EXCEEDED', replayed: false }])
    expect(JSON.stringify(rec1.events)).not.toContain(rawSecret)

    // 2. HTTP 400 insufficient balance -> HTTP_402. Every line says so: the turn fails whichever handover rule Smart
    //    Flash follows (0.2.x stops at the first line; 0.3.0 tries the other subscription line first, rule 2), and
    //    nothing reaches a paid line. The line the old rule never asked keeps its script: both are cleared after.
    const rawBal = 'RAW-BALANCE-VENDOR-SECRET'
    const balance = errorStream({ code: 'INVALID_REQUEST', status: 400, message: `Insufficient balance: ${rawBal}` })
    host.go.script('s-c6', balance)
    host.ollama.script('s-c6', balance)
    const rec2 = recorder()
    const res2 = await bridge.run('s-c6', '检查余额', never(), rec2.emit)
    host.go.scripts.delete('s-c6')
    host.ollama.scripts.delete('s-c6')
    expect(res2.stopReason).toBe('error')
    expect(res2.code).toBe('HTTP_402')
    expect(res2.text).toContain('HTTP_402')
    expect(res2.text).not.toContain(rawBal)
    expect(rec2.of('error')).toEqual([{ reason: 'turn-failed', code: 'HTTP_402', replayed: false }])
    expect(host.paid.calls.length + host.official.calls.length).toBe(0)

    // 3. Connection failure (ECONNREFUSED, code CONNECT) -> UPSTREAM_UNAVAILABLE
    const rawConn = 'connect ECONNREFUSED 10.20.30.40:443 internal-gw'
    host.ollama.script('s-c6', errorStream({ code: 'CONNECT', message: rawConn }))
    host.go.script('s-c6', errorStream({ code: 'CONNECT', message: rawConn }))
    const rec3 = recorder()
    const res3 = await bridge.run('s-c6', '检查连接', never(), rec3.emit)
    host.go.scripts.delete('s-c6')
    host.ollama.scripts.delete('s-c6')
    expect(res3.stopReason).toBe('error')
    expect(res3.code).toBe('UPSTREAM_UNAVAILABLE')
    expect(res3.text).toContain('UPSTREAM_UNAVAILABLE')
    expect(res3.text).not.toContain('10.20.30.40')
    expect(rec3.of('error')).toEqual([{ reason: 'turn-failed', code: 'UPSTREAM_UNAVAILABLE', replayed: false }])

    // 4. Subsequent success clears lastFailureCode, and a later unclassified error does not reuse old code.
    //    Whichever line the test router hands out first (its order depends on how many seats earlier cases took).
    host.go.script('s-c6', answer('恢复正常'))
    host.ollama.script('s-c6', answer('恢复正常'))
    const ok = await bridge.run('s-c6', '正常问答', never(), () => {})
    host.go.scripts.delete('s-c6')
    host.ollama.scripts.delete('s-c6')
    expect(ok).toEqual({ stopReason: 'end_turn', text: '恢复正常' })
    const routeView = liveRoute(subscriptionsOf(host.ctx)!.view('s-c6'))
    expect((routeView as { lastFailureCode?: unknown }).lastFailureCode).toBeUndefined()

    // An unclassified failure that ends the turn on every version: a 400 about the request itself, with a code no
    // table knows (a no-status stream error before any output is tried on another line by 0.3.0, rule 2, and this
    // test router never rests a line for it, so the turn would simply recover).
    const mystery = errorStream({ code: 'MYSTERY_CODE', status: 400, message: 'some raw vendor failure' })
    host.go.script('s-c6', mystery)
    host.ollama.script('s-c6', mystery)
    const res4 = await bridge.run('s-c6', '未知错误', never(), () => {})
    host.go.scripts.delete('s-c6')
    host.ollama.scripts.delete('s-c6')
    expect(res4.stopReason).toBe('error')
    // Not the earlier UPSTREAM_UNAVAILABLE, and no raw upstream text.
    expect(res4.code).not.toBe('UPSTREAM_UNAVAILABLE')
    expect(res4.text).not.toContain('UPSTREAM_UNAVAILABLE')
    expect(res4.text).not.toContain('some raw vendor failure')
  })

  it('drops non-allowlisted raw strings from observeDispatch onFailure and projection lastFailureCode', async () => {
    const host = await openLiveHost({ flash: false })
    opened.push(host)
    let trigger: ((code: unknown) => void) | undefined
    await host.ctx.plugin({
      name: 'bad-flash(test)',
      apply(ctx: Context) {
        ctx.provide(SUBSCRIPTIONS_SERVICE as never, {
          apiVersion: 1,
          view: () => ({ pick: 'auto', meters: {} }),
          pick: () => {},
          owns: () => false,
          project: () => ({ pick: 'auto', meters: {}, lastFailureCode: 'RAW UPSTREAM LEAK sk-123456' }),
          observeDispatch: (_id: string, _rx: unknown, opts?: { onFailure?: (code: unknown) => void }) => {
            trigger = opts?.onFailure
            return () => {}
          },
        } as never)
      },
    })
    const svc = subscriptionsOf(host.ctx)!
    const seen: Array<string | undefined> = []
    svc.observeDispatch!('s1', () => {}, { onFailure: (c: string | undefined) => seen.push(c) } as never)
    trigger?.('RAW UPSTREAM LEAK sk-123456')
    trigger?.('QUOTA_EXCEEDED')
    expect(seen).toEqual([undefined, 'QUOTA_EXCEEDED'])
    const rv = liveRoute(svc.view('s1'))
    expect((rv as { lastFailureCode?: unknown }).lastFailureCode).toBeUndefined()
  })
})
