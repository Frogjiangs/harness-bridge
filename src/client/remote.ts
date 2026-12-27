import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {
  InvocationDescriptor, RemoteResult, TypertRemoteContribution,
} from '@deepseek-ai/dsh-typert-protocol'
import { PARALLEL_MAX, type JobTrace, type TraceStep } from '../protocol.ts'

// Separate RPC namespace; this build owns the simulation provider, so only
// one copy of the simulation can run in a given host.
export const bridgePackage = '@personal/harness-bridge'
export const bridgeNamespace = 'harnessBridge'
const namespace = bridgeNamespace

/**
 * `extended` is the owner's own choice of a longer pairing (its duration is the Host's): only
 * this panel action sets it, never an MCP command, and it neither implies nor needs `allowSend`.
 * Left out, the pairing is the ordinary one.
 */
export type PanelAction =
  | { kind: 'read'; refresh?: boolean }
  | { kind: 'disable' | 'disconnect' | 'disconnect-manual' | 'forgetDevice' }
  | { kind: 'enable'; alias: string }
  | { kind: 'pair'; id: string; accept: boolean; allowSend: boolean; extended?: boolean }
  | { kind: 'remember'; allowSend: boolean; version?: number }
  | { kind: 'clear-revoked'; version: number }
  | { kind: 'cancel' | 'reconcile'; id: string }
  /**
   * 0.4.78, owner only (the DSH panel, never T3): lift the pause of all the listed tasks in one request.
   * `binding` is the `reviewBatch` of the view the owner confirmed.
   */
  | { kind: 'reconcile-batch'; binding: string; ids: string[] }
  /** 0.2.19, owner only: may T3 run several tasks at once, and in at most how many work sessions. */
  | { kind: 'parallel'; enabled: boolean; max: number }
  /** Owner only: may T3 name the folder a new work session works in. */
  | { kind: 'folders'; enabled: boolean }
  /** 0.2.20, owner only (the DSH panel, never T3): archive finished work sessions; nothing is deleted. */
  | { kind: 'workers-cleanup' }

/** The same timeline bridge_status returns with `trace: true`. */
export type { JobTrace, TraceStep }
/** What the Host has loaded, as it reports it; `version` only where a capability states one. */
export type HostCapability = { id: string; available: boolean; version?: string }
export type BridgeHost = { bridgeVersion: string; flashAvailable: boolean; capabilities: HostCapability[] }
/** How the session's last connection ended, as the Host reports it while none is open. */
export type LinkEnd = 'client-closed' | 'link-lost' | 'revoked' | 'expired'
export type LastLink = { reason: LinkEnd; endedAt: number }
/** Secret-free view of the machine-wide remembered device grant (never exposes device.id or key). */
export type RememberGrantView = {
  sessionId: string
  sessionLabel?: string
  isCurrentSession: boolean
  write: boolean
  rememberedAt?: number
  /** Tasks waiting for the owner's check in that main session. Only on another session's panel, and never 0. */
  readonly pendingReviewCount?: number
}
/** Remembered-device state and eligibility reported to the local owner's panel. */
export type RememberView = {
  grant?: RememberGrantView
  hasCompletedJob: boolean
  eligible: boolean
  ineligibleReason?: string
  /** True when paired-device.v1.json exists (or has unsafe shape) and cannot be parsed by this version. */
  unreadableRecord?: boolean
  /** A local revocation stopped the listener but the old file still needs removal. */
  cleanupPending?: boolean
  /** The job store could not confirm the saved authorization during startup. */
  unverified?: boolean
  /** True when the session previously held a remembered grant or completed a pairing, so revoking keeps re-remember available. */
  canReRemember?: boolean
  /** True when T3 is not yet connected via --remembered (e.g. manual pairing or not yet reconnected). */
  needsRememberedArg: boolean
  /** Ready-to-paste T3 MCP config pointing to the fixed connector/current directory with --remembered. */
  t3ConfigSnippet?: string
}
/**
 * Parallel work sessions: several tasks at once, each in a work session the bridge opens.
 * `max` is the owner's limit, `effective` what holds right now; `available` false: this connection
 * (temporary pairing, view only) cannot use it. Absent on older hosts.
 */
