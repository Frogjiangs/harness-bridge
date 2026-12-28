/**
 * Layer 3 (v0.6.0) · `peer-v1` unforged envelope, loop prevention, and hop-limit validation.
 *
 * 100% host-agnostic: zero runtime or type dependencies on any host package, zero I/O, zero network.
 * Envelopes are generated exclusively from local bridge ledgers and bound to authenticated peer links;
 * models, MCP inputs, and task text may never supply or widen these fields.
 */

export const PEER_PROTOCOL = 'peer-v1' as const
/** First edition (v0.6.0) inbound tasks are strictly leaves (single hop). */
export const DEFAULT_MAX_HOPS = 1
/** Hard upper bound on hop budgets to prevent runaway forwarding chains. */
export const ABSOLUTE_MAX_HOPS = 16
/** Hard upper bound on trace length inspected during loop/hop validation. */
export const MAX_TRACE_LENGTH = 64

export const PEER_ENVELOPE_KEYS = Object.freeze([
  'originId',
  'rootJobId',
  'parentJobId',
  'edgeId',
  'trace',
  'hop',
  'maxHops',
  'grantId',
  'generation',
  'workspaceRef',
  'deadline',
] as const)

const ALLOWED_KEYS: ReadonlySet<string> = new Set(PEER_ENVELOPE_KEYS)
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
/** Safe opaque identifier: ASCII alphanumeric start, 1..128 chars, no whitespace/slashes/control chars. */
const PEER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export interface PeerEnvelope {
  readonly originId: string
  readonly rootJobId: string
  readonly parentJobId: string
  readonly edgeId: string
  readonly trace: readonly string[]
  readonly hop: number
  readonly maxHops: number
  readonly grantId: string
  readonly generation: number
  readonly workspaceRef: string
  readonly deadline: number
}

export type PeerEnvelopeErrorCode =
  | 'INVALID_ENVELOPE'
  | 'ENVELOPE_ORIGIN_MISMATCH'
  | 'ENVELOPE_SENDER_MISMATCH'
  | 'ENVELOPE_HOP_MISMATCH'
  | 'BRIDGE_LOOP'
  | 'HOP_LIMIT'
  | 'ENVELOPE_EXPIRED'

export class PeerEnvelopeError extends Error {
  readonly code: PeerEnvelopeErrorCode

  constructor(code: PeerEnvelopeErrorCode, message: string) {
    super(message)
    this.name = 'PeerEnvelopeError'
    this.code = code
  }
}

export interface ValidateEnvelopeContext {
  /** Stable runtime instance ID proven by the authenticated peer connection (never self-reported). */
  readonly authenticatedSenderId: string
  /** This node's own stable runtime instance ID. */
  readonly selfInstanceId: string
  /** Local policy ceiling on accepted hops (defaults to 1 in v0.6.0). */
  readonly localMaxHops: number
  /** Current epoch milliseconds used for deadline verification. */
  readonly nowMs?: number
}

export type ValidateEnvelopeResult =
  | { readonly ok: true; readonly envelope: PeerEnvelope; readonly effectiveMaxHops: number }
  | { readonly ok: false; readonly code: PeerEnvelopeErrorCode; readonly message: string }

export interface CreateInitialEnvelopeParams {
  readonly originId: string
  readonly rootJobId: string
  readonly parentJobId?: string
  readonly edgeId: string
  readonly grantId: string
  readonly generation: number
  readonly workspaceRef: string
  readonly deadline: number
  readonly maxHops?: number
  readonly nowMs?: number
}

/** Validates an opaque peer-v1 identifier (no path separators, whitespace, traversal, or prototype keys). */
export function isValidPeerId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    PEER_ID_PATTERN.test(value) &&
    !value.includes('..') &&
    !FORBIDDEN_KEYS.has(value)
  )
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function fail(code: PeerEnvelopeErrorCode, message: string): ValidateEnvelopeResult {
  return Object.freeze({ ok: false as const, code, message })
}

function freezeEnvelope(raw: PeerEnvelope): PeerEnvelope {
  return Object.freeze({
    originId: raw.originId,
    rootJobId: raw.rootJobId,
    parentJobId: raw.parentJobId,
    edgeId: raw.edgeId,
    trace: Object.freeze([...raw.trace]),
    hop: raw.hop,
    maxHops: raw.maxHops,
    grantId: raw.grantId,
    generation: raw.generation,
    workspaceRef: raw.workspaceRef,
    deadline: raw.deadline,
  })
}

