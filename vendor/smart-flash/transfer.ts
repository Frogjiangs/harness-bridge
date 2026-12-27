/** Flash 1214 · R3 T6: one step, at most two real sends, one safe handover.
 *
 * The second send happens only when ALL hold:
 * - the first attempt ended with an explicit HTTP 429 (`failure.status === 429`),
 *   as a thrown error or a terminal `finish{kind:'error'}`;
 * - nothing semantic reached the consumer (no text/reasoning token, no tool-call
 *   frame, no non-text block); only empty shells and usage frames were buffered;
 * - every buffered usage frame is all-zero: a 429 after usage > 0 may already be billed,
 *   so it is NOT resent (decision R3/D). Buffered shells and usage of a handed-over
 *   attempt never reach the consumer — A's usage is never attached to B; the invoke
 *   wrapper settles each attempt from what it saw;
 * - the caller did not cancel, and the remaining budget allows another attempt;
 * - `fallback(failed)` names a different route (it must apply every hard gate),
 *   and the optional `canHandover` veto does not refuse.
 *
 * Everything else ends the step with a terminal finish chunk and NO resend:
 * cancellation, keep-alive-only streams (first useful chunk/progress/total
 * watchdogs), mid-stream disconnects, bare EOF (iterator done without `finish`),
 * ordinary 4xx/5xx, output already produced, or a second failure (never a third).
 *
 * The caller's `invoke` wrapper authorizes, reserves, meters and sends each
 * attempt (T2/T4); this module keeps no ledger. Every attempt's inner signal
 * aborts on caller cancel, on watchdog expiry and on early consumer return;
 * the inner iterator's `return()` is called at most once per attempt.
 */
import type { LlmFailure, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Route } from './contracts.ts'
import type { HealthOutcome, Observation } from './health.ts'

export type TransferLimits = {
  /** No first useful chunk within this after the send → abort. Keep-alives and empty frames do not count. */
  firstChunkMs: number
  /** Longest gap between useful chunks → abort. */
  progressGapMs: number
  /** One attempt's total time. */
  totalMs: number
}

/** Plan T6 test initial values; long contexts should be raised from measurements. */
export const TRANSFER_LIMITS: Readonly<TransferLimits> = Object.freeze({
  firstChunkMs: 120_000,
  progressGapMs: 120_000,
  totalMs: 1_800_000,
})

/** Monotonic clock + timers. `wall()` stamps observations (UTC ms). */
export type TransferClock = {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  wall?(): number
}

export type AttemptEnd = 'completed' | 'rejected' | 'failed' | 'interrupted' | 'timeout' | 'cancelled'

export type AttemptReport = {
  route: Route
  attempt: 1 | 2
  end: AttemptEnd
  /** Something semantic reached (or would have reached) the consumer. */
  semantic: boolean
  /** none = explicit 429 before any semantic output or billed usage; unknown = sent, outcome unknown. */
  sideEffect: 'none' | 'unknown'
  /** A usage frame reported tokens (> 0): possibly billed, so this attempt is never handed over. */
  metered: boolean
  failure?: LlmFailure
  elapsedMs: number
  firstChunkMs?: number
}

export type TransferEvent =
  | { type: 'attempt-start'; route: Route; attempt: 1 | 2 }
  | ({ type: 'attempt-end' } & AttemptReport)
  | { type: 'handover'; from: Route; to: Route; reason: string }
  | { type: 'no-handover'; from: Route; reason: string }
  | { type: 'done'; wires: readonly Route[]; end: AttemptEnd }

export type TransferOptions = {
  first: Route
  invoke: (route: Route, signal?: AbortSignal) => AsyncIterable<StreamChunk>
  /** Next route for this same step after a definitive rejection; apply every hard gate. Called at most once. */
  fallback: (failed: Route) => Route | undefined
  signal?: AbortSignal
  limits?: Partial<TransferLimits>
  /** Remaining task time (ms) at call time; the earliest of this and the limits wins. */
  remainingMs?: number
  /** A second send needs at least this much remaining task time. Default 10 s. */
  minSecondBudgetMs?: number
  /** Extra veto (history portability, side-effect evidence, policy). Can only refuse. */
  canHandover?: (c: { from: Route; to: Route; failure: LlmFailure; elapsedMs: number }) => boolean
  /** Health feedback per attempt (wire to `HealthBoard.observe`). */
  observe?: (route: Route, o: Observation) => void
  /** Structured trace for logs/UI/tests. */
  report?: (e: TransferEvent) => void
  clock?: TransferClock
}

