/**
 * Desktop agent entry: a restricted, non-GUI business entry into an already
 * live DSH 0.3.0-rc.2 session. One entry serves exactly one logical model
 * selection, fixed by its policy:
 * - `desktopAgent(ctx)`: the isolated Smart Flash simulation
 *   (`smart-flash/flash-1214`), whose model routes are all in-process.
 * - `createDesktopAgent(ctx, policy)`: one other selection with its own proof,
 *   such as the live Smart Flash subscription in `live-agent.ts`.
 * Owner pairing and which sessions a caller may name belong to the bridge
 * controller; this module only decides whether one named session may take one
 * plain-text task, and runs it.
 *
 * Every rule below is enforced in code, failing closed:
 * - Live only. Sessions resolve through the live agent registry
 *   (`ctx.agents.get`); nothing is resumed or loaded from disk.
 * - Root, ordinary sessions only: no parent, no `origin`, no delegation depth.
 * - One selection only. The next-step selection must be the policy's, and the
 *   policy must verify what serves it (the simulation: the provider is
 *   registered as the isolated simulation). After submission each step of the
 *   bridge's own turn is re-checked in `agent/pre-step`, and every model
 *   request attributed to the task is re-checked in `llm/stream`; any other
 *   route is failed before anything is sent, never re-routed. Both guards are
 *   the outermost listeners of their events, so no other listener can serve
 *   or pass on a request (or a step) before the guard has judged it.
 * - Inner dispatch only from inside. A policy may let the adapter of its
 *   served selection dispatch further requests (the live subscription's
 *   physical endpoint). Such a request passes only while it is issued from
 *   inside the stream of a request this task admitted, for the same session
 *   (tracked with AsyncLocalStorage); the same request made anywhere else is
 *   judged as a request of its own. The same tracking keeps an auxiliary
 *   request (a title, a compaction) under its task's checks until it ends by
 *   itself, however long the task has been over; once the task is stopped,
 *   none of them is sent any more. The owner's own later requests carry no
 *   such mark.
 * - Judged once more as it leaves. pi-ai asks `llm-pi-ai/request-headers`
 *   synchronously, right before the request's own I/O, and a throw there sends
 *   nothing. It is the latest moment DSH offers, and where Smart Flash makes
 *   its own last check.
 * - Bound to what admitted it. A policy may bind each task, at submission, to
 *   what serves it then (the live subscription service). Once that is gone or
 *   replaced, the task's later steps and requests fail before sending, and a
 *   turn that ends in error reports that as its failure.
 * - No queue jumping. A running agent, an open turn, pending inbox input or a
 *   bridge task already on the session is refused. Check and submission run in
 *   one synchronous block.
 * - Plain text only. No tool calls, approvals, model switches or commands are
 *   accepted, and the bridge never answers a permission prompt.
 * - Cancellation touches only the bridge's own message or turn: a pending
 *   message is withdrawn from the inbox; an open bridge turn is cancelled with
 *   `keepInbox`, so work queued by others survives. Unloading the entry's
 *   context cancels its tasks the same way and settles each of them once.
 * - Output is this turn's public text and coarse progress only: never
 *   reasoning, tool payloads, history, settings or credentials. A failure is
 *   reported once and never replayed.
 * - Security-disabled. When the host surface this relies on is absent, every
 *   call refuses with a `security-disabled` reason.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm-pi-ai'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { createUserMessage, isAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { createDshHostCaps } from './dsh-caps.ts'
import { IDLE_SETTING_NOTICES, SYSTEM_PASSIVE_SOURCES, beginTask, completedOf, discardNotice, endTask, isOwnerMessage, overFollow, queuedNotice, releaseTaskInputs, rootSessionOf, stepOf, stopTree, taskOf, treeOf, type Joined, type TaskTree, type TreeHeader, type TreeHost, type Writer } from './task-tree.ts'
import { journalBusy } from './store.ts'
import { nameUntitled } from './workers.ts'

/** The only selection the simulation entry serves. */
export const DESKTOP_PROVIDER = 'smart-flash'
export const DESKTOP_MODEL = 'flash-1214'
/**
 * In-process simulated routes the Smart Flash bridge itself dispatches to.
 * A plain literal, so a bundle that never builds the simulation entry drops it.
 */
const SIMULATED_ROUTES: Readonly<Record<string, string>> = {
  'sf-mock-go': 'deepseek-v4.1-flash',
  'sf-mock-ollama': 'deepseek-v4.1-flash:1214',
  'sf-mock-official': 'deepseek-flash',
}
/** Marker the Smart Flash simulation puts in its provider name. */
const SIMULATION_MARK = '隔离模拟'
/** Longest accepted prompt, in UTF-16 code units. */
export const MAX_TEXT_LENGTH = 32_000
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
/** Plain text only: no C0/C1 control characters except tab and line breaks. */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/

/** Stable codes used in `reason`, in emitted events and in refusal text. */
export const DESKTOP_CODES = {
  DISABLED: 'security-disabled',
  INVALID: 'invalid-request',
  CONTROL: 'control-not-accepted',
  NO_SESSION: 'session-not-live',
  NOT_ROOT: 'not-root-session',
  NOT_ORDINARY: 'not-ordinary-session',
  NOT_SIMULATION: 'not-simulation-route',
  UNVERIFIED: 'simulation-unverified',
  BUSY: 'busy',
  ROUTE_CHANGED: 'route-changed',
  NOT_ENTERED: 'turn-not-entered',
  DISCARDED: 'discarded-by-host',
  CLOSED: 'session-closed',
  FAILED: 'turn-failed',
  UNLOADED: 'bridge-unloaded',
} as const

/** Failure code on the terminal chunk of a refused model request. */
export const ROUTE_BLOCKED_CODE = 'DESKTOP_AGENT_ROUTE_BLOCKED'

/** Failure codes of a task that ran but has no answer to hand over. */
export const TASK_CODES = {
  /** The owner's own message joined the bridge's turn before its answer had ended. */
  OWNER_JOINED: 'OWNER_JOINED',
  /** The turn ended without a word of public answer text. */
  EMPTY_ANSWER: 'EMPTY_ANSWER',
} as const

/** At most one coarse "thinking" note per this many milliseconds; never any of the reasoning itself. */
const THINKING_MS = 10_000

/*
 * 0.2.22: DSH runs every subagent in the background and tells the model to end its turn while only waiting for their
 * results is left: the next result wakes the session for a new turn. A task whose own turn ended so is not over: it
 * waits for the subagents of its tree that DSH runs (those whose results wake the session) and for the turns their
 * results wake (see task-tree.ts, `follow`), and its answer is that of the last of those turns. Background commands are
 * not waited for (a server may run for good).
 */
/** How often a task waiting for its background work looks again. */
const BACKGROUND_TICK_MS = 200
/** A subagent of the task seen idle is closed by DSH, and its notice sent to the session, within this time; one still
 * there after it, with nothing queued, is not waited for any longer. One idle with input queued is parked: DSH keeps it
 * until someone writes to it, and so it is not waited for at all. */
const SETTLING_MS = 2_000
/** A direct subagent of the session that has just closed: its notice may still be on its way there for this long. */
const HANDOVER_MS = 2_000
/** Nothing of the task's background work seen going on for this long: it is over. */
const QUIET_MS = 500
/** At most one progress note per this many milliseconds for the work of the task's subagents. */
const MEMBER_NOTE_MS = 5_000
/** Earlier turns told after the answer: at most this many, each cut to this many characters. */
const ROUNDS_TOLD = 8
const ROUND_CHARS = 500

/**
 * - `end_turn`: the bridge's turn completed.
 * - `max_tokens`: completed at an output ceiling.
 * - `cancelled`: the caller's signal, or the host, cancelled this task.
 * - `refusal`: nothing was sent (or a later step was stopped before sending).
 * - `error`: the turn failed after it was sent; it is not replayed.
 */
export type DesktopStopReason = 'end_turn' | 'max_tokens' | 'cancelled' | 'refusal' | 'error'

export interface DesktopInspection {
  /** Whether `run` would accept a task on this session right now. */
  available: boolean
  busy: boolean
  model: string
  provider: string
  reason?: string
  /** Smart Flash's own `officialBalanceServesT3`, from the reading `available` and `reason` were judged by. For receipts. */
  officialBalanceServesT3?: boolean
}

export interface DesktopResult {
  stopReason: string
  text: string
  /**
   * Why, when the task did not end with an answer: the refusal code of a
   * `refusal` (`subscription-unavailable`), the failure code of an `error`
   * (`SUBSCRIPTION_UNAVAILABLE`). The same code is in `text`.
   */
  code?: string
  /** Whether a model request of this turn went out before the turn stopped without a confirmed answer. */
  sent?: boolean
}

export type DesktopEmit = (type: string, data: unknown) => void

export type PendingInputKind = 'approval' | 'question' | 'other'

export interface DesktopAgent {
  inspect(sessionId: string): DesktopInspection
  /** Why a task to a session DSH has not opened yet would be refused once it is open, as far as can be told now. */
  unopened?(sessionId: string): string | undefined
  /** `guard` (0.2.20): asked before every step of this task; a code refuses that step and ends the task.
   * `register` (0.2.21): told the DSH id of the task's own user message before it is handed to DSH; if it
   * throws, nothing is handed over and the task ends as a failed submit (code SUBMIT, nothing sent). */
  run(sessionId: string, text: string, signal: AbortSignal, emit: DesktopEmit, guard?: () => string | undefined,
    register?: (messageId: string) => void): Promise<DesktopResult>
  /** 0.2.21: whether the running task in this session has had a subagent (delegated) model request. A
   * subagent keeps the permission it was started with when its parent session is narrowed later. */
  delegated?(sessionId: string): boolean
  /** 0.4.86: whether any conversation in this DSH is at work, the owner's own included; undefined when that cannot be read. */
  working?(): boolean | undefined
  /** 0.4.104: whether `sessionId` or its subagent tree has a blocking remote user prompt (approval/question/other) open in DSH. */
  pendingInput?(sessionId: string): PendingInputKind | undefined
  /** 0.4.108: whether an owner DSH UI window is currently connected (`undefined` when unsupported or unreadable). */
  hasLiveClient?(): boolean | undefined
}

