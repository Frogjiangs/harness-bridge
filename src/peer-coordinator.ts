/**
 * Layer 3 (v0.6.0) · `peer-v1` bidirectional peer coordinator.
 *
 * 100% host-agnostic: zero host-package imports, zero network sockets, zero host session leakage.
 * Uses built-in `node:sqlite` (`DatabaseSync`) for ACID `(grantScope, edgeId)` deduplication,
 * persisted early-cancel tombstones, and monotonic revocation generations across restarts/reconnects.
 *
 * Enforced protocol invariants (Section 5 Constraints 1-3):
 * 1. Incoming envelopes are validated (loop check BEFORE hop limit, anti-spoofing, deadline) before
 *    any ledger write, slot acquisition, or executor invocation.
 * 2. `(grantScope, edgeId)` deduplication, early-cancel tombstones & payload-conflict detection run
 *    inside `BEGIN IMMEDIATE` transactions. Outbound edges are persisted BEFORE calling the remote
 *    transport; receipt loss never reclassifies a sent edge as unsent, and terminal/cancelling/uncertain
 *    edges are never redispatched.
 * 3. Inbound jobs are strictly leaves (`maxHops: 1`): a job received from a peer is never passed on.
 * 4. Revocation in either direction persists invalidated generations locally FIRST in a
 *    single atomic transaction (blocking new dispatches and late result bodies immediately), then
 *    cascade edge stops over the control channel. If the peer is disconnected or fails to confirm
 *    stop within the deadline, the edge is strictly marked `uncertain` — never falsely `stopped`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import {
  ABSOLUTE_MAX_HOPS,
  DEFAULT_MAX_HOPS,
  PeerEnvelopeError,
  createInitialEnvelope,
  isValidPeerId,
  validateIncomingEnvelope,
  type PeerEnvelope,
} from './peer-envelope.ts'
import { DESKTOP_TEXT_MAX, TERMINAL, type TaskState } from './protocol.ts'

export type PeerGrantDirection = 'inbound' | 'outbound'
export type InboundEdgeState = TaskState
export type OutboundEdgeState = 'dispatched' | 'accepted' | TaskState
export type StopConfirmationStatus = 'stopped' | 'already_terminal' | 'uncertain'

export interface PeerGrantConfig {
  readonly grantId: string
  readonly direction: PeerGrantDirection
  readonly peerInstanceId: string
  readonly generation: number
  /** Defaults to `1` (strict leaf). */
  readonly maxHops?: number
  /** Approved workspace refs, or `'*'` to permit any valid opaque `workspaceRef`. */
  readonly workspaceRefs?: readonly string[] | '*'
}

export interface PeerGrantRecord {
  readonly grantId: string
  readonly direction: PeerGrantDirection
  readonly peerInstanceId: string
  readonly activeGeneration: number
  readonly revokedThroughGeneration: number
  readonly maxHops: number
  readonly workspaceRefs: readonly string[] | '*'
  readonly updatedAt: number
}

export interface PeerDispatchRequest {
  readonly envelope: PeerEnvelope
  readonly text: string
}

export interface PeerReceipt {
  readonly edgeId: string
  readonly remoteJobId: string
  readonly state: InboundEdgeState
  readonly acceptedAt: number
  readonly resultText?: string
  readonly errorCode?: string
}

export type PeerDispatchResponse =
  | { readonly ok: true; readonly deduplicated: boolean; readonly receipt: PeerReceipt }
  | { readonly ok: false; readonly code: string; readonly message: string }

export interface PeerStopEdgeRequest {
  readonly grantId: string
  readonly generation: number
  readonly edgeId: string
  readonly reason: 'cancelled' | 'revoked'
  readonly timeoutMs?: number
}

export interface PeerStopEdgeResponse {
  readonly edgeId: string
  readonly confirmed: boolean
  readonly state: InboundEdgeState
  readonly code?: string
}

export interface PeerRevokeNotice {
  readonly grantId: string
  readonly revokedThroughGeneration: number
  readonly edgeIds: readonly string[]
  readonly timeoutMs?: number
}

export interface PeerRevokeAck {
  readonly grantId: string
  readonly revokedThroughGeneration: number
  readonly persisted: boolean
  readonly code?: string
  readonly edgeResults: Readonly<Record<string, PeerStopEdgeResponse>>
}

export interface PeerEdgeResultNotice {
  readonly grantId: string
  readonly generation: number
  readonly edgeId: string
  readonly remoteJobId: string
  readonly state: 'completed' | 'failed' | 'cancelled' | 'uncertain'
  readonly resultText?: string
  readonly errorCode?: string
}

export interface PeerEdgeResultAck {
  readonly accepted: boolean
  readonly code?: string
}

export interface PeerRemoteRevokedNotice {
  readonly grantId: string
  readonly revokedThroughGeneration: number
  readonly edgeResults: Readonly<Record<string, PeerStopEdgeResponse>>
}

export interface PeerRemoteRevokedAck {
  readonly acknowledged: boolean
  readonly persisted?: boolean
  readonly grantId?: string
  readonly revokedThroughGeneration?: number
  readonly code?: string
}

export interface PeerQueryEdgeRequest {
  readonly grantId: string
  readonly generation: number
  readonly edgeId: string
}

export interface PeerQueryEdgeResponse {
  readonly found: boolean
  readonly edgeId: string
  readonly remoteJobId?: string
  readonly state: InboundEdgeState
  readonly confirmed: boolean
  readonly resultText?: string
  readonly errorCode?: string
  readonly code?: string
}

/** A completed reply can supply the first job id after receipt loss, but never replace one. */
export function matchesQueryJob(reply: PeerQueryEdgeResponse, boundJobId?: string): boolean {
  if (reply.resultText !== undefined) {
    return reply.found && reply.confirmed && reply.state === 'completed' &&
      typeof reply.resultText === 'string' && isValidPeerId(reply.remoteJobId) &&
      (boundJobId === undefined || reply.remoteJobId === boundJobId)
  }
  return reply.remoteJobId === undefined ||
    (isValidPeerId(reply.remoteJobId) && (boundJobId === undefined || boundJobId === reply.remoteJobId))
}

export interface PeerTransport {
  sendDispatch(peerInstanceId: string, request: PeerDispatchRequest): Promise<PeerDispatchResponse>
  sendStopEdge(peerInstanceId: string, request: PeerStopEdgeRequest): Promise<PeerStopEdgeResponse>
  sendRevokeGrant(peerInstanceId: string, request: PeerRevokeNotice): Promise<PeerRevokeAck>
  sendEdgeResult(
    peerInstanceId: string,
    notice: PeerEdgeResultNotice,
    signal?: AbortSignal,
  ): Promise<PeerEdgeResultAck>
  sendRemoteRevoked(peerInstanceId: string, notice: PeerRemoteRevokedNotice): Promise<PeerRemoteRevokedAck>
  sendQueryEdge?(peerInstanceId: string, request: PeerQueryEdgeRequest): Promise<PeerQueryEdgeResponse>
}

export interface InboundExecutionContext {
  readonly localJobId: string
  readonly envelope: PeerEnvelope
  readonly text: string
  readonly signal: AbortSignal
}

export type InboundExecutor = (ctx: InboundExecutionContext) => Promise<
  | { readonly text: string; readonly state?: never }
  | { readonly state: 'cancelled' | 'uncertain'; readonly errorCode?: string }
>

export interface InboundEdgeRecord {
  readonly grantScope: string
  readonly edgeId: string
  readonly localJobId: string
  readonly originId: string
  readonly rootJobId: string
  readonly parentJobId: string
  readonly peerInstanceId: string
  readonly grantId: string
  readonly generation: number
  readonly workspaceRef: string
  readonly trace: readonly string[]
  readonly hop: number
  readonly maxHops: number
  readonly effectiveMaxHops: number
  readonly deadline: number
  readonly state: InboundEdgeState
  readonly resultText?: string
  readonly errorCode?: string
  readonly createdAt: number
  readonly updatedAt: number
}

export interface OutboundEdgeRecord {
  readonly grantScope: string
  readonly edgeId: string
  readonly localParentJobId: string
  readonly rootJobId: string
  readonly peerInstanceId: string
  readonly grantId: string
  readonly generation: number
  readonly workspaceRef: string
  readonly maxHops: number
  readonly deadline: number
  readonly remoteJobId?: string
  readonly state: OutboundEdgeState
  readonly resultText?: string
  readonly errorCode?: string
  /** Either side's revocation forbids automatic redispatch elsewhere. */
  readonly redispatchAllowed: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

export interface StopEdgeOutcome {
  readonly edgeId: string
  readonly status: StopConfirmationStatus
  readonly state: OutboundEdgeState
  readonly confirmed: boolean
  readonly errorCode?: string
}

export interface RevokeGrantOutcome {
  readonly grantId: string
  readonly direction: PeerGrantDirection
  readonly revokedThroughGeneration: number
  readonly localPersisted: true
  readonly peerNotified: boolean
  readonly edgeOutcomes: readonly StopEdgeOutcome[]
  readonly uncertainEdgeIds: readonly string[]
}

export interface PeerDisconnectOutcome {
  readonly peerInstanceId: string
  readonly inboundStoppedEdgeIds: readonly string[]
  readonly inboundUncertainEdgeIds: readonly string[]
  readonly outboundOutcomes: readonly StopEdgeOutcome[]
  readonly outboundUncertainEdgeIds: readonly string[]
}

export interface PeerReconnectOutcome {
  readonly peerInstanceId: string
  readonly reconciledEdges: readonly OutboundEdgeRecord[]
}

export interface DispatchToPeerParams {
  readonly peerInstanceId: string
  readonly grantId: string
  readonly rootJobId: string
  readonly localParentJobId?: string
  readonly edgeId: string
  readonly workspaceRef: string
  readonly text: string
  readonly deadline?: number
  readonly maxHops?: number
  readonly generation?: number
}

export type DispatchToPeerResult =
  | {
      readonly ok: true
      readonly deduplicated: boolean
      readonly edgeId: string
      readonly remoteJobId: string
      readonly receipt: PeerReceipt
    }
  | {
      readonly ok: false
      readonly code: string
      readonly message: string
      readonly edgeId: string
      readonly receiptLost?: boolean
    }

export interface PeerCoordinatorStats {
  readonly activeSlots: number
  readonly maxSlots: number
  readonly peakActiveSlots: number
  readonly queuedInbound: number
  readonly inboundSlotAcquisitions: number
  readonly executorInvocations: number
}

/** Default bounded retry backoff schedule (ms) for transient `sendEdgeResult` failures (3 retries, 1450ms backoff total). */
export const DEFAULT_RESULT_RETRY_DELAYS_MS: readonly number[] = Object.freeze([150, 400, 900])

const MAX_RESULT_RETRY_COUNT = 8
const MAX_RESULT_RETRY_DELAY_MS = 60_000

export interface PeerCoordinatorOptions {
  readonly instanceId: string
  readonly transport: PeerTransport
  readonly executor: InboundExecutor
  /** SQLite file path or `':memory:'` (default `':memory:'`). */
  readonly dbPath?: string
  /** Local concurrent execution slots (default `1`). */
  readonly maxSlots?: number
  /** Max queued inbound edges waiting for a free local slot (default `64`). */
  readonly maxInboundQueued?: number
  /** Default local max hops when validating envelopes (default `1`, strict leaf). */
  readonly defaultLocalMaxHops?: number
  /** Default timeout waiting for peer or local stop confirmation before marking `uncertain` (default `5000` ms). */
  readonly stopTimeoutMs?: number
  /** Upper bound waiting for `transport.sendDispatch` receipt before returning `DISPATCH_TIMEOUT` (default `stopTimeoutMs`). */
  readonly dispatchTimeoutMs?: number
  /** Default deadline window for newly created outbound envelopes (default `60000` ms). */
  readonly defaultDeadlineMs?: number
  /** Injectable monotonic/epoch clock in ms (default `Date.now`). */
  readonly now?: () => number
  /** Bounded backoff delays (ms) for retrying transient `sendEdgeResult` failures (default `[150, 400, 900]`). Pass `[]` to disable. */
  readonly resultRetryDelaysMs?: readonly number[]
  /** Optional external AbortSignal that immediately cancels any in-flight `sendEdgeResult` retries. */
  readonly resultRetrySignal?: AbortSignal
}

export class PeerCoordinatorError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'PeerCoordinatorError'
    this.code = code
  }
}

/** Unambiguous tuple-encoded inbound grant scope (prevents `(a:b, c)` vs `(a, b:c)` collisions). */
export function inboundGrantScope(peerInstanceId: string, grantId: string): string {
  return JSON.stringify(['in', peerInstanceId, grantId])
}

/** Unambiguous tuple-encoded outbound grant scope (prevents `(a:b, c)` vs `(a, b:c)` collisions). */
export function outboundGrantScope(peerInstanceId: string, grantId: string): string {
  return JSON.stringify(['out', peerInstanceId, grantId])
}

/** Domain-separated payload digest used to detect `(grantScope, edgeId)` conflicts without storing raw prompts. */
export function computeEdgePayloadHash(input: {
  readonly originId: string
  readonly rootJobId: string
  readonly parentJobId: string
  readonly grantId: string
  readonly generation: number
  readonly workspaceRef: string
  readonly text: string
}): string {
  return createHash('sha256')
    .update('peer-v1|edge-payload|')
    .update(
      JSON.stringify([
        input.originId,
        input.rootJobId,
        input.parentJobId,
        input.grantId,
        input.generation,
        input.workspaceRef,
        input.text,
      ]),
    )
    .digest('hex')
}

interface QueuedInboundItem {
  readonly grantScope: string
  readonly edgeId: string
  readonly localJobId: string
  readonly envelope: PeerEnvelope
  readonly text: string
}

interface RunningInboundEntry {
  readonly grantScope: string
  readonly edgeId: string
  readonly localJobId: string
  readonly grantId: string
  readonly generation: number
  readonly peerInstanceId: string
  readonly abort: AbortController
  readonly settled: Promise<void>
  readonly resolveSettled: () => void
  settlementFailed: boolean
}

interface WaiterEntry {
  readonly resolve: (record: OutboundEdgeRecord) => void
  readonly reject: (err: Error) => void
  readonly timer?: ReturnType<typeof setTimeout>
}

interface ActiveResultRetry {
  readonly peerInstanceId: string
  readonly grantId: string
  readonly generation: number
  readonly edgeId: string
  readonly abort: AbortController
  timer?: ReturnType<typeof setTimeout>
}

interface DispatchFlight {
  readonly result: Promise<DispatchToPeerResult>
  timedOut?: boolean
}

interface OutboundFreezeSnapshot {
  readonly direction: 'outbound'
  readonly grantId: string
  readonly peerInstanceId: string
  readonly grantScope: string
  readonly revokedThrough: number
  readonly activeEdgeIds: readonly string[]
}

interface InboundFreezeSnapshot {
  readonly direction: 'inbound'
  readonly grantId: string
  readonly peerInstanceId: string
  readonly grantScope: string
  readonly revokedThrough: number
  readonly queuedEdgeIds: readonly string[]
  readonly runningEdgeIds: readonly string[]
}

type GenerationStopConstraint =
  | { readonly kind: 'exact'; readonly generation: number }
  | { readonly kind: 'through'; readonly maxGeneration: number }

type Row = Record<string, SQLOutputValue>

const OUTBOUND_TERMINAL: ReadonlySet<OutboundEdgeState> = new Set([
  'completed',
  'failed',
  'cancelled',
  'uncertain',
])

function isInboundTerminal(state: InboundEdgeState): boolean {
  return TERMINAL.has(state)
}

function isOutboundTerminal(state: OutboundEdgeState): boolean {
  return OUTBOUND_TERMINAL.has(state)
}

function isVerifiedOutboundTerminal(state: OutboundEdgeState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled'
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isValidTaskText(text: unknown): text is string {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= DESKTOP_TEXT_MAX
}

function edgeMapKey(grantScope: string, edgeId: string): string {
  return JSON.stringify([grantScope, edgeId])
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  if (abortSignal?.aborted) {
    return Promise.resolve({ timedOut: true as const })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  return Promise.race([
    promise.then((value) => ({ timedOut: false as const, value })),
    new Promise<{ readonly timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true as const }), Math.max(1, timeoutMs))
      if (abortSignal) {
        onAbort = () => resolve({ timedOut: true as const })
        abortSignal.addEventListener('abort', onAbort, { once: true })
      }
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
    if (abortSignal && onAbort) abortSignal.removeEventListener('abort', onAbort)
  })
}

function parseWorkspaceRefs(raw: string): readonly string[] | '*' {
  if (raw === '*') return '*'
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) return Object.freeze([])
  return Object.freeze(parsed.filter((v): v is string => typeof v === 'string'))
}

function workspaceRefsEqual(a: readonly string[] | '*', b: readonly string[] | '*'): boolean {
  if (a === '*' || b === '*') return a === b
  const sa = [...new Set(a)].sort()
  const sb = [...new Set(b)].sort()
  if (sa.length !== sb.length) return false
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] !== sb[i]) return false
  }
  return true
}

function workspaceAllowed(allowed: readonly string[] | '*', workspaceRef: string): boolean {
  return allowed === '*' || allowed.includes(workspaceRef)
}

function toSafeErrorCode(err: unknown, fallback: string): string {
  const code = (err as { code?: unknown } | null | undefined)?.code
  if (typeof code === 'string' && /^[A-Z0-9_]{2,64}$/.test(code)) return code
  if (err instanceof Error && /^[A-Z0-9_]{2,64}$/.test(err.message)) return err.message
  return fallback
}

const PAIR_REVOKED_RESULT_ERROR_CODES: ReadonlySet<string> = new Set([
  'PAIR_REVOKED',
  'PAIR_EXPIRED',
  'E_LINK_REVOKED',
  'UNPAIRED_PEER',
  'UNPAIRED',
])

const GRANT_REVOKED_RESULT_ERROR_CODES: ReadonlySet<string> = new Set([
  'GRANT_REVOKED',
  'PEER_GRANT_REVOKED',
  'GRANT_UNAUTHORIZED',
  'GENERATION_MISMATCH',
  'WORKSPACE_FORBIDDEN',
])

const NON_TRANSIENT_RESULT_ERROR_CODES: ReadonlySet<string> = new Set([
  ...PAIR_REVOKED_RESULT_ERROR_CODES,
  ...GRANT_REVOKED_RESULT_ERROR_CODES,
  'E_LINK_REJECTED',
  'COORDINATOR_CLOSED',
  'PEER_CLOSED',
  'E_LINK_CANCELLED',
  'RESULT_RETRY_CANCELLED',
  'ABORT_ERR',
  'INVALID_RESULT_NOTICE',
  'INVALID_PEER_FRAME',
  'INVALID_PEER_METHOD',
  'INVALID_PEER_REQUEST',
  'INVALID_PEER_REPLY',
  'INVALID_PAYLOAD',
  'INVALID_ENVELOPE',
  'INVALID_STOP_REQUEST',
  'REMOTE_JOB_ID_MISMATCH',
  'EDGE_ALREADY_ENDED',
  'UNKNOWN_EDGE',
  'E_LINK_PROTOCOL',
  'E_LINK_FRAME',
  'E_LINK_OPTIONS',
  'E_LINK_NAME',
  'E_LINK_REMOTE',
])

