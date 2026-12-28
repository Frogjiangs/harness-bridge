import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DIAGNOSTIC_CATALOG,
  DIAGNOSTIC_FORMAT,
  DIAGNOSTIC_TEXTS,
  TRACE_PHASES,
  diagnosticReport,
  isDiagnosticId,
  type DiagnosticAction,
  type DiagnosticReport,
  type DiagnosticStage,
} from '../../../src/diagnostics.ts'
import { NEXT, diagnose } from '../../../src/health-report.ts'

const MODULE = new URL('../../../src/diagnostics.ts', import.meta.url)
const JOB_ID = '3f2b8c1e-9a4d-4c2b-8e1f-0a9b8c7d6e5f'
const T0 = Date.UTC(2026, 11, 16, 2, 0, 0)

type Obj = Record<string, unknown>
const health = (over: Obj = {}): Obj => ({
  simulation: false, ready: true, target: 'desktop', write: true, mode: 'subscription',
  diagnostics: { version: '0.2.1', flashAvailable: true }, ...over,
})
const unpaired = (over: Obj = {}): Obj => ({
  target: 'desktop', paired: false, pending: false, simulation: false, mode: 'subscription', allowSend: false, ...over,
})
const job = (over: Obj = {}): Obj => ({
  id: JOB_ID, requestId: 'SF-ccf4d5aa', sessionId: 'ses-hidden', state: 'running', startedAt: T0, updatedAt: T0 + 1_000,
  simulation: false, lastSeq: 2, activity: { kind: 'running', action: 'none', message: '运行中' }, ...over,
})
const trace = (steps: Array<[string, number]>, over: Obj = {}): Obj => ({
  id: JOB_ID, state: 'running', steps: steps.map(([phase, ms]) => ({ phase, at: T0 + ms })), ...over,
})
const route = (over: Obj = {}): Obj => ({
  simulation: false, mode: 'auto', active: 'go-1', meters: { go: { eligible: true }, ollama: { eligible: true } }, ...over,
})
const failedReply = (reason?: string): Obj => ({
  error: { code: 'bridge_command_failed', ...(reason === undefined ? {} : { reason }), message: '桥接命令执行失败 /home/alice' },
})

