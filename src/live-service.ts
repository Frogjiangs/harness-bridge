/**
 * The live Harness Bridge host's view of its DSH host.
 *
 * Smart Flash is an optional capability here, never a required injection: the
 * `smartFlashSubscriptions` service the real Smart Flash plugin provides is
 * read with `ctx.get` on every use, so the bridge loads, answers its owner's
 * panel and reports host diagnostics without it, and a withdrawn or restarted
 * Flash fails closed instead of lingering. The types below mirror
 * dsh-smart-flash/subscription/contracts.ts structurally. Nothing here imports
 * that project, or any simulator, ledger or model provider, at runtime or for
 * types.
 *
 * Route projection: only allowlisted, validated fields leave the host. It is
 * read from Smart Flash's stable contract alone (`apiVersion: 1`,
 * `project()`): `active` is a dispatch truly in flight and `lastDispatch` /
 * `lastReceipt` / `auxiliary` describe what already ran. A Smart Flash without
 * that contract has no readable view. No endpoint plan, provider, model,
 * account, base URL, receipt list, message, wallet or budget field is copied.
 *
 * Host capabilities: an explicit allowlist (`HOST_CAPABILITIES`). Smart Flash
 * is registered while its service is provided and revoked when it is withdrawn
 * (live-index.ts binds it); the native, non-Flash facts come from
 * native-inspection.ts. `inspectHost(ctx)` is the one synchronous snapshot the
 * owner's panel and the activation record use. It carries no session, peer,
 * pairing, command, message, path, configuration or credential.
 */
import type { Context } from '@deepseek-ai/cordis'
import { parseMismatch, type HostMismatch } from './host-compat.ts'
import { NATIVE_CAPABILITY_IDS, NATIVE_PROBES, createNativeReader, inspectNative, pluginVersion, safeVersion, type HostCapability } from './native-inspection.ts'
import { NON_SUBSCRIPTION_ROUTES } from './protocol.ts'

/** Service key the real Smart Flash plugin provides. */
export const SUBSCRIPTIONS_SERVICE = 'smartFlashSubscriptions'
/** Packages of the real Smart Flash plugin, before and after its rename, used only to report its installed version. */
export const FLASH_PACKAGES = ['@personal/dsh-smart-flash', 'dsh-smart-flash'] as const
/** The one logical selection the live host serves. */
export const LIVE_PROVIDER = 'smart-flash-live'
export const LIVE_MODEL = 'flash-1214'

export type LiveRoute = string
export type LivePick = 'auto' | LiveRoute
const ROUTE_ID = /^(?=.*[a-z])[a-z0-9][a-z0-9-]{0,31}$/
const ROUTE_SECRET = /^(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox|akia|eyj)[-_]/i
const MAX_METERS = 16

export function isLiveRoute(value: unknown): value is LiveRoute {
  return typeof value === 'string' && value.length <= 32 && ROUTE_ID.test(value)
    && value !== 'auto' && value !== 'official' && !ROUTE_SECRET.test(value)
}

export function isLivePick(value: unknown): value is LivePick {
  return value === 'auto' || isLiveRoute(value)
}

/** Mirrors `LiveMeter` in dsh-smart-flash/subscription/contracts.ts. */
export type LiveMeter = {
  eligible: boolean; reason?: string; checkedAt: number
  /** Smart Flash: the latest quota read failed, so this meter does not prove the quota ran out. */
  readFailed?: boolean
  quotaUnknown?: boolean
  windows?: { key: string; percent: number; resetsAt?: string; status: string }[]
  includedUsd?: number; allowanceUsd?: number
  retryAtMs?: number; until?: number; resetsAt?: string
}

/** One dispatch as Smart Flash's stable contract describes it. Provider and model never leave the host. */
export type LiveDispatch = { route: LiveRoute; endpointId: string; provider: string; model: string; admittedAt: number }
export type LiveReceiptState = 'ok' | 'refused' | 'unknown' | 'cancelled'
export type LiveReceipt = LiveDispatch & { state: LiveReceiptState; input?: number; output?: number }
/** Smart Flash 0.2.18: why the session's main request waits for a line. Enum values only. */
export type LiveWaitReason = 'capacity' | 'quota_check' | 'rate_limited' | 'quota_reset'
/** A validated wait: a reason, a route string name when one route alone accounts for it, since and the latest end. */
export type LiveWaitView = { reason: LiveWaitReason; route?: string; since: number; until?: number }
/** Who asked for a pick: T3 through this bridge, or the owner in a panel. */
export type LivePickBy = 't3' | 'user'
/** Smart Flash 0.2.18: who changed the session's pick last and when; `by` is left out when it was not said. */
export type LivePickedView = { by?: LivePickBy; at: number }

/**
 * What `project(sessionId)` of Smart Flash's stable contract (`apiVersion: 1`)
 * returns: `active` only while a dispatch is in flight; the last main dispatch
 * and its receipt; auxiliary requests (titles and the like) kept apart.
 */
export type LiveProjection = {
  apiVersion?: 1
  pick: LivePick
  meters: Partial<Record<LiveRoute, LiveMeter>>
  active?: LiveDispatch
  lastDispatch?: LiveDispatch
  lastReceipt?: LiveReceipt
  auxiliary?: unknown
  /** Smart Flash 0.2.19: subscription requests that fit at once; unvalidated, read by the live host only. */
  lines?: unknown
  /** Smart Flash 0.6.14: explicit subscription capacity, including zero. */
  availableLines?: number
  workRoutesRestricted?: boolean
  /** Smart Flash 0.2.21: enabled subscription route IDs (pay-as-you-go excluded). */
  subscriptionRoutes?: unknown
  /** Smart Flash 0.2.20: per-account remaining meters and capacity; validated by liveRoute(). */
  accounts?: unknown
  /** Smart Flash 0.2.21: closed public failure code of the latest failed main logical call. */
  lastFailureCode?: unknown
  /** Smart Flash 0.2.21: fixed code explaining why auto routing held back speed preference. */
  speedHoldReason?: unknown
  /** The owner's official-balance switch, for their own use in DSH. It never serves T3. */
  officialBalanceEnabled?: unknown
  /** Smart Flash 0.6.13+: `false` when official balance never serves T3 tasks. The bridge dispatches on nothing else. */
  officialBalanceServesT3?: unknown
}

/** DeepSeek's own DSH provider IDs, the same as Smart Flash's `OFFICIAL_PROVIDERS`: a T3 task is never sent there. */
export const OFFICIAL_PROVIDERS: ReadonlySet<string> = new Set(['deepseek', 'deepseek-official', 'deepseek-account'])

/** 0.2.21: fixed reason code explaining why auto routing held back speed preference. */
export const SPEED_HOLD_REASONS = Object.freeze(['QUOTA_PACING', 'QUOTA_TIGHT'] as const)
export type LiveSpeedHoldReason = typeof SPEED_HOLD_REASONS[number]
function speedHoldReasonOf(value: unknown): LiveSpeedHoldReason | undefined {
  return value === 'QUOTA_PACING' || value === 'QUOTA_TIGHT' ? value : undefined
}

