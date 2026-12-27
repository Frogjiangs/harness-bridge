import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_EVENT_TYPES, JobStore, JobStoreError, STATES, TRANSITIONS, scrub,
  type Job, type JobStoreOptions, type State,
} from '../src/store.ts'

/** 合同里的迁移表，逐字抄写：实现必须与之完全一致。 */
const SPEC: Record<State, State[]> = {
  queued: ['running', 'cancelled', 'failed', 'uncertain'],
  running: ['cancelling', 'completed', 'failed', 'cancelled', 'uncertain'],
  cancelling: ['cancelled', 'completed', 'failed', 'uncertain'],
  completed: [],
  failed: [],
  cancelled: [],
  uncertain: [],
}
/** 从 queued 走到各状态的一条合法路径。 */
const PATH: Record<State, State[]> = {
  queued: [],
  running: ['running'],
  cancelling: ['running', 'cancelling'],
  completed: ['running', 'completed'],
  failed: ['failed'],
  cancelled: ['cancelled'],
  uncertain: ['uncertain'],
}

let dir = ''
let file = ''
const opened: JobStore[] = []

function store(options?: JobStoreOptions, path = file): JobStore {
  const s = new JobStore(path, options)
  opened.push(s)
  return s
}

/** 调用应抛 JobStoreError 时返回其 code；不抛返回 undefined。 */
function code(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return error instanceof JobStoreError ? error.code : `not a JobStoreError: ${String(error)}`
  }
  return undefined
}

function driveTo(s: JobStore, scope: string, id: string, target: State): void {
  let current: State = 'queued'
  for (const next of PATH[target]) {
    expect(s.transition(scope, id, [current], next)?.state).toBe(next)
    current = next
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harness-jobstore-'))
  file = join(dir, 'state', 'jobs.sqlite')
})

afterEach(() => {
  for (const s of opened.splice(0)) s.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('create: idempotent registration keyed by (scope, requestId)', () => {
  it('creates a queued job and answers an identical retry with the same job', () => {
    const s = store()
    const first = s.create('scope-a', 'req-1', 'fp-1', 1000)
    expect(first.created).toBe(true)
    expect(first.job).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), scope: 'scope-a', requestId: 'req-1', state: 'queued',
      startedAt: 1000, updatedAt: 1000, lastProgressAt: 1000, lastSeq: 0,
    })
    expect(s.create('scope-a', 'req-1', 'fp-1', 2000)).toEqual({ job: first.job, created: false })
    expect(s.list('scope-a')).toHaveLength(1)
  })

  it('returns the existing job whatever its state, as long as the input matches', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'fp', 10)
    const failed = s.transition('s', job.id, ['queued'], 'failed', { error: 'boom' }, 20)
    expect(s.create('s', 'r', 'fp', 30)).toEqual({ job: failed, created: false })
  })

  it('rejects the same requestId with different input and writes nothing', () => {
    const s = store()
    const { job } = s.create('scope-a', 'req-1', 'fp-1', 1000)
    expect(code(() => s.create('scope-a', 'req-1', 'fp-2', 2000))).toBe('conflict')
    expect(s.list('scope-a')).toEqual([job])
  })

  it('keeps scopes apart: same requestId elsewhere is another job, and jobs are invisible across scopes', () => {
    const s = store()
    const a = s.create('scope-a', 'req-1', 'fp-1').job
    const b = s.create('scope-b', 'req-1', 'fp-other').job
    expect(b.id).not.toBe(a.id)
    expect(s.get('scope-b', a.id)).toBeUndefined()
    expect(s.transition('scope-b', a.id, ['queued'], 'running')).toBeUndefined()
    expect(s.append('scope-b', a.id, 'log', { x: 1 })).toBe(0)
    expect(s.events('scope-b', a.id)).toEqual([])
    expect(s.get('scope-a', a.id)).toEqual(a)
    expect(s.list('scope-b')).toEqual([b])
  })

  it('validates its inputs without echoing them', () => {
    const s = store()
    expect(code(() => s.create('', 'r', 'f'))).toBe('invalid')
    expect(code(() => s.create('s', 'bad\nid', 'f'))).toBe('invalid')
    expect(code(() => s.create('s', 'x'.repeat(257), 'f'))).toBe('invalid')
    expect(code(() => s.create('s', 'r', ''))).toBe('invalid')
    expect(code(() => s.create('s', 'r', 'f'.repeat(513)))).toBe('invalid')
    expect(code(() => s.create('s', 'r', 'f', Number.NaN))).toBe('invalid')
    expect(code(() => s.create('s', 'r', 'f', -1))).toBe('invalid')
    expect(s.list('s')).toEqual([])
    let message = ''
    try {
      s.create('s', 'r\u0000SECRET-IN-ID', 'f')
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(/requestId/)
    expect(message).not.toContain('SECRET-IN-ID')
    expect(code(() => new JobStore(''))).toBe('invalid')
    expect(code(() => new JobStore(join(dir, 'x.sqlite'), { maxEventsPerJob: 0 }))).toBe('invalid')
    expect(code(() => new JobStore(join(dir, 'x.sqlite'), { busyTimeoutMs: 1.5 }))).toBe('invalid')
  })

  it('treats ids that cannot exist as not found', () => {
    const s = store()
    s.create('s', 'r', 'f')
    expect(s.get('s', 'no-such-job')).toBeUndefined()
    expect(s.get('s', '')).toBeUndefined()
    expect(s.events('s', 'x'.repeat(1000))).toEqual([])
    expect(s.append('s', 'no-such-job', 'log', {})).toBe(0)
    expect(s.transition('s', 'no-such-job', ['queued'], 'running')).toBeUndefined()
  })
})

