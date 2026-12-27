/**
 * Live subscription policy for the desktop agent entry. The rules every entry
 * shares (live root ordinary session only, no queue jumping, plain text only,
 * own-turn cancellation, public text only, outermost guards) live in
 * desktop-agent.ts. This entry serves an ordinary live root session whose
 * next-step selection is `smart-flash-live/flash-1214`, only while the real
 * Smart Flash subscription service is provided and DSH's own file sandbox
 * confines the session. Smart Flash is optional for the bridge: without it the
 * entry loads, answers and refuses with `subscription-unavailable`. It fails
 * closed throughout:
 * - Model drift: a step of the bridge's turn on any other selection, or on the
 *   live selection with a reasoning effort outside Smart Flash's accepted
 *   levels (off, minimal, low, medium, high, xhigh, max), is rejected before
 *   anything is sent. The task ends as a refusal and is never re-routed.
 * - Forwarding: a model request attributed to the task passes only for the
 *   logical live selection itself, while Smart Flash provides its service and
 *   its registered, non-simulated route. A physical request passes only as the
 *   live route's own dispatch: issued from inside the stream of an admitted
 *   logical request, naming that request's session, and on the subscription
 *   endpoint the service reports that session as holding right now (`owns`).
 *   A native request to the very same endpoint made anywhere else, a request
 *   without a session, another session's lease, the official pay-as-you-go
 *   route, simulated and other third-party routes are all failed before
 *   sending.
 * - Service lifetime: each task is bound to the Smart Flash provision that
 *   admitted it. Once that provision is withdrawn or restarted, the task's
 *   later steps and requests fail before sending (`subscription-unavailable`,
 *   `subscription-reloaded`), and a turn that ends in error reports that,
 *   never Smart Flash's own message. A new task uses the new provision.
 * - Permission bypass: the session must run under `read-only` or
 *   `workspace-write`. `danger-full-access`, an unknown mode or an absent
 *   sandbox policy is refused before submission and again before every step.
 *   Tool approvals stay with the DSH user: this module registers no answerer
 *   and approves nothing.
 * - No simulation: a provider that names itself a simulation is never served
 *   as the live route.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  DESKTOP_CODES, createDesktopAgent, type DesktopAgent, type DesktopHost, type DesktopSelection,
} from './desktop-agent.ts'
import {
  KNOWN_PAYG_ROUTES, LIVE_MODEL, LIVE_PROVIDER, OFFICIAL_BALANCE_ROUTE, OFFICIAL_PROVIDERS,
  isLiveRoute, isOfficialInsufficientMeter, officialBalanceSignal, publicFailureCodeOf,
  type LivePublicFailureCode, type SmartFlashSubscriptions,
} from './live-service.ts'

/**
 * Refusal codes of the live entry. A wrong selection and an unverified
 * (unregistered or simulated) route reuse the shared `not-simulation-route`
 * and `simulation-unverified` codes, which the owner's panel words for the
 * live selection when the view reports `simulation:false`.
 */
export const LIVE_CODES = {
  NOT_LIVE: DESKTOP_CODES.NOT_SIMULATION,
  UNVERIFIED: DESKTOP_CODES.UNVERIFIED,
  /** Smart Flash's subscription service is not provided right now (not installed, disabled or unloading). */
  UNAVAILABLE: 'subscription-unavailable',
  /** The Smart Flash provision that admitted this task was restarted while it ran. */
  RELOADED: 'subscription-reloaded',
  /** The live selection carries a reasoning effort Smart Flash's menu does not offer. */
  EFFORT: 'effort-not-supported',
  BYPASS: 'permission-bypass',
  PERMISSION_UNVERIFIED: 'permission-unverified',
  /** Smart Flash's own fresh reading: every subscription route is short of quota. */
  EXHAUSTED: 'subscription-exhausted',
  /** 0.2.21: every subscription route reports missing provider/credential (not configured, distinct from exhausted). */
  NOT_CONFIGURED: 'subscription-not-configured',
} as const