/** 0.2.21: closed allowlist of secret-free public upstream failure codes forwarded from Smart Flash. */
export const UPSTREAM_PUBLIC_CODES = Object.freeze([
  'HTTP_401', 'HTTP_402', 'HTTP_403', 'HTTP_404', 'HTTP_408', 'HTTP_429',
  'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504',
  'RATE_LIMITED', 'QUOTA_EXCEEDED', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE',
  'CONTEXT_WINDOW_EXCEEDED', 'CONTEXT_TOO_LONG', 'STREAM_CLOSED', 'SUBSCRIPTION_ONLY',
] as const)
export type LivePublicFailureCode = typeof UPSTREAM_PUBLIC_CODES[number]
const UPSTREAM_PUBLIC_CODE_SET: ReadonlySet<string> = new Set(UPSTREAM_PUBLIC_CODES)

export function publicFailureCodeOf(value: unknown): LivePublicFailureCode | undefined {
  return typeof value === 'string' && UPSTREAM_PUBLIC_CODE_SET.has(value)
    ? value as LivePublicFailureCode : undefined
}

/** 0.2.20: options passed to `observeDispatch` when observing a Bridge-dispatched turn. */
export type ObserveDispatchOptions = {
  readonly subscriptionOnly?: boolean
  /** 0.2.21: receive closed public failure code on main logical error, or undefined when cleared. */
  readonly onFailure?: (code: LivePublicFailureCode | undefined) => void
}

/** The service as provided under {@link SUBSCRIPTIONS_SERVICE}, as the bridge uses it. */
export interface SmartFlashSubscriptions {
  observeDispatch?(id:string,receive:(route:LiveRoute,endpoint:string)=>void,options?:ObserveDispatchOptions):()=>void
  /**
   * The session's live view, as it stands: the stable projection (marked
   * `apiVersion: 1`). It throws when Smart Flash offers none.
   * Pass it to {@link liveRoute}; it is never shown as is.
   */
  view(sessionId: string): LiveProjection
  /** Set the session's route preference. `by` tells Smart Flash 0.2.18 who asked; older ones ignore it. */
  pick(sessionId: string, value: LivePick, by?: LivePickBy): void
  /** 0.2.20: bind a work session to follow `parentSessionId`'s route pick live. */
  followPick?(sessionId: string, parentSessionId: string): void
  /** 0.2.20: monotonic revision bumped on pick / plan / provider changes for immediate `lines` cache invalidation. */
  linesVersion?(): number | undefined
  /** 0.2.21: coalesced notification when subscription usable slots increase, a line recovers, or a limit changes. */
  onLinesChanged?(receive: () => void): () => void
  /** Smart Flash 0.2.18: the session's main wait as it starts, changes or ends (`undefined`), validated. */
  observeWait?(id: string, receive: (wait: LiveWaitView | undefined) => void): () => void
  /** Whether `provider/model` is the subscription endpoint the session is using right now (`purpose` checks the auxiliary lane only). */
  owns(provider: string, model: string, sessionId: string, purpose?: string): boolean
  /** 0.2.20: whether the active lease for `(provider, model, sessionId, purpose)` is subscription-billed; `false` when nothing says so. */
  isSubscriptionDispatch?(provider: string, model: string, sessionId: string, purpose?: string): boolean
  /** Smart Flash 0.6.13+: explicit non-blocking meter refresh (never triggered by read-only `project()`/`snapshot()`). */
  refresh?(): void
}

/** The raw service. `project` is the only view that is read. */
type RawSubscriptions = {
  observeDispatch?:SmartFlashSubscriptions['observeDispatch']
  pick: (sessionId: string, value: LivePick, by?: LivePickBy) => void
  followPick?: (sessionId: string, parentSessionId: string) => void
  linesVersion?: () => unknown
  onLinesChanged?: (receive: () => void) => () => void
  observeWait?: (id: string, receive: (wait: unknown) => void) => () => void
  owns: (provider: string, model: string, sessionId: string, purpose?: string) => boolean
  leaseBilling?: (provider: string, model: string, sessionId: string, purpose?: string) => unknown
  refresh?: () => unknown
  apiVersion?: unknown
  project?: (sessionId: string) => unknown
  version?: unknown
}

/** Cordis' traceable proxies expose the service they wrap under this key. */
const ORIGINAL = Symbol.for('cordis.original')

function isObjectLike(value: unknown): value is Record<PropertyKey, unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

function hasProtocolOne(service: RawSubscriptions): boolean {
  return service.apiVersion === 1 && typeof service.project === 'function'
}

/** Smart Flash is loaded. One too old to have `project` counts, so that its owner is told to update it, not to load it. */
function shaped(value: unknown): value is RawSubscriptions {
  if (!isObjectLike(value)) return false
  const service = value as { view?: unknown; pick?: unknown; owns?: unknown; apiVersion?: unknown; project?: unknown }
  try {
    if (typeof service.pick !== 'function' || typeof service.owns !== 'function') return false
    return typeof service.view === 'function' || (service.apiVersion === 1 && typeof service.project === 'function')
  } catch {
    // A service that cannot even be inspected is not one to serve.
    return false
  }
}

/** The provided service itself, under any traceable proxy, for identity checks. */
function identity(value: unknown): unknown {
  if (!isObjectLike(value)) return value
  try {
    const original = value[ORIGINAL]
    return original === undefined ? value : original
  } catch {
    return value
  }
}

/** Strict lookup: only a provider whose fiber is active right now. */
function lookup(ctx: Context): unknown {
  try {
    return ctx.get(SUBSCRIPTIONS_SERVICE)
  } catch {
    return undefined
  }
}

const PROJECTION_KEYS = ['pick', 'meters', 'active', 'lastDispatch', 'lastReceipt', 'auxiliary', 'waiting', 'picked', 'lines', 'subscriptionRoutes', 'accounts', 'lastFailureCode', 'speedHoldReason', 'officialBalanceEnabled', 'officialBalanceServesT3'] as const

/** A promise where a synchronous answer is due. Its eventual rejection is absorbed, never awaited. */
function thenable(value: unknown): boolean {
  if (!isObjectLike(value)) return false
  let then: unknown
  try {
    then = value.then
  } catch {
    return true
  }
  if (typeof then !== 'function') return false
  try {
    void Promise.resolve(value).catch(() => {})
  } catch { /* nothing more to absorb */ }
  return true
}

/** Optional v1 signals have no defaults. In particular, a missing line count is not zero. */
// Legacy `lines` cap only; explicit availableLines is a non-negative safe integer
// (Smart Flash may legally sum multiple channels past 10,000).
export const FLASH_LINE_LIMIT = 10_000
function copyLineSignals(value: Fields, out: { availableLines?: number; workRoutesRestricted?: boolean }): void {
  const available = own(value, 'availableLines')
  if (count(available)) out.availableLines = available
  const restricted = own(value, 'workRoutesRestricted')
  if (typeof restricted === 'boolean') out.workRoutesRestricted = restricted
}

