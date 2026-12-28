import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {
  InvocationDescriptor, RemoteResult, TypertRemoteContribution,
} from '@deepseek-ai/dsh-typert-protocol'
import { isDeviceProfileName, isProfileName, MCP_CLIENTS, type McpClient } from '../client-catalog.ts'
import {
  CLIENT_CONFIG_ERROR_CODES,
  CLIENT_CONFIG_NOTICES,
  type ClientConfigAction,
  type ClientConfigChange,
  type ClientConfigErrorCode,
  type ClientConfigNotice,
  type ClientConfigOp,
  type ClientConfigResult,
  type ClientConfigWritten,
} from '../client-write-support.ts'
import { parseInstalledClients, type InstalledClient } from '../client-installed.ts'
import { PARALLEL_MAX, type JobTrace, type TraceStep } from '../protocol.ts'
import { isSafeConnectorCliPath, isSafeConnectorNodePath } from '../connector-path.ts'

// Separate RPC namespace; this build owns the simulation provider, so only
// one copy of the simulation can run in a given host.
export const bridgePackage = '@personal/harness-bridge'
export const bridgeNamespace = 'harnessBridge'
const namespace = bridgeNamespace

export type {
  ClientConfigAction,
  ClientConfigChange,
  ClientConfigErrorCode,
  ClientConfigNotice,
  ClientConfigOp,
  ClientConfigResult,
  ClientConfigWritten,
} from '../client-write-support.ts'

export type BridgeAction = PanelAction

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
  /** Owner only: revoke one separately remembered Desktop client, or clear its damaged record. `version` is that of
   * the row the owner clicked: the Host removes that record or, if it has changed since, nothing. */
  | { kind: 'revoke-profile'; profile: string; mode: 'revoke' | 'cleanup'; version: string }
  /** Owner only: give one more Desktop client its own access to this panel's session. Never replaces a record. */
  | { kind: 'enroll-profile'; profile: string; allowSend: boolean }
  /** Owner only: preview, write, update or undo one user-level MCP client config file inside the host. */
  | ClientConfigAction
  /** Owner only: which tools this computer has. Read-only. Sent when the owner opens a card that offers tools, never by a poll. */
  | { kind: 'client-scan' }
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
/** A Desktop client remembered on its own (`--profile`), anywhere on this computer. Never its id, key or file. */
export type RememberedProfileView = {
  profile: string
  /** Tells this record from any other under the same name, for `revoke-profile` to send back. Means nothing else. */
  version: string
  /** Empty when the record is damaged. */
  sessionId: string
  write: boolean
  rememberedAt?: number
  /** The record cannot be read and grants nothing; the owner can clear it. */
  unreadable?: boolean
  /** Whether this tool is connected right now. Absent on a damaged record and on an older host: then nothing is said of it. */
  connected?: boolean
}
/** What a `revoke-profile` leaves behind: whether the grant's own session now waits for the owner to check a task. */
export type RevokedProfileView = { profile: string; sessionId: string; needsReview: boolean | 'unknown' }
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
  meterReasonCode?: 'METER_UNAVAILABLE' | 'AUTH_INVALID' | 'QUOTA_EXHAUSTED' | 'MODEL_NOT_FOUND' | 'UNSUPPORTED_QUOTA_KIND'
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
  connectorCliPath?: string
  connectorNodePath?: string
  connectorTooOld?: true
  simulation?: boolean
  sessionId: string
  available: boolean
  busy: boolean
  model: string
  provider: string
  reason?: string
  enabled: boolean
  alias: string
  /** Named Desktop clients that can connect to this session. T3 retains its own pairing state. */
  profileCount?: number
  otherProfiles?: boolean
  /** Owner's view only: every named Desktop client remembered on this computer. Absent when there is none. */
  rememberedProfiles?: readonly RememberedProfileView[]
  /** Owner's view only: this host can take an `enroll-profile` for this session. An older host never says so. */
  canEnrollProfile?: boolean
  /** Owner's view only: this host can preview/write/undo user-level client configs directly. Absent on older hosts or while connector/Node is not ready. */
  canWriteConfig?: boolean
  /** Only in the reply to a `client-config` action. Contains no user secrets or raw file contents. */
  clientConfig?: ClientConfigResult
  /** Owner's view only: this host can answer a `client-scan`. Absent on older hosts. */
  canScanClients?: boolean
  /** Only in the reply to a `client-scan`, and only when the look succeeded. */
  installedClients?: readonly InstalledClient[]
  /** Only in the reply to a `revoke-profile`, and only when the Host knows. That session is often not this one. */
  revokedProfile?: RevokedProfileView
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
    /** Owner-only review row even when the default T3 listener is off. */
    mainReview?: true
    /** Owner's view only: the separately remembered tool that sent it. Absent on T3's own tasks and on an older host. */
    profile?: string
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
    protocol?: 1
    fixed?: string
    mode: string
    active?: string
    budget?: { active: boolean; available: number }
    meters?: Record<string, unknown>
    /** Optional 0.2.21 C2 list of enabled subscription route IDs (excludes payg/unknown billing). */
    subscriptionRoutes?: string[]
    workRoutesRestricted?: boolean
    availableLines?: number
    /** Optional 0.2.20 / 0.6.13 per-account remaining quota & endpoint mapping. */
    accounts?: RouteAccountView[]
    /** Smart Flash 0.6.13+: `false` when official balance never serves T3 tasks. */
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

