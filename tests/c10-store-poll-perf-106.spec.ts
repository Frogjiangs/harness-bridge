/**
 * C10 + P0 #2 + P1 #4 (0.4.106):
 * 1. Direct wait-event lookup in JobStore.timeline() / Runner.trace() / desktop.control()
 *    — eliminates 64 × 1,000 job_events materialization & JSON.parse on 2 s panel polls,
 *    while preserving exact phase order, ended-before-wait, rolled-out wait absence,
 *    legacy fallback gaps, and removing redundant JSON.parse(JSON.stringify(response)).
 * 2. Lightweight list/listOpen column projection (no large result body loaded and dropped),
 *    chunked open-list pagination, precompiled hot-path prepared statements, and idempotent
 *    partial indexes covering listOpen / pendingReviews without indexing ordinary progress events.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { isRemoteJsonValue } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseView } from '../src/client/remote.ts'
import { createDesktopHost } from '../src/desktop.ts'
import { jobs, type JobsOptions } from '../src/job-api.ts'
import { Runner, type Backend } from '../src/runner.ts'
import { JobStore } from '../src/store.ts'

vi.mock('../src/desktop-remote.ts', () => ({ registerRemote() {} }))

const dirs: string[] = []
const cleanups: Array<() => unknown> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()?.()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function tempFile(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return join(dir, 'jobs.sqlite')
}

const idleBackend: Backend = {
  acquire: async () => { throw Error('NO_SEND_EXPECTED') },
  run: async () => { throw Error('NO_SEND_EXPECTED') },
}

type SqlStats = {
  prepares: number
  eventRows: number
  resultCols: number
  resultBytes: number
  openRows: number
  listRows: number
}

function instrumentSqlite() {
  const sqlOf = new WeakMap<object, string>()
  const counts: SqlStats = {
    prepares: 0,
    eventRows: 0,
    resultCols: 0,
    resultBytes: 0,
    openRows: 0,
    listRows: 0,
  }
  const origPrepare = DatabaseSync.prototype.prepare
  let proto: Record<string, unknown> | undefined
  let origAll: ((...args: unknown[]) => unknown[]) | undefined
  let origGet: ((...args: unknown[]) => unknown) | undefined
  let origIterate: ((...args: unknown[]) => Iterable<unknown>) | undefined
  let active = false

  const recordRow = (sql: string, row: unknown) => {
    if (!row || typeof row !== 'object') return
    if (/\bFROM\s+job_events\b/i.test(sql)) counts.eventRows++
    if (/\bFROM\s+jobs\b/i.test(sql)) {
      if (/ORDER\s+BY\s+n\b(?!\s+DESC)/i.test(sql) && /uncertain/i.test(sql) && /queued/i.test(sql)) {
        counts.openRows++
      } else if (/ORDER\s+BY\s+n\s+DESC\b/i.test(sql)) {
        counts.listRows++
      }
      if (Object.hasOwn(row, 'result')) {
        counts.resultCols++
        const val = (row as { result?: unknown }).result
        if (typeof val === 'string') counts.resultBytes += Buffer.byteLength(val, 'utf8')
      }
    }
  }

  const reset = () => {
    counts.prepares = 0
    counts.eventRows = 0
    counts.resultCols = 0
    counts.resultBytes = 0
    counts.openRows = 0
    counts.listRows = 0
  }

  const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
    if (active) counts.prepares++
    const stmt = origPrepare.call(this, sql)
    sqlOf.set(stmt as object, sql)
    if (!proto) {
      proto = Object.getPrototypeOf(stmt) as Record<string, unknown>
      origAll = proto.all as (...args: unknown[]) => unknown[]
      origGet = proto.get as (...args: unknown[]) => unknown
      origIterate = proto.iterate as (...args: unknown[]) => Iterable<unknown>
      proto.all = function (this: object, ...args: unknown[]) {
        const rows = origAll!.apply(this, args)
        if (active) {
          const s = sqlOf.get(this) ?? ''
          for (const r of rows) recordRow(s, r)
        }
        return rows
      }
      proto.get = function (this: object, ...args: unknown[]) {
        const row = origGet!.apply(this, args)
        if (active) recordRow(sqlOf.get(this) ?? '', row)
        return row
      }
      proto.iterate = function* (this: object, ...args: unknown[]) {
        const s = sqlOf.get(this) ?? ''
        for (const row of origIterate!.apply(this, args)) {
          if (active) recordRow(s, row)
          yield row
        }
      }
    }
    return stmt
  })

  return {
    counts,
    get waitQuery() {
      return prepareSpy.mock.calls.find(([sql]) => /FROM\s+job_events\b.*type\s*=\s*'status\.wait'/is.test(sql))?.[0]
    },
    measure<T>(fn: () => T): { value: T; stats: SqlStats; ms: number } {
      reset()
      const t0 = performance.now()
      active = true
      try {
        const value = fn()
        return { value, stats: { ...counts }, ms: performance.now() - t0 }
      } finally {
        active = false
      }
    },
    async measureAsync<T>(fn: () => Promise<T>): Promise<{ value: T; stats: SqlStats; ms: number }> {
      reset()
      const t0 = performance.now()
      active = true
      try {
        const value = await fn()
        return { value, stats: { ...counts }, ms: performance.now() - t0 }
      } finally {
        active = false
      }
    },
    restore() {
      active = false
      prepareSpy.mockRestore()
      if (proto) {
        if (origAll) proto.all = origAll
        if (origGet) proto.get = origGet
        if (origIterate) proto.iterate = origIterate
      }
    },
  }
}

type WaitKind = 'no-wait' | 'ended-then-wait' | 'evicted-wait' | 'wait-before-run' | 'wait-after-run'
type SeededTraceJob = {
  id: string
  kind: WaitKind
  startedAt: number
  runningAt: number
  firstOutputAt: number
  waitAt?: number
  endpoint?: string
}

function seed64JobsWith1000Events(file: string, scope: string, main: string): SeededTraceJob[] {
  // Initialize schema through JobStore first so table definitions stay authoritative.
  const init = new JobStore(file)
  init.close()

  const raw = new DatabaseSync(file)
  const seeded: SeededTraceJob[] = []
  const baseAt = 1_770_000_000_000
  const fp = 'f'.repeat(64)
  const bigResult = 'A'.repeat(32 * 1024)

  try {
    raw.exec('BEGIN IMMEDIATE')
    const insJob = raw.prepare(`
      INSERT INTO jobs (
        id, scope, request_id, fingerprint, state, session_id, bound_session,
        started_at, updated_at, last_progress_at, ended_at, result, error, last_seq,
        running_at, first_output_at, cancelling_at, dispatch_endpoint
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insEv = raw.prepare('INSERT INTO job_events (job, seq, at, type, data) VALUES (?, ?, ?, ?, ?)')
    const insWorker = raw.prepare('INSERT OR IGNORE INTO bridge_workers (scope, session_id, created_at, state, title) VALUES (?, ?, ?, ?, ?)')

    for (let i = 0; i < 64; i++) {
      const id = `job-c10-${String(i).padStart(2, '0')}`
      const sid = i === 0 ? main : `worker-c10-${i}`
      if (i > 0) insWorker.run(scope, sid, baseAt + i, 'active', `T3 · 任务 ${i}`)
      const kind: WaitKind = i < 16
        ? 'no-wait'
        : i < 32
          ? 'ended-then-wait'
          : i < 48
            ? 'evicted-wait'
            : i < 56
              ? 'wait-before-run'
              : 'wait-after-run'
      const startedAt = baseAt + i * 10_000
      const runningAt = startedAt + 1_000
      const firstOutputAt = startedAt + 3_000
      const endpoint = i % 2 === 0 ? 'go-1' : undefined
      // Keep all 64 jobs in running state so desktop.control() includes all 64 in a single 2 s panel refresh.
      const lastSeq = kind === 'evicted-wait' ? 1006 : 1000
      const updatedAt = startedAt + 5_000
      const res = insJob.run(
        id, scope, `req-c10-${i}`, fp, 'running', sid, i === 0 ? main : null,
        startedAt, updatedAt, updatedAt, null, bigResult, null, lastSeq,
        runningAt, firstOutputAt, null, endpoint ?? null,
      )
      const n = Number(res.lastInsertRowid)
      let waitAt: number | undefined

      if (kind === 'no-wait') {
        insEv.run(n, 1, runningAt, 'status', '{"status":"running"}')
        if (endpoint) insEv.run(n, 2, runningAt + 5, 'status.route', JSON.stringify({ route: 'go', endpoint }))
        const startSeq = endpoint ? 3 : 2
        for (let seq = startSeq; seq <= 1000; seq++) {
          insEv.run(n, seq, runningAt + seq, seq === 50 ? 'text' : 'progress', seq === 50 ? '{"chars":12}' : `{"count":${seq}}`)
        }
      } else if (kind === 'ended-then-wait') {
        // An ended marker precedes the first real waiting marker; direct lookup must skip ended and find waiting.
        waitAt = runningAt + 600
        insEv.run(n, 1, runningAt, 'status', '{"status":"running"}')
        insEv.run(n, 2, runningAt + 10, 'status.wait', '{"state":"ended"}')
        for (let seq = 3; seq <= 502; seq++) {
          insEv.run(n, seq, runningAt + seq, 'progress', `{"count":${seq}}`)
        }
        insEv.run(n, 503, waitAt, 'status.wait', JSON.stringify({ state: 'waiting', reason: 'capacity', route: 'go', since: waitAt }))
        insEv.run(n, 504, waitAt + 200, 'status.wait', '{"state":"ended"}')
        for (let seq = 505; seq <= 1000; seq++) {
          insEv.run(n, seq, waitAt + seq, 'progress', `{"count":${seq}}`)
        }
      } else if (kind === 'evicted-wait') {
        // Wait at seq=1..6 was evicted by maxEventsPerJob=1000; only seq=7..1006 remain.
        for (let seq = 7; seq <= 1006; seq++) {
          insEv.run(n, seq, runningAt + seq, 'progress', `{"count":${seq}}`)
        }
      } else if (kind === 'wait-before-run') {
        // Include exact same-millisecond tie (i===48) to prove phase ordering equivalence.
        waitAt = i === 48 ? runningAt : runningAt - 400
        insEv.run(n, 1, waitAt, 'status.wait', JSON.stringify({ state: 'waiting', reason: 'session_busy', since: waitAt }))
        insEv.run(n, 2, runningAt, 'status', '{"status":"running"}')
        for (let seq = 3; seq <= 1000; seq++) {
          insEv.run(n, seq, runningAt + seq, 'progress', `{"count":${seq}}`)
        }
      } else {
        // wait-after-run: include exact same-millisecond tie (i===56).
        waitAt = i === 56 ? runningAt : runningAt + 350
        insEv.run(n, 1, runningAt, 'status', '{"status":"running"}')
        insEv.run(n, 2, waitAt, 'status.wait', JSON.stringify({ state: 'waiting', reason: 'rate_limited', route: 'go', since: waitAt }))
        for (let seq = 3; seq <= 1000; seq++) {
          insEv.run(n, seq, waitAt + seq, 'progress', `{"count":${seq}}`)
        }
      }

      seeded.push({ id, kind, startedAt, runningAt, firstOutputAt, waitAt, endpoint })
    }
    raw.exec('COMMIT')
  } finally {
    raw.close()
  }
  return seeded
}

describe('1 · 64 笔任务 × 1,000 普通事件：直查等待事件、时间线等价与面板快照去深拷贝', () => {
  it('64 笔 × 1,000 事件（无等待/先结束后等待/等待已滚出/正常等待）不物化无关事件且时间线 100% 等价', () => {
    const file = tempFile('hb-c10-trace-')
    const main = 'main-c10'
    const scope = 'live:' + main
    const seeded = seed64JobsWith1000Events(file, scope, main)

    const sql = instrumentSqlite()
    cleanups.push(() => sql.restore())
    const db = new JobStore(file)
    cleanups.push(() => db.close())
    const runner = new Runner(db, scope, idleBackend, { simulation: false, session: main })
    cleanups.push(() => runner.stop())

    const eventsSpy = vi.spyOn(db, 'events')
    let jsonParseCalls = 0
    const origParse = JSON.parse
    const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((...args: Parameters<typeof JSON.parse>) => {
      jsonParseCalls++
      return origParse(...args)
    })

    const measured = sql.measure(() => seeded.map(item => ({ item, trace: runner.trace(item.id) })))
    parseSpy.mockRestore()

    process.stderr.write(
      `[C10-TRACE-64x1000] db.events=${eventsSpy.mock.calls.length} eventRows=${measured.stats.eventRows}`
      + ` jsonParse=${jsonParseCalls} resultCols=${measured.stats.resultCols} prepares=${measured.stats.prepares}`
      + ` ms=${measured.ms.toFixed(2)}\n`,
    )

    // 1. Exact timeline equivalence across all 64 jobs and all 4 wait patterns.
    for (const { item, trace } of measured.value) {
      expect(trace.id).toBe(item.id)
      expect(trace.state).toBe('running')
      expect(trace.gap).toBeUndefined()
      if (item.endpoint) expect(trace.endpoint).toBe(item.endpoint)
      else expect(trace.endpoint).toBeUndefined()

      if (item.kind === 'no-wait' || item.kind === 'evicted-wait') {
        expect(trace.steps, item.id).toEqual([
          { phase: 'queued', at: item.startedAt },
          { phase: 'running', at: item.runningAt },
          { phase: 'first-output', at: item.firstOutputAt },
        ])
      } else if (item.kind === 'wait-before-run') {
        expect(trace.steps, item.id).toEqual([
          { phase: 'queued', at: item.startedAt },
          { phase: 'waiting', at: item.waitAt! },
          { phase: 'running', at: item.runningAt },
          { phase: 'first-output', at: item.firstOutputAt },
        ])
      } else {
        // ended-then-wait and wait-after-run both place waiting after running.
        expect(trace.steps, item.id).toEqual([
          { phase: 'queued', at: item.startedAt },
          { phase: 'running', at: item.runningAt },
          { phase: 'waiting', at: item.waitAt! },
          { phase: 'first-output', at: item.firstOutputAt },
        ])
      }
    }

    // 2. Direct wait query bounds: zero generic events() calls, zero normal event materialization, zero result loads.
    expect(eventsSpy).toHaveBeenCalledTimes(0)
    expect(measured.stats.eventRows).toBeLessThanOrEqual(128)
    expect(jsonParseCalls).toBeLessThanOrEqual(128)
    expect(measured.stats.resultCols).toBe(0)
    expect(measured.stats.prepares).toBe(0)
  }, 60_000)

  it('严格保留旧库回退、事件滚出缺失标记（gap）与滚出后 dispatch_endpoint 回退语义', () => {
    const file = tempFile('hb-c10-legacy-')
    const scope = 'live:legacy-c10'
    const db = new JobStore(file, { maxEventsPerJob: 8 })
    cleanups.push(() => db.close())
    const runner = new Runner(db, scope, idleBackend, { simulation: false, session: 'legacy-c10' })
    cleanups.push(() => runner.stop())

    // Job A: legacy row with retained seq=1..5 (status:running, ended wait, real waiting, route, text).
    const kept = db.create(scope, 'kept', 'fp', 1_000).job
    db.transition(scope, kept.id, ['queued'], 'running', { sessionId: 'legacy-c10' }, 1_100)
    db.append(scope, kept.id, 'status', { status: 'running' }, true, 1_100)
    db.append(scope, kept.id, 'status.wait', { state: 'ended' }, false, 1_150)
    db.append(scope, kept.id, 'status.wait', { state: 'waiting', reason: 'quota_reset', route: 'go', since: 1_200 }, false, 1_200)
    db.append(scope, kept.id, 'status.route', { route: 'go', endpoint: 'go-2' }, false, 1_250)
    db.append(scope, kept.id, 'text', { chars: 5 }, true, 1_300)
    db.transition(scope, kept.id, ['running'], 'completed', { result: 'answer' }, 1_400)

    // Job B: real append rollover (maxEventsPerJob=8): wait at seq=1, running at seq=2, then 12 progress events evict seq=1..6.
    const rolled = db.create(scope, 'rolled', 'fp', 2_000).job
    db.append(scope, rolled.id, 'status.wait', { state: 'waiting', reason: 'session_busy', since: 2_050 }, false, 2_050)
    db.transition(scope, rolled.id, ['queued'], 'running', { sessionId: 'legacy-c10' }, 2_100)
    db.append(scope, rolled.id, 'status', { status: 'running' }, true, 2_100)
    db.append(scope, rolled.id, 'status.route', { route: 'go', endpoint: 'ollama-1' }, false, 2_120)
    for (let i = 0; i < 12; i++) db.append(scope, rolled.id, 'progress', { count: i }, true, 2_200 + i)
    db.transition(scope, rolled.id, ['running'], 'completed', { result: 'answer' }, 2_500)

    // Job C: legacy evicted row (phase columns NULL + seq=1 evicted -> gap=true).
    const legacyEvicted = db.create(scope, 'legacy-evicted', 'fp', 3_000).job
    db.transition(scope, legacyEvicted.id, ['queued'], 'running', { sessionId: 'legacy-c10' }, 3_100)
    db.append(scope, legacyEvicted.id, 'status', { status: 'running' }, true, 3_100)
    db.append(scope, legacyEvicted.id, 'status.wait', { state: 'waiting', reason: 'capacity', route: 'go', since: 3_150 }, false, 3_150)
    for (let i = 0; i < 10; i++) db.append(scope, legacyEvicted.id, 'text', { chars: i + 1 }, true, 3_200 + i)
    db.transition(scope, legacyEvicted.id, ['running'], 'completed', { result: 'answer' }, 3_500)

    // Simulate legacy rows written by an older release (phase columns & dispatch_endpoint NULL for kept/legacyEvicted).
    const raw = new DatabaseSync(file)
    try {
      raw.prepare('UPDATE jobs SET running_at = NULL, first_output_at = NULL, cancelling_at = NULL, dispatch_endpoint = NULL WHERE id = ?').run(kept.id)
      raw.prepare('UPDATE jobs SET running_at = NULL, first_output_at = NULL, cancelling_at = NULL WHERE id = ?').run(legacyEvicted.id)
    } finally {
      raw.close()
    }

    expect(runner.trace(kept.id)).toEqual({
      id: kept.id,
      state: 'completed',
      endpoint: 'go-2',
      steps: [
        { phase: 'queued', at: 1_000 },
        { phase: 'running', at: 1_100 },
        { phase: 'waiting', at: 1_200 },
        { phase: 'first-output', at: 1_300 },
        { phase: 'completed', at: 1_400 },
      ],
    })

    // Rolled-out wait is absent, but dispatch_endpoint column survives route-event eviction.
    expect(runner.trace(rolled.id)).toEqual({
      id: rolled.id,
      state: 'completed',
      endpoint: 'ollama-1',
      gap: true, // no text/message/tool output event was appended on a completed job
      steps: [
        { phase: 'queued', at: 2_000 },
        { phase: 'running', at: 2_100 },
        { phase: 'completed', at: 2_500 },
      ],
    })

    // Legacy evicted row keeps gap=true and does not fabricate running/first-output/waiting.
    expect(runner.trace(legacyEvicted.id)).toEqual({
      id: legacyEvicted.id,
      state: 'completed',
      gap: true,
      steps: [
        { phase: 'queued', at: 3_000 },
        { phase: 'completed', at: 3_500 },
      ],
    })
  })

  it('desktop.control 面板 2 秒刷新 64 笔在跑任务不触发全量事件解析与冗余 JSON.parse(JSON.stringify)', async () => {
    const file = tempFile('hb-c10-desktop-')
    const main = 'main-c10-panel'
    const scope = 'live:' + main
    const seeded = seed64JobsWith1000Events(file, scope, main)

    const sql = instrumentSqlite()
    cleanups.push(() => sql.restore())
    const db = new JobStore(file)
    cleanups.push(() => db.close())

    const ctx = {
      get: (name: string) => name === 'connection' ? { allowsRemoteAuthorities: false } : undefined,
      sessions: { get: () => undefined },
      typert: { register() {} },
      on: () => () => {},
      effect() {},
      logger: { warn() {} },
    } as unknown as Context

    const desktop = createDesktopHost(ctx, {
      live: true,
      scope: 'live:',
      route: async () => ({ mode: 'auto' }),
      snapshot: async () => ({ mode: 'auto', subscriptionRoutes: ['go'] }),
      agent: {
        run: async () => { throw Error('NO_SEND_EXPECTED') },
        inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
      },
    }, db, () => 1_770_999_999_999)
    cleanups.push(() => desktop.close())

    // Enable manual bridge on main session; recoverAsync will move seeded running jobs to unreviewed uncertain (still open!).
    await desktop.control(main, { kind: 'enable', alias: 'c10-poll' })

    const eventsSpy = vi.spyOn(db, 'events')
    let jsonParseCalls = 0
    let jsonStringifyCalls = 0
    const origParse = JSON.parse
    const origStringify = JSON.stringify
    const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((...args: Parameters<typeof JSON.parse>) => {
      jsonParseCalls++
      return origParse(...args)
    })
    const stringifySpy = vi.spyOn(JSON, 'stringify').mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
      jsonStringifyCalls++
      return origStringify(...args)
    })

    const measured = await sql.measureAsync(() => desktop.control(main, { kind: 'read' }))
    parseSpy.mockRestore()
    stringifySpy.mockRestore()

    process.stderr.write(
      `[C10-DESKTOP-POLL-64] db.events=${eventsSpy.mock.calls.length} eventRows=${measured.stats.eventRows}`
      + ` jsonParse=${jsonParseCalls} jsonStringify=${jsonStringifyCalls}`
      + ` resultCols=${measured.stats.resultCols} prepares=${measured.stats.prepares} ms=${measured.ms.toFixed(2)}\n`,
    )

    const rawView = measured.value
    expect(isRemoteJsonValue(rawView)).toBe(true)
    const view = parseView(rawView, main)
    expect(view.jobs).toHaveLength(64)

    // Verify traces on the panel view still carry exact wait steps for ended-then-wait and normal-wait jobs.
    const byId = new Map(view.jobs.map(j => [j.id, j]))
    for (const item of seeded) {
      const row = byId.get(item.id)
      expect(row, item.id).toBeDefined()
      const phases = row!.trace?.steps.map(s => s.phase) ?? []
      if (item.kind === 'no-wait' || item.kind === 'evicted-wait') {
        expect(phases, item.id).not.toContain('waiting')
      } else if (item.kind === 'wait-before-run') {
        expect(phases, item.id).toContain('waiting')
        expect(phases.indexOf('waiting'), item.id).toBeLessThan(phases.indexOf('running'))
      } else {
        expect(phases, item.id).toContain('waiting')
        expect(phases.indexOf('waiting'), item.id).toBeGreaterThan(phases.indexOf('running'))
      }
    }

    // Mutating the returned view must not leak into subsequent polls.
    ;(rawView.jobs as unknown[]).length = 0
    const second = parseView(await desktop.control(main, { kind: 'read' }), main)
    expect(second.jobs).toHaveLength(64)

    expect(eventsSpy).toHaveBeenCalledTimes(0)
    expect(measured.stats.eventRows).toBeLessThanOrEqual(128)
    expect(jsonParseCalls).toBeLessThanOrEqual(128)
    expect(jsonStringifyCalls).toBe(0)
    expect(measured.stats.resultCols).toBe(0)
    expect(measured.stats.prepares).toBe(0)
  }, 60_000)
})

describe('2 · 5,000 笔历史任务与开放列表：轻量投影、预编译语句、复合索引与锚点刚结束', () => {
  it('5,000 笔含 32 KiB 正文混合权限翻页不拉取正文、不漏不重不跨会话，且旧锚点刚结束时正确续翻', async () => {
    const file = tempFile('hb-c10-5000-')
    const main = 'main-5000'
    const scope = 'live:' + main
    const init = new JobStore(file)
    init.close()

    const body32k = 'B'.repeat(32 * 1024)
    const fp = 'a'.repeat(64)
    const baseAt = 1_760_000_000_000
    const ownedWorkers = new Set(Array.from({ length: 8 }, (_, k) => `w-own-${k}`))
    const expectedMainHistory: string[] = []
    const expectedRememberedHistory: string[] = []
    const expectedOpenRemembered: string[] = []
    let oldestMainReq = ''
    let oldestMainId = ''

    const raw = new DatabaseSync(file)
    try {
      raw.exec('BEGIN IMMEDIATE')
      const insJob = raw.prepare(`
        INSERT INTO jobs (
          id, scope, request_id, fingerprint, state, session_id, bound_session,
          started_at, updated_at, last_progress_at, ended_at, result, error, last_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const insReviewed = raw.prepare('INSERT INTO reviewed_jobs (job, reviewed_at) VALUES (?, ?)')
      const insWorker = raw.prepare('INSERT OR IGNORE INTO bridge_workers (scope, session_id, created_at, state, title) VALUES (?, ?, ?, ?, ?)')

      for (const w of ownedWorkers) insWorker.run(scope, w, baseAt, 'active', `T3 · 会话 ${w}`)

      // Seed 5,000 completed history jobs with 32 KiB result bodies:
      // 250 on main, 4,250 on owned workers, 500 on foreign session ('elsewhere').
      for (let i = 0; i < 5_000; i++) {
        const id = `hist-${String(i).padStart(4, '0')}`
        const req = `req-hist-${i}`
        const sid = i % 20 === 0
          ? main
          : i % 10 === 9
            ? 'elsewhere'
            : `w-own-${i % 8}`
        const at = baseAt + i
        insJob.run(id, scope, req, fp, 'completed', sid, sid === main ? main : null, at, at, at, at, body32k, null, 0)
        if (sid === main) {
          expectedMainHistory.push(id)
          if (!oldestMainReq) { oldestMainReq = req; oldestMainId = id }
        }
        if (sid === main || ownedWorkers.has(sid)) expectedRememberedHistory.push(id)
      }

      // Add 30 completed jobs in a foreign scope to prove zero cross-scope leakage.
      for (let i = 0; i < 30; i++) {
        const at = baseAt + 10_000 + i
        insJob.run(`foreign-scope-${i}`, 'live:other-scope', `req-other-${i}`, fp, 'completed', main, main, at, at, at, at, body32k, null, 0)
      }

      // Add 20 reviewed uncertain jobs (must NOT appear in open lists or pendingReviews).
      for (let i = 0; i < 20; i++) {
        const at = baseAt + 20_000 + i
        const r = insJob.run(`rev-${i}`, scope, `req-rev-${i}`, fp, 'uncertain', main, main, at, at, at, at, null, 'PREVIOUS_OWNER_LOST', 0)
        insReviewed.run(Number(r.lastInsertRowid), at + 1)
      }

      // Add 120 open jobs (30 main, 30 owned worker, 60 foreign 'elsewhere') spanning queued/running/unreviewed uncertain.
      for (let i = 0; i < 120; i++) {
        const id = `open-${String(i).padStart(3, '0')}`
        const sid = i % 4 === 0 ? main : i % 4 === 1 ? 'w-own-0' : 'elsewhere'
        const state = i % 3 === 0 ? 'queued' : i % 3 === 1 ? 'running' : 'uncertain'
        const at = baseAt + 30_000 + i
        insJob.run(
          id, scope, `req-open-${i}`, fp, state,
          state === 'queued' ? null : sid,
          sid,
          at, at, at, state === 'uncertain' ? at : null,
          null, state === 'uncertain' ? 'PREVIOUS_OWNER_LOST' : null, 0,
        )
        if (sid === main || ownedWorkers.has(sid)) expectedOpenRemembered.push(id)
      }
      raw.exec('COMMIT')
    } finally {
      raw.close()
    }

    expectedMainHistory.reverse()
    expectedRememberedHistory.reverse()

    const sql = instrumentSqlite()
    cleanups.push(() => sql.restore())
    const db = new JobStore(file)
    cleanups.push(() => db.close())
    const runner = new Runner(db, scope, idleBackend, {
      simulation: false,
      session: main,
      workers: { slots: () => 4, maxQueued: 64 },
    })
    cleanups.push(() => runner.stop())

    const manualOpts = (canWrite: boolean): JobsOptions => ({
      canWrite, desktop: true, live: true, sessionId: main, route: async () => ({}),
    })
    const rememberedOpts = (canWrite: boolean): JobsOptions => ({
      canWrite, desktop: true, live: true, sessionId: main, route: async () => ({}),
      workers: { owns: s => ownedWorkers.has(s), target: s => s },
    })

    // 1. Manual pairing pages ALL main-session history (skipping thousands of worker + foreign 32 KiB rows) with 0 result reads.
    const manualRun = await sql.measureAsync(async () => {
      const collected: Array<{ id: string; result?: unknown }> = []
      let beforeId: string | undefined
      for (;;) {
        const page = await jobs(runner, { kind: 'list', limit: 20, ...(beforeId ? { beforeId } : {}) }, manualOpts(true)) as Array<{ id: string; result?: unknown }>
        if (page.length === 0) break
        collected.push(...page)
        // Simulate a live anchor transitioning / new arrival between page 1 and page 2.
        if (beforeId === undefined) {
          const anchor = page.at(-1)!.id
          // Anchor is already completed; also append a brand-new job in the same scope to prove cursor stability.
          db.create(scope, 'mid-page-arrival', 'fp-mid', baseAt + 99_000, false, undefined, main)
          beforeId = anchor
        } else {
          beforeId = page.at(-1)!.id
        }
      }
      return collected
    })

    process.stderr.write(
      `[C10-LIST-5000-MANUAL] pagesTotal=${manualRun.value.length} listRows=${manualRun.stats.listRows}`
      + ` resultCols=${manualRun.stats.resultCols} resultBytes=${manualRun.stats.resultBytes}`
      + ` prepares=${manualRun.stats.prepares} ms=${manualRun.ms.toFixed(2)}\n`,
    )

    // Manual sees open main jobs (30) + completed main history (250) + reviewed main (20) = 300; zero duplicates, zero foreign/worker.
    const manualIds = manualRun.value.map(r => r.id)
    expect(new Set(manualIds).size).toBe(manualIds.length)
    expect(manualIds.filter(id => id.startsWith('hist-'))).toEqual(expectedMainHistory)
    expect(manualIds.some(id => id.startsWith('foreign-scope-'))).toBe(false)
    for (const row of manualRun.value) expect(row).not.toHaveProperty('result')
    expect(manualRun.stats.resultCols).toBe(0)
    expect(manualRun.stats.resultBytes).toBe(0)
    expect(manualRun.stats.prepares).toBe(0)

    // 2. Remembered read-only & write history paging (3 pages × 20) + exact requestId lookup without pulling 32 KiB results.
    const remRun = await sql.measureAsync(async () => {
      const p1 = await jobs(runner, { kind: 'list', limit: 20 }, rememberedOpts(false)) as Array<{ id: string; requestId: string | null; title?: string; result?: unknown }>
      const p2 = await jobs(runner, { kind: 'list', limit: 20, beforeId: p1.at(-1)!.id }, rememberedOpts(false)) as Array<{ id: string; requestId: string | null; title?: string; result?: unknown }>
      const exact = await jobs(runner, { kind: 'list', requestId: oldestMainReq }, rememberedOpts(true)) as Array<{ id: string; result?: unknown }>
      return { p1, p2, exact }
    })
    expect(remRun.value.p1).toHaveLength(20)
    expect(remRun.value.p2).toHaveLength(20)
    for (const row of [...remRun.value.p1, ...remRun.value.p2]) {
      expect(row.requestId).toBeNull()
      expect(row).not.toHaveProperty('title')
      expect(row).not.toHaveProperty('result')
    }
    expect(remRun.value.exact.map(r => r.id)).toEqual([oldestMainId])
    expect(remRun.value.exact[0]).not.toHaveProperty('result')
    expect(remRun.stats.resultCols).toBe(0)
    expect(remRun.stats.resultBytes).toBe(0)
    expect(remRun.stats.prepares).toBe(0)

    // bridge_status still returns the full 32 KiB answer intact.
    const fullStatus = await jobs(runner, { kind: 'status', id: oldestMainId }, rememberedOpts(true)) as { result?: string }
    expect(fullStatus.result).toBe(body32k)

    // 3. Open pagination (chunked): page 1 takes 20 visible open jobs without materializing all 120 open rows;
    //    then anchor JUST ENDS (completed with 32 KiB result) before page 2 — must continue seamlessly with 0 missing/duplicates/result reads.
    const openPage1 = await sql.measureAsync(() =>
      jobs(runner, { kind: 'list', open: true, limit: 20 }, rememberedOpts(true)) as Promise<Array<{ id: string; state: string; result?: unknown }>>,
    )
    expect(openPage1.value.map(r => r.id)).toEqual(expectedOpenRemembered.slice(0, 20))
    process.stderr.write(
      `[C10-OPEN-PAGE1] openRows=${openPage1.stats.openRows} resultCols=${openPage1.stats.resultCols}`
      + ` prepares=${openPage1.stats.prepares} ms=${openPage1.ms.toFixed(2)}\n`,
    )
    expect(openPage1.stats.openRows).toBeLessThan(120)
    expect(openPage1.stats.resultCols).toBe(0)
    expect(openPage1.stats.prepares).toBe(0)

    // Complete the page-1 anchor (and first item) with a 32 KiB result before fetching page 2.
    const anchorId = openPage1.value.at(-1)!.id
    const anchorRow = db.get(scope, anchorId)!
    if (anchorRow.state === 'queued') {
      db.start(scope, anchorId, anchorRow.boundSession ?? main)
    }
    if (db.get(scope, anchorId)!.state === 'running') {
      db.transition(scope, anchorId, ['running'], 'completed', { result: body32k })
    } else if (db.get(scope, anchorId)!.state === 'uncertain') {
      db.acknowledge(scope, anchorId)
    }

    const openRest = await sql.measureAsync(async () => {
      const rest: Array<{ id: string; result?: unknown }> = []
      let afterId = anchorId
      for (;;) {
        const slice = await jobs(runner, { kind: 'list', open: true, afterId, limit: 20 }, rememberedOpts(true)) as Array<{ id: string; result?: unknown }>
        if (slice.length === 0) break
        rest.push(...slice)
        afterId = slice.at(-1)!.id
      }
      return rest
    })

    const combinedOpen = [...openPage1.value, ...openRest.value].map(r => r.id)
    // Includes the mid-page-arrival queued job appended after open-119.
    expect(combinedOpen.slice(0, expectedOpenRemembered.length)).toEqual(expectedOpenRemembered)
    expect(new Set(combinedOpen).size).toBe(combinedOpen.length)
    expect(openRest.stats.resultCols).toBe(0)
    expect(openRest.stats.resultBytes).toBe(0)
    expect(openRest.stats.prepares).toBe(0)
  }, 60_000)

  it('热路径全部复用 #q 预编译语句（0 次 db.prepare），且幂等部分索引覆盖 listOpen/pendingReviews/status.wait 而不索引普通进度事件', () => {
    const file = tempFile('hb-c10-index-')
    const scope = 'live:idx-main'
    const sql = instrumentSqlite()
    cleanups.push(() => sql.restore())

    const db = new JobStore(file)
    cleanups.push(() => db.close())
    db.addWorker(scope, 'w-1', 100, 'T3 · w1')
    const j = db.create(scope, 'r-1', 'fp-1', 100).job
    db.start(scope, j.id, 'w-1')
    db.append(scope, j.id, 'progress', { status: 'started' }, true, 110)

    // Measure every previously-unprepared hot-path method: must perform 0 db.prepare() calls.
    const hot = sql.measure(() => {
      expect(db.worker(scope, 'w-1')?.sessionId).toBe('w-1')
      expect(db.recordMessage(scope, j.id, 'msg-001')).toBe(true)
      expect(db.bridgeMessages(scope, 'w-1').has('msg-001')).toBe(true)
      expect(db.countSent(scope, 'w-1')).toBe(1)
      expect(db.pendingReviews(scope).size).toBe(0)
      expect(db.listOpen(scope)).toHaveLength(1)
      expect(db.countJobs(scope)).toBe(1)
    })

    process.stderr.write(`[C10-HOT-PREPARE] prepares=${hot.stats.prepares} ms=${hot.ms.toFixed(2)}\n`)
    expect(hot.stats.prepares).toBe(0)
    db.close()

    // Inspect query plans and index definitions directly on the SQLite file.
    const raw = new DatabaseSync(file)
    try {
      const openPlan = raw.prepare(`
        EXPLAIN QUERY PLAN
        SELECT id FROM jobs j
        WHERE scope = 'live:idx-main'
          AND state IN ('queued', 'running', 'cancelling', 'uncertain')
          AND (state <> 'uncertain' OR NOT EXISTS (SELECT 1 FROM reviewed_jobs WHERE job = j.n))
        ORDER BY n
      `).all().map(r => String(r.detail)).join(' | ')
      const reviewPlan = raw.prepare(`
        EXPLAIN QUERY PLAN
        SELECT session_id, id FROM jobs j
        WHERE scope = 'live:idx-main' AND session_id IS NOT NULL
          AND state = 'uncertain'
          AND NOT EXISTS (SELECT 1 FROM reviewed_jobs WHERE job = j.n)
        ORDER BY n
      `).all().map(r => String(r.detail)).join(' | ')
      // Explain the statement JobStore actually prepared, including its partial-index selection.
      expect(sql.waitQuery).toBeDefined()
      const waitPlan = raw.prepare('EXPLAIN QUERY PLAN ' + sql.waitQuery)
        .all({ job: 1 }).map(r => String(r.detail)).join(' | ')

      process.stderr.write(`[C10-PLANS] open=${openPlan} || review=${reviewPlan} || wait=${waitPlan}\n`)
      expect(openPlan).toContain('jobs_open_by_scope')
      expect(reviewPlan).toContain('jobs_uncertain_by_scope')
      expect(waitPlan).toContain('job_events_wait')

      // Ensure no full index on job_events indexes ordinary progress events.
      const evIndexes = raw.prepare(
        "SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'job_events' AND sql IS NOT NULL",
      ).all() as Array<{ name: string; sql: string }>
      expect(evIndexes.length).toBeGreaterThanOrEqual(1)
      for (const idx of evIndexes) {
        expect(idx.sql, idx.name).toMatch(/WHERE\s+type\s*=/i)
        expect(idx.sql, idx.name).not.toMatch(/progress|text|message|tool/i)
      }

      // Drop the new additive indexes to simulate opening an older DB file; reopening recreates them idempotently and stays schema 1.
      raw.exec('DROP INDEX IF EXISTS jobs_open_by_scope')
      raw.exec('DROP INDEX IF EXISTS jobs_uncertain_by_scope')
      raw.exec('DROP INDEX IF EXISTS job_events_wait')
      raw.exec('DROP INDEX IF EXISTS job_events_route')
    } finally {
      raw.close()
    }

    const upgraded = new JobStore(file)
    cleanups.push(() => upgraded.close())
    expect(upgraded.listOpen(scope)).toHaveLength(1)
    upgraded.close()

    const check = new DatabaseSync(file, { readOnly: true })
    try {
      const names = (check.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").all() as Array<{ name: string }>).map(r => r.name)
      expect(names).toEqual(expect.arrayContaining([
        'jobs_open_by_scope',
        'jobs_uncertain_by_scope',
        'job_events_wait',
      ]))
      expect(check.prepare("SELECT value FROM job_store_meta WHERE key = 'schema'").get()?.value).toBe('1')
    } finally {
      check.close()
    }
  })
})