/** Subscription routes a reading must cover before the bridge calls them all exhausted. */
const QUOTA_ROUTES = ['go', 'ollama'] as const
/** A short-of-quota reading is near the edge: Smart Flash trusts it this long (FRESH.edgeMs). */
const QUOTA_FRESH_MS = 30_000
const QUOTA_SKEW_MS = 5_000

/**
 * Whether a view of the session reads, freshly, every subscription route as
 * short of quota. Stale, unknown, reset or partial readings never count: Smart
 * Flash re-checks those itself when it dispatches.
 */
function subscriptionRoutesOf(view: Record<string, unknown>, map: Record<string, unknown>): readonly string[] | undefined {
  // 0.2.21 Smart Flash explicitly reports enabled subscription routes (excluding payg/unknown).
  if (Array.isArray(view.subscriptionRoutes)) {
    return [...new Set(view.subscriptionRoutes.filter(isLiveRoute))]
  }
  // Legacy full view with channels: include only enabled subscription channels.
  if (Array.isArray(view.channels)) {
    const subs: string[] = []
    for (const item of view.channels) {
      if (item === null || typeof item !== 'object') continue
      const ch = item as { id?: unknown; billing?: unknown; enabled?: unknown }
      if (ch.billing === 'subscription' && ch.enabled === true && isLiveRoute(ch.id)) subs.push(ch.id)
    }
    if (subs.length > 0) return [...new Set(subs)]
  }
  // Older Smart Flash projection without subscriptionRoutes: ignore built-in pay-as-you-go routes.
  const extra = Object.keys(map).filter(key =>
    isLiveRoute(key) && !(QUOTA_ROUTES as readonly string[]).includes(key) && !KNOWN_PAYG_ROUTES.has(key))
  return [...QUOTA_ROUTES, ...extra]
}

function notConfiguredView(view: unknown): boolean {
  if (view === null || typeof view !== 'object' || typeof (view as { then?: unknown }).then === 'function') return false
  const obj = view as Record<string, unknown>
  // 0.2.21: this Smart Flash names its enabled subscription routes, and there is none.
  if (Array.isArray(obj.subscriptionRoutes) && obj.subscriptionRoutes.length === 0) return true
  const meters = obj.meters
  if (meters === null || typeof meters !== 'object') return false
  const map = meters as Record<string, unknown>
  const routes = subscriptionRoutesOf(obj, map)
  if (!routes || routes.length === 0) return false
  return routes.every(route => {
    const meter: unknown = map[route]
    if (meter === null || typeof meter !== 'object') return false
    const { eligible, reason, windows, includedUsd, quotaUnknown } = meter as {
      eligible?: unknown; reason?: unknown; windows?: unknown; includedUsd?: unknown; quotaUnknown?: unknown
    }
    if (eligible !== false || quotaUnknown === true || includedUsd !== undefined) return false
    if (Array.isArray(windows) && windows.length > 0) return false
    return reason === 'NOT_CONFIGURED' || reason === 'PROVIDER_NOT_CONFIGURED'
  })
}

/** Transient rate-limit reasons that do not prove subscription quota ran out. */
const RATE_LIMITED_REASON = /RATE[_ -]?LIMIT|HTTP[_ -]?429|SERVICE_HTTP_429|限流|冷却中/i
/** Explicit quota-exhaustion reasons that always count as exhausted. */
const EXHAUSTED_REASON = /^(?:INSUFFICIENT_INCLUDED_ALLOWANCE|QUOTA_EXCEEDED|SUBSCRIPTION_EXHAUSTED)$/i
/** Auth, permission, region, model, provider and 5xx/fault/read-failure reasons that never prove quota ran out. */
const NON_QUOTA_REASONS: ReadonlySet<string> = new Set([
  'HTTP_401', 'SERVICE_HTTP_401', 'UNAUTHORIZED', 'INVALID_API_KEY', 'INVALID_CREDENTIAL', 'AUTH_FAILED',
  'HTTP_403', 'SERVICE_HTTP_403', 'FORBIDDEN', 'PERMISSION_DENIED', 'REGION_UNAVAILABLE',
  'HTTP_404', 'SERVICE_HTTP_404', 'MODEL_NOT_FOUND', 'MODEL_NOT_CONFIGURED',
  'NOT_CONFIGURED', 'PROVIDER_NOT_CONFIGURED', 'PROVIDER_REMOVED',
  'INVALID_PROVIDER_BINDING', 'UNAPPROVED_PROVIDER_TARGET', 'PROVIDER_CHANGED',
  'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504',
  'SERVICE_HTTP_500', 'SERVICE_HTTP_502', 'SERVICE_HTTP_503', 'SERVICE_HTTP_504',
  'UPSTREAM_UNAVAILABLE', 'LINE_FAULT', 'ROUTE_FAULT', 'STREAM_CLOSED',
  'EMPTY_RESPONSE', 'CONNECTION_RESET', 'ECONNRESET', 'NETWORK_ERROR',
  'METER_UNAVAILABLE', 'TIMEOUT', 'UPSTREAM_TIMEOUT',
])