export type ParallelView = {
  enabled: boolean; max: number; effective?: number; available?: boolean; running: number; queued: number
  /** Running includes slots occupied while waiting for a route or stopping. */
  waiting?: number
  stopping?: number
  /** T3 may name the folder of a new work session. Absent on a host that cannot do it: no switch is shown. */
  folders?: boolean
}
/** A work session the bridge opened; `title` is read from DSH for this panel only. */
/** What the host says about a work session (desktop.ts builds it; the panel reads it). One union for both sides,
 * so a state either side renames stops the build instead of silently hiding a button. */
export type WorkerPanelState = 'owner' | 'review' | 'running' | 'queued' | 'idle'
export const WORKER_PANEL_STATES: readonly WorkerPanelState[] = ['owner', 'review', 'running', 'queued', 'idle']
export type WorkerView = { sessionId: string; title: string; state: WorkerPanelState
  /** The folder T3 named for it; absent: the same as the owner's session. */
  folder?: string }
/** Owner's view when opening the panel inside a T3 work session: which main session owns it. */
export type WorkerOriginView = {
  mainSessionId: string
  mainTitle?: string
  state: string
  pendingReviewJobId?: string
  /** This work session still has bridge work in the background. */
  backgroundActive?: boolean
}
/** The owner's choice of work sessions: 0 is the same as off, PARALLEL_MAX means no fixed limit. Same as the host's. */
export { PARALLEL_MAX }
/** What a `reconcile-batch` did with one task. `held`: skipped, its session had changed; `failed`: not lifted. */
export type ReviewResult = { id: string; state: 'released' | 'held' | 'failed' }
type LinkAccess = 'off' | 'read' | 'write'

export type RouteAccountView = {
  route: string
  group?: string
  label?: string
  meter?: unknown
  limit?: number
  limitSource?: 'official' | 'learned' | 'user' | 'default'
  inFlight?: number
  usable?: boolean
  autoNext?: true
  endpointIds?: string[]
}

export type BridgeView = {
  simulation?: boolean
  sessionId: string
  available: boolean
  busy: boolean
  model: string
  provider: string
  reason?: string
  enabled: boolean
  alias: string
  pending?: { id: string; code: string }
  connected: boolean
  /** Active connections only. A saved grant can outlive all of its connections. */
  sessionLinks?: { manual: LinkAccess; remembered: LinkAccess }
  allowSend: boolean
  /** The current pairing is the owner's extended one; absent means the ordinary pairing. */
  extended?: boolean
  /** Owner's view only: this session's connection is kept by the owner's own saved setting. */
  remembered?: boolean
  /** Owner's view only: machine-wide remembered device status, eligibility and connector config guidance. */
  remember?: RememberView
  /** Monotonic state version for CAS checks on panel `remember` requests (never contains secrets). */
  rememberVersion?: number
  expiresAt?: number
  /** Not connected: why the last connection ended, so a reopened panel still says it. */
  lastLink?: LastLink
  /** Bridge version, Flash presence and loaded capabilities, when the Host reports them. */
  host?: BridgeHost
  parallel?: ParallelView
  workers?: WorkerView[]
  /** Present when this session is a T3 work session belonging to an enabled main session. */
  workerOf?: WorkerOriginView
  /** Optional host-reported total task count for this session scope (including older jobs not returned in `jobs`). */
  totalJobs?: number
  /** 0.4.78: tells this enabling of the bridge from any other, for `reconcile-batch` to send back. A local version
   * mark, never an authorization. Absent on older hosts, which lift one pause at a time. */
  reviewBatch?: string
  /** Only in the reply to a `reconcile-batch`, never without `reviewBatch`; the panel checks it against what it sent. */
  reviewResults?: ReviewResult[]
  /** `sessionId`/`worker` (0.2.19): a task in a work session carries that session's id. */
  jobs: {
    id: string; state: string; updatedAt: number; error?: string; needsReview?: boolean; trace?: JobTrace
    sessionId?: string; worker?: boolean; position?: number
    /** Cancelled, not yet confirmed stopped: shown as 「正在停」, never as stuck. */
    stopping?: boolean
    /** The session awaiting review has an active bridge child or its follow-up turn. */
    backgroundActive?: boolean
    /** When the task was registered: tells same-named tasks apart. */
    startedAt?: number
    /** `true` on an `uncertain` task: the owner checked it and confirmed it has stopped. A host that does not say
     * so (an older one never does) leaves the task to be checked; a missing field is never read as checked. */
    reviewed?: boolean
  }[]
  route?: {
    simulation?: boolean
    protocol?: 0 | 1
    fixed?: string
    mode: string
    active?: string
    budget?: { active: boolean; available: number }
    meters?: Record<string, unknown>
    /** Optional 0.2.21 C2 list of enabled subscription route IDs (excludes payg/unknown billing). */
    subscriptionRoutes?: string[]
    /** Optional 0.2.20 / 0.6.13 per-account remaining quota & endpoint mapping. */
    accounts?: RouteAccountView[]
    /** Reported by Smart Flash. A missing signal says nothing about the switch. */
    officialBalanceEnabled?: boolean
    /** Smart Flash 0.6.13+: whether official balance may serve T3 tasks (`false` under INV-04.3). */
    officialBalanceServesT3?: boolean
  }
}