function extractResultErrorCodes(err: unknown, depth = 0): string[] {
  if (err === null || err === undefined || depth > 2) return []
  const out: string[] = []
  if (typeof err === 'string') {
    const trimmed = err.trim()
    if (/^[A-Z][A-Z0-9_]{1,63}$/.test(trimmed)) out.push(trimmed)
    return out
  }
  if (typeof err !== 'object') return out
  const rec = err as Record<string, unknown>
  for (const field of ['code', 'remoteCode'] as const) {
    let val: unknown
    try {
      val = rec[field]
    } catch {
      val = undefined
    }
    if (typeof val === 'string' && val.length > 0) out.push(val)
  }
  try {
    if (typeof rec.name === 'string' && rec.name === 'AbortError') out.push('ABORT_ERR')
  } catch {
    /* ignore hostile getter */
  }
  try {
    if (typeof rec.reason === 'string') {
      if (rec.reason === 'revoked' || rec.reason === 'expired') out.push('E_LINK_REVOKED')
      else if (rec.reason === 'rejected') out.push('E_LINK_REJECTED')
      else if (rec.reason === 'closed-locally') out.push('PEER_CLOSED')
    }
  } catch {
    /* ignore hostile getter */
  }
  try {
    if (typeof rec.message === 'string') {
      const trimmed = rec.message.trim()
      if (/^[A-Z][A-Z0-9_]{1,63}$/.test(trimmed)) {
        out.push(trimmed)
      } else {
        for (const m of trimmed.matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) {
          if (m[1]) out.push(m[1])
        }
      }
    }
  } catch {
    /* ignore hostile getter */
  }
  try {
    if ('cause' in rec && rec.cause !== undefined && rec.cause !== err) {
      out.push(...extractResultErrorCodes(rec.cause, depth + 1))
    }
  } catch {
    /* ignore hostile getter */
  }
  return out
}

type ResultPushErrorKind = 'pair_revoked' | 'grant_revoked' | 'non_transient' | 'transient'

function classifyResultPushError(err: unknown): ResultPushErrorKind {
  const codes = extractResultErrorCodes(err)
  if (codes.some((c) => PAIR_REVOKED_RESULT_ERROR_CODES.has(c))) return 'pair_revoked'
  if (codes.some((c) => GRANT_REVOKED_RESULT_ERROR_CODES.has(c))) return 'grant_revoked'
  if (codes.some((c) => NON_TRANSIENT_RESULT_ERROR_CODES.has(c))) return 'non_transient'
  return 'transient'
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ readonly aborted: false; readonly value: T } | { readonly aborted: true }> {
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.resolve({ aborted: true as const })
  }
  let onAbort: (() => void) | undefined
  let aborted = false
  return new Promise<{ readonly aborted: false; readonly value: T } | { readonly aborted: true }>((resolve, reject) => {
    onAbort = () => {
      aborted = true
      resolve({ aborted: true as const })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (onAbort) signal.removeEventListener('abort', onAbort)
        if (!aborted) resolve({ aborted: false as const, value })
      },
      (err) => {
        if (onAbort) signal.removeEventListener('abort', onAbort)
        if (!aborted) reject(err)
      },
    )
  })
}

function rowToGrant(row: Row): PeerGrantRecord {
  return Object.freeze({
    grantId: String(row.grant_id),
    direction: row.direction === 'inbound' ? 'inbound' : 'outbound',
    peerInstanceId: String(row.peer_instance_id),
    activeGeneration: Number(row.active_generation),
    revokedThroughGeneration: Number(row.revoked_through_generation),
    maxHops: Number(row.max_hops),
    workspaceRefs: parseWorkspaceRefs(String(row.workspace_refs)),
    updatedAt: Number(row.updated_at),
  })
}