function isNonQuotaReason(reason: unknown): boolean {
  if (typeof reason !== 'string') return false
  const code = reason.trim().toUpperCase().replaceAll('-', '_')
  return NON_QUOTA_REASONS.has(code)
}

function windowFull(window: unknown): boolean {
  if (window === null || typeof window !== 'object') return false
  const { percent, used } = window as { percent?: unknown; used?: unknown }
  return (typeof percent === 'number' && Number.isFinite(percent) && percent >= 100)
    || (typeof used === 'number' && Number.isFinite(used) && used >= 1)
}

/** True when a meter only reports rate limiting while quota remains (no 100% window, not $0 or exhausted reason). */
function rateLimitedOnlyMeter(meter: { reason?: unknown; windows?: unknown; includedUsd?: unknown }): boolean {
  const windows = Array.isArray(meter.windows) ? meter.windows : []
  if (windows.some(windowFull)) return false
  if (typeof meter.includedUsd === 'number' && Number.isFinite(meter.includedUsd) && meter.includedUsd <= 0) return false
  if (typeof meter.reason === 'string') {
    const reason = meter.reason.trim()
    if (EXHAUSTED_REASON.test(reason)) return false
    if (RATE_LIMITED_REASON.test(reason)) return true
  }
  return windows.some(w => w !== null && typeof w === 'object' && (w as { status?: unknown }).status === 'rate-limited')
}

function exhaustedView(view: unknown, now: number): boolean {
  if (view === null || typeof view !== 'object' || typeof (view as { then?: unknown }).then === 'function') return false
  const obj = view as Record<string, unknown>
  const meters = obj.meters
  if (meters === null || typeof meters !== 'object') return false
  const map = meters as Record<string, unknown>
  const routes = subscriptionRoutesOf(obj, map)
  if (!routes || routes.length === 0) return false
  return routes.every(route => {
    const meter: unknown = map[route]
    if (meter === null || typeof meter !== 'object') return false
    const m = meter as {
      eligible?: unknown; checkedAt?: unknown; windows?: unknown; quotaUnknown?: unknown; stale?: unknown; reason?: unknown
      readFailed?: unknown; includedUsd?: unknown
    }
    // A line without a quota API, a failed read, an old/invalidated reading, an unconfigured/auth/permission/region/model
    // error, a 5xx/network fault, or a transient rate limit with remaining quota never proves the quota ran out.
    if (m.quotaUnknown === true || m.readFailed === true || m.stale === true
      || isNonQuotaReason(m.reason) || rateLimitedOnlyMeter(m)) return false
    if (m.eligible !== false || typeof m.checkedAt !== 'number' || !Number.isFinite(m.checkedAt)) return false
    if (m.checkedAt > now + QUOTA_SKEW_MS || now - m.checkedAt > QUOTA_FRESH_MS) return false
    const reset = Array.isArray(m.windows) && m.windows.some(window => {
      const at = Date.parse(String((window as { resetsAt?: unknown } | null)?.resetsAt))
      return !Number.isFinite(at) || at <= now
    })
    return !reset
  })
}