const MAX_ALIAS = 128
const MAX_ID = 256

type Fields = Readonly<Record<string, unknown>>

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Own properties only: a decoded or caller-built object never contributes
// inherited fields to the action the Host executes.
function field(value: Fields, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined
}

function parseSessionId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new TypeError('Harness Bridge requires a valid sessionId')
  }
  return value
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID && value === value.trim()
}

function parseId(value: unknown): string {
  if (!isId(value)) throw new TypeError('Harness Bridge requires a valid pairing id')
  return value
}

function parseFlag(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`Harness Bridge requires a boolean ${name}`)
  return value
}

/**
 * The wire vocabulary of the session panel. The result is rebuilt from known
 * fields, so the Host handler receives exactly one PanelAction and nothing else.
 */
export function parseAction(value: unknown): PanelAction {
  if (!isFields(value)) throw new TypeError('Harness Bridge requires a panel action')
  const kind = field(value, 'kind')
  switch (kind) {
    case 'read': {
      const refresh = field(value, 'refresh')
      return refresh === undefined ? { kind } : { kind, refresh: parseFlag(refresh, 'refresh') }
    }
    case 'disable':
    case 'disconnect':
    case 'disconnect-manual':
    case 'forgetDevice':
    case 'workers-cleanup':
      return { kind }
    case 'clear-revoked': {
      const version = field(value, 'version')
      if (typeof version !== 'number' || !Number.isSafeInteger(version) || version <= 0) {
        throw new TypeError('Harness Bridge requires a positive integer remember version')
      }
      return { kind, version }
    }
    case 'remember': {
      const version = field(value, 'version')
      if (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version <= 0)) {
        throw new TypeError('Harness Bridge requires a positive integer remember version')
      }
      return {
        kind,
        allowSend: parseFlag(field(value, 'allowSend'), 'allowSend'),
        ...(version === undefined ? {} : { version }),
      }
    }
    case 'enable': {
      const alias = field(value, 'alias')
      if (typeof alias !== 'string' || alias.length > MAX_ALIAS) {
        throw new TypeError('Harness Bridge requires an alias of at most 128 characters')
      }
      return { kind, alias }
    }
    case 'pair': {
      // Left out: the ordinary pairing, exactly as before. Given: a boolean of its own,
      // checked apart from allowSend; neither one implies the other.
      const extended = field(value, 'extended')
      return {
        kind,
        id: parseId(field(value, 'id')),
        accept: parseFlag(field(value, 'accept'), 'accept'),
        allowSend: parseFlag(field(value, 'allowSend'), 'allowSend'),
        ...(extended === undefined ? {} : { extended: parseFlag(extended, 'extended') }),
      }
    }
    case 'reconcile':
    case 'cancel':
      return { kind, id: parseId(field(value, 'id')) }
    case 'reconcile-batch': {
      const ids = field(value, 'ids')
      // At most the main session and every work session, each with one task to check.
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > PARALLEL_MAX + 1) {
        throw new TypeError(`Harness Bridge requires a list of 1 to ${PARALLEL_MAX + 1} task ids`)
      }
      // Array.from hands parseId a hole as undefined; map would skip it.
      const tasks = Array.from(ids, parseId)
      if (new Set(tasks).size !== tasks.length) throw new TypeError('Harness Bridge requires each task id once')
      return { kind, binding: parseId(field(value, 'binding')), ids: tasks }
    }
    case 'parallel': {
      const max = field(value, 'max')
      if (typeof max !== 'number' || !Number.isInteger(max) || max < 0 || max > PARALLEL_MAX) {
        throw new TypeError(`Harness Bridge requires a work-session limit of 0 to ${PARALLEL_MAX}`)
      }
      return { kind, enabled: parseFlag(field(value, 'enabled'), 'enabled'), max }
    }
    case 'folders':
      return { kind, enabled: parseFlag(field(value, 'enabled'), 'enabled') }
    default:
      throw new TypeError('Harness Bridge requires a known panel action')
  }
}