describe('transition: CAS over the contract state machine', () => {
  it('allows exactly the contract edges and rejects every other edge as invalid', () => {
    expect(TRANSITIONS).toEqual(SPEC)
    const s = store()
    let n = 0
    for (const from of STATES) {
      for (const to of STATES) {
        if (SPEC[from].includes(to)) {
          const { job } = s.create('s', `edge-${n++}`, 'fp')
          driveTo(s, 's', job.id, from)
          expect(s.transition('s', job.id, [from], to)?.state).toBe(to)
        } else {
          expect(code(() => s.transition('s', 'any-id', [from], to)), `${from} → ${to}`).toBe('invalid')
        }
      }
    }
    expect(code(() => s.transition('s', 'any-id', [], 'running'))).toBe('invalid')
    expect(code(() => s.transition('s', 'any-id', ['bogus' as State], 'running'))).toBe('invalid')
    expect(code(() => s.transition('s', 'any-id', ['queued'], 'bogus' as State))).toBe('invalid')
    // 混合 from 里只要有一条非法边就整体拒绝：queued 不能直接到 cancelling
    expect(code(() => s.transition('s', 'any-id', ['queued', 'running'], 'cancelling'))).toBe('invalid')
  })

  it('returns undefined and writes nothing when the expected state is stale', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'fp', 100)
    const running = s.transition('s', job.id, ['queued'], 'running', { sessionId: 'sess-1' }, 200)
    expect(running).toEqual({ ...job, state: 'running', sessionId: 'sess-1', updatedAt: 200, lastProgressAt: 200 })
    expect(s.transition('s', job.id, ['queued'], 'running', { sessionId: 'sess-2' }, 300)).toBeUndefined()
    expect(s.transition('s', job.id, ['queued'], 'cancelled', undefined, 300)).toBeUndefined()
    expect(s.get('s', job.id)).toEqual(running)
  })

  it('freezes terminal jobs: no more transitions, events or result changes', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'fp', 100)
    s.transition('s', job.id, ['queued'], 'running', { sessionId: 'sess' }, 110)
    expect(s.append('s', job.id, 'text', { text: 'partial' }, true, 120)).toBe(1)
    const done = s.transition('s', job.id, ['running', 'cancelling'], 'completed', { result: 'final answer' }, 130)
    expect(done).toMatchObject({ state: 'completed', sessionId: 'sess', result: 'final answer', endedAt: 130, lastSeq: 1 })
    expect(s.transition('s', job.id, ['running'], 'cancelling', undefined, 140)).toBeUndefined()
    expect(s.transition('s', job.id, ['queued', 'running', 'cancelling'], 'failed', { error: 'late' }, 140)).toBeUndefined()
    expect(s.transition('s', job.id, ['running', 'cancelling'], 'completed', { result: 'rewritten' }, 140)).toBeUndefined()
    expect(s.append('s', job.id, 'text', { text: 'late' }, true, 150)).toBe(0)
    expect(s.get('s', job.id)).toEqual(done)
    expect(s.events('s', job.id).map((event) => event.seq)).toEqual([1])
  })

  it('binds a job to a single session for its whole life', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'fp')
    s.transition('s', job.id, ['queued'], 'running', { sessionId: 'sess-1' })
    expect(s.transition('s', job.id, ['running'], 'cancelling', { sessionId: 'sess-1' })?.state).toBe('cancelling')
    expect(code(() => s.transition('s', job.id, ['cancelling'], 'cancelled', { sessionId: 'sess-2' }))).toBe('conflict')
    expect(s.get('s', job.id)?.state).toBe('cancelling')
    expect(s.transition('s', job.id, ['cancelling'], 'cancelled')).toMatchObject({ state: 'cancelled', sessionId: 'sess-1' })
  })

  it('keeps timestamps monotonic and never moves startedAt', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'fp', 1000)
    expect(s.transition('s', job.id, ['queued'], 'running', undefined, 500)).toMatchObject({
      startedAt: 1000, updatedAt: 1000, lastProgressAt: 1000,
    })
    expect(s.transition('s', job.id, ['running'], 'uncertain', { error: 'lost' }, 2000)).toMatchObject({
      startedAt: 1000, updatedAt: 2000, lastProgressAt: 2000, endedAt: 2000, error: 'lost',
    })
  })
})