/** Read the stable projection into a fresh object marked `apiVersion: 1`, own fields only. */
function projectionOf(value: unknown): LiveProjection {
  if (thenable(value) || !isFields(value)) throw Error('LIVE_VIEW_INVALID')
  const out: Record<string, unknown> = { apiVersion: 1 }
  for (const key of PROJECTION_KEYS) if (Object.hasOwn(value, key)) out[key] = value[key]
  copyLineSignals(value, out)
  return out as LiveProjection
}

/**
 * The service as provided right now, or `undefined` when it is absent or not
 * shaped like the contract. Callers read it on every use. The returned
 * accessor stays bound to the very provision it was read from: once Smart
 * Flash is withdrawn or restarted, every call on it throws
 * `SUBSCRIPTION_UNAVAILABLE` instead of reaching the old or the new instance.
 * @param ctx - the live host's plugin context.
 */
export function subscriptionsOf(ctx: Context): (SmartFlashSubscriptions & { isCurrent(): boolean }) | undefined {
  const found = lookup(ctx)
  if (!shaped(found)) return undefined
  const bound = identity(found)
  const matching = (): RawSubscriptions | undefined => {
    const live = lookup(ctx)
    return shaped(live) && identity(live) === bound ? live : undefined
  }
  const current = (): RawSubscriptions => {
    const live = matching()
    if (!live) throw Error('SUBSCRIPTION_UNAVAILABLE')
    return live
  }
  return Object.freeze({
    // Caches can check the original provision without exposing it or comparing Cordis proxies.
    isCurrent: () => matching() !== undefined,
    observeDispatch(id:string,receive:(route:LiveRoute,endpoint:string)=>void,options?:ObserveDispatchOptions) {
      const service=current()
      if(hasProtocolOne(service)&&typeof service.observeDispatch==='function') {
        if(options===undefined)return service.observeDispatch(id,receive)
        const wrapped:ObserveDispatchOptions={
          ...(options.subscriptionOnly===undefined?{}:{subscriptionOnly:options.subscriptionOnly}),
          ...(typeof options.onFailure==='function'?{onFailure:code=>{try{options.onFailure!(publicFailureCodeOf(code))}catch{/* ignore */}}}:{}),
        }
        return service.observeDispatch(id,receive,wrapped)
      }
      return ()=>{}
    },
    view(sessionId: string): LiveProjection {
      const service = current()
      if (!hasProtocolOne(service)) throw Error('LIVE_VIEW_INVALID')
      return projectionOf(service.project!(sessionId))
    },
    // Whatever Smart Flash answers is handed back as is: a caller can tell an unconfirmed (pending) pick.
    pick(sessionId: string, value: LivePick, by?: LivePickBy): void {
      return by === undefined ? current().pick(sessionId, value) : current().pick(sessionId, value, by)
    },
    followPick(sessionId: string, parentSessionId: string): void {
      current().followPick?.(sessionId, parentSessionId)
    },
    linesVersion(): number | undefined {
      const service = current()
      if (typeof service.linesVersion !== 'function') return undefined
      const v = service.linesVersion()
      return typeof v === 'number' && Number.isFinite(v) ? v : undefined
    },
    onLinesChanged(receive: () => void): () => void {
      const service = current()
      if (typeof service.onLinesChanged !== 'function') return () => {}
      const stop = service.onLinesChanged(() => { try { receive() } catch { /* ignore */ } })
      return typeof stop === 'function' ? stop : () => {}
    },
    observeWait(id: string, receive: (wait: LiveWaitView | undefined) => void) {
      const service = current()
      if (!hasProtocolOne(service) || typeof service.observeWait !== 'function') return () => {}
      const stop = service.observeWait(id, wait => receive(waitView(wait)))
      return typeof stop === 'function' ? stop : () => {}
    },
    owns(provider: string, model: string, sessionId: string, purpose?: string): boolean {
      return (purpose === undefined
        ? current().owns(provider, model, sessionId)
        : current().owns(provider, model, sessionId, purpose)) === true
    },
    isSubscriptionDispatch(provider: string, model: string, sessionId: string, purpose?: string): boolean {
      const service = current()
      if (typeof service.leaseBilling !== 'function') return false
      return (purpose === undefined
        ? service.leaseBilling(provider, model, sessionId)
        : service.leaseBilling(provider, model, sessionId, purpose)) === 'subscription'
    },
    refresh(): void {
      const service = current()
      if (typeof service.refresh !== 'function') return
      thenable(service.refresh())
    },
  })
}

/** One usage window, as `LiveMeter` names it (`percent` is 0–100). */
export type LiveWindowView = { key: string; percent: number; status?: string; resetsAt?: string }

/** One route's subscription meter: the validated `LiveMeter` fields and nothing else. */
export type LiveMeterView = {
  eligible: boolean; reason?: string; checkedAt?: number
  stale?: boolean; lastAttemptAt?: number
  /** Smart Flash: the latest quota read failed, so this meter does not prove the quota ran out. */
  readFailed?: boolean
  quotaUnknown?: boolean
  windows?: LiveWindowView[]; includedUsd?: number; allowanceUsd?: number
  retryAtMs?: number; until?: number; resetsAt?: string
}

export type LiveLimitSource = 'official' | 'learned' | 'user' | 'default'

/** Smart Flash 0.2.20: one validated account (quota group) entry. Never carries account hash, key ref, or URL.
 * Read-only connections omit `label`. */
export type LiveAccountView = {
  route: LiveRoute
  group: string
  label?: string
  meter?: LiveMeterView
  meterReasonCode?: MeterReasonCode
  limit: number
  limitSource: LiveLimitSource
  inFlight: number
  usable: boolean
  autoNext?: true
  /** Smart Flash 0.6.13+: safe short endpoint IDs served by this account. */
  endpointIds?: string[]
}

/** A dispatch as the bridge shows it: route, endpoint id and admission time only. */
export type LiveDispatchView = { route: LiveRoute; endpointId?: string; admittedAt?: number }
/** A finished dispatch: its validated state and token counts, nothing else. */
export type LiveReceiptView = LiveDispatchView & { state: LiveReceiptState; input?: number; output?: number }
/** The last auxiliary request (a title and the like), kept apart from the main task. */
export type LiveAuxiliaryView = LiveDispatchView & {
  purpose?: string; state?: LiveReceiptState; input?: number; output?: number
}

/**
 * The route section of a live view. It has no fixed route, wallet, budget,
 * lane, attempt, provider, model or account field.
 */