/**
 * A refused view keeps its message; it carries the code the Host gives the same refusal, so the
 * panel explains it in words instead of showing the message.
 */
function refuse(message: string): TypeError {
  return Object.assign(new TypeError(message), { code: 'harness-bridge/invalid-view' })
}

/**
 * Accept a view only for the session that asked for it: a panel never renders
 * (or acts on) the state of another session.
 */
export function parseView(value: unknown, sessionId: string): BridgeView {
  if (!isFields(value)) throw refuse('Harness Bridge returned no session view')
  if (field(value, 'sessionId') !== sessionId) throw refuse('Harness Bridge returned a view of another session')
  for (const key of ['available', 'busy', 'enabled', 'connected', 'allowSend']) {
    if (typeof field(value, key) !== 'boolean') throw refuse(`Harness Bridge view has no boolean ${key}`)
  }
  for (const key of ['model', 'provider', 'alias']) {
    if (typeof field(value, key) !== 'string') throw refuse(`Harness Bridge view has no string ${key}`)
  }
  const jobs = field(value, 'jobs')
  if (!Array.isArray(jobs)) throw refuse('Harness Bridge view has no job list')
  if ('sessionLinks' in value) {
    const links = field(value, 'sessionLinks')
    const access = (v: unknown) => v === 'off' || v === 'read' || v === 'write'
    if (!isFields(links) || !access(field(links, 'manual')) || !access(field(links, 'remembered'))
      || ((links.manual !== 'off' || links.remembered !== 'off') !== value.connected)) {
      throw refuse('Harness Bridge view has inconsistent connection information')
    }
  }
  const pending = field(value, 'pending')
  if (pending !== undefined && (!isFields(pending)
    || typeof field(pending, 'id') !== 'string' || typeof field(pending, 'code') !== 'string')) {
    throw refuse('Harness Bridge view has a malformed pairing request')
  }
  // What the pairing is: never guessed, so a malformed flag refuses the view like `pending`.
  for (const key of ['extended', 'remembered']) {
    const flag = field(value, key)
    if (flag !== undefined && typeof flag !== 'boolean') throw refuse(`Harness Bridge view has a malformed ${key} flag`)
  }
  // Dropping a malformed flag would let the owner confirm a stop as on an older host.
  const workerOf = field(value, 'workerOf')
  const malformedBackground = (item: unknown) => isFields(item)
    && Object.hasOwn(item, 'backgroundActive') && typeof item.backgroundActive !== 'boolean'
  if (malformedBackground(workerOf) || jobs.some(malformedBackground)) {
    throw refuse('Harness Bridge view has a malformed backgroundActive flag')
  }
  // Refused, never left out: without them the view reads as an older host's, and the panel would go on to lift
  // the same pauses one by one. `in` also sees an inherited field, which `field` then reads as missing.
  if ('reviewBatch' in value && !isId(field(value, 'reviewBatch'))) {
    throw refuse('Harness Bridge view has a malformed reviewBatch')
  }
  if ('reviewResults' in value && !('reviewBatch' in value && isReviewResults(field(value, 'reviewResults')))) {
    throw refuse('Harness Bridge view has malformed reviewResults')
  }
  // Diagnostics never block the owner's controls: a malformed host report, end-of-link note or
  // job timeline is left out (the panel shows it as unknown). A well-formed view is returned as it came.
  const host = field(value, 'host')
  const dropHost = host !== undefined && !isHost(host)
  const lastLink = field(value, 'lastLink')
  const dropLink = lastLink !== undefined && !isLastLink(lastLink)
  const parallel = field(value, 'parallel')
  const dropParallel = parallel !== undefined && !isParallel(parallel)
  const remember = field(value, 'remember')
  const dropRemember = remember !== undefined && !isRememberView(remember)
  // Only the count goes: the grant stays, and with it the owner's way to revoke it.
  const grant = !dropRemember && isFields(remember) ? field(remember, 'grant') : undefined
  const dropReviewCount = isFields(grant) && hasBadReviewCount(grant)
  const rememberVersion = field(value, 'rememberVersion')
  const dropRememberVersion = rememberVersion !== undefined
    && (typeof rememberVersion !== 'number' || !Number.isSafeInteger(rememberVersion) || rememberVersion <= 0)
  const dropTrace = (job: unknown) => isFields(job) && field(job, 'trace') !== undefined
    && !isTrace(field(job, 'trace'), field(job, 'id'))
  const workers = field(value, 'workers')
  const dropWorkers = workers !== undefined && !(Array.isArray(workers) && workers.every(isWorker))
  const dropWorkerOf = workerOf !== undefined && !isWorkerOrigin(workerOf)
  const totalJobs = field(value, 'totalJobs')
  const dropTotalJobs = totalJobs !== undefined && !count(totalJobs)
  // A task is placed in a work session only by a well-formed id; otherwise it reads as the owner's own.
  const dropSession = (job: unknown) => isFields(job)
    && ((field(job, 'sessionId') !== undefined && !isSessionId(field(job, 'sessionId')))
      || (field(job, 'worker') !== undefined && typeof field(job, 'worker') !== 'boolean'))
  const dropPosition = (job: unknown) => isFields(job)
    && field(job, 'position') !== undefined
    && (typeof field(job, 'position') !== 'number' || !Number.isSafeInteger(field(job, 'position')) || (field(job, 'position') as number) < 1)
  const dropReviewed = (job: unknown) => isFields(job) && field(job, 'reviewed') !== undefined
    && !(field(job, 'reviewed') === true && field(job, 'state') === 'uncertain')
  const dropStarted = (job: unknown) => isFields(job) && field(job, 'startedAt') !== undefined && !isTime(field(job, 'startedAt'))
  const malformed = (job: unknown) => dropTrace(job) || dropSession(job) || dropPosition(job) || dropReviewed(job) || dropStarted(job)
  if (!dropHost && !dropLink && !dropParallel && !dropRemember && !dropReviewCount && !dropRememberVersion && !dropWorkers && !dropWorkerOf && !dropTotalJobs
    && !jobs.some(malformed)) return value as BridgeView
  const kept: Record<string, unknown> = { ...value }
  if (dropHost) delete kept.host
  if (dropLink) delete kept.lastLink
  if (dropParallel) delete kept.parallel
  if (dropRemember) delete kept.remember
  if (dropReviewCount) kept.remember = { ...(remember as Fields), grant: withoutReviewCount(grant) }
  if (dropRememberVersion) delete kept.rememberVersion
  if (dropWorkers) delete kept.workers
  if (dropWorkerOf) delete kept.workerOf
  if (dropTotalJobs) delete kept.totalJobs
  return {
    ...kept,
    jobs: jobs.map(job => {
      if (!malformed(job)) return job
      const rest: Record<string, unknown> = { ...(job as Fields) }
      if (dropTrace(job)) delete rest.trace
      if (dropSession(job)) { delete rest.sessionId; delete rest.worker }
      if (dropPosition(job)) delete rest.position
      if (dropReviewed(job)) delete rest.reviewed
      if (dropStarted(job)) delete rest.startedAt
      return rest
    }),
  } as BridgeView
}