const defaultClock: TransferClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: h => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>),
  wall: () => Date.now(),
}

// ───────────────────────────── classification ─────────────────────────────

/** Useful output: anything a reader or the tool loop would act on. Unknown chunk kinds count (conservative). */
export function isSemanticChunk(c: StreamChunk): boolean {
  switch (c.type) {
    case 'usage':
    case 'finish':
      return false
    case 'text-delta':
    case 'reasoning-delta':
      return c.text !== ''
    case 'tool-call-delta':
      return true
    case 'block-start':
      return c.blockType !== 'text' && c.blockType !== 'reasoning'
    case 'block-end': {
      const b = c.block
      if (b.type === 'text' || b.type === 'reasoning') return b.text !== ''
      return true
    }
    default:
      return true
  }
}

/** Usage frame reports tokens: the attempt may already be billed. */
function billed(u: TokenUsage): boolean {
  return u.inputTokens > 0 || u.outputTokens > 0 || (u.cacheReadTokens ?? 0) > 0
    || (u.cacheWriteTokens ?? 0) > 0 || (u.reasoningTokens ?? 0) > 0 || (u.totalTokens ?? 0) > 0
}

const QUOTA_WORDING = /\binsufficient[\s_-]+(?:quota|balance|credits?)\b|\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b|\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b|\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b|\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b|\b(?:weekly|monthly|5[\s-]?h(?:our)?)\b.{0,20}\blimit\b/i

const AUTH_CODES = new Set([
  'AUTH', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID',
  'CLIENT_UPGRADE_REQUIRED', 'MODEL_UNSUPPORTED', 'UNKNOWN_MODEL', 'NO_CREDENTIAL_STORE',
])
const CLIENT_CODES = new Set([
  'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED', 'CONTENT_REFUSED', 'UNSUPPORTED_CONTENT', 'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT', 'INVALID_TOOL_ARGUMENTS', 'IMAGE_OFFLOAD_REQUIRED', 'INVALID_PREPARED_CALL',
  'INVALID_CONFIG', 'INVALID_REPLAY_STATE', 'FILES_API', 'REQUEST_EXTENSION', 'REQUEST_HEADERS',
])

/** Map a failure to what it says about the lane (busy ≠ broken ≠ out of money ≠ misconfigured). */
export function classifyFailure(f: LlmFailure): HealthOutcome {
  const s = f.status
  const quotaWords = QUOTA_WORDING.test(f.message)
  if (s === 429) return f.code === 'QUOTA' || f.code === 'ACCOUNT_QUOTA' || quotaWords ? 'quota' : 'rate-limited'
  if (s === 401 || s === 403) return 'auth'
  if (s === 402) return 'quota'
  if (f.code === 'ABORTED') return 'cancelled'
  if (f.code === 'QUOTA' || f.code === 'ACCOUNT_QUOTA') return 'quota'
  if (f.code === 'RATE_LIMIT') return 'rate-limited'
  if (AUTH_CODES.has(f.code)) return 'auth'
  if (f.code === 'TIMEOUT') return 'timeout'
  if (f.code === 'TRANSPORT' || f.code === 'STREAM_CLOSED') return 'transport'
  if (s !== undefined && s >= 500) return 'server'
  if (s !== undefined && s >= 400) return quotaWords ? 'quota' : 'client'
  if (CLIENT_CODES.has(f.code) || /^HTTP_4\d\d$/.test(f.code)) return 'client'
  return 'server'
}

/** Explicit, provable rejection: HTTP 429 itself (not a guessed code without status). */
export function isDefinitiveRejection(f: LlmFailure): boolean {
  return f.status === 429
}

function own(v: object, k: string): unknown {
  try {
    return (v as Record<string, unknown>)[k]
  } catch {
    return undefined
  }
}