export type LiveRouteView = {
  simulation: false
  /** The Smart Flash contract this was read from: the stable projection, whose `active` is authoritative. */
  protocol: 1
  mode: LivePick
  /** Endpoint id (or route) of a dispatch in flight right now. Never the one used last. */
  active?: string
  /** Endpoint id (or route) used last; not in flight. */
  lastUsed?: string
  /** The dispatch in flight. */
  inFlight?: LiveDispatchView
  /** The last main dispatch. */
  lastDispatch?: LiveDispatchView
  /** The receipt of the last main dispatch. */
  lastReceipt?: LiveReceiptView
  /** The last auxiliary request, apart from the main task. */
  auxiliary?: LiveAuxiliaryView
  /** Smart Flash 0.2.18: the main request is waiting for a line (not in flight, not stuck). */
  waiting?: LiveWaitView
  /** Smart Flash 0.2.18: who changed the pick last and when. */
  picked?: LivePickedView
  /** The same as a sentence for T3, e.g. 「T3 在 11:20 改为只用 Ollama」. */
  changed?: string
  meters: Partial<Record<LiveRoute, LiveMeterView>>
  /** Smart Flash 0.2.20: per-account remaining quota and concurrency (same credential merged). */
  accounts?: LiveAccountView[]
  /** Smart Flash 0.2.21: enabled subscription route IDs (pay-as-you-go excluded), for subscription-only exhaustion checks. */
  subscriptionRoutes?: LiveRoute[]
  workRoutesRestricted?: boolean
  availableLines?: number
  /** Smart Flash 0.2.21: closed public failure code of the latest failed main logical call (never raw text). */
  lastFailureCode?: LivePublicFailureCode
  /** Smart Flash 0.2.21: fixed code explaining why auto routing held back speed preference. */
  speedHoldReason?: LiveSpeedHoldReason
  /** The owner's official-balance switch, for their own use in DSH; only when Smart Flash reports it. */
  officialBalanceEnabled?: boolean
  /** Smart Flash 0.6.13+: `false` when official balance never serves T3 tasks; only when boolean. */
  officialBalanceServesT3?: boolean
}

type Fields = Readonly<Record<string, unknown>>

/** A route name or endpoint id; never a URL, an e-mail address or free text. */
const ACTIVE = /^[A-Za-z0-9._-]{1,64}$/
// Codes and window names only: a label the owner typed must not ride along to a read-only client.
const CODE = /^(?:TIMEOUT|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/
const WINDOW_KEY = /^(?:rolling|weekly|monthly|session|week|month|\d{1,2}[hd])$/
const STATUS = /^[a-z][a-z_-]{0,23}$/
const PURPOSE = /^[a-z][a-z_-]{0,23}$/
const RECEIPT_STATES: readonly LiveReceiptState[] = ['ok', 'refused', 'unknown', 'cancelled']
const MAX_WINDOWS = 6
const MAX_DATE = 40
const MAX_ACCOUNTS = 32
const MAX_ENDPOINT_IDS = 16
const MAX_ACCOUNT_LABEL = 60
const LIMIT_SOURCES: readonly LiveLimitSource[] = ['official', 'learned', 'user', 'default']
const UNSAFE_ACCOUNT_LABEL = /[\u0000-\u001f\u007f]|https?:|[a-z][a-z0-9+.-]*:\/\/|^\\\\|(?:^|\s)~?\/[\w.-]+\/|[A-Za-z]:[\\/]|\b\d{1,3}(?:\.\d{1,3}){3}\b|\b[\w-]+(?:\.[\w-]+)+(?::\d+)?\/|bearer\s|\b(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox|akia|eyj)[-_]|[A-Za-z]:\\|\/Users\/|\/home\/|\b(?:api[_-]?key|password|secret)\b/i

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Own properties only: nothing inherited is ever copied out.
function own(value: Fields, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined
}

function amount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function windowView(value: unknown): LiveWindowView | undefined {
  if (!isFields(value)) return undefined
  const key = own(value, 'key')
  const percent = own(value, 'percent')
  if (typeof key !== 'string' || !WINDOW_KEY.test(key) || !amount(percent) || percent > 100) return undefined
  const out: LiveWindowView = { key, percent }
  const status = own(value, 'status')
  if (typeof status === 'string' && STATUS.test(status)) out.status = status
  const resetsAt = own(value, 'resetsAt')
  if (typeof resetsAt === 'string' && resetsAt.length <= MAX_DATE && Number.isFinite(Date.parse(resetsAt))) out.resetsAt = resetsAt
  return out
}

/** Map Smart Flash's known Chinese meter reasons to closed, secret-free codes so user labels never leak. */
const METER_REASON_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/PROVIDER_NOT_CONFIGURED|DSH 中没有这个供应商|DSH 中未配置该供应商/, 'PROVIDER_NOT_CONFIGURED'],
  [/PROVIDER_REMOVED|供应商已被删除/, 'PROVIDER_REMOVED'],
  [/INVALID_PROVIDER_BINDING|供应商配置不符合订阅要求/, 'INVALID_PROVIDER_BINDING'],
  [/UNAPPROVED_PROVIDER_TARGET|不是获准的订阅入口|非获准订阅入口/, 'UNAPPROVED_PROVIDER_TARGET'],
  [/PROVIDER_CHANGED|供应商配置.*变化/, 'PROVIDER_CHANGED'],
  [/FLASH_1214_NOT_CONFIRMED|未能确认.*1214/, 'FLASH_1214_NOT_CONFIRMED'],
  [/MODEL_NOT_FOUND|MODEL_NOT_CONFIGURED|HTTP[_ ]404|没有这个模型|找不到模型|模型名不对|模型不存在|未配置.*模型/, 'MODEL_NOT_FOUND'],
  [/HTTP[_ ]401|SERVICE_HTTP_401|INVALID_CREDENTIAL|凭据无效|密钥无效|密钥失效|认证失败/, 'HTTP_401'],
  [/HTTP[_ ]402|SERVICE_HTTP_402|PAYMENT_REQUIRED|INSUFFICIENT_BALANCE|需要付款|余额不足|欠费|订阅未开通/, 'HTTP_402'],
  [/HTTP[_ ]403|SERVICE_HTTP_403|FORBIDDEN|无权访问|无权查询额度|没权限|没有权限/, 'HTTP_403'],
  [/NOT_CONFIGURED|未配置该供应商的凭据|缺少供应商凭据/, 'NOT_CONFIGURED'],
  [/RATE_LIMIT|HTTP[_ ]429|SERVICE_HTTP_429|限流/, 'RATE_LIMITED'],
  [/STREAM_CLOSED|UPSTREAM_UNAVAILABLE|HTTP[_ ]50[0234]|503|502|500|线路故障|服务.*不可用|断流|中途断开|出错暂停/, 'UPSTREAM_UNAVAILABLE'],
  [/保护线/, 'PROTECTION_LINE'],
  [/INSUFFICIENT_INCLUDED_ALLOWANCE|QUOTA_EXCEEDED|SUBSCRIPTION_EXHAUSTED|订阅额度不足|套餐余量不足|套餐额度已用完|额度已用完|额度用完|已用完/, 'INSUFFICIENT_INCLUDED_ALLOWANCE'],
  [/INCLUDED_USAGE_UNKNOWN|无法确认套餐内额度|套餐余量未知/, 'INCLUDED_USAGE_UNKNOWN'],
  [/TIMEOUT|超时/, 'TIMEOUT'],
  [/METER_UNAVAILABLE|没读到用量|额度读数不可用|无法连接额度服务|额度查询失败/, 'METER_UNAVAILABLE'],
  [/冷却中/, 'RATE_LIMITED'],
]