describe('events: whitelisted, ordered, paged', () => {
  it('numbers events from 1 without gaps and pages with after/limit', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'fp', 0)
    for (let i = 1; i <= 7; i++) expect(s.append('s', job.id, 'progress', { i }, false, i * 10)).toBe(i)
    expect(s.events('s', job.id, 0, 2)).toEqual([
      { seq: 1, at: 10, type: 'progress', data: { i: 1 } },
      { seq: 2, at: 20, type: 'progress', data: { i: 2 } },
    ])
    const seen: number[] = []
    for (let after = 0; ;) {
      const page = s.events('s', job.id, after, 3)
      if (page.length === 0) break
      seen.push(...page.map((event) => event.seq))
      after = page[page.length - 1]!.seq
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(s.events('s', job.id, 7)).toEqual([])
    expect(s.events('s', job.id, -5).length).toBe(7)
    expect(s.events('s', job.id, Number.NaN, 0).map((event) => event.seq)).toEqual([1])
    expect(s.get('s', job.id)?.lastSeq).toBe(7)
  })

  it('moves updatedAt on every event and lastProgressAt only on progress events', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'fp', 100)
    s.append('s', job.id, 'heartbeat', undefined, false, 200)
    expect(s.get('s', job.id)).toMatchObject({ updatedAt: 200, lastProgressAt: 100 })
    s.append('s', job.id, 'text', { text: 'hi' }, true, 300)
    expect(s.get('s', job.id)).toMatchObject({ updatedAt: 300, lastProgressAt: 300 })
    expect(s.events('s', job.id)[0]).toEqual({ seq: 1, at: 200, type: 'heartbeat', data: null })
  })

  it('accepts only whitelisted types (and their dotted subtypes)', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'fp')
    expect(s.append('s', job.id, 'tool', { name: 'grep' })).toBe(1)
    expect(s.append('s', job.id, 'tool.call', { name: 'grep' })).toBe(2)
    for (const type of ['reasoning', 'thinking.delta', 'reasoning_content', 'tool.prompt', 'secret', 'made-up', '',
      'tool.', '.tool', 'Tool', `t${'x'.repeat(64)}`]) {
      expect(code(() => s.append('s', job.id, type, {})), type).toBe('invalid')
    }
    expect(s.get('s', job.id)?.lastSeq).toBe(2)
    expect(DEFAULT_EVENT_TYPES).toContain('text')

    const custom = store({ eventTypes: ['delta'] }, join(dir, 'custom.sqlite'))
    const other = custom.create('s', 'r', 'fp').job
    expect(custom.append('s', other.id, 'delta', 'x')).toBe(1)
    expect(code(() => custom.append('s', other.id, 'text', 'x'))).toBe('invalid')
    for (const types of [['reasoning'], ['thinking'], ['api_key'], ['ok', 'not ok']]) {
      expect(code(() => new JobStore(join(dir, 'bad.sqlite'), { eventTypes: types })), String(types)).toBe('invalid')
    }
  })

  it('rejects data that is not JSON-serializable and writes nothing', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'fp')
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    expect(code(() => s.append('s', job.id, 'log', cyclic))).toBe('invalid')
    expect(code(() => s.append('s', job.id, 'log', { n: 10n }))).toBe('invalid')
    expect(s.get('s', job.id)?.lastSeq).toBe(0)
    const shared = { k: 'v' }
    expect(s.append('s', job.id, 'log', { a: shared, b: shared, when: new Date(0), n: Number.NaN })).toBe(1)
    expect(s.events('s', job.id)[0]?.data).toEqual({ a: { k: 'v' }, b: { k: 'v' }, when: '1970-01-01T00:00:00.000Z', n: null })
  })

  it('keeps only the newest maxEventsPerJob events while seq keeps counting', () => {
    const s = store({ maxEventsPerJob: 3 })
    const { job } = s.create('s', 'r', 'fp')
    for (let i = 1; i <= 5; i++) s.append('s', job.id, 'log', { i })
    expect(s.events('s', job.id).map((event) => event.seq)).toEqual([3, 4, 5])
    expect(s.events('s', job.id, 1).map((event) => event.seq)).toEqual([3, 4, 5])
    expect(s.get('s', job.id)?.lastSeq).toBe(5)
  })
})

