// C06 · 忙等与并发拒收专项：runner.ts execute() 现仅保留一段 start 前忙等循环（查忙与 db.start 同同步段）；
// 若 start 后 backend.run 仍以 busy 拒收，则不再循环，立即记 cancelled + SESSION_BUSY。
// 真实 Runner + 真实 SQLite 文件，不碰日用 DSH、不联网。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Runner, type Backend } from '../../../../src/runner.ts'
import { JobStore } from '../../../../src/store.ts'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const f of cleanup.splice(0).reverse()) {
    try { await f() } catch { /* ignore */ }
  }
})
const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise<void>(r => setImmediate(r))
}
function tempDb(tag: string) {
  const dir = mkdtempSync(join(tmpdir(), `hb-c06-busy-${tag}-`))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return join(dir, 'jobs.sqlite')
}

describe('C06-B1 唯一一段忙等循环（db.start 之前，盘上仍为 queued）：五种中断全部干净', () => {
  it('取消 / 撤权 / 停用 / 到时限 / 进程直接消失重启：均不误判 uncertain，也不暂停会话', async () => {
    for (const mode of ['cancel', 'revoke', 'disable', 'timeout', 'crash'] as const) {
      const file = tempDb(`l1-${mode}`)
      const store = new JobStore(file, { busyTimeoutMs: 1 })
      let runs = 0
      let granted = true
      const backend: Backend = {
        acquire: async s => s!,
        busy: () => true,
        async run() { runs++; return { stopReason: 'end_turn', text: 'ok' } },
        async release() {},
      }
      const runner = new Runner(store, 'live:S', backend, {
        maxActive: 1, timeoutMs: mode === 'timeout' ? 80 : 5000, simulation: false, session: 'S',
      })
      const job = runner.submit(`l1-${mode}`, 'work', 'S', () => granted)
      await settle()
      expect(store.get('live:S', job.id)?.state, mode).toBe('queued')

      if (mode === 'cancel') {
        runner.cancel(job.id)
        await settle()
        expect(runner.status(job.id), mode).toMatchObject({ state: 'cancelled' })
      } else if (mode === 'revoke') {
        granted = false
        runner.interrupt('PAIR_REVOKED')
        await settle()
        expect(runner.status(job.id), mode).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
      } else if (mode === 'disable') {
        await runner.stop()
        await settle()
        expect(runner.status(job.id), mode).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
      } else if (mode === 'timeout') {
        await new Promise(r => setTimeout(r, 140))
        await settle()
        expect(runner.status(job.id), mode).toMatchObject({ state: 'cancelled', error: 'SESSION_BUSY' })
      } else {
        // 直接消失，不调 runner.stop()
        store.close()
        const next = new JobStore(file, { busyTimeoutMs: 1 })
        const again = new Runner(next, 'live:S', backend, { maxActive: 1, simulation: false, session: 'S' })
        again.recover()
        expect(next.get('live:S', job.id), mode).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
        expect(next.pendingReview('live:S', 'S'), mode).toBeUndefined()
        await again.stop()
        next.close()
        expect(runs, mode).toBe(0)
        continue
      }
      expect(store.pendingReview('live:S', 'S'), mode).toBeUndefined()
      expect(runs, mode).toBe(0)
      await runner.stop()
      store.close()
    }
  })
})