const LINK_ENDS: ReadonlySet<unknown> = new Set<LinkEnd>(['client-closed', 'link-lost', 'revoked', 'expired'])

/** Only the reasons this panel can explain; anything else is left out like a malformed report. */
function isLastLink(value: unknown): value is LastLink {
  return isFields(value) && LINK_ENDS.has(field(value, 'reason')) && Number.isFinite(field(value, 'endedAt'))
}

const REVIEW_STATES: ReadonlySet<unknown> = new Set<ReviewResult['state']>(['released', 'held', 'failed'])

/** The whole receipt or none of it: every entry is just an id and a state, and no task is named twice. */
function isReviewResults(value: unknown): value is ReviewResult[] {
  if (!Array.isArray(value) || value.length === 0) return false
  const ids = new Set<unknown>()
  // A loop, since `every` would skip a hole in the list.
  for (const item of value) {
    if (!isFields(item) || Object.keys(item).length !== 2 || !isId(field(item, 'id'))
      || !REVIEW_STATES.has(field(item, 'state'))) return false
    ids.add(field(item, 'id'))
  }
  return ids.size === value.length
}

function isHost(value: unknown): value is BridgeHost {
  if (!isFields(value) || typeof field(value, 'bridgeVersion') !== 'string'
    || typeof field(value, 'flashAvailable') !== 'boolean') return false
  const capabilities = field(value, 'capabilities')
  return Array.isArray(capabilities) && capabilities.every(item => isFields(item)
    && typeof field(item, 'id') === 'string' && typeof field(item, 'available') === 'boolean'
    && (field(item, 'version') === undefined || typeof field(item, 'version') === 'string'))
}