function officialBalanceCanServe(
  service: SmartFlashSubscriptions,
  view: unknown,
  sessionId: string,
  now: number,
): boolean {
  if (view === null || typeof view !== 'object' || typeof (view as { then?: unknown }).then === 'function') return false
  const obj = view as Record<string, unknown>
  // Smart Flash 0.6.13+ (INV-04.3): official balance is owner-only and never serves T3.
  if (obj.officialBalanceServesT3 === false) return false
  // Only when this session's route pick permits DeepSeek official balance ('auto' or 'deepseek-api').
  const pick = obj.pick
  if (pick !== undefined && pick !== 'auto' && pick !== OFFICIAL_BALANCE_ROUTE) return false
  // Explicit Smart Flash 0.2.25+ signal required; older Smart Flash or switch OFF/402 fails closed to false.
  const signal = officialBalanceSignal(obj)
  let enabled: boolean
  if (signal !== undefined) {
    enabled = signal
  } else if (typeof service.isOfficialBalanceEnabled === 'function') {
    try {
      enabled = service.isOfficialBalanceEnabled(sessionId) === true
    } catch {
      enabled = false
    }
  } else {
    enabled = false
  }
  if (!enabled) return false
  const meters = obj.meters
  if (meters !== null && typeof meters === 'object') {
    const meter = (meters as Record<string, unknown>)[OFFICIAL_BALANCE_ROUTE]
    if (meter !== null && typeof meter === 'object') {
      if (isOfficialInsufficientMeter(meter)) return false
      const { eligible, reason, readFailed, stale, quotaUnknown, checkedAt } = meter as {
        eligible?: unknown; reason?: unknown; readFailed?: unknown; stale?: unknown
        quotaUnknown?: unknown; checkedAt?: unknown
      }
      if (eligible === false && readFailed !== true && stale !== true && quotaUnknown !== true) {
        if (reason === 'NOT_CONFIGURED' || reason === 'PROVIDER_NOT_CONFIGURED' || reason === 'PROVIDER_REMOVED') {
          return false
        }
        if (typeof checkedAt === 'number' && Number.isFinite(checkedAt)
          && checkedAt <= now + QUOTA_SKEW_MS && now - checkedAt <= QUOTA_FRESH_MS
          && reason === undefined) {
          return false
        }
      }
    }
  }
  return true
}

/** Bridge/DSH internal failure codes that must never be replaced by an upstream failure code. */
const PROTECTED_ERROR_CODES: ReadonlySet<string> = new Set([
  'OWNER_JOINED', 'EMPTY_ANSWER', 'SUBMIT',
  'SUBSCRIPTION_UNAVAILABLE', 'SUBSCRIPTION_RELOADED', 'SUBSCRIPTION_EXHAUSTED',
  'BRIDGE_UNLOADED', 'SESSION_CLOSED', 'SECURITY_DISABLED',
  'PERMISSION_BYPASS', 'PERMISSION_UNVERIFIED', 'EFFORT_NOT_SUPPORTED',
  'ROUTE_CHANGED', 'TURN_NOT_ENTERED', 'DISCARDED_BY_HOST',
  'DESKTOP_AGENT_ROUTE_BLOCKED', 'NOT_SIMULATION_ROUTE', 'SIMULATION_UNVERIFIED',
])

function shouldUseObservedFailure(existingCode: unknown): boolean {
  return typeof existingCode !== 'string' || !PROTECTED_ERROR_CODES.has(existingCode)
}

function replaceCodeInText(text: string, prevCode: string | undefined, nextCode: string): string {
  if (!prevCode || prevCode === nextCode) return text
  return text.replace(`（${prevCode}）`, `（${nextCode}）`)
}
const CONFINED_MODES: readonly string[] = ['read-only', 'workspace-write']
const BYPASS_MODE = 'danger-full-access'
/** A provider whose name calls itself a simulation is never the live route. */
const SIMULATED_NAME = /模拟|(^|[^a-z])(mock|sim|simulated|simulation|synthetic|fake)([^a-z]|$)/i

type SandboxPolicyReader = { resolve(request: { session: Session }): { mode?: unknown } }

function isLive(selection: { provider: string; model: string } | undefined): boolean {
  return selection?.provider === LIVE_PROVIDER && selection.model === LIVE_MODEL
}