type Code = typeof DESKTOP_CODES[keyof typeof DESKTOP_CODES]
/** The live host surface every check reads. */
export type DesktopHost = { agents: Context['agents']; sessions: Context['sessions']; llm: Context['llm'] }
/** A request as the policy and the last check before it leaves both know it. */
export type DesktopDispatch = Pick<GenerateOptions, 'provider' | 'model' | 'sessionId'> & { purpose?: string }
/** A step's (or the session's next-step) model selection, effort included. */
export type DesktopSelection = NonNullable<ReturnType<Agent['model']['current']>>
type Selection = { provider: string; model: string }
type Verdict =
  | { ok: true; host: DesktopHost; agent: Agent; session: Session; selection: Selection }
  | { ok: false; busy: boolean; selection: Selection; reason: string }

/**
 * The one model selection an entry serves, and how it is proven at every
 * boundary. Each answer is a pure check: it never sends, approves or switches
 * anything. A throw counts as a refusal.
 */
export interface DesktopPolicy {
  /**
   * Whether the session's next-step selection is the served one (before
   * submission): `true`; `false` (refused as `wrongRoute`); or a more precise
   * refusal code.
   */
  admits(current: DesktopSelection | undefined): boolean | string
  /** Refusal code when `admits` is false. */
  readonly wrongRoute: string
  /** What serves the selection, beyond the session: `undefined` when verified, else a refusal code. */
  verify(host: DesktopHost, session: Session): string | undefined
  /**
   * A step of the bridge's own turn: `undefined` enters it; a code rejects the
   * step before anything is sent and ends the task as a refusal.
   */
  step(selection: DesktopSelection, session: Session, host: DesktopHost): string | undefined
  /**
   * One model request attributed to the task (the bound session is
   * `sessionId`): `true` sends it; `false` or a refusal code fails it before
   * anything is sent.
   */
  request(options: GenerateOptions, sessionId: string, host: DesktopHost): boolean | string
  /**
   * Optional: a request the served selection's own adapter dispatches while it
   * serves a request `request` admitted. Consulted only for a request issued
   * from inside that admitted request's stream and naming the same session;
   * anywhere else a request is judged by `request` alone. `true` sends it;
   * `false` leaves the answer of `request`; a code refuses it as that code.
   * Asked again, the same way, as the request leaves.
   */
  dispatch?(options: DesktopDispatch, sessionId: string, host: DesktopHost): boolean | string
  /**
   * Optional: whether a task was ever sent to this session. The titles and
   * timeline reports DSH makes there by itself carry the text of the task, whoever
   * spoke last, so they too may only use what `request` or `dispatch` serves.
   */
  workedIn?(sessionId: string): boolean
  /**
   * Optional: bind one task, at submission, to what serves it right then. The
   * returned check runs before every later step and model request of that
   * task: a code fails them before anything is sent, and becomes the failure
   * reported for a turn that ends in error.
   */
  bind?(session: Session, host: DesktopHost): () => string | undefined
  /** Failure message on the terminal chunk of a refused model request. */
  readonly blockedMessage: string
}