function count(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/** A moment a clock can show (epoch ms). */
function isTime(value: unknown): value is number {
  return typeof value === 'number' && value > 0 && Number.isFinite(new Date(value).getTime())
}

function isParallel(value: unknown): value is ParallelView {
  if (!isFields(value)) return false
  const effective = field(value, 'effective'), available = field(value, 'available')
  return typeof field(value, 'enabled') === 'boolean' && count(field(value, 'max'))
    && count(field(value, 'running')) && count(field(value, 'queued'))
    && (effective === undefined || count(effective)) && (available === undefined || typeof available === 'boolean')
    && (field(value, 'waiting') === undefined || count(field(value, 'waiting')))
    && (field(value, 'stopping') === undefined || count(field(value, 'stopping')))
    && (field(value, 'folders') === undefined || typeof field(value, 'folders') === 'boolean')
}

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID
}

function isWorker(value: unknown): value is WorkerView {
  return isFields(value) && isSessionId(field(value, 'sessionId')) && typeof field(value, 'title') === 'string'
    && (WORKER_PANEL_STATES as readonly unknown[]).includes(field(value, 'state'))
    && (field(value, 'folder') === undefined || typeof field(value, 'folder') === 'string')
}

function isWorkerOrigin(value: unknown): value is WorkerOriginView {
  if (!isFields(value)) return false
  if (!isSessionId(field(value, 'mainSessionId')) || typeof field(value, 'state') !== 'string') return false
  const mainTitle = field(value, 'mainTitle')
  if (mainTitle !== undefined && typeof mainTitle !== 'string') return false
  const pendingReviewJobId = field(value, 'pendingReviewJobId')
  if (pendingReviewJobId !== undefined && typeof pendingReviewJobId !== 'string') return false
  return true
}

