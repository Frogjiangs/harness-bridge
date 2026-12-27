/**
 * R6 · N05 regressions:
 * - Atomic in-transaction rollback in JobStore.start() when mayDispatch turns false before COMMIT.
 * - Explicit RunnerConfig.releaseSlotOnUnconfirmed (true frees slot while holding session lock; false holds both).
 * - JobStore.list() n DESC + jobs_by_scope_n index upgrade & 0.2.15 backward compatibility.
 * - Pre-send journal error yields JOURNAL_UNAVAILABLE (not BACKEND_ERROR).
 * - Per-page transaction recovery keeps exact per-job state classification.
 * - Smart Flash reload/unload after dispatch (endpoint marker / sent) becomes uncertain; unsent stays failed.
 * - Idle sweep of stale `.owner-<hash>` lock files with two live OS processes present.
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Runner, type Backend } from '../../../src/runner.ts'
import { JobStore } from '../../../src/store.ts'
import { closeAll, harness, journal, settle } from './kit.ts'

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await closeAll()
})

const ownerFiles = (file: string) => {
  const prefix = basename(file) + '.owner-'
  return readdirSync(dirname(file)).filter(name => name.startsWith(prefix) && /^[0-9a-f]{64}$/.test(name.slice(prefix.length)))
}

describe('N05 · dispatch state machine & journal regressions', () => {
  it('rolls back start() inside the transaction when mayDispatch becomes false before COMMIT, keeping the row queued', async () => {
    const file = journal()
    const store = new JobStore(file, { busyTimeoutMs: 1 })
    const runs: string[] = []
    const backend: Backend = {
      async acquire(s) { return s ?? 'S' },
      async run(s) { runs.push(s); return { stopReason: 'end_turn', text: 'ok' } },
      async release() {},
    }
    const runner = new Runner(store, 'n05-tx', backend, { maxActive: 1, simulation: false })
    let checks = 0
    // Call 1 (before acquire): true; Call 2 (before start): true; Call 3 (inside start tx before COMMIT): false!
    const job = runner.submit('r-tx', 'work', 'S', () => ++checks < 3)
    const other = new DatabaseSync(file)
    try {
      await settle()
      expect(runs).toEqual([])
      expect(checks).toBe(3)
      expect(runner.status(job.id)).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
      expect(store.pendingReview('n05-tx', 'S')).toBeUndefined()
      expect(store.timeline('n05-tx', job.id)?.phases.runningAt).toBeUndefined()

      // Direct store.start() check: if guard refuses inside transaction, row stays queued (not running) on disk.
      const queued = store.create('n05-tx', 'r-direct', 'fp-direct').job
      expect(store.start('n05-tx', queued.id, 'S', () => false)).toBe(false)
      expect(store.get('n05-tx', queued.id)).toMatchObject({ state: 'queued', lastSeq: 0 })
      expect(store.events('n05-tx', queued.id)).toEqual([])
      other.exec('BEGIN IMMEDIATE')
      other.exec('COMMIT')
    } finally {
      other.close()
      await runner.stop()
      store.close()
    }
  })

  it('releaseSlotOnUnconfirmed controls slot release independently of simulation while always holding the session lock', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // Explicit releaseSlotOnUnconfirmed: true (even with simulation: true) frees slot for session B, holds A's session lock.
    const free = harness({ maxActive: 1, cancelMs: 20, simulation: true, releaseSlotOnUnconfirmed: true })
    const a1 = free.runner.submit('a1', 'work', 'A')
    const a2 = free.runner.submit('a2', 'work', 'A')
    const b1 = free.runner.submit('b1', 'work', 'B')
    await settle()
    free.runner.cancel(a1.id)
    vi.advanceTimersByTime(20)
    await settle()
    expect(free.runner.status(a1.id)).toMatchObject({ state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED' })
    // B takes the freed slot immediately; A's second job stays queued and review is not ready yet.
    expect(free.runs()).toEqual(['A', 'B'])
    expect(free.runner.status(b1.id).state).toBe('running')
    expect(free.runner.status(a2.id).state).toBe('queued')
    expect(free.runner.hasInFlight()).toBe(true)
    expect(() => free.runner.acknowledge(a1.id)).toThrow('REVIEW_NOT_READY')
    free.turn(1).finish('end_turn', 'ok')
    await settle()
    expect(free.runner.status(b1.id).state).toBe('completed')
    // Once A's dead turn finally returns, its session is released, a2 meets the review hold, and owner can acknowledge.
    free.turn(0).finish('cancelled')
    await settle()
    expect(free.log).toContain('release:A')
    expect(free.runner.status(a2.id)).toMatchObject({ state: 'failed', error: 'SESSION_MUST_RECONCILE' })
    free.runner.acknowledge(a1.id)
    expect(free.store.pendingReview(free.scope, 'A')).toBeUndefined()

    // Explicit releaseSlotOnUnconfirmed: false (even with simulation: false) keeps slot occupied until turn settles.
    const held = harness({ maxActive: 1, cancelMs: 20, simulation: false, releaseSlotOnUnconfirmed: false })
    const x = held.runner.submit('x', 'work', 'X')
    const y = held.runner.submit('y', 'work', 'Y')
    await settle()
    held.runner.cancel(x.id)
    vi.advanceTimersByTime(20)
    await settle()
    expect(held.runner.status(x.id)).toMatchObject({ state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED' })
    expect(held.runner.status(y.id).state).toBe('queued')
    expect(held.runs()).toEqual(['X'])
    held.turn(0).finish('cancelled')
    await settle()
    expect(held.runs()).toEqual(['X', 'Y'])
  })

  it('adds jobs_by_scope_n in place on a 0.2.15 journal while remaining openable by 0.2.15', () => {
    const file = journal()
    const s = new JobStore(file)
    s.create('s', 'r1', 'fp', 300)
    s.create('s', 'r2', 'fp', 100) // clock stepped backwards
    expect(s.list('s').map(j => j.requestId)).toEqual(['r2', 'r1'])
    s.close()

    const raw = new DatabaseSync(file)
    try {
      // 0.2.15 checks the original 4 tables + 4 indexes (= 8) and schema = '1'; new index is strictly additive.
      const v0215Count = raw.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE
        (type='table' AND name IN ('job_store_meta','jobs','reviewed_jobs','job_events')) OR
        (type='index' AND name IN ('jobs_by_scope','jobs_by_session','jobs_active','jobs_ended'))`).get()!.n
      expect(v0215Count).toBe(8)
      const hasNew = raw.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='jobs_by_scope_n'").get()
      expect(hasNew).toBeDefined()
      expect(raw.prepare("SELECT value FROM job_store_meta WHERE key='schema'").get()?.value).toBe('1')
    } finally {
      raw.close()
    }
  })

  it('marks Smart Flash reload/unload as uncertain once dispatched (route marker or sent), and failed when unsent', async () => {
    const file = journal()
    const store = new JobStore(file)
    const outcomes: Array<{ route?: boolean; result: { stopReason: string; text: string; code?: string; sent?: boolean } }> = [
      { route: true, result: { stopReason: 'error', text: 'reloaded', code: 'SUBSCRIPTION_RELOADED' } },
      { route: false, result: { stopReason: 'error', text: 'reloaded', code: 'SUBSCRIPTION_RELOADED', sent: true } },
      { route: false, result: { stopReason: 'error', text: 'unloaded', code: 'SUBSCRIPTION_UNAVAILABLE', sent: true } },
      { route: false, result: { stopReason: 'error', text: 'unsent reload', code: 'SUBSCRIPTION_RELOADED' } },
      { route: false, result: { stopReason: 'refusal', text: 'unsent unavail', code: 'subscription-unavailable' } },
      // Normal provider failure after route marker stays failed (e.g. 429 TURN_FAILED), not uncertain.
      { route: true, result: { stopReason: 'error', text: '429', code: 'TURN_FAILED', sent: true } },
    ]
    const backend: Backend = {
      async acquire(s) { return s! },
      async run(_s, _text, _signal, emit) {
        const next = outcomes.shift()!
        if (next.route) emit('route', { route: 'go', endpoint: 'go-1' }, false)
        return next.result
      },
      async release() {},
    }
    const runner = new Runner(store, 'n05-reload', backend, { maxActive: 2, simulation: false })
    try {
      const ids = ['sent-marker', 'sent-flag', 'sent-unavail', 'unsent-reload', 'unsent-unavail', 'sent-turn-failed']
        .map((req, i) => runner.submit(req, 'work', `s${i}`).id)
      await settle(16)
      expect(ids.map(id => {
        const s = runner.status(id)
        return { state: s.state, error: s.error, held: !!store.pendingReview('n05-reload', s.sessionId!) }
      })).toEqual([
        { state: 'uncertain', error: 'SUBSCRIPTION_RELOADED', held: true },
        { state: 'uncertain', error: 'SUBSCRIPTION_RELOADED', held: true },
        { state: 'uncertain', error: 'SUBSCRIPTION_UNAVAILABLE', held: true },
        { state: 'failed', error: 'SUBSCRIPTION_RELOADED', held: false },
        { state: 'failed', error: 'SUBSCRIPTION_UNAVAILABLE', held: false },
        { state: 'failed', error: 'TURN_FAILED', held: false },
      ])
    } finally {
      await runner.stop()
      store.close()
    }
  })

  it('sweeps stale .owner-* lock files in idle slices without disturbing another live process’s lock', async () => {
    const file = journal()
    const init = new JobStore(file)
    // Create and release several stale owner lock files from prior sessions.
    for (let i = 0; i < 6; i++) init.claimScope(`live:stale-${i}`)()
    // Also create a burst of synthetic stale files to verify batched non-blocking sweep.
    for (let i = 0; i < 20; i++) {
      writeFileSync(`${file}.owner-${String(i).padStart(64, '0')}`, '')
    }
    init.close()

    // Spawn a second real OS process holding live:held-by-peer via JobStore.claimScope.
    const childCode = `
      import { JobStore } from ${JSON.stringify(new URL('../../../src/store.ts', import.meta.url).href)};
      const store = new JobStore(process.argv[1]);
      const release = store.claimScope('live:held-by-peer');
      process.stdout.write('LOCKED\\n');
      process.stdin.resume();
      process.stdin.on('data', () => { release(); store.close(); process.exit(0); });
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, file], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)))
    try {
      await new Promise<void>((resolve, reject) => {
        let out = ''
        child.stdout.on('data', chunk => {
          out += String(chunk)
          if (out.includes('LOCKED')) resolve()
        })
        child.once('exit', code => reject(new Error(`child exited early (${code}): ${stderr}`)))
      })

      // Opening a fresh JobStore and claiming another scope stays fast (sweep is deferred/batched).
      const t0 = performance.now()
      const parent = new JobStore(file)
      const releaseParent = parent.claimScope('live:held-by-parent')
      const openAndClaimMs = performance.now() - t0
      expect(openAndClaimMs).toBeLessThan(500)
      try {
        // Every stale owner file is swept; both live processes' owner files remain intact.
        await vi.waitFor(() => {
          expect(ownerFiles(file)).toHaveLength(2)
        }, { timeout: 5_000 })
        // The peer's lock was never disrupted: claiming the peer's scope still fails ALREADY_ENABLED.
        expect(() => parent.claimScope('live:held-by-peer')).toThrow('ALREADY_ENABLED')

        // Release peer cleanly; next claimScope sweeps the peer's now-stale owner file too.
        child.stdin.write('stop\n')
        expect(await exited).toBe(0)
        const releaseThird = parent.claimScope('live:third')
        try {
          await vi.waitFor(() => {
            expect(ownerFiles(file)).toHaveLength(2) // held-by-parent + third only
          }, { timeout: 5_000 })
        } finally {
          releaseThird()
        }
      } finally {
        releaseParent()
        parent.close()
      }

      // Fresh startup sweeps the remaining released owner files down to 0.
      const finalStore = new JobStore(file)
      try {
        await vi.waitFor(() => {
          expect(ownerFiles(file)).toEqual([])
        }, { timeout: 5_000 })
      } finally {
        finalStore.close()
      }
      expect(existsSync(file)).toBe(true)
    } finally {
      if (child.exitCode === null) {
        child.kill()
        await exited
      }
    }
  }, 20_000)

  it('enforces cross-session requestId uniqueness atomically inside create() across two interleaved connections', async () => {
    const file = journal()
    const storeA = new JobStore(file)
    const storeB = new JobStore(file)
    const runsA: string[] = []
    const runsB: string[] = []
    const runnerA = new Runner(storeA, 'live:s-a', {
      async acquire(s) { return s! },
      async run(s, text) { runsA.push(`${s}:${text}`); return { stopReason: 'end_turn', text: 'ok' } },
    }, { maxActive: 1, simulation: false, session: 's-a' })
    const runnerB = new Runner(storeB, 'live:s-b', {
      async acquire(s) { return s! },
      async run(s, text) { runsB.push(`${s}:${text}`); return { stopReason: 'end_turn', text: 'ok' } },
    }, { maxActive: 1, simulation: false, session: 's-b' })
    try {
      // Interleave right after runnerB's pre-check (hasRequestElsewhere returned false):
      // runnerA commits ('live:s-a', 'race-req') before runnerB reaches storeB.create().
      const realElsewhere = storeB.hasRequestElsewhere.bind(storeB)
      let aJobId = ''
      vi.spyOn(storeB, 'hasRequestElsewhere').mockImplementationOnce((scope, reqId, prefix) => {
        const seen = realElsewhere(scope, reqId, prefix)
        expect(seen).toBe(false)
        aJobId = runnerA.submit(reqId, 'task from A', 's-a').id
        return seen
      })
      expect(() => runnerB.submit('race-req', 'task from B', 's-b')).toThrow('REQUEST_USED_ELSEWHERE')
      await settle(16)
      // Refusal leaves zero rows for session B; session A runs once and replays cleanly.
      expect(storeB.getByRequest('live:s-b', 'race-req')).toBeUndefined()
      expect(storeB.list('live:s-b')).toEqual([])
      expect(runsA).toEqual(['s-a:task from A'])
      expect(runsB).toEqual([])
      expect(runnerA.submit('race-req', 'task from A', 's-a')).toMatchObject({ id: aJobId, state: 'completed' })

      // Real multi-connection race across two threads on the same SQLite file:
      // both connections call create(..., 'live:') on the same requestId at the same instant.
      const storeUrl = new URL('../../../src/store.ts', import.meta.url).href
      const workerCode = `
        import { parentPort, workerData } from 'node:worker_threads';
        import { JobStore } from ${JSON.stringify(storeUrl)};
        const { file, scope, rounds, gate } = workerData;
        const view = new Int32Array(gate);
        const s = new JobStore(file);
        const out = [];
        try {
          for (let i = 0; i < rounds; i++) {
            const req = 'concurrent-' + i;
            Atomics.add(view, i, 1);
            while (Atomics.load(view, i) < 2) { /* spin until both threads enter together */ }
            try {
              const r = s.create(scope, req, 'fp-' + i, undefined, false, 'live:');
              out.push({ i, ok: true, id: r.job.id, created: r.created });
            } catch (e) {
              out.push({ i, ok: false, message: e instanceof Error ? e.message : String(e) });
            }
          }
        } finally {
          s.close();
        }
        parentPort.postMessage(out);
      `
      const rounds = 20
      const gate = new SharedArrayBuffer(rounds * 4)
      type Outcome = { i: number; ok: boolean; id?: string; created?: boolean; message?: string }
      const runWorker = (scope: string) => new Promise<Outcome[]>((resolve, reject) => {
        const w = new Worker(workerCode, { eval: true, workerData: { file, scope, rounds, gate } })
        w.once('message', resolve)
        w.once('error', reject)
        w.once('exit', code => { if (code !== 0) reject(new Error(`worker exit ${code}`)) })
      })
      const [resA, resB] = await Promise.all([runWorker('live:w-a'), runWorker('live:w-b')])
      for (let i = 0; i < rounds; i++) {
        const a = resA[i]!, b = resB[i]!
        expect(a.ok !== b.ok, `round ${i}: ${JSON.stringify({ a, b })}`).toBe(true)
        const winner = a.ok ? { scope: 'live:w-a', id: a.id! } : { scope: 'live:w-b', id: b.id! }
        const loser = a.ok ? { scope: 'live:w-b', err: b.message } : { scope: 'live:w-a', err: a.message }
        expect(loser.err).toBe('REQUEST_USED_ELSEWHERE')
        expect(storeA.getByRequest(loser.scope, `concurrent-${i}`)).toBeUndefined()
        // Same-session replay on the winner still returns the original receipt without creating a duplicate.
        expect(storeA.create(winner.scope, `concurrent-${i}`, `fp-${i}`, undefined, false, 'live:'))
          .toMatchObject({ created: false, job: { id: winner.id } })
      }
    } finally {
      await runnerA.stop()
      await runnerB.stop()
      storeA.close()
      storeB.close()
    }
  }, 20_000)
})
