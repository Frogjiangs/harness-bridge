import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Runner, type Backend } from '../src/runner.ts'
import { JobStore, type State } from '../src/store.ts'
import { Workers, type WorkerHost } from '../src/workers.ts'

// Exercise Workers.checkOwner against a journal without loading the desktop adapter or a host SDK.
vi.mock('../src/desktop-agent.ts', () => ({ bridgeMessageKey: vi.fn(), bridgeSpliceKey: vi.fn() }))

const scope = 'live:main', worker = 'worker-1', result = '收据 ✅'
let dir: string, file: string, db: JobStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hb-c15-'))
  file = join(dir, 'journal.sqlite')
  db = new JobStore(file)
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

function reopen() {
  db.close()
  db = new JobStore(file)
}

function history(key: string, state: State, end = 500, owner = scope) {
  return db.transaction(() => {
    const { id } = db.create(owner, key, 'fp', 1).job
    const running = state !== 'queued' && key !== 'unbound'
    if (running) db.transition(owner, id, ['queued'], 'running', { sessionId: key }, 2)
    db.append(owner, id, running ? 'status' : 'log', running ? { status: 'running' } : {}, true, 2)
    db.append(owner, id, 'text', { chars: 1 }, true, 3)
    db.append(owner, id, 'status.route', { endpoint: 'go' }, true, 4)
    for (let i = 4; i <= 200; i++) db.append(owner, id, 'log', { i }, false, i + 1)
    if (state === 'cancelling' || state === 'cancelled') {
      db.transition(owner, id, ['running'], 'cancelling', undefined, 300)
    }
    if (state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'uncertain') {
      const from = state === 'cancelled' ? 'cancelling' : running ? 'running' : 'queued'
      db.transition(owner, id, [from], state, state === 'completed' ? { result } : { error: 'STOP' }, end)
    }
    return id
  })
}

function snapshot(owner: string, id: string) {
  return { timeline: db.timeline(owner, id), events: db.events(owner, id, 0, 1000) }
}

