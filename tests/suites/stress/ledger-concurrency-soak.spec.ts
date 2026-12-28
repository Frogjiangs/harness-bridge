// @vitest-environment node
/**
 * W4-9 · Harness Bridge Ledger Concurrency, Scale, Crash Recovery & POSIX Scope Lock Stress Suite.
 * Targets: src/store.ts, src/runner.ts (real disk SQLite WAL + real worker_threads + real SIGKILL subprocess).
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TERMINAL } from '../../../src/protocol.ts'
import { Runner, type Backend } from '../../../src/runner.ts'
import { JobStore, JobStoreError, type State } from '../../../src/store.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 })

const STORE_URL = new URL('../../../src/store.ts', import.meta.url).href
const cleanups: Array<() => unknown> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()?.() } catch { /* best-effort cleanup */ }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }))
  return dir
}

function emitMetric(ctx: { task: { meta: object } }, name: string, data: Record<string, number | string>): void {
  ;(ctx.task.meta as Record<string, unknown>)[name] = data
  const line = `[stress-metric] ${name} ` + Object.entries(data).map(([k, v]) => `${k}=${v}`).join(' ')
  try { writeSync(2, line + '\n') } catch { /* ignore */ }
}

function fileSize(path: string): number {
  try { return statSync(path).size } catch { return 0 }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

function summarizeMs(samples: number[]): { count: number; min: number; p50: number; p95: number; p99: number; max: number } {
  const sorted = [...samples].sort((a, b) => a - b)
  const r = (n: number) => Number(n.toFixed(3))
  return {
    count: sorted.length,
    min: r(sorted[0] ?? 0),
    p50: r(percentile(sorted, 50)),
    p95: r(percentile(sorted, 95)),
    p99: r(percentile(sorted, 99)),
    max: r(sorted[sorted.length - 1] ?? 0),
  }
}

function mulberry32(seed: number): () => number {
  let state = seed | 0
  return () => {
    state = (state + 0x6D2B79F5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

async function settle(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise<void>(r => setImmediate(r))
}

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function runWorkers<T>(code: string, count: number, payloadOf: (i: number) => Record<string, unknown>): Promise<T[]> {
  const gate = new Int32Array(new SharedArrayBuffer(16))
  const workers = Array.from({ length: count }, (_, i) =>
    new Worker(code, { eval: true, workerData: { ...payloadOf(i), i, gate: gate.buffer } }),
  )
  const results = Promise.all(workers.map(w => new Promise<T>((resolve, reject) => {
    w.once('message', msg => resolve(msg as T))
    w.once('error', reject)
    w.once('exit', exitCode => {
      if (exitCode !== 0) reject(new Error(`worker exited with code ${exitCode}`))
    })
  })))
  const deadline = Date.now() + 25_000
  while (Atomics.load(gate, 1) < count && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5))
  }
  Atomics.store(gate, 0, 1)
  Atomics.notify(gate, 0)
  try {
    return await results
  } finally {
    await Promise.allSettled(workers.map(w => w.terminate()))
  }
}

describe('1. 64-way concurrent submission, state-machine soak, cancel & prune on WAL SQLite', () => {
  it('handles 64 concurrent jobs across 4 scopes & 16 sessions without overlap, lost events, or invalid state transitions', async (ctx) => {
    const dir = tempDir('hb-stress-soak64-')
    const file = join(dir, 'jobs.sqlite')
    const store = new JobStore(file)
    cleanups.push(() => store.close())

    const scopes = ['live:s0', 'live:s1', 'live:s2', 'live:s3'] as const
    const sessionsPerScope = 4
    const jobsPerScope = 16 // 4 * 16 = 64 concurrent jobs
    const random = mulberry32(20261227)

    type ActiveCall = {
      scope: string
      session: string
      idx: number
      signal: AbortSignal
      emit: (type: string, data: unknown, progress?: boolean) => void
      end: Deferred<{ stopReason: string; text: string }>
      closed: boolean
    }

    const activeCalls: ActiveCall[] = []
    const sessionBusy = new Map<string, number>()
    const overlapViolations: string[] = []
    const runners: Runner[] = []
    const submittedIds = new Map<string, string[]>()

    const t0 = performance.now()
    for (const scope of scopes) {
      const backend: Backend = {
        acquire: async sid => sid ?? `${scope}-auto`,
        run(session, text, signal, emit) {
          const key = `${scope}|${session}`
          if ((sessionBusy.get(key) ?? 0) > 0) overlapViolations.push(`overlap:${key}`)
          sessionBusy.set(key, (sessionBusy.get(key) ?? 0) + 1)
          const idx = Number(/#(\d+)$/.exec(text)?.[1] ?? -1)
          const call: ActiveCall = { scope, session, idx, signal, emit, end: deferred(), closed: false }
          activeCalls.push(call)
          emit('route', { route: 'go', endpoint: `go-${(idx % 3) + 1}` }, false)
          emit('progress', { status: 'started' }, true)
          emit('text', { chars: 32 + idx }, true)
          return call.end.promise
        },
      }
      const runner = new Runner(store, scope, backend, { maxActive: 16, maxQueued: 64, cancelMs: 250, timeoutMs: 30_000 })
      runners.push(runner)
      cleanups.push(() => runner.stop())
      const ids: string[] = []
      for (let j = 0; j < jobsPerScope; j++) {
        const sid = `sess-${j % sessionsPerScope}`
        const reqId = `soak-${scope}-${j}`
        const sub = runner.submit(reqId, `soak task #${j}`, sid)
        // Immediate idempotent retry in the same burst must return the exact same job id.
        const dup = runner.submit(reqId, `soak task #${j}`, sid)
        expect(dup.id).toBe(sub.id)
        ids.push(sub.id)
      }
      submittedIds.set(scope, ids)
    }

    // Cancel a deterministic subset of queued jobs before they start.
    const preCancelled = new Set<string>()
    for (let s = 0; s < scopes.length; s++) {
      const scope = scopes[s]!
      const runner = runners[s]!
      const ids = submittedIds.get(scope)!
      for (const k of [12, 14, 15]) {
        const c = runner.cancel(ids[k]!)
        if (c.state === 'cancelled') preCancelled.add(ids[k]!)
      }
    }

    // Drive all 64 jobs to completion with randomized completion/cancel/error order and interleaved reads.
    let rounds = 0
    while (rounds < 200) {
      rounds++
      await settle(3)
      const open = activeCalls.filter(c => !c.closed)
      if (open.length === 0) break
      for (const call of open) {
        if (random() > 0.65 && open.length > 1) continue
        call.closed = true
        const key = `${call.scope}|${call.session}`
        sessionBusy.set(key, (sessionBusy.get(key) ?? 1) - 1)
        const r = random()
        if (call.signal.aborted || r < 0.12) {
          call.end.resolve({ stopReason: 'cancelled', text: '' })
        } else if (r < 0.22) {
          call.emit('text', { chars: 12 }, true)
          call.end.resolve({ stopReason: 'error', text: 'UPSTREAM_UNAVAILABLE' })
        } else {
          call.emit('text', { chars: 64 }, true)
          call.end.resolve({ stopReason: 'end_turn', text: `done-${call.scope}-${call.idx}` })
        }
      }
      // Interleave read queries while writes are landing.
      for (const scope of scopes) {
        expect(store.list(scope, 20).length).toBeGreaterThan(0)
        void store.pendingReviews(scope)
      }
    }
    await settle(6)
    const elapsedMs = performance.now() - t0

    expect(overlapViolations).toEqual([])
    let totalCompleted = 0
    let totalCancelled = 0
    let totalFailed = 0
    let totalUncertain = 0
    for (let s = 0; s < scopes.length; s++) {
      const scope = scopes[s]!
      const ids = submittedIds.get(scope)!
      expect(store.listActive(100, scope)).toEqual([])
      for (const id of ids) {
        const job = store.get(scope, id)!
        expect(TERMINAL.has(job.state)).toBe(true)
        expect(job.startedAt).toBeLessThanOrEqual(job.updatedAt)
        expect(job.lastProgressAt).toBeLessThanOrEqual(job.updatedAt)
        expect(job.endedAt).toBeGreaterThanOrEqual(job.startedAt)
        // Terminal job must reject late events and late transitions.
        expect(store.append(scope, id, 'log', { late: true })).toBe(0)
        const evs = store.events(scope, id, 0, 1000)
        expect(evs.map(e => e.seq)).toEqual(Array.from({ length: evs.length }, (_, k) => k + 1))
        expect(job.lastSeq).toBe(evs.length)
        const tl = store.timeline(scope, id)
        expect(tl).toBeDefined()
        if (job.state === 'completed') totalCompleted++
        else if (job.state === 'cancelled') totalCancelled++
        else if (job.state === 'failed') totalFailed++
        else if (job.state === 'uncertain') totalUncertain++
      }
    }
    expect(totalCompleted + totalCancelled + totalFailed + totalUncertain).toBe(64)
    expect(totalCancelled).toBeGreaterThanOrEqual(preCancelled.size)

    // Prune completed/failed/cancelled across all scopes; unreviewed uncertain rows must survive.
    const expectedSurvivors = totalUncertain
    const pruned = store.prune(Date.now() + 60_000)
    expect(pruned).toBe(64 - expectedSurvivors)
    for (const scope of scopes) {
      const remaining = store.list(scope, 100)
      for (const rem of remaining) {
        expect(rem.state).toBe('uncertain')
        expect(store.pendingReview(scope, rem.sessionId!)).toBeDefined()
      }
    }

    emitMetric(ctx, 'soak64', {
      elapsedMs: Number(elapsedMs.toFixed(1)),
      completed: totalCompleted,
      cancelled: totalCancelled,
      failed: totalFailed,
      uncertain: totalUncertain,
      pruned,
    })
  })
})

describe('2. Multi-thread 32-way (scope, requestId) & uniquePrefix idempotency collision storm', () => {
  type SameCollision = { i: number; id?: string; created?: boolean; won?: boolean; seqs: number[]; error?: string }
  type ConflictCollision = { i: number; id?: string; created?: boolean; conflict?: boolean; error?: string }
  type CrossScopeCollision = { i: number; scope: string; id?: string; created?: boolean; elsewhere?: boolean; error?: string }

  const SAME_FP_WORKER = `
const { workerData, parentPort } = require('node:worker_threads')
const gate = new Int32Array(workerData.gate)
import(workerData.url).then(({ JobStore }) => {
  const store = new JobStore(workerData.file, { busyTimeoutMs: 15000 })
  Atomics.add(gate, 1, 1)
  Atomics.wait(gate, 0, 0, 25000)
  try {
    const { job, created } = store.create('collide-scope', 'hot-req-1', 'identical-fp')
    const won = store.transition('collide-scope', job.id, ['queued'], 'running', { sessionId: 'sess-' + workerData.i }) !== undefined
    const seqs = []
    for (let k = 0; k < workerData.appends; k++) {
      seqs.push(store.append('collide-scope', job.id, 'log', { worker: workerData.i, k }))
    }
    parentPort.postMessage({ i: workerData.i, id: job.id, created, won, seqs })
  } catch (err) {
    parentPort.postMessage({ i: workerData.i, seqs: [], error: String((err && err.stack) || err) })
  } finally {
    store.close()
  }
}).catch(err => {
  Atomics.add(gate, 1, 1)
  parentPort.postMessage({ i: workerData.i, seqs: [], error: String((err && err.stack) || err) })
})
`

  const CONFLICT_FP_WORKER = `
const { workerData, parentPort } = require('node:worker_threads')
const gate = new Int32Array(workerData.gate)
import(workerData.url).then(({ JobStore, JobStoreError }) => {
  const store = new JobStore(workerData.file, { busyTimeoutMs: 15000 })
  Atomics.add(gate, 1, 1)
  Atomics.wait(gate, 0, 0, 25000)
  try {
    const { job, created } = store.create('conflict-scope', 'hot-req-conflict', 'unique-fp-' + workerData.i)
    parentPort.postMessage({ i: workerData.i, id: job.id, created, conflict: false })
  } catch (err) {
    const conflict = err instanceof JobStoreError && err.code === 'conflict'
    parentPort.postMessage({ i: workerData.i, created: false, conflict, error: conflict ? undefined : String((err && err.stack) || err) })
  } finally {
    store.close()
  }
}).catch(err => {
  Atomics.add(gate, 1, 1)
  parentPort.postMessage({ i: workerData.i, error: String((err && err.stack) || err) })
})
`

  const CROSS_SCOPE_WORKER = `
const { workerData, parentPort } = require('node:worker_threads')
const gate = new Int32Array(workerData.gate)
import(workerData.url).then(({ JobStore }) => {
  const store = new JobStore(workerData.file, { busyTimeoutMs: 15000 })
  const scope = 'live:worker-' + workerData.i
  Atomics.add(gate, 1, 1)
  Atomics.wait(gate, 0, 0, 25000)
  try {
    const { job, created } = store.create(scope, 'cross-req-1', 'fp-cross', undefined, false, 'live:')
    parentPort.postMessage({ i: workerData.i, scope, id: job.id, created, elsewhere: false })
  } catch (err) {
    const elsewhere = err instanceof Error && err.message === 'REQUEST_USED_ELSEWHERE'
    parentPort.postMessage({ i: workerData.i, scope, created: false, elsewhere, error: elsewhere ? undefined : String((err && err.stack) || err) })
  } finally {
    store.close()
  }
}).catch(err => {
  Atomics.add(gate, 1, 1)
  parentPort.postMessage({ i: workerData.i, scope: 'live:worker-' + workerData.i, error: String((err && err.stack) || err) })
})
`

  it('32 racing threads on identical (scope, requestId): 1 creator, 1 CAS winner, 320 gap-free seqs', async (ctx) => {
    const dir = tempDir('hb-stress-collide32-')
    const file = join(dir, 'jobs.sqlite')
    const seed = new JobStore(file)
    cleanups.push(() => seed.close())

    const threads = 32
    const appends = 10
    const t0 = performance.now()
    const out = await runWorkers<SameCollision>(SAME_FP_WORKER, threads, () => ({ url: STORE_URL, file, appends }))
    const elapsedMs = performance.now() - t0

    expect(out.map(r => r.error)).toEqual(Array(threads).fill(undefined))
    expect(new Set(out.map(r => r.id)).size).toBe(1)
    expect(out.filter(r => r.created)).toHaveLength(1)
    const winners = out.filter(r => r.won)
    expect(winners).toHaveLength(1)

    const seqs = out.flatMap(r => r.seqs).sort((a, b) => a - b)
    expect(seqs).toEqual(Array.from({ length: threads * appends }, (_, k) => k + 1))

    const jobId = out[0]!.id!
    const stored = seed.get('collide-scope', jobId)!
    expect(stored.state).toBe('running')
    expect(stored.sessionId).toBe(`sess-${winners[0]!.i}`)
    expect(stored.lastSeq).toBe(threads * appends)
    expect(seed.events('collide-scope', jobId, 0, 1000).map(e => e.seq)).toEqual(seqs)

    emitMetric(ctx, 'collide32_same', {
      elapsedMs: Number(elapsedMs.toFixed(1)),
      threads,
      totalEvents: seqs.length,
    })
  })

  it('32 racing threads with conflicting fingerprints: exactly 1 wins, 31 fail with conflict, 1 row persisted', async (ctx) => {
    const dir = tempDir('hb-stress-conflict32-')
    const file = join(dir, 'jobs.sqlite')
    const seed = new JobStore(file)
    cleanups.push(() => seed.close())

    const threads = 32
    const t0 = performance.now()
    const out = await runWorkers<ConflictCollision>(CONFLICT_FP_WORKER, threads, () => ({ url: STORE_URL, file }))
    const elapsedMs = performance.now() - t0

    expect(out.map(r => r.error)).toEqual(Array(threads).fill(undefined))
    expect(out.filter(r => r.created)).toHaveLength(1)
    expect(out.filter(r => r.conflict)).toHaveLength(threads - 1)
    expect(seed.countJobs('conflict-scope')).toBe(1)

    emitMetric(ctx, 'collide32_conflict', {
      elapsedMs: Number(elapsedMs.toFixed(1)),
      winners: 1,
      conflicts: threads - 1,
    })
  })

  it('32 racing threads across distinct live:* scopes with uniquePrefix: exactly 1 wins, 31 fail REQUEST_USED_ELSEWHERE', async (ctx) => {
    const dir = tempDir('hb-stress-cross32-')
    const file = join(dir, 'jobs.sqlite')
    const seed = new JobStore(file)
    cleanups.push(() => seed.close())

    const threads = 32
    const t0 = performance.now()
    const out = await runWorkers<CrossScopeCollision>(CROSS_SCOPE_WORKER, threads, () => ({ url: STORE_URL, file }))
    const elapsedMs = performance.now() - t0

    expect(out.map(r => r.error)).toEqual(Array(threads).fill(undefined))
    const winners = out.filter(r => r.created)
    expect(winners).toHaveLength(1)
    expect(out.filter(r => r.elsewhere)).toHaveLength(threads - 1)

    const raw = new DatabaseSync(file, { readOnly: true })
    try {
      const totalRows = Number(raw.prepare("SELECT COUNT(*) AS n FROM jobs WHERE request_id = 'cross-req-1'").get()?.n ?? 0)
      expect(totalRows).toBe(1)
    } finally {
      raw.close()
    }

    emitMetric(ctx, 'collide32_uniquePrefix', {
      elapsedMs: Number(elapsedMs.toFixed(1)),
      winnerScope: winners[0]!.scope,
    })
  })
})

describe('3. 2,500-job SQLite WAL scale, latency, event fetch & WAL size lifecycle', () => {
  it('sustains 2,500 jobs + 12,000+ events with low query latency, bounded WAL growth, and exact prune retention', (ctx) => {
    const dir = tempDir('hb-stress-scale2500-')
    const file = join(dir, 'jobs.sqlite')
    const walFile = `${file}-wal`
    const shmFile = `${file}-shm`
    const store = new JobStore(file)
    cleanups.push(() => store.close())

    const scope = 'live:scale'
    const baseTime = Date.now() - 120_000
    const completedIds: string[] = []
    const uncertainIds: string[] = []
    const activeIds: string[] = []

    const memBefore = process.memoryUsage().heapUsed
    const writeStart = performance.now()

    // 2,000 completed jobs (each with 6 events = 12,000 events)
    for (let i = 0; i < 2000; i++) {
      const ts = baseTime + i * 10
      const { job } = store.create(scope, `done-${i}`, `fp-done-${i}`, ts)
      const sid = `w-${i % 32}`
      expect(store.start(scope, job.id, sid)).toBe(true)
      store.append(scope, job.id, 'status.route', { route: 'go', endpoint: `go-${(i % 4) + 1}` }, false, ts + 1)
      store.append(scope, job.id, 'progress', { status: 'started' }, true, ts + 2)
      store.append(scope, job.id, 'text', { chars: 120 }, true, ts + 3)
      store.append(scope, job.id, 'text', { chars: 240 }, true, ts + 4)
      store.append(scope, job.id, 'usage', { input: 500, output: 180 }, false, ts + 5)
      store.transition(scope, job.id, ['running'], 'completed', { result: `result payload #${i} `.repeat(4) }, ts + 6)
      completedIds.push(job.id)
    }

    // 300 failed/cancelled jobs
    for (let i = 0; i < 300; i++) {
      const ts = baseTime + 30_000 + i * 10
      const { job } = store.create(scope, `term-${i}`, `fp-term-${i}`, ts)
      const target: State = i % 2 === 0 ? 'failed' : 'cancelled'
      store.transition(scope, job.id, ['queued'], target, { error: target === 'failed' ? 'TURN_FAILED' : 'NOT_SENT' }, ts + 2)
    }

    // 150 active jobs (mix of queued / running / cancelling)
    for (let i = 0; i < 150; i++) {
      const ts = baseTime + 40_000 + i * 10
      const { job } = store.create(scope, `act-${i}`, `fp-act-${i}`, ts)
      if (i % 3 === 1) {
        store.transition(scope, job.id, ['queued'], 'running', { sessionId: `act-s-${i}` }, ts + 1)
        store.append(scope, job.id, 'text', { chars: 42 }, true, ts + 2)
      } else if (i % 3 === 2) {
        store.transition(scope, job.id, ['queued'], 'running', { sessionId: `act-s-${i}` }, ts + 1)
        store.transition(scope, job.id, ['running'], 'cancelling', undefined, ts + 2)
      }
      activeIds.push(job.id)
    }

    // 50 unreviewed uncertain jobs bound to distinct sessions (must NEVER be pruned)
    for (let i = 0; i < 50; i++) {
      const ts = baseTime + 50_000 + i * 10
      const { job } = store.create(scope, `unc-${i}`, `fp-unc-${i}`, ts)
      store.transition(scope, job.id, ['queued'], 'running', { sessionId: `unc-s-${i}` }, ts + 1)
      store.transition(scope, job.id, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' }, ts + 2)
      uncertainIds.push(job.id)
    }

    const writeElapsedMs = performance.now() - writeStart
    const dbBytesBefore = fileSize(file)
    const walBytesBefore = fileSize(walFile)
    const shmBytesBefore = fileSize(shmFile)

    expect(store.countJobs(scope)).toBe(2500)
    expect(store.listActive(1000, scope)).toHaveLength(150)
    expect(store.pendingReviews(scope).size).toBe(50)

    // Latency measurements: point lookup, requestId lookup, events fetch, paginated list, listActive, pendingReviews
    const getSamples: number[] = []
    const byReqSamples: number[] = []
    const eventSamples: number[] = []
    for (let i = 0; i < 200; i++) {
      const idx = (i * 9) % completedIds.length
      const id = completedIds[idx]!
      let t = performance.now()
      const got = store.get(scope, id)
      getSamples.push(performance.now() - t)
      expect(got?.state).toBe('completed')

      t = performance.now()
      const reqGot = store.getByRequest(scope, `done-${idx}`)
      byReqSamples.push(performance.now() - t)
      expect(reqGot?.id).toBe(id)

      t = performance.now()
      const evs = store.events(scope, id, 0, 100)
      eventSamples.push(performance.now() - t)
      expect(evs).toHaveLength(6) // 1 status:running from start() + 5 appended
    }

    const listPageSamples: number[] = []
    let cursor: string | undefined
    let walked = 0
    for (let p = 0; p < 50; p++) {
      const t = performance.now()
      const page = store.list(scope, 50, cursor)
      listPageSamples.push(performance.now() - t)
      walked += page.length
      if (page.length < 50) break
      cursor = page[page.length - 1]!.id
    }
    expect(walked).toBe(2500)

    const tActive = performance.now()
    const activeRows = store.listActive(1000, scope)
    const activeMs = performance.now() - tActive
    expect(activeRows).toHaveLength(150)

    const tReview = performance.now()
    const reviews = store.pendingReviews(scope)
    const reviewMs = performance.now() - tReview
    expect(reviews.size).toBe(50)

    // Prune all eligible terminal jobs; active (150) + unreviewed uncertain (50) = 200 MUST survive.
    const tPrune = performance.now()
    const pruned = store.prune(Date.now() + 60_000, scope)
    const pruneMs = performance.now() - tPrune
    expect(pruned).toBe(2300)
    expect(store.countJobs(scope)).toBe(200)
    expect(store.listActive(1000, scope)).toHaveLength(150)
    expect(store.pendingReviews(scope).size).toBe(50)

    const walBytesAfterPrune = fileSize(walFile)
    store.close()
    const dbBytesAfterClose = fileSize(file)
    const walBytesAfterClose = fileSize(walFile)

    // Reopen and verify every surviving active & uncertain job intact + zero orphaned job_events.
    const reopened = new JobStore(file)
    cleanups.push(() => reopened.close())
    expect(reopened.countJobs(scope)).toBe(200)
    for (const id of activeIds.slice(0, 10)) expect(reopened.get(scope, id)).toBeDefined()
    for (const id of uncertainIds) expect(reopened.get(scope, id)?.state).toBe('uncertain')

    const raw = new DatabaseSync(file, { readOnly: true })
    try {
      const orphanEvents = Number(raw.prepare('SELECT COUNT(*) AS n FROM job_events e LEFT JOIN jobs j ON j.n = e.job WHERE j.n IS NULL').get()?.n ?? -1)
      expect(orphanEvents).toBe(0)
    } finally {
      raw.close()
    }

    const memDeltaMb = (process.memoryUsage().heapUsed - memBefore) / (1024 * 1024)
    const getStat = summarizeMs(getSamples)
    const reqStat = summarizeMs(byReqSamples)
    const evStat = summarizeMs(eventSamples)
    const pageStat = summarizeMs(listPageSamples)

    // Sanity bounds so extreme O(N^2) regressions are caught immediately.
    expect(getStat.p99).toBeLessThan(50)
    expect(reqStat.p99).toBeLessThan(50)
    expect(evStat.p99).toBeLessThan(50)
    expect(pageStat.p99).toBeLessThan(100)

    emitMetric(ctx, 'scale2500', {
      writeMs: Number(writeElapsedMs.toFixed(1)),
      jobsPerSec: Math.round(2500 / (writeElapsedMs / 1000)),
      getP50ms: getStat.p50,
      getP95ms: getStat.p95,
      getP99ms: getStat.p99,
      reqP99ms: reqStat.p99,
      evP99ms: evStat.p99,
      pageP99ms: pageStat.p99,
      activeMs: Number(activeMs.toFixed(2)),
      reviewMs: Number(reviewMs.toFixed(2)),
      pruneMs: Number(pruneMs.toFixed(2)),
      dbBeforeKB: Number((dbBytesBefore / 1024).toFixed(1)),
      walBeforeKB: Number((walBytesBefore / 1024).toFixed(1)),
      shmBeforeKB: Number((shmBytesBefore / 1024).toFixed(1)),
      walAfterPruneKB: Number((walBytesAfterPrune / 1024).toFixed(1)),
      dbAfterCloseKB: Number((dbBytesAfterClose / 1024).toFixed(1)),
      walAfterCloseKB: Number((walBytesAfterClose / 1024).toFixed(1)),
      heapDeltaMB: Number(memDeltaMb.toFixed(2)),
    })
  })
})

describe('4. Abrupt SIGKILL crash recovery & pendingReview multi-scope/multi-session isolation', () => {
  it('recovers WAL state after SIGKILL, isolates pendingReview across scopes/sessions, and enforces double-uncertain sequencing', () => {
    const dir = tempDir('hb-stress-sigkill-')
    const file = join(dir, 'jobs.sqlite')

    const childScript = `
      import { JobStore } from ${JSON.stringify(STORE_URL)};
      const store = new JobStore(${JSON.stringify(file)});
      const out = {};
      const now = 1_760_000_000_000;
      // scope-a: queued (must recover to cancelled:NOT_SENT, no review hold)
      out.aQueued = store.create('scope-a', 'aq', 'fp-aq', now).job.id;
      // scope-a, sess-1: running with output (must recover to uncertain:PREVIOUS_OWNER_LOST -> holds sess-1)
      out.aRun1 = store.create('scope-a', 'ar1', 'fp-ar1', now + 1).job.id;
      store.start('scope-a', out.aRun1, 'sess-1');
      store.append('scope-a', out.aRun1, 'text', { chars: 88 }, true, now + 2);
      // scope-a, sess-2: cancelling (must recover to uncertain:PREVIOUS_OWNER_LOST -> holds sess-2)
      out.aCancel2 = store.create('scope-a', 'ac2', 'fp-ac2', now + 3).job.id;
      store.start('scope-a', out.aCancel2, 'sess-2');
      store.transition('scope-a', out.aCancel2, ['running'], 'cancelling', undefined, now + 4);
      // scope-a, sess-3: TWO uncertain jobs (one already uncertain, one running -> recovers to 2nd uncertain!)
      out.aUnc3a = store.create('scope-a', 'au3a', 'fp-au3a', now + 5).job.id;
      store.start('scope-a', out.aUnc3a, 'sess-3');
      store.transition('scope-a', out.aUnc3a, ['running'], 'uncertain', { error: 'CANCEL_NOT_CONFIRMED' }, now + 6);
      out.aUnc3b = store.create('scope-a', 'au3b', 'fp-au3b', now + 7).job.id;
      store.start('scope-a', out.aUnc3b, 'sess-3');
      // scope-a, sess-4: completed (no hold)
      out.aDone4 = store.create('scope-a', 'ad4', 'fp-ad4', now + 8).job.id;
      store.start('scope-a', out.aDone4, 'sess-4');
      store.transition('scope-a', out.aDone4, ['running'], 'completed', { result: 'confirmed-ok' }, now + 9);
      // scope-b, sess-1: running (same sessionId in OTHER scope — must stay completely isolated!)
      out.bRun1 = store.create('scope-b', 'br1', 'fp-br1', now + 10).job.id;
      store.start('scope-b', out.bRun1, 'sess-1');
      store.append('scope-b', out.bRun1, 'text', { chars: 99 }, true, now + 11);

      process.stdout.write(JSON.stringify(out) + '\\n');
      // Hard SIGKILL without store.close() -> un-checkpointed WAL crash simulation.
      process.kill(process.pid, 'SIGKILL');
    `

    let stdout = ''
    try {
      stdout = execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
        encoding: 'utf8',
        windowsHide: true,
      })
    } catch (err) {
      const e = err as { stdout?: string; signal?: string | null; status?: number | null }
      stdout = String(e.stdout ?? '')
      expect(e.signal === 'SIGKILL' || e.status !== 0).toBe(true)
    }

    const ids = JSON.parse(stdout.trim()) as {
      aQueued: string; aRun1: string; aCancel2: string
      aUnc3a: string; aUnc3b: string; aDone4: string; bRun1: string
    }

    const store = new JobStore(file)
    cleanups.push(() => store.close())

    // Opening the crashed journal alone MUST NOT mutate any active job state.
    expect(store.get('scope-a', ids.aQueued)?.state).toBe('queued')
    expect(store.get('scope-a', ids.aRun1)?.state).toBe('running')
    expect(store.get('scope-a', ids.aCancel2)?.state).toBe('cancelling')
    expect(store.get('scope-b', ids.bRun1)?.state).toBe('running')

    const noopBackend: Backend = {
      acquire: async s => s ?? 'auto',
      run: async () => ({ stopReason: 'end_turn', text: 'ok' }),
    }
    const runnerA = new Runner(store, 'scope-a', noopBackend, { session: 'sess-1' })
    cleanups.push(() => runnerA.stop())
    runnerA.recover()

    // 1. Scope-A recovered deterministically; Scope-B untouched!
    expect(store.get('scope-a', ids.aQueued)).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
    expect(store.get('scope-a', ids.aRun1)).toMatchObject({ state: 'uncertain', error: 'PREVIOUS_OWNER_LOST', sessionId: 'sess-1' })
    expect(store.get('scope-a', ids.aCancel2)).toMatchObject({ state: 'uncertain', error: 'PREVIOUS_OWNER_LOST', sessionId: 'sess-2' })
    expect(store.get('scope-a', ids.aUnc3a)).toMatchObject({ state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED', sessionId: 'sess-3' })
    expect(store.get('scope-a', ids.aUnc3b)).toMatchObject({ state: 'uncertain', error: 'PREVIOUS_OWNER_LOST', sessionId: 'sess-3' })
    expect(store.get('scope-a', ids.aDone4)).toMatchObject({ state: 'completed', result: 'confirmed-ok', sessionId: 'sess-4' })
    expect(store.get('scope-b', ids.bRun1)?.state).toBe('running')

    // 2. pendingReview isolation across scopes & sessions.
    expect(store.pendingReview('scope-a', 'sess-1')).toBe(ids.aRun1)
    expect(store.pendingReview('scope-a', 'sess-2')).toBe(ids.aCancel2)
    expect(store.pendingReview('scope-a', 'sess-3')).toBe(ids.aUnc3a) // oldest unreviewed
    expect(store.pendingReview('scope-a', 'sess-4')).toBeUndefined()
    expect(store.pendingReview('scope-b', 'sess-1')).toBeUndefined()

    const mapA = store.pendingReviews('scope-a')
    expect(Object.fromEntries(mapA)).toEqual({
      'sess-1': ids.aRun1,
      'sess-2': ids.aCancel2,
      'sess-3': ids.aUnc3a,
    })

    // 3. Cross-scope acknowledge MUST NOT leak across scopes.
    expect(store.acknowledge('scope-b', ids.aRun1)).toBe(false)
    expect(store.pendingReview('scope-a', 'sess-1')).toBe(ids.aRun1)

    // 4. Double-uncertain session (sess-3): acknowledging #1 MUST advance to #2, NOT release sess-3!
    expect(store.acknowledge('scope-a', ids.aUnc3a)).toBe(true)
    expect(store.acknowledge('scope-a', ids.aUnc3a)).toBe(false) // idempotent
    expect(store.pendingReview('scope-a', 'sess-3')).toBe(ids.aUnc3b)
    // prune() MUST delete aQueued, aDone4, and acknowledged aUnc3a, while keeping unreviewed aRun1, aCancel2, aUnc3b!
    expect(store.prune(Date.now() + 86_400_000, 'scope-a')).toBe(3)
    expect(store.get('scope-a', ids.aUnc3a)).toBeUndefined()
    expect(store.get('scope-a', ids.aUnc3b)?.state).toBe('uncertain')
    expect(store.get('scope-a', ids.aRun1)?.state).toBe('uncertain')
    expect(store.get('scope-a', ids.aCancel2)?.state).toBe('uncertain')
    expect(store.get('scope-b', ids.bRun1)?.state).toBe('running')

    // Acknowledging #2 finally clears sess-3 hold without touching sess-1 or sess-2.
    expect(store.acknowledge('scope-a', ids.aUnc3b)).toBe(true)
    expect(store.pendingReview('scope-a', 'sess-3')).toBeUndefined()
    expect(store.pendingReview('scope-a', 'sess-1')).toBe(ids.aRun1)
    expect(store.pendingReview('scope-a', 'sess-2')).toBe(ids.aCancel2)

    // 5. listOpen cursor pagination remains anchored even if cursor row closes between pages.
    const page1 = store.listOpen('scope-a')
    expect(page1.map(j => j.id)).toEqual([ids.aRun1, ids.aCancel2])
    expect(store.acknowledge('scope-a', ids.aRun1)).toBe(true)
    // aRun1 is now reviewed (no longer open), yet still anchors cursor -> aCancel2 still returned!
    expect(store.listOpen('scope-a', ids.aRun1).map(j => j.id)).toEqual([ids.aCancel2])
  })
})

describe('5. POSIX claimScope mutual exclusion under concurrent #scheduleOwnerSweep()', () => {
  type LockReport = {
    i: number
    acquired: number
    alreadyEnabled: number
    overlapDetected: number
    maxObservedHolders: number
    error?: string
  }

  // Multiple threads open/close JobStore (triggering #scheduleOwnerSweep -> sweepOwnerFile) while
  // hammering claimScope('shared-scope') / hold / release. Mutual exclusion requires holders <= 1 ALWAYS.
  const SCOPE_LOCK_WORKER = `
const { workerData, parentPort } = require('node:worker_threads')
const gate = new Int32Array(workerData.gate)
const lockState = new Int32Array(workerData.lockState)
const sleep = ms => new Promise(r => setTimeout(r, ms))

import(workerData.url).then(async ({ JobStore }) => {
  Atomics.add(gate, 1, 1)
  Atomics.wait(gate, 0, 0, 25000)
  let acquired = 0
  let alreadyEnabled = 0
  let overlapDetected = 0
  let maxObservedHolders = 0
  try {
    for (let round = 0; round < workerData.rounds; round++) {
      // Fresh JobStore triggers #scheduleOwnerSweep() via setImmediate while peers claim/release the scope.
      const store = new JobStore(workerData.file, { busyTimeoutMs: 5000 })
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          let release
          try {
            release = store.claimScope('shared-hot-scope')
          } catch (err) {
            if (err instanceof Error && err.message === 'ALREADY_ENABLED') {
              alreadyEnabled++
              await sleep(1)
              continue
            }
            throw err
          }
          acquired++
          const nowHolders = Atomics.add(lockState, 0, 1) + 1
          if (nowHolders > maxObservedHolders) maxObservedHolders = nowHolders
          if (nowHolders > 1) overlapDetected++
          // Hold across a couple event-loop ticks so sweeping/competing threads overlap the lock window.
          await sleep(2)
          Atomics.sub(lockState, 0, 1)
          release()
        }
      } finally {
        store.close()
      }
    }
    parentPort.postMessage({ i: workerData.i, acquired, alreadyEnabled, overlapDetected, maxObservedHolders })
  } catch (err) {
    parentPort.postMessage({
      i: workerData.i, acquired, alreadyEnabled, overlapDetected, maxObservedHolders,
      error: String((err && err.stack) || err),
    })
  }
}).catch(err => {
  Atomics.add(gate, 1, 1)
  parentPort.postMessage({ i: workerData.i, acquired: 0, alreadyEnabled: 0, overlapDetected: 0, maxObservedHolders: 0, error: String((err && err.stack) || err) })
})
`

  it('never permits two concurrent threads to hold claimScope(sameScope) simultaneously while owner-file sweep runs', async (ctx) => {
    const dir = tempDir('hb-stress-claimscope-')
    const file = join(dir, 'jobs.sqlite')
    const seed = new JobStore(file)
    seed.close()

    const lockState = new SharedArrayBuffer(16)
    const threads = 8
    const rounds = 25
    const t0 = performance.now()
    const out = await runWorkers<LockReport>(SCOPE_LOCK_WORKER, threads, () => ({
      url: STORE_URL,
      file,
      rounds,
      lockState,
    }))
    const elapsedMs = performance.now() - t0

    const totalAcquired = out.reduce((s, r) => s + r.acquired, 0)
    const totalBusy = out.reduce((s, r) => s + r.alreadyEnabled, 0)
    const totalOverlaps = out.reduce((s, r) => s + r.overlapDetected, 0)
    const maxHolders = Math.max(0, ...out.map(r => r.maxObservedHolders))
    const errors = out.filter(r => r.error !== undefined).map(r => ({ i: r.i, error: r.error }))

    emitMetric(ctx, 'claimScope_posix', {
      elapsedMs: Number(elapsedMs.toFixed(1)),
      threads,
      acquired: totalAcquired,
      alreadyEnabled: totalBusy,
      overlaps: totalOverlaps,
      maxHolders,
      errorCount: errors.length,
      firstError: errors[0]?.error?.split('\n')[0] ?? 'none',
    })

    expect(
      errors,
      `claimScope threw unexpected non-ALREADY_ENABLED errors (overlaps=${totalOverlaps}, maxHolders=${maxHolders}): ${JSON.stringify(errors)}`,
    ).toEqual([])
    expect(totalAcquired).toBeGreaterThan(0)
    // Hard mutual-exclusion invariant: at most 1 owner may hold claimScope(sameScope) at any instant.
    expect(totalOverlaps, `POSIX split-brain detected: ${totalOverlaps} overlaps, maxHolders=${maxHolders}`).toBe(0)
    expect(maxHolders).toBeLessThanOrEqual(1)
  })
})