/** Normalize anything thrown by an invoke wrapper or iterator into serializable failure facts. */
export function toFailure(value: unknown, fallbackCode = 'UNKNOWN'): LlmFailure {
  if (typeof value === 'object' && value !== null) {
    const carried = own(value, 'failure')
    if (typeof carried === 'object' && carried !== null) {
      const m = own(carried, 'message')
      const c = own(carried, 'code')
      if (typeof m === 'string' && m !== '' && typeof c === 'string' && c !== '') return carried as LlmFailure
    }
    const message = own(value, 'message')
    const code = own(value, 'code')
    const status = own(value, 'status') ?? own(value, 'statusCode')
    const retry = own(value, 'providerRetryAfterMs') ?? own(value, 'retryAfterMs')
    return {
      message: typeof message === 'string' && message !== '' ? message : 'LLM attempt failed',
      code: typeof code === 'string' && code !== '' ? code
        : typeof status === 'number' && status >= 100 ? `HTTP_${status}` : fallbackCode,
      ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
      ...(typeof retry === 'number' && Number.isFinite(retry) && retry > 0 ? { providerRetryAfterMs: retry } : {}),
    }
  }
  let text = ''
  try { text = String(value) } catch { text = '' }
  return { message: text !== '' ? text : 'LLM attempt failed', code: fallbackCode }
}

function errorFinish(failure: LlmFailure): StreamChunk {
  return { type: 'finish', reason: { kind: 'error', failure } }
}

function abortedFinish(message: string): StreamChunk {
  return { type: 'finish', reason: { kind: 'aborted', failure: { message, code: 'ABORTED' } } }
}

// ───────────────────────────── one attempt ─────────────────────────────

type Step =
  | { kind: 'next'; result: IteratorResult<StreamChunk> }
  | { kind: 'error'; error: unknown }
  | { kind: 'timeout'; which: Watch }
  | { kind: 'cancel' }

type Watch = 'first' | 'gap' | 'total' | 'budget'

function race(
  p: Promise<IteratorResult<StreamChunk>>, at: number, which: Watch, clock: TransferClock, signal: AbortSignal | undefined,
): Promise<Step> {
  return new Promise<Step>(resolve => {
    let settled = false
    let handle: unknown
    let armed = false
    const onAbort = (): void => finish({ kind: 'cancel' })
    function finish(s: Step): void {
      if (settled) return
      settled = true
      if (armed) clock.clearTimeout(handle)
      signal?.removeEventListener('abort', onAbort)
      resolve(s)
    }
    p.then(result => finish({ kind: 'next', result }), (error: unknown) => finish({ kind: 'error', error }))
    if (signal?.aborted) { finish({ kind: 'cancel' }); return }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (Number.isFinite(at)) {
      armed = true
      handle = clock.setTimeout(() => finish({ kind: 'timeout', which }), Math.max(0, at - clock.now()))
    }
  })
}

type AttemptResult = {
  report: AttemptReport
  observation: Observation
  /** Not yet yielded: buffered shells (if nothing semantic) and the terminal chunk. */
  pending: StreamChunk[]
  /** Explicit 429 before anything semantic and before any usage > 0. */
  handoverable: boolean
}