function isRememberGrant(value: unknown): value is RememberGrantView {
  if (!isFields(value)) return false
  if (typeof field(value, 'sessionId') !== 'string' || typeof field(value, 'isCurrentSession') !== 'boolean'
    || typeof field(value, 'write') !== 'boolean') return false
  const label = field(value, 'sessionLabel')
  if (label !== undefined && typeof label !== 'string') return false
  const at = field(value, 'rememberedAt')
  if (at !== undefined && (typeof at !== 'number' || !Number.isFinite(at) || at <= 0)) return false
  // Never accept secret fields through the panel view.
  if (Object.hasOwn(value, 'key') || Object.hasOwn(value, 'id')) return false
  return true
}

/** Good: absent, or an own data property holding a positive count. Read from the descriptor, so no getter ever runs. */
function hasBadReviewCount(grant: Fields): boolean {
  if (!('pendingReviewCount' in grant)) return false
  const v: unknown = Object.getOwnPropertyDescriptor(grant, 'pendingReviewCount')?.value
  return !(typeof v === 'number' && Number.isSafeInteger(v) && v > 0)
}

/** A plain copy of the other own fields; a spread would run the getter being dropped. */
function withoutReviewCount(grant: Fields): Fields {
  return Object.fromEntries(Object.keys(grant).filter(key => key !== 'pendingReviewCount').map(key => [key, grant[key]]))
}

function isRememberView(value: unknown): value is RememberView {
  if (!isFields(value)) return false
  if (typeof field(value, 'hasCompletedJob') !== 'boolean' || typeof field(value, 'eligible') !== 'boolean'
    || typeof field(value, 'needsRememberedArg') !== 'boolean') return false
  const grant = field(value, 'grant')
  if (grant !== undefined && !isRememberGrant(grant)) return false
  const reason = field(value, 'ineligibleReason')
  if (reason !== undefined && typeof reason !== 'string') return false
  const canRe = field(value, 'canReRemember')
  if (canRe !== undefined && typeof canRe !== 'boolean') return false
  const unreadable = field(value, 'unreadableRecord')
  if (unreadable !== undefined && typeof unreadable !== 'boolean') return false
  const cleanup = field(value, 'cleanupPending')
  if (cleanup !== undefined && typeof cleanup !== 'boolean') return false
  const unverified = field(value, 'unverified')
  if (unverified !== undefined && typeof unverified !== 'boolean') return false
  const snippet = field(value, 't3ConfigSnippet')
  if (snippet !== undefined && typeof snippet !== 'string') return false
  return true
}

/** A timeline is shown only on the job it belongs to. */
function isTrace(value: unknown, jobId: unknown): value is JobTrace {
  if (!isFields(value) || typeof jobId !== 'string' || field(value, 'id') !== jobId
    || typeof field(value, 'state') !== 'string') return false
  const steps = field(value, 'steps')
  const error = field(value, 'error'), gap = field(value, 'gap')
  return Array.isArray(steps) && steps.every((step: unknown) => isFields(step)
    && typeof field(step, 'phase') === 'string' && Number.isFinite(field(step, 'at')))
    && (error === undefined || typeof error === 'string') && (gap === undefined || typeof gap === 'boolean')
}

// The Host and Client use the same strict invocation descriptor. The gateway
// validates the action at the Host; the handler owns the business rules.
export const bridgeInvocation = {
  id: `${bridgePackage}#${namespace}/request`,
  service: namespace,
  namespace,
  method: 'request',
  invocation: { kind: 'direct' },
  parameters: [
    {
      name: 'sessionId', wire: 'sessionId', source: 'json',
      codec: { mode: 'strict', typeSymbol: 'string', create: () => ({ parse: parseSessionId }) },
    },
    {
      name: 'command', wire: 'command', source: 'json',
      codec: { mode: 'strict', typeSymbol: `${bridgePackage}#PanelAction`, create: () => ({ parse: parseAction }) },
    },
  ],
  cancellation: { parameter: 'signal' },
  result: { mode: 'strict', typeSymbol: `${bridgePackage}#BridgeView`, create: () => ({ parse: value => value }) },
} satisfies InvocationDescriptor