interface Task {
  readonly sessionId: string
  readonly pauses: Set<string>
  readonly interactionChanged: () => void
  readonly agent: Agent
  readonly tree: TaskTree
  readonly stream: (frame: AssistantStreamFrame) => void
  readonly member: (owner: Agent, id: string, start: boolean) => void
  readonly messageId: string
  turn: number | undefined
  steps: number
  attempt: number
  readonly attempts: Map<string, { n: number; blocks: Map<number, string> }>
  readonly parts: string[]
  /** Refusal code of the first blocked step or turn request; the task then ends as a refusal. */
  blocked: string | undefined
  /** Whether a request of the bridge's own turn went out: a later refusal must not say nothing was sent. */
  sent: boolean
  /** 0.2.21: a subagent of this turn made a model request (it runs on the permission captured when it started). */
  delegated: boolean
  /** Whether the latest step of the turn ended with tool calls, so its answer had not ended yet. */
  pendingTools: boolean
  /** When the last coarse thinking note was said. */
  thoughtAt: number
  cancelRequested: boolean
  settled: boolean
  /** Cancel and settle at once: the entry's context is going away. */
  abandon: () => void
  /** One model request of the task, sent or failed before sending; also after the task is over. */
  guard: (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>
  /** Whether a dispatch let through may still leave. */
  leaves: (request: DesktopDispatch, admission: Admission) => boolean
  /** 0.2.22: its own turn has ended while work it started goes on in the background; it waits for that work. */
  background: Background | undefined
  /** 0.2.22: when the work of one of its subagents was last told as progress. */
  memberAt: number
  /** 0.2.22: direct subagents of its session that have closed, and when: DSH sends their notice right after. */
  readonly closed: Map<string, number>
  /** 0.2.22: subagents whose notice that they ended the session has taken in. */
  readonly noticed: Set<string>
  /** 0.2.22: subagents of its tree that DSH's subagent runtime runs for its session: their results wake it. */
  readonly managed: Set<string>
}

/** 0.2.22: one of a task's turns in its session: its own, or one the results of its subagents woke. */
interface Round {
  readonly turn: number
  readonly parts: string[]
  /** How the turn ended; undefined while it runs. */
  end: { kind: string; reason?: { kind?: string } } | undefined
}

/** 0.2.22: a task waiting for the subagents it started, and for the turns their results wake in its session. */
interface Background {
  /** Its turns so far, in order: its own first. */
  readonly rounds: Round[]
  /** Subagents of its tree seen idle, and since when. */
  readonly idle: Map<string, number>
  /** When something of the work was last seen going on. */
  busyAt: number
  timer: ReturnType<typeof setInterval> | undefined
}

/** A request one task admitted: its own dispatches are issued from inside its stream. */
interface Admission {
  readonly task: Task
  /** The session the admitted request named; its dispatches must name the same one. */
  readonly sessionId: string | undefined
  /** Whether the admitted request was the agent loop's own request of the bridge turn. */
  readonly loop: boolean
  /** Whether one of its dispatches was let through: from then on, the step has sent something. */
  dispatched: boolean
  /** `task.sent` before its latest dispatch was let through, for one stopped as it leaves. */
  sentBefore: boolean
}

/**
 * 0.2.21: the registrar for a task's own message, keyed by the task's abort signal. A host agent that wraps
 * this one (live-agent) passes the signal on but may not pass `register`: the registration still happens.
 */
export const messageRegistrars = new WeakMap<AbortSignal, (messageId: string) => void>()
/**
 * 0.2.21: what the bridge journals for its own message: `<DSH message id>.<content fingerprint>`. Same id with
 * other content (the owner edited the queued line) is not the bridge's any more.
 */
export function messageFingerprint(content: unknown): string {
  let text: string
  try { text = JSON.stringify(content ?? null) } catch { text = '' }
  return createHash('sha256').update(text).digest('base64url').slice(0, 22)
}
export function bridgeMessageKey(id: string, content: unknown): string { return `${id}.${messageFingerprint(content)}` }
/** 0.2.25: journal token for a bridge-initiated `agent.inbox.remove()` cancel splice at session log `seq`. */
export function bridgeSpliceKey(seq: number): string { return `bridge-splice.${seq}` }
/** 0.2.21: which grant a task came from, keyed by its abort signal (as messageRegistrars). */
export const taskGrants = new WeakMap<AbortSignal, string>()
/** 0.2.21: told every subagent session of a task's tree, at any depth, as it is first seen, keyed by the task's abort
 * signal: the host keeps those on subscription lines for as long as they live. */
export const childWatchers = new WeakMap<AbortSignal, Joined>()

/** The admitted request whose stream is running in the current async context. */
const admissions = new AsyncLocalStorage<Admission>()

/** What an admission's latest dispatch counted as sent did not leave after all. */
function unsent(admission: Admission): void {
  if (admission.loop) admission.task.sent = admission.sentBefore
}

/** What DSH sends about a session by itself, and may send long after the turn it is about. */
const REPORTS: ReadonlySet<string> = new Set(['session-title', 'timeline-report'])

const NONE: Selection = { provider: '', model: '' }
const UNBOUND = (): string | undefined => undefined
/**
 * Passive host notices queued by `agent.inject()` into `inbox.nextStep` without waking the driver
 * (DSH system/preset context plus idle main-session approval/cwd notices). They persist across
 * restarts until the next real turn claims them and must not make an idle main session look busy.
 * Work sessions never whitelist `IDLE_SETTING_NOTICES` (enforced by `workers.ts` `SYSTEM_SOURCES`).
 */
const PASSIVE_NEXT_STEP_SOURCES: ReadonlySet<string> = new Set([
  ...SYSTEM_PASSIVE_SOURCES,
  ...IDLE_SETTING_NOTICES,
])

function hasPendingNextStep(inbox: Agent['inbox'], host?: TreeHost, root?: string): boolean {
  return inbox.nextStep.some(entry => {
    // Optional DSH services extend the set of sources at runtime.
    const source = entry?.source as { kind?: unknown; form?: unknown } | undefined
    const kind = source?.kind
    // A failure can end the turn just after DSH delivered the settlement. Keep it
    // for the next explicit turn. Do not ignore a relay or a notice of unknown origin.
    if (host && root && (kind === 'subagent-settled' || kind === 'tool-jobs') &&
        source?.form === 'notice' && completedOf(host, root, writersOf([entry])[0]) !== undefined) return false
    return typeof kind !== 'string' || !PASSIVE_NEXT_STEP_SOURCES.has(kind)
  })
}
const FAILURE_CODE = /^[A-Z0-9_]{1,64}$/
/** Fixed, secret-free upstream public error codes accepted from Smart Flash or HTTP status; raw upstream messages never pass. */
const UPSTREAM_PUBLIC_CODES: ReadonlySet<string> = new Set([
  'HTTP_401', 'HTTP_402', 'HTTP_403', 'HTTP_404', 'HTTP_408', 'HTTP_429',
  'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504',
  'RATE_LIMITED', 'QUOTA_EXCEEDED', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE',
  'CONTEXT_WINDOW_EXCEEDED', 'CONTEXT_TOO_LONG', 'STREAM_CLOSED', 'SUBSCRIPTION_ONLY',
])

function publicUpstreamCode(failure: { code?: unknown; status?: unknown; publicCode?: unknown } | undefined): string | undefined {
  if (!failure) return undefined
  if (typeof failure.publicCode === 'string' && UPSTREAM_PUBLIC_CODES.has(failure.publicCode)) return failure.publicCode
  const raw = typeof failure.code === 'string' ? failure.code.trim().toUpperCase().replaceAll('-', '_') : ''
  if (raw === 'CONTEXT_WINDOW_EXCEEDED') return 'CONTEXT_WINDOW_EXCEEDED'
  const status = typeof failure.status === 'number' && Number.isInteger(failure.status) ? failure.status : undefined
  if (status === 401) return 'HTTP_401'
  if (status === 402) return 'HTTP_402'
  if (status === 403) return 'HTTP_403'
  if (status === 404) return 'HTTP_404'
  if (status === 413) return 'CONTEXT_TOO_LONG'
  if (status === 408 || status === 504) return 'UPSTREAM_TIMEOUT'
  if (status === 429) {
    if (raw === 'QUOTA' || raw === 'ACCOUNT_QUOTA' || raw === 'QUOTA_EXCEEDED') return 'QUOTA_EXCEEDED'
    return 'RATE_LIMITED'
  }
  if (status !== undefined && status >= 500 && status <= 599) {
    if (status === 500) return 'HTTP_500'
    if (status === 502) return 'HTTP_502'
    if (status === 503) return 'HTTP_503'
    return 'UPSTREAM_UNAVAILABLE'
  }
  if (UPSTREAM_PUBLIC_CODES.has(raw)) return raw
  if (raw === 'RATE_LIMIT') return 'RATE_LIMITED'
  if (raw === 'QUOTA' || raw === 'ACCOUNT_QUOTA') return 'QUOTA_EXCEEDED'
  if (raw === 'PAYMENT_REQUIRED' || raw === 'INSUFFICIENT_BALANCE') return 'HTTP_402'
  if (raw === 'TIMEOUT') return 'UPSTREAM_TIMEOUT'
  return undefined
}

function isSimulation(selection: { provider: string; model: string } | undefined): boolean {
  return selection?.provider === DESKTOP_PROVIDER && selection.model === DESKTOP_MODEL
}

function isAllowedRoute(provider: string, model: string): boolean {
  return (provider === DESKTOP_PROVIDER && model === DESKTOP_MODEL) ||
    (Object.hasOwn(SIMULATED_ROUTES, provider) && SIMULATED_ROUTES[provider] === model)
}

function refusalText(code: string): string {
  return `[desktop-agent] 已拒绝（${code}）：本次未发送任何请求。`
}

/** A later step stopped after earlier steps of the task were sent. */
function stoppedText(code: string): string {
  return `[desktop-agent] 已停止（${code}）：前面的步骤已发出并执行，被拦下的这一步没有发送；未自动重放，请到 DSH 核对，不要自动重发。`
}

const JOINED_TEXT = `[desktop-agent] 已执行（${TASK_CODES.OWNER_JOINED}），用户在中途加了话，后面的回答不转给 T3；要结果请到 DSH 对话里看，不要自动重发。`
const EMPTY_TEXT = `[desktop-agent] 已执行（${TASK_CODES.EMPTY_ANSWER}），但没有给出正文；未自动重放。`
/** 0.2.22: while the task waited for its subagents, the session went on with a turn of the owner's. */
const TAKEN_TEXT = `[desktop-agent] 已执行（${TASK_CODES.OWNER_JOINED}）：这一笔派出的子智能体还没做完时，会话里开始了用户自己的一轮，后面的回答不转给 T3；要结果请到 DSH 对话里看，不要自动重发。`

/** 0.2.22: a task that went on in later turns: the answer of the round `answer`, then what the rounds before it said. */
function roundsText(rounds: readonly Round[], answer: number): string {
  const earlier = rounds.slice(0, answer)
  const told = earlier.slice(-ROUNDS_TOLD)
  const skipped = earlier.length - told.length
  const lines = told.map((round, i) => {
    const words = Array.from(round.parts.join('').replace(/\s+/g, ' ').trim())
    const said = words.length === 0 ? '（没有正文）' : words.length > ROUND_CHARS ? `${words.slice(0, ROUND_CHARS).join('')}…` : words.join('')
    return `第 ${skipped + i + 1} 轮：${said}`
  })
  return [
    rounds[answer]!.parts.join('').trim(),
    '',
    '---',
    `[desktop-agent] 这一笔在 DSH 里跑了 ${rounds.length} 轮：第 1 轮是收到任务的那一轮，它派出的子智能体做完后，DSH 叫醒会话接着跑了 ${rounds.length - 1} 轮；上面是第 ${answer + 1} 轮的回答。前面各轮：`,
    ...skipped > 0 ? [`（更早的 ${skipped} 轮略）`] : [],
    ...lines,
  ].join('\n')
}

function failureText(code: string): string {
  return `[desktop-agent] 本次任务失败（${code}），未自动重放；如需重试请重新提交。`
}

/** A turn failed after at least one request had already been sent. */
function sentFailureText(code: string): string {
  return `[desktop-agent] 本次任务失败（${code}）：前面的步骤可能已经执行，未自动重放；请先到 DSH 核对，不要直接重提。`
}

/** A request went out and what served it went away before a confirmed finish. */
function uncertainText(code: string): string {
  return `[desktop-agent] 已停止（${code}）：请求已发出但未确认结束，结果未知；未自动重放，请到 DSH 核对，不要自动重发。`
}

/** Fail closed when the host does not offer the exact live surface this module relies on. */
function hostOf(ctx: Context): DesktopHost | string {
  let agents: Context['agents'] | undefined
  let sessions: Context['sessions'] | undefined
  let llm: Context['llm'] | undefined
  try {
    agents = ctx.get('agents')
    sessions = ctx.get('sessions')
    llm = ctx.get('llm')
  } catch {
    return 'host-unreadable'
  }
  if (agents === undefined || typeof agents.get !== 'function' || typeof agents.turnBoundaryOf !== 'function' ||
    typeof agents.currentInitiator !== 'function') return 'agents'
  if (sessions === undefined || typeof sessions.get !== 'function') return 'sessions'
  if (llm === undefined || typeof llm.listProviders !== 'function') return 'llm'
  return { agents, sessions, llm }
}

/** The same view of the host for every entry, so that a tree can be compared across them. */
/** A guard goes before every other listener. An object: from DSH 0.4 on, `true` is ignored and would put it last. */
const FIRST = { prepend: true } as const
/** Tools that make DSH go on by itself after the task or mutate persistent session environment: reminders, goals it
 * keeps working at, other sessions, its own plugins, worktree switches, and persistent terminals outside dsh-jobs.
 * A bridge task may not set them up: nothing would end or undo them with the grant. */
const LASTING: ReadonlySet<string> = new Set(['schedule_create', 'schedule_edit', 'create_goal', 'update_goal', 'ralph',
  'session_send_message', 'plugin_manager', 'enter_worktree', 'exit_worktree',
  'cua', 'cua_run_code', 'terminal_open', 'terminal_send', 'terminal_signal', 'terminal_close',
  'timeline', 'timeline_tree', 'timeline_tasks', 'timeline_reply'])
const TIMELINE_READS = new Set<unknown>(['read', 'list', 'get', 'pull', 'status'])
/** Why a bridge task may not make this tool call, or undefined. */
function lasting(name: unknown, args: unknown): string | undefined {
  if (typeof name !== 'string') return undefined
  if (LASTING.has(name)) {
    // Computer Use prompts go through userQuestions, independently of approval/policy.
    if (name === 'cua' || name === 'cua_run_code') {
      return '桥接任务不能控制键盘和鼠标，以免干扰你或其他任务。Harness Bridge blocks desktop input to avoid interfering with the user or other tasks.'
    }
    if (name === 'timeline' && TIMELINE_READS.has((args as { action?: unknown } | undefined)?.action)) return undefined
    if (name === 'plugin_manager' && String((args as { action?: unknown } | undefined)?.action ?? '').startsWith('list_')) return undefined
    return `This task was sent by a connected agent through Harness Bridge. It may not use ${name}: that would go on after the task. Do the work in this turn and report the result.`
  }
  // Its subagents would start at any later time, with no turn of the task open.
  if (name === 'workflow' && (args as { run_in_background?: unknown } | undefined)?.run_in_background === true) {
    return 'This task was sent by a connected agent through Harness Bridge. Run the workflow without run_in_background and wait for its result.'
  }
  return undefined
}

/** Notes DSH adds to a step by itself, about a setting, preset context, or reminder: they start no turn.
 * Shared with `PASSIVE_NEXT_STEP_SOURCES`; never includes `'skill-invocation'`, `'agent-message'`, or `'subagent-settled'`. */
const PASSIVE: ReadonlySet<string> = PASSIVE_NEXT_STEP_SOURCES

/** Who wrote each message a step takes in (DSH's own notice about an ended background command begins with its id).
 * In step with isOwnerMessage: a subagent's relay is someone's words unless it comes from the task's own tree, a notice
 * that one ended never is, and an approval / directory notice is the owner's unless taken in with the task's own line. */
function writersOf(messages: readonly { id?: unknown; source?: unknown; content?: unknown }[]): Writer[] {
  const out: Writer[] = []
  for (const message of messages) {
    const source = message.source as { kind?: unknown; senderSessionId?: unknown; jobId?: unknown } | undefined
    if (typeof source?.kind === 'string' && IDLE_SETTING_NOTICES.has(source.kind)) { out.push({ setting: source.kind }); continue }
    if (typeof source?.kind === 'string' && PASSIVE.has(source.kind)) continue
    if (source?.kind === 'tool-jobs' && typeof source.jobId === 'string' && source.jobId.trim()) {
      out.push({ job: source.jobId })
      continue
    }
    const text = source?.kind === 'tool-jobs' ? (message.content as Array<{ text?: unknown }> | undefined)?.[0]?.text : undefined
    const job = typeof text === 'string' ? /^background job ([\w-]+)/u.exec(text)?.[1] : undefined
    if (job !== undefined) out.push({ job })
    else if ((source?.kind === 'subagent-settled' || source?.kind === 'agent-message') && typeof source.senderSessionId === 'string') {
      out.push(source.kind === 'subagent-settled' ? { session: source.senderSessionId, settled: true } : { session: source.senderSessionId })
    } else out.push({ message: source?.kind === 'user' && typeof message.id === 'string' ? message.id : undefined })
  }
  return out
}

/** The session of the agent a request without a session of its own was made for. */
function initiatorOf(host: DesktopHost): string | undefined {
  try { const initiator = host.agents.currentInitiator(); return initiator === undefined ? undefined : String(initiator.id) } catch { return undefined }
}

/** DSH's background jobs, as far as they are used here (absent when no job service is loaded). */
type Jobs = { list(owner: string): ReadonlyArray<{ id: string; owner?: string; status: string; startedAt: number }>; kill(id: string, owner: string, reason?: string): unknown }
export const jobsIn = (ctx: Context) => (): Jobs | undefined => {
  try { return (ctx.get as unknown as (name: string) => Jobs | undefined).call(ctx, 'jobs') } catch { return undefined }
}

/** 0.2.22: DSH's subagent runtime, as far as it is used here (absent when none is loaded). It runs the subagents of
 * the `subagent` tool, settles each one, and wakes its parent with the result. */
type Subagents = { rootOf(caller: Agent): Agent }
const subagentsIn = (ctx: Context): Subagents | undefined => {
  try { return (ctx.get as unknown as (name: string) => Subagents | undefined).call(ctx, 'subagents') } catch { return undefined }
}

/** How task-tree.ts sees a DSH host. */
export function treeHost(host: Pick<DesktopHost, 'agents' | 'sessions'>, jobs: () => Jobs | undefined = () => undefined): TreeHost {
  return {
    jobs: id => (jobs()?.list(id) ?? []).filter(job => job.owner === id)
      .map(job => ({ id: job.id, startedAt: job.startedAt, running: job.status === 'running',
        ...(job.status === 'stopping' ? { stopping: true } : {}) })),
    kill: (id, job) => { jobs()?.kill(job, id, 'stopped with its bridge task') },
    queued: id => {
      const inbox = host.agents.get(id as SessionId)?.inbox
      return inbox ? writersOf([...inbox.nextTurn, ...inbox.nextStep]) : []
    },
    agents: { list: () => (host.agents as unknown as TreeHost['agents']).list() },
    header: id => liveSession(host, id)?.header as TreeHeader | undefined,
    turn: id => {
      try {
        const session = liveSession(host, id)
        if (session === undefined) return undefined
        const { lastTurn, openTurnStartSeq } = host.agents.turnBoundaryOf(session)
        return { last: lastTurn, open: openTurnStartSeq !== null }
      } catch {
        return undefined
      }
    },
  }
}

function liveSession(host: Pick<DesktopHost, 'sessions'>, id: string): Session | undefined {
  try {
    return host.sessions.get(id as SessionId)
  } catch {
    return undefined
  }
}

function simulationRegistered(host: DesktopHost): boolean {
  const info = host.llm.listProviders().find(provider => provider.id === DESKTOP_PROVIDER)
  return info !== undefined && info.name.includes(SIMULATION_MARK)
}

function textProblem(text: unknown): Code | undefined {
  if (typeof text !== 'string') return DESKTOP_CODES.INVALID
  const trimmed = text.trim()
  if (trimmed.length === 0 || text.length > MAX_TEXT_LENGTH || CONTROL_CHARS.test(text)) return DESKTOP_CODES.INVALID
  // Slash-style input is a control surface in DSH clients; the bridge never forwards one.
  if (trimmed.startsWith('/')) return DESKTOP_CODES.CONTROL
  return undefined
}

/** A refusal code (`subscription-unavailable`) as a failure code (`SUBSCRIPTION_UNAVAILABLE`). */
function failureCode(code: string): string {
  const upper = code.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64)
  return FAILURE_CODE.test(upper) ? upper : 'UNKNOWN'
}