describe('C06-B2 start 后 backend.run 以 busy 拒收的新行为（不再循环，立即 cancelled + SESSION_BUSY）', () => {
  it('被拒后立刻是 cancelled + SESSION_BUSY，只调用过一次 run；进程消失再重启，状态不变，会话不暂停', async () => {
    const file = tempDb('l2-crash')
    const store = new JobStore(file, { busyTimeoutMs: 1 })
    let runCalls = 0
    const backend: Backend = {
      acquire: async s => s!,
      busy: () => false,
      async run() {
        runCalls++
        return { stopReason: 'refusal', text: 'busy', code: 'busy' }
      },
      async release() {},
    }
    const runner = new Runner(store, 'live:S', backend, { maxActive: 1, timeoutMs: 5000, simulation: false, session: 'S' })
    const job = runner.submit('l2-crash-1', 'work', 'S')
    await vi.waitFor(() => expect(store.get('live:S', job.id)?.state).toBe('cancelled'))

    expect(runCalls).toBe(1)
    expect(store.get('live:S', job.id)).toMatchObject({ state: 'cancelled', error: 'SESSION_BUSY' })
    expect(store.pendingReview('live:S', 'S')).toBeUndefined()

    // 进程直接消失（不走 runner.stop）后重启恢复
    store.close()
    const next = new JobStore(file, { busyTimeoutMs: 1 })
    cleanup.push(() => next.close())
    const again = new Runner(next, 'live:S', backend, { maxActive: 1, simulation: false, session: 'S' })
    cleanup.push(() => again.stop())
    again.recover()

    const recovered = next.get('live:S', job.id)!
    const paused = next.pendingReview('live:S', 'S')
    const actual = JSON.stringify({ state: recovered.state, error: recovered.error, paused, runCalls })
    expect({ state: recovered.state, error: recovered.error, paused }, actual)
      .toEqual({ state: 'cancelled', error: 'SESSION_BUSY', paused: undefined })
    expect(runCalls).toBe(1)
  })

  it('A 停用时恰好有写锁，锁释放后仍是 cancelled + SESSION_BUSY 且不暂停；B run 未返回时撤权保守记 uncertain（真实宿主同步回绝无此空隙）', async () => {
    // 场景 A：backend.run 拒收 busy 立刻落盘 cancelled/SESSION_BUSY；停用时恰好有写锁，锁释放后重启仍是 cancelled + SESSION_BUSY，会话不暂停。
    const fileA = tempDb('l2-stop-busy')
    const storeA = new JobStore(fileA, { busyTimeoutMs: 1 })
    let runCallsA = 0
    const backendA: Backend = {
      acquire: async s => s!,
      busy: () => false,
      async run() { runCallsA++; return { stopReason: 'refusal', text: 'busy', code: 'busy' } },
      async release() {},
    }
    const runnerA = new Runner(storeA, 'live:S', backendA, { maxActive: 1, timeoutMs: 5000, simulation: false, session: 'S' })
    const jobA = runnerA.submit('l2-stop-1', 'work', 'S')
    await vi.waitFor(() => expect(storeA.get('live:S', jobA.id)?.state).toBe('cancelled'))
    const other = new DatabaseSync(fileA)
    cleanup.push(() => { try { if (other.isTransaction) other.exec('COMMIT') } catch { /* */ } other.close() })
    other.exec('BEGIN IMMEDIATE')
    await runnerA.stop()
    storeA.close()
    other.exec('COMMIT')

    const nextA = new JobStore(fileA, { busyTimeoutMs: 1 })
    cleanup.push(() => nextA.close())
    const againA = new Runner(nextA, 'live:S', backendA, { maxActive: 1, simulation: false, session: 'S' })
    cleanup.push(() => againA.stop())
    againA.recover()
    const recA = nextA.get('live:S', jobA.id)!
    const pausedA = nextA.pendingReview('live:S', 'S')

    // 场景 B（已接受限制）：人工假后端在 run() 里挂起 Promise，尚未返回时撤权（interrupt('PAIR_REVOKED')），
    // Runner 按保守策略记 uncertain/PAIR_REVOKED 并暂停会话。
    // 理由（经对照 desktop.ts:261-268 与 desktop-agent.ts:838-857 核实）：真实宿主里 busy()、db.start() 与
    // desktop-agent.run() 的 evaluate() 在同一同步段顺序执行且无 await，evaluate() 发现 busy 时同一步直接
    // 返回已解决的拒收结果，不存在等待 I/O 或事件循环的空隙供撤权插入。
    const fileB = tempDb('l2-revoke-gap')
    const storeB = new JobStore(fileB, { busyTimeoutMs: 1 })
    const runGate = Promise.withResolvers<void>()
    let enteredRun = false
    const backendB: Backend = {
      acquire: async s => s!,
      busy: () => false,
      async run() {
        enteredRun = true
        await runGate.promise
        return { stopReason: 'refusal', text: 'busy', code: 'busy' }
      },
      async release() {},
    }
    const runnerB = new Runner(storeB, 'live:S', backendB, { maxActive: 1, timeoutMs: 5000, simulation: false, session: 'S' })
    cleanup.push(async () => { runGate.resolve(); await runnerB.stop(); storeB.close() })
    const jobB = runnerB.submit('l2-rev-1', 'work', 'S')
    await vi.waitFor(() => expect(enteredRun).toBe(true))
    runnerB.interrupt('PAIR_REVOKED')
    runGate.resolve()
    await settle()
    const recB = storeB.get('live:S', jobB.id)!
    const pausedB = storeB.pendingReview('live:S', 'S')

    const actual = JSON.stringify({
      stopDuringLock: { state: recA.state, error: recA.error, paused: pausedA, runCallsA },
      revokeDuringRunBusy: { state: recB.state, error: recB.error, paused: pausedB },
    })
    expect({ state: recA.state, error: recA.error, paused: pausedA }, actual)
      .toEqual({ state: 'cancelled', error: 'SESSION_BUSY', paused: undefined })
    expect(runCallsA).toBe(1)
    expect({ state: recB.state, error: recB.error, paused: pausedB }, actual)
      .toEqual({ state: 'uncertain', error: 'PAIR_REVOKED', paused: jobB.id })
  })

  it('状态和原因是 cancelled + SESSION_BUSY，时间线记录 queued → running → cancelled 可接受', async () => {
    const file = tempDb('l2-cancel-trace')
    const store = new JobStore(file, { busyTimeoutMs: 1 })
    let runCalls = 0
    const backend: Backend = {
      acquire: async s => s!,
      busy: () => false,
      async run() { runCalls++; return { stopReason: 'refusal', text: 'busy', code: 'busy' } },
      async release() {},
    }
    const runner = new Runner(store, 'live:S', backend, { maxActive: 1, timeoutMs: 5000, simulation: false, session: 'S' })
    cleanup.push(async () => { await runner.stop(); store.close() })
    const job = runner.submit('l2-cancel-1', 'work', 'S')
    await vi.waitFor(() => expect(runner.status(job.id).state).toBe('cancelled'))

    const final = runner.status(job.id)
    const trace = runner.trace(job.id)
    const actual = JSON.stringify({ final: { state: final.state, error: final.error }, trace, runCalls })

    expect(runCalls, actual).toBe(1)
    expect(final, actual).toMatchObject({ state: 'cancelled', error: 'SESSION_BUSY' })
    expect(trace.steps.map(s => s.phase), actual).toEqual(['queued', 'running', 'cancelled'])
    expect(trace.error, actual).toBe('SESSION_BUSY')
  })
})