function parseEnvelopeShape(raw: unknown): { ok: true; envelope: PeerEnvelope } | { ok: false; message: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'envelope must be a plain object' }
  }
  const obj = raw as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length !== PEER_ENVELOPE_KEYS.length) {
    return { ok: false, message: 'envelope must contain exactly the whitelisted peer-v1 fields' }
  }
  for (const key of keys) {
    if (!ALLOWED_KEYS.has(key) || !Object.hasOwn(obj, key)) {
      return { ok: false, message: `unexpected envelope field: ${key}` }
    }
  }
  for (const key of PEER_ENVELOPE_KEYS) {
    if (!Object.hasOwn(obj, key)) {
      return { ok: false, message: `missing envelope field: ${key}` }
    }
  }

  const originId = obj.originId
  const rootJobId = obj.rootJobId
  const parentJobId = obj.parentJobId
  const edgeId = obj.edgeId
  const grantId = obj.grantId
  const workspaceRef = obj.workspaceRef
  if (!isValidPeerId(originId)) return { ok: false, message: 'invalid originId' }
  if (!isValidPeerId(rootJobId)) return { ok: false, message: 'invalid rootJobId' }
  if (!isValidPeerId(parentJobId)) return { ok: false, message: 'invalid parentJobId' }
  if (!isValidPeerId(edgeId)) return { ok: false, message: 'invalid edgeId' }
  if (!isValidPeerId(grantId)) return { ok: false, message: 'invalid grantId' }
  if (!isValidPeerId(workspaceRef)) return { ok: false, message: 'invalid workspaceRef' }

  const hop = obj.hop
  const maxHops = obj.maxHops
  const generation = obj.generation
  const deadline = obj.deadline
  if (!isPositiveSafeInt(hop) || hop > MAX_TRACE_LENGTH) {
    return { ok: false, message: 'invalid hop' }
  }
  if (!isPositiveSafeInt(maxHops) || maxHops > ABSOLUTE_MAX_HOPS) {
    return { ok: false, message: 'invalid maxHops' }
  }
  if (!isPositiveSafeInt(generation)) {
    return { ok: false, message: 'invalid generation' }
  }
  if (!isPositiveSafeInt(deadline)) {
    return { ok: false, message: 'invalid deadline' }
  }

  const traceRaw = obj.trace
  if (!Array.isArray(traceRaw) || traceRaw.length === 0 || traceRaw.length > MAX_TRACE_LENGTH) {
    return { ok: false, message: 'invalid trace' }
  }
  const trace: string[] = []
  for (let i = 0; i < traceRaw.length; i++) {
    const entry = traceRaw[i]
    if (!isValidPeerId(entry)) {
      return { ok: false, message: `invalid trace entry at index ${i}` }
    }
    trace.push(entry)
  }

  return {
    ok: true,
    envelope: freezeEnvelope({
      originId,
      rootJobId,
      parentJobId,
      edgeId,
      trace,
      hop,
      maxHops,
      grantId,
      generation,
      workspaceRef,
      deadline,
    }),
  }
}

/**
 * Validates an incoming `PeerEnvelope` before any session, slot, or ledger task is created.
 *
 * Strict verification order (Section 5 Constraint 1):
 * 1. Context & envelope schema / allowed character sets.
 * 2. Origin & authenticated sender binding (`trace[0] === originId`, `trace[last] === authenticatedSenderId`, `hop === trace.length`).
 * 3. Loop check BEFORE hop limit (duplicate nodes in `trace`, `trace.includes(selfInstanceId)`, or self-send -> `BRIDGE_LOOP`).
 * 4. Effective hop limit (`hop > Math.min(localMaxHops, env.maxHops)` -> `HOP_LIMIT`).
 * 5. Deadline expiry (`deadline <= nowMs` -> `ENVELOPE_EXPIRED`).
 */