function sessionOf(options: DesktopDispatch): string | undefined {
  return options.sessionId === undefined ? undefined : String(options.sessionId)
}

async function* blockedStream(message: string): AsyncGenerator<StreamChunk> {
  yield {
    type: 'finish',
    reason: { kind: 'error', failure: { code: ROUTE_BLOCKED_CODE, message } },
  }
}

/**
 * The same stream, every step of which (creation, `next`, `return`, `throw`)
 * runs inside `admission`: whatever the downstream listeners and adapter
 * dispatch while serving it is issued from inside the admitted request.
 * Nothing is buffered, added or dropped.
 */
function within(stream: AsyncIterable<StreamChunk>, admission: Admission): AsyncIterable<StreamChunk> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
      const source = admissions.run(admission, () => stream[Symbol.asyncIterator]())
      return {
        next: () => admissions.run(admission, () => source.next()),
        return: (value?: unknown) => admissions.run(admission, () => source.return === undefined
          ? Promise.resolve({ done: true as const, value })
          : source.return(value)),
        throw: (error?: unknown) => admissions.run(admission, () => source.throw === undefined
          ? Promise.reject(error)
          : source.throw(error)),
      }
    },
  }
}

/**
 * Create the restricted desktop entry for the isolated simulation on `ctx`.
 * @param ctx - host plugin context that owns the entry.
 */
export function desktopAgent(ctx: Context): DesktopAgent {
  return createDesktopAgent(ctx, {
    admits: current => isSimulation(current) && current?.reasoningEffort === undefined,
    wrongRoute: DESKTOP_CODES.NOT_SIMULATION,
    verify: host => simulationRegistered(host) ? undefined : DESKTOP_CODES.UNVERIFIED,
    step: selection => isSimulation(selection) ? undefined : DESKTOP_CODES.ROUTE_CHANGED,
    request: options => isAllowedRoute(options.provider, options.model),
    blockedMessage: 'desktop agent: non-simulated route refused before sending',
  })
}

/**
 * Create a restricted desktop entry for the one selection `policy` serves.
 * Concurrent tasks share one assistant stream listener until the last one settles.
 * @param ctx - host plugin context that owns the entry.
 * @param policy - the served selection and its checks; see {@link DesktopPolicy}.
 */