/** Every string in the report, keys included. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) strings(item, out)
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      out.push(key)
      strings(item, out)
    }
  }
  return out
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item)
    Object.freeze(value)
  }
  return value
}

const TOKEN = /^[A-Za-z0-9_.:+-]{1,64}$/
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/
const AFFIRMATIVE_RESEND = /重新发送|重试|(?<!不要|请勿|切勿|不能)自动重发/
const STAGES: readonly DiagnosticStage[] = ['ok', 'not-connected', 'waiting-human', 'waiting-slot', 'waiting-response',
  'connection-lost', 'result-unverified', 'unavailable', 'failed', 'unknown']
const ACTIONS: readonly DiagnosticAction[] = ['none', 'wait', 'confirm-pairing', 'pair', 'grant-send', 'query-original',
  'reconcile', 'check-dsh', 'check-subscription', 'retry-later', 'fix-request', 'restart-bridge', 'check-version',
  'check-connection', 'report']

/** Shape invariants every report must hold, whatever the input. */
function expectWellFormed(report: DiagnosticReport, context = ''): void {
  expect(JSON.parse(JSON.stringify(report)), context).toEqual(report)
  expect(report.format, context).toBe(DIAGNOSTIC_FORMAT)
  expect(STAGES, context).toContain(report.stage)
  expect(ACTIONS, context).toContain(report.next.action)
  expect(DIAGNOSTIC_TEXTS, context).toContain(report.next.text)
  for (const text of strings(report)) {
    expect(INVISIBLE.test(text), `${context} ${JSON.stringify(text)}`).toBe(false)
    // Besides the format tag, only the fixed copy at next.text may be anything but a short ASCII token.
    if (!TOKEN.test(text) && text !== DIAGNOSTIC_FORMAT) expect(text, context).toBe(report.next.text)
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('diagnosticReport · contract', () => {
  it('returns a stable, JSON-safe shape with null for every fact it was not given', () => {
    const report = diagnosticReport({})
    expect(report).toEqual({
      format: DIAGNOSTIC_FORMAT,
      versions: { bridge: null, flash: null },
      simulation: null,
      stage: 'unknown',
      breakpoint: null,
      next: { action: 'check-connection', code: null, text: expect.any(String) },
      connection: null,
      job: null,
      trace: null,
      route: null,
      errors: [],
      unrecognizedErrors: 0,
      missing: ['health', 'job', 'trace', 'route'],
      withheld: [],
      anomalies: [],
    })
    expectWellFormed(report)
    for (const odd of [undefined, null, 0, 'health', [], [{ health: health() }], () => 1]) {
      const r = diagnosticReport(odd)
      expectWellFormed(r, String(odd))
      expect(r.stage).toBe('unknown')
    }
  })

  it('serves the fields scripts/doctor.mjs reads: job.id, trace.steps[].phase/offsetMs and trace.gap', () => {
    const report = diagnosticReport({
      health: health(),
      job: job({ state: 'completed', updatedAt: T0 + 2_000, result: '答案正文' }),
      trace: trace([['queued', 0], ['running', 30], ['first-output', 900], ['completed', 2_000]], { state: 'completed' }),
    })
    expect(report.job?.id).toBe(JOB_ID)
    expect(report.trace?.steps).toEqual([
      { phase: 'queued', offsetMs: 0 }, { phase: 'running', offsetMs: 30 },
      { phase: 'first-output', offsetMs: 900 }, { phase: 'completed', offsetMs: 2_000 },
    ])
    expect(report.trace?.gap).toBe(false)
    expect(report.trace?.segments).toEqual({ queueMs: 30, firstOutputMs: 870, finishMs: 1_100, cancelMs: null, totalMs: 2_000 })
    expect(report.job?.durationMs).toBe(2_000)
    expect(report).toMatchObject({ stage: 'ok', breakpoint: null, next: { action: 'none' } })
    expect(report.versions.bridge).toBe('0.2.1')
    expectWellFormed(report)
  })

  it('is importable by plain Node 24 without flags, as scripts/doctor.mjs imports it', () => {
    const code = `import(${JSON.stringify(MODULE.href)}).then(m => process.stdout.write(JSON.stringify(m.diagnosticReport({ job: { state: 'queued' } }))))`
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20_000 })
    expect(run.status, run.stderr).toBe(0)
    const report = JSON.parse(run.stdout) as DiagnosticReport
    expect(report).toMatchObject({ format: DIAGNOSTIC_FORMAT, stage: 'waiting-slot', next: { action: 'wait' } })
  })

  it('has no runtime import, clock, randomness, process, network or console access', () => {
    const source = readFileSync(fileURLToPath(MODULE), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    expect(source).not.toMatch(/^\s*import\s/m)
    expect(source).not.toMatch(/\bDate\b|Math\.random|\bperformance\b|\bprocess\b|\bfetch\b|\brequire\(|\bconsole\.|XMLHttpRequest|WebSocket/)
  })
})

describe('diagnosticReport · privacy', () => {
  const CANARY = {
    pairCode: '482913',
    alias: 'dsh-alice-0123456789abcdef01234567',
    sessionId: 'ses-9f8e7d6c5b4a',
    sessionUuid: 'a1a1a1a1-b2b2-4c3c-8d4d-e5e5e5e5e5e5',
    answer: 'ANSWERCANARY 这是回答正文',
    reasoning: '<think>REASONINGCANARY 推理过程</think>',
    prompt: 'PROMPTCANARY 请帮我总结',
    secret: 'sk-live-CANARYabc123def456ghi',
    bearer: 'Bearer CANARYtoken0123456789',
    github: 'ghp_CANARY0123456789abcdefABCDEF',
    jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjYW5hcnkifQ.c2lnbmF0dXJlQ0FOQVJZ',
    winPath: 'C:\\Users\\alice\\secret.txt',
    msysPath: '/c/Users/alice/secret',
    posixPath: '/home/alice/.ssh/id_ed25519',
    control: '\u0007\u001b[31m\u202e',
    email: 'alice@example.com',
    url: 'https://api.example.com/v1?key=CANARY',
    host: 'api.deepseek.com',
    phone: '13800138000',
  }
  const FRAGMENTS = ['CANARY', 'alice', '482913', 'ses-9f8e', 'a1a1a1a1', '回答正文', '推理过程', '请帮我', 'example',
    'deepseek.com', '13800138000', '0123456789abcdef01234567', 'think', 'Users', 'home', 'ssh', 'Bearer', 'eyJ']

  const poisoned = (): Obj => ({
    health: {
      target: 'desktop', alias: CANARY.alias, paired: false, pending: true, code: CANARY.pairCode, error: CANARY.secret,
      message: CANARY.prompt, simulation: false, mode: 'subscription', allowSend: false, version: CANARY.url,
      canSendNow: CANARY.prompt, sessionState: CANARY.sessionId, remembered: CANARY.alias,
      router: { host: 'started', panelSeen: true, path: CANARY.winPath },
      diagnostics: {
        state: 'unpaired', next: `${CANARY.prompt} ${CANARY.winPath}`,
        version: CANARY.msysPath, notes: CANARY.reasoning,
        capabilities: [{ id: CANARY.email, available: true }, { id: 'smart-flash.subscriptions', available: true, version: CANARY.bearer }],
      },
    },
    job: {
      id: CANARY.posixPath, requestId: CANARY.secret, sessionId: CANARY.sessionUuid, state: 'uncertain',
      result: CANARY.answer + CANARY.reasoning, error: CANARY.jwt, text: CANARY.prompt, prompt: CANARY.prompt,
      reasoning: CANARY.reasoning, startedAt: T0, updatedAt: T0 + 5, lastSeq: 4, simulation: false,
      activity: { kind: 'disconnected', action: 'reconcile', message: CANARY.reasoning + CANARY.control },
    },
    trace: {
      id: CANARY.pairCode, state: 'uncertain', error: CANARY.winPath, gap: false, text: CANARY.answer,
      steps: [
        { phase: 'queued', at: T0, note: CANARY.answer },
        { phase: CANARY.prompt, at: T0 + 1 },
        { phase: 'running', at: T0 + 2, data: CANARY.github },
        { phase: 'uncertain', at: T0 + 3, sessionId: CANARY.sessionId },
      ],
    },
    route: {
      simulation: false, mode: 'go', active: CANARY.host, sessionId: CANARY.sessionId, message: CANARY.answer,
      endpoints: [CANARY.url], receipts: [{ label: CANARY.prompt, account: CANARY.email }],
      meters: {
        go: {
          eligible: false, reason: CANARY.url, account: CANARY.email, baseURL: CANARY.url,
          windows: [{ key: CANARY.msysPath, percent: 10 }, { key: '5h', percent: 50, status: CANARY.control }],
        },
      },
    },
  })

  it('never exports pairing codes, connection names, session ids, answers, reasoning, prompts, credentials, paths or control characters', () => {
    const report = diagnosticReport(poisoned())
    const json = JSON.stringify(report)
    for (const value of Object.values(CANARY)) expect(json).not.toContain(value)
    for (const fragment of FRAGMENTS) expect(json).not.toContain(fragment)
    expectWellFormed(report)
  })

  it('withholds unsafe correlation ids and endpoint codes, and counts unrecognised errors without echoing them', () => {
    const report = diagnosticReport(poisoned())
    expect(report.job).toMatchObject({ id: null, requestId: null, state: 'uncertain', error: null, lastSeq: 4 })
    expect(report.trace).toMatchObject({ id: null, error: null, dropped: 1 })
    expect(report.trace?.steps.map(s => s.phase)).toEqual(['queued', 'running', 'uncertain'])
    expect(report.route).toMatchObject({ pick: 'go', lastEndpoint: null })
    expect(report.route?.meters).toEqual([{ route: 'go', eligible: false, reason: null, windows: [{ key: '5h', percent: 50, status: null }] }])
    expect(report.connection?.capabilities).toEqual([{ id: 'smart-flash.subscriptions', available: true, version: null }])
    expect(report.versions).toEqual({ bridge: null, flash: null })
    expect(report.withheld).toEqual([
      'connection.capabilities', 'job.id', 'job.requestId', 'route.lastEndpoint', 'route.meters', 'trace.id', 'versions.bridge',
    ])
    // health.error, job.error, trace.error and the meter reason: four values, none repeated back.
    expect(report.unrecognizedErrors).toBe(4)
    expect(report.errors).toEqual([])
    // The owner still has a pending pairing to confirm: that comes first, without the code.
    expect(report).toMatchObject({ stage: 'waiting-human', next: { action: 'confirm-pairing', code: null } })
  })

  it('screens correlation ids: random UUIDs and short request numbers pass; secrets, PIN-like and phone-like values do not', () => {
    const pass = ['SF-ccf4d5aa', 'req_2026.12.16:a', JOB_ID, JOB_ID.toUpperCase()]
    for (const requestId of pass) {
      expect(isDiagnosticId(requestId)).toBe(true)
      const report = diagnosticReport({ job: job({ requestId }) })
      expect(report.job?.requestId).toBeNull()
      expect(report.withheld).toContain('job.requestId')
      expect(report.job?.id).toBe(JOB_ID)
    }
    const withheld = ['pin-482913', 'tag:482.913', 'token:483021', '482913', '20261216', 'SF-13800138000', '202-555-0188', '555.0123', '1_202_555_0100',
      'call:138-0013-8000', 'order.44.20.7946.0999', '12-34-56', 'sk-proj-abcdef', 'ghp_abcdefghij', 'AKIAABCDEFGHIJKLMNOP',
      'eyJhbGciOi', 'a'.repeat(25), 'x'.repeat(65), 'has space', 'C:\\Users\\a', '/c/Users/a', 'a@b.c', '', 42, {}]
    for (const requestId of withheld) {
      expect(isDiagnosticId(requestId)).toBe(false)
      const report = diagnosticReport({ job: job({ requestId }) })
      expect(report.job?.requestId, String(requestId)).toBeNull()
      expect(report.withheld, String(requestId)).toContain('job.requestId')
    }
  })

  it('screens endpoint codes: go-1 passes; hosts, IPs, secrets and long opaque ids are withheld', () => {
    for (const active of ['go-1', 'ollama-2', 'go_main.v2']) {
      expect(diagnosticReport({ route: route({ active }) }).route?.lastEndpoint, active).toBe(active)
    }
    for (const active of ['api.deepseek.com', '10.0.0.8', 'sk-abcdef123456', 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4', '.hidden', 'go 1', 'http://x']) {
      const report = diagnosticReport({ route: route({ active }) })
      expect(report.route?.lastEndpoint, active).toBeNull()
      expect(report.withheld, active).toContain('route.lastEndpoint')
    }
    expect(diagnosticReport({ route: route({ active: undefined }) }).withheld).toEqual([])
  })

  it('reads own data properties only: getters never run, hostile proxies only void their own part', () => {
    let touched = 0
    const sneaky = Object.defineProperty({ id: JOB_ID }, 'state', { enumerable: true, get: () => { touched++; return 'completed' } })
    const viaGetter = diagnosticReport({ job: sneaky })
    expect(touched).toBe(0)
    expect(viaGetter.job).toMatchObject({ id: JOB_ID, state: null })

    const inherited = Object.create({ state: 'completed', error: 'QUEUE_FULL' }) as Obj
    inherited.id = JOB_ID
    expect(diagnosticReport({ job: inherited }).job).toMatchObject({ state: null, error: null })

    const hostile = new Proxy({}, {
      getOwnPropertyDescriptor() { throw new Error('boom /home/alice sk-live-secret') },
      ownKeys() { throw new Error('boom') },
    })
    const report = diagnosticReport({ health: hostile, job: job({ state: 'completed' }) })
    expect(report.anomalies).toContain('unreadable-input')
    expect(report.connection).toBeNull()
    expect(report.job?.state).toBe('completed')
    expect(JSON.stringify(report)).not.toMatch(/boom|alice|sk-live/)
    expect(() => diagnosticReport(hostile)).not.toThrow()
    expectWellFormed(diagnosticReport(hostile))
  })
})

describe('diagnosticReport · purity', () => {
  const sample = (): Obj => ({
    health: health(),
    job: job(),
    trace: trace([['running', 40], ['queued', 0], ['heartbeat', 20]]),
    route: route({ meters: { go: { eligible: false, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE' }, ollama: { eligible: true } } }),
  })

  it('does not modify its input and returns equal output for equal input', () => {
    const input = deepFreeze(sample())
    const before = JSON.stringify(input)
    const a = diagnosticReport(input)
    const b = diagnosticReport(input)
    expect(a).toEqual(b)
    expect(a).not.toBe(b)
    expect(JSON.stringify(input)).toBe(before)
    expect(diagnosticReport(sample())).toEqual(a)
  })

  it('does not read the system clock', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const early = diagnosticReport(sample())
    vi.setSystemTime(T0 + 365 * 24 * 3_600_000)
    expect(diagnosticReport(sample())).toEqual(early)
  })
})

describe('diagnosticReport · missing values are never estimated', () => {
  it('leaves durations null unless both ends were recorded', () => {
    expect(diagnosticReport({ job: job({ state: 'running' }) }).job?.durationMs).toBeNull()
    expect(diagnosticReport({ job: job({ state: 'failed', startedAt: undefined }) }).job?.durationMs).toBeNull()
    expect(diagnosticReport({ job: job({ state: 'failed', updatedAt: T0 - 1 }) }).job?.durationMs).toBeNull()
    expect(diagnosticReport({ job: job({ state: 'failed', updatedAt: T0 + 7 }) }).job?.durationMs).toBe(7)

    const sparse = diagnosticReport({ trace: trace([['queued', 0], ['completed', 500]], { state: 'completed' }) })
    expect(sparse.trace?.segments).toEqual({ queueMs: null, firstOutputMs: null, finishMs: null, cancelMs: null, totalMs: 500 })
    expect(sparse.trace?.missing).toEqual(['running', 'first-output'])
    expect(sparse.trace?.gap).toBe(true)
  })

  it('reports absent facts as null, never as zero, false or a guessed default', () => {
    const report = diagnosticReport({ health: { target: 'desktop' }, job: { id: JOB_ID }, route: { mode: 'auto' } })
    expect(report.connection).toMatchObject({ paired: null, pending: null, ready: null, canSend: null, canSendNow: null, sessionState: null,
      remembered: null, flashAvailable: null, capabilities: null, host: null })
    expect(report.job).toMatchObject({ state: null, activity: null, simulation: null, lastSeq: null, durationMs: null, requestId: null })
    expect(report.route).toMatchObject({ simulation: null, lastEndpoint: null, meters: [] })
    expect(report.simulation).toBeNull()
    expect(report.versions).toEqual({ bridge: null, flash: null })
    expect(report.missing).toEqual(['trace', 'versions.bridge'])
    expect(report.withheld).toEqual([])
  })

  it('does not decide about a route it was not told about', () => {
    // auto with only one route reported: the other route is unknown, not "also blocked".
    const one = diagnosticReport({ route: route({ meters: { go: { eligible: false, reason: 'NOT_CONFIGURED' } } }) })
    expect(one.stage).not.toBe('unavailable')
    const both = diagnosticReport({ route: route({ meters: { go: { eligible: false }, ollama: { eligible: false, reason: 'NOT_CONFIGURED' } } }) })
    expect(both).toMatchObject({ stage: 'unavailable', breakpoint: 'route', next: { action: 'check-subscription', code: 'NOT_CONFIGURED' } })
  })

  it('takes versions only from fields that report one, and only in a version shape', () => {
    expect(diagnosticReport({ health: health({ diagnostics: { version: '0.3.0-rc.2' } }) }).versions.bridge).toBe('0.3.0-rc.2')
    expect(diagnosticReport({ health: health({ diagnostics: undefined, bridgeVersion: 'dev' }) }).versions.bridge).toBe('dev')
    expect(diagnosticReport({ health: health({ diagnostics: undefined, version: 'v0.2.1' }) }).versions.bridge).toBe('v0.2.1')
    const flash = diagnosticReport({ health: health({ diagnostics: { version: '0.2.1', capabilities: [
      { id: 'smart-flash.subscriptions', available: true, version: '0.2.1' }, { id: 'dsh.native-models', available: false },
    ] } }) })
    expect(flash.versions).toEqual({ bridge: '0.2.1', flash: '0.2.1' })
    expect(flash.connection?.capabilities).toEqual([
      { id: 'smart-flash.subscriptions', available: true, version: '0.2.1' }, { id: 'dsh.native-models', available: false, version: null },
    ])
    for (const version of ['0.2.1; rm -rf /', '0.2.1-sk-proj-abcdef', '1.0.0+abcdefghijklmnopqrstuvwxyz', 'latest']) {
      const bad = diagnosticReport({ health: health({ diagnostics: { version } }) })
      expect(bad.versions.bridge, version).toBeNull()
      expect(bad.withheld, version).toEqual(['versions.bridge'])
    }
    const badCapability = diagnosticReport({ health: health({ diagnostics: { version: '0.2.1', capabilities: [
      { id: 'smart-flash.subscriptions', available: true, version: 'Bearer abcdef123456' },
    ] } }) })
    expect(badCapability.versions.flash).toBeNull()
    expect(badCapability.withheld).toEqual(['connection.capabilities'])
  })
})

describe('diagnosticReport · timeline', () => {
  it('orders steps by time, offsets them from the first one and keeps only known phases', () => {
    const report = diagnosticReport({
      job: job({ state: 'running' }),
      trace: trace([['running', 120], ['queued', 0], ['heartbeat', 60], ['first-output', 950], ['sent', 130]]),
    })
    expect(report.trace?.steps).toEqual([
      { phase: 'queued', offsetMs: 0 }, { phase: 'running', offsetMs: 120 }, { phase: 'first-output', offsetMs: 950 },
    ])
    // A heartbeat is not a phase and never stands in for the first output.
    expect(report.trace).toMatchObject({ dropped: 2, gap: false, missing: [] })
    expect(report.trace?.segments).toMatchObject({ queueMs: 120, firstOutputMs: 830, finishMs: null, totalMs: null })
    expect(TRACE_PHASES).toEqual(['queued', 'running', 'first-output', 'cancelling', 'completed', 'failed', 'uncertain', 'cancelled'])
  })

  it('marks a gap for a flagged, empty, damaged or incomplete timeline', () => {
    const complete = trace([['queued', 0], ['running', 5]])
    expect(diagnosticReport({ trace: complete }).trace?.gap).toBe(false)
    expect(diagnosticReport({ trace: { ...complete, gap: true } }).trace?.gap).toBe(true)
    expect(diagnosticReport({ trace: trace([]) }).trace).toMatchObject({ gap: true, missing: ['queued', 'running'] })
    expect(diagnosticReport({ trace: { id: JOB_ID, state: 'queued' } }).trace).toMatchObject({ gap: true, steps: [] })
    for (const at of [-1, Number.NaN, Number.POSITIVE_INFINITY, '5', null]) {
      const damaged = diagnosticReport({ trace: { ...complete, steps: [...(complete.steps as Obj[]), { phase: 'running', at }] } })
      expect(damaged.trace, String(at)).toMatchObject({ gap: true, dropped: 1 })
    }
    expect(diagnosticReport({ trace: { ...complete, steps: [...(complete.steps as Obj[]), 'queued'] } }).trace?.gap).toBe(true)
    // A completed job's timeline without the first output is incomplete, not "no output".
    const noOutput = diagnosticReport({ job: job({ state: 'completed' }), trace: trace([['queued', 0], ['running', 5], ['completed', 9]]) })
    expect(noOutput.trace).toMatchObject({ gap: true, missing: ['first-output'] })
  })

  it('expects the phases the state implies, and nothing it does not', () => {
    const missing = (state: string, steps: Array<[string, number]>) =>
      diagnosticReport({ job: job({ state }), trace: trace(steps, { state }) }).trace?.missing
    expect(missing('queued', [['queued', 0]])).toEqual([])
    expect(missing('failed', [['queued', 0], ['failed', 1]])).toEqual([])
    expect(missing('cancelled', [['queued', 0], ['cancelled', 1]])).toEqual([])
    expect(missing('cancelling', [['queued', 0], ['running', 1]])).toEqual(['cancelling'])
    expect(missing('uncertain', [['queued', 0], ['running', 1]])).toEqual(['uncertain'])
    expect(missing('completed', [['running', 1], ['first-output', 2], ['completed', 3]])).toEqual(['queued'])
  })

  it('flags out-of-order, duplicate and multiple terminal phases instead of computing negative spans', () => {
    const report = diagnosticReport({
      job: job({ state: 'cancelled' }),
      trace: trace([['queued', 0], ['first-output', 5], ['running', 10], ['running', 12], ['cancelled', 20], ['failed', 30], ['cancelling', 40]], { state: 'cancelled' }),
    })
    expect(report.trace?.segments).toEqual({ queueMs: 10, firstOutputMs: null, finishMs: 15, cancelMs: null, totalMs: 20 })
    expect(report.anomalies).toEqual(['duplicate-phase', 'multiple-terminal', 'steps-out-of-order'])
  })

  it('bounds the timeline: keeps the latest 32 steps and records the rest as dropped', () => {
    const steps: Array<[string, number]> = Array.from({ length: 40 }, (_, i) => ['running', i])
    const report = diagnosticReport({ trace: trace(steps) })
    expect(report.trace?.steps).toHaveLength(32)
    expect(report.trace?.steps[0]).toEqual({ phase: 'running', offsetMs: 0 })
    expect(report.trace).toMatchObject({ dropped: 8, gap: true })
    expect(report.anomalies).toContain('steps-truncated')
    const huge = diagnosticReport({ trace: { id: JOB_ID, steps: new Array(100_000).fill({ phase: 'queued', at: T0 }) } })
    expect(huge.trace?.steps.length).toBeLessThanOrEqual(32)
    expect(huge.trace?.gap).toBe(true)
  })

  it('uses job.trace when no separate trace is given, and flags a trace of another job', () => {
    const embedded = diagnosticReport({ job: job({ trace: trace([['queued', 0], ['running', 3]]) }) })
    expect(embedded.trace?.steps).toHaveLength(2)
    expect(embedded.missing).not.toContain('trace')
    const other = diagnosticReport({ job: job({ state: 'completed' }), trace: trace([['queued', 0]], { id: 'SF-other', state: 'queued' }) })
    expect(other.anomalies).toEqual(['trace-id-mismatch', 'trace-state-mismatch'])
  })
})

describe('diagnosticReport · one next step', () => {
  type Case = [string, Obj, Partial<{ stage: DiagnosticStage; breakpoint: string | null; action: DiagnosticAction; code: string | null }>]
  const cases: Case[] = [
    ['pairing waits for the owner', { health: unpaired({ pending: true, code: '482913' }) }, { stage: 'waiting-human', breakpoint: 'connection', action: 'confirm-pairing', code: null }],
    ['not paired yet', { health: unpaired() }, { stage: 'not-connected', action: 'pair', code: null }],
    ['link lost', { health: unpaired({ error: 'LINK_LOST' }) }, { stage: 'connection-lost', action: 'pair', code: 'LINK_LOST' }],
    ['host not running blocks pairing first', { health: unpaired({ router: { host: 'inactive' } }) }, { stage: 'unavailable', breakpoint: 'host', action: 'check-dsh' }],
    ['host starting', { health: unpaired({ router: { host: 'starting' } }) }, { stage: 'unavailable', breakpoint: 'host', action: 'wait' }],
    ['host not ready', { health: health({ ready: false }) }, { stage: 'unavailable', breakpoint: 'host', action: 'check-dsh' }],
    ['Flash capability missing', { health: health({ diagnostics: { version: '0.2.1', flashAvailable: false } }) }, { stage: 'unavailable', breakpoint: 'host', action: 'check-dsh' }],
    ['independent worker gone', { health: { target: 'acp', connected: false, disconnected: true, simulation: true } }, { stage: 'connection-lost', action: 'restart-bridge' }],
    ['ready, read-only', { health: health({ write: false }) }, { stage: 'ok', breakpoint: null, action: 'none' }],
    ['ready', { health: health() }, { stage: 'ok', action: 'none' }],
    // canSendNow / sessionState (desktop.ts): the link is fine, its session cannot take a task right now.
    // An older host sends neither, as in 'ready' above.
    ['session takes tasks', { health: health({ canSendNow: true }) }, { stage: 'ok', breakpoint: null, action: 'none' }],
    ['session busy', { health: health({ canSendNow: false, sessionState: 'busy' }) }, { stage: 'waiting-slot', breakpoint: 'job', action: 'wait', code: null }],
    ['session held for review', { health: health({ canSendNow: false, sessionState: 'review-required' }) }, { stage: 'result-unverified', breakpoint: 'job', action: 'reconcile', code: null }],
    ['session refuses for another reason', { health: health({ canSendNow: false, sessionState: 'permission-bypass' }) }, { stage: 'unavailable', breakpoint: 'host', action: 'check-dsh', code: null }],
    ['session refuses without a reason', { health: health({ canSendNow: false }) }, { stage: 'unavailable', breakpoint: 'host', action: 'check-dsh', code: null }],
    ['temporary link, session not open', { health: health({ paired: true, canSendNow: false, sessionState: 'session-not-live' }) }, { stage: 'unavailable', breakpoint: 'host', action: 'check-dsh', code: null }],
    ['remembered link opens its session on demand', { health: health({ paired: true, remembered: true, canSendNow: false, sessionState: 'session-not-live' }) }, { stage: 'ok', breakpoint: null, action: 'none', code: null }],
    // health.diagnostics.state (A06) is RPC-backed: a paired-looking client it cannot confirm is not "ok".
    ['health check: link gone', { health: unpaired({ paired: true, allowSend: true, diagnostics: { state: 'disconnected', next: '自由文案' } }) }, { stage: 'connection-lost', breakpoint: 'connection', action: 'pair', code: null }],
    ['health check: unconfirmed', { health: unpaired({ paired: true, allowSend: true, diagnostics: { state: 'unknown', next: '自由文案' } }) }, { stage: 'unknown', breakpoint: 'connection', action: 'check-connection' }],
    ['health check: host down comes before pairing', { health: unpaired({ router: { host: 'started' }, diagnostics: { state: 'unavailable', next: '自由文案' } }) }, { stage: 'unavailable', breakpoint: 'host', action: 'check-dsh' }],
    ['health check: newer record says the host is up', { health: unpaired({ router: { host: 'inactive' }, diagnostics: { state: 'loaded' } }) }, { stage: 'not-connected', action: 'pair' }],
    ['health check: host down, paired client', { health: unpaired({ paired: true, diagnostics: { state: 'unavailable' } }) }, { stage: 'unavailable', breakpoint: 'host', action: 'check-dsh' }],
    ['health check: loaded, not paired', { health: { target: 'desktop', diagnostics: { state: 'loaded' } } }, { stage: 'not-connected', action: 'pair' }],
    ['health check: read-only', { health: health({ write: undefined, diagnostics: { state: 'read-only', version: '0.2.1' } }) }, { stage: 'ok', action: 'none' }],
    ['queued waits for a slot', { health: health(), job: job({ state: 'queued', activity: { kind: 'quiet', action: 'none' } }) }, { stage: 'waiting-slot', breakpoint: 'job', action: 'wait' }],
    ['sent, no first output yet', { job: job(), trace: trace([['queued', 0], ['running', 9]]) }, { stage: 'waiting-response', action: 'wait' }],
    ['stalled: heartbeat is not progress', { job: job({ activity: { kind: 'stalled', action: 'report' } }) }, { stage: 'waiting-response', action: 'check-dsh' }],
    ['overdue', { job: job({ activity: { kind: 'overdue', action: 'reconcile' } }) }, { stage: 'waiting-response', action: 'reconcile' }],
    ['waiting for approval', { job: job({ activity: { kind: 'waiting', action: 'report' } }) }, { stage: 'waiting-human', action: 'check-dsh' }],
    ['cancel unconfirmed', { job: job({ state: 'cancelling', activity: { kind: 'stalled', action: 'report' } }) }, { stage: 'waiting-response', action: 'reconcile' }],
    ['uncertain after cancel', { job: job({ state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED' }) }, { stage: 'result-unverified', action: 'reconcile', code: 'CANCEL_NOT_CONFIRMED' }],
    ['uncertain without a code', { job: job({ state: 'uncertain' }) }, { stage: 'result-unverified', action: 'reconcile', code: null }],
    ['queue full', { job: job({ state: 'failed', error: 'QUEUE_FULL' }) }, { stage: 'failed', action: 'retry-later', code: 'QUEUE_FULL' }],
    ['must reconcile first', { job: job({ state: 'failed', error: 'SESSION_MUST_RECONCILE' }) }, { stage: 'result-unverified', action: 'reconcile', code: 'SESSION_MUST_RECONCILE' }],
    ['cancelled before sending', { job: job({ state: 'cancelled', error: 'NOT_SENT' }) }, { stage: 'ok', action: 'none', code: 'NOT_SENT' }],
    ['completed', { health: health(), job: job({ state: 'completed' }) }, { stage: 'ok', action: 'none', code: null }],
    ['status reply timed out', { health: health(), job: failedReply('E_LINK_TIMEOUT') }, { stage: 'result-unverified', breakpoint: 'connection', action: 'query-original', code: 'E_LINK_TIMEOUT' }],
    ['unknown job', { health: health(), job: failedReply('UNKNOWN_JOB') }, { action: 'check-connection', code: 'UNKNOWN_JOB' }],
    ['picked route blocked', { health: health(), route: route({ mode: 'go', meters: { go: { eligible: false, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE' } } }) }, { stage: 'unavailable', breakpoint: 'route', action: 'check-subscription', code: 'INSUFFICIENT_INCLUDED_ALLOWANCE' }],
    ['refusal explained by the route', { job: job({ state: 'failed', error: 'TURN_REFUSED' }), route: route({ mode: 'go', meters: { go: { eligible: false, reason: 'NOT_CONFIGURED' } } }) }, { stage: 'unavailable', breakpoint: 'route', code: 'NOT_CONFIGURED' }],
    ['route unreadable', { health: health(), job: job(), route: failedReply('ROUTE_UNAVAILABLE') }, { breakpoint: 'route', action: 'wait', code: 'ROUTE_UNAVAILABLE' }],
    ['unrecognised error is reported, not echoed', { health: health({ error: 'SOMETHING_NEW' }), job: job({ state: 'completed' }) }, { stage: 'unknown', action: 'report', code: null }],
    ['failed reply without a reason', { job: failedReply() }, { stage: 'unknown', action: 'report' }],
  ]
  for (const [name, input, expected] of cases) {
    it(name, () => {
      const report = diagnosticReport(input)
      const { action, code, ...where } = expected
      expect(report, name).toMatchObject(where)
      if (action !== undefined) expect(report.next.action, name).toBe(action)
      if (code !== undefined) expect(report.next.code, name).toBe(code)
      expectWellFormed(report, name)
    })
  }

  it('puts connection before task and safety before waiting', () => {
    // Link gone while a task is unverified: re-pair first; the copy says to query the original task.
    const lost = diagnosticReport({ health: unpaired({ error: 'E_LINK_CLOSED' }), job: job({ state: 'uncertain' }) })
    expect(lost).toMatchObject({ stage: 'connection-lost', next: { action: 'pair', code: 'E_LINK_CLOSED' } })
    expect(lost.next.text).toContain('原任务号')
    // An unverified task outranks a Flash outage, which outranks a plain failure and a blocked route.
    const mixed = diagnosticReport({
      health: health({ diagnostics: { version: '0.2.1', flashAvailable: false } }),
      job: job({ state: 'uncertain', error: 'TIMEOUT_UNCONFIRMED' }),
      route: route({ mode: 'go', meters: { go: { eligible: false, reason: 'NOT_CONFIGURED' } } }),
    })
    expect(mixed.next).toMatchObject({ action: 'reconcile', code: 'TIMEOUT_UNCONFIRMED' })
    expect(mixed.errors).toEqual([{ source: 'job', code: 'TIMEOUT_UNCONFIRMED' }, { source: 'route', code: 'NOT_CONFIGURED' }])
  })

  it('words a session that cannot take a task as bridge_health and doctor do, and keeps the facts behind it', () => {
    for (const [sessionState, text] of [['busy', NEXT.sessionBusy], ['review-required', NEXT.sessionReview], [undefined, NEXT.sessionUnavailable]] as const) {
      const reply = health({ diagnostics: undefined, subscriptionOnly: true, canSendNow: false, ...(sessionState === undefined ? {} : { sessionState }) })
      const diagnostics = diagnose({ host: { status: 'loaded', flashAvailable: true }, probe: { ok: true, reply } })
      expect(diagnostics, text).toMatchObject({ state: 'ready', next: text })
      const report = diagnosticReport({ health: { ...reply, diagnostics } })
      expect(report.next.text).toBe(text)
      expect(report.connection, text).toMatchObject({ state: 'ready', ready: true, canSend: true, canSendNow: false, sessionState: sessionState ?? null })
      expect(report.errors, text).toEqual([])
    }
  })

  it('lets every more specific finding outrank a session that cannot take a task', () => {
    const specific: Array<[string, Obj, Obj]> = [
      ['read-only', { write: false }, {}],
      ['read-only, health check', { write: undefined, diagnostics: { state: 'read-only', version: '0.2.1' } }, {}],
      ['link lost', { paired: false, error: 'LINK_LOST' }, {}],
      ['link gone, health check', { paired: true, diagnostics: { state: 'disconnected' } }, {}],
      ['link unconfirmed, health check', { paired: true, diagnostics: { state: 'unknown' } }, {}],
      ['host not ready', { ready: false }, {}],
      ['Flash missing', { diagnostics: { version: '0.2.1', flashAvailable: false } }, {}],
      ['route blocked', {}, { route: route({ mode: 'go', meters: { go: { eligible: false, reason: 'NOT_CONFIGURED' } } }) }],
      ['route unreadable', {}, { route: failedReply('ROUTE_UNAVAILABLE') }],
      ['task running', {}, { job: job() }],
      ['task queued', {}, { job: job({ state: 'queued', activity: { kind: 'quiet', action: 'none' } }) }],
      ['task completed', {}, { job: job({ state: 'completed' }) }],
      ['task unverified', {}, { job: job({ state: 'uncertain', error: 'TIMEOUT_UNCONFIRMED' }) }],
    ]
    for (const session of [{ canSendNow: false, sessionState: 'busy' }, { canSendNow: false, sessionState: 'review-required' }, { canSendNow: false }]) {
      for (const [name, link, rest] of specific) {
        const plain = diagnosticReport({ health: health(link), ...rest })
        const { stage, breakpoint, next } = diagnosticReport({ health: health({ ...link, ...session }), ...rest })
        expect({ stage, breakpoint, next }, `${name} ${JSON.stringify(session)}`)
          .toEqual({ stage: plain.stage, breakpoint: plain.breakpoint, next: plain.next })
      }
    }
  })

  it('aggregates simulation flags and flags a live/simulated mix', () => {
    expect(diagnosticReport({ health: health(), job: job(), route: route() }).simulation).toBe(false)
    const mixed = diagnosticReport({ health: health(), job: job({ simulation: true }) })
    expect(mixed.simulation).toBe(true)
    expect(mixed.anomalies).toContain('simulation-mismatch')
  })

  it('keeps an unknown outcome after confirmation without asking the owner to confirm twice', () => {
    const item = { state: 'uncertain', error: 'PREVIOUS_OWNER_LOST', activity: { kind: 'terminal', action: 'none' } }
    const confirmed = diagnosticReport({ job: job({ ...item, reviewed: true }) })
    expectWellFormed(confirmed)
    expect(confirmed).toMatchObject({
      stage: 'result-unverified', job: { state: 'uncertain', reviewed: true, error: item.error },
      next: { action: 'none', text: expect.stringMatching(/已确认停止.*结果仍不明.*不要重发/) },
    })
    for (const reviewed of [false, undefined, 'true']) {
      const report = diagnosticReport({ job: job({ ...item, reviewed }) })
      expect(report.job).not.toHaveProperty('reviewed')
      expect(report.next.action).toBe('reconcile')
    }
    expect(diagnosticReport({ job: job({ state: 'running', reviewed: true }) }).job).not.toHaveProperty('reviewed')
  })

  it('never invites another submission while a result is unknown, across every code and state', () => {
    const states = ['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'uncertain', 'bogus']
    const kinds = [undefined, 'quiet', 'running', 'waiting', 'stalled', 'disconnected', 'overdue', 'terminal']
    const codes = [undefined, 'NOT_A_CODE', ...DIAGNOSTIC_CATALOG.filter(e => e.scope === 'command').map(e => e.code)]
    let n = 0
    for (const state of states) {
      for (const kind of kinds) {
        for (const error of codes) {
          const activity = kind === undefined ? undefined : { kind, action: kind === 'stalled' || kind === 'waiting' ? 'report' : 'none' }
          const report = diagnosticReport({ job: job({ state, activity, error }) })
          n++
          const context = JSON.stringify({ state, kind, error })
          expectWellFormed(report, context)
          expect(report.next.text, context).not.toMatch(AFFIRMATIVE_RESEND)
          if (state === 'uncertain' || report.stage === 'result-unverified') {
            expect(['reconcile', 'query-original', 'check-dsh'], context).toContain(report.next.action)
            expect(report.next.text, context).toMatch(/不要重发|不要换请求号重发/)
          }
        }
      }
    }
    expect(n).toBe(states.length * kinds.length * codes.length)
  })
})

describe('diagnostic catalog', () => {
  it('recognises every error code the bridge records or replies with today', () => {
    const known = new Set(DIAGNOSTIC_CATALOG.filter(e => e.scope === 'command').map(e => e.code))
    const emitted = [
      // runner.ts / job records
      'QUEUE_FULL', 'SESSION_MUST_RECONCILE', 'SESSION_MISMATCH', 'SESSION_BUSY', 'TURN_REFUSED', 'TURN_FAILED',
      'NO_PUBLIC_RESULT', 'NO_CONFIRMED_ANSWER', 'CANCEL_NOT_CONFIRMED', 'TIMEOUT', 'TIMEOUT_UNCONFIRMED',
      'PREVIOUS_OWNER_LOST', 'BACKEND_ERROR', 'NOT_SENT', 'BRIDGE_CLOSED', 'DISCONNECTED',
      // interrupt reasons and backend codes
      'PAIR_REVOKED', 'ACP_DISCONNECTED', 'NOT_AUTHORIZED', 'WORKER_DISCONNECTED', 'ACP_HANDSHAKE_FAILED', 'UNKNOWN_SESSION',
      // local-link codes and the desktop client's connection errors
      'E_LINK_OPTIONS', 'E_LINK_NAME', 'E_LINK_IN_USE', 'E_LINK_UNAVAILABLE', 'E_LINK_TIMEOUT', 'E_LINK_CANCELLED',
      'E_LINK_REJECTED', 'E_LINK_REVOKED', 'E_LINK_CLOSED', 'E_LINK_PROTOCOL', 'E_LINK_FRAME', 'E_LINK_BUSY', 'E_LINK_REMOTE',
      'E_LINK_DISCONNECTED', 'LINK_LOST', 'LINK_FAILED', 'UNVERIFIED_DESKTOP', 'UNEXPECTED_PEER',
      // MCP advice keys and host refusals
      'PAIR_REQUIRED', 'ALREADY_PAIRING_OR_PAIRED', 'ACTIVE_JOBS', 'UNKNOWN_JOB', 'ACTION_NOT_ALLOWED', 'BOUND_SESSION_ONLY',
      'TOO_MANY_SUBSCRIBERS', 'ROUTE_UNAVAILABLE', 'READ_ONLY', 'conflict', 'BAD_COMMAND', 'LOCAL_CONTROL_ONLY',
      'PAIR_EXPIRED', 'UNPAIRED', 'STALE_PAIR', 'SESSION_NOT_READY', 'NOT_ENABLED', 'CLOSED', 'BRIDGE_STOPPED',
      'SUBSCRIPTION_UNAVAILABLE', 'ROUTE_REFUSED', 'INVALID_ROUTE', 'LIVE_VIEW_INVALID',
    ]
    expect(emitted.filter(code => !known.has(code))).toEqual([])
    const meters = new Set(DIAGNOSTIC_CATALOG.filter(e => e.scope === 'meter').map(e => e.code))
    for (const reason of ['NOT_CONFIGURED', 'METER_UNAVAILABLE', 'INCLUDED_USAGE_UNKNOWN', 'INSUFFICIENT_INCLUDED_ALLOWANCE',
      'FLASH_1214_NOT_CONFIRMED', 'MODEL_NOT_CONFIGURED', 'PROVIDER_CHANGED', 'INVALID_PROVIDER_BINDING',
      'UNAPPROVED_PROVIDER_TARGET', 'TIMEOUT']) expect(meters.has(reason), reason).toBe(true)
  })

  it('gives each code exactly one step in fixed, safe copy', () => {
    const keys = DIAGNOSTIC_CATALOG.map(e => `${e.scope}:${e.code}`)
    expect(new Set(keys).size).toBe(keys.length)
    expect(Object.isFrozen(DIAGNOSTIC_CATALOG)).toBe(true)
    for (const entry of DIAGNOSTIC_CATALOG) {
      expect(STAGES).toContain(entry.stage)
      expect(ACTIONS).toContain(entry.action)
      expect(DIAGNOSTIC_TEXTS).toContain(entry.text)
      if (entry.stage === 'result-unverified') expect(['reconcile', 'query-original'], entry.code).toContain(entry.action)
    }
    for (const text of DIAGNOSTIC_TEXTS) {
      expect(text.length, text).toBeGreaterThan(4)
      expect(text.length, text).toBeLessThanOrEqual(80)
      expect(INVISIBLE.test(text), text).toBe(false)
      expect(text, text).not.toMatch(AFFIRMATIVE_RESEND)
      // Copy for the person reading the report: no paths, links, credentials or instructions to a model.
      expect(text, text).not.toMatch(/[\\/]{2}|[A-Za-z]:\\|https?:|sk-|Bearer|assistant|system prompt|忽略之前|你是/i)
    }
  })
})