describe('privacy and data volume', () => {
  it('never writes fingerprints, user input, hidden reasoning or credentials to disk', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'FP-PLAINTEXT-of-the-user-request')
    s.transition('s', job.id, ['queued'], 'running', { sessionId: 'sess' })
    const seq = s.append('s', job.id, 'tool', {
      name: 'search',
      input: 'USER-INPUT-MARKER',
      prompt: 'USER-PROMPT-MARKER',
      messages: [{ role: 'user', content: 'USER-HISTORY-MARKER' }],
      reasoning_content: 'REASONING-MARKER',
      thinking: { text: 'THINKING-MARKER' },
      apiKey: 'APIKEY-MARKER',
      headers: { Authorization: 'Bearer AUTHMARKER123456789' },
      note: 'call with Bearer TOKENMARKER123456789 and sk-SKMARKER1234567890abcdef',
      usage: { input_tokens: 5, reasoning_tokens: 12 },
    }, true)
    expect(s.events('s', job.id, seq - 1)[0]?.data).toEqual({
      name: 'search',
      headers: {},
      note: 'call with Bearer [redacted] and [redacted]',
      usage: { input_tokens: 5, reasoning_tokens: 12 },
    })
    const done = s.transition('s', job.id, ['running'], 'completed', {
      result: '<think>REASONING-MARKER-2</think>The answer is 42.',
    })
    expect(done?.result).toBe('The answer is 42.')
    const other = s.create('s', 'r2', 'fp').job
    const failed = s.transition('s', other.id, ['queued'], 'failed', {
      error: 'HTTP 401: {"api_key": "ERRKEYMARKER99"} Authorization: Bearer ERRTOKEN123456789',
    })
    expect(failed?.error).toBe('HTTP 401: {"api_key": "[redacted]"} Authorization: Bearer [redacted]')
    s.close()

    const folder = join(dir, 'state')
    const disk = readdirSync(folder).map((name) => readFileSync(join(folder, name)).toString('latin1')).join('\n')
    for (const marker of ['FP-PLAINTEXT', 'USER-INPUT-MARKER', 'USER-PROMPT-MARKER', 'USER-HISTORY-MARKER',
      'REASONING-MARKER', 'THINKING-MARKER', 'APIKEY-MARKER', 'AUTHMARKER', 'TOKENMARKER', 'SKMARKER',
      'ERRKEYMARKER', 'ERRTOKEN']) {
      expect(disk, marker).not.toContain(marker)
    }
    const raw = new DatabaseSync(file, { readOnly: true })
    try {
      const digests = raw.prepare('SELECT fingerprint FROM jobs ORDER BY n').all().map((row) => row.fingerprint)
      expect(digests).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)])
    } finally {
      raw.close()
    }
  })

  it('keeps numeric counts under content keys but drops credential keys whatever their value', () => {
    const s = store()
    const { job } = s.create('s', 'r', 'fp')
    s.append('s', job.id, 'usage', {
      input: 120, output: 30, messages: 3, reasoning: true, prompt: 'P-MARKER', token: 1234, pin_password: 42,
    })
    expect(s.events('s', job.id)[0]?.data).toEqual({ input: 120, output: 30, messages: 3, reasoning: true })
  })

  it('scrubs think blocks and token shapes but leaves ordinary prose alone', () => {
    expect(scrub('a<think>plan</think>b<thinking>more</thinking>c')).toBe('abc')
    expect(scrub('answer <think>unterminated reasoning')).toBe('answer ')
    expect(scrub('Token consumption was high; see task-1234567890abcdefgh')).toBe('Token consumption was high; see task-1234567890abcdefgh')
    expect(scrub('password=hunter22 ok')).toBe('password=[redacted] ok')
    expect(scrub('jwt eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl')).toBe('jwt [redacted]')
    expect(scrub('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY----- tail')).toBe('[redacted] tail')
    expect(scrub(`x ghp_${'a1'.repeat(18)} y`)).toBe('x [redacted] y')
    expect(scrub(`${'<think>'.repeat(5000)}tail`)).toBe('')
  })

  it('caps event, result and error sizes', () => {
    const s = store({ maxEventBytes: 64, maxResultBytes: 40, maxErrorBytes: 30 })
    const { job } = s.create('s', 'r', 'fp')
    s.append('s', job.id, 'log', { text: 'x'.repeat(100) })
    expect(s.events('s', job.id)[0]?.data).toEqual({ truncated: true, bytes: 111 })
    s.transition('s', job.id, ['queued'], 'running')
    const done = s.transition('s', job.id, ['running'], 'completed', { result: 'é'.repeat(50) })
    expect(Buffer.byteLength(done!.result!, 'utf8')).toBeLessThanOrEqual(40)
    expect(done!.result).toMatch(/^é+…\[truncated\]$/)
    const other = s.create('s', 'r2', 'fp').job
    const failed = s.transition('s', other.id, ['queued'], 'failed', { error: 'e'.repeat(100) })
    expect(Buffer.byteLength(failed!.error!, 'utf8')).toBeLessThanOrEqual(30)
  })

  it('prunes only old terminal jobs, with their events, so a requestId can be reused afterwards', () => {
    const s = store()
    const oldDone = s.create('s', 'old-done', 'fp', 100).job
    s.append('s', oldDone.id, 'log', {}, false, 100)
    s.transition('s', oldDone.id, ['queued'], 'cancelled', undefined, 100)
    const newDone = s.create('s', 'new-done', 'fp', 100).job
    s.transition('s', newDone.id, ['queued'], 'failed', undefined, 500)
    const oldActive = s.create('s', 'old-active', 'fp', 100).job
    s.transition('s', oldActive.id, ['queued'], 'running', undefined, 100)
    const elsewhere = s.create('t', 'old-done', 'fp', 100).job
    s.transition('t', elsewhere.id, ['queued'], 'failed', undefined, 100)

    expect(s.prune(300, 's')).toBe(1)
    expect(s.get('s', oldDone.id)).toBeUndefined()
    expect(s.events('s', oldDone.id)).toEqual([])
    expect(s.get('t', elsewhere.id)?.state).toBe('failed')
    expect(s.prune(300)).toBe(1)
    const raw = new DatabaseSync(file)
    try {
      expect(raw.prepare('SELECT COUNT(*) AS n FROM job_events').get()?.n).toBe(0)
    } finally {
      raw.close()
    }
    expect(s.list('s').map((job) => job.requestId).sort()).toEqual(['new-done', 'old-active'])
    expect(s.create('s', 'old-done', 'other-input', 600).created).toBe(true)
  })

  it('lists a scope latest submission first, whatever the clock said, within a bounded limit', () => {
    const s = store()
    s.create('s', 'r1', 'fp', 100)
    s.create('s', 'r2', 'fp', 300)
    s.create('s', 'r3', 'fp', 200)
    s.create('other', 'r4', 'fp', 400)
    expect(s.list('s').map((job) => job.requestId)).toEqual(['r3', 'r2', 'r1'])
    expect(s.list('s', 2).map((job) => job.requestId)).toEqual(['r3', 'r2'])
    expect(s.list('s', 0)).toHaveLength(1)
    expect(s.list('nobody')).toEqual([])
  })
})