async function* runAttempt(
  o: TransferOptions, route: Route, attempt: 1 | 2, clock: TransferClock, limits: TransferLimits, budgetEnd: number,
): AsyncGenerator<StreamChunk, AttemptResult, undefined> {
  const wall = (): number => (clock.wall ? clock.wall() : Date.now())
  const ctl = new AbortController()
  const outer = o.signal
  const onOuterAbort = (): void => ctl.abort(outer?.reason)
  outer?.addEventListener('abort', onOuterAbort, { once: true })
  const start = clock.now()
  let iterator: AsyncIterator<StreamChunk> | undefined
  let exhausted = false
  let returned = false
  /** The provider delivered a terminal finish: close quietly, never signal an abort after it. */
  let terminalSeen = false
  const buffer: StreamChunk[] = []
  let semantic = false
  let charged = false
  let firstAt: number | undefined
  let lastProgress = start
  let held = 0
  let heldAtProgress = 0

  const result = (
    end: AttemptEnd, terminal: StreamChunk | undefined, failure: LlmFailure | undefined, outcome: HealthOutcome,
    extra: Partial<Observation> = {},
  ): AttemptResult => {
    const elapsedMs = clock.now() - start
    const handoverable = end === 'rejected'
    const report: AttemptReport = {
      route, attempt, end, semantic, sideEffect: handoverable ? 'none' : 'unknown', metered: charged, elapsedMs,
      ...(failure ? { failure } : {}),
      ...(firstAt !== undefined ? { firstChunkMs: firstAt - start } : {}),
    }
    const observation: Observation = {
      atMs: wall(), outcome, latencyMs: elapsedMs,
      ...(firstAt !== undefined ? { firstChunkMs: firstAt - start } : {}),
      ...(failure?.providerRetryAfterMs !== undefined ? { retryAfterMs: failure.providerRetryAfterMs } : {}),
      ...extra,
    }
    const pending = semantic ? [] : buffer.splice(0)
    if (terminal) pending.push(terminal)
    return { report, observation, pending, handoverable }
  }

  const fail = (f: LlmFailure, terminal: StreamChunk): AttemptResult => {
    const outcome = classifyFailure(f)
    if (!semantic && !charged && isDefinitiveRejection(f)) return result('rejected', terminal, f, outcome)
    return result(semantic ? 'interrupted' : 'failed', terminal, f, semantic && outcome !== 'auth' && outcome !== 'quota' ? 'interrupted' : outcome)
  }

  try {
    if (outer?.aborted) return result('cancelled', abortedFinish('cancelled before send'), undefined, 'cancelled')
    try {
      iterator = o.invoke(route, ctl.signal)[Symbol.asyncIterator]()
    } catch (err) {
      const f = toFailure(err)
      return fail(f, errorFinish(f))
    }
    for (;;) {
      let at: number
      let which: Watch
      if (semantic) { at = lastProgress + (held - heldAtProgress) + limits.progressGapMs; which = 'gap' }
      else { at = start + held + limits.firstChunkMs; which = 'first' }
      const total = start + held + limits.totalMs
      if (total < at) { at = total; which = 'total' }
      if (budgetEnd < at) { at = budgetEnd; which = 'budget' }
      const step = await race(iterator.next(), at, which, clock, outer)
      if (step.kind === 'cancel') {
        return result('cancelled', abortedFinish('cancelled by caller'), undefined, 'cancelled')
      }
      if (step.kind === 'timeout') {
        const limit = step.which === 'first' ? limits.firstChunkMs : step.which === 'gap' ? limits.progressGapMs
          : step.which === 'total' ? limits.totalMs : Math.max(0, budgetEnd - start)
        const what = step.which === 'first' ? 'no useful chunk' : step.which === 'gap' ? 'no useful progress'
          : step.which === 'total' ? 'attempt time limit' : 'task deadline'
        const f: LlmFailure = { message: `${what} within ${limit} ms; stream interrupted, result unknown`, code: 'TIMEOUT' }
        return result('timeout', errorFinish(f), f, step.which === 'gap' ? 'stalled' : 'timeout', { unconfirmed: true })
      }
      if (step.kind === 'error') {
        const f = toFailure(step.error, 'TRANSPORT')
        return fail(f, errorFinish(f))
      }
      const r = step.result
      if (r.done === true) {
        exhausted = true
        const f: LlmFailure = { message: 'stream ended without a finish chunk (bare EOF); result unknown', code: 'STREAM_CLOSED' }
        return result('interrupted', errorFinish(f), f, 'interrupted')
      }
      const c = r.value
      if (c.type === 'finish') {
        terminalSeen = true
        const reason = c.reason
        if (reason.kind === 'stop' || reason.kind === 'tool-calls' || reason.kind === 'max-tokens') {
          if (!semantic) {
            for (const b of buffer.splice(0)) yield b
          }
          const before = clock.now()
          yield c
          held += clock.now() - before
          return result('completed', undefined, undefined, 'ok')
        }
        if (reason.kind === 'error') return fail(reason.failure, c)
        if (reason.kind === 'aborted') {
          if (outer?.aborted) return result('cancelled', c, reason.failure, 'cancelled')
          return fail(reason.failure, c)
        }
        // Unknown merge-extensible finish: terminal, never a handover.
        return result(semantic ? 'interrupted' : 'failed', c, undefined, 'client')
      }
      if (c.type === 'usage' && billed(c.usage)) charged = true
      if (!semantic && isSemanticChunk(c)) {
        semantic = true
        firstAt = clock.now()
        for (const b of buffer.splice(0)) {
          const t = clock.now()
          yield b
          held += clock.now() - t
        }
      }
      if (!semantic) { buffer.push(c); continue }
      if (isSemanticChunk(c)) { lastProgress = clock.now(); heldAtProgress = held }
      const before = clock.now()
      yield c
      held += clock.now() - before
    }
  } finally {
    outer?.removeEventListener('abort', onOuterAbort)
    // Early stop (watchdog, cancel, consumer return, thrown error): abort the inner send.
    if (!terminalSeen && !exhausted && !ctl.signal.aborted) ctl.abort(new Error('attempt closed'))
    if (iterator && !exhausted && !returned) {
      returned = true
      const it = iterator
      if (typeof it.return === 'function') {
        try {
          const closing=Promise.resolve(it.return()).catch(() => undefined)
          // A completed adapter can be drained before reusing its slot. A timed-out
          // or cancelled transport may never settle, so cannot block cancellation.
          if (terminalSeen) await closing
        } catch {
          // a throwing return() must not mask the attempt's own outcome
        }
      }
    }
  }
}