/** Levels Smart Flash accepts (`EFFORT_LEVELS`); it maps each level per flat-rate line and never sends it to pay-as-you-go lines. */
const LIVE_EFFORTS: ReadonlySet<string> = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/** The live selection with no reasoning effort or one of {@link LIVE_EFFORTS}, kept as picked: what the subscription routes accept. */
function liveSelection(selection: DesktopSelection | undefined): boolean | string {
  if (!isLive(selection)) return false
  const effort = selection?.reasoningEffort
  return effort === undefined || LIVE_EFFORTS.has(String(effort)) ? true : LIVE_CODES.EFFORT
}

function liveRegistered(host: DesktopHost): boolean {
  const info = host.llm.listProviders().find(provider => provider.id === LIVE_PROVIDER)
  return info !== undefined && typeof info.name === 'string' && !SIMULATED_NAME.test(info.name)
}

/**
 * Whether an accessor read from the service is still bound to the provision
 * it was read from. live-service.ts's accessor throws on every call once that
 * provision is withdrawn or restarted; `owns` is a pure check, and no lease
 * ever names the logical route or the empty session.
 */
function stillProvided(service: SmartFlashSubscriptions): boolean {
  try {
    service.owns(LIVE_PROVIDER, LIVE_MODEL, '')
    return true
  } catch {
    return false
  }
}

/**
 * The session's file confinement, as DSH resolves it for the next tool call.
 * @param ctx - host plugin context.
 * @param session - the bound live root session.
 * @returns `undefined` when confined; otherwise a refusal code.
 */
export function permissionProblem(ctx: Context, session: Session): string | undefined {
  let mode: unknown
  try {
    const policy: unknown = ctx.get('sandboxPolicy')
    if (policy === null || (typeof policy !== 'object' && typeof policy !== 'function') ||
      typeof (policy as { resolve?: unknown }).resolve !== 'function') return LIVE_CODES.PERMISSION_UNVERIFIED
    mode = (policy as SandboxPolicyReader).resolve({ session }).mode
  } catch {
    return LIVE_CODES.PERMISSION_UNVERIFIED
  }
  if (typeof mode === 'string' && CONFINED_MODES.includes(mode)) return undefined
  return mode === BYPASS_MODE ? LIVE_CODES.BYPASS : LIVE_CODES.PERMISSION_UNVERIFIED
}

/**
 * The live desktop entry: `createDesktopAgent` with the subscription policy.
 * @param ctx - host plugin context that owns the entry.
 * @param subscriptions - reads the Smart Flash subscription service as provided right now.
 */