describe('restart and concurrency', () => {
  it('survives a restart and leaves active jobs for the controller to judge', () => {
    const a = store()
    const queued = a.create('s', 'q', 'fp', 100).job
    const running = a.create('s', 'r', 'fp', 110).job
    a.transition('s', running.id, ['queued'], 'running', { sessionId: 'sess' }, 120)
    a.append('s', running.id, 'text', { text: 'one' }, true, 130)
    a.append('s', running.id, 'text', { text: 'two' }, true, 140)
    const failed = a.create('t', 'f', 'fp', 90).job
    a.transition('t', failed.id, ['queued'], 'failed', { error: 'boom' }, 95)
    const before: (Job | undefined)[] = [a.get('s', queued.id), a.get('s', running.id), a.get('t', failed.id)]
    a.close()
    a.close()
    expect(code(() => a.get('s', queued.id))).toBe('closed')
    expect(code(() => a.append('s', running.id, 'text', {}))).toBe('closed')

    const b = store()
    expect([b.get('s', queued.id), b.get('s', running.id), b.get('t', failed.id)]).toEqual(before)
    expect(b.listActive().map((job) => [job.id, job.state])).toEqual([[queued.id, 'queued'], [running.id, 'running']])
    expect(b.listActive(1, 's').map((job) => job.id)).toEqual([queued.id])
    expect(b.listActive(10, 't')).toEqual([])
    expect(code(() => b.listActive(10, ''))).toBe('invalid')
    expect(b.create('s', 'r', 'fp', 999)).toEqual({ job: before[1], created: false })
    expect(code(() => b.create('s', 'r', 'different'))).toBe('conflict')
    expect(b.append('s', running.id, 'text', { text: 'three' }, true, 150)).toBe(3)
    expect(b.events('s', running.id).map((event) => event.data)).toEqual([{ text: 'one' }, { text: 'two' }, { text: 'three' }])
  })

  it('lets exactly one of two connections win a race on the same job', () => {
    const a = store()
    const b = store()
    const { job } = a.create('s', 'r', 'fp')
    expect(b.create('s', 'r', 'fp')).toEqual({ job, created: false })
    expect(a.transition('s', job.id, ['queued'], 'running', { sessionId: 'A' })?.sessionId).toBe('A')
    expect(b.transition('s', job.id, ['queued'], 'running', { sessionId: 'B' })).toBeUndefined()
    expect(b.transition('s', job.id, ['queued', 'running'], 'failed', { error: 'B lost' })?.sessionId).toBe('A')
    expect(a.transition('s', job.id, ['running'], 'completed', { result: 'A won' })).toBeUndefined()
    expect(a.get('s', job.id)).toMatchObject({ state: 'failed', error: 'B lost', sessionId: 'A' })
  })

  it('serialises racing threads: one creator, one winner, gap-free sequence numbers', { timeout: 60_000 }, async () => {
    const seed = store()
    const threads = 6
    const appends = 15
    const gate = new Int32Array(new SharedArrayBuffer(8))
    const url = new URL('../src/store.ts', import.meta.url).href
    const workers = Array.from({ length: threads }, (_, i) =>
      new Worker(RACER, { eval: true, workerData: { url, file, gate: gate.buffer, i, appends } }))
    const results = Promise.all(workers.map((worker) => new Promise<Racer>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
    })))
    const deadline = Date.now() + 30_000
    while (Atomics.load(gate, 1) < threads && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    const out = await results
    await Promise.all(workers.map((worker) => worker.terminate()))

    expect(out.map((r) => r.error)).toEqual(Array.from({ length: threads }, () => undefined))
    expect(new Set(out.map((r) => r.id)).size).toBe(1)
    expect(out.filter((r) => r.created)).toHaveLength(1)
    const winners = out.filter((r) => r.won)
    expect(winners).toHaveLength(1)
    const seqs = out.flatMap((r) => r.seqs).sort((x, y) => x - y)
    expect(seqs).toEqual(Array.from({ length: threads * appends }, (_, i) => i + 1))
    const id = out[0]!.id!
    expect(seed.get('race', id)).toMatchObject({ state: 'running', sessionId: `worker-${winners[0]!.i}`, lastSeq: threads * appends })
    expect(seed.events('race', id, 0, 1000).map((event) => event.seq)).toEqual(seqs)
  })
})

type Racer = { i: number; id?: string; created?: boolean; won?: boolean; seqs: number[]; error?: string }

/** 每个线程独立连接同一文件：等闸门打开后同时 create → CAS queued→running → 连续追加事件。 */
const RACER = `
const { workerData, parentPort } = require('node:worker_threads')
const gate = new Int32Array(workerData.gate)
import(workerData.url).then(({ JobStore }) => {
  const store = new JobStore(workerData.file)
  Atomics.add(gate, 1, 1)
  Atomics.wait(gate, 0, 0, 30000)
  try {
    const { job, created } = store.create('race', 'one-request', 'same-input')
    const won = store.transition('race', job.id, ['queued'], 'running', { sessionId: 'worker-' + workerData.i }) !== undefined
    const seqs = []
    for (let k = 0; k < workerData.appends; k++) seqs.push(store.append('race', job.id, 'log', { worker: workerData.i, k }))
    parentPort.postMessage({ i: workerData.i, id: job.id, created, won, seqs })
  } finally {
    store.close()
  }
}).catch((error) => {
  Atomics.add(gate, 1, 1)
  parentPort.postMessage({ i: workerData.i, seqs: [], error: String((error && error.stack) || error) })
})
`