describe('C15 · explicit terminal event compaction', () => {
  it('counts real rows and UTF-8 bytes, keeps all receipts, and only shortens eligible prefixes', async () => {
    const targets = [
      history('done', 'completed'), history('failed', 'failed'),
      history('cancelled', 'cancelled'), history('reviewed', 'uncertain'),
    ]
    expect(db.acknowledge(scope, targets[3]!)).toBe(true)
    const pending = history('held', 'uncertain')
    const untouched = [
      pending, history('unbound', 'uncertain'), history('queue', 'queued'), history('run', 'running'),
      history('stopping', 'cancelling'), history('boundary', 'completed', 600),
    ]
    const other = history('done', 'completed', 500, 'other')
    reopen()
    const raw = new DatabaseSync(file, { readOnly: true })
    try {
      const receipts = () => raw.prepare('SELECT * FROM jobs ORDER BY n').all()
      const reviews = () => raw.prepare('SELECT * FROM reviewed_jobs ORDER BY job').all()
      const before = receipts(), reviewed = reviews()
      const originals = targets.map(id => snapshot(scope, id))
      const protectedRows = () => [...untouched.map(id => snapshot(scope, id)), snapshot('other', other)]
      const protectedBefore = protectedRows()
      const bytes = Buffer.byteLength(result)
      expect(db.scopeStats(scope)).toEqual({
        totalJobs: 10, activeJobs: 3, pendingReview: 2, terminalJobs: 7, eventRows: 2000, resultBytes: 2 * bytes,
        dbBytes: statSync(file).size, walBytes: statSync(file + '-wal', { throwIfNoEntry: false })?.size ?? 0,
        freePages: raw.prepare('PRAGMA freelist_count').get()!.freelist_count,
      })
      expect(db.scopeStats()).toMatchObject({
        totalJobs: 11, activeJobs: 3, pendingReview: 2, terminalJobs: 8, eventRows: 2200, resultBytes: 3 * bytes,
      })
      expect(db.scopeStats('missing')).toMatchObject({
        totalJobs: 0, activeJobs: 0, pendingReview: 0, terminalJobs: 0, eventRows: 0, resultBytes: 0,
      })
      const options = { scope, olderThanMs: 600, keepTail: 3, batchSize: 37 }
      expect(await db.compactTerminalEvents(options)).toEqual({ deletedEvents: 4 * 197, stoppedEarly: false })
      expect(await db.compactTerminalEvents(options)).toEqual({ deletedEvents: 0, stoppedEarly: false })
      expect(receipts()).toEqual(before)
      expect(reviews()).toEqual(reviewed)
      expect(db.scopeStats()).toMatchObject({ totalJobs: 11, eventRows: 1412, resultBytes: 3 * bytes })
      expect(db.scopeStats(scope).eventRows).toBe(1212)
      expect(db.pendingReview(scope, 'held')).toBe(pending)
      expect(db.isReviewed(scope, targets[3]!)).toBe(true)
      expect(protectedRows()).toEqual(protectedBefore)
      for (const [index, id] of targets.entries()) {
        const original = originals[index]!
        expect(snapshot(scope, id)).toEqual({ timeline: original.timeline, events: original.events.slice(-3) })
        expect(db.get(scope, id)?.lastSeq).toBe(200)
      }
      expect(db.create(scope, 'done', 'fp')).toMatchObject({ created: false, job: { id: targets[0], result } })
      expect(() => db.create(scope, 'done', 'different')).toThrow(/different input/)
      expect(db.hasRequestElsewhere('live:another', 'done', 'live:')).toBe(true)
      expect(db.hasCompletedJob(scope, 'done')).toBe(true)
    } finally { raw.close() }
  })

  it('replays a real Runner receipt with no new send, retains worker identity and reports exactly the missing range', async () => {
    db.addWorker(scope, worker, 1)
    let sends = 0, acquires = 0
    const backend: Backend = {
      async acquire() { acquires++; return worker },
      async run(_sid, _text, _signal, emit) {
        sends++
        emit('message', { id: 'bridge-line' })
        emit('progress', { status: 'started' })
        emit('wait', { state: 'waiting', reason: 'capacity', since: Date.now() })
        emit('wait', { state: 'ended' })
        emit('route', { endpoint: 'go' })
        emit('text', { chars: 1 })
        for (let i = 0; i < 12; i++) emit('progress', { count: i })
        return { stopReason: 'end_turn', text: result }
      },
    }
    const runner = new Runner(db, scope, backend)
    const { id } = runner.submit('original', 'task', worker)
    const { job } = await runner.wait(id, 0, 5000, 'terminal')
    expect(job).toMatchObject({ state: 'completed', result })
    const trace = runner.trace(id)
    expect(trace.steps.map(step => step.phase)).toContain('waiting')
    expect(db.countSent(scope, worker)).toBe(1)
    await runner.stop()
    expect(await db.compactTerminalEvents({ scope, keepTail: 3, batchSize: 2 }))
      .toEqual({ deletedEvents: job.lastSeq - 3, stoppedEarly: false })
    reopen()
    const again = new Runner(db, scope, backend)
    try {
      expect(again.submit('original', 'task', worker)).toMatchObject({ id, state: 'completed', result })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect({ sends, acquires }).toEqual({ sends: 1, acquires: 1 })
      expect(again.trace(id)).toEqual(trace)
      const reply = await again.wait(id, 2, 0)
      expect(reply.gap).toEqual({ from: 3, to: job.lastSeq - 3 })
      expect(reply.events.map(e => e.seq)).toEqual([job.lastSeq - 2, job.lastSeq - 1, job.lastSeq])
      expect(reply.cursor).toBe(job.lastSeq)
      expect(reply.more).toBeUndefined()
      expect((await again.wait(id, job.lastSeq - 3, 0)).gap).toBeUndefined()
      expect(db.bridgeMessages(scope, worker)).toEqual(new Set(['bridge-line']))
      expect(db.countSent(scope, worker)).toBe(1)
      const messages = ['bridge-line']
      const host: WorkerHost = {
        create: async () => worker, modeOf: () => 'read-only', cwdOf: () => '/work', setMode: () => {},
        userMessageIds: async () => messages,
      }
      const workers = new Workers({ db, scope, main: 'main', host, agent: {} as never })
      await expect(workers.checkOwner(worker, db.countSent(scope, worker))).resolves.toBeUndefined()
      expect(workers.owns(worker)).toBe(true)
      messages.push('owner-line')
      await expect(workers.checkOwner(worker)).rejects.toThrow('OWNER_JOINED')
    } finally { await again.stop() }
  })

  it('yields to a competing writer before and between commits and can resume without losing the last event', async () => {
    const id = history('old', 'completed')
    const lock = new DatabaseSync(file)
    const compact = () => db.compactTerminalEvents({ olderThanMs: 600, batchSize: 17 })
    try {
      lock.exec('BEGIN IMMEDIATE')
      expect(db.scopeStats().eventRows).toBe(200)
      const start = performance.now()
      expect(await compact()).toEqual({ deletedEvents: 0, stoppedEarly: true })
      expect(performance.now() - start).toBeLessThan(1000)
      lock.exec('ROLLBACK')
      const partial = compact()
      // The first batch has committed. Claim the writer slot before the next event-loop turn.
      lock.exec('BEGIN IMMEDIATE')
      expect(await partial).toEqual({ deletedEvents: 17, stoppedEarly: true })
      expect(db.scopeStats().eventRows).toBe(183)
      expect(db.events(scope, id)[0]?.seq).toBe(18)
      lock.exec('ROLLBACK')
      expect(await compact()).toEqual({ deletedEvents: 182, stoppedEarly: false })
      expect(db.events(scope, id).map(e => e.seq)).toEqual([200])
      expect(db.get(scope, id)?.lastSeq).toBe(200)
    } finally { lock.close() }
  })

  it('upgrades an older journal, retains legacy evidence, and leaves whole-job prune semantics intact', async () => {
    const id = history('legacy', 'completed')
    db.close()
    const raw = new DatabaseSync(file)
    try {
      raw.exec('DROP TABLE job_event_summary')
      raw.exec('UPDATE jobs SET running_at=NULL, first_output_at=NULL, dispatch_endpoint=NULL')
    } finally { raw.close() }
    reopen()
    const before = db.timeline(scope, id)
    expect(before).toMatchObject({ phases: { runningAt: 2, firstOutputAt: 3 }, endpoint: 'go' })
    expect((await db.compactTerminalEvents({ scope })).deletedEvents).toBe(199)
    reopen()
    expect(db.timeline(scope, id)).toEqual(before)
    expect(db.countSent(scope, 'legacy')).toBe(0)
    expect(db.prune(600, scope)).toBe(1)
    expect(db.get(scope, id)).toBeUndefined()
    expect(db.events(scope, id)).toEqual([])
    const replacement = db.create(scope, 'legacy', 'another')
    expect(replacement.created).toBe(true)
    expect(replacement.job.id).not.toBe(id)
    expect(db.timeline(scope, replacement.job.id)?.phases).toEqual({})
  })

  it('rejects unsafe parameters and respects already-evicted prefixes', async () => {
    db.close()
    db = new JobStore(file, { maxEventsPerJob: 5 })
    const id = history('limited', 'completed')
    for (const options of [{ scope: '' }, { olderThanMs: NaN }, { scope, keepTail: 0 }, { scope, batchSize: -1 }]) {
      await expect(db.compactTerminalEvents(options)).rejects.toMatchObject({ code: 'invalid' })
    }
    await expect(db.compactTerminalEvents({} as never)).rejects.toMatchObject({ code: 'invalid' })
    expect(await db.compactTerminalEvents({ scope, keepTail: 10 })).toEqual({ deletedEvents: 0, stoppedEarly: false })
    expect(await db.compactTerminalEvents({ scope, keepTail: 2 })).toEqual({ deletedEvents: 3, stoppedEarly: false })
    expect(db.events(scope, id).map(e => e.seq)).toEqual([199, 200])
  })

  it('compacts 5,000 × 200 events across pages and reports reusable space without requiring file shrinkage', { timeout: 60_000 }, async () => {
    // Populate the large volume in SQL. The smaller cases above go through the full submit and transition paths.
    const raw = new DatabaseSync(file)
    try {
      raw.exec(`
        BEGIN IMMEDIATE;
        WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 5000)
        INSERT INTO jobs(n, id, scope, request_id, fingerprint, state, started_at, updated_at,
          last_progress_at, ended_at, last_seq, running_at, result)
        SELECT n, 'id-' || n, 'large', 'r-' || n, 'test', 'completed', 1, 300, 300, 300, 200, 2,
          printf('%032768d', 0) FROM ids;
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM seq WHERE i < 200)
        INSERT INTO job_events(job, seq, at, type, data)
        SELECT n, i, i + 2, 'log', '{}' FROM jobs CROSS JOIN seq;
        COMMIT;
      `)
    } finally { raw.close() }
    reopen()
    const before = db.scopeStats('large')
    expect(before).toMatchObject({ totalJobs: 5000, eventRows: 1_000_000, resultBytes: 5000 * 32768 })
    expect(await db.compactTerminalEvents({ olderThanMs: 301 })).toEqual({ deletedEvents: 995_000, stoppedEarly: false })
    const after = db.scopeStats('large')
    expect(after).toMatchObject({ totalJobs: 5000, eventRows: 5000, resultBytes: before.resultBytes })
    expect(after.freePages).toBeGreaterThan(before.freePages)
    expect(db.events('large', 'id-5000').map(e => e.seq)).toEqual([200])
    console.info('C15 journal', { before, after })
  })
})