export function validateIncomingEnvelope(
  env: unknown,
  context: ValidateEnvelopeContext,
): ValidateEnvelopeResult {
  if (context === null || typeof context !== 'object') {
    return fail('INVALID_ENVELOPE', 'validation context is required')
  }
  const { authenticatedSenderId, selfInstanceId, localMaxHops } = context
  const nowMs = context.nowMs ?? Date.now()
  if (!isValidPeerId(authenticatedSenderId)) {
    return fail('INVALID_ENVELOPE', 'invalid authenticatedSenderId')
  }
  if (!isValidPeerId(selfInstanceId)) {
    return fail('INVALID_ENVELOPE', 'invalid selfInstanceId')
  }
  if (!isNonNegativeSafeInt(localMaxHops) || localMaxHops > ABSOLUTE_MAX_HOPS) {
    return fail('INVALID_ENVELOPE', 'invalid localMaxHops')
  }
  if (!isNonNegativeSafeInt(nowMs)) {
    return fail('INVALID_ENVELOPE', 'invalid nowMs')
  }

  const parsed = parseEnvelopeShape(env)
  if (!parsed.ok) {
    return fail('INVALID_ENVELOPE', parsed.message)
  }
  const normalized = parsed.envelope

  // Anti-spoofing: trace endpoints and hop count must match origin and authenticated connection.
  if (normalized.trace[0] !== normalized.originId) {
    return fail('ENVELOPE_ORIGIN_MISMATCH', 'trace[0] must equal originId')
  }
  if (normalized.trace[normalized.trace.length - 1] !== authenticatedSenderId) {
    return fail('ENVELOPE_SENDER_MISMATCH', 'trace tail must equal authenticatedSenderId')
  }
  if (normalized.hop !== normalized.trace.length) {
    return fail('ENVELOPE_HOP_MISMATCH', 'hop must equal trace.length')
  }

  // Reject loops strictly BEFORE checking hop limits.
  const seen = new Set<string>()
  for (const nodeId of normalized.trace) {
    if (seen.has(nodeId)) {
      return fail('BRIDGE_LOOP', `duplicate instance in trace: ${nodeId}`)
    }
    seen.add(nodeId)
  }
  if (seen.has(selfInstanceId) || authenticatedSenderId === selfInstanceId) {
    return fail('BRIDGE_LOOP', `self instance ${selfInstanceId} is already in trace`)
  }

  // Enforce the stricter of local and upstream hop ceilings.
  const effectiveMaxHops = Math.min(localMaxHops, normalized.maxHops)
  if (normalized.hop > effectiveMaxHops) {
    return fail('HOP_LIMIT', `hop ${normalized.hop} exceeds effective maxHops ${effectiveMaxHops}`)
  }

  // Enforce deadline strictly in the future.
  if (normalized.deadline <= nowMs) {
    return fail('ENVELOPE_EXPIRED', 'envelope deadline has expired')
  }

  return Object.freeze({ ok: true as const, envelope: normalized, effectiveMaxHops })
}

/**
 * Creates a first-hop (`trace: [originId]`, `hop: 1`) envelope for a fresh root job.
 * Defaults `maxHops` to `1` (first-edition leaf constraint).
 */
export function createInitialEnvelope(params: CreateInitialEnvelopeParams): PeerEnvelope {
  if (params === null || typeof params !== 'object') {
    throw new PeerEnvelopeError('INVALID_ENVELOPE', 'params are required')
  }
  const parentJobId = params.parentJobId ?? params.rootJobId
  const maxHops = params.maxHops ?? DEFAULT_MAX_HOPS

  if (!isValidPeerId(params.originId)) throw new PeerEnvelopeError('INVALID_ENVELOPE', 'invalid originId')
  if (!isValidPeerId(params.rootJobId)) throw new PeerEnvelopeError('INVALID_ENVELOPE', 'invalid rootJobId')
  if (!isValidPeerId(parentJobId)) throw new PeerEnvelopeError('INVALID_ENVELOPE', 'invalid parentJobId')
  if (!isValidPeerId(params.edgeId)) throw new PeerEnvelopeError('INVALID_ENVELOPE', 'invalid edgeId')
  if (!isValidPeerId(params.grantId)) throw new PeerEnvelopeError('INVALID_ENVELOPE', 'invalid grantId')
  if (!isValidPeerId(params.workspaceRef)) throw new PeerEnvelopeError('INVALID_ENVELOPE', 'invalid workspaceRef')
  if (!isPositiveSafeInt(params.generation)) throw new PeerEnvelopeError('INVALID_ENVELOPE', 'invalid generation')
  if (!isPositiveSafeInt(params.deadline)) throw new PeerEnvelopeError('INVALID_ENVELOPE', 'invalid deadline')
  if (!isPositiveSafeInt(maxHops) || maxHops > ABSOLUTE_MAX_HOPS) {
    throw new PeerEnvelopeError('INVALID_ENVELOPE', 'invalid maxHops')
  }
  if (params.nowMs !== undefined) {
    if (!isNonNegativeSafeInt(params.nowMs)) throw new PeerEnvelopeError('INVALID_ENVELOPE', 'invalid nowMs')
    if (params.deadline <= params.nowMs) {
      throw new PeerEnvelopeError('ENVELOPE_EXPIRED', 'deadline must be in the future')
    }
  }

  return freezeEnvelope({
    originId: params.originId,
    rootJobId: params.rootJobId,
    parentJobId,
    edgeId: params.edgeId,
    trace: [params.originId],
    hop: 1,
    maxHops,
    grantId: params.grantId,
    generation: params.generation,
    workspaceRef: params.workspaceRef,
    deadline: params.deadline,
  })
}