const MAX_METER_REASON_CHARS = 4096

/** Reuse the bridge's existing, public W1 reasons for v1 account codes. */
const ACCOUNT_REASONS = {
  AUTH_INVALID: 'HTTP_401',
  QUOTA_EXHAUSTED: 'INSUFFICIENT_INCLUDED_ALLOWANCE',
  MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
  METER_UNAVAILABLE: 'METER_UNAVAILABLE',
  UNSUPPORTED_QUOTA_KIND: 'METER_UNAVAILABLE',
} as const
export type MeterReasonCode = keyof typeof ACCOUNT_REASONS

function accountReasonCode(value: Fields): MeterReasonCode | undefined {
  const code = own(value, 'meterReasonCode')
  return typeof code === 'string' && Object.hasOwn(ACCOUNT_REASONS, code) ? code as MeterReasonCode : undefined
}

/** A single account cannot explain a whole route if its peers report a different state.
 * undefined = no codes (legacy), null = mixed accounts, otherwise a unanimous reason. */
export function routeAccountReason(accounts: unknown, route: string): MeterReasonCode | null | undefined {
  if (!Array.isArray(accounts)) return undefined
  let reason: MeterReasonCode | undefined
  let uncoded = false
  for (const account of accounts) {
    if (!isFields(account) || own(account, 'route') !== route) continue
    const code = accountReasonCode(account)
    if (!code) uncoded = true
    else if (reason && code !== reason) return null
    else reason = code
  }
  return reason && uncoded ? null : reason
}

export function normalizeMeterReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  let text = value
  if (text.length > MAX_METER_REASON_CHARS) {
    let start = 0
    if (/^\s/.test(text)) {
      start = text.search(/\S/)
      if (start === -1) return undefined
    }
    text = text.slice(start, start + MAX_METER_REASON_CHARS)
  }
  text = text.trim()
  if (text === '') return undefined
  if (CODE.test(text)) return text
  const serviceHttp = /额度服务返回 HTTP (\d{3})/.exec(text)
  if (serviceHttp) return `SERVICE_HTTP_${serviceHttp[1]}`
  for (const [pattern, code] of METER_REASON_PATTERNS) {
    if (pattern.test(text)) return code
  }
  return undefined
}

function meterView(value: unknown, code?: MeterReasonCode): LiveMeterView | undefined {
  if (!isFields(value)) return undefined
  const eligible = own(value, 'eligible')
  if (typeof eligible !== 'boolean') return undefined
  const out: LiveMeterView = { eligible }
  if (own(value,'stale')===true) { out.stale=true; out.eligible=false }
  if (own(value,'readFailed')===true) out.readFailed=true
  if (own(value,'quotaUnknown')===true) out.quotaUnknown=true
  const lastAttempt=own(value,'lastAttemptAt')
  if(amount(lastAttempt))out.lastAttemptAt=lastAttempt
  const reasonCode = code ?? accountReasonCode(value)
  const reason = reasonCode ? ACCOUNT_REASONS[reasonCode] : normalizeMeterReason(own(value, 'reason'))
  if (reason !== undefined) out.reason = reason
  const checkedAt = own(value, 'checkedAt')
  if (amount(checkedAt)) out.checkedAt = checkedAt
  const retryAtMs = own(value, 'retryAtMs')
  if (epoch(retryAtMs)) out.retryAtMs = retryAtMs
  const until = own(value, 'until')
  if (epoch(until)) out.until = until
  const resetsAt = own(value, 'resetsAt')
  if (typeof resetsAt === 'string' && resetsAt.length <= MAX_DATE && Number.isFinite(Date.parse(resetsAt))) out.resetsAt = resetsAt
  const windows = own(value, 'windows')
  if (Array.isArray(windows)) {
    const list = windows.slice(0, MAX_WINDOWS).map(windowView).filter((w): w is LiveWindowView => w !== undefined)
    if (list.length > 0) out.windows = list
  }
  const included = own(value, 'includedUsd')
  if (amount(included)) out.includedUsd = included
  const allowance = own(value, 'allowanceUsd')
  if (amount(allowance)) out.allowanceUsd = allowance
  return out
}

/** Route, endpoint id and admission time; provider, model and anything else are dropped. */
function dispatchView(value: unknown): LiveDispatchView | undefined {
  if (!isFields(value)) return undefined
  const rawRoute = own(value, 'route')
  if (!isLiveRoute(rawRoute)) return undefined
  const out: LiveDispatchView = { route: rawRoute }
  const endpointId = own(value, 'endpointId')
  if (typeof endpointId === 'string' && ACTIVE.test(endpointId)) out.endpointId = endpointId
  const admittedAt = own(value, 'admittedAt')
  if (amount(admittedAt)) out.admittedAt = admittedAt
  return out
}

function receiptState(value: Fields): LiveReceiptState | undefined {
  const state = own(value, 'state')
  return RECEIPT_STATES.find(name => name === state)
}

function receiptView(value: unknown): LiveReceiptView | undefined {
  const dispatch = dispatchView(value)
  if (dispatch === undefined || !isFields(value)) return undefined
  const state = receiptState(value)
  if (state === undefined) return undefined
  const out: LiveReceiptView = { ...dispatch, state }
  const input = own(value, 'input')
  if (count(input)) out.input = input
  const output = own(value, 'output')
  if (count(output)) out.output = output
  return out
}

function auxiliaryView(value: unknown): LiveAuxiliaryView | undefined {
  // Smart Flash v1 keeps auxiliary activity in its own lane. Never substitute
  // it for the conversation or mistake a previous receipt for a new dispatch.
  if (isFields(value) && !own(value, 'route')) {
    const recent = own(value, 'active') ?? own(value, 'lastReceipt') ?? own(value, 'lastDispatch')
    if (!isFields(recent) || typeof own(recent, 'route') !== 'string') return undefined
    value = recent
  }
  const dispatch = dispatchView(value)
  if (dispatch === undefined || !isFields(value)) return undefined
  const out: LiveAuxiliaryView = { ...dispatch }
  const purpose = own(value, 'purpose')
  if (typeof purpose === 'string' && PURPOSE.test(purpose)) out.purpose = purpose
  const state = receiptState(value)
  if (state !== undefined) out.state = state
  const input = own(value, 'input')
  if (count(input)) out.input = input
  const output = own(value, 'output')
  if (count(output)) out.output = output
  return out
}

const WAIT_REASONS: readonly LiveWaitReason[] = ['capacity', 'quota_check', 'rate_limited', 'quota_reset']
const WAIT_ROUTE_SECRET_WORD = /^(?:bearer|token|secret|password)/i

function safeWaitRoute(value: unknown): string | undefined {
  return isLiveRoute(value) && !WAIT_ROUTE_SECRET_WORD.test(value) ? value : undefined
}

function epoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** A wait rebuilt from its enum, validated route string name and times; anything else (endpoint, account, text) is dropped. */
export function waitView(value: unknown): LiveWaitView | undefined {
  if (!isFields(value)) return undefined
  const reason = WAIT_REASONS.find(item => item === own(value, 'reason'))
  const since = own(value, 'since')
  if (reason === undefined || !epoch(since)) return undefined
  const out: LiveWaitView = { reason, since }
  const route = safeWaitRoute(own(value, 'route'))
  if (route !== undefined) out.route = route
  const until = own(value, 'until')
  if (epoch(until) && until >= since) out.until = until
  return out
}

const ROUTE_LABELS: ReadonlyMap<string, string> = new Map([
  ['go', 'OpenCode Go'], ['ollama', 'Ollama'],
  ['qwen-token-plan', 'Qwen Token Plan'], ['qwen-token-plan-cn', 'Qwen Token Plan CN'],
  ['deepseek-api', 'DeepSeek 官方 API'], ['openrouter', 'OpenRouter'], ['opencode-zen', 'OpenCode Zen'],
  ['deepinfra', 'DeepInfra'], ['fireworks', 'Fireworks'], ['together', 'Together AI'],
  ['baseten', 'Baseten'], ['dashscope', '阿里云百炼'], ['volcengine', '火山方舟'],
  ['siliconflow', '硅基流动'], ['novita', 'Novita AI'], ['huggingface', 'Hugging Face'],
  ['vercel-ai-gateway', 'Vercel AI Gateway'],
])

/** For T3: 「T3 在 11:20 改为只用 Ollama」 or any registered route name, in the host's local time. */
function pickedSentence(picked: LivePickedView, mode: string): string {
  const to = mode === 'auto' ? '自动选路' : safeWaitRoute(mode) ? `只用 ${ROUTE_LABELS.get(mode) ?? mode}` : undefined
  if (to === undefined) return ''
  const d = new Date(picked.at)
  const hm = [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')
  return `${picked.by === 't3' ? 'T3 在' : picked.by === 'user' ? '用户在' : '在'} ${hm} 改为${to}`
}

function pickedView(value: unknown): LivePickedView | undefined {
  if (!isFields(value)) return undefined
  const at = own(value, 'at')
  if (!epoch(at)) return undefined
  const by = (['t3', 'user'] as const).find(item => item === own(value, 'by'))
  return by === undefined ? { at } : { by, at }
}

function safeAccountLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text || text.length > MAX_ACCOUNT_LABEL || UNSAFE_ACCOUNT_LABEL.test(text)) return undefined
  return text
}

/** Validate one per-account entry: only safe name and endpoint IDs (non-read-only), numbers, times and states; never account id, key ref or URL. */
function accountView(value: unknown, readOnly: boolean): LiveAccountView | undefined {
  if (!isFields(value)) return undefined
  const route = own(value, 'route')
  if (!isLiveRoute(route)) return undefined
  const group = own(value, 'group')
  if (typeof group !== 'string' || !ACTIVE.test(group) || ROUTE_SECRET.test(group)) return undefined
  const limit = own(value, 'limit')
  const inFlight = own(value, 'inFlight')
  const usable = own(value, 'usable')
  const limitSource = LIMIT_SOURCES.find(item => item === own(value, 'limitSource'))
  if (!count(limit) || !count(inFlight) || typeof usable !== 'boolean' || limitSource === undefined) return undefined
  // The group ID is the owner's fallback name for an unnamed account: liveRoute gives a read-only peer an ordinal.
  const out: LiveAccountView = { route, group, limit, limitSource, inFlight, usable }
  const code = accountReasonCode(value)
  if (code) out.meterReasonCode = code
  if (!readOnly) {
    const name = safeAccountLabel(own(value, 'label'))
    if (name !== undefined) out.label = name
    const rawEndpointIds = own(value, 'endpointIds')
    if (Array.isArray(rawEndpointIds)) {
      const seen = new Set<string>()
      for (const item of rawEndpointIds) {
        if (seen.size >= MAX_ENDPOINT_IDS) break
        if (typeof item === 'string' && ACTIVE.test(item) && !ROUTE_SECRET.test(item) && !WAIT_ROUTE_SECRET_WORD.test(item)) {
          seen.add(item)
        }
      }
      if (seen.size > 0) out.endpointIds = [...seen]
    }
  }
  const rawMeter = own(value, 'meter')
  if (rawMeter !== undefined) {
    const meter = meterView(rawMeter, code)
    if (meter !== undefined) out.meter = meter
  }
  if (own(value, 'autoNext') === true) out.autoNext = true
  return out
}

/** The endpoint id when it is a safe label, else the route name. */
function label(dispatch: LiveDispatchView): string {
  return dispatch.endpointId ?? dispatch.route
}

/**
 * Project one live view for T3 and the owner's panel. Only allowlisted,
 * validated fields are rebuilt; anything else is dropped.
 * @param view - what the service's `view(sessionId)` returned: the stable
 *   projection, marked `apiVersion: 1`.
 * @returns the session's pick as `mode`, what is in flight, what was used last
 *   and per-route meters.
 * @throws `LIVE_VIEW_INVALID` when `view` is not that projection or carries no valid pick.
 */