function rowToInbound(row: Row): InboundEdgeRecord {
  const trace = JSON.parse(String(row.trace_json)) as string[]
  return Object.freeze({
    grantScope: String(row.grant_scope),
    edgeId: String(row.edge_id),
    localJobId: String(row.local_job_id),
    originId: String(row.origin_id),
    rootJobId: String(row.root_job_id),
    parentJobId: String(row.parent_job_id),
    peerInstanceId: String(row.peer_instance_id),
    grantId: String(row.grant_id),
    generation: Number(row.generation),
    workspaceRef: String(row.workspace_ref),
    trace: Object.freeze(trace),
    hop: Number(row.hop),
    maxHops: Number(row.max_hops),
    effectiveMaxHops: Number(row.effective_max_hops),
    deadline: Number(row.deadline),
    state: String(row.state) as InboundEdgeState,
    ...(row.result_text !== null && row.result_text !== undefined ? { resultText: String(row.result_text) } : {}),
    ...(row.error_code !== null && row.error_code !== undefined ? { errorCode: String(row.error_code) } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  })
}

function rowToOutbound(row: Row): OutboundEdgeRecord {
  return Object.freeze({
    grantScope: String(row.grant_scope),
    edgeId: String(row.edge_id),
    localParentJobId: String(row.local_parent_job_id),
    rootJobId: String(row.root_job_id),
    peerInstanceId: String(row.peer_instance_id),
    grantId: String(row.grant_id),
    generation: Number(row.generation),
    workspaceRef: String(row.workspace_ref),
    maxHops: Number(row.max_hops ?? 1),
    deadline: Number(row.deadline ?? 0),
    ...(row.remote_job_id !== null && row.remote_job_id !== undefined ? { remoteJobId: String(row.remote_job_id) } : {}),
    state: String(row.state) as OutboundEdgeState,
    ...(row.result_text !== null && row.result_text !== undefined ? { resultText: String(row.result_text) } : {}),
    ...(row.error_code !== null && row.error_code !== undefined ? { errorCode: String(row.error_code) } : {}),
    redispatchAllowed: Number(row.redispatch_allowed) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  })
}

function rowToReceipt(row: Row, includeBody = false): PeerReceipt {
  const state = String(row.state) as InboundEdgeState
  return Object.freeze({
    edgeId: String(row.edge_id),
    remoteJobId: String(row.local_job_id),
    state,
    acceptedAt: Number(row.created_at),
    ...(includeBody && state === 'completed' && row.result_text !== null && row.result_text !== undefined
      ? { resultText: String(row.result_text) }
      : {}),
    ...(row.error_code !== null && row.error_code !== undefined ? { errorCode: String(row.error_code) } : {}),
  })
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;

    CREATE TABLE IF NOT EXISTS peer_grants (
      grant_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
      peer_instance_id TEXT NOT NULL,
      active_generation INTEGER NOT NULL,
      revoked_through_generation INTEGER NOT NULL DEFAULT 0,
      max_hops INTEGER NOT NULL DEFAULT 1,
      workspace_refs TEXT NOT NULL DEFAULT '*',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (grant_id, direction)
    );

    CREATE TABLE IF NOT EXISTS inbound_edges (
      grant_scope TEXT NOT NULL,
      edge_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      local_job_id TEXT NOT NULL UNIQUE,
      origin_id TEXT NOT NULL,
      root_job_id TEXT NOT NULL,
      parent_job_id TEXT NOT NULL,
      peer_instance_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      workspace_ref TEXT NOT NULL,
      trace_json TEXT NOT NULL,
      hop INTEGER NOT NULL,
      max_hops INTEGER NOT NULL,
      effective_max_hops INTEGER NOT NULL,
      deadline INTEGER NOT NULL,
      state TEXT NOT NULL,
      result_text TEXT,
      error_code TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (grant_scope, edge_id)
    );

    CREATE TABLE IF NOT EXISTS outbound_edges (
      grant_scope TEXT NOT NULL,
      edge_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      local_parent_job_id TEXT NOT NULL,
      root_job_id TEXT NOT NULL,
      peer_instance_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      workspace_ref TEXT NOT NULL,
      origin_id TEXT NOT NULL DEFAULT '',
      trace_json TEXT NOT NULL DEFAULT '[]',
      hop INTEGER NOT NULL DEFAULT 1,
      max_hops INTEGER NOT NULL DEFAULT 1,
      deadline INTEGER NOT NULL DEFAULT 0,
      remote_job_id TEXT,
      state TEXT NOT NULL,
      result_text TEXT,
      error_code TEXT,
      redispatch_allowed INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (grant_scope, edge_id)
    );

    CREATE TABLE IF NOT EXISTS inbound_cancel_tombstones (
      grant_scope TEXT NOT NULL,
      generation INTEGER NOT NULL,
      edge_id TEXT NOT NULL,
      peer_instance_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      reason_code TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (grant_scope, generation, edge_id)
    );
  `)

  // Additive column migration for databases created before outbound budget columns existed.
  const outCols = new Set(
    (db.prepare('PRAGMA table_info(outbound_edges)').all() as Row[]).map((r) => String(r.name)),
  )
  const addIfMissing: ReadonlyArray<readonly [string, string]> = [
    ['origin_id', "TEXT NOT NULL DEFAULT ''"],
    ['trace_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['hop', 'INTEGER NOT NULL DEFAULT 1'],
    ['max_hops', 'INTEGER NOT NULL DEFAULT 1'],
    ['deadline', 'INTEGER NOT NULL DEFAULT 0'],
  ]
  for (const [col, def] of addIfMissing) {
    if (!outCols.has(col)) {
      db.exec(`ALTER TABLE outbound_edges ADD COLUMN ${col} ${def}`)
    }
  }

  // Reconstruct canonical unambiguous grant_scope on any legacy colon-delimited records.
  db.exec('BEGIN IMMEDIATE')
  try {
    const legacyInbound = db
      .prepare("SELECT rowid, peer_instance_id, grant_id FROM inbound_edges WHERE grant_scope NOT LIKE '[%'")
      .all() as Row[]
    if (legacyInbound.length > 0) {
      const upd = db.prepare('UPDATE inbound_edges SET grant_scope = ? WHERE rowid = ?')
      for (const r of legacyInbound) {
        upd.run(inboundGrantScope(String(r.peer_instance_id), String(r.grant_id)), Number(r.rowid))
      }
    }
    const legacyOutbound = db
      .prepare("SELECT rowid, peer_instance_id, grant_id FROM outbound_edges WHERE grant_scope NOT LIKE '[%'")
      .all() as Row[]
    if (legacyOutbound.length > 0) {
      const upd = db.prepare('UPDATE outbound_edges SET grant_scope = ? WHERE rowid = ?')
      for (const r of legacyOutbound) {
        upd.run(outboundGrantScope(String(r.peer_instance_id), String(r.grant_id)), Number(r.rowid))
      }
    }
    db.exec('COMMIT')
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* best-effort rollback */
    }
    throw err
  }
}

// Keep the OS lock on a separate SQLite handle so ordinary ledger transactions
// and readers remain independent. The lock survives COMMIT and dies with the
// handle/process. Never unlink the sidecar: contenders must lock the same file.
function claimLedger(db: DatabaseSync): DatabaseSync | undefined {
  const path = db.location()
  if (!path) return undefined // Private in-memory database.
  const owner = new DatabaseSync(realpathSync.native(path) + '.peer-owner')
  try {
    owner.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT')
    return owner
  } catch (error) {
    owner.close()
    if ((error as { errcode?: number }).errcode === 5) {
      throw new PeerCoordinatorError('LEDGER_IN_USE', 'another peer coordinator owns this ledger')
    }
    throw error
  }
}

export class PeerCoordinator {
  readonly instanceId: string
  readonly #transport: PeerTransport
  readonly #executor: InboundExecutor
  readonly #maxSlots: number
  readonly #maxInboundQueued: number
  readonly #defaultLocalMaxHops: number
  readonly #stopTimeoutMs: number
  readonly #dispatchTimeoutMs: number
  readonly #defaultDeadlineMs: number
  readonly #now: () => number
  readonly #resultRetryDelaysMs: readonly number[]
  readonly #resultRetrySignal?: AbortSignal
  readonly #onResultRetryAbort?: () => void
  readonly #closeAbort = new AbortController()
  #db: DatabaseSync | null
  readonly #ledgerOwner?: DatabaseSync

  #activeSlots = 0
  #peakActiveSlots = 0
  #inboundSlotAcquisitions = 0
  #executorInvocations = 0
  #pumpScheduled = false
  #closed = false

  readonly #inboundQueue: QueuedInboundItem[] = []
  readonly #runningInbound = new Map<string, RunningInboundEntry>()
  readonly #stoppingInbound = new Map<string, Promise<PeerStopEdgeResponse>>()
  readonly #outboundWaiters = new Map<string, Set<WaiterEntry>>()
  readonly #outboundDeadlineTimers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #activeResultRetries = new Set<ActiveResultRetry>()
  readonly #dispatching = new Map<string, DispatchFlight>()
  readonly #peerLinks = new Map<string, 'disconnected' | Promise<PeerReconnectOutcome>>()

  constructor(options: PeerCoordinatorOptions) {
    if (!isValidPeerId(options.instanceId)) {
      throw new PeerCoordinatorError('INVALID_INSTANCE_ID', 'instanceId must be a valid peer-v1 identifier')
    }
    const maxSlots = options.maxSlots ?? 1
    const maxInboundQueued = options.maxInboundQueued ?? 64
    const defaultLocalMaxHops = options.defaultLocalMaxHops ?? DEFAULT_MAX_HOPS
    const stopTimeoutMs = options.stopTimeoutMs ?? 5_000
    const dispatchTimeoutMs = options.dispatchTimeoutMs ?? stopTimeoutMs
    const defaultDeadlineMs = options.defaultDeadlineMs ?? 60_000
    const resultRetryDelaysMs = options.resultRetryDelaysMs ?? DEFAULT_RESULT_RETRY_DELAYS_MS
    if (!Number.isSafeInteger(maxSlots) || maxSlots < 1) {
      throw new PeerCoordinatorError('INVALID_OPTIONS', 'maxSlots must be a positive integer')
    }
    if (!Number.isSafeInteger(maxInboundQueued) || maxInboundQueued < 0) {
      throw new PeerCoordinatorError('INVALID_OPTIONS', 'maxInboundQueued must be a non-negative integer')
    }
    if (!Number.isSafeInteger(defaultLocalMaxHops) || defaultLocalMaxHops < 1 || defaultLocalMaxHops > ABSOLUTE_MAX_HOPS) {
      throw new PeerCoordinatorError('INVALID_OPTIONS', 'defaultLocalMaxHops must be between 1 and 16')
    }
    if (!Number.isSafeInteger(stopTimeoutMs) || stopTimeoutMs < 1) {
      throw new PeerCoordinatorError('INVALID_OPTIONS', 'stopTimeoutMs must be a positive integer')
    }
    if (!Number.isSafeInteger(dispatchTimeoutMs) || dispatchTimeoutMs < 1) {
      throw new PeerCoordinatorError('INVALID_OPTIONS', 'dispatchTimeoutMs must be a positive integer')
    }
    if (!Number.isSafeInteger(defaultDeadlineMs) || defaultDeadlineMs < 1) {
      throw new PeerCoordinatorError('INVALID_OPTIONS', 'defaultDeadlineMs must be a positive integer')
    }
    if (
      !Array.isArray(resultRetryDelaysMs) ||
      resultRetryDelaysMs.length > MAX_RESULT_RETRY_COUNT ||
      !resultRetryDelaysMs.every(
        (d) => typeof d === 'number' && Number.isSafeInteger(d) && d >= 0 && d <= MAX_RESULT_RETRY_DELAY_MS,
      )
    ) {
      throw new PeerCoordinatorError(
        'INVALID_OPTIONS',
        `resultRetryDelaysMs must contain at most ${MAX_RESULT_RETRY_COUNT} integers in [0, ${MAX_RESULT_RETRY_DELAY_MS}]`,
      )
    }

    this.instanceId = options.instanceId
    this.#transport = options.transport
    this.#executor = options.executor
    this.#maxSlots = maxSlots
    this.#maxInboundQueued = maxInboundQueued
    this.#defaultLocalMaxHops = defaultLocalMaxHops
    this.#stopTimeoutMs = stopTimeoutMs
    this.#dispatchTimeoutMs = dispatchTimeoutMs
    this.#defaultDeadlineMs = defaultDeadlineMs
    this.#now = options.now ?? Date.now
    this.#resultRetryDelaysMs = Object.freeze([...resultRetryDelaysMs])
    this.#resultRetrySignal = options.resultRetrySignal

    const db = new DatabaseSync(options.dbPath ?? ':memory:')
    try {
      this.#ledgerOwner = claimLedger(db)
      initSchema(db)
      this.#db = db
      this.#recoverOnStartup()
    } catch (error) {
      try {
        db.close()
      } finally {
        this.#ledgerOwner?.close()
      }
      throw error
    }

    if (this.#resultRetrySignal !== undefined) {
      this.#onResultRetryAbort = () => {
        this.#cancelResultRetries(() => true)
      }
      if (!this.#resultRetrySignal.aborted) {
        this.#resultRetrySignal.addEventListener('abort', this.#onResultRetryAbort, { once: true })
      }
    }
  }

  /**
   * Exclusive-owner startup recovery (mirrors `runner.ts:396-415`):
   * - Orphan `queued` inbound edges lost their in-memory payload and never started -> `cancelled / NOT_SENT`.
   * - Orphan `running` / `cancelling` inbound edges have no surviving local execution handle -> `uncertain / PREVIOUS_OWNER_LOST`.
   * - Orphan active outbound edges have no live in-memory owner -> `uncertain / PREVIOUS_OWNER_LOST`
   *   (and can be reconciled by `(grantId, generation, edgeId)` on reconnect).
   */
  #recoverOnStartup(): void {
    const nowMs = this.#now()
    this.#tx((db) => {
      db.prepare(
        `UPDATE inbound_edges
         SET state = 'cancelled', error_code = 'NOT_SENT', updated_at = ?
         WHERE state = 'queued'`,
      ).run(nowMs)
      db.prepare(
        `UPDATE inbound_edges
         SET state = 'uncertain', error_code = 'PREVIOUS_OWNER_LOST', updated_at = ?
         WHERE state IN ('running', 'cancelling')`,
      ).run(nowMs)
      db.prepare(
        `UPDATE outbound_edges
         SET state = 'uncertain', error_code = 'PREVIOUS_OWNER_LOST', updated_at = ?
         WHERE state IN ('dispatched', 'accepted', 'queued', 'running', 'cancelling')`,
      ).run(nowMs)
    })
  }

  #liveDb(): DatabaseSync {
    if (this.#closed || this.#db === null) {
      throw new PeerCoordinatorError('COORDINATOR_CLOSED', 'peer coordinator is closed')
    }
    return this.#db
  }

  #tx<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.#liveDb()
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn(db)
      db.exec('COMMIT')
      return value
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* rollback best-effort */
      }
      throw err
    }
  }

  getStats(): PeerCoordinatorStats {
    return Object.freeze({
      activeSlots: this.#activeSlots,
      maxSlots: this.#maxSlots,
      peakActiveSlots: this.#peakActiveSlots,
      queuedInbound: this.#inboundQueue.length,
      inboundSlotAcquisitions: this.#inboundSlotAcquisitions,
      executorInvocations: this.#executorInvocations,
    })
  }

  /**
   * Registers or rotates a directional grant.
   * - Never permits reusing a revoked or older generation.
   * - Re-registering the active generation is strictly idempotent; changing `maxHops` or
   *   `workspaceRefs` requires advancing `generation`.
   * - Rotating to a newer generation automatically invalidates (`revoked_through_generation`)
   *   and initiates stop handling for any in-flight edges from superseded generations.
   */
  registerGrant(config: PeerGrantConfig): PeerGrantRecord {
    if (!isValidPeerId(config.grantId)) {
      throw new PeerCoordinatorError('INVALID_GRANT', 'invalid grantId')
    }
    if (!isValidPeerId(config.peerInstanceId) || config.peerInstanceId === this.instanceId) {
      throw new PeerCoordinatorError('INVALID_GRANT', 'peerInstanceId must be a valid distinct peer id')
    }
    if (config.direction !== 'inbound' && config.direction !== 'outbound') {
      throw new PeerCoordinatorError('INVALID_GRANT', 'direction must be inbound or outbound')
    }
    if (!isPositiveSafeInt(config.generation)) {
      throw new PeerCoordinatorError('INVALID_GRANT', 'generation must be a positive safe integer')
    }
    const maxHops = config.maxHops ?? this.#defaultLocalMaxHops
    if (!Number.isSafeInteger(maxHops) || maxHops < 1 || maxHops > ABSOLUTE_MAX_HOPS) {
      throw new PeerCoordinatorError('INVALID_GRANT', 'invalid maxHops')
    }
    const refs = config.workspaceRefs ?? '*'
    let normalizedRefs: readonly string[] | '*'
    let refsJson: string
    if (refs === '*') {
      normalizedRefs = '*'
      refsJson = '*'
    } else {
      if (!Array.isArray(refs) || refs.length === 0 || !refs.every((r) => isValidPeerId(r))) {
        throw new PeerCoordinatorError('INVALID_GRANT', 'workspaceRefs must be "*" or non-empty valid workspace refs')
      }
      normalizedRefs = Object.freeze([...new Set(refs)].sort())
      refsJson = JSON.stringify(normalizedRefs)
    }

    const nowMs = this.#now()
    const txResult = this.#tx((db) => {
      const existing = db
        .prepare('SELECT * FROM peer_grants WHERE grant_id = ? AND direction = ?')
        .get(config.grantId, config.direction) as Row | undefined
      let supersededInbound: InboundFreezeSnapshot | undefined
      let supersededOutbound: OutboundFreezeSnapshot | undefined
      let rotatedInboundRevokedThrough: number | undefined

      if (existing) {
        if (String(existing.peer_instance_id) !== config.peerInstanceId) {
          throw new PeerCoordinatorError('GRANT_PEER_MISMATCH', 'grantId is already bound to another peer')
        }
        const revokedThrough = Number(existing.revoked_through_generation)
        if (config.generation <= revokedThrough) {
          throw new PeerCoordinatorError(
            'GRANT_REVOKED',
            `generation ${config.generation} is revoked (revoked through ${revokedThrough})`,
          )
        }
        const activeGen = Number(existing.active_generation)
        if (config.generation < activeGen) {
          throw new PeerCoordinatorError(
            'STALE_GENERATION',
            `generation ${config.generation} is older than active generation ${activeGen}`,
          )
        }
        if (config.generation === activeGen) {
          const existingRefs = parseWorkspaceRefs(String(existing.workspace_refs))
          if (Number(existing.max_hops) !== maxHops || !workspaceRefsEqual(existingRefs, normalizedRefs)) {
            throw new PeerCoordinatorError(
              'GENERATION_ROTATION_REQUIRED',
              'changing grant workspaceRefs or maxHops requires advancing generation',
            )
          }
          return { grant: rowToGrant(existing), supersededInbound, supersededOutbound, rotatedInboundRevokedThrough }
        }

        // Generation rotation: invalidate all prior generations <= config.generation - 1 and stop old work.
        const nextRevokedThrough = Math.max(revokedThrough, config.generation - 1)
        db.prepare(
          `UPDATE peer_grants
           SET active_generation = ?, revoked_through_generation = ?, max_hops = ?, workspace_refs = ?, updated_at = ?
           WHERE grant_id = ? AND direction = ?`,
        ).run(config.generation, nextRevokedThrough, maxHops, refsJson, nowMs, config.grantId, config.direction)

        if (config.direction === 'inbound') {
          rotatedInboundRevokedThrough = nextRevokedThrough
          const grantScope = inboundGrantScope(config.peerInstanceId, config.grantId)
          const queuedRows = db
            .prepare(
              `SELECT edge_id FROM inbound_edges
               WHERE grant_scope = ? AND generation <= ? AND state = 'queued'`,
            )
            .all(grantScope, nextRevokedThrough) as Row[]
          const queuedEdgeIds = queuedRows.map((r) => String(r.edge_id))
          if (queuedEdgeIds.length > 0) {
            db.prepare(
              `UPDATE inbound_edges SET state = 'cancelled', error_code = 'GRANT_REVOKED', updated_at = ?
               WHERE grant_scope = ? AND generation <= ? AND state = 'queued'`,
            ).run(nowMs, grantScope, nextRevokedThrough)
          }
          const runningRows = db
            .prepare(
              `SELECT edge_id FROM inbound_edges
               WHERE grant_scope = ? AND generation <= ? AND state IN ('running', 'cancelling')`,
            )
            .all(grantScope, nextRevokedThrough) as Row[]
          const runningEdgeIds = runningRows.map((r) => String(r.edge_id))
          if (runningEdgeIds.length > 0) {
            db.prepare(
              `UPDATE inbound_edges SET state = 'cancelling', error_code = 'GRANT_REVOKED', updated_at = ?
               WHERE grant_scope = ? AND generation <= ? AND state IN ('running', 'cancelling')`,
            ).run(nowMs, grantScope, nextRevokedThrough)
          }
          if (queuedEdgeIds.length > 0 || runningEdgeIds.length > 0) {
            supersededInbound = {
              direction: 'inbound',
              grantId: config.grantId,
              peerInstanceId: config.peerInstanceId,
              grantScope,
              revokedThrough: nextRevokedThrough,
              queuedEdgeIds,
              runningEdgeIds,
            }
          }
        } else {
          const snapshot = this.#freezeOutboundEdgesInTx(
            db, config.peerInstanceId, config.grantId, nextRevokedThrough, nowMs,
          )
          if (snapshot.activeEdgeIds.length > 0) supersededOutbound = snapshot
        }
      } else {
        db.prepare(
          `INSERT INTO peer_grants
            (grant_id, direction, peer_instance_id, active_generation, revoked_through_generation, max_hops, workspace_refs, updated_at)
           VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
        ).run(config.grantId, config.direction, config.peerInstanceId, config.generation, maxHops, refsJson, nowMs)
      }
      const updated = db
        .prepare('SELECT * FROM peer_grants WHERE grant_id = ? AND direction = ?')
        .get(config.grantId, config.direction) as Row
      return { grant: rowToGrant(updated), supersededInbound, supersededOutbound, rotatedInboundRevokedThrough }
    })

    // Post-commit cleanup & asynchronous stop for superseded generation edges.
    if (txResult.rotatedInboundRevokedThrough !== undefined) {
      const revokedThrough = txResult.rotatedInboundRevokedThrough
      this.#cancelResultRetries(
        (entry) =>
          entry.peerInstanceId === config.peerInstanceId &&
          entry.grantId === config.grantId &&
          entry.generation <= revokedThrough,
      )
    }
    if (txResult.supersededInbound) {
      const snap = txResult.supersededInbound
      if (snap.queuedEdgeIds.length > 0) {
        this.#dropQueuedForScope(snap.grantScope, new Set(snap.queuedEdgeIds))
      }
      for (const edgeId of snap.runningEdgeIds) {
        const running = this.#runningInbound.get(edgeMapKey(snap.grantScope, edgeId))
        if (running) {
          running.abort.abort('GRANT_REVOKED')
        }
        void this.#stopLocalInboundEdge(
          snap.peerInstanceId,
          snap.grantId,
          snap.grantScope,
          edgeId,
          'GRANT_REVOKED',
          this.#stopTimeoutMs,
          { kind: 'through', maxGeneration: snap.revokedThrough },
        ).catch(() => undefined)
      }
    }
    if (txResult.supersededOutbound) {
      void this.#completeOutboundRevoke(txResult.supersededOutbound, this.#stopTimeoutMs).catch(() => undefined)
    }

    return txResult.grant
  }

  getGrant(grantId: string, direction: PeerGrantDirection): PeerGrantRecord | undefined {
    const db = this.#liveDb()
    const row = db
      .prepare('SELECT * FROM peer_grants WHERE grant_id = ? AND direction = ?')
      .get(grantId, direction) as Row | undefined
    return row ? rowToGrant(row) : undefined
  }

  getInboundEdge(peerInstanceId: string, grantId: string, edgeId: string): InboundEdgeRecord | undefined {
    const db = this.#liveDb()
    const row = db
      .prepare('SELECT * FROM inbound_edges WHERE grant_scope = ? AND edge_id = ?')
      .get(inboundGrantScope(peerInstanceId, grantId), edgeId) as Row | undefined
    return row ? rowToInbound(row) : undefined
  }

  getOutboundEdge(peerInstanceId: string, grantId: string, edgeId: string): OutboundEdgeRecord | undefined {
    const db = this.#liveDb()
    const row = db
      .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
      .get(outboundGrantScope(peerInstanceId, grantId), edgeId) as Row | undefined
    return row ? rowToOutbound(row) : undefined
  }

  /**
   * Dispatches a fresh root task to an authorized peer.
   * Persists `(grantScope, edgeId)` BEFORE contacting the peer, detects payload conflicts, refuses
   * redispatching cancelling/terminal/uncertain edges, and preserves original budget on `dispatched`
   * replay.
   */
  async dispatchToPeer(params: DispatchToPeerParams): Promise<DispatchToPeerResult> {
    if (!isValidTaskText(params.text)) {
      return Object.freeze({ ok: false as const, code: 'INVALID_PAYLOAD', message: 'invalid task text', edgeId: params.edgeId })
    }
    if (this.#peerLinks.has(params.peerInstanceId)) {
      return Object.freeze({
        ok: false as const,
        code: 'PEER_DISCONNECTED',
        message: 'peer link is currently frozen/disconnected',
        edgeId: params.edgeId,
      })
    }
    const nowMs = this.#now()
    const grant = this.getGrant(params.grantId, 'outbound')
    if (!grant || grant.peerInstanceId !== params.peerInstanceId) {
      return Object.freeze({
        ok: false as const,
        code: 'GRANT_UNAUTHORIZED',
        message: 'no outbound grant for peer',
        edgeId: params.edgeId,
      })
    }
    const generation = params.generation ?? grant.activeGeneration
    if (generation <= grant.revokedThroughGeneration || generation < grant.activeGeneration) {
      return Object.freeze({
        ok: false as const,
        code: 'GRANT_REVOKED',
        message: 'outbound grant generation is revoked',
        edgeId: params.edgeId,
      })
    }
    if (generation > grant.activeGeneration) {
      return Object.freeze({
        ok: false as const,
        code: 'GENERATION_MISMATCH',
        message: 'generation exceeds active outbound grant generation',
        edgeId: params.edgeId,
      })
    }
    if (!workspaceAllowed(grant.workspaceRefs, params.workspaceRef)) {
      return Object.freeze({
        ok: false as const,
        code: 'WORKSPACE_FORBIDDEN',
        message: 'workspaceRef is not approved by outbound grant',
        edgeId: params.edgeId,
      })
    }

    let maxHops = grant.maxHops
    if (params.maxHops !== undefined) {
      if (!Number.isSafeInteger(params.maxHops) || params.maxHops < 1 || params.maxHops > ABSOLUTE_MAX_HOPS) {
        return Object.freeze({ ok: false as const, code: 'INVALID_ENVELOPE', message: 'invalid maxHops', edgeId: params.edgeId })
      }
      maxHops = Math.min(params.maxHops, grant.maxHops)
    }

    let envelope: PeerEnvelope
    try {
      envelope = createInitialEnvelope({
        originId: this.instanceId,
        rootJobId: params.rootJobId,
        parentJobId: params.localParentJobId ?? params.rootJobId,
        edgeId: params.edgeId,
        grantId: params.grantId,
        generation,
        workspaceRef: params.workspaceRef,
        deadline: params.deadline ?? nowMs + this.#defaultDeadlineMs,
        maxHops,
        nowMs,
      })
    } catch (err) {
      const code = err instanceof PeerEnvelopeError ? err.code : 'INVALID_ENVELOPE'
      return Object.freeze({ ok: false as const, code, message: (err as Error).message, edgeId: params.edgeId })
    }

    return this.#dispatchEnvelope(params.peerInstanceId, envelope, params.text)
  }

  async #dispatchEnvelope(
    peerInstanceId: string,
    envelope: PeerEnvelope,
    text: string,
  ): Promise<DispatchToPeerResult> {
    const grantScope = outboundGrantScope(peerInstanceId, envelope.grantId)
    const payloadHash = computeEdgePayloadHash({
      originId: envelope.originId,
      rootJobId: envelope.rootJobId,
      parentJobId: envelope.parentJobId,
      grantId: envelope.grantId,
      generation: envelope.generation,
      workspaceRef: envelope.workspaceRef,
      text,
    })
    const nowMs = this.#now()

    // Persist outbound edge BEFORE sending over the transport.
    const staged = this.#tx<
      | { readonly kind: 'reject'; readonly code: string; readonly message: string }
      | { readonly kind: 'existing'; readonly receipt: PeerReceipt }
      | { readonly kind: 'send'; readonly effectiveEnvelope: PeerEnvelope; readonly replay: boolean }
    >((db) => {
      const grantRow = db
        .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'outbound'")
        .get(envelope.grantId) as Row | undefined
      if (!grantRow || String(grantRow.peer_instance_id) !== peerInstanceId) {
        return { kind: 'reject', code: 'GRANT_UNAUTHORIZED', message: 'outbound grant missing' }
      }
      const revokedThrough = Number(grantRow.revoked_through_generation)
      const activeGen = Number(grantRow.active_generation)
      if (envelope.generation <= revokedThrough || envelope.generation < activeGen) {
        return { kind: 'reject', code: 'GRANT_REVOKED', message: 'outbound grant revoked' }
      }
      if (envelope.generation > activeGen) {
        return { kind: 'reject', code: 'GENERATION_MISMATCH', message: 'generation exceeds active outbound grant generation' }
      }
      const grantRefs = parseWorkspaceRefs(String(grantRow.workspace_refs))
      if (!workspaceAllowed(grantRefs, envelope.workspaceRef)) {
        return { kind: 'reject', code: 'WORKSPACE_FORBIDDEN', message: 'workspaceRef is not approved by outbound grant' }
      }
      if (envelope.maxHops > Number(grantRow.max_hops)) {
        return { kind: 'reject', code: 'HOP_LIMIT', message: 'envelope maxHops exceeds outbound grant limit' }
      }

      const existing = db
        .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, envelope.edgeId) as Row | undefined
      if (existing) {
        if (String(existing.payload_hash) !== payloadHash) {
          return {
            kind: 'reject',
            code: 'EDGE_CONFLICT',
            message: 'edgeId already used on this grant with a different payload',
          }
        }
        // Branch strictly by state — NEVER by whether `remote_job_id` is null!
        const state = String(existing.state) as OutboundEdgeState
        if (state === 'dispatched') {
          const origDeadline = Number(existing.deadline) > 0 ? Number(existing.deadline) : envelope.deadline
          const origMaxHops = Number(existing.max_hops) > 0 ? Number(existing.max_hops) : envelope.maxHops
          if (origDeadline <= nowMs) {
            return {
              kind: 'reject',
              code: 'ENVELOPE_EXPIRED',
              message: 'original outbound edge deadline has expired; cannot extend budget on replay',
            }
          }
          const origOriginId =
            typeof existing.origin_id === 'string' && existing.origin_id.length > 0
              ? existing.origin_id
              : envelope.originId
          const parsedTrace =
            typeof existing.trace_json === 'string' && existing.trace_json.startsWith('[')
              ? (JSON.parse(existing.trace_json) as string[])
              : []
          const origTrace = parsedTrace.length > 0 ? parsedTrace : [...envelope.trace]
          const origHop = Number(existing.hop) > 0 ? Number(existing.hop) : origTrace.length
          const replayEnvelope: PeerEnvelope = Object.freeze({
            originId: origOriginId,
            rootJobId: String(existing.root_job_id),
            parentJobId: String(existing.local_parent_job_id),
            edgeId: String(existing.edge_id),
            trace: Object.freeze(origTrace),
            hop: origHop,
            maxHops: origMaxHops,
            grantId: String(existing.grant_id),
            generation: Number(existing.generation),
            workspaceRef: String(existing.workspace_ref),
            deadline: origDeadline,
          })
          return { kind: 'send', effectiveEnvelope: replayEnvelope, replay: true }
        }

        if (state === 'accepted' || state === 'queued' || state === 'running' || state === 'completed') {
          if (existing.remote_job_id !== null && existing.remote_job_id !== undefined) {
            return {
              kind: 'existing',
              receipt: Object.freeze({
                edgeId: String(existing.edge_id),
                remoteJobId: String(existing.remote_job_id),
                state: (state === 'accepted' ? 'queued' : state) as InboundEdgeState,
                acceptedAt: Number(existing.created_at),
                ...(state === 'completed' && existing.result_text !== null && existing.result_text !== undefined
                  ? { resultText: String(existing.result_text) }
                  : {}),
              }),
            }
          }
          return {
            kind: 'reject',
            code: state === 'completed' ? 'EDGE_ALREADY_TERMINAL' : 'EDGE_ALREADY_ACTIVE',
            message: `edge is already ${state} and cannot be redispatched`,
          }
        }

        if (state === 'cancelling') {
          return {
            kind: 'reject',
            code: 'EDGE_CANCELLING',
            message: 'edge is currently cancelling and cannot be redispatched',
          }
        }

        if (state === 'uncertain') {
          return {
            kind: 'reject',
            code: 'EDGE_UNCERTAIN',
            message: 'edge is uncertain; reconcile by original edgeId or dispatch with a new edgeId',
          }
        }

        // `failed` or `cancelled`: NEVER redispatch under the same edgeId; caller must allocate a new edgeId.
        return {
          kind: 'reject',
          code: 'EDGE_ALREADY_TERMINAL',
          message: `edge already ended (${state}); retry using a new edgeId`,
        }
      }

      db.prepare(
        `INSERT INTO outbound_edges
          (grant_scope, edge_id, payload_hash, local_parent_job_id, root_job_id, peer_instance_id, grant_id, generation,
           workspace_ref, origin_id, trace_json, hop, max_hops, deadline, remote_job_id, state, result_text, error_code,
           redispatch_allowed, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'dispatched', NULL, NULL, 1, ?, ?)`,
      ).run(
        grantScope,
        envelope.edgeId,
        payloadHash,
        envelope.parentJobId,
        envelope.rootJobId,
        peerInstanceId,
        envelope.grantId,
        envelope.generation,
        envelope.workspaceRef,
        envelope.originId,
        JSON.stringify(envelope.trace),
        envelope.hop,
        envelope.maxHops,
        envelope.deadline,
        nowMs,
        nowMs,
      )
      return { kind: 'send', effectiveEnvelope: envelope, replay: false }
    })

    if (staged.kind === 'reject') {
      return Object.freeze({ ok: false as const, code: staged.code, message: staged.message, edgeId: envelope.edgeId })
    }
    if (staged.kind === 'existing') {
      return Object.freeze({
        ok: true as const,
        deduplicated: true,
        edgeId: envelope.edgeId,
        remoteJobId: staged.receipt.remoteJobId,
        receipt: staged.receipt,
      })
    }

    const effectiveEnvelope = staged.effectiveEnvelope
    const key = edgeMapKey(grantScope, effectiveEnvelope.edgeId)

    // Publish the flight before calling the transport, including synchronous re-entry.
    // A shared receipt proves acceptance even if the commit fails.
    const pending = this.#dispatching.get(key)
    let flight = pending
    if (!flight) {
      const { promise, resolve, reject } = Promise.withResolvers<DispatchToPeerResult>()
      flight = { result: promise }
      this.#dispatching.set(key, flight)
      void this.#sendStagedDispatch(peerInstanceId, grantScope, effectiveEnvelope, text, staged.replay, flight)
        .then(resolve, reject)
    }
    let outcome: DispatchToPeerResult
    try {
      outcome = await flight.result
    } finally {
      if (!pending && !flight.timedOut) this.#dispatching.delete(key)
    }
    if (!outcome.ok) return outcome
    return Object.freeze({ ...outcome, deduplicated: !!pending || outcome.deduplicated })
  }

  async #sendStagedDispatch(
    peerInstanceId: string, grantScope: string, effectiveEnvelope: PeerEnvelope, text: string,
    replay: boolean, flight: DispatchFlight,
  ): Promise<DispatchToPeerResult> {
    // Arm outbound deadline watchdog so lost result notifications never leave waiters hanging forever.
    this.#armOutboundDeadlineWatchdog(peerInstanceId, effectiveEnvelope.grantId, effectiveEnvelope.edgeId, effectiveEnvelope.deadline)

    const dispatchWaitMs = Math.max(1, Math.min(this.#dispatchTimeoutMs, effectiveEnvelope.deadline - this.#now()))
    let response: PeerDispatchResponse
    try {
      const delivery = this.#transport.sendDispatch(peerInstanceId, { envelope: effectiveEnvelope, text })
      const raced = await withTimeout(delivery, dispatchWaitMs, this.#closeAbort.signal)
      if (raced.timedOut) {
        if (this.#closed) {
          return Object.freeze({
            ok: false as const,
            code: 'COORDINATOR_CLOSED',
            message: 'coordinator closed while dispatch was in flight',
            edgeId: effectiveEnvelope.edgeId,
          })
        }
        // A timed-out transport can still deliver. Keep sharing this receipt-loss
        // outcome until delivery settles, a terminal control reply arrives or we close.
        flight.timedOut = true
        const key = edgeMapKey(grantScope, effectiveEnvelope.edgeId)
        const release = () => {
          if (this.#dispatching.get(key) === flight) this.#dispatching.delete(key)
        }
        void delivery.then(release, release)
        return Object.freeze({
          ok: false as const,
          code: 'DISPATCH_TIMEOUT',
          message: 'timed out waiting for peer dispatch receipt',
          edgeId: effectiveEnvelope.edgeId,
          receiptLost: true,
        })
      }
      response = raced.value
    } catch (err) {
      // Never delete or mark as "unsent" on receipt loss; keep `dispatched` so caller can reconcile or stop by edgeId.
      return Object.freeze({
        ok: false as const,
        code: 'TRANSPORT_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'peer transport unavailable',
        edgeId: effectiveEnvelope.edgeId,
        receiptLost: true,
      })
    }

    if (this.#closed) {
      return Object.freeze({
        ok: false as const,
        code: 'COORDINATOR_CLOSED',
        message: 'coordinator closed while dispatch was in flight',
        edgeId: effectiveEnvelope.edgeId,
      })
    }

    if (!response.ok) {
      const updated = this.#tx((db) => {
        const current = db
          .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
          .get(grantScope, effectiveEnvelope.edgeId) as Row | undefined
        // A negative replay receipt says nothing about delivery of an earlier lost request.
        if (!replay && current && current.state === 'dispatched' && current.remote_job_id === null) {
          db.prepare(
            `UPDATE outbound_edges SET state = 'failed', error_code = ?, updated_at = ?
             WHERE grant_scope = ? AND edge_id = ? AND state = 'dispatched'`,
          ).run(response.code, this.#now(), grantScope, effectiveEnvelope.edgeId)
          return rowToOutbound(
            db
              .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
              .get(grantScope, effectiveEnvelope.edgeId) as Row,
          )
        }
        return undefined
      })
      if (updated && isOutboundTerminal(updated.state)) {
        this.#notifyOutboundWaiters(updated)
      }
      return Object.freeze({
        ok: false as const,
        code: response.code,
        message: response.message,
        edgeId: effectiveEnvelope.edgeId,
      })
    }

    if (
      !response.receipt ||
      response.receipt.edgeId !== effectiveEnvelope.edgeId ||
      !isValidPeerId(response.receipt.remoteJobId)
    ) {
      return Object.freeze({
        ok: false as const,
        code: 'INVALID_RECEIPT',
        message: 'peer returned an invalid dispatch receipt',
        edgeId: effectiveEnvelope.edgeId,
        receiptLost: true,
      })
    }

    const commitResult = this.#tx((db) => {
      const grantRow = db
        .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'outbound'")
        .get(effectiveEnvelope.grantId) as Row | undefined
      const grantInvalidated =
        !grantRow ||
        String(grantRow.peer_instance_id) !== peerInstanceId ||
        effectiveEnvelope.generation <= Number(grantRow.revoked_through_generation) ||
        effectiveEnvelope.generation !== Number(grantRow.active_generation) ||
        !workspaceAllowed(parseWorkspaceRefs(String(grantRow.workspace_refs)), effectiveEnvelope.workspaceRef)

      const existing = db
        .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, effectiveEnvelope.edgeId) as Row | undefined
      if (!existing) {
        return { grantInvalidated, remoteJobIdMismatch: false, endedByCancel: undefined, record: undefined }
      }
      if (
        existing.remote_job_id !== null &&
        existing.remote_job_id !== undefined &&
        String(existing.remote_job_id) !== response.receipt.remoteJobId
      ) {
        return { grantInvalidated, remoteJobIdMismatch: true, endedByCancel: undefined, record: rowToOutbound(existing) }
      }

      const curState = String(existing.state) as OutboundEdgeState
      const endedByCancel =
        curState === 'cancelling' || curState === 'cancelled' || curState === 'uncertain' ? curState : undefined
      const receiptState = response.receipt.state
      const nextState: OutboundEdgeState =
        curState === 'dispatched' && !grantInvalidated
          ? receiptState === 'queued'
            ? 'accepted'
            : receiptState
          : curState
      const nextResultText =
        curState === 'dispatched' && !grantInvalidated && receiptState === 'completed' && response.receipt.resultText !== undefined
          ? response.receipt.resultText
          : existing.result_text !== null && existing.result_text !== undefined
            ? String(existing.result_text)
            : null
      const nextErrorCode =
        curState === 'dispatched' && !grantInvalidated && receiptState !== 'completed' && response.receipt.errorCode !== undefined
          ? response.receipt.errorCode
          : existing.error_code !== null && existing.error_code !== undefined
            ? String(existing.error_code)
            : null

      db.prepare(
        `UPDATE outbound_edges
         SET remote_job_id = ?, state = ?, result_text = ?, error_code = ?, updated_at = ?
         WHERE grant_scope = ? AND edge_id = ?`,
      ).run(
        existing.remote_job_id !== null && existing.remote_job_id !== undefined
          ? String(existing.remote_job_id)
          : response.receipt.remoteJobId,
        nextState,
        nextResultText,
        nextErrorCode,
        this.#now(),
        grantScope,
        effectiveEnvelope.edgeId,
      )
      const after = db
        .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, effectiveEnvelope.edgeId) as Row
      return { grantInvalidated, remoteJobIdMismatch: false, endedByCancel, record: rowToOutbound(after) }
    })

    if (commitResult.remoteJobIdMismatch) {
      return Object.freeze({
        ok: false as const,
        code: 'REMOTE_JOB_ID_MISMATCH',
        message: 'peer returned a different remoteJobId for an already-bound edge',
        edgeId: effectiveEnvelope.edgeId,
      })
    }

    // Wake waiters whenever a replay receipt (or concurrent state) brought the edge to a terminal state!
    if (commitResult.record && isOutboundTerminal(commitResult.record.state)) {
      this.#notifyOutboundWaiters(commitResult.record)
    }

    if (commitResult.grantInvalidated) {
      // Grant was revoked/rotated while dispatch was in flight: best-effort stop the remote job now.
      void this.#transport
        .sendStopEdge(peerInstanceId, {
          grantId: effectiveEnvelope.grantId,
          generation: effectiveEnvelope.generation,
          edgeId: effectiveEnvelope.edgeId,
          reason: 'revoked',
        })
        .catch(() => undefined)
      return Object.freeze({
        ok: false as const,
        code: 'GRANT_REVOKED',
        message: 'outbound grant was revoked or rotated while dispatch was in flight',
        edgeId: effectiveEnvelope.edgeId,
      })
    }

    if (commitResult.endedByCancel !== undefined) {
      return Object.freeze({
        ok: false as const,
        code: commitResult.endedByCancel === 'uncertain' ? 'EDGE_UNCERTAIN' : 'EDGE_CANCELLED',
        message: `outbound edge transitioned to ${commitResult.endedByCancel} while dispatch was in flight`,
        edgeId: effectiveEnvelope.edgeId,
      })
    }

    return Object.freeze({
      ok: true as const,
      deduplicated: response.deduplicated,
      edgeId: effectiveEnvelope.edgeId,
      remoteJobId: response.receipt.remoteJobId,
      receipt: response.receipt,
    })
  }

  /**
   * Handles an incoming peer dispatch over an authenticated link.
   *
   * Strict enforcement order:
   * 1. Validate envelope (anti-spoofing, loop BEFORE hop limit, deadline) -> 0 DB writes, 0 slots, 0 execution on reject.
   * 2. Validate payload text (incl. non-whitespace) & inbound grant / active generation / workspace.
   * 3. Single ACID transaction on `(grantScope, edgeId)`: deduplicate identical replays, reject payload conflicts,
   *    reject early-cancel tombstones (`EDGE_CANCELLED`), and enforce same-tick capacity admission.
   * 4. Schedule queued leaf execution after commit without blocking receipt return.
   */
  async handleIncomingDispatch(
    authenticatedSenderId: string,
    request: PeerDispatchRequest,
  ): Promise<PeerDispatchResponse> {
    if (this.#closed) {
      return Object.freeze({ ok: false as const, code: 'COORDINATOR_CLOSED', message: 'coordinator is closed' })
    }
    if (request === null || typeof request !== 'object') {
      return Object.freeze({ ok: false as const, code: 'INVALID_PAYLOAD', message: 'dispatch request is required' })
    }

    const nowMs = this.#now()
    // Peek grant maxHops (read-only) so envelope validation uses the exact local hop ceiling.
    let localMaxHops = this.#defaultLocalMaxHops
    const rawEnv = request.envelope as Partial<PeerEnvelope> | null | undefined
    if (rawEnv && typeof rawEnv === 'object' && typeof rawEnv.grantId === 'string') {
      const peekGrant = this.getGrant(rawEnv.grantId, 'inbound')
      if (peekGrant && peekGrant.peerInstanceId === authenticatedSenderId) {
        localMaxHops = peekGrant.maxHops
      }
    }

    const validated = validateIncomingEnvelope(request.envelope, {
      authenticatedSenderId,
      selfInstanceId: this.instanceId,
      localMaxHops,
      nowMs,
    })
    if (!validated.ok) {
      return Object.freeze({ ok: false as const, code: validated.code, message: validated.message })
    }
    const env = validated.envelope

    if (!isValidTaskText(request.text)) {
      return Object.freeze({ ok: false as const, code: 'INVALID_PAYLOAD', message: 'task text is empty or exceeds maximum length' })
    }

    const grantScope = inboundGrantScope(authenticatedSenderId, env.grantId)
    const payloadHash = computeEdgePayloadHash({
      originId: env.originId,
      rootJobId: env.rootJobId,
      parentJobId: env.parentJobId,
      grantId: env.grantId,
      generation: env.generation,
      workspaceRef: env.workspaceRef,
      text: request.text,
    })

    const admitted = this.#tx((db) => {
      const grantRow = db
        .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'inbound'")
        .get(env.grantId) as Row | undefined
      if (!grantRow || String(grantRow.peer_instance_id) !== authenticatedSenderId) {
        return { kind: 'reject' as const, code: 'GRANT_UNAUTHORIZED', message: 'inbound grant not authorized for sender' }
      }
      const revokedThrough = Number(grantRow.revoked_through_generation)
      const activeGen = Number(grantRow.active_generation)
      if (env.generation <= revokedThrough || env.generation < activeGen) {
        return { kind: 'reject' as const, code: 'GRANT_REVOKED', message: 'inbound grant generation has been revoked' }
      }
      if (env.generation > activeGen) {
        return { kind: 'reject' as const, code: 'GENERATION_MISMATCH', message: 'envelope generation exceeds active grant generation' }
      }
      const refs = parseWorkspaceRefs(String(grantRow.workspace_refs))
      if (!workspaceAllowed(refs, env.workspaceRef)) {
        return { kind: 'reject' as const, code: 'WORKSPACE_FORBIDDEN', message: 'workspaceRef is not approved by inbound grant' }
      }
      const effectiveMaxHops = Math.min(Number(grantRow.max_hops), env.maxHops)
      if (env.hop > effectiveMaxHops) {
        return { kind: 'reject' as const, code: 'HOP_LIMIT', message: 'hop exceeds grant maxHops' }
      }

      const existing = db
        .prepare('SELECT * FROM inbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, env.edgeId) as Row | undefined
      if (existing) {
        if (String(existing.payload_hash) === payloadHash) {
          return { kind: 'dedup' as const, receipt: rowToReceipt(existing, true) }
        }
        return {
          kind: 'reject' as const,
          code: 'EDGE_CONFLICT',
          message: 'edgeId already registered in this grant scope with a different payload',
        }
      }

      // Check persisted early-cancel tombstone BEFORE admitting/enqueueing!
      const tombstone = db
        .prepare(
          `SELECT reason_code FROM inbound_cancel_tombstones
           WHERE grant_scope = ? AND generation = ? AND edge_id = ?`,
        )
        .get(grantScope, env.generation, env.edgeId) as Row | undefined
      if (tombstone) {
        return {
          kind: 'reject' as const,
          code: 'EDGE_CANCELLED',
          message: 'edge was cancelled before dispatch arrived',
        }
      }

      if (this.#peerLinks.has(authenticatedSenderId)) {
        return {
          kind: 'reject' as const,
          code: 'PEER_DISCONNECTED',
          message: 'peer link is currently frozen/disconnected',
        }
      }

      // Account for queued items awaiting microtask slot acquisition in the same tick.
      if (this.#activeSlots + this.#inboundQueue.length >= this.#maxSlots + this.#maxInboundQueued) {
        return { kind: 'reject' as const, code: 'PEER_BUSY', message: 'peer execution slots and inbound queue are full' }
      }

      const localJobId = `pjob-${randomUUID()}`
      db.prepare(
        `INSERT INTO inbound_edges
          (grant_scope, edge_id, payload_hash, local_job_id, origin_id, root_job_id, parent_job_id,
           peer_instance_id, grant_id, generation, workspace_ref, trace_json, hop, max_hops, effective_max_hops,
           deadline, state, result_text, error_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, ?, ?)`,
      ).run(
        grantScope,
        env.edgeId,
        payloadHash,
        localJobId,
        env.originId,
        env.rootJobId,
        env.parentJobId,
        authenticatedSenderId,
        env.grantId,
        env.generation,
        env.workspaceRef,
        JSON.stringify(env.trace),
        env.hop,
        env.maxHops,
        effectiveMaxHops,
        env.deadline,
        nowMs,
        nowMs,
      )
      const inserted = db
        .prepare('SELECT * FROM inbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, env.edgeId) as Row
      return {
        kind: 'created' as const,
        localJobId,
        receipt: rowToReceipt(inserted, false),
      }
    })

    if (admitted.kind === 'reject') {
      return Object.freeze({ ok: false as const, code: admitted.code, message: admitted.message })
    }
    if (admitted.kind === 'dedup') {
      return Object.freeze({ ok: true as const, deduplicated: true, receipt: admitted.receipt })
    }

    this.#inboundQueue.push({
      grantScope,
      edgeId: env.edgeId,
      localJobId: admitted.localJobId,
      envelope: env,
      text: request.text,
    })
    this.#scheduleInboundPump()

    return Object.freeze({ ok: true as const, deduplicated: false, receipt: admitted.receipt })
  }

  /** Waits for an outbound edge to reach a terminal state without holding any DB transaction or execution slot. */
  waitForOutboundEdge(
    peerInstanceId: string,
    grantId: string,
    edgeId: string,
    timeoutMs?: number,
  ): Promise<OutboundEdgeRecord> {
    const existing = this.getOutboundEdge(peerInstanceId, grantId, edgeId)
    if (!existing) {
      return Promise.reject(new PeerCoordinatorError('UNKNOWN_EDGE', `unknown outbound edge: ${edgeId}`))
    }
    if (isOutboundTerminal(existing.state)) {
      return Promise.resolve(existing)
    }

    if (existing.deadline > 0) {
      this.#armOutboundDeadlineWatchdog(peerInstanceId, grantId, edgeId, existing.deadline, true)
    }

    const key = edgeMapKey(outboundGrantScope(peerInstanceId, grantId), edgeId)
    return new Promise<OutboundEdgeRecord>((resolve, reject) => {
      let existingSet = this.#outboundWaiters.get(key)
      if (!existingSet) {
        existingSet = new Set()
        this.#outboundWaiters.set(key, existingSet)
      }
      const bucket = existingSet
      const entry: WaiterEntry = {
        resolve: (rec) => {
          if (entry.timer !== undefined) clearTimeout(entry.timer)
          resolve(rec)
        },
        reject: (err) => {
          if (entry.timer !== undefined) clearTimeout(entry.timer)
          reject(err)
        },
        ...(timeoutMs !== undefined
          ? {
              timer: setTimeout(() => {
                bucket.delete(entry)
                if (bucket.size === 0) this.#outboundWaiters.delete(key)
                reject(new PeerCoordinatorError('WAIT_TIMEOUT', `timed out waiting for edge ${edgeId}`))
              }, Math.max(1, timeoutMs)),
            }
          : {}),
      }
      bucket.add(entry)
    })
  }

  /**
   * Cancels a single outbound edge via the peer's control channel.
   * Marks the edge `uncertain` if the peer is disconnected or fails to confirm stop within `stopTimeoutMs`.
   */
  async cancelOutboundEdge(
    peerInstanceId: string,
    grantId: string,
    edgeId: string,
    options?: { readonly stopTimeoutMs?: number },
  ): Promise<StopEdgeOutcome> {
    const grantScope = outboundGrantScope(peerInstanceId, grantId)
    const timeoutMs = options?.stopTimeoutMs ?? this.#stopTimeoutMs

    const prep = this.#tx((db) => {
      const row = db
        .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, edgeId) as Row | undefined
      if (!row) return { kind: 'missing' as const }
      const state = String(row.state) as OutboundEdgeState
      if (isOutboundTerminal(state)) {
        return { kind: 'terminal' as const, record: rowToOutbound(row) }
      }
      db.prepare(
        `UPDATE outbound_edges SET state = 'cancelling', updated_at = ?
         WHERE grant_scope = ? AND edge_id = ?`,
      ).run(this.#now(), grantScope, edgeId)
      return { kind: 'cancel' as const, generation: Number(row.generation) }
    })

    if (prep.kind === 'missing') {
      throw new PeerCoordinatorError('UNKNOWN_EDGE', `unknown outbound edge: ${edgeId}`)
    }
    if (prep.kind === 'terminal') {
      return Object.freeze({
        edgeId,
        status: prep.record.state === 'uncertain' ? 'uncertain' : 'already_terminal',
        state: prep.record.state,
        confirmed: prep.record.state !== 'uncertain',
        ...(prep.record.errorCode !== undefined ? { errorCode: prep.record.errorCode } : {}),
      })
    }

    const reply = await withTimeout(
      Promise.resolve()
        .then(() =>
          this.#transport.sendStopEdge(peerInstanceId, {
            grantId,
            generation: prep.generation,
            edgeId,
            reason: 'cancelled',
            timeoutMs,
          }),
        )
        .catch(() => undefined),
      timeoutMs,
      this.#closeAbort.signal,
    )

    const validReply = !reply.timedOut && reply.value && reply.value.edgeId === edgeId ? reply.value : undefined
    return this.#finalizeOutboundStop(grantScope, edgeId, validReply, 'CANCELLED')
  }

  /**
   * Revokes a directional grant (`outbound` or `inbound`).
   *
   * 1. Persists `revoked_through_generation` FIRST in SQLite so new dispatches & late bodies are
   *    blocked immediately even across restarts or peer disconnects.
   * 2. Stops local queued/running edges (for `inbound`) or cascades stop over the peer control
   *    channel (for `outbound`).
   * 3. Strictly marks any edge without timely stop confirmation as `uncertain` (never `stopped`).
   */
  async revokeGrant(
    grantId: string,
    direction: PeerGrantDirection,
    options?: { readonly stopTimeoutMs?: number },
  ): Promise<RevokeGrantOutcome> {
    const timeoutMs = options?.stopTimeoutMs ?? this.#stopTimeoutMs
    const nowMs = this.#now()
    if (direction === 'outbound') {
      const snapshot = this.#tx((db) => this.#freezeOutboundGrantInTx(db, grantId, nowMs))
      return this.#completeOutboundRevoke(snapshot, timeoutMs)
    }
    const snapshot = this.#tx((db) => this.#freezeInboundGrantInTx(db, grantId, nowMs))
    this.#cancelResultRetries(
      (entry) =>
        entry.peerInstanceId === snapshot.peerInstanceId &&
        entry.grantId === snapshot.grantId &&
        entry.generation <= snapshot.revokedThrough,
    )
    this.#dropQueuedForScope(snapshot.grantScope, new Set(snapshot.queuedEdgeIds))
    return this.#completeInboundRevoke(snapshot, timeoutMs)
  }

  /**
   * Freezes active work for a disconnected peer: blocks new dispatches to that peer, cancels queued
   * inbound work from that peer, aborts running inbound work with a bounded stop timeout, and starts
   * bounded query/stop reconciliation for active outbound edges (marking unconfirmed edges `uncertain`
   * and waking waiters so nobody hangs indefinitely).
   */
  async handlePeerDisconnected(
    peerInstanceId: string,
    options?: { readonly stopTimeoutMs?: number },
  ): Promise<PeerDisconnectOutcome> {
    const timeoutMs = options?.stopTimeoutMs ?? this.#stopTimeoutMs
    const nowMs = this.#now()
    this.#peerLinks.set(peerInstanceId, 'disconnected')

    const frozen = this.#tx((db) => {
      const queuedIn = db
        .prepare(
          `SELECT grant_scope, edge_id FROM inbound_edges
           WHERE peer_instance_id = ? AND state = 'queued'`,
        )
        .all(peerInstanceId) as Row[]
      if (queuedIn.length > 0) {
        db.prepare(
          `UPDATE inbound_edges SET state = 'cancelled', error_code = 'PEER_DISCONNECTED', updated_at = ?
           WHERE peer_instance_id = ? AND state = 'queued'`,
        ).run(nowMs, peerInstanceId)
      }

      const runningIn = db
        .prepare(
          `SELECT grant_scope, grant_id, generation, edge_id FROM inbound_edges
           WHERE peer_instance_id = ? AND state IN ('running', 'cancelling')`,
        )
        .all(peerInstanceId) as Row[]
      if (runningIn.length > 0) {
        db.prepare(
          `UPDATE inbound_edges SET state = 'cancelling', error_code = 'PEER_DISCONNECTED', updated_at = ?
           WHERE peer_instance_id = ? AND state IN ('running', 'cancelling')`,
        ).run(nowMs, peerInstanceId)
      }

      const activeOut = db
        .prepare(
          `SELECT grant_scope, grant_id, generation, edge_id FROM outbound_edges
           WHERE peer_instance_id = ? AND state NOT IN ('completed', 'failed', 'cancelled', 'uncertain')`,
        )
        .all(peerInstanceId) as Row[]
      if (activeOut.length > 0) {
        db.prepare(
          `UPDATE outbound_edges SET state = 'cancelling', error_code = 'PEER_DISCONNECTED', updated_at = ?
           WHERE peer_instance_id = ? AND state NOT IN ('completed', 'failed', 'cancelled', 'uncertain')`,
        ).run(nowMs, peerInstanceId)
      }

      return {
        queuedIn: queuedIn.map((r) => ({ grantScope: String(r.grant_scope), edgeId: String(r.edge_id) })),
        runningIn: runningIn.map((r) => ({
          grantScope: String(r.grant_scope),
          grantId: String(r.grant_id),
          generation: Number(r.generation),
          edgeId: String(r.edge_id),
        })),
        activeOut: activeOut.map((r) => ({
          grantScope: String(r.grant_scope),
          grantId: String(r.grant_id),
          generation: Number(r.generation),
          edgeId: String(r.edge_id),
        })),
      }
    })

    // Purge cancelled queued items from memory immediately.
    const queuedByScope = new Map<string, Set<string>>()
    for (const q of frozen.queuedIn) {
      let set = queuedByScope.get(q.grantScope)
      if (!set) {
        set = new Set()
        queuedByScope.set(q.grantScope, set)
      }
      set.add(q.edgeId)
    }
    for (const [scope, ids] of queuedByScope) {
      this.#dropQueuedForScope(scope, ids)
    }

    const inboundStoppedEdgeIds: string[] = frozen.queuedIn.map((q) => q.edgeId)
    const inboundUncertainEdgeIds: string[] = []

    const [inStopResults, outOutcomes] = await Promise.all([
      Promise.all(
        frozen.runningIn.map((item) =>
          this.#stopLocalInboundEdge(
            peerInstanceId,
            item.grantId,
            item.grantScope,
            item.edgeId,
            'PEER_DISCONNECTED',
            timeoutMs,
            { kind: 'exact', generation: item.generation },
          ),
        ),
      ),
      Promise.all(
        frozen.activeOut.map(async (item): Promise<StopEdgeOutcome> => {
          const reply = await withTimeout(
            Promise.resolve()
              .then(() =>
                this.#transport.sendStopEdge(peerInstanceId, {
                  grantId: item.grantId,
                  generation: item.generation,
                  edgeId: item.edgeId,
                  reason: 'cancelled',
                  timeoutMs,
                }),
              )
              .catch(() => undefined),
            timeoutMs,
            this.#closeAbort.signal,
          )
          const validReply = !reply.timedOut && reply.value && reply.value.edgeId === item.edgeId ? reply.value : undefined
          return this.#finalizeOutboundStop(item.grantScope, item.edgeId, validReply, 'PEER_DISCONNECTED')
        }),
      ),
    ])

    for (const r of inStopResults) {
      if (r.confirmed) inboundStoppedEdgeIds.push(r.edgeId)
      else inboundUncertainEdgeIds.push(r.edgeId)
    }
    const outboundUncertainEdgeIds = outOutcomes.filter((o) => o.status === 'uncertain').map((o) => o.edgeId)

    return Object.freeze({
      peerInstanceId,
      inboundStoppedEdgeIds: Object.freeze(inboundStoppedEdgeIds),
      inboundUncertainEdgeIds: Object.freeze(inboundUncertainEdgeIds),
      outboundOutcomes: Object.freeze(outOutcomes),
      outboundUncertainEdgeIds: Object.freeze(outboundUncertainEdgeIds),
    })
  }

  peerLinkState(peerInstanceId: string): 'connected' | 'disconnected' | 'reconciling' {
    const link = this.#peerLinks.get(peerInstanceId)
    return link === undefined ? 'connected' : link === 'disconnected' ? link : 'reconciling'
  }

  /** Only control traffic may cross the link until every previous edge has been checked. */
  async handlePeerReconnected(
    peerInstanceId: string,
    options?: { readonly stopTimeoutMs?: number; readonly establishLink?: () => Promise<unknown> },
  ): Promise<PeerReconnectOutcome> {
    const previous = this.#peerLinks.get(peerInstanceId)
    if (previous && previous !== 'disconnected') return previous
    const work = Promise.resolve()
      .then(() => options?.establishLink?.())
      .then(() => this.#reconcilePeer(peerInstanceId, options))
    this.#peerLinks.set(peerInstanceId, work)
    try {
      const outcome = await work
      // A newer disconnect (or a new reconnect) supersedes this pass.
      if (this.#peerLinks.get(peerInstanceId) === work) this.#peerLinks.delete(peerInstanceId)
      return outcome
    } catch (error) {
      if (this.#peerLinks.get(peerInstanceId) === work) this.#peerLinks.set(peerInstanceId, 'disconnected')
      throw error
    }
  }

  async #reconcilePeer(
    peerInstanceId: string, options?: { readonly stopTimeoutMs?: number },
  ): Promise<PeerReconnectOutcome> {
    const db = this.#liveDb()
    const rows = db
      .prepare(
        `SELECT grant_id, edge_id FROM outbound_edges
         WHERE peer_instance_id = ? AND state IN ('dispatched', 'accepted', 'queued', 'running', 'cancelling', 'uncertain')`,
      )
      .all(peerInstanceId) as Row[]

    const reconciled: OutboundEdgeRecord[] = []
    for (const row of rows) {
      const rec = await this.#reconcileEdge(peerInstanceId, String(row.grant_id), String(row.edge_id), options, true)
      reconciled.push(rec)
    }
    return Object.freeze({
      peerInstanceId,
      reconciledEdges: Object.freeze(reconciled),
    })
  }

  /**
   * Reconciles a single outbound edge by querying (or stopping if uncertain/cancelling) the peer
   * with the edge's original `(grantId, generation, edgeId)`. Wakes waiters on terminal state.
   */
  async reconcileOutboundEdge(
    peerInstanceId: string,
    grantId: string,
    edgeId: string,
    options?: { readonly stopTimeoutMs?: number },
  ): Promise<OutboundEdgeRecord> {
    return this.#reconcileEdge(peerInstanceId, grantId, edgeId, options, false)
  }

  async #reconcileEdge(
    peerInstanceId: string, grantId: string, edgeId: string,
    options: { readonly stopTimeoutMs?: number } | undefined, reconnecting: boolean,
  ): Promise<OutboundEdgeRecord> {
    const grantScope = outboundGrantScope(peerInstanceId, grantId)
    const timeoutMs = options?.stopTimeoutMs ?? this.#stopTimeoutMs
    const current = this.getOutboundEdge(peerInstanceId, grantId, edgeId)
    if (!current) {
      throw new PeerCoordinatorError('UNKNOWN_EDGE', `unknown outbound edge: ${edgeId}`)
    }
    if (isVerifiedOutboundTerminal(current.state)) {
      return current
    }

    if (typeof this.#transport.sendQueryEdge === 'function') {
      const queryReply = await withTimeout(
        Promise.resolve()
          .then(() =>
            this.#transport.sendQueryEdge!(peerInstanceId, {
              grantId,
              generation: current.generation,
              edgeId,
            }),
          )
          .catch(() => undefined),
        timeoutMs,
        this.#closeAbort.signal,
      )

      if (!this.#closed && !queryReply.timedOut && queryReply.value && queryReply.value.edgeId === edgeId &&
          matchesQueryJob(queryReply.value, this.getOutboundEdge(peerInstanceId, grantId, edgeId)?.remoteJobId)) {
        const reply = queryReply.value
        if (reply.confirmed && isInboundTerminal(reply.state) && reply.state !== 'uncertain') {
          const updated = this.#applyReconciledTerminal(grantScope, peerInstanceId, grantId, edgeId, reply)
          if (updated) return updated
        }
        // If edge is still active on peer while local side already marked it cancelling/uncertain, stop it now!
        if (
          (current.state === 'uncertain' || current.state === 'cancelling') &&
          (!reply.found || !isInboundTerminal(reply.state))
        ) {
          return this.#reconcileViaStop(peerInstanceId, grantId, grantScope, current.generation, edgeId, timeoutMs)
        }
        if (
          reply.found &&
          !isInboundTerminal(reply.state) &&
          reply.remoteJobId !== undefined &&
          isValidPeerId(reply.remoteJobId)
        ) {
          const accepted = this.#tx((db) => {
            const row = db
              .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
              .get(grantScope, edgeId) as Row | undefined
            if (!row || String(row.state) !== 'dispatched') return row ? rowToOutbound(row) : current
            db.prepare(
              `UPDATE outbound_edges SET remote_job_id = ?, state = 'accepted', updated_at = ?
               WHERE grant_scope = ? AND edge_id = ? AND state = 'dispatched'`,
            ).run(reply.remoteJobId!, this.#now(), grantScope, edgeId)
            return rowToOutbound(
              db.prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?').get(grantScope, edgeId) as Row,
            )
          })
          return accepted
        }
      }
    } else if (current.state === 'uncertain' || current.state === 'cancelling') {
      return this.#reconcileViaStop(peerInstanceId, grantId, grantScope, current.generation, edgeId, timeoutMs)
    }
    if (reconnecting) this.#finalizeOutboundStop(grantScope, edgeId, undefined, 'PEER_DISCONNECTED')
    return this.getOutboundEdge(peerInstanceId, grantId, edgeId) ?? current
  }

  /** Handles a read-only status query for an inbound edge by `(grantId, generation, edgeId)`. */
  async handleIncomingQueryEdge(
    authenticatedSenderId: string,
    request: PeerQueryEdgeRequest,
  ): Promise<PeerQueryEdgeResponse> {
    if (this.#closed) {
      return Object.freeze({
        found: false,
        edgeId: String(request?.edgeId ?? ''),
        state: 'uncertain',
        confirmed: false,
        code: 'COORDINATOR_CLOSED',
      })
    }
    if (
      request === null ||
      typeof request !== 'object' ||
      !isValidPeerId(request.grantId) ||
      !isValidPeerId(request.edgeId) ||
      !isPositiveSafeInt(request.generation)
    ) {
      return Object.freeze({
        found: false,
        edgeId: String(request?.edgeId ?? ''),
        state: 'uncertain',
        confirmed: false,
        code: 'INVALID_QUERY',
      })
    }
    const grantScope = inboundGrantScope(authenticatedSenderId, request.grantId)
    return this.#tx((db) => {
      const grantRow = db
        .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'inbound'")
        .get(request.grantId) as Row | undefined
      if (!grantRow || String(grantRow.peer_instance_id) !== authenticatedSenderId) {
        return Object.freeze({
          found: false,
          edgeId: request.edgeId,
          state: 'uncertain' as const,
          confirmed: false,
          code: 'GRANT_UNAUTHORIZED',
        })
      }
      const revokedThrough = Number(grantRow.revoked_through_generation)
      const activeGen = Number(grantRow.active_generation)
      if (request.generation > activeGen) {
        return Object.freeze({
          found: false,
          edgeId: request.edgeId,
          state: 'uncertain' as const,
          confirmed: false,
          code: 'GENERATION_MISMATCH',
        })
      }
      const grantValidForBody =
        request.generation > revokedThrough && request.generation === activeGen
      const grantRefs = parseWorkspaceRefs(String(grantRow.workspace_refs))

      const row = db
        .prepare('SELECT * FROM inbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, request.edgeId) as Row | undefined
      if (row) {
        if (Number(row.generation) !== request.generation) {
          return Object.freeze({
            found: false,
            edgeId: request.edgeId,
            state: 'uncertain' as const,
            confirmed: false,
            code: 'GENERATION_MISMATCH',
          })
        }
        const state = String(row.state) as InboundEdgeState
        const allowBody =
          grantValidForBody &&
          state === 'completed' &&
          workspaceAllowed(grantRefs, String(row.workspace_ref)) &&
          row.result_text !== null &&
          row.result_text !== undefined
        return Object.freeze({
          found: true,
          edgeId: request.edgeId,
          remoteJobId: String(row.local_job_id),
          state,
          confirmed: isInboundTerminal(state) && state !== 'uncertain',
          ...(allowBody ? { resultText: String(row.result_text) } : {}),
          ...(row.error_code !== null && row.error_code !== undefined ? { errorCode: String(row.error_code) } : {}),
        })
      }

      const tombstone = db
        .prepare(
          `SELECT reason_code FROM inbound_cancel_tombstones
           WHERE grant_scope = ? AND generation = ? AND edge_id = ?`,
        )
        .get(grantScope, request.generation, request.edgeId) as Row | undefined
      if (tombstone) {
        return Object.freeze({
          found: true,
          edgeId: request.edgeId,
          state: 'cancelled' as const,
          confirmed: true,
          code: String(tombstone.reason_code),
        })
      }

      if (request.generation <= revokedThrough || request.generation < activeGen) {
        return Object.freeze({
          found: false,
          edgeId: request.edgeId,
          state: 'cancelled' as const,
          confirmed: true,
          code: 'GRANT_REVOKED',
        })
      }

      return Object.freeze({
        found: false,
        edgeId: request.edgeId,
        state: 'uncertain' as const,
        confirmed: false,
        code: 'NOT_FOUND',
      })
    })
  }

  #freezeOutboundGrantInTx(db: DatabaseSync, grantId: string, nowMs: number): OutboundFreezeSnapshot {
    const grantRow = db
      .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'outbound'")
      .get(grantId) as Row | undefined
    if (!grantRow) {
      throw new PeerCoordinatorError('UNKNOWN_GRANT', `unknown outbound grant: ${grantId}`)
    }
    const peerInstanceId = String(grantRow.peer_instance_id)
    const revokedThrough = Math.max(
      Number(grantRow.revoked_through_generation),
      Number(grantRow.active_generation),
    )
    db.prepare(
      `UPDATE peer_grants SET revoked_through_generation = ?, updated_at = ?
       WHERE grant_id = ? AND direction = 'outbound'`,
    ).run(revokedThrough, nowMs, grantId)

    return this.#freezeOutboundEdgesInTx(db, peerInstanceId, grantId, revokedThrough, nowMs)
  }

  #freezeOutboundEdgesInTx(
    db: DatabaseSync, peerInstanceId: string, grantId: string, revokedThrough: number, nowMs: number,
  ): OutboundFreezeSnapshot {
    const grantScope = outboundGrantScope(peerInstanceId, grantId)
    db.prepare(
      `UPDATE outbound_edges SET redispatch_allowed = 0, updated_at = ?
       WHERE grant_scope = ? AND generation <= ? AND redispatch_allowed <> 0`,
    ).run(nowMs, grantScope, revokedThrough)
    // A link-loss callback may have just marked a job uncertain. Include it in the
    // revocation report, without moving it back to cancelling or replaying the task.
    const activeRows = db
      .prepare(
        `SELECT edge_id FROM outbound_edges
         WHERE grant_scope = ? AND generation <= ? AND state NOT IN ('completed', 'failed', 'cancelled')`,
      )
      .all(grantScope, revokedThrough) as Row[]
    const activeEdgeIds = activeRows.map((r) => String(r.edge_id))

    if (activeEdgeIds.length > 0) {
      db.prepare(
        `UPDATE outbound_edges SET state = 'cancelling', error_code = 'GRANT_REVOKED', updated_at = ?
         WHERE grant_scope = ? AND generation <= ? AND state NOT IN ('completed', 'failed', 'cancelled', 'uncertain')`,
      ).run(nowMs, grantScope, revokedThrough)
    }
    return { direction: 'outbound', grantId, peerInstanceId, grantScope, revokedThrough, activeEdgeIds }
  }

  #freezeInboundGrantInTx(db: DatabaseSync, grantId: string, nowMs: number): InboundFreezeSnapshot {
    const grantRow = db
      .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'inbound'")
      .get(grantId) as Row | undefined
    if (!grantRow) {
      throw new PeerCoordinatorError('UNKNOWN_GRANT', `unknown inbound grant: ${grantId}`)
    }
    const peerInstanceId = String(grantRow.peer_instance_id)
    const revokedThrough = Math.max(
      Number(grantRow.revoked_through_generation),
      Number(grantRow.active_generation),
    )
    db.prepare(
      `UPDATE peer_grants SET revoked_through_generation = ?, updated_at = ?
       WHERE grant_id = ? AND direction = 'inbound'`,
    ).run(revokedThrough, nowMs, grantId)

    const grantScope = inboundGrantScope(peerInstanceId, grantId)
    const queuedRows = db
      .prepare(
        `SELECT edge_id FROM inbound_edges
         WHERE grant_scope = ? AND generation <= ? AND state = 'queued'`,
      )
      .all(grantScope, revokedThrough) as Row[]
    const queuedEdgeIds = queuedRows.map((r) => String(r.edge_id))

    if (queuedEdgeIds.length > 0) {
      db.prepare(
        `UPDATE inbound_edges SET state = 'cancelled', error_code = 'GRANT_REVOKED', updated_at = ?
         WHERE grant_scope = ? AND generation <= ? AND state = 'queued'`,
      ).run(nowMs, grantScope, revokedThrough)
    }

    const runningRows = db
      .prepare(
        `SELECT edge_id FROM inbound_edges
         WHERE grant_scope = ? AND generation <= ? AND state IN ('running', 'cancelling')`,
      )
      .all(grantScope, revokedThrough) as Row[]
    const runningEdgeIds = runningRows.map((r) => String(r.edge_id))

    if (runningEdgeIds.length > 0) {
      db.prepare(
        `UPDATE inbound_edges SET state = 'cancelling', error_code = 'GRANT_REVOKED', updated_at = ?
         WHERE grant_scope = ? AND generation <= ? AND state IN ('running', 'cancelling')`,
      ).run(nowMs, grantScope, revokedThrough)
    }

    return { direction: 'inbound', grantId, peerInstanceId, grantScope, revokedThrough, queuedEdgeIds, runningEdgeIds }
  }

  async #completeOutboundRevoke(snapshot: OutboundFreezeSnapshot, timeoutMs: number): Promise<RevokeGrantOutcome> {
    const remoteReply = await withTimeout(
      Promise.resolve()
        .then(() =>
          this.#transport.sendRevokeGrant(snapshot.peerInstanceId, {
            grantId: snapshot.grantId,
            revokedThroughGeneration: snapshot.revokedThrough,
            edgeIds: snapshot.activeEdgeIds,
            timeoutMs,
          }),
        )
        .catch(() => undefined),
      timeoutMs,
      this.#closeAbort.signal,
    )

    const ack = remoteReply.timedOut ? undefined : remoteReply.value
    const peerNotified =
      ack !== undefined &&
      ack.persisted === true &&
      ack.grantId === snapshot.grantId &&
      isPositiveSafeInt(ack.revokedThroughGeneration) &&
      ack.revokedThroughGeneration >= snapshot.revokedThrough

    const edgeOutcomes: StopEdgeOutcome[] = []
    const uncertainEdgeIds: string[] = []

    for (const edgeId of snapshot.activeEdgeIds) {
      const rawPerEdge = peerNotified ? ack?.edgeResults?.[edgeId] : undefined
      const perEdge = rawPerEdge && rawPerEdge.edgeId === edgeId ? rawPerEdge : undefined
      const outcome = this.#finalizeOutboundStop(snapshot.grantScope, edgeId, perEdge, 'GRANT_REVOKED')
      edgeOutcomes.push(outcome)
      if (outcome.status === 'uncertain') {
        uncertainEdgeIds.push(edgeId)
      }
    }

    return Object.freeze({
      grantId: snapshot.grantId,
      direction: 'outbound',
      revokedThroughGeneration: snapshot.revokedThrough,
      localPersisted: true,
      peerNotified,
      edgeOutcomes: Object.freeze(edgeOutcomes),
      uncertainEdgeIds: Object.freeze(uncertainEdgeIds),
    })
  }

  async #completeInboundRevoke(snapshot: InboundFreezeSnapshot, timeoutMs: number): Promise<RevokeGrantOutcome> {
    const edgeResults: Record<string, PeerStopEdgeResponse> = {}
    const edgeOutcomes: StopEdgeOutcome[] = []
    const uncertainEdgeIds: string[] = []

    for (const edgeId of snapshot.queuedEdgeIds) {
      edgeResults[edgeId] = Object.freeze({ edgeId, confirmed: true, state: 'cancelled', code: 'GRANT_REVOKED' })
      edgeOutcomes.push(
        Object.freeze({ edgeId, status: 'stopped', state: 'cancelled', confirmed: true, errorCode: 'GRANT_REVOKED' }),
      )
    }

    // Abort all running local jobs under this grant and wait up to `timeoutMs` for confirmed stop.
    const stopResults = await Promise.all(
      snapshot.runningEdgeIds.map((edgeId) =>
        this.#stopLocalInboundEdge(
          snapshot.peerInstanceId,
          snapshot.grantId,
          snapshot.grantScope,
          edgeId,
          'GRANT_REVOKED',
          timeoutMs,
          { kind: 'through', maxGeneration: snapshot.revokedThrough },
        ),
      ),
    )
    for (const res of stopResults) {
      edgeResults[res.edgeId] = res
      const status: StopConfirmationStatus = !res.confirmed
        ? 'uncertain'
        : res.state === 'cancelled'
          ? 'stopped'
          : 'already_terminal'
      edgeOutcomes.push(
        Object.freeze({
          edgeId: res.edgeId,
          status,
          state: res.state,
          confirmed: res.confirmed,
          ...(res.code !== undefined ? { errorCode: res.code } : {}),
        }),
      )
      if (!res.confirmed) uncertainEdgeIds.push(res.edgeId)
    }

    // Notify the sending peer (body-free confirmation) so it stops waiting & does NOT redispatch elsewhere.
    const notifyReply = await withTimeout(
      Promise.resolve()
        .then(() =>
          this.#transport.sendRemoteRevoked(snapshot.peerInstanceId, {
            grantId: snapshot.grantId,
            revokedThroughGeneration: snapshot.revokedThrough,
            edgeResults,
          }),
        )
        .catch(() => undefined),
      timeoutMs,
      this.#closeAbort.signal,
    )

    const ack = notifyReply.timedOut ? undefined : notifyReply.value
    const peerNotified =
      ack !== undefined &&
      ack.acknowledged === true &&
      ack.persisted === true &&
      ack.grantId === snapshot.grantId &&
      isPositiveSafeInt(ack.revokedThroughGeneration) &&
      ack.revokedThroughGeneration >= snapshot.revokedThrough

    return Object.freeze({
      grantId: snapshot.grantId,
      direction: 'inbound',
      revokedThroughGeneration: snapshot.revokedThrough,
      localPersisted: true,
      peerNotified,
      edgeOutcomes: Object.freeze(edgeOutcomes),
      uncertainEdgeIds: Object.freeze(uncertainEdgeIds),
    })
  }

  /** Handles an incoming single-edge stop request from the authenticated sending peer. */
  async handleIncomingStopEdge(
    authenticatedSenderId: string,
    request: PeerStopEdgeRequest,
  ): Promise<PeerStopEdgeResponse> {
    if (this.#closed) {
      return Object.freeze({ edgeId: String(request?.edgeId ?? ''), confirmed: false, state: 'uncertain', code: 'COORDINATOR_CLOSED' })
    }
    if (
      request === null ||
      typeof request !== 'object' ||
      !isValidPeerId(request.grantId) ||
      !isValidPeerId(request.edgeId) ||
      !isPositiveSafeInt(request.generation)
    ) {
      return Object.freeze({
        edgeId: String(request?.edgeId ?? ''),
        confirmed: false,
        state: 'uncertain',
        code: 'INVALID_STOP_REQUEST',
      })
    }
    const grantScope = inboundGrantScope(authenticatedSenderId, request.grantId)
    const reasonCode = request.reason === 'revoked' ? 'GRANT_REVOKED' : 'CANCELLED'
    const effectiveTimeout =
      request.timeoutMs !== undefined && Number.isSafeInteger(request.timeoutMs) && request.timeoutMs > 0
        ? Math.min(this.#stopTimeoutMs, request.timeoutMs)
        : this.#stopTimeoutMs
    try {
      return await this.#stopLocalInboundEdge(
        authenticatedSenderId,
        request.grantId,
        grantScope,
        request.edgeId,
        reasonCode,
        effectiveTimeout,
        { kind: 'exact', generation: request.generation },
      )
    } catch {
      // Cannot guarantee late dispatch won't be accepted -> honestly report `uncertain`.
      return Object.freeze({ edgeId: request.edgeId, confirmed: false, state: 'uncertain', code: 'STOP_UNCONFIRMED' })
    }
  }

  /** Handles an incoming grant revocation notice from the authenticated sending peer (A -> B). */
  async handleIncomingRevokeGrant(
    authenticatedSenderId: string,
    request: PeerRevokeNotice,
  ): Promise<PeerRevokeAck> {
    if (this.#closed) {
      return Object.freeze({
        grantId: String(request?.grantId ?? ''),
        revokedThroughGeneration: Number(request?.revokedThroughGeneration ?? 0),
        persisted: false,
        code: 'COORDINATOR_CLOSED',
        edgeResults: Object.freeze({}),
      })
    }
    if (
      request === null ||
      typeof request !== 'object' ||
      !isValidPeerId(request.grantId) ||
      !isPositiveSafeInt(request.revokedThroughGeneration) ||
      !Array.isArray(request.edgeIds)
    ) {
      return Object.freeze({
        grantId: String(request?.grantId ?? ''),
        revokedThroughGeneration: Number(request?.revokedThroughGeneration ?? 0),
        persisted: false,
        code: 'INVALID_REVOKE_NOTICE',
        edgeResults: Object.freeze({}),
      })
    }
    const grantScope = inboundGrantScope(authenticatedSenderId, request.grantId)
    const nowMs = this.#now()

    const affected = this.#tx((db) => {
      const grantRow = db
        .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'inbound'")
        .get(request.grantId) as Row | undefined
      if (!grantRow || String(grantRow.peer_instance_id) !== authenticatedSenderId) {
        return undefined
      }
      const nextRevoked = Math.max(
        Number(grantRow.revoked_through_generation),
        request.revokedThroughGeneration,
      )
      db.prepare(
        `UPDATE peer_grants SET revoked_through_generation = ?, updated_at = ?
         WHERE grant_id = ? AND direction = 'inbound'`,
      ).run(nextRevoked, nowMs, request.grantId)

      const activeRows = db
        .prepare(
          `SELECT edge_id FROM inbound_edges
           WHERE grant_scope = ? AND generation <= ? AND state NOT IN ('completed', 'failed', 'cancelled', 'uncertain')`,
        )
        .all(grantScope, nextRevoked) as Row[]
      const allEdgeIds = new Set<string>()
      for (const edgeId of request.edgeIds) {
        if (isValidPeerId(edgeId)) allEdgeIds.add(edgeId)
      }
      for (const r of activeRows) allEdgeIds.add(String(r.edge_id))
      return { nextRevoked, edgeIds: [...allEdgeIds] }
    })

    if (!affected) {
      return Object.freeze({
        grantId: request.grantId,
        revokedThroughGeneration: request.revokedThroughGeneration,
        persisted: false,
        code: 'GRANT_UNAUTHORIZED',
        edgeResults: Object.freeze({}),
      })
    }

    this.#cancelResultRetries(
      (entry) =>
        entry.peerInstanceId === authenticatedSenderId &&
        entry.grantId === request.grantId &&
        entry.generation <= affected.nextRevoked,
    )

    const effectiveTimeout =
      request.timeoutMs !== undefined && Number.isSafeInteger(request.timeoutMs) && request.timeoutMs > 0
        ? Math.min(this.#stopTimeoutMs, request.timeoutMs)
        : this.#stopTimeoutMs
    const results = await Promise.all(
      affected.edgeIds.map((edgeId) =>
        this.#stopLocalInboundEdge(
          authenticatedSenderId,
          request.grantId,
          grantScope,
          edgeId,
          'GRANT_REVOKED',
          effectiveTimeout,
          { kind: 'through', maxGeneration: affected.nextRevoked },
        ),
      ),
    )
    const edgeResults: Record<string, PeerStopEdgeResponse> = {}
    for (const r of results) edgeResults[r.edgeId] = r

    return Object.freeze({
      grantId: request.grantId,
      revokedThroughGeneration: affected.nextRevoked,
      persisted: true,
      edgeResults: Object.freeze(edgeResults),
    })
  }

  /**
   * Handles an incoming terminal result notification from the executing peer.
   * Verifies active generation, workspace scope, and strict `remoteJobId` match (never overwrites
   * via `COALESCE` if an existing `remote_job_id` disagrees).
   */
  async handleIncomingEdgeResult(
    authenticatedSenderId: string,
    notice: PeerEdgeResultNotice,
  ): Promise<PeerEdgeResultAck> {
    if (this.#closed) {
      return Object.freeze({ accepted: false, code: 'COORDINATOR_CLOSED' })
    }
    if (
      notice === null ||
      typeof notice !== 'object' ||
      !isValidPeerId(notice.grantId) ||
      !isValidPeerId(notice.edgeId) ||
      !isValidPeerId(notice.remoteJobId) ||
      !OUTBOUND_TERMINAL.has(notice.state) ||
      (notice.resultText !== undefined && typeof notice.resultText !== 'string') ||
      (notice.errorCode !== undefined && typeof notice.errorCode !== 'string') ||
      !isPositiveSafeInt(notice.generation)
    ) {
      return Object.freeze({ accepted: false, code: 'INVALID_RESULT_NOTICE' })
    }
    const grantScope = outboundGrantScope(authenticatedSenderId, notice.grantId)
    const nowMs = this.#now()

    const outcome = this.#tx((db) => {
      const grantRow = db
        .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'outbound'")
        .get(notice.grantId) as Row | undefined
      if (!grantRow || String(grantRow.peer_instance_id) !== authenticatedSenderId) {
        return { accepted: false as const, code: 'GRANT_UNAUTHORIZED' }
      }
      const revokedThrough = Number(grantRow.revoked_through_generation)
      const activeGen = Number(grantRow.active_generation)
      if (notice.generation <= revokedThrough || notice.generation < activeGen) {
        return { accepted: false as const, code: 'GRANT_REVOKED' }
      }
      if (notice.generation > activeGen) {
        return { accepted: false as const, code: 'GENERATION_MISMATCH' }
      }

      const row = db
        .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, notice.edgeId) as Row | undefined
      if (!row) {
        return { accepted: false as const, code: 'UNKNOWN_EDGE' }
      }
      if (
        Number(row.generation) !== notice.generation ||
        Number(row.generation) <= revokedThrough ||
        Number(row.generation) !== activeGen
      ) {
        return { accepted: false as const, code: 'GRANT_REVOKED' }
      }
      const grantRefs = parseWorkspaceRefs(String(grantRow.workspace_refs))
      if (!workspaceAllowed(grantRefs, String(row.workspace_ref))) {
        return { accepted: false as const, code: 'WORKSPACE_FORBIDDEN' }
      }
      if (
        row.remote_job_id !== null &&
        row.remote_job_id !== undefined &&
        String(row.remote_job_id) !== notice.remoteJobId
      ) {
        return { accepted: false as const, code: 'REMOTE_JOB_ID_MISMATCH' }
      }
      const curState = String(row.state) as OutboundEdgeState
      if (isOutboundTerminal(curState) || curState === 'cancelling') {
        return { accepted: false as const, code: 'EDGE_ALREADY_ENDED' }
      }

      const nextState = notice.state
      const resultText = nextState === 'completed' ? (notice.resultText ?? '') : null
      const errorCode = nextState === 'completed' ? null : notice.errorCode ??
        (nextState === 'failed' ? 'REMOTE_FAILED' : nextState === 'cancelled' ? 'CANCELLED' : 'STOP_UNCONFIRMED')
      db.prepare(
        `UPDATE outbound_edges
         SET remote_job_id = ?, state = ?, result_text = ?, error_code = ?, updated_at = ?
         WHERE grant_scope = ? AND edge_id = ?`,
      ).run(
        row.remote_job_id !== null && row.remote_job_id !== undefined ? String(row.remote_job_id) : notice.remoteJobId,
        nextState,
        resultText,
        errorCode,
        nowMs,
        grantScope,
        notice.edgeId,
      )

      const updated = db
        .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, notice.edgeId) as Row
      return { accepted: true as const, record: rowToOutbound(updated) }
    })

    if (!outcome.accepted) {
      return Object.freeze({ accepted: false, code: outcome.code })
    }
    this.#notifyOutboundWaiters(outcome.record)
    return Object.freeze({ accepted: true })
  }

  /**
   * Handles an upward revocation notification from the receiving peer (B revoked inbound grant).
   * Persists revocation on A's outbound grant, independently clears `redispatchAllowed = false`
   * on ALL edges in invalidated generations (preserving already-verified terminal states), and
   * immediately terminates active waits.
   */
  async handleIncomingRemoteRevoked(
    authenticatedSenderId: string,
    notice: PeerRemoteRevokedNotice,
  ): Promise<PeerRemoteRevokedAck> {
    if (this.#closed) {
      return Object.freeze({
        acknowledged: false,
        persisted: false,
        grantId: String(notice?.grantId ?? ''),
        revokedThroughGeneration: Number(notice?.revokedThroughGeneration ?? 0),
        code: 'COORDINATOR_CLOSED',
      })
    }
    if (
      notice === null ||
      typeof notice !== 'object' ||
      !isValidPeerId(notice.grantId) ||
      !isPositiveSafeInt(notice.revokedThroughGeneration)
    ) {
      return Object.freeze({
        acknowledged: false,
        persisted: false,
        grantId: String(notice?.grantId ?? ''),
        revokedThroughGeneration: Number(notice?.revokedThroughGeneration ?? 0),
        code: 'INVALID_REVOKE_NOTICE',
      })
    }
    const grantScope = outboundGrantScope(authenticatedSenderId, notice.grantId)
    const nowMs = this.#now()

    const txResult = this.#tx((db) => {
      const grantRow = db
        .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'outbound'")
        .get(notice.grantId) as Row | undefined
      if (!grantRow || String(grantRow.peer_instance_id) !== authenticatedSenderId) {
        return undefined
      }
      const nextRevoked = Math.max(
        Number(grantRow.revoked_through_generation),
        notice.revokedThroughGeneration,
      )
      db.prepare(
        `UPDATE peer_grants SET revoked_through_generation = ?, updated_at = ?
         WHERE grant_id = ? AND direction = 'outbound'`,
      ).run(nextRevoked, nowMs, notice.grantId)

      // Independently disallow redispatch for ALL edges of invalidated generations, including already-terminal ones!
      db.prepare(
        `UPDATE outbound_edges
         SET redispatch_allowed = 0, updated_at = ?
         WHERE grant_scope = ? AND generation <= ?`,
      ).run(nowMs, grantScope, nextRevoked)

      const activeRows = db
        .prepare(
          `SELECT * FROM outbound_edges
           WHERE grant_scope = ? AND generation <= ? AND state NOT IN ('completed', 'failed', 'cancelled', 'uncertain')`,
        )
        .all(grantScope, nextRevoked) as Row[]

      const finalized: OutboundEdgeRecord[] = []
      const edgeResults = notice.edgeResults ?? {}
      for (const row of activeRows) {
        const edgeId = String(row.edge_id)
        const rawStop = edgeResults[edgeId]
        const remoteStop = rawStop && rawStop.edgeId === edgeId ? rawStop : undefined
        const nextState: OutboundEdgeState =
          remoteStop && remoteStop.confirmed && remoteStop.state === 'cancelled'
            ? 'cancelled'
            : remoteStop && remoteStop.confirmed && isInboundTerminal(remoteStop.state) && remoteStop.state !== 'uncertain'
              ? remoteStop.state
              : 'uncertain'
        db.prepare(
          `UPDATE outbound_edges
           SET state = ?, error_code = 'PEER_GRANT_REVOKED', redispatch_allowed = 0, updated_at = ?
           WHERE grant_scope = ? AND edge_id = ?`,
        ).run(nextState, nowMs, grantScope, edgeId)
        const after = db
          .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
          .get(grantScope, edgeId) as Row
        finalized.push(rowToOutbound(after))
      }
      return { nextRevoked, finalized }
    })

    if (!txResult) {
      return Object.freeze({
        acknowledged: false,
        persisted: false,
        grantId: notice.grantId,
        revokedThroughGeneration: notice.revokedThroughGeneration,
        code: 'GRANT_UNAUTHORIZED',
      })
    }
    for (const rec of txResult.finalized) {
      this.#notifyOutboundWaiters(rec)
    }
    return Object.freeze({
      acknowledged: true,
      persisted: true,
      grantId: notice.grantId,
      revokedThroughGeneration: txResult.nextRevoked,
    })
  }

  /** Stops all in-flight timers/executors and closes the SQLite handle cleanly. */
  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#closeAbort.abort('COORDINATOR_CLOSED')
    if (this.#resultRetrySignal && this.#onResultRetryAbort) {
      this.#resultRetrySignal.removeEventListener('abort', this.#onResultRetryAbort)
    }
    this.#cancelResultRetries(() => true)
    this.#inboundQueue.length = 0
    for (const timer of this.#outboundDeadlineTimers.values()) {
      clearTimeout(timer)
    }
    this.#outboundDeadlineTimers.clear()
    for (const entry of this.#runningInbound.values()) {
      entry.abort.abort('COORDINATOR_CLOSED')
      entry.resolveSettled()
    }
    this.#runningInbound.clear()
    this.#stoppingInbound.clear()
    this.#dispatching.clear()
    this.#peerLinks.clear()
    for (const set of this.#outboundWaiters.values()) {
      for (const w of set) {
        w.reject(new PeerCoordinatorError('COORDINATOR_CLOSED', 'peer coordinator closed'))
      }
    }
    this.#outboundWaiters.clear()
    if (this.#db !== null) {
      try {
        this.#db.close()
      } finally {
        this.#db = null
        this.#ledgerOwner?.close()
      }
    }
  }

  #armOutboundDeadlineWatchdog(
    peerInstanceId: string,
    grantId: string,
    edgeId: string,
    deadline: number,
    keepAlive = false,
  ): void {
    if (this.#closed || !isPositiveSafeInt(deadline)) return
    const key = edgeMapKey(outboundGrantScope(peerInstanceId, grantId), edgeId)
    const existing = this.#outboundDeadlineTimers.get(key)
    if (existing !== undefined) {
      if (keepAlive) existing.ref?.()
      return
    }
    const delayMs = Math.max(1, Math.min(2_147_483_647, deadline - this.#now()))
    const timer = setTimeout(() => {
      this.#outboundDeadlineTimers.delete(key)
      void this.#onOutboundDeadlineTimer(peerInstanceId, grantId, edgeId, deadline).catch(() => undefined)
    }, delayMs)
    if (!keepAlive && !this.#outboundWaiters.has(key)) {
      timer.unref?.()
    }
    this.#outboundDeadlineTimers.set(key, timer)
  }

  #clearOutboundDeadlineTimer(grantScope: string, edgeId: string): void {
    const key = edgeMapKey(grantScope, edgeId)
    const timer = this.#outboundDeadlineTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.#outboundDeadlineTimers.delete(key)
    }
  }

  async #onOutboundDeadlineTimer(
    peerInstanceId: string,
    grantId: string,
    edgeId: string,
    deadline: number,
  ): Promise<void> {
    if (this.#closed) return
    const current = this.getOutboundEdge(peerInstanceId, grantId, edgeId)
    if (!current || isOutboundTerminal(current.state)) return

    if (this.#now() < deadline) {
      this.#armOutboundDeadlineWatchdog(peerInstanceId, grantId, edgeId, deadline)
      return
    }

    // Deadline reached while still non-terminal: first try bounded status query (in case result notice was lost).
    if (typeof this.#transport.sendQueryEdge === 'function' && this.peerLinkState(peerInstanceId) !== 'disconnected') {
      await this.reconcileOutboundEdge(peerInstanceId, grantId, edgeId, { stopTimeoutMs: this.#stopTimeoutMs }).catch(
        () => undefined,
      )
      if (this.#closed) return
      const afterQuery = this.getOutboundEdge(peerInstanceId, grantId, edgeId)
      if (!afterQuery || isOutboundTerminal(afterQuery.state)) return
    }

    // Still non-terminal past deadline -> issue bounded stop and finalize (or `uncertain`), waking waiters.
    const grantScope = outboundGrantScope(peerInstanceId, grantId)
    const prep = this.#tx((db) => {
      const row = db
        .prepare('SELECT state, generation FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, edgeId) as Row | undefined
      if (!row || isOutboundTerminal(String(row.state) as OutboundEdgeState)) return undefined
      db.prepare(
        `UPDATE outbound_edges SET state = 'cancelling', error_code = 'ENVELOPE_EXPIRED', updated_at = ?
         WHERE grant_scope = ? AND edge_id = ?`,
      ).run(this.#now(), grantScope, edgeId)
      return Number(row.generation)
    })
    if (prep === undefined) return

    const reply = await withTimeout(
      Promise.resolve()
        .then(() =>
          this.#transport.sendStopEdge(peerInstanceId, {
            grantId,
            generation: prep,
            edgeId,
            reason: 'cancelled',
            timeoutMs: this.#stopTimeoutMs,
          }),
        )
        .catch(() => undefined),
      this.#stopTimeoutMs,
      this.#closeAbort.signal,
    )
    if (this.#closed) return
    const validReply = !reply.timedOut && reply.value && reply.value.edgeId === edgeId ? reply.value : undefined
    this.#finalizeOutboundStop(grantScope, edgeId, validReply, 'ENVELOPE_EXPIRED')
  }

  #applyReconciledTerminal(
    grantScope: string,
    peerInstanceId: string,
    grantId: string,
    edgeId: string,
    reply: PeerQueryEdgeResponse,
  ): OutboundEdgeRecord | undefined {
    const nowMs = this.#now()
    const updated = this.#tx((db) => {
      const row = db
        .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, edgeId) as Row | undefined
      if (!row) return undefined
      const curState = String(row.state) as OutboundEdgeState
      if (isVerifiedOutboundTerminal(curState)) return rowToOutbound(row)

      if (!matchesQueryJob(reply, typeof row.remote_job_id === 'string' ? row.remote_job_id : undefined)) {
        return rowToOutbound(row)
      }

      const grantRow = db
        .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'outbound'")
        .get(grantId) as Row | undefined
      const grantValidForBody =
        grantRow !== undefined &&
        String(grantRow.peer_instance_id) === peerInstanceId &&
        Number(row.generation) > Number(grantRow.revoked_through_generation) &&
        Number(row.generation) === Number(grantRow.active_generation) &&
        workspaceAllowed(parseWorkspaceRefs(String(grantRow.workspace_refs)), String(row.workspace_ref))

      const remoteJobId =
        row.remote_job_id !== null && row.remote_job_id !== undefined
          ? String(row.remote_job_id)
          : reply.remoteJobId !== undefined && isValidPeerId(reply.remoteJobId)
            ? reply.remoteJobId
            : null
      const nextState = reply.state as OutboundEdgeState
      const resultText =
        nextState === 'completed' && grantValidForBody && reply.resultText !== undefined ? reply.resultText : null
      const errorCode =
        nextState === 'completed' ? null : (reply.errorCode ?? reply.code ?? (nextState === 'failed' ? 'REMOTE_FAILED' : 'CANCELLED'))

      db.prepare(
        `UPDATE outbound_edges
         SET remote_job_id = ?, state = ?, result_text = ?, error_code = ?, updated_at = ?
         WHERE grant_scope = ? AND edge_id = ?`,
      ).run(remoteJobId, nextState, resultText, errorCode, nowMs, grantScope, edgeId)
      return rowToOutbound(
        db.prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?').get(grantScope, edgeId) as Row,
      )
    })
    if (updated && isOutboundTerminal(updated.state)) {
      this.#notifyOutboundWaiters(updated)
    }
    return updated
  }

  async #reconcileViaStop(
    peerInstanceId: string,
    grantId: string,
    grantScope: string,
    generation: number,
    edgeId: string,
    timeoutMs: number,
  ): Promise<OutboundEdgeRecord> {
    const reply = await withTimeout(
      Promise.resolve()
        .then(() =>
          this.#transport.sendStopEdge(peerInstanceId, {
            grantId,
            generation,
            edgeId,
            reason: 'cancelled',
            timeoutMs,
          }),
        )
        .catch(() => undefined),
      timeoutMs,
      this.#closeAbort.signal,
    )
    const validReply = !reply.timedOut && reply.value && reply.value.edgeId === edgeId ? reply.value : undefined
    if (validReply && validReply.confirmed && isInboundTerminal(validReply.state) && validReply.state !== 'uncertain') {
      const updated = this.#applyReconciledTerminal(grantScope, peerInstanceId, grantId, edgeId, {
        found: true,
        edgeId,
        state: validReply.state,
        confirmed: true,
        ...(validReply.code !== undefined ? { code: validReply.code } : {}),
      })
      if (updated) return updated
    }
    this.#finalizeOutboundStop(grantScope, edgeId, undefined, 'STOP_UNCONFIRMED')
    return this.getOutboundEdge(peerInstanceId, grantId, edgeId)!
  }

  #finalizeOutboundStop(
    grantScope: string,
    edgeId: string,
    remoteStop: PeerStopEdgeResponse | undefined,
    reasonCode: string,
  ): StopEdgeOutcome {
    if (this.#closed) {
      return Object.freeze({
        edgeId,
        status: 'uncertain',
        state: 'uncertain',
        confirmed: false,
        errorCode: 'COORDINATOR_CLOSED',
      })
    }
    const nowMs = this.#now()
    const finalized = this.#tx<{ outcome: StopEdgeOutcome; record: OutboundEdgeRecord | undefined }>((db) => {
      const row = db
        .prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, edgeId) as Row | undefined
      if (!row) {
        return {
          outcome: Object.freeze({
            edgeId,
            status: 'uncertain' as const,
            state: 'uncertain' as const,
            confirmed: false,
            errorCode: 'UNKNOWN_EDGE',
          }),
          record: undefined,
        }
      }
      const curState = String(row.state) as OutboundEdgeState
      const matchedStop = remoteStop?.edgeId === edgeId ? remoteStop : undefined
      // A later generation revoke can supply the proof missing from an earlier cancel.
      if (isVerifiedOutboundTerminal(curState) || (curState === 'uncertain' && !matchedStop?.confirmed)) {
        const rec = rowToOutbound(row)
        return {
          outcome: Object.freeze({
            edgeId,
            status: (curState === 'uncertain' ? 'uncertain' : 'already_terminal') as StopConfirmationStatus,
            state: curState,
            confirmed: curState !== 'uncertain',
            ...(rec.errorCode !== undefined ? { errorCode: rec.errorCode } : {}),
          }),
          record: rec,
        }
      }

      if (matchedStop && matchedStop.confirmed && matchedStop.state === 'cancelled') {
        db.prepare(
          `UPDATE outbound_edges SET state = 'cancelled', error_code = ?, updated_at = ?
           WHERE grant_scope = ? AND edge_id = ?`,
        ).run(reasonCode, nowMs, grantScope, edgeId)
        const rec = rowToOutbound(
          db.prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?').get(grantScope, edgeId) as Row,
        )
        return {
          outcome: Object.freeze({
            edgeId,
            status: 'stopped' as const,
            state: 'cancelled' as const,
            confirmed: true,
            errorCode: reasonCode,
          }),
          record: rec,
        }
      }

      if (matchedStop && matchedStop.confirmed && (matchedStop.state === 'completed' || matchedStop.state === 'failed')) {
        db.prepare(
          `UPDATE outbound_edges SET state = ?, error_code = COALESCE(error_code, ?), updated_at = ?
           WHERE grant_scope = ? AND edge_id = ?`,
        ).run(matchedStop.state, matchedStop.code ?? null, nowMs, grantScope, edgeId)
        const rec = rowToOutbound(
          db.prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?').get(grantScope, edgeId) as Row,
        )
        return {
          outcome: Object.freeze({
            edgeId,
            status: 'already_terminal' as const,
            state: matchedStop.state,
            confirmed: true,
            ...(rec.errorCode !== undefined ? { errorCode: rec.errorCode } : {}),
          }),
          record: rec,
        }
      }

      // Peer disconnected, timed out, or failed to confirm stop -> strictly `uncertain`, NEVER `stopped`!
      db.prepare(
        `UPDATE outbound_edges SET state = 'uncertain', error_code = 'STOP_UNCONFIRMED', updated_at = ?
         WHERE grant_scope = ? AND edge_id = ?`,
      ).run(nowMs, grantScope, edgeId)
      const rec = rowToOutbound(
        db.prepare('SELECT * FROM outbound_edges WHERE grant_scope = ? AND edge_id = ?').get(grantScope, edgeId) as Row,
      )
      return {
        outcome: Object.freeze({
          edgeId,
          status: 'uncertain' as const,
          state: 'uncertain' as const,
          confirmed: false,
          errorCode: 'STOP_UNCONFIRMED',
        }),
        record: rec,
      }
    })

    if (finalized.record && isOutboundTerminal(finalized.record.state)) {
      this.#notifyOutboundWaiters(finalized.record)
    }
    return finalized.outcome
  }

  async #stopLocalInboundEdge(
    peerInstanceId: string,
    grantId: string,
    grantScope: string,
    edgeId: string,
    reasonCode: string,
    timeoutMs: number,
    genConstraint: GenerationStopConstraint,
  ): Promise<PeerStopEdgeResponse> {
    if (this.#closed) {
      return Object.freeze({ edgeId, confirmed: false, state: 'uncertain', code: 'COORDINATOR_CLOSED' })
    }
    const nowMs = this.#now()
    const check = this.#tx((db) => {
      const grantRow = db
        .prepare("SELECT * FROM peer_grants WHERE grant_id = ? AND direction = 'inbound'")
        .get(grantId) as Row | undefined
      if (!grantRow || String(grantRow.peer_instance_id) !== peerInstanceId) {
        return { kind: 'uncertain' as const, code: 'GRANT_UNAUTHORIZED' }
      }
      const activeGen = Number(grantRow.active_generation)
      const revokedThrough = Number(grantRow.revoked_through_generation)

      const row = db
        .prepare('SELECT * FROM inbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, edgeId) as Row | undefined
      if (!row) {
        if (genConstraint.kind === 'exact') {
          // Reject unverifiable future generation stops as `uncertain`.
          if (genConstraint.generation > activeGen) {
            return { kind: 'uncertain' as const, code: 'GENERATION_MISMATCH' }
          }
          // Persist early-cancel tombstone in THIS SAME transaction so late dispatches are guaranteed 0-exec.
          db.prepare(
            `INSERT OR IGNORE INTO inbound_cancel_tombstones
              (grant_scope, generation, edge_id, peer_instance_id, grant_id, reason_code, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(grantScope, genConstraint.generation, edgeId, peerInstanceId, grantId, reasonCode, nowMs)
          return { kind: 'tombstoned' as const, code: reasonCode }
        }
        // Revocation range stop: confirmed absent only when `revoked_through_generation` is already persisted.
        if (revokedThrough >= genConstraint.maxGeneration) {
          return { kind: 'tombstoned' as const, code: reasonCode }
        }
        return { kind: 'uncertain' as const, code: 'STOP_UNCONFIRMED' }
      }

      const rowGen = Number(row.generation)
      if (genConstraint.kind === 'exact' && rowGen !== genConstraint.generation) {
        return { kind: 'uncertain' as const, code: 'GENERATION_MISMATCH' }
      }
      if (genConstraint.kind === 'through' && rowGen > genConstraint.maxGeneration) {
        return { kind: 'uncertain' as const, code: 'GENERATION_MISMATCH' }
      }

      const state = String(row.state) as InboundEdgeState
      if (isInboundTerminal(state)) {
        return { kind: 'terminal' as const, state, code: row.error_code !== null ? String(row.error_code) : undefined }
      }
      if (state === 'queued') {
        db.prepare(
          `UPDATE inbound_edges SET state = 'cancelled', error_code = ?, updated_at = ?
           WHERE grant_scope = ? AND edge_id = ? AND state = 'queued'`,
        ).run(reasonCode, nowMs, grantScope, edgeId)
        return { kind: 'queued_cancelled' as const }
      }
      db.prepare(
        `UPDATE inbound_edges SET state = 'cancelling', error_code = ?, updated_at = ?
         WHERE grant_scope = ? AND edge_id = ? AND state IN ('running', 'cancelling')`,
      ).run(reasonCode, nowMs, grantScope, edgeId)
      return { kind: 'running' as const }
    })

    if (check.kind === 'uncertain') {
      return Object.freeze({ edgeId, confirmed: false, state: 'uncertain', code: check.code })
    }
    if (check.kind === 'tombstoned') {
      return Object.freeze({ edgeId, confirmed: true, state: 'cancelled', code: check.code })
    }
    if (check.kind === 'terminal') {
      return Object.freeze({
        edgeId,
        confirmed: check.state !== 'uncertain',
        state: check.state,
        ...(check.code !== undefined ? { code: check.code } : {}),
      })
    }
    if (check.kind === 'queued_cancelled') {
      this.#dropQueuedForScope(grantScope, new Set([edgeId]))
      return Object.freeze({ edgeId, confirmed: true, state: 'cancelled', code: reasonCode })
    }

    const key = edgeMapKey(grantScope, edgeId)
    const inFlightStop = this.#stoppingInbound.get(key)
    if (inFlightStop) {
      const joined = await withTimeout(inFlightStop, timeoutMs, this.#closeAbort.signal)
      if (joined.timedOut) {
        return Object.freeze({ edgeId, confirmed: false, state: 'uncertain', code: 'STOP_UNCONFIRMED' })
      }
      return joined.value
    }

    const running = this.#runningInbound.get(key)
    if (!running) {
      // No live local handle (e.g., recovered orphan): cannot prove stop -> strictly `uncertain`.
      this.#markInboundUncertain(grantScope, edgeId, 'STOP_UNCONFIRMED')
      return Object.freeze({ edgeId, confirmed: false, state: 'uncertain', code: 'STOP_UNCONFIRMED' })
    }

    const stopPromise = (async (): Promise<PeerStopEdgeResponse> => {
      running.abort.abort(reasonCode)
      const waited = await withTimeout(running.settled, timeoutMs, this.#closeAbort.signal)
      if (this.#closed) {
        return Object.freeze({ edgeId, confirmed: false, state: 'uncertain', code: 'COORDINATOR_CLOSED' })
      }
      if (waited.timedOut) {
        // Timeout does NOT treat executor as stopped; mark `uncertain` and let executor finish on its own.
        this.#markInboundUncertain(grantScope, edgeId, 'STOP_UNCONFIRMED')
        return Object.freeze({ edgeId, confirmed: false, state: 'uncertain', code: 'STOP_UNCONFIRMED' })
      }
      if (running.settlementFailed) {
        this.#markInboundUncertain(grantScope, edgeId, 'SETTLEMENT_FAILED')
        return Object.freeze({ edgeId, confirmed: false, state: 'uncertain', code: 'SETTLEMENT_FAILED' })
      }
      const after = this.#liveDb()
        .prepare('SELECT state, error_code FROM inbound_edges WHERE grant_scope = ? AND edge_id = ?')
        .get(grantScope, edgeId) as Row | undefined
      const finalState = (after ? String(after.state) : 'uncertain') as InboundEdgeState
      return Object.freeze({
        edgeId,
        confirmed: finalState !== 'uncertain' && isInboundTerminal(finalState),
        state: finalState,
        ...(after?.error_code !== null && after?.error_code !== undefined ? { code: String(after.error_code) } : {}),
      })
    })().finally(() => {
      if (this.#stoppingInbound.get(key) === stopPromise) {
        this.#stoppingInbound.delete(key)
      }
    })

    this.#stoppingInbound.set(key, stopPromise)
    return stopPromise
  }

  #markInboundUncertain(grantScope: string, edgeId: string, errorCode = 'STOP_UNCONFIRMED'): void {
    if (this.#closed) return
    this.#tx((db) => {
      db.prepare(
        `UPDATE inbound_edges SET state = 'uncertain', error_code = ?, updated_at = ?
         WHERE grant_scope = ? AND edge_id = ? AND state NOT IN ('completed', 'failed', 'cancelled', 'uncertain')`,
      ).run(errorCode, this.#now(), grantScope, edgeId)
    })
  }

  #dropQueuedForScope(grantScope: string, edgeIds: ReadonlySet<string>): void {
    for (let i = this.#inboundQueue.length - 1; i >= 0; i--) {
      const item = this.#inboundQueue[i]
      if (item && item.grantScope === grantScope && edgeIds.has(item.edgeId)) {
        this.#inboundQueue.splice(i, 1)
      }
    }
  }

  #notifyOutboundWaiters(record: OutboundEdgeRecord): void {
    this.#clearOutboundDeadlineTimer(record.grantScope, record.edgeId)
    const key = edgeMapKey(record.grantScope, record.edgeId)
    this.#dispatching.delete(key)
    const set = this.#outboundWaiters.get(key)
    if (!set) return
    this.#outboundWaiters.delete(key)
    for (const waiter of set) {
      waiter.resolve(record)
    }
  }

  #scheduleInboundPump(): void {
    if (this.#closed || this.#pumpScheduled) return
    this.#pumpScheduled = true
    queueMicrotask(() => {
      this.#pumpScheduled = false
      this.#pumpInboundQueue()
    })
  }

  #pumpInboundQueue(): void {
    if (this.#closed) return
    while (this.#activeSlots < this.#maxSlots && this.#inboundQueue.length > 0) {
      const item = this.#inboundQueue.shift()
      if (!item) break
      void this.#runInboundItem(item).catch(() => {
        /* outer failure guard already handled inside #runInboundItem */
      })
    }
  }

  async #runInboundItem(item: QueuedInboundItem): Promise<void> {
    if (this.#closed) return
    const peerInstanceId = item.envelope.trace[item.envelope.trace.length - 1] ?? item.envelope.originId
    const nowMs = this.#now()

    // Re-check queue state, active grant generation, workspace scope, and deadline BEFORE occupying a slot.
    let admitted:
      | { readonly kind: 'skip' }
      | { readonly kind: 'expired' }
      | { readonly kind: 'start' }
    try {
      admitted = this.#tx<
        | { readonly kind: 'skip' }
        | { readonly kind: 'expired' }
        | { readonly kind: 'start' }
      >((db) => {
        const row = db
          .prepare('SELECT state, generation, deadline FROM inbound_edges WHERE grant_scope = ? AND edge_id = ?')
          .get(item.grantScope, item.edgeId) as Row | undefined
        if (!row || String(row.state) !== 'queued') return { kind: 'skip' }

        const grantRow = db
          .prepare(
            `SELECT peer_instance_id, revoked_through_generation, active_generation, workspace_refs, max_hops
             FROM peer_grants WHERE grant_id = ? AND direction = 'inbound'`,
          )
          .get(item.envelope.grantId) as Row | undefined
        const grantRevokedOrRotated =
          !grantRow ||
          String(grantRow.peer_instance_id) !== peerInstanceId ||
          item.envelope.generation <= Number(grantRow.revoked_through_generation) ||
          item.envelope.generation !== Number(grantRow.active_generation)
        if (grantRevokedOrRotated) {
          db.prepare(
            `UPDATE inbound_edges SET state = 'cancelled', error_code = 'GRANT_REVOKED', updated_at = ?
             WHERE grant_scope = ? AND edge_id = ? AND state = 'queued'`,
          ).run(nowMs, item.grantScope, item.edgeId)
          return { kind: 'skip' }
        }
        const grantRefs = parseWorkspaceRefs(String(grantRow.workspace_refs))
        if (!workspaceAllowed(grantRefs, item.envelope.workspaceRef)) {
          db.prepare(
            `UPDATE inbound_edges SET state = 'cancelled', error_code = 'WORKSPACE_FORBIDDEN', updated_at = ?
             WHERE grant_scope = ? AND edge_id = ? AND state = 'queued'`,
          ).run(nowMs, item.grantScope, item.edgeId)
          return { kind: 'skip' }
        }
        if (item.envelope.hop > Math.min(Number(grantRow.max_hops), item.envelope.maxHops)) {
          db.prepare(
            `UPDATE inbound_edges SET state = 'cancelled', error_code = 'HOP_LIMIT', updated_at = ?
             WHERE grant_scope = ? AND edge_id = ? AND state = 'queued'`,
          ).run(nowMs, item.grantScope, item.edgeId)
          return { kind: 'skip' }
        }

        if (item.envelope.deadline <= nowMs) {
          db.prepare(
            `UPDATE inbound_edges SET state = 'failed', error_code = 'ENVELOPE_EXPIRED', updated_at = ?
             WHERE grant_scope = ? AND edge_id = ? AND state = 'queued'`,
          ).run(nowMs, item.grantScope, item.edgeId)
          return { kind: 'expired' }
        }

        db.prepare(
          `UPDATE inbound_edges SET state = 'running', updated_at = ?
           WHERE grant_scope = ? AND edge_id = ? AND state = 'queued'`,
        ).run(nowMs, item.grantScope, item.edgeId)
        return { kind: 'start' }
      })
    } catch {
      try {
        this.#markInboundUncertain(item.grantScope, item.edgeId, 'SETTLEMENT_FAILED')
      } catch {
        /* best-effort */
      }
      this.#scheduleInboundPump()
      return
    }

    if (admitted.kind !== 'start') {
      if (admitted.kind === 'expired') {
        this.#pushEdgeResultWithRetry(peerInstanceId, {
          grantId: item.envelope.grantId,
          generation: item.envelope.generation,
          edgeId: item.edgeId,
          remoteJobId: item.localJobId,
          state: 'failed',
          errorCode: 'ENVELOPE_EXPIRED',
        })
      }
      this.#scheduleInboundPump()
      return
    }

    // Acquire execution slot cleanly.
    this.#activeSlots += 1
    this.#inboundSlotAcquisitions += 1
    if (this.#activeSlots > this.#peakActiveSlots) {
      this.#peakActiveSlots = this.#activeSlots
    }

    const abort = new AbortController()
    let settledResolved = false
    let resolveSettledRaw!: () => void
    const settled = new Promise<void>((resolve) => {
      resolveSettledRaw = resolve
    })
    const resolveSettled = (): void => {
      if (settledResolved) return
      settledResolved = true
      resolveSettledRaw()
    }

    const key = edgeMapKey(item.grantScope, item.edgeId)
    const entry: RunningInboundEntry = {
      grantScope: item.grantScope,
      edgeId: item.edgeId,
      localJobId: item.localJobId,
      grantId: item.envelope.grantId,
      generation: item.envelope.generation,
      peerInstanceId,
      abort,
      settled,
      resolveSettled,
      settlementFailed: false,
    }
    this.#runningInbound.set(key, entry)

    const remainingMs = Math.min(2_147_483_647, Math.max(1, item.envelope.deadline - this.#now()))
    const deadlineTimer = setTimeout(() => {
      abort.abort('ENVELOPE_EXPIRED')
    }, remainingMs)
    deadlineTimer.unref?.()

    let execResult: Awaited<ReturnType<InboundExecutor>> | undefined
    let execError: unknown
    let failed = false
    try {
      this.#executorInvocations += 1
      execResult = await this.#executor({
        localJobId: item.localJobId,
        envelope: item.envelope,
        text: item.text,
        signal: abort.signal,
      })
    } catch (err) {
      failed = true
      execError = err
    } finally {
      clearTimeout(deadlineTimer)
      this.#runningInbound.delete(key)
      this.#activeSlots = Math.max(0, this.#activeSlots - 1)
    }

    if (this.#closed) {
      resolveSettled()
      return
    }

    type FinalizedOutcome =
      | { readonly kind: 'noop' }
      | { readonly kind: 'notify'; readonly state: 'completed'; readonly resultText: string }
      | { readonly kind: 'notify'; readonly state: 'failed' | 'cancelled' | 'uncertain'; readonly errorCode: string }

    let finalized: FinalizedOutcome = { kind: 'noop' }
    try {
      finalized = this.#tx<FinalizedOutcome>((db) => {
        const row = db
          .prepare('SELECT state, error_code FROM inbound_edges WHERE grant_scope = ? AND edge_id = ?')
          .get(item.grantScope, item.edgeId) as Row | undefined
        if (!row) return { kind: 'noop' }
        const curState = String(row.state) as InboundEdgeState
        if (isInboundTerminal(curState)) {
          // Already marked `uncertain` or terminal; never overwrite terminal state or forward late body.
          return { kind: 'noop' }
        }

        const grantRow = db
          .prepare(
            `SELECT peer_instance_id, revoked_through_generation, active_generation, workspace_refs
             FROM peer_grants WHERE grant_id = ? AND direction = 'inbound'`,
          )
          .get(item.envelope.grantId) as Row | undefined
        const grantInvalid =
          !grantRow ||
          String(grantRow.peer_instance_id) !== peerInstanceId ||
          item.envelope.generation <= Number(grantRow.revoked_through_generation) ||
          item.envelope.generation !== Number(grantRow.active_generation) ||
          !workspaceAllowed(parseWorkspaceRefs(String(grantRow.workspace_refs)), item.envelope.workspaceRef)
        const finishMs = this.#now()
        const stopping =
          grantInvalid ||
          curState === 'cancelling' ||
          (abort.signal.aborted && abort.signal.reason !== 'ENVELOPE_EXPIRED')
        const expired =
          (abort.signal.aborted && abort.signal.reason === 'ENVELOPE_EXPIRED') ||
          finishMs >= item.envelope.deadline

        // An adapter can finish waiting without proof that the underlying turn stopped.
        // Preserve that distinction even during revocation. The stop RPC carries its own ack.
        if (execResult?.state === 'uncertain' || (execResult?.state === 'cancelled' && !stopping && !expired)) {
          const state = execResult.state
          const code = toSafeErrorCode({ code: execResult.errorCode }, state === 'uncertain' ? 'STOP_UNCONFIRMED' : 'CANCELLED')
          db.prepare(
            `UPDATE inbound_edges SET state = ?, result_text = NULL, error_code = ?, updated_at = ?
             WHERE grant_scope = ? AND edge_id = ?`,
          ).run(state, code, finishMs, item.grantScope, item.edgeId)
          return stopping ? { kind: 'noop' } : { kind: 'notify', state, errorCode: code }
        }

        if (stopping) {
          const reason = grantInvalid
            ? 'GRANT_REVOKED'
            : row.error_code !== null && row.error_code !== undefined
              ? String(row.error_code)
              : 'CANCELLED'
          db.prepare(
            `UPDATE inbound_edges SET state = 'cancelled', result_text = NULL, error_code = ?, updated_at = ?
             WHERE grant_scope = ? AND edge_id = ?`,
          ).run(reason, finishMs, item.grantScope, item.edgeId)
          return { kind: 'noop' }
        }

        if (expired) {
          db.prepare(
            `UPDATE inbound_edges SET state = 'failed', result_text = NULL, error_code = 'ENVELOPE_EXPIRED', updated_at = ?
             WHERE grant_scope = ? AND edge_id = ?`,
          ).run(finishMs, item.grantScope, item.edgeId)
          return { kind: 'notify', state: 'failed', errorCode: 'ENVELOPE_EXPIRED' }
        }

        if (!failed) {
          const text = execResult && 'text' in execResult && typeof execResult.text === 'string' ? execResult.text : ''
          db.prepare(
            `UPDATE inbound_edges SET state = 'completed', result_text = ?, error_code = NULL, updated_at = ?
             WHERE grant_scope = ? AND edge_id = ?`,
          ).run(text, finishMs, item.grantScope, item.edgeId)
          return { kind: 'notify', state: 'completed', resultText: text }
        }

        const code = toSafeErrorCode(execError, 'EXECUTOR_FAILED')
        db.prepare(
          `UPDATE inbound_edges SET state = 'failed', result_text = NULL, error_code = ?, updated_at = ?
           WHERE grant_scope = ? AND edge_id = ?`,
        ).run(code, finishMs, item.grantScope, item.edgeId)
        return { kind: 'notify', state: 'failed', errorCode: code }
      })
    } catch {
      entry.settlementFailed = true
      try {
        this.#markInboundUncertain(item.grantScope, item.edgeId, 'SETTLEMENT_FAILED')
      } catch {
        /* best-effort fallback when DB is unavailable */
      }
      resolveSettled()
      this.#scheduleInboundPump()
      return
    }

    resolveSettled()
    this.#scheduleInboundPump()

    if (finalized.kind === 'notify') {
      this.#pushEdgeResultWithRetry(peerInstanceId, {
        grantId: item.envelope.grantId,
        generation: item.envelope.generation,
        edgeId: item.edgeId,
        remoteJobId: item.localJobId,
        state: finalized.state,
        ...(finalized.state === 'completed'
          ? { resultText: finalized.resultText }
          : { errorCode: finalized.errorCode }),
      })
    }
  }

  #cancelResultRetries(predicate: (entry: ActiveResultRetry) => boolean): void {
    for (const entry of [...this.#activeResultRetries]) {
      if (!predicate(entry)) continue
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer)
        entry.timer = undefined
      }
      this.#activeResultRetries.delete(entry)
      if (!entry.abort.signal.aborted) {
        entry.abort.abort('RESULT_RETRY_CANCELLED')
      }
    }
  }

  #canDeliverEdgeResult(peerInstanceId: string, notice: PeerEdgeResultNotice): boolean {
    if (this.#closed || this.#closeAbort.signal.aborted || this.#resultRetrySignal?.aborted) {
      return false
    }
    if (this.#db === null) return false
    try {
      const grantRow = this.#db
        .prepare(
          `SELECT peer_instance_id, active_generation, revoked_through_generation
           FROM peer_grants WHERE grant_id = ? AND direction = 'inbound'`,
        )
        .get(notice.grantId) as Row | undefined
      if (!grantRow) return false
      if (String(grantRow.peer_instance_id) !== peerInstanceId) return false
      const revokedThrough = Number(grantRow.revoked_through_generation)
      const activeGen = Number(grantRow.active_generation)
      if (notice.generation <= revokedThrough || notice.generation !== activeGen) return false
      return true
    } catch {
      return false
    }
  }

  #sleepForResultRetry(entry: ActiveResultRetry, delayMs: number): Promise<boolean> {
    if (this.#closed || entry.abort.signal.aborted || this.#resultRetrySignal?.aborted) {
      return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (proceed: boolean): void => {
        if (settled) return
        settled = true
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer)
          entry.timer = undefined
        }
        entry.abort.signal.removeEventListener('abort', onAbort)
        resolve(proceed)
      }
      const onAbort = (): void => finish(false)
      entry.abort.signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => finish(true), delayMs)
      timer.unref?.()
      entry.timer = timer
    })
  }

  #pushEdgeResultWithRetry(peerInstanceId: string, notice: PeerEdgeResultNotice): void {
    if (!this.#canDeliverEdgeResult(peerInstanceId, notice)) return
    const entry: ActiveResultRetry = {
      peerInstanceId,
      grantId: notice.grantId,
      generation: notice.generation,
      edgeId: notice.edgeId,
      abort: new AbortController(),
    }
    this.#activeResultRetries.add(entry)
    void this.#runEdgeResultRetryLoop(entry, notice)
      .finally(() => {
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer)
          entry.timer = undefined
        }
        this.#activeResultRetries.delete(entry)
      })
      .catch(() => undefined)
  }

  async #runEdgeResultRetryLoop(entry: ActiveResultRetry, notice: PeerEdgeResultNotice): Promise<void> {
    const maxRetries = this.#resultRetryDelaysMs.length
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (entry.abort.signal.aborted || !this.#canDeliverEdgeResult(entry.peerInstanceId, notice)) {
        return
      }
      let transientFailure = false
      if (this.#peerLinks.get(entry.peerInstanceId) === 'disconnected') {
        transientFailure = true
      } else {
        try {
          const sendPromise = this.#transport.sendEdgeResult(
            entry.peerInstanceId,
            notice,
            entry.abort.signal,
          )
          const raced = await raceWithAbort(Promise.resolve(sendPromise), entry.abort.signal)
          if (raced.aborted) return
          const ack = raced.value
          if (ack && typeof ack === 'object' && typeof ack.accepted === 'boolean') {
            if (!ack.accepted && typeof ack.code === 'string') {
              if (PAIR_REVOKED_RESULT_ERROR_CODES.has(ack.code)) {
                this.#cancelResultRetries((other) => other.peerInstanceId === entry.peerInstanceId)
              } else if (GRANT_REVOKED_RESULT_ERROR_CODES.has(ack.code)) {
                this.#cancelResultRetries(
                  (other) =>
                    other.peerInstanceId === entry.peerInstanceId &&
                    other.grantId === entry.grantId &&
                    other.generation <= entry.generation,
                )
              }
            }
            return
          }
          return
        } catch (err) {
          if (entry.abort.signal.aborted || this.#closed) return
          const kind = classifyResultPushError(err)
          if (kind === 'pair_revoked') {
            this.#cancelResultRetries((other) => other.peerInstanceId === entry.peerInstanceId)
            return
          }
          if (kind === 'grant_revoked') {
            this.#cancelResultRetries(
              (other) =>
                other.peerInstanceId === entry.peerInstanceId &&
                other.grantId === entry.grantId &&
                other.generation <= entry.generation,
            )
            return
          }
          if (kind === 'non_transient') return
          transientFailure = true
        }
      }

      if (!transientFailure || attempt >= maxRetries) return
      const shouldContinue = await this.#sleepForResultRetry(entry, this.#resultRetryDelaysMs[attempt]!)
      if (!shouldContinue) return
    }
  }
}