export function createDesktopAgent(ctx: Context, policy: DesktopPolicy): DesktopAgent {
  const active = new Map<string, Task>()
  const caps = createDshHostCaps(ctx)
  // Cordis can return a fresh proxy on each lookup. Share one view per entry and
  // look up live services lazily, so past turns do not each rescan the same agents.
  const trees = treeHost({ get agents() { return ctx.agents }, get sessions() { return ctx.sessions } }, jobsIn(ctx))
  trees.releaseInputs = agent => { void caps.releaseCuaInputs(agent) }
  // A managed child closing before it wakes the root is still working. A child
  // parked with queued input can stay idle indefinitely.
  trees.handingBack = (child, root) => child.inbox.nextTurn.length === 0 && child.inbox.nextStep.length === 0
    && subagentsIn(ctx)?.rootOf(child)?.session.id === root
  // 0.2.21: on from the first bridge task, and then for good: what a task leaves behind outlives its own listeners.
  let fenceOn = false
  /** Tasks begun through this entry: judged by its policy. */
  const mine = new WeakMap<TaskTree, Task>()
  /** The task's tool call the current async context belongs to, what the tool left for later included. `woke`: sessions the
   * call set going. Their every step is in here from then on, the owner's later ones too: not a mark of the task for them. */
  const calls = new AsyncLocalStorage<{ task: Task; woke: Set<string> } | undefined>()
  /** The admission a request is issued from inside, when a task of this entry admitted it. */
  const issuedFrom = () => {
    const admission = admissions.getStore()
    return admission !== undefined && mine.has(admission.task.tree) ? admission : undefined
  }
  /** The task a request is made for, told by where it is made: inside a request the task admitted, or by one of its tool calls. */
  const madeFor = (options: GenerateOptions): Task | undefined => {
    const admission = issuedFrom(), call = calls.getStore()
    return admission?.task ?? (call?.woke.has(sessionOf(options) ?? '') ? undefined : call?.task)
  }
  /** A bridge task's own turns and its subagents: nothing that goes on after the task (see lasting). */
  const gate = (trees: TreeHost) => (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
    const reason = lasting(exec.name, exec.arguments)
    if (reason === undefined || exec.agent === undefined) return next()
    return taskOf(trees, String(exec.agent.session.id)) !== undefined ? Promise.resolve({ kind: 'deny', reason }) : next()
  }
  /** Sessions this entry sent a task to. */
  const took = new Set<string>()
  // From the start, not from the first task: a report may still be waiting from before this plugin was reloaded. And on the
  // root, a little longer than this plugin: a reload is no gap for one that is on its way.
  if (policy.workedIn !== undefined) {
    const root = ctx[Context.root]
    let unloaded = false
    // Looked up per request: a host without one of these still loads this plugin, which then says so.
    const host = (): DesktopHost => {
      const { agents, sessions, llm } = unloaded ? root : ctx
      return { agents, sessions, llm }
    }
    const refused = (request: DesktopDispatch, passes: (sid: string) => boolean): boolean => {
      if (!REPORTS.has(request.purpose ?? '')) return false
      let sid = sessionOf(request)
      try { sid ??= initiatorOf(host()) } catch { /* nobody's */ }
      if (sid === undefined || (unloaded && !took.has(sid))) return false
      try { return (unloaded || policy.workedIn!(sid)) && !passes(sid) } catch { return true }
    }
    const offs = [
      root.on('llm/stream', (options, next) => refused(options, sid => policy.request(options, sid, host()) === true
        || policy.dispatch?.(options, sid, host()) === true) ? blockedStream(policy.blockedMessage) : next(), FIRST),
      root.on('llm-pi-ai/request-headers', (request, _headers, next) => {
        const check = () => {
          if (refused(request, sid => policy.dispatch?.(request, sid, host()) === true)) throw Error(policy.blockedMessage)
        }
        check()
        const headers = next()
        check()
        return headers
      }, FIRST),
    ]
    ctx.effect(() => () => {
      unloaded = true
      setTimeout(() => { for (const off of offs) off() }, 10_000).unref()
    }, 'desktop agent: watch late reports a little longer')
  }
  function fence(): void {
    if (fenceOn) return
    fenceOn = true
    caps.observeAgentPauses((owner, id, paused) => {
      if (!active.size) return
      const sid = String(owner.session.id)
      const root = active.has(sid) ? sid : rootSessionOf(trees, sid) ?? subagentsIn(ctx)?.rootOf(owner)?.session.id
      const task = root && active.get(root)
      if (!task || task.settled) return
      if (paused) task.pauses.add(id)
      else if (!task.pauses.delete(id)) return
      // DSH announces the pause before it dispatches the remote approval/question.
      // Let the gateway publish the specific kind before the waiter reads its snapshot.
      setImmediate(() => { if (!task.settled) task.interactionChanged() })
    })
    const host: DesktopHost = { agents: ctx.agents, sessions: ctx.sessions, llm: ctx.llm }
    /** The task's own turn is judged by its own guards (run()); this one is for all it leaves behind. */
    const leftover = (tree: TaskTree | undefined, sid: string) => tree !== undefined && mine.has(tree) && !(tree.root === sid && tree.to === Infinity)
    ctx.on('agent/pre-step', async (payload, next) => {
      const session = payload.agent.session, sid = String(session.id)
      const tree = stepOf(trees, sid, payload.turn, payload.step, writersOf(payload.messages))
      if (tree?.stopped === true) return { kind: 'reject' }
      // The same route and permission as the task itself: never a pay-as-you-go model the session was switched to since.
      if (leftover(tree, sid)) {
        let refusal: string | undefined
        try { refusal = policy.step(payload.modelSelection, session, host) } catch { refusal = DESKTOP_CODES.DISABLED }
        if (refusal !== undefined) return { kind: 'reject' }
      }
      calls.getStore()?.woke.add(sid)
      return next()
    }, FIRST)
    // What a stopped task left behind still says that it ended. A turn running there by then (the next task's, or the
    // owner's) would take it in: one more request, and a remark about it in the answer. An idle session is woken by it
    // and refused above.
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      const sid = String(agent.session.id), writer = writersOf([message])[0]
      if (agent.status !== 'idle' && completedOf(trees, sid, writer)?.stopped && agent.inbox.remove(message.id)) {
        discardNotice(trees, sid, writer)
        return
      }
      queuedNotice(trees, sid, writer)
    })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      discardNotice(trees, String(agent.session.id), writersOf([message])[0])
    })
    ctx.on('tools/pre-execute', gate(trees), FIRST)
    ctx.on('tools/execute', (exec, next) => {
      if (exec.agent === undefined) return next()
      const tree = taskOf(trees, String(exec.agent.session.id)), task = tree && mine.get(tree)
      return calls.run(task && { task, woke: new Set() }, next)
    }, FIRST)
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') try { overFollow(String(agent.session.id)) } catch { /* gone with its context */ }
    })
    /** Whether a request may not go on: a stopped task's, or left behind by one that is over and outside the policy. */
    const barred = (request: DesktopDispatch, task: Task | undefined, passes: (sid: string) => boolean): boolean => {
      const sid = sessionOf(request) ?? initiatorOf(host)
      const tree = sid === undefined ? undefined : taskOf(trees, sid)
      if (tree?.stopped === true || task?.tree.stopped === true) return true
      if (sid === undefined || !leftover(tree, sid)) return false
      try { return !passes(sid) } catch { return true }
    }
    ctx.on('llm/stream', (options, next) => {
      const task = madeFor(options)
      if (barred(options, task, sid => policy.request(options, sid, host) === true || policy.dispatch?.(options, sid, host) === true)) {
        return blockedStream(policy.blockedMessage)
      }
      // Made for a task that is over by now: still judged by it.
      return task?.settled ? task.guard(options, next) : next()
    }, FIRST)
    if (policy.dispatch !== undefined) ctx.on('llm-pi-ai/request-headers', (request, _headers, next) => {
      const admission = issuedFrom()
      const check = () => {
        if (barred(request, admission?.task, sid => policy.dispatch?.(request, sid, host) === true)
          || (admission !== undefined && !admission.task.leaves(request, admission))) throw Error(policy.blockedMessage)
      }
      check()
      let headers: ReturnType<typeof next>
      try { headers = next() } catch (error) {
        if (admission !== undefined) unsent(admission)
        throw error
      }
      // The other listeners have run by now, and any of them may have changed what serves the request.
      check()
      return headers
    }, FIRST)
  }

  let offStream: (() => void) | undefined
  function detachStream() {
    const off = offStream
    offStream = undefined
    try { off?.() } catch { /* already released with the context */ }
  }
  const listenStream = () => ctx.on('agent/assistant-stream', ({ agent: owner, frame }) => {
    if (!active.size) return
    let id: string
    try { id = String(owner.session.id) } catch { return }
    const root = active.get(id)
    if (root !== undefined) {
      if (root.agent === owner && !root.settled) root.stream(frame)
      return
    }
    if (frame.type === 'end') return
    const tree = treeOf(trees, id)
    if (tree === undefined) return
    // A later task on the same root must never inherit an earlier task's children.
    const task = active.get(tree.root)
    if (task?.tree === tree && !task.settled) task.member(owner, id, frame.type === 'start')
  })

  // A task outliving the entry would run on without its guards: unloading cancels and settles each one.
  ctx.effect(() => () => {
    try {
      for (const task of [...active.values()]) try { task.abandon() } catch { /* keep cancelling the others */ }
    } finally { detachStream() }
  }, 'desktop agent: cancel bridge tasks on unload')

  function evaluate(sessionId: string): Verdict {
    const refuse = (reason: string, selection: Selection = NONE, busy = false): Verdict => ({ ok: false, busy, selection, reason })
    const host = hostOf(ctx)
    if (typeof host === 'string') return refuse(`${DESKTOP_CODES.DISABLED}: ${host}`)
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return refuse(DESKTOP_CODES.INVALID)
    try {
      const session = liveSession(host, sessionId)
      const agent = session === undefined ? undefined : host.agents.get(session.id)
      if (session === undefined || agent === undefined || agent.session !== session) return refuse(DESKTOP_CODES.NO_SESSION)
      const current = agent.model.current()
      const selection = current === undefined ? NONE : { provider: current.provider, model: current.model }
      const inbox = agent.inbox
      const busy = active.has(sessionId) || agent.status !== 'idle' || inbox.nextTurn.length > 0 ||
        hasPendingNextStep(inbox, trees, sessionId) || host.agents.turnBoundaryOf(session).openTurnStartSeq !== null
      const header = session.header
      if (header.parentSession !== undefined || (header.delegationDepth ?? 0) !== 0) return refuse(DESKTOP_CODES.NOT_ROOT, selection, busy)
      if (header.origin !== undefined) return refuse(DESKTOP_CODES.NOT_ORDINARY, selection, busy)
      const admitted = policy.admits(current)
      if (admitted !== true) {
        return refuse(typeof admitted === 'string' && admitted !== '' ? admitted : policy.wrongRoute, selection, busy)
      }
      const unverified = policy.verify(host, session)
      if (unverified !== undefined) return refuse(unverified, selection, busy)
      if (busy) return refuse(DESKTOP_CODES.BUSY, selection, true)
      return { ok: true, host, agent, session, selection }
    } catch {
      return refuse(`${DESKTOP_CODES.DISABLED}: host-error`)
    }
  }

  function inspect(sessionId: string): DesktopInspection {
    const verdict = evaluate(sessionId)
    if (verdict.ok) return { available: true, busy: false, ...verdict.selection }
    return { available: false, busy: verdict.busy, ...verdict.selection, reason: verdict.reason }
  }

  function start(verdict: Extract<Verdict, { ok: true }>, sessionId: string, text: string, signal: AbortSignal,
    say: DesktopEmit, bound: () => string | undefined, stepGuard?: () => string | undefined,
    register?: (messageId: string) => void): Promise<DesktopResult> {
    const { host, agent, session } = verdict
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    // 0.2.21: the message's own id is journaled before DSH can see it. Owner takeover is told by identity:
    // a user message in the session that the bridge never journaled is the owner's. Unjournaled: not sent.
    if (register !== undefined) {
      try { register(bridgeMessageKey(String(message.id), message.content)) } catch (error) {
        const code = journalBusy(error) || (error instanceof Error && error.message === 'JOURNAL_BUSY')
          ? 'JOURNAL_BUSY' : 'SUBMIT'
        say('error', { reason: DESKTOP_CODES.FAILED, code, replayed: false })
        return Promise.resolve({ stopReason: 'error', text: failureText(code), code })
      }
    }
    // 0.2.21: subagents created in this session from now on are the task's, with everything they start in turn.
    fence()
    const tree = beginTask(sessionId, taskGrants.get(signal), trees, childWatchers.get(signal))
    tree.message = String(message.id)
    const task: Task = {
      pauses: new Set(), interactionChanged: () => say('interaction', undefined),
      sessionId, agent, tree, stream, member, messageId: String(message.id), turn: undefined, steps: 0, attempt: 0,
      attempts: new Map(), parts: [], blocked: undefined, sent: false, delegated: false, pendingTools: false,
      thoughtAt: Number.NEGATIVE_INFINITY, cancelRequested: false, settled: false,
      abandon: () => {}, guard, leaves, background: undefined, memberAt: Number.NEGATIVE_INFINITY, closed: new Map(), noticed: new Set(),
      managed: new Set(),
    }
    mine.set(tree, task)
    const done = Promise.withResolvers<DesktopResult>()
    const disposers: Array<() => void> = []
    let preStepGuard: (() => void) | undefined
    const ours = (candidate: Agent) => candidate === agent

    /** Remove this task's own pending message and record the resulting cancel splice seq in the job journal. */
    function removeOwn(): boolean {
      const before = typeof (session as { seq?: unknown }).seq === 'number' ? (session as { seq: number }).seq : undefined
      const removed = agent.inbox.remove(message.id)
      if (removed && before !== undefined && register !== undefined) {
        try { register(bridgeSpliceKey(before)) } catch { /* unrecorded splice fails closed as OWNER_JOINED */ }
      }
      return removed
    }

    /**
     * The loop returns a claimed message that never entered its step to the
     * inbox head when that turn is aborted (`returnClaims`), and `keepInbox`
     * keeps it there. The bridge's message is single-use: it is never left to
     * run on a later wake.
     * @returns whether the message is provably no longer pending.
     */
    function withdrawOwn(): boolean {
      try {
        const pending = [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
        if (!pending.some(entry => String(entry.id) === task.messageId)) return true
        removeOwn()
        return ![...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(entry => String(entry.id) === task.messageId)
      } catch {
        // A disposed agent took its inbox with it; anything else is reported below.
        return host.agents.get(session.id) !== agent
      }
    }

    /**
     * Settlement runs from inside host dispatch (for example `turn/end`), where
     * a nested inbox append is refused. The withdrawal and release therefore
     * run one microtask later: after the turn has closed, and before the
     * driver's post-turn continuation can claim the inbox again. Until then
     * the pre-step guard still rejects any step that re-claims the message.
     */
    function settle(stopReason: DesktopStopReason, body: string, code?: string, sent?: boolean): void {
      if (task.settled) return
      task.settled = true
      signal.removeEventListener('abort', onAbort)
      if (task.turn !== undefined && code !== TASK_CODES.OWNER_JOINED &&
        (stopReason === 'cancelled' || stopReason === 'error' || stopReason === 'refusal')) releaseTaskInputs(tree, agent)
      clearInterval(task.background?.timer)
      endTask(tree)
      tree.open = false
      queueMicrotask(() => {
        const clean = withdrawOwn()
        for (const dispose of disposers.splice(0)) {
          // Unproven withdrawal: the pre-step guard stays as a tombstone for this message.
          if (!clean && dispose === preStepGuard) continue
          try { dispose() } catch { /* listener already released with its context */ }
        }
        if (active.get(sessionId) === task) active.delete(sessionId)
        if (!active.size) detachStream()
        if (!clean) say('error', { reason: 'withdraw-failed', replayed: false })
        say('progress', { phase: 'finished', stopReason })
        const out: DesktopResult = code === undefined ? { stopReason, text: body } : { stopReason, text: body, code }
        if (sent) out.sent = true
        done.resolve(out)
      })
    }

    /** The first refusal is reported once and decides the refusal text. */
    function refuseRoute(reason: string = DESKTOP_CODES.ROUTE_CHANGED): void {
      if (task.blocked === undefined) say('refused', { reason })
      task.blocked ??= reason
    }

    /** Whether what admitted the task still serves it; a throw counts as gone. */
    function changed(): string | undefined {
      try {
        const code = bound()
        return code === undefined || code === '' ? undefined : code
      } catch {
        return DESKTOP_CODES.DISABLED
      }
    }

    /** A policy answer that throws is a refusal, never a pass. */
    function stepRefusal(selection: DesktopSelection): string | undefined {
      const gone = changed()
      if (gone !== undefined) return gone
      if (stepGuard !== undefined) {
        try { const stop = stepGuard(); if (stop !== undefined) return stop } catch { return DESKTOP_CODES.DISABLED }
      }
      try {
        return policy.step(selection, session, host)
      } catch {
        return DESKTOP_CODES.DISABLED
      }
    }

    /** `true` sends the request; otherwise the refusal code it fails with. */
    function admitted(options: GenerateOptions): true | string {
      let answer: boolean | string
      try {
        answer = policy.request(options, sessionId, host)
      } catch {
        return DESKTOP_CODES.DISABLED
      }
      if (answer === true) return true
      return typeof answer === 'string' && answer !== '' ? answer : DESKTOP_CODES.ROUTE_CHANGED
    }

    const admissionPurpose = new WeakMap<Admission, string | undefined>()

    /** A request the admitted request's own adapter dispatches, for the session and purpose the admitted request named. */
    function dispatched(options: DesktopDispatch, admission: Admission): boolean | string {
      const dispatch = policy.dispatch
      if (dispatch === undefined || admission.sessionId === undefined || sessionOf(options) !== admission.sessionId) return false
      if (options.purpose !== admissionPurpose.get(admission)) return false
      if (admission.loop && options.purpose !== undefined) return false
      try {
        return dispatch.call(policy, options, sessionId, host)
      } catch {
        return false
      }
    }

    /** Cancel only while the open turn is provably the bridge's own (no owner steering already queued for its next step). */
    function cancelOwnTurn(): void {
      if (task.settled || task.turn === undefined) return
      try {
        const boundary = host.agents.turnBoundaryOf(session)
        if (host.agents.get(session.id) !== agent || boundary.openTurnStartSeq === null || boundary.lastTurn !== task.turn) return
        if (agent.inbox.nextStep.some(entry => isOwnerMessage(entry, trees, sessionId, tree, task.messageId, true))) return
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      } catch {
        // The turn's own end event still settles the task.
      }
    }

    function onAbort(): void {
      // 0.2.21: whatever stopped the task (T3 cancel, revoke, read-only, switch, stop, narrowing) stops its whole
      // tree too: background subagents, those they started, and any still being created. Nobody else's.
      stopTree(tree)
      if (task.settled || task.cancelRequested) return
      task.cancelRequested = true
      say('progress', { phase: 'cancelling' })
      // 0.2.22: waiting for its background work, which the tree's stop has just stopped.
      if (task.background !== undefined) {
        look()
        return
      }
      if (task.turn === undefined) {
        let withdrawn = false
        try { withdrawn = removeOwn() } catch { withdrawn = false }
        if (withdrawn) settle('cancelled', '')
        // Otherwise the claim is in flight: the claim and pre-step hooks finish the cancellation.
        return
      }
      cancelOwnTurn()
    }

    /** The task's own turn ended. */
    function finish(reason: { kind: string; reason?: { kind?: string } }): void {
      // 0.2.22: an answer that only says what its subagents are doing is not the answer yet.
      if (task.blocked === undefined && task.steps > 0 && (reason.kind === 'completed' || reason.kind === 'max-tokens') &&
        waitBackground(reason)) return
      conclude(reason, task.parts.join(''))
    }

    /** Settle the task as its last turn ended, with `body` as its answer. */
    function conclude(reason: { kind: string; reason?: { kind?: string } }, body: string): void {
      if (task.blocked !== undefined) {
        settle('refusal', task.sent ? stoppedText(task.blocked) : refusalText(task.blocked), task.blocked, task.sent)
        return
      }
      switch (reason.kind) {
        case 'completed':
          if (task.steps === 0 && task.cancelRequested) {
            settle('cancelled', '')
          } else if (task.steps === 0) {
            say('refused', { reason: DESKTOP_CODES.NOT_ENTERED })
            settle('refusal', task.sent ? stoppedText(DESKTOP_CODES.NOT_ENTERED) : refusalText(DESKTOP_CODES.NOT_ENTERED), DESKTOP_CODES.NOT_ENTERED, task.sent)
          } else if (body.trim() === '') {
            say('error', { reason: DESKTOP_CODES.FAILED, code: TASK_CODES.EMPTY_ANSWER, replayed: false })
            settle('error', EMPTY_TEXT, TASK_CODES.EMPTY_ANSWER, task.sent || task.steps > 0)
          } else {
            settle('end_turn', body)
          }
          return
        case 'max-tokens':
          settle('max_tokens', body, undefined, task.sent || task.steps > 0)
          return
        case 'aborted': {
          const disposed = reason.reason?.kind === 'disposed' || host.agents.get(session.id) !== agent
          // DSH's own stop button ends this turn alone, and so does closing the session: what the task started stops with it.
          stopTree(tree)
          if (disposed && task.sent) {
            const code = failureCode(DESKTOP_CODES.CLOSED)
            say('error', { reason: DESKTOP_CODES.CLOSED, replayed: false })
            settle('error', uncertainText(code), code, true)
            return
          }
          settle('cancelled', body)
          return
        }
        case 'error': {
          const failure = (reason as { error?: { code?: unknown; status?: unknown; publicCode?: unknown } }).error
          const upstream = publicUpstreamCode(failure)
          const reported = upstream ?? (typeof failure?.code === 'string' && FAILURE_CODE.test(failure.code) ? failure.code : 'UNKNOWN')
          // What served the task went away (an unloaded or restarted service): that is the failure, not its echo.
          const gone = changed()
          const code = gone === undefined ? reported : failureCode(gone)
          say('error', { reason: DESKTOP_CODES.FAILED, code, replayed: false })
          settle('error', gone !== undefined && task.sent ? uncertainText(code) : task.sent ? sentFailureText(code) : failureText(code), code, task.sent)
          return
        }
        default:
          say('refused', { reason: reason.kind })
          settle('refusal', task.sent ? stoppedText(DESKTOP_CODES.NOT_ENTERED) : refusalText(DESKTOP_CODES.NOT_ENTERED), DESKTOP_CODES.NOT_ENTERED, task.sent)
      }
    }

    /**
     * 0.2.22: the task's own turn ended while subagents it started are still at work, or have just finished and their
     * notices are on the way to the session. DSH wakes the session with each result; the task waits for those turns.
     * Its time limit, its stop, the owner speaking there and the session closing still end it at any time.
     * @returns whether it now waits, instead of settling with this turn's answer.
     */
    function waitBackground(end: { kind: string; reason?: { kind?: string } }): boolean {
      if (task.cancelRequested || tree.stopped || task.turn === undefined) return false
      // Its own turn is over: what it left behind is judged as such from here on (task-tree.ts), whether it waits or not.
      endTask(tree)
      const now = Date.now()
      const bg: Background = { rounds: [{ turn: task.turn, parts: task.parts, end }], idle: new Map(), busyAt: now, timer: undefined }
      if (!busy(bg, now, true)) return false
      task.background = bg
      say('progress', { phase: 'step' })
      bg.timer = setInterval(look, BACKGROUND_TICK_MS)
      bg.timer.unref?.()
      return true
    }

    /**
     * Whether DSH's subagent runtime runs this subagent of the task's tree for the task's session: it settles it and
     * wakes the session with its result (as its own `waitForTreeWork` counts it). A subagent session made any other
     * way wakes nobody, and is not waited for. Remembered once seen, to be told apart still once it has closed.
     */
    function managed(each: Agent, id: string): boolean {
      if (task.managed.has(id)) return true
      let root: Agent | undefined
      try { root = subagentsIn(ctx)?.rootOf(each) } catch { return false }
      if (root !== agent) return false
      task.managed.add(id)
      return true
    }

    /** Live subagents of the task's tree, at any depth, that DSH runs for its session. */
    function members(): Array<{ id: string; agent: Agent }> {
      const out: Array<{ id: string; agent: Agent }> = []
      let list: readonly Agent[] = []
      try { list = trees.agents.list() } catch { return out }
      for (const each of list) {
        let id: string
        try { id = String(each.session.id) } catch { continue }
        if (id !== sessionId && treeOf(trees, id) === tree && managed(each, id)) out.push({ id, agent: each })
      }
      return out
    }

    /** A notice queued in the session from the task's own subagents or commands: it wakes the session for the task. */
    function wakeups(): boolean {
      let queued: Array<{ id?: unknown; source?: unknown; content?: unknown }> = []
      try { queued = [...agent.inbox.nextTurn, ...agent.inbox.nextStep] } catch { return false }
      return writersOf(queued).some(writer => 'session' in writer ? treeOf(trees, writer.session) === tree
        : 'job' in writer && tree.jobs.has(writer.job))
    }

    /**
     * Whether the task's background work goes on: a subagent of its tree at work or just finished, a direct one that has
     * closed and whose notice has not reached the session yet, a notice of theirs queued there, or (after the first
     * look) any turn running there.
     * @param first - the look as its own turn ends: that turn is still closing, so the session's own state tells nothing.
     */
    function busy(bg: Background, now: number, first = false): boolean {
      let going = first ? wakeups() : false
      if (!first) {
        try { if (agent.status !== 'idle' || agent.inbox.nextTurn.length > 0 || hasPendingNextStep(agent.inbox)) going = true } catch { /* closing */ }
        if (trees.turn?.(sessionId)?.open === true) going = true
      }
      for (const { id, agent: member } of members()) {
        let idle = true, parked = false
        try {
          idle = member.status === 'idle'
          parked = member.inbox.nextTurn.length > 0 || member.inbox.nextStep.length > 0
        } catch { /* closing */ }
        if (!idle) {
          bg.idle.delete(id)
          going = true
          continue
        }
        if (parked) continue
        const since = bg.idle.get(id) ?? now
        bg.idle.set(id, since)
        if (now - since < SETTLING_MS) going = true
      }
      for (const [id, at] of task.closed) if (!task.noticed.has(id) && now - at < HANDOVER_MS) going = true
      return going
    }

    /** Look again at the work the task waits for: stopped, still going, or over. */
    function look(): void {
      const bg = task.background
      if (bg === undefined || task.settled) return
      if (task.cancelRequested || tree.stopped) {
        // Stopped with its tree. A turn of its own still running in the session settles it as it ends.
        const turn = trees.turn?.(sessionId)
        if (turn?.open === true && tree.follow.has(turn.last)) return
        settle('cancelled', '')
        return
      }
      const now = Date.now()
      if (busy(bg, now)) bg.busyAt = now
      else if (now - bg.busyAt >= QUIET_MS) over()
    }

    /**
     * A step of the session while the task waits (task-tree.ts has just told whose it is): a turn the task's subagents
     * or commands woke is its next round; any other is the owner's, who has taken the session over.
     */
    function woke(turn: number, decision: unknown): void {
      const bg = task.background
      if (bg === undefined || task.settled) return
      if (tree.follow.has(turn)) {
        if (bg.rounds.at(-1)?.turn !== turn) {
          bg.rounds.push({ turn, parts: [], end: undefined })
          say('progress', { phase: 'started' })
        }
        return
      }
      // Turned away before anyone could tell whose it was: nothing ran.
      if ((decision as { kind?: unknown } | undefined)?.kind === 'reject') return
      if (task.cancelRequested || tree.stopped) {
        settle('cancelled', '')
        return
      }
      say('error', { reason: DESKTOP_CODES.FAILED, code: TASK_CODES.OWNER_JOINED, replayed: false })
      settle('error', TAKEN_TEXT, TASK_CODES.OWNER_JOINED, true)
    }

    /** An event of the task's current round. */
    function round(event: { type: string; data: unknown }): void {
      const last = task.background?.rounds.at(-1)
      const data = event.data as { turn?: unknown; message?: { content?: ReadonlyArray<{ type: string; text?: string }> }; reason?: { kind: string; reason?: { kind?: string } } }
      if (last === undefined || last.end !== undefined || data.turn !== last.turn) return
      if (event.type === 'assistant/message') {
        for (const block of data.message?.content ?? []) if (block.type === 'text' && typeof block.text === 'string') last.parts.push(block.text)
      } else if (event.type === 'turn/end' && data.reason !== undefined) {
        last.end = data.reason
        if (task.cancelRequested || tree.stopped) settle('cancelled', '')
        // Stopped in DSH, as its own turn may be.
        else if (data.reason.kind === 'aborted') conclude(data.reason, '')
      }
    }

    /** Nothing of the task's background work goes on any more: its answer is that of its last round that has one. */
    function over(): void {
      const rounds = task.background!.rounds
      const last = rounds.at(-1)!
      if (last.end === undefined) return
      if (rounds.length === 1) {
        conclude(last.end, last.parts.join(''))
        return
      }
      let answer = rounds.length - 1
      while (answer > 0 && rounds[answer]!.parts.join('').trim() === '') answer--
      conclude(last.end, rounds[answer]!.parts.join('').trim() === '' ? '' : roundsText(rounds, answer))
    }

    /** A direct subagent DSH ran for the task closed: DSH sends its notice to the session right after. */
    function closing(owner: Agent): void {
      let id: string, header: TreeHeader | undefined
      try {
        id = String(owner.session.id)
        header = owner.session.header as TreeHeader
      } catch { return }
      if (!task.managed.has(id) || String(header?.parentSession ?? '') !== sessionId) return
      task.closed.set(id, Date.now())
    }

    function stream(frame: AssistantStreamFrame): void {
      if (frame.type === 'start') {
        // Its own turn, or (0.2.22) one its background work woke while it waits.
        const woken = task.background !== undefined && task.background.rounds.at(-1)?.turn === frame.turn
        if (task.turn === undefined || (frame.turn !== task.turn && !woken)) return
        task.attempt += 1
        task.attempts.set(String(frame.attemptId), { n: task.attempt, blocks: new Map() })
        say('progress', { phase: 'step', step: frame.step, attempt: task.attempt })
        return
      }
      const attempt = task.attempts.get(String(frame.attemptId))
      if (attempt === undefined) return
      if (frame.type === 'chunk') {
        const chunk = frame.chunk
        if (chunk.type === 'block-start') attempt.blocks.set(chunk.index, chunk.blockType)
        if (chunk.type === 'text-delta' && attempt.blocks.get(chunk.index) === 'text') {
          say('text', { attempt: attempt.n, delta: chunk.text })
        } else if ((chunk.type === 'block-start' && chunk.blockType === 'reasoning') || chunk.type === 'reasoning-delta') {
          const at = Date.now()
          if (at - task.thoughtAt >= THINKING_MS) {
            task.thoughtAt = at
            say('progress', { phase: 'thinking' })
          }
        }
        return
      }
      if (frame.type !== 'end') return
      task.attempts.delete(String(frame.attemptId))
      const committed = frame.outcome.kind === 'committed' && frame.outcome.eventType === 'assistant/message'
      // Provisional text of an attempt that did not become the answer must be dropped by the consumer.
      if (!committed) say('progress', { phase: 'retracted', attempt: attempt.n })
    }

    /** A subagent of the task streamed: its work is the task's progress (at most one note per MEMBER_NOTE_MS). */
    function member(owner: Agent, id: string, start: boolean): void {
      if (start) managed(owner, id)
      const now = Date.now()
      if (now - task.memberAt < MEMBER_NOTE_MS) return
      task.memberAt = now
      say('progress', { phase: 'step' })
    }

    /** The task's own requests: its session's, and those of subagents it started. Not those of subagents already there
     * (the owner's, or an earlier task's): judging them by this task would fail a request of theirs in mid-air. */
    function attributed(options: GenerateOptions): boolean {
      const id = sessionOf(options)
      if (id !== undefined && (id === sessionId || treeOf(trees, id) === tree) || madeFor(options) === task) return true
      let initiator: Agent | undefined
      try { initiator = host.agents.currentInitiator() } catch { return false }
      return initiator !== undefined && (initiator === agent || treeOf(trees, String(initiator.id)) === tree)
    }

    /**
     * The owner's own message joined the bridge's turn. An answer that had
     * already ended on its own (no tool call left open) stands; otherwise
     * nothing more is handed over. Either way the turn goes on as the owner's,
     * and nothing of it reaches the task's stream, events or result.
     * @param sameStep - the owner's message was claimed together with the bridge's own.
     */
    function ownerJoined(sameStep: boolean): void {
      if (task.blocked !== undefined || (!sameStep && task.steps > 0 && !task.pendingTools && task.parts.join('').trim() !== '')) {
        // The turn goes on as the owner's: nothing more of it, or of what it woke, is the task's to wait for.
        conclude({ kind: 'completed' }, task.parts.join(''))
        return
      }
      say('error', { reason: DESKTOP_CODES.FAILED, code: TASK_CODES.OWNER_JOINED, replayed: false })
      settle('error', JOINED_TEXT, TASK_CODES.OWNER_JOINED, true)
    }

    /** Unloading: cancel what is ours, then settle at once, since no turn event will reach a disposed listener. */
    function abandon(): void {
      if (task.settled) return
      task.cancelRequested = true
      // What it started goes too, rather than run on without the task's guards.
      stopTree(tree)
      if (task.turn === undefined) {
        let withdrawn = false
        try { withdrawn = removeOwn() } catch { withdrawn = false }
        if (withdrawn) {
          settle('cancelled', '')
          return
        }
      } else {
        cancelOwnTurn()
      }
      say('error', { reason: DESKTOP_CODES.UNLOADED, replayed: false })
      settle('error', task.sent ? uncertainText(failureCode(DESKTOP_CODES.UNLOADED)) : failureText(failureCode(DESKTOP_CODES.UNLOADED)), failureCode(DESKTOP_CODES.UNLOADED), task.sent)
    }
    task.abandon = abandon

    /** A refused request of the turn itself ends the task as a refusal; any other is reported, and the turn goes on. */
    function refused(code: string, own: boolean): void {
      if (task.settled) return
      if (own) refuseRoute(code)
      else say('progress', { phase: 'blocked-request', reason: code })
    }

    /** The same answer again, right before the dispatch leaves. One stopped here has not been sent after all. */
    function leaves(request: DesktopDispatch, admission: Admission): boolean {
      const passage = changed() ?? dispatched(request, admission)
      if (passage === true) return true
      unsent(admission)
      refused(typeof passage === 'string' && passage !== '' ? passage : DESKTOP_CODES.ROUTE_CHANGED, admission.loop)
      return false
    }

    /** One model request attributed to the task: sent as is, sent inside its admission, or failed before sending. */
    function guard(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
      const store = admissions.getStore()
      const admission = store !== undefined && store.task === task ? store : undefined
      // The turn's own request, or a dispatch it attempts before it has sent anything: refusing it refuses the step.
      // Only the bridge session's own loop request is a step of the task; a subagent's or auxiliary request is its own.
      let own = (options.purpose === undefined && isAgentLoopRequest(options) && sessionOf(options) === sessionId)
        || (admission?.loop === true && !admission.dispatched)
      // A request from another session of the tree is a subagent's: it keeps the permission it started with.
      const from = sessionOf(options)
      if (from !== undefined && from !== sessionId && treeOf(trees, from) === tree) task.delegated = true
      let code = changed()
      if (code === undefined && own && stepGuard !== undefined) {
        try { code = stepGuard() } catch { code = DESKTOP_CODES.DISABLED }
      }
      if (code === undefined) {
        const answer = admitted(options)
        if (answer === true) {
          // The served selection's own dispatches are recognised only inside this admitted request.
          if (policy.dispatch === undefined) {
            if (own) task.sent = true
            return next()
          }
          const inner: Admission = { task, sessionId: sessionOf(options), loop: own, dispatched: false, sentBefore: task.sent }
          admissionPurpose.set(inner, options.purpose)
          return within(next(), inner)
        }
        const passage = admission === undefined ? false : dispatched(options, admission)
        if (admission !== undefined && passage === true) {
          admission.dispatched = true
          admission.sentBefore = task.sent
          if (admission.loop) task.sent = true
          return next()
        }
        code = typeof passage === 'string' && passage !== '' ? passage : answer
        // Another attempt of the turn's request, on the next line after a 429: refusing it refuses the step as well.
        if (code === passage && admission?.loop === true) own = true
      }
      refused(code, own)
      return blockedStream(policy.blockedMessage)
    }

    try {
      disposers.push(ctx.on('agent/inbox/claimed', ({ agent: owner, message: claimed, turn }) => {
        if (!ours(owner) || String(claimed.id) !== task.messageId) return
        task.turn = turn
        tree.turn = turn
        say('progress', { phase: 'started' })
        if (task.cancelRequested) cancelOwnTurn()
      }))
      disposers.push(ctx.on('agent/inbox/discarded', ({ agent: owner, message: discarded }) => {
        if (!ours(owner) || String(discarded.id) !== task.messageId || task.turn !== undefined) return
        if (task.cancelRequested) settle('cancelled', '')
        else settle('cancelled', refusalText(DESKTOP_CODES.DISCARDED), DESKTOP_CODES.DISCARDED)
      }))
      // Outermost: no other step listener decides before this one.
      preStepGuard = ctx.on('agent/pre-step', async (payload, next) => {
        if (!ours(payload.agent)) return next()
        // 0.2.22: notices that subagents ended, now taken in by the session.
        for (const entry of payload.messages) {
          const source = entry.source as { kind?: unknown; senderSessionId?: unknown } | undefined
          if (source?.kind === 'subagent-settled' && typeof source.senderSessionId === 'string') task.noticed.add(source.senderSessionId)
        }
        const claimsOwn = payload.messages.some(entry => String(entry.id) === task.messageId)
        // A settled bridge message never runs again, whatever turn re-claims it.
        if (task.settled) return claimsOwn ? { kind: 'reject' } : next()
        // 0.2.22: waiting for its background work. Whose turn this is, task-tree.ts tells further in.
        if (task.background !== undefined) {
          if (claimsOwn) return { kind: 'reject' }
          const decision = await next()
          woke(payload.turn, decision)
          return decision
        }
        if (task.turn !== payload.turn && !claimsOwn) return next()
        task.turn ??= payload.turn
        // Owner steering is claimed at a step boundary: from this step on the turn is (also) theirs.
        // Idle leftover setting notices (user-approval / working-directory / plan-mode) are allowed only when claimed with step 1 (`claimsOwn`);
        // mid-turn setting changes and every non-system human intervention (retry, plan-mode, user-question-reply, action-cards,
        // goal, /skill, foreign agent-message) trigger OWNER_JOINED immediately.
        const joined = payload.messages.some(entry =>
          isOwnerMessage(entry, trees, sessionId, tree, task.messageId, claimsOwn))
        if (joined && !claimsOwn) {
          if (task.cancelRequested) settle('cancelled', task.parts.join(''))
          else ownerJoined(false)
          return next()
        }
        if (task.cancelRequested) return { kind: 'reject' }
        const refusal = stepRefusal(payload.modelSelection)
        if (refusal !== undefined) {
          refuseRoute(refusal)
          return { kind: 'reject' }
        }
        if (joined) ownerJoined(true)
        return next()
      }, FIRST)
      disposers.push(preStepGuard)
      // Outermost: no other stream listener (a router serving a request itself) sees a request before it is judged.
      disposers.push(ctx.on('llm/stream', (options, next) => {
        // A request made for an earlier task goes on to that task's check (see fence).
        if (task.settled || madeFor(options)?.settled || !attributed(options)) return next()
        return guard(options, next)
      }, FIRST))
      disposers.push(ctx.on('session/event', (owner, event) => {
        if (owner !== session || task.turn === undefined || task.settled) return
        // 0.2.22: its own turn is over; it waits for the turns its background work wakes.
        if (task.background !== undefined) {
          round(event)
          return
        }
        if (event.type === 'step/start' && event.data.turn === task.turn) {
          task.steps += 1
        } else if (event.type === 'assistant/message' && event.data.turn === task.turn) {
          task.pendingTools = false
          for (const block of event.data.message.content) {
            if (block.type === 'text') task.parts.push(block.text)
            else if (block.type === 'tool-call') task.pendingTools = true
          }
        } else if (event.type === 'turn/end' && event.data.turn === task.turn) {
          finish(event.data.reason)
        }
      }))
      disposers.push(ctx.on('agent/disposed', ({ agent: owner }) => {
        if (task.settled) return
        if (!ours(owner)) {
          closing(owner)
          return
        }
        stopTree(tree)
        if (task.sent) {
          const code = failureCode(DESKTOP_CODES.CLOSED)
          say('error', { reason: DESKTOP_CODES.CLOSED, replayed: false })
          settle('error', uncertainText(code), code, true)
          return
        }
        if (task.cancelRequested) {
          settle('cancelled', task.parts.join(''))
          return
        }
        say('error', { reason: DESKTOP_CODES.CLOSED, replayed: false })
        settle('error', failureText(failureCode(DESKTOP_CODES.CLOSED)), failureCode(DESKTOP_CODES.CLOSED))
      }))
      offStream ??= listenStream()
    } catch {
      // A context that can no longer register its guards never takes a task: nothing was submitted.
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* already released with its context */ }
      }
      endTask(tree)
      tree.open = false
      say('refused', { reason: DESKTOP_CODES.DISABLED, busy: false })
      return Promise.resolve({ stopReason: 'refusal', text: refusalText(DESKTOP_CODES.DISABLED), code: DESKTOP_CODES.DISABLED })
    }

    active.set(sessionId, task)
    took.add(sessionId)
    signal.addEventListener('abort', onAbort, { once: true })
    nameUntitled(ctx, session, text)
    // An idle driver claims the message and captures the step's selection inside this call.
    say('progress', { phase: 'queued' })
    try {
      agent.followup(message)
    } catch {
      say('error', { reason: DESKTOP_CODES.FAILED, code: 'SUBMIT', replayed: false })
      settle('error', failureText('SUBMIT'), 'SUBMIT')
    }
    return done.promise
  }

  async function run(sessionId: string, text: string, signal: AbortSignal, emit: DesktopEmit, guard?: () => string | undefined,
    register?: (messageId: string) => void): Promise<DesktopResult> {
    const say: DesktopEmit = (type, data) => {
      try { emit(type, data) } catch { /* a consumer failure never changes the task */ }
    }
    if (!(signal instanceof AbortSignal)) {
      say('refused', { reason: DESKTOP_CODES.INVALID })
      return { stopReason: 'refusal', text: refusalText(DESKTOP_CODES.INVALID), code: DESKTOP_CODES.INVALID }
    }
    if (signal.aborted) return { stopReason: 'cancelled', text: '' }
    const problem = textProblem(text)
    if (problem !== undefined) {
      say('refused', { reason: problem })
      return { stopReason: 'refusal', text: refusalText(problem), code: problem }
    }
    // Evaluation, binding and submission share one synchronous block: no await may separate them.
    const verdict = evaluate(sessionId)
    if (!verdict.ok) {
      say('refused', { reason: verdict.reason, busy: verdict.busy })
      return { stopReason: 'refusal', text: refusalText(verdict.reason), code: verdict.reason }
    }
    let bound: () => string | undefined = UNBOUND
    try {
      if (policy.bind !== undefined) bound = policy.bind(verdict.session, verdict.host)
      if (typeof bound !== 'function') throw new TypeError('bind')
    } catch {
      say('refused', { reason: DESKTOP_CODES.DISABLED, busy: false })
      return { stopReason: 'refusal', text: refusalText(DESKTOP_CODES.DISABLED), code: DESKTOP_CODES.DISABLED }
    }
    return start(verdict, sessionId, text, signal, say, bound, guard, register ?? messageRegistrars.get(signal))
  }

  function delegated(sessionId: string): boolean {
    const task = active.get(sessionId)
    return task !== undefined && !task.settled && task.delegated
  }

  function working(): boolean | undefined {
    const host = hostOf(ctx)
    if (typeof host === 'string') return undefined
    let busy: boolean
    try {
      busy = host.agents.list().some(agent => agent.status !== 'idle')
    } catch {
      return undefined
    }
    if (busy) return true
    return caps.hasPendingRemoteEvents()
  }

  function belongsToSessionTree(agentId: string, sessionId: string, host: DesktopHost | undefined): boolean {
    if (agentId === sessionId) return true
    try {
      if (rootSessionOf(trees, agentId) === sessionId) return true
    } catch { /* ignore */ }
    try {
      const subAgent = host?.agents.get(agentId as SessionId)
      const rootId = subAgent === undefined ? undefined : subagentsIn(ctx)?.rootOf(subAgent)?.session?.id
      if (rootId !== undefined && String(rootId) === sessionId) return true
    } catch { /* ignore */ }
    return false
  }

  function pendingInput(sessionId: string): PendingInputKind | undefined {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    const pending = caps.pendingRemoteEvents()
    const paused = active.get(sessionId)?.pauses.size ? 'other' : undefined
    if (!pending?.length) return paused
    const resolvedHost = hostOf(ctx)
    const host = typeof resolvedHost === 'string' ? undefined : resolvedHost
    let best: PendingInputKind | undefined
    for (const { event: eventName, agentId } of pending) {
      if (!belongsToSessionTree(agentId, sessionId, host)) continue
      if (eventName === 'approval/request') return 'approval'
      if (eventName === 'user-questions/request') best = 'question'
      else if (best === undefined) best = 'other'
    }
    return best ?? paused
  }

  function hasLiveClient(): boolean | undefined {
    return caps.hasLiveClient()
  }

  return { inspect, run, delegated, working, pendingInput, hasLiveClient }
}