export function liveRoute(view: unknown, options?: { readOnly?: boolean }): LiveRouteView {
  if (!isFields(view) || own(view, 'apiVersion') !== 1) throw Error('LIVE_VIEW_INVALID')
  const mode = own(view, 'pick')
  if (!isLivePick(mode)) throw Error('LIVE_VIEW_INVALID')
  const pick: LivePick = mode
  const out: LiveRouteView = { simulation: false, protocol: 1, mode: pick, meters: {} }
  copyLineSignals(view, out)
  const active = dispatchView(own(view, 'active'))
  if (active !== undefined) {
    out.active = label(active)
    out.inFlight = active
  }
  const last = dispatchView(own(view, 'lastDispatch'))
  if (last !== undefined) out.lastDispatch = last
  const receipt = receiptView(own(view, 'lastReceipt'))
  if (receipt !== undefined) out.lastReceipt = receipt
  const used = last ?? receipt
  if (used !== undefined) out.lastUsed = label(used)
  const auxiliary = auxiliaryView(own(view, 'auxiliary'))
  if (auxiliary !== undefined) out.auxiliary = auxiliary
  // A wait is reported only while nothing is in flight: an admitted dispatch ends it.
  const waiting = active === undefined ? waitView(own(view, 'waiting')) : undefined
  if (waiting !== undefined) out.waiting = waiting
  const picked = pickedView(own(view, 'picked'))
  if (picked !== undefined) {
    out.picked = picked
    const sentence = pickedSentence(picked, pick)
    if (sentence) out.changed = sentence
  }
  const rawAccounts = own(view, 'accounts')
  if (Array.isArray(rawAccounts)) {
    const readOnly = options?.readOnly === true
    const list = rawAccounts.slice(0, MAX_ACCOUNTS)
      .map(item => accountView(item, readOnly))
      .filter((item): item is LiveAccountView => item !== undefined)
      // Ordinals after filtering, so a read-only peer sees account-1..n with no gaps.
      .map((item, i) => (readOnly ? { ...item, group: `account-${i + 1}` } : item))
    if (list.length > 0) out.accounts = list
  }
  const rawSubRoutes = own(view, 'subscriptionRoutes')
  if (Array.isArray(rawSubRoutes)) {
    const subRoutes = [...new Set(rawSubRoutes.filter(isLiveRoute))].slice(0, MAX_METERS)
    out.subscriptionRoutes = subRoutes
  }
  const lastFailure = publicFailureCodeOf(own(view, 'lastFailureCode'))
  if (lastFailure !== undefined) out.lastFailureCode = lastFailure
  const holdReason = speedHoldReasonOf(own(view, 'speedHoldReason'))
  if (holdReason !== undefined) out.speedHoldReason = holdReason
  const officialOn = own(view, 'officialBalanceEnabled')
  if (typeof officialOn === 'boolean') out.officialBalanceEnabled = officialOn
  const officialServesT3 = own(view, 'officialBalanceServesT3')
  if (typeof officialServesT3 === 'boolean') out.officialBalanceServesT3 = officialServesT3
  const meters = own(view, 'meters')
  if (isFields(meters)) {
    let seen = 0
    for (const route of Object.keys(meters)) {
      if (!isLiveRoute(route)) continue
      const meter = meterView(own(meters, route), routeAccountReason(out.accounts, route) ?? undefined)
      if (meter !== undefined) {
        out.meters[route] = meter
        if (++seen >= MAX_METERS) break
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Host capabilities
// ---------------------------------------------------------------------------

declare const __HB_VERSION__: string | undefined

/** The bridge build's own version: the release define, or `dev` for an unreleased build. */
export function bridgeVersion(): string {
  const version = typeof __HB_VERSION__ !== 'undefined' ? __HB_VERSION__ : 'dev'
  return typeof version === 'string' && version.length > 0 ? version : 'dev'
}

/** Smart Flash's subscription routing: the only capability that can execute a live task. */
export const FLASH_CAPABILITY = 'smart-flash.subscriptions'
/** Every capability the bridge may ever report, in report order. Nothing else is listed. */
export const HOST_CAPABILITIES: readonly string[] = [FLASH_CAPABILITY, ...NATIVE_CAPABILITY_IDS]

export type { HostCapability }
/** What a capability source reports when asked. */
export type CapabilityState = { available: boolean; version?: string }
/** A live, read-only, synchronous reading; it may throw, which reports the capability unavailable. */
export type CapabilityProbe = () => CapabilityState

/** The one synchronous host snapshot shared with the owner's panel, the activation record and the CLI. */
export type HostInspection = {
  bridgeVersion: string
  flashAvailable: boolean
  capabilities: HostCapability[]
}

const CAPABILITY_ID = /^[a-z][a-z0-9-]{0,31}(?:\.[a-z][a-z0-9-]{0,31}){0,3}$/

type Declared = { id: string; idle?: () => string | undefined }
type Registration = { probe: CapabilityProbe } | { native: typeof NATIVE_PROBES[number]; ctx: Context }

/**
 * The bridge's explicit capability registry. Only declared capability ids are
 * ever reported, in declaration order. A source registers while it can answer
 * and is revoked when it goes away; a revoked capability reports
 * `available: false` and keeps no reference to what it reported before.
 */
export class CapabilityRegistry {
  readonly #declared: Declared[] = []
  readonly #live = new Map<string, Registration>()
  readonly #listeners = new Set<() => void>()
  #closed = false

  /**
   * Declare a reportable capability.
   * @param id - lower-case dotted id.
   * @param idle - optional installed-version reading used while no source is registered.
   */
  declare(id: string, idle?: () => string | undefined): void {
    if (this.#closed) throw Error('CAPABILITIES_CLOSED')
    if (!CAPABILITY_ID.test(id)) throw Error('CAPABILITY_ID_INVALID')
    if (this.#declared.some(entry => entry.id === id)) throw Error('CAPABILITY_ALREADY_DECLARED')
    this.#declared.push({ id, idle })
  }

  /**
   * Register the live source of a declared capability.
   * @param id - a declared id with no live source.
   * @param probe - read on every report; never cached.
   * @returns revoke: idempotent, and it only ever removes this registration.
   */
  register(id: string, probe: CapabilityProbe): () => void {
    return this.#register(id, { probe })
  }

  /** Native probes share the Loader walk within list(), never across reports. */
  registerNatives(ctx: Context): () => void {
    if (this.#closed) throw Error('CAPABILITIES_CLOSED')
    for (const native of NATIVE_PROBES) {
      if (!this.#declared.some(entry => entry.id === native.id)) throw Error('CAPABILITY_NOT_DECLARED')
      if (this.#live.has(native.id)) throw Error('CAPABILITY_ALREADY_REGISTERED')
    }
    const revokes: (() => void)[] = []
    try {
      for (const native of NATIVE_PROBES) revokes.push(this.#register(native.id, { native, ctx }))
    } catch (error) {
      for (let i = revokes.length - 1; i >= 0; i--) revokes[i]()
      throw error
    }
    return () => { for (const revoke of revokes) revoke() }
  }

  #register(id: string, registration: Registration): () => void {
    if (this.#closed) throw Error('CAPABILITIES_CLOSED')
    if (!this.#declared.some(entry => entry.id === id)) throw Error('CAPABILITY_NOT_DECLARED')
    if (this.#live.has(id)) throw Error('CAPABILITY_ALREADY_REGISTERED')
    this.#live.set(id, registration)
    this.#changed()
    return () => {
      if (this.#live.get(id) !== registration) return
      this.#live.delete(id)
      this.#changed()
    }
  }

  /** Whether a live source is registered for `id` right now. */
  registered(id: string): boolean {
    return this.#live.has(id)
  }

  /** Every declared capability as it stands now. */
  list(): HostCapability[] {
    let readers: Map<Context, ReturnType<typeof createNativeReader>> | undefined
    return this.#declared.map(({ id, idle }) => {
      const registration = this.#live.get(id)
      if (registration === undefined) return withVersion({ id, available: false }, read(idle))
      let state: CapabilityState
      try {
        if ('native' in registration) {
          readers ??= new Map()
          let readNative = readers.get(registration.ctx)
          if (!readNative) {
            readNative = createNativeReader(registration.ctx)
            readers.set(registration.ctx, readNative)
          }
          state = readNative(registration.native)
        } else state = registration.probe()
      } catch {
        return { id, available: false }
      }
      return withVersion({ id, available: state?.available === true }, state?.version ?? read(idle))
    })
  }

  /**
   * Observe registrations and revocations.
   * @returns unsubscribe.
   */
  onChange(listener: () => void): () => void {
    if (this.#closed) return () => {}
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  /** Revoke everything; the registry accepts nothing afterwards. */
  close(): void {
    this.#closed = true
    this.#live.clear()
    this.#listeners.clear()
  }

  #changed(): void {
    for (const listener of [...this.#listeners]) {
      try { listener() } catch { /* observers never break a registration */ }
    }
  }
}

function read(idle: (() => string | undefined) | undefined): string | undefined {
  if (idle === undefined) return undefined
  try {
    return idle()
  } catch {
    return undefined
  }
}

function withVersion(capability: HostCapability, version: unknown): HostCapability {
  const safe = safeVersion(version)
  if (safe !== undefined) capability.version = safe
  return capability
}

function installedFlash(ctx: Context): string | undefined {
  return FLASH_PACKAGES.map(name => pluginVersion(ctx, name)).find(version => version !== undefined)
}

/** Smart Flash's own reported version, when its service states one. */
function serviceVersion(service: unknown): string | undefined {
  if (!isObjectLike(service)) return undefined
  try {
    return safeVersion(service.version)
  } catch {
    return undefined
  }
}

/**
 * Smart Flash as the bridge sees it right now: available while its service is
 * provided and shaped like the contract; the version its service states, else
 * the installed package's version (also while it is not loaded).
 */
export function flashState(ctx: Context): CapabilityState {
  const service = lookup(ctx)
  const available = shaped(service)
  const version = (available ? serviceVersion(service) : undefined) ?? installedFlash(ctx)
  return version === undefined ? { available } : { available, version }
}

const registries = new WeakMap<object, CapabilityRegistry>()

/**
 * Create the registry of one bridge instance and attach it to `ctx`'s fiber,
 * so {@link inspectHost} on that context or any context below it reads it.
 * Smart Flash is declared (it is bound and revoked by live-index.ts); the
 * native capabilities are declared and registered here. Detached and closed
 * when the fiber unloads.
 * @param ctx - the live host's plugin context.
 */
export function attachCapabilities(ctx: Context, owner = ctx.fiber): CapabilityRegistry {
  const registry = new CapabilityRegistry()
  registry.declare(FLASH_CAPABILITY, () => installedFlash(ctx))
  for (const id of NATIVE_CAPABILITY_IDS) registry.declare(id)
  ctx.effect(() => {
    registries.set(owner, registry)
    const revokeNatives = registry.registerNatives(ctx)
    return () => {
      revokeNatives()
      if (registries.get(owner) === registry) registries.delete(owner)
      registry.close()
    }
  }, 'harness-bridge: host capability registry')
  return registry
}

/** The registry attached to `ctx`'s fiber or the nearest fiber above it. */
export function capabilitiesOf(ctx: Context): CapabilityRegistry | undefined {
  let fiber: unknown = ctx.fiber
  for (let depth = 0; depth < 64 && isObjectLike(fiber); depth++) {
    const registry = registries.get(fiber)
    if (registry !== undefined) return registry
    let parent: unknown
    try {
      parent = (fiber as { parent?: { fiber?: unknown } }).parent?.fiber
    } catch {
      parent = undefined
    }
    if (parent === fiber) break
    fiber = parent
  }
  return undefined
}

/**
 * The host as the bridge sees it right now. Synchronous, read-only and
 * JSON-safe: the bridge's version, whether Smart Flash can serve, and every
 * allowlisted capability. Without an attached registry (another context) the
 * same capabilities are read live.
 * @param ctx - a bridge context; any context of the host still answers.
 */
export function inspectHost(ctx: Context): HostInspection {
  const registry = capabilitiesOf(ctx)
  let capabilities: HostCapability[]
  if (registry !== undefined) {
    capabilities = registry.list()
  } else {
    const flash = flashState(ctx)
    capabilities = [withVersion({ id: FLASH_CAPABILITY, available: flash.available }, flash.version), ...inspectNative(ctx)]
  }
  const flash = capabilities.find(capability => capability.id === FLASH_CAPABILITY)
  return { bridgeVersion: bridgeVersion(), flashAvailable: flash?.available === true, capabilities }
}

// ---------------------------------------------------------------------------
// Activation record (read by the local CLI)
// ---------------------------------------------------------------------------

/** `dshPath('state', ...ACTIVATION_DIR, ACTIVATION_FILE)` is the record of the running bridge. */
export const ACTIVATION_DIR = ['harness-bridge'] as const
export const ACTIVATION_FILE = 'activation.json'

export type ActivationPhase = 'ready' | 'closed'
/**
 * The bridge's own report, written when it is ready, whenever a capability
 * changes and when it closes. A self-report: it proves nothing once `pid` is
 * gone, and `at` is when it was observed. Exactly these fields; no identity,
 * session, command, message, path or credential.
 */
export type ActivationRecord = HostInspection & { pid: number; at: number } &
  ({ phase: ActivationPhase } | ({ phase: 'incompatible' } & HostMismatch))

/**
 * The record for `ctx` now.
 * @param ctx - the live host's plugin context.
 * @param phase - `ready` while serving, `closed` once unloading.
 * @param now - clock.
 */
export function activationRecord(ctx: Context, phase: ActivationPhase, now = Date.now()): ActivationRecord {
  const { bridgeVersion: version, flashAvailable, capabilities } = inspectHost(ctx)
  return { bridgeVersion: version, flashAvailable, capabilities, pid: process.pid, at: now, phase }
}

const BRIDGE_VERSION = /^[0-9A-Za-z.+-]{1,64}$/
const MAX_CAPABILITIES = 32

/**
 * Strict reader for the CLI: rebuilds only the known, validated fields of a
 * parsed activation record.
 * @param value - `JSON.parse` of the file.
 * @returns the record, or `undefined` when anything required is missing or malformed.
 */
export function parseActivation(value: unknown): ActivationRecord | undefined {
  if (!isFields(value)) return undefined
  const version = own(value, 'bridgeVersion')
  const flashAvailable = own(value, 'flashAvailable')
  const list = own(value, 'capabilities')
  const pid = own(value, 'pid')
  const at = own(value, 'at')
  const phase = own(value, 'phase')
  if (typeof version !== 'string' || !BRIDGE_VERSION.test(version) || typeof flashAvailable !== 'boolean') return undefined
  if (!Array.isArray(list) || list.length > MAX_CAPABILITIES) return undefined
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || !amount(at)) return undefined
  if (phase === 'incompatible') {
    const mismatch = parseMismatch(own(value, 'hostVersion'), own(value, 'missingCapabilities'))
    if (!mismatch || flashAvailable || list.length) return undefined
    return { bridgeVersion: version, flashAvailable, capabilities: [], pid, at, phase, ...mismatch }
  }
  if (phase !== 'ready' && phase !== 'closed') return undefined
  const capabilities: HostCapability[] = []
  for (const item of list) {
    if (!isFields(item)) return undefined
    const id = own(item, 'id')
    const available = own(item, 'available')
    if (typeof id !== 'string' || !CAPABILITY_ID.test(id) || typeof available !== 'boolean') return undefined
    if (capabilities.some(capability => capability.id === id)) return undefined
    capabilities.push(withVersion({ id, available }, own(item, 'version')))
  }
  return { bridgeVersion: version, flashAvailable, capabilities, pid, at, phase }
}