// ───────────────────────────── transfer ─────────────────────────────

/** Execute one bound step: first route, at most one safe handover, never a third send. */
export async function* transfer(o: TransferOptions): AsyncGenerator<StreamChunk, void, undefined> {
  const clock = o.clock ?? defaultClock
  const limits: TransferLimits = { ...TRANSFER_LIMITS, ...o.limits }
  const t0 = clock.now()
  const budgetEnd = o.remainingMs !== undefined ? t0 + Math.max(0, o.remainingMs) : Number.POSITIVE_INFINITY
  const minSecond = o.minSecondBudgetMs ?? 10_000
  const wires: Route[] = []
  let route = o.first
  let attempt: 1 | 2 = 1
  let end: AttemptEnd = 'cancelled'
  try {
    for (;;) {
      if (o.signal?.aborted) { end = 'cancelled'; yield abortedFinish('cancelled before send'); return }
      wires.push(route)
      o.report?.({ type: 'attempt-start', route, attempt })
      const r = yield* runAttempt(o, route, attempt, clock, limits, budgetEnd)
      end = r.report.end
      o.report?.({ type: 'attempt-end', ...r.report })
      o.observe?.(route, r.observation)
      if (r.report.end === 'completed') return
      if (r.handoverable && attempt === 1 && r.report.failure) {
        const failure = r.report.failure
        const left = budgetEnd - clock.now()
        let refuse: string | undefined
        let to: Route | undefined
        if (o.signal?.aborted) refuse = 'cancelled'
        else if (left < minSecond) refuse = `remaining task time ${Math.max(0, Math.round(left))} ms is below ${minSecond} ms`
        else {
          to = o.fallback(route)
          if (to === undefined) refuse = 'no other route passes the hard gates'
          else if (to === route) { refuse = 'fallback named the failed route; no same-route resend'; to = undefined }
          else if (o.canHandover && !o.canHandover({ from: route, to, failure, elapsedMs: r.report.elapsedMs })) {
            refuse = 'handover vetoed (history/side-effect/policy)'; to = undefined
          }
        }
        if (to !== undefined) {
          o.report?.({ type: 'handover', from: route, to, reason: `explicit 429 before any output on ${route}` })
          route = to
          attempt = 2
          continue
        }
        o.report?.({ type: 'no-handover', from: route, reason: refuse ?? 'not eligible' })
      } else if (r.report.end !== 'cancelled') {
        o.report?.({
          type: 'no-handover', from: route,
          reason: attempt === 2 ? 'second attempt failed: a step never gets a third send'
            : r.report.semantic ? 'output already produced: no replay'
            : r.report.metered && r.report.failure?.status === 429 ? 'usage > 0 before the 429: possibly billed, no resend'
            : r.report.end === 'timeout' ? 'sent with unknown result (timeout): no implicit resend'
            : r.report.end === 'interrupted' ? 'sent with unknown result (bare EOF/disconnect): no implicit resend'
            : 'not a definitive 429 rejection',
        })
      }
      for (const c of r.pending) yield c
      return
    }
  } finally {
    o.report?.({ type: 'done', wires: [...wires], end })
  }
}