/** An own data property. An accessor is never evaluated. */
export function ownData(value: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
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

/** The Host's mark on a listed record: opaque, of one fixed shape. */
function isProfileVersion(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{22}$/.test(value)
}

function exactFields(value: Fields, ...allowed: string[]) {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || (key !== 'kind' && !allowed.includes(key))
      || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value')) throw new TypeError('INVALID_PAYLOAD')
  }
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
    case 'client-scan':
      exactFields(value)
      return { kind }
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
    case 'revoke-profile': {
      const profile = field(value, 'profile')
      if (!isProfileName(profile)) throw new TypeError('Harness Bridge requires a valid profile name')
      const mode = field(value, 'mode'), version = field(value, 'version')
      if (mode !== 'revoke' && mode !== 'cleanup') throw new TypeError('Harness Bridge requires a known profile action')
      if (!isProfileVersion(version)) throw new TypeError('Harness Bridge requires the version of the listed profile')
      return { kind, profile, mode, version }
    }
    case 'enroll-profile': {
      const profile = field(value, 'profile')
      if (!isProfileName(profile)) throw new TypeError('Harness Bridge requires a valid profile name')
      return { kind, profile, allowSend: parseFlag(field(value, 'allowSend'), 'allowSend') }
    }
    case 'client-config': {
      exactFields(value, 'op', 'client', 'profile', 'token')
      const op = field(value, 'op')
      if (op !== 'preview' && op !== 'write' && op !== 'undo') {
        throw new TypeError('Harness Bridge requires a known config action')
      }
      const client = field(value, 'client')
      if (typeof client !== 'string' || !Object.hasOwn(MCP_CLIENTS, client)) {
        throw new TypeError('Harness Bridge requires a valid client id')
      }
      const profile = field(value, 'profile')
      if (profile !== undefined && !isDeviceProfileName(profile)) {
        throw new TypeError('Harness Bridge requires a valid profile name')
      }
      const token = field(value, 'token')
      if (op === 'preview') {
        if (token !== undefined) throw new TypeError('Harness Bridge does not accept a token for preview')
      } else if (!isProfileVersion(token)) {
        throw new TypeError('Harness Bridge requires a valid config token')
      }
      return {
        kind,
        op,
        client: client as McpClient,
        ...(profile !== undefined ? { profile } : {}),
        ...(token !== undefined ? { token: token as string } : {}),
      }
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
export function parseView(input: unknown, sessionId: string): BridgeView {
  if (!isFields(input)) throw refuse('Harness Bridge returned no session view')
  let value = input
  if (field(value, 'sessionId') !== sessionId) throw refuse('Harness Bridge returned a view of another session')
  if ('connectorCliPath' in input || 'connectorNodePath' in input || 'connectorTooOld' in input) {
    // Skip untrusted accessors before any spread could evaluate them.
    const kept: Record<string, unknown> = Object.fromEntries(Object.keys(input).filter(key => key !== 'connectorTooOld' && key !== 'connectorNodePath' && key !== 'connectorCliPath')
      .map(key => [key, input[key]]))
    const path = ownData(input, 'connectorCliPath')
    if (isSafeConnectorCliPath(path)) {
      kept.connectorCliPath = path
      const node = ownData(input, 'connectorNodePath')
      if (isSafeConnectorNodePath(node, path)) kept.connectorNodePath = node
    } else if (ownData(input, 'connectorTooOld') === true) kept.connectorTooOld = true
    value = kept
  }
  for (const key of ['available', 'busy', 'enabled', 'connected', 'allowSend']) {
    if (typeof field(value, key) !== 'boolean') throw refuse(`Harness Bridge view has no boolean ${key}`)
  }
  for (const key of ['model', 'provider', 'alias']) {
    if (typeof field(value, key) !== 'string') throw refuse(`Harness Bridge view has no string ${key}`)
  }
  const jobs = field(value, 'jobs')
  if (!Array.isArray(jobs)) throw refuse('Harness Bridge view has no job list')
  if ('profileCount' in value && !count(field(value, 'profileCount'))) throw refuse('Invalid Desktop profile count')
  for (const key of ['otherProfiles', 'canEnrollProfile', 'canWriteConfig', 'canScanClients']) {
    if (key in value && typeof field(value, key) !== 'boolean') throw refuse('Invalid Desktop profile flag')
  }
  // Never left out: a hidden grant would read as a revoked one.
  if ('rememberedProfiles' in value) {
    const rememberedProfiles = projectProfiles(field(value, 'rememberedProfiles'))
    if (!rememberedProfiles) throw refuse('Invalid remembered Desktop profiles')
    value = { ...value, rememberedProfiles }
  }
  if ('revokedProfile' in value) {
    const { revokedProfile: _, ...rest } = value
    const revokedProfile = projectRevoked(field(value, 'revokedProfile'))
    value = revokedProfile ? { ...rest, revokedProfile } : rest
  }
  if ('clientConfig' in value) {
    const { clientConfig: _, ...rest } = value
    const clientConfig = projectClientConfig(field(value, 'clientConfig'))
    value = clientConfig ? { ...rest, clientConfig } : rest
  }
  if ('installedClients' in value) {
    const { installedClients: _, ...rest } = value
    const installedClients = parseInstalledClients(field(value, 'installedClients'))
    value = installedClients ? { ...rest, installedClients } : rest
  }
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
  const dropProfile = (job: unknown) => isFields(job) && 'profile' in job && !isProfileName(field(job, 'profile'))
  const malformed = (job: unknown) => dropTrace(job) || dropSession(job) || dropPosition(job) || dropReviewed(job) || dropStarted(job) || dropProfile(job)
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
      if (dropProfile(job)) delete rest.profile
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

/** New rows holding only the fields named here; undefined when any row is malformed. */
function projectProfiles(value: unknown): RememberedProfileView[] | undefined {
  if (!Array.isArray(value)) return
  const rows = new Map<string, RememberedProfileView>()
  for (const row of value) {
    // A row that carries a secret is a Host fault, not just one field too many.
    if (!isFields(row) || Object.hasOwn(row, 'key') || Object.hasOwn(row, 'id')) return
    const profile = field(row, 'profile'), version = field(row, 'version'), sessionId = field(row, 'sessionId')
    const write = field(row, 'write'), rememberedAt = field(row, 'rememberedAt'), unreadable = field(row, 'unreadable')
    const connected = field(row, 'connected')
    if (!isProfileName(profile) || rows.has(profile) || !isProfileVersion(version) || typeof sessionId !== 'string'
      || typeof write !== 'boolean') return
    if (rememberedAt !== undefined && (typeof rememberedAt !== 'number' || !Number.isFinite(rememberedAt) || rememberedAt <= 0)) return
    if (unreadable !== undefined && typeof unreadable !== 'boolean') return
    if (connected !== undefined && typeof connected !== 'boolean') return
    rows.set(profile, { profile, version, sessionId, write,
      ...(rememberedAt !== undefined && { rememberedAt }), ...(unreadable !== undefined && { unreadable }),
      ...(connected !== undefined && { connected }) })
  }
  return [...rows.values()]
}

/** Only informs: undefined when malformed, which the panel reads as not known. */
function projectRevoked(value: unknown): RevokedProfileView | undefined {
  if (!isFields(value)) return
  const profile = field(value, 'profile'), sessionId = field(value, 'sessionId'), needsReview = field(value, 'needsReview')
  if (isProfileName(profile) && isSessionId(sessionId) && (typeof needsReview === 'boolean' || needsReview === 'unknown')) {
    return { profile, sessionId, needsReview }
  }
}

function projectConfigNotices(value: unknown): readonly ClientConfigNotice[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return undefined
  const out: ClientConfigNotice[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !CLIENT_CONFIG_NOTICES.has(item)) return undefined
    out.push(item as ClientConfigNotice)
  }
  return out.length ? out : undefined
}

function projectConfigChange(value: unknown): ClientConfigChange | undefined {
  if (!isFields(value)) return undefined
  const previousEntry = field(value, 'previousEntry'), nextEntry = field(value, 'nextEntry')
  if (typeof previousEntry !== 'string' || typeof nextEntry !== 'string') return undefined
  const previousNode = field(value, 'previousNode'), nextNode = field(value, 'nextNode')
  const previousDshHome = field(value, 'previousDshHome'), nextDshHome = field(value, 'nextDshHome')
  if ((previousNode !== undefined && typeof previousNode !== 'string') || (nextNode !== undefined && typeof nextNode !== 'string')) return undefined
  if ((previousDshHome !== undefined && typeof previousDshHome !== 'string') || (nextDshHome !== undefined && typeof nextDshHome !== 'string')) return undefined
  const limit = field(value, 'limit')
  if (limit !== undefined && (typeof limit !== 'string' || !/^\w+(?: =|:) \d{3,6}$/.test(limit))) return undefined
  const previousProfile = field(value, 'previousProfile')
  if (previousProfile !== undefined && (typeof previousProfile !== 'string' || !Object.hasOwn(MCP_CLIENTS, previousProfile))) return undefined
  return {
    previousEntry, nextEntry,
    ...(previousNode !== undefined && nextNode !== undefined ? { previousNode, nextNode } : {}),
    ...(previousDshHome !== undefined && nextDshHome !== undefined ? { previousDshHome, nextDshHome } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(previousProfile !== undefined ? { previousProfile: previousProfile as McpClient } : {}),
  }
}

function projectWrittenFile(value: unknown): ClientConfigWritten | undefined {
  if (!isFields(value)) return undefined
  const mode = field(value, 'mode'), path = field(value, 'path'), backup = field(value, 'backup'), undoToken = field(value, 'undoToken')
  if ((mode !== 'add' && mode !== 'update') || typeof path !== 'string' || !path || !isProfileVersion(undoToken)) return undefined
  if (backup !== undefined && (typeof backup !== 'string' || !backup)) return undefined
  return { mode, path, ...(backup ? { backup } : {}), undoToken }
}

function projectClientConfig(value: unknown): ClientConfigResult | undefined {
  if (!isFields(value)) return undefined
  const status = field(value, 'status'), client = field(value, 'client'), profile = field(value, 'profile')
  if (typeof client !== 'string' || !Object.hasOwn(MCP_CLIENTS, client)) return undefined
  if (profile !== undefined && !isDeviceProfileName(profile)) return undefined
  const rawWritten = field(value, 'alsoWritten')
  if (rawWritten !== undefined && !Array.isArray(rawWritten)) return undefined
  const alsoWritten = rawWritten?.map(projectWrittenFile).filter(file => file !== undefined)
  if (alsoWritten?.length !== rawWritten?.length) return undefined
  const base = { client: client as McpClient, ...(profile !== undefined ? { profile } : {}), ...(alsoWritten ? { alsoWritten } : {}) }
  const rawNotices = field(value, 'notices')
  const notices = rawNotices === undefined ? undefined : projectConfigNotices(rawNotices)
  if (rawNotices !== undefined && notices === undefined) return undefined

  if (status === 'preview') {
    const mode = field(value, 'mode'), path = field(value, 'path'), fileExists = field(value, 'fileExists')
    const snippet = field(value, 'snippet'), token = field(value, 'token'), rawChange = field(value, 'change')
    if ((mode !== 'add' && mode !== 'update') || typeof path !== 'string' || !path || typeof fileExists !== 'boolean'
      || typeof snippet !== 'string' || !isProfileVersion(token)) return undefined
    const change = rawChange === undefined ? undefined : projectConfigChange(rawChange)
    if (rawChange !== undefined && change === undefined) return undefined
    return { status, ...base, mode, path, fileExists, snippet, token, ...(change ? { change } : {}), ...(notices ? { notices } : {}) }
  }
  if (status === 'already-configured') {
    const path = field(value, 'path'), by = field(value, 'by')
    if (typeof path !== 'string' || !path) return undefined
    if (by !== undefined && (typeof by !== 'string' || !Object.hasOwn(MCP_CLIENTS, by))) return undefined
    return { status, ...base, path, ...(by ? { by: by as McpClient } : {}), ...(notices ? { notices } : {}) }
  }
  if (status === 'written') {
    const file = projectWrittenFile(value)
    return file && { status, ...base, ...file, ...(notices ? { notices } : {}) }
  }
  if (status === 'undone') {
    const mode = field(value, 'mode'), path = field(value, 'path'), backup = field(value, 'backup'), removedFile = field(value, 'removedFile')
    if ((mode !== 'add' && mode !== 'update') || typeof path !== 'string' || !path) return undefined
    if (backup !== undefined && (typeof backup !== 'string' || !backup)) return undefined
    if (removedFile !== undefined && typeof removedFile !== 'boolean') return undefined
    return { status, ...base, mode, path, ...(backup ? { backup } : {}), ...(removedFile !== undefined ? { removedFile } : {}) }
  }
  if (status === 'refused') {
    const op = field(value, 'op'), code = field(value, 'code'), by = field(value, 'by'), path = field(value, 'path')
    if ((op !== 'preview' && op !== 'write' && op !== 'undo') || typeof code !== 'string' || !CLIENT_CONFIG_ERROR_CODES.has(code)) return undefined
    if (by !== undefined && (typeof by !== 'string' || !by)) return undefined
    if (path !== undefined && (typeof path !== 'string' || !path)) return undefined
    return { status, ...base, op, code: code as ClientConfigErrorCode, ...(by ? { by } : {}), ...(path ? { path } : {}) }
  }
  return undefined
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
// Legacy hosts may reject a key outside their service namespace.
function mountedRemote(ctx: ClientContext): BridgeRemoteHandle | undefined {
  try {
    const current = ctx.get(remoteServiceV4)
    if (current != null) return current
  } catch { /* try the original name */ }
  return ctx.get(remoteService)
}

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