export function liveDesktopAgent(ctx: Context, subscriptions: () => SmartFlashSubscriptions | undefined): DesktopAgent {
  function provided(): SmartFlashSubscriptions | undefined {
    try {
      return subscriptions()
    } catch {
      return undefined
    }
  }

  /** What serves the live selection right now: `undefined` when it is Smart Flash's real route. */
  function serving(host: DesktopHost): string | undefined {
    if (provided() === undefined) return LIVE_CODES.UNAVAILABLE
    return liveRegistered(host) ? undefined : LIVE_CODES.UNVERIFIED
  }

  /** A task that could only fail on quota (or unconfigured subscriptions) is refused before it is queued. */
  function quota(sessionId: string): string | undefined {
    const service = provided()
    if (service === undefined) return undefined
    try {
      const view = service.view(sessionId)
      const now = Date.now()
      if (notConfiguredView(view)) {
        return officialBalanceCanServe(service, view, sessionId, now) ? undefined : LIVE_CODES.NOT_CONFIGURED
      }
      if (exhaustedView(view, now)) {
        return officialBalanceCanServe(service, view, sessionId, now) ? undefined : LIVE_CODES.EXHAUSTED
      }
      return undefined
    } catch {
      return undefined
    }
  }

  function owns(provider: string, model: string, sessionId: string, purpose?: string): boolean {
    const service = provided()
    if (service === undefined) return false
    try {
      const owned = (purpose === undefined
        ? service.owns(provider, model, sessionId)
        : service.owns(provider, model, sessionId, purpose)) === true
      if (!owned) return false
      if (OFFICIAL_PROVIDERS.has(provider)) {
        // DeepSeek official balance: ONLY when Smart Flash 0.2.25+ explicitly reports official switch ON
        // (and not 402-disabled) and vouches for this active lease; older Smart Flash / switch OFF stay 0 sends.
        return typeof service.isOfficialDispatch === 'function'
          && service.isOfficialDispatch(provider, model, sessionId, purpose) === true
      }
      // Final billing gate: refuse any non-subscription lease, except a custom DeepSeek alias bound exclusively
      // to an enabled 0.2.25+ official balance channel; third-party payg and older Smart Flash stay refused.
      if (typeof service.isSubscriptionDispatch === 'function') {
        if (service.isSubscriptionDispatch(provider, model, sessionId, purpose) === true) return true
        return typeof service.isOfficialDispatch === 'function'
          && service.isOfficialDispatch(provider, model, sessionId, purpose) === true
      }
      return true
    } catch {
      return false
    }
  }

  const inner = createDesktopAgent(ctx, {
    admits: liveSelection,
    wrongRoute: LIVE_CODES.NOT_LIVE,
    verify(host, session) {
      return serving(host) ?? permissionProblem(ctx, session) ?? quota(String(session.id))
    },
    step(selection, session, host) {
      const live = liveSelection(selection)
      if (live !== true) return live === false ? DESKTOP_CODES.ROUTE_CHANGED : live
      return serving(host) ?? permissionProblem(ctx, session)
    },
    request(options, _sessionId, host) {
      // The logical selection itself: Smart Flash picks and leases the endpoint behind it.
      if (options.provider !== LIVE_PROVIDER || options.model !== LIVE_MODEL) return false
      return serving(host) ?? true
    },
    dispatch(options) {
      // Only the live route's own dispatch: the session's current lease, named by that very session.
      const { provider, model } = options
      if (options.sessionId === undefined || provider === LIVE_PROVIDER) return false
      return owns(provider, model, String(options.sessionId), options.purpose)
    },
    bind() {
      const admitted = provided()
      return () => {
        if (admitted !== undefined && stillProvided(admitted)) return undefined
        return provided() === undefined ? LIVE_CODES.UNAVAILABLE : LIVE_CODES.RELOADED
      }
    },
    blockedMessage: 'desktop agent: route outside the live subscription refused before sending',
  })

  return {
    inspect: inner.inspect,
    delegated: (sessionId: string) => inner.delegated?.(sessionId) ?? false,
    working: () => inner.working?.(),
    async run(sessionId, text, signal, emit, guard, register) {
      // 0.2.21 C6: DSH LlmError.fromFailure strips custom fields like `publicCode`.
      // Observe Smart Flash's closed public failure code for this turn without touching DSH retry semantics.
      let observedFailure: LivePublicFailureCode | undefined
      let stopObs: (() => void) | undefined
      const service = provided()
      if (service !== undefined && typeof service.observeDispatch === 'function') {
        try {
          stopObs = service.observeDispatch(
            sessionId,
            () => { observedFailure = undefined },
            { onFailure: code => { observedFailure = publicFailureCodeOf(code) } },
          )
        } catch { /* older or unavailable service */ }
      }
      const wrappedEmit: typeof emit = (type, data) => {
        if (type === 'error' && observedFailure !== undefined && data !== null && typeof data === 'object') {
          const rec = data as { reason?: unknown; code?: unknown }
          if (rec.reason === DESKTOP_CODES.FAILED && shouldUseObservedFailure(rec.code)) {
            emit(type, { ...rec, code: observedFailure })
            return
          }
        }
        emit(type, data)
      }
      try {
        const result = await inner.run(sessionId, text, signal, wrappedEmit, guard, register)
        if (result.stopReason === 'error' && observedFailure !== undefined && shouldUseObservedFailure(result.code)) {
          return {
            ...result,
            code: observedFailure,
            text: replaceCodeInText(result.text, result.code, observedFailure),
          }
        }
        return result
      } finally {
        try { stopObs?.() } catch { /* ignore */ }
      }
    },
  }
}