const contribution = { package: bridgePackage, descriptors: [bridgeInvocation] } satisfies TypertRemoteContribution

type BridgeRemoteHandle = { request(sessionId: string, command: unknown, signal?: AbortSignal): Promise<RemoteResult<unknown>> }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'remote.harnessBridge': BridgeRemoteHandle
    'remote:harnessBridge': BridgeRemoteHandle
  }
}

const remoteService = `remote.${namespace}` as const
const remoteServiceV4 = `remote:${namespace}` as const
// Preserve legacy dot-key priority while safely supporting DSH 0.4.0's colon-separated `remote:<ns>` service key.
const mountedRemote = (ctx: ClientContext): BridgeRemoteHandle | undefined =>
  ctx.get(remoteService) ?? ctx.get(remoteServiceV4)

// Unwrap Cordis's per-caller proxy so concurrent first mounts across sibling
// fibers share one key on the underlying ClientRemoteService instance.
const ORIGINAL = Symbol.for('cordis.original')
const remoteOwner = (remote: object): object => {
  const original = (remote as Record<symbol, unknown>)[ORIGINAL]
  return original !== null && (typeof original === 'object' || typeof original === 'function')
    ? original
    : remote
}
const mounting = new WeakMap<object, { fiber: unknown; promise: Promise<unknown> }>()

export async function request(
  ctx: ClientContext,
  sessionId: string,
  command: unknown,
  stillWanted?: () => boolean,
  signal?: AbortSignal,
): Promise<unknown> {
  parseSessionId(sessionId)
  const action = parseAction(command)
  const remote = ctx.remote
  if (!remote.$host.isLoopback) throw new Error('Harness Bridge requires a local DSH connection')
  const fiber = ctx.fiber
  // The namespace is provided by $mount, so it cannot be a static inject of
  // the very same plugin. Look up the live service after the mount settles.
  if (mountedRemote(ctx) === undefined) {
    const owner = remoteOwner(remote)
    while (mountedRemote(ctx) === undefined) {
      const existing = mounting.get(owner)
      if (existing !== undefined) {
        if (fiber !== undefined && existing.fiber === fiber) {
          try {
            await existing.promise
          } catch (error) {
            if (mountedRemote(ctx) === undefined) throw error
          }
          break
        }
        await existing.promise.catch(() => undefined)
        if (action.kind === 'read' && stillWanted && !stillWanted()) throw new Error('READ_SUPERSEDED')
        continue
      }
      let mountErr: unknown
      let failed = false
      const entry: { fiber: unknown; promise: Promise<unknown> } = {
        fiber,
        promise: Promise.resolve(),
      }
      try {
        const mount = Promise.resolve(remote.$mount(contribution)).finally(() => {
          if (mounting.get(owner) === entry) mounting.delete(owner)
        })
        entry.promise = mount
        mounting.set(owner, entry)
        await mount
      } catch (error) {
        mountErr = error
        failed = true
      }
      if (failed && mountedRemote(ctx) === undefined) throw mountErr
      break
    }
  }
  // The mount belongs to the plugin, not this panel. A closed or expired
  // reader can drop its own unsent request without disturbing any writes.
  if (action.kind === 'read' && stillWanted && !stillWanted()) throw new Error('READ_SUPERSEDED')
  const service = mountedRemote(ctx)
  if (service === undefined) throw new Error('Harness Bridge remote is not mounted')
  const result = action.kind === 'read' && signal !== undefined
    && ctx.get('typert')?.remotes?.get?.(`${namespace}/request`)?.cancellation !== undefined
    ? await service.request(sessionId, action, signal)
    : await service.request(sessionId, action)
  if (!result.ok) throw result.error
  return result.value
}
