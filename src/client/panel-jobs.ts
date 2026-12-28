/**
 * Pure job, concurrency, review, connection-status and session-helper logic for the Harness Bridge panel.
 *
 * Zero runtime dependencies on `@deepseek-ai/*`, React, CSS, the DOM or `./remote.ts`:
 * imports only `../protocol.ts`, `./panel-errors.ts` and `./panel-meters.ts` at runtime (`import type` for `./remote.ts`).
 */
import {
  LIVE_NAME, getUiLocale, localize, t, jobError as formatJobError, normalizeReasonCode, sessionReason,
} from './panel-errors.ts'
import {
  ENABLE_BLOCK, LIVE_ROUTES, METER_FLAGS, PAYG_ROUTE_IDS, SIMULATED, amount, endedClock, finite, isRecord,
  isSubscriptionMeterEntry, linesDown, resetTime, routeFields, routeSimulated, stamp, startTime, waitReasonText,
  waitText,
  type LinesDown, type Tone, type UsageSnapshot,
} from './panel-meters.ts'
import { safeEndpoint } from '../protocol.ts'
import type { UiLocale } from './i18n.ts'
import type {
  BridgeView as BaseBridgeView, PanelAction as BasePanelAction, ParallelView, RememberGrantView, RememberView,
} from './remote.ts'

export type PanelAction =
  | Exclude<BasePanelAction, { kind: 'pair' }>
  | { kind: 'pair'; id: string; accept: boolean; allowSend: boolean; extended?: boolean }

export type HostCapability = {
  id: string
  available: boolean
  version?: string
}

export type HostDiagnostics = {
  bridgeVersion: string
  flashAvailable: boolean
  capabilities: Array<HostCapability>
}

export type TraceStep = {
  phase: string
  at: number
}

export type JobTrace = {
  endpoint?: string
  id: string
  state: string
  steps: Array<TraceStep>
  error?: string
  gap?: boolean
}

export type BridgeJob = BaseBridgeView['jobs'][number] & {
  trace?: JobTrace
  /** Bridge 0.2.18: why a queued or running job waits before sending (session busy or subscription line). */
  waiting?: unknown
  /** Bridge 0.2.20: 1-based queue place for waiting work-session jobs. */
  position?: number
  /** Stored work-session title, kept after the session is archived and leaves `view.workers`. */
  title?: string
}

export type BridgeView = Omit<BaseBridgeView, 'jobs' | 'host' | 'extended' | 'remembered' | 'remember'> & {
  extended?: boolean
  remembered?: boolean
  remember?: RememberView
  host?: HostDiagnostics
  jobs: BridgeJob[]
}

export type SubagentSummary = { total: number; running: number }

export type Notice = { tone: Tone; text: string }
export const BATCH_UNCONFIRMED: Notice = { tone: 'warn', text: '解除结果未确认。请刷新列表，按原任务号核对。不会自动重试。' }
export type Cancel = 'sending' | 'sent' | { error: string }
export type JobMeta = { label: string; tone: Tone; cancellable?: boolean }
export type JobAction = { kind: 'cancel' | 'reconcile'; id: string }
export type CopyResult = 'copied' | 'selected' | 'manual'
export type Disclosure = 'details' | 'host' | 'rules'
/** How the Host says the last connection ended (`view.lastLink`). */
export type LinkEnd = NonNullable<BaseBridgeView['lastLink']>
/**
 * Why the session is not connected: this panel's own disconnect, the Host's end-of-link note
 * (which survives closing and reopening the panel), or what the panel saw while open.
 */
export type DisconnectCause = 'manual' | LinkEnd['reason'] | 'ended-after-complete' | 'dropped' | null
export type BatchReviewTarget = { id: string; sessionId?: string; place: string; started: string; profile?: string; held?: true }
export function batchSessionCount(items: readonly BatchReviewTarget[]): number {
  return new Set(items.map(item => item.sessionId ?? item.id)).size
}
/** What releasing `ready` does: sessions that resume, and sessions still paused by a task that is not in it. */
export function batchEffect(view: BridgeView, waiting: readonly BridgeJob[], ready: readonly BatchReviewTarget[]): { resumes: number; paused: number } {
  const listed = new Set(ready.map(item => item.id)), resumes = new Set<string>(), paused = new Set<string>()
  for (const job of waiting) (listed.has(job.id) ? resumes : paused).add(job.sessionId ?? view.sessionId)
  for (const session of paused) resumes.delete(session)
  return { resumes: resumes.size, paused: paused.size }
}
export type BatchReview = { binding: string | undefined; items: readonly BatchReviewTarget[] }
export type BatchOutcome = { ok: number; held: number; more: number; lastError: string }
export type ConnectionChipInput = {
  view: BridgeView; expiredNow: boolean; cause: DisconnectCause; jobCount: number
  needsReview: boolean; reviewCount: number; down: LinesDown | undefined; canParallelDispatch: boolean
  flashMissing: boolean; reconnectWhileBusy: boolean; liveModel: boolean; live: boolean; hasLoad: boolean; unfinished: boolean
}
export type ConnectionChip = { label: string; tone: Tone; detail?: string }
export type DisconnectGuidanceInput = {
  live: boolean; cause: DisconnectCause; endedAt?: number; now: number; unfinished: boolean; needsReview: boolean
  latestJob?: BridgeJob; hasLinkedProfile?: boolean
}
export type DisconnectGuidanceModel = { tone?: Tone; lead?: string; text: string }
export type ProjectedJobs = {
  byTime: BridgeJob[]
  ordered: BridgeJob[]
  shown: BridgeJob[]
  queuedJobs: BridgeJob[]
  workerShown: boolean
  matches: Set<string> | null
  queueFolded: Set<string>
  listed: BridgeJob[]
  preview: number
  folded: Set<string>
}

/** The one selection the real bridge serves, as the model picker names it. */
export const LIVE_PROVIDER = 'smart-flash-live'
export const LIVE_MODEL = 'flash-1214'
export const LIVE_SCOPE = '真实订阅 · 仅当前会话'
/** What the grant reaches, once the owner lets T3 open sessions in folders it names. */
export const FOLDERS_SCOPE = '当前会话和 T3 自己开的会话'
export const QUICK_ALIASES = ['当前会话', '日常调试'] as const

export const JOB_STATES = new Map<string, JobMeta>([
  ['queued', { label: '排队中', tone: 'muted', cancellable: true }],
  ['running', { label: '运行中', tone: 'info', cancellable: true }],
  ['cancelling', { label: '正在停', tone: 'warn' }],
  ['completed', { label: '已完成', tone: 'ok' }],
  ['failed', { label: '失败', tone: 'err' }],
  ['cancelled', { label: '已取消', tone: 'muted' }],
  ['uncertain', { label: '待核实', tone: 'warn' }],
])
/** An `uncertain` task the owner has checked: nothing is left to do, though its result stays unknown. */
export const STOP_CONFIRMED: JobMeta = { label: '已确认停止', tone: 'muted' }
/** Accepted work that may still run after T3 has gone. */
export const ACTIVE_STATES = new Set(['queued', 'running', 'cancelling'])
/** Host capability labels for known ids; unknown ids display their sanitized id directly. */
export const CAPABILITY_NAMES = new Map([
  ['smart-flash.subscriptions', 'Smart Flash 订阅执行'],
  ['bridge.plugin', '本机桥接'],
  ['dsh.llm-pi-ai', '模型适配器'],
  ['dsh.agents', '执行器'],
  ['dsh.sessions', '会话'],
  ['dsh.llm', '模型服务'],
  ['dsh.sandbox-policy', '工具权限'],
  ['dsh.remote', '宿主通信'],
  ['dsh.connection', '本机连接'],
  ['dsh.plugin-packages', '插件管理'],
  ['dsh.computer-use', '桌面控制'],
  ['dsh.working-directory', '工作目录'],
  ['bridge-core', '桥接核心'],
  ['core', '桥接核心'],
  ['smart-flash', 'Smart Flash 订阅执行'],
  ['smart-flash-subscriptions', 'Smart Flash 订阅执行'],
  ['flash', 'Smart Flash 订阅执行'],
  ['native-inspection', '宿主只读诊断'],
  ['host-inspection', '宿主只读诊断'],
  ['host-info', '宿主版本信息'],
  ['plugins', '插件加载检查'],
])
export const JOB_LIMIT = 20
/** The owner's "no fixed limit" of work sessions (the host's own ceiling, see remote.ts). */
export const PARALLEL_LIMIT = 9999
export const PARALLEL_CHOICES = [1, 2, 4, 6, 8, 10, 12, 16, 24, 32, 64, PARALLEL_LIMIT]
/** Tasks shown before 「显示较早的任务」; tasks that need attention are always shown. */
export const JOB_PREVIEW = 4
export const NEVER_SENT = new Set(['NOT_SENT', 'WORKER_UNAVAILABLE', 'PARALLEL_OFF', 'QUEUE_FULL', 'FOLDER_NOT_FOUND', 'FOLDER_NOT_ALLOWED'])
export const RAW_SESSION_UUID = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const CLEANUP_SKIPS: readonly (readonly [string, string])[] = [
  ['running', '在跑'], ['queued', '在排队'], ['review', '等你核实'], ['owner', '你已接手'], ['already', '早已归档'], ['failed', 'DSH 没能归档，稍后再试'],
]
export const SECRET_PREFIX = /^(?:(?:sk|pk|rk|ghp|gho|github_pat|glpat|xox[abprs])[-_]|AKIA|eyJ|bearer\s)/i

// Stopping work or withdrawing access must never wait on a status snapshot.
export function canInterruptRead(action: PanelAction): boolean {
  return action.kind === 'cancel' || action.kind === 'disconnect' ||
    action.kind === 'disconnect-manual' ||
    action.kind === 'disable' || action.kind === 'forgetDevice' || action.kind === 'clear-revoked' ||
    action.kind === 'revoke-profile' ||
    (action.kind === 'pair' && !action.accept) ||
    ((action.kind === 'parallel' || action.kind === 'folders') && !action.enabled)
}

/** What the menu offers; a saved number that is not among them stays selectable. */
export const parallelChoices = (saved: number) =>
  saved > 0 && !PARALLEL_CHOICES.includes(saved) ? [saved, ...PARALLEL_CHOICES] : PARALLEL_CHOICES
export const parallelLabel = (max: number) => max >= PARALLEL_LIMIT ? localize('不限（自动跟订阅）') : String(max)
export const parallelUpTo = (max: number) => max >= PARALLEL_LIMIT ? localize('同时派几笔不限，自动跟订阅名额') : localize(`最多同时用 ${max} 个工作会话`)
/** Said when the subscriptions allow fewer than the owner's choice. */
export const parallelNow = (max: number, effective: number) => effective === 0
  ? localize(' 暂无可用名额，已保存的上限不变。')
  : max >= PARALLEL_LIMIT
    ? localize(` 当前不限上限，按订阅名额自动并发（最多 ${effective} 个）。`)
    : localize(` 订阅名额有限，现在最多同时 ${effective} 个。`)

/** Worth showing after the words 主会话: not blank, not a raw UUID, not those same words again. */
export function isSessionName(name: string | undefined): name is string {
  return !!name && name !== '主会话' && !RAW_SESSION_UUID.test(name)
}

/** Undefined when the main session has no name to show; the sentence then says just 主会话. */
export function humanSessionName(label: string | undefined, sessionId: string, lookup?: (id: string) => string | undefined): string | undefined {
  const fromHost = label?.trim()
  if (isSessionName(fromHost)) return fromHost
  const fromCatalog = lookup?.(sessionId)?.trim()
  if (isSessionName(fromCatalog)) return fromCatalog
  return isSessionName(sessionId) ? sessionId : undefined
}

export function rememberIneligibleText(reason: string | undefined): string {
  if (reason === 'device-record-unreadable') {
    return localize('这台电脑上有一份读不懂的旧授权（可能来自更新的版本或文件已损坏），请先清除旧记录后再试。')
  }
  const detail = sessionReason(reason, true, false)
  if (detail.text) return detail.next ? detail.text + t('。', '. ') + detail.next : detail.text
  return localize('当前会话暂不符合记住本机条件，请检查权限模式与会话状态后重试。')
}

export function formatRememberedTime(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return localize('早期版本记录')
  return resetTime.format(ms)
}

/** Disabling the bridge removes every named Desktop grant on this computer. The list also has those with no live listener
 * and damaged ones; an older host reports only the two flags. */
export function hasNamedProfiles(view: BridgeView): boolean {
  return !!view.profileCount || !!view.otherProfiles || !!view.rememberedProfiles?.length
}

/**
 * The saved access that switching the bridge off from this session revokes, as the host does it: that of every named tool on
 * this computer, whatever its session, and T3's only while this session's bridge is using it. Manual pairings elsewhere stay.
 */
export type DisableReach = {
  t3: boolean
  /** T3 has saved access that stays: for another session, or not in use here. */
  t3Kept: boolean
  /** Undefined on an older host, which says only that there are some. */
  tools: BridgeView['rememberedProfiles']
  named: boolean
}
export function disableReach(view: BridgeView): DisableReach {
  const t3 = view.remembered === true
  return { t3, t3Kept: !t3 && !!view.remember?.grant && !view.remember.cleanupPending, tools: view.rememberedProfiles?.length ? view.rememberedProfiles : undefined, named: hasNamedProfiles(view) }
}

/** The disable button says so when it revokes more than this session's pairing. */
export function disableLabel(view: BridgeView, locale: UiLocale): string {
  const { t3, t3Kept, named } = disableReach(view)
  if (!named && !t3) return t('停用桥接', 'Disable bridge', locale)
  return t3Kept ? t('停用并撤销其他工具的授权', 'Disable and revoke other tools', locale)
    : t('停用并撤销全部授权', 'Disable and revoke all access', locale)
}

/** The tools that lose their access, by name. */
export function disableNames({ t3, tools, named }: DisableReach, sessionId: string, locale: UiLocale): string {
  const names = tools?.map(({ profile, unreadable, sessionId: at }) => profile + (unreadable ? t('（记录已损坏）', ' (damaged record)', locale)
    : at !== sessionId ? t('（其他会话）', ' (another session)', locale) : ''))
    ?? (named ? [t('本机所有单独授权的工具', 'every separately approved tool on this computer', locale)] : [])
  return [...(t3 ? ['T3'] : []), ...names].join(t('、', ', ', locale))
}

/** Named profiles currently connected to this session (requires v0.5.26+ `connected` flag). */
export function connectedSessionProfiles(view: BridgeView): string[] {
  const rows = view.rememberedProfiles
  if (!Array.isArray(rows) || rows.length === 0) return []
  const names: string[] = []
  for (const row of rows) {
    if (!row.unreadable && row.sessionId === view.sessionId && row.connected === true) {
      names.push(row.profile)
    }
  }
  return names
}

/** Named tools given access to this session whose host says they are not connected now. An older host says nothing of it. */
export function waitingSessionProfiles(view: BridgeView): string[] {
  const rows = Array.isArray(view.rememberedProfiles) ? view.rememberedProfiles : []
  return rows.filter(row => !row.unreadable && row.sessionId === view.sessionId && row.connected === false).map(row => row.profile)
}

/** Named tools with a readable grant for this session, connected or waiting. */
export function sessionProfiles(view: BridgeView): string[] {
  const rows = Array.isArray(view.rememberedProfiles) ? view.rememberedProfiles : []
  return rows.filter(row => !row.unreadable && row.sessionId === view.sessionId).map(row => row.profile)
}

export const hasSessionProfiles = (view: BridgeView): boolean => sessionProfiles(view).length > 0

/** Whether a named tool may send tasks to this session. What stops the lines then concerns the owner, with or without T3. */
const profileMaySend = (view: BridgeView): boolean => Array.isArray(view.rememberedProfiles)
  && view.rememberedProfiles.some(row => !row.unreadable && row.sessionId === view.sessionId && row.write)

/** Never shows a raw UUID. Unlike humanSessionName, a session really titled 主会话 keeps that title. */
export function formatGrantSession(
  grant: RememberGrantView, sessionTitle?: (sessionId: string) => string | undefined, locale = getUiLocale(),
): string {
  const label = [grant.sessionLabel?.trim(), sessionTitle?.(grant.sessionId)?.trim()]
    .find(name => !!name && !RAW_SESSION_UUID.test(name))
  if (grant.isCurrentSession) return label ? t(`当前会话（${label}）`, `Current session (${label})`, locale) : localize('当前会话', locale)
  const showId = !RAW_SESSION_UUID.test(grant.sessionId)
  if (label) return showId ? t(`${label}（${grant.sessionId}）`, `${label} (${grant.sessionId})`, locale) : label
  return showId ? grant.sessionId : localize('主会话（未命名）', locale)
}

/** A persisted job must not inherit another turn's endpoint after a restart. */
export function taskEndpoint(job: BridgeJob): string {
  return job.trace?.id === job.id && safeEndpoint(job.trace.endpoint) ? job.trace.endpoint : ''
}

/** Hold only readings and the routing field layout from this panel opening and grant,
 * never an old routing value or task state.
 * A successful projection, including an empty one after credential replacement,
 * supersedes the old values. A missing projection proves no current eligibility. */
export function heldUsage(
  view: BridgeView,
  host: HostDiagnostics | undefined,
  previous?: UsageSnapshot,
  now = Date.now(),
): UsageSnapshot | undefined {
  const remembered = view.remembered === true
  if (view.simulation !== false || !view.enabled || host?.flashAvailable !== true || view.pending ||
      (!view.available && view.reason !== 'busy') || (!remembered &&
        (!view.connected || (view.expiresAt !== undefined && view.expiresAt <= now)))) return undefined
  const flashVersion = host.capabilities.find(capability => capability.id === 'smart-flash.subscriptions')?.version
  const grant = JSON.stringify([view.alias, remembered, view.allowSend, view.extended === true, host.bridgeVersion, flashVersion])
  if (view.route === undefined) return previous?.grant === grant ? previous : undefined
  if (routeSimulated(view.route)) return undefined
  const meters: Record<string, unknown> = {}
  const listedSubs = (view.route as { subscriptionRoutes?: unknown }).subscriptionRoutes
  const subSet = Array.isArray(listedSubs) && listedSubs.every(x => typeof x === 'string') ? new Set(listedSubs) : null
  const keys = isRecord(view.route.meters) ? Object.keys(view.route.meters).filter(k => !METER_FLAGS.has(k)).slice(0, 16) : [...LIVE_ROUTES]
  for (const key of keys) {
    const value = view.route.meters?.[key]
    if (PAYG_ROUTE_IDS.has(key) || (subSet !== null && !subSet.has(key))) continue
    if (isRecord(value) && isSubscriptionMeterEntry(key, value) && (value.quotaUnknown === true || amount(value.includedUsd) !== undefined || (Array.isArray(value.windows) && value.windows.length > 0))) {
      meters[key] = value
    }
  }
  return { grant, meters, routeFields: routeFields(view.route) }
}

export function connectionChip({
  view, expiredNow, cause, jobCount, needsReview, reviewCount, down, canParallelDispatch,
  flashMissing, reconnectWhileBusy, liveModel, live, hasLoad, unfinished,
}: ConnectionChipInput): ConnectionChip {
  // Busy with a remembered tool's own task is no fault of this session.
  const toolAtWork = view.reason === 'busy' && hasSessionProfiles(view)
  if (!view.available && !reconnectWhileBusy && !toolAtWork) {
    if (flashMissing) return { label: localize('Smart Flash 未加载'), tone: 'err' }
    if (down) return getUiLocale() === 'en' ? { ...down, label: localize(down.label) } : down
    if (live && !liveModel && (view.provider !== '' || view.model !== '')) return { label: localize('需切到 Flash 1214'), tone: 'warn' }
    const rc = normalizeReasonCode(view.reason ?? '')
    if (rc === 'smart-flash-outdated') return { label: localize('Smart Flash 需要升级'), tone: 'err' }
    if (rc === 'permission-bypass') return { label: localize('权限过高 · 已拒绝'), tone: 'err' }
    return { label: localize('当前会话不可用'), tone: view.enabled ? 'err' : 'muted' }
  }
  const canSend = maySend(view)
  if (down && (((view.connected || view.remembered === true) && canSend) || profileMaySend(view))) {
    return getUiLocale() === 'en' ? { ...down, label: localize(down.label) } : down
  }
  if (view.pending) return { label: localize('等你处理 · 待确认配对'), tone: 'warn' }
  if (view.connected && expiredNow) return { label: localize('等你处理 · 授权已到期'), tone: 'err' }
  if (needsReview) return { label: localize(`等你处理 · ${reviewCount || 1} 笔待核实`), tone: 'warn' }
  if (view.connected) {
    const links = view.sessionLinks
    const t3Online = links ? links.remembered !== 'off' : (view.remembered === true || canParallelDispatch)
    const onlineCanSend = links ? (links.manual === 'write' || links.remembered === 'write') : canSend
    const onlineCanParallel = canParallelDispatch && t3Online
    // Both links online with different access: the details say who may do what.
    if (links && links.manual !== 'off' && t3Online && links.manual !== links.remembered) {
      return (hasLoad || view.busy) && !onlineCanParallel ? { label: localize('已连接 · 忙碌中'), tone: 'warn' }
        : { label: localize('已连接 · 权限不同'), tone: 'ok' }
    }
    const prefix = t3Online ? '已连接 T3' : '已连接'
    if (hasLoad) {
      if (!onlineCanSend) return { label: localize(`${prefix} · 只能查看`), tone: 'ok' }
      if (onlineCanParallel) return { label: localize('已连接 T3 · 可继续派'), tone: 'ok' }
      return { label: localize(`${prefix} · 忙碌中`), tone: 'warn' }
    }
    if (view.busy && onlineCanSend && !onlineCanParallel) {
      return { label: localize(`${prefix} · 忙碌中`), tone: 'warn' }
    }
    return { label: localize(`${prefix} · ${onlineCanSend ? '可发单' : '只能查看'}`), tone: 'ok' }
  }
  // Remembered and between clients: ready, not broken; and no client is claimed either.
  if (view.enabled && view.remembered === true) {
    // Without parallel dispatch a busy session cannot accept new tasks, so match the body warning instead of showing green ready.
    if (canSend && !canParallelDispatch && (view.busy || hasLoad)) {
      return {
        label: localize('已记住本机 · 忙碌中'),
        tone: 'warn', ...(unfinished ? {} : { detail: localize('现在没有 T3 连着') }),
      }
    }
    return {
      label: canSend ? localize('随时可用 · T3 发单时自动连上') : localize('已记住本机 · 只能查看'),
      tone: 'ok', ...(unfinished ? {} : { detail: localize('现在没有 T3 连着') }),
    }
  }
  const idle: ConnectionChip = !view.enabled ? { label: localize('未连接'), tone: 'muted' }
    : cause === 'expired' ? { label: localize('当前已断开 · 授权失效'), tone: 'err' }
    : cause === 'manual' ? { label: localize('当前已断开 · 已手动断开'), tone: 'muted' }
    : cause === 'revoked' ? { label: localize('当前已断开 · 授权已撤销'), tone: 'muted' }
    : cause === 'link-lost' ? { label: localize('当前已断开 · 连接意外中断'), tone: 'warn' }
    : cause === 'dropped' ? { label: localize('当前已断开'), tone: 'warn' }
    : cause === 'client-closed' ? { label: localize('当前已断开 · 工具已结束连接'), tone: 'muted' }
    : cause === 'ended-after-complete' || jobCount > 0 ? { label: localize('当前已断开'), tone: 'muted' }
    : { label: localize('未配对'), tone: 'muted' }
  if (idle.tone === 'muted' && !unfinished) {
    const linked = connectedSessionProfiles(view)
    if (linked.length > 0) {
      return {
        label: linked.length === 1
          ? t(`已连接 ${linked[0]!}`, `Connected · ${linked[0]!}`)
          : t(`已连接 ${linked.length} 个工具`, `Connected · ${linked.length} tools`),
        tone: 'ok',
      }
    }
    // Only in place of "never used": how T3's own connection ended stays on screen.
    const waiting = !view.enabled || (cause === null && jobCount === 0) ? waitingSessionProfiles(view) : []
    if (waiting.length > 0) {
      return {
        label: waiting.length === 1
          ? t(`等 ${waiting[0]!} 连上`, `Waiting for ${waiting[0]!}`)
          : t(`等 ${waiting.length} 个工具连上`, `Waiting for ${waiting.length} tools`),
        tone: 'muted',
      }
    }
  }
  return idle
}

/** A manual pairing can still send when the saved grant only permits reading.
 * Only a saved write grant, however, can open work sessions. */
export function maySend(view: BridgeView): boolean {
  return view.sessionLinks ? view.sessionLinks.manual === 'write' || workerAccess(view) : view.allowSend
}

export function workerAccess(view: BridgeView): boolean {
  if (!view.sessionLinks) return view.allowSend
  const grant = view.remember?.grant
  return view.sessionLinks.remembered === 'write'
    || (view.remembered === true && grant?.isCurrentSession === true && grant.write)
}

/** Concise status summary for the DSH Settings plugin page, sharing the panel's exact vocabulary. */
export function bridgeStatusSummary(view: BridgeView, now = Date.now()): { label: string; tone: Tone } {
  const live = view.simulation === false
  const host = isHostDiagnostics(view.host) ? view.host : undefined
  const flashMissing = host !== undefined && host.flashAvailable === false
  const liveModel = isLiveModel(view)
  const reconnectWhileBusy = view.enabled && view.busy && view.reason === 'busy'
  const jobs = Array.isArray(view.jobs) ? view.jobs : []
  const reviewCount = jobs.filter(j => j.state === 'uncertain' && j.needsReview === true).length
  const activeCount = jobs.filter(j => ACTIVE_STATES.has(j.state)).length
  const t3Jobs = jobs.filter(j => j.profile === undefined)
  const parallel = parallelOf(view)
  const canParallelDispatch = Boolean(
    workerAccess(view) && parallel?.enabled && parallel.available !== false
    && (parallel.effective === undefined || parallel.effective > 0),
  )
  const hasLoad = (view.connected || view.remembered === true) && reviewCount === 0
    && (activeCount > 0 || (parallel !== undefined && (parallel.running > 0 || parallel.queued > 0 || (parallel.stopping ?? 0) > 0)))
  const expiredNow = view.remembered !== true && view.connected && typeof view.expiresAt === 'number' && view.expiresAt <= now
  const chip = connectionChip({
    view, expiredNow, cause: endedLink(view)?.reason ?? null, jobCount: t3Jobs.length,
    needsReview: reviewCount > 0, reviewCount,
    down: linesDown(view, now), canParallelDispatch,
    flashMissing, reconnectWhileBusy, liveModel, live, hasLoad,
    unfinished: !view.connected && t3Jobs.some(j => ACTIVE_STATES.has(j.state)),
  })
  return { label: chip.label, tone: chip.tone }
}

export function cancelFeedback(state: string, cancel: Cancel | undefined): Notice | null {
  if (cancel === undefined) return null
  if (cancel === 'sending') return { tone: 'info', text: localize('正在发送取消请求…') }
  if (typeof cancel === 'object') return { tone: 'err', text: localize(`取消请求：${cancel.error}。`) }
  switch (state) {
    case 'queued':
    case 'running': return { tone: 'warn', text: localize('取消未确认：请求已送达主控，等待运行时确认。') }
    case 'cancelling': return { tone: 'info', text: localize('运行时已收到取消请求，正在停止…') }
    case 'cancelled': return { tone: 'ok', text: localize('已取消（运行时已确认）。') }
    case 'completed': return { tone: 'warn', text: localize('取消未生效：任务在取消前已完成。') }
    case 'failed': return { tone: 'muted', text: localize('任务已以失败结束。') }
    case 'uncertain': return { tone: 'warn', text: localize('待核实：无法确认取消是否生效，请在会话中核对。') }
    default: return { tone: 'warn', text: localize('取消未确认：任务状态未知。') }
  }
}

/** The Host says the owner checked this task and it has stopped. Its silence never counts: an older Host cannot tell,
 * and a task that still holds its session is still to be checked. */
export function stopConfirmed(job: BridgeJob): boolean {
  return job.state === 'uncertain' && job.reviewed === true && job.needsReview !== true
}

/** A task's state word, the same in its row and in the search; none for a state this panel does not know. */
export function jobMeta(job: BridgeJob): JobMeta | undefined {
  if (job.stopping === true && ACTIVE_STATES.has(job.state)) return { label: localize('正在停'), tone: 'warn' }
  if (waitingForRoute(job)) return { label: localize('等线路'), tone: 'muted', cancellable: true }
  const meta = stopConfirmed(job) ? STOP_CONFIRMED : JOB_STATES.get(job.state)
  return meta && getUiLocale() === 'en' ? { ...meta, label: localize(meta.label) } : meta
}

export function waitingForRoute(job: BridgeJob): boolean {
  return job.state === 'running' && isRecord(job.waiting)
    && job.waiting.reason !== 'session_busy' && job.waiting.reason !== 'worker_slot'
    && waitReasonText(job.waiting) !== ''
}

/** The host counts work sessions across all pages. Only positively bound owner
 * jobs are additional; queued workers may not have a session id yet. */
export function taskLoad(view: BridgeView): string[] {
  const p = parallelOf(view)
  const owner = { running: 0, queued: 0, stopping: 0, waiting: 0 }
  const workers = { ...owner }
  for (const job of Array.isArray(view.jobs) ? view.jobs : []) {
    if (!ACTIVE_STATES.has(job.state)) continue
    const counts = job.sessionId === view.sessionId && !job.worker ? owner : workers
    if (job.state === 'queued') counts.queued++
    else {
      counts.running++
      if (job.stopping || job.state === 'cancelling') counts.stopping++
      else if (waitingForRoute(job)) counts.waiting++
    }
  }
  const occupied = p?.running || workers.running
  const stopped = Math.min(occupied, p?.stopping ?? workers.stopping)
  const waiting = Math.min(occupied - stopped, p?.waiting ?? workers.waiting)
  const running = occupied - stopped - waiting + owner.running - owner.stopping - owner.waiting
  // A worker acquiring a session has left the queue and already occupies a slot.
  // Until acquisition completes that same job still reads 'queued' in the journal.
  const queued = (p && (p.running || p.queued) ? p.queued : workers.queued) + owner.queued
  const parts: string[] = []
  if (running) parts.push(localize(`在跑 ${running}`))
  if (waiting + owner.waiting) parts.push(localize(`等线路 ${waiting + owner.waiting}`))
  if (stopped + owner.stopping) parts.push(localize(`正在停 ${stopped + owner.stopping}`))
  if (queued) parts.push(localize(`排队 ${queued}`))
  return parts
}

/** Why a task ended as it did, the same in its row and in the search. After a confirmed stop the first reason, often
 * 「结果待核实」, gives way to what holds now; the task's details keep it. */
export function jobReason(job: BridgeJob, traceErrorLabel?: (code: string) => string | undefined): string {
  if (stopConfirmed(job)) return localize('结果仍不明，不会自动重发')
  return typeof job.error === 'string' ? formatJobError(job.error, traceErrorLabel) : ''
}

/** 「12/24 09:05:07 提交」. Same-named tasks cut off by one restart share their end time as well; this tells them
 * apart. Empty when the Host does not say. */
export function startedText(job: BridgeJob): string {
  return finite(job.startedAt) ? localize(`${startTime.format(job.startedAt)} 提交`) : ''
}

/** 0: a pause the owner must lift; 1: work that may still run; 2: finished or unknown. */
export function urgency(job: BridgeJob): number {
  if (job.state === 'uncertain' && job.needsReview === true) return 0
  return ACTIVE_STATES.has(job.state) ? 1 : 2
}

export function parallelOf(view: BridgeView): ParallelView | undefined {
  const p = view.parallel
  return p && typeof p.enabled === 'boolean' && finite(p.max) && finite(p.running) && finite(p.queued) ? p : undefined
}

/** A work session by its DSH title; the owner's own session is named only once work sessions are in the list. */
export function placeOf(
  job: BridgeJob,
  view: BridgeView,
  workerShown: boolean,
  workerTitles?: ReadonlyMap<string, string>,
): string | undefined {
  if (job.worker === true) {
    const title = (job.sessionId
      ? (workerTitles !== undefined
        ? workerTitles.get(job.sessionId)
        : view.workers?.find(worker => worker.sessionId === job.sessionId)?.title.trim())
      : undefined)
      || (typeof job.title === 'string' ? job.title.trim() : '')
    return title || localize('工作会话')
  }
  // The host names only work sessions; a task that never started (still waiting, or stopped before it was
  // sent) has no session at all, so it is not called the owner's own either.
  return workerShown && startedHere(job) ? localize('本会话') : undefined
}

export function startedHere(job: BridgeJob): boolean {
  if (job.state === 'queued') return false
  return !(typeof job.error === 'string' && NEVER_SENT.has(job.error.trim().toUpperCase()))
}

export function inWorker(job: BridgeJob): boolean {
  return job.worker === true && typeof job.sessionId === 'string' && job.sessionId !== ''
}

function reasonDupKey(j: BridgeJob): string {
  return `${j.state}\u0000${j.error ?? ''}\u0000${j.needsReview === true}\u0000${stopConfirmed(j)}`
}

/** O(N) single-pass computation of visible rows whose state+reason was already shown by an earlier visible row. */
export function repeatedReasonIds(rows: readonly BridgeJob[], hidden: (id: string) => boolean): Set<string> {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const row of rows) {
    if (hidden(row.id)) continue
    if (stopConfirmed(row) || (row.state !== 'uncertain' && (row.error ?? '') === '')) continue
    const key = reasonDupKey(row)
    if (seen.has(key)) repeated.add(row.id)
    else seen.add(key)
  }
  return repeated
}

export function jobWaitLine(job: BridgeJob, now = Date.now()): string {
  if (job.state !== 'running' && job.state !== 'queued') return ''
  const rawPos = typeof job.position === 'number' ? job.position
    : isRecord(job.waiting) && typeof job.waiting.position === 'number' ? job.waiting.position : undefined
  const pos = rawPos !== undefined && Number.isInteger(rawPos) && rawPos >= 1 ? rawPos : undefined
  const waited = waitText(job.waiting, now, pos)
  return waited || (job.state === 'queued' && pos !== undefined
    ? localize(`排第 ${pos} 位 · 并发已满，等空出工作会话`) : '')
}

export function projectJobs(opts: {
  view: BridgeView
  parallel: ParallelView | undefined
  find: string | null
  showQueue: boolean
  showAll: boolean
  focusedJob: string | undefined
  confirmingId: string | undefined
  openTraces: readonly string[]
  traceErrorLabel?: (code: string) => string | undefined
}): ProjectedJobs {
  const { view, parallel, find, showQueue, showAll, focusedJob, confirmingId, openTraces, traceErrorLabel } = opts
  const jobs = Array.isArray(view.jobs) ? view.jobs : []
  // Check whether jobs are already in descending updatedAt order in O(N) before paying for sort.
  let sortedDesc = true
  for (let i = 1; i < jobs.length; i++) {
    if (stamp(jobs[i - 1]!.updatedAt) < stamp(jobs[i]!.updatedAt)) {
      sortedDesc = false
      break
    }
  }
  const byTime = sortedDesc ? jobs.slice() : [...jobs].sort((a, b) => stamp(b.updatedAt) - stamp(a.updatedAt))
  // What needs the owner comes first (a pause to lift, then work in flight), then the most recent.
  // Same state: stable 4-bucket partition preserving registration order in O(N) without a second sort.
  const bReview: BridgeJob[] = []
  const bActive: BridgeJob[] = []
  const bQueued: BridgeJob[] = []
  const bOther: BridgeJob[] = []
  for (const job of jobs) {
    const u = urgency(job)
    if (u === 0) bReview.push(job)
    else if (u === 1) {
      if (parallel && job.state === 'queued') bQueued.push(job)
      else bActive.push(job)
    } else {
      bOther.push(job)
    }
  }
  const urgentCount = bReview.length + bActive.length + bQueued.length
  const ordered = [...bReview, ...bActive, ...bQueued, ...bOther]
  // Running, queued and awaiting review are always shown; older ones fill up to JOB_LIMIT.
  const shown = ordered.slice(0, Math.max(JOB_LIMIT, urgentCount))
  const queuedJobs = parallel ? bQueued : []
  const workerShown = shown.some(inWorker)
  // Search the local, public fields only (including session name and failure reason). Never filter out work
  // that needs attention, even if it arrived while the user was reading an older job.
  const query = find?.trim().toLowerCase()
  let matches: Set<string> | null = null
  if (query) {
    const workerRawTitles = new Map<string, string>()
    const workerTrimmedTitles = new Map<string, string>()
    if (Array.isArray(view.workers)) {
      for (const w of view.workers) {
        workerRawTitles.set(w.sessionId, w.title)
        const trimmed = w.title.trim()
        if (trimmed !== '') workerTrimmedTitles.set(w.sessionId, trimmed)
      }
    }
    matches = new Set<string>()
    for (const job of shown) {
      const place = placeOf(job, view, workerShown, workerTrimmedTitles) ?? ''
      const workerTitle = job.sessionId ? (workerRawTitles.get(job.sessionId) ?? '') : ''
      if ([job.id, place, workerTitle, taskEndpoint(job), jobMeta(job)?.label ?? '', jobReason(job, traceErrorLabel), job.profile ?? '']
        .some(field => field.toLowerCase().includes(query))) {
        matches.add(job.id)
      }
    }
  }
  const openTraceSet = openTraces.length > 0 ? new Set(openTraces) : null
  const queueMatched = matches !== null && queuedJobs.some(job => matches.has(job.id))
  // Many tasks waiting for a work session read as one line; a row being read, confirmed or matched by search stays out.
  const queueFolded = new Set(queuedJobs.length > 1 && !showQueue && !queueMatched ? queuedJobs
    .filter(job => job.id !== focusedJob && job.id !== confirmingId && !openTraceSet?.has(job.id)).map(job => job.id) : [])
  const listed = queueFolded.size === 0 ? shown : shown.filter(job => !queueFolded.has(job.id))
  let listedUrgent = 0
  for (const job of listed) if (urgency(job) < 2) listedUrgent++
  const preview = Math.max(JOB_PREVIEW, listedUrgent)
  // Incoming receipts must not fold away a timeline someone is reading,
  // the current keyboard control or a pending confirmation.
  const folded = matches ? new Set(shown.filter(job => !matches.has(job.id) && urgency(job) === 2
    && job.id !== focusedJob && job.id !== confirmingId).map(job => job.id))
    : new Set(showAll ? [] : listed.slice(preview)
    .filter(job => job.id !== focusedJob && job.id !== confirmingId && !openTraceSet?.has(job.id))
    .map(job => job.id))
  return { byTime, ordered, shown, queuedJobs, workerShown, matches, queueFolded, listed, preview, folded }
}

export function normalizeCode(raw: string): string {
  return raw.normalize('NFKC').replace(/[\s\-_.·]/g, '').toUpperCase()
}

export function aliasProblem(raw: string): string | null {
  const alias = raw.trim()
  if (!alias) return localize('请填写会话别名。')
  if (SECRET_PREFIX.test(alias)) return localize('这看起来像密钥或令牌。请使用普通名称作为别名。')
  if ([...alias].length > 32) return localize('别名最多 32 个字符。')
  if (/\p{C}/u.test(alias)) return localize('别名只能使用可见字符。')
  return null
}

/**
 * Whether the Host's answer shows the pause on this task is lifted; one rule for one task, several, and
 * a work session's own panel. The Host lists every task still to review plus the latest others, so a
 * reviewed old task may be gone: that counts, but only in this session's answer while it is still in charge.
 */
export function reviewLifted(next: unknown, view: BridgeView, id: string): boolean {
  if (!isRecord(next) || next.sessionId !== view.sessionId || !Array.isArray(next.jobs)) return false
  if (!view.enabled) {
    if (view.jobs.some(job => job.mainReview === true && job.id === id && job.needsReview)) {
      return next.jobs.some(job => isRecord(job) && job.id === id && job.state === 'uncertain'
        && job.needsReview === false && job.reviewed === true)
    }
    return isRecord(next.workerOf) && next.workerOf.mainSessionId === view.workerOf?.mainSessionId
      && next.workerOf.pendingReviewJobId === undefined
  }
  return next.enabled === true && next.jobs.every(job => isRecord(job)
    && (job.id !== id || (job.state === 'uncertain' && job.needsReview === false)))
}

export function hasNextReview(next: BridgeView, previous: BridgeView, id: string): boolean {
  if (next.sessionId !== previous.sessionId || !Array.isArray(next.jobs)) return false
  const old = previous.jobs.find(job => job.id === id)
  if (!next.enabled && !old?.mainReview) return false
  return !!old && next.jobs.some(job => job.id !== id && job.needsReview === true
    && (job.sessionId ?? next.sessionId) === (old.sessionId ?? previous.sessionId))
}

// Receipts, in submission order, are the only positive proof. A matching row
// still marked pending contradicts a release. An older released row may be
// outside the display window, so there need not be a row for every receipt.
export function batchOutcome(next: BridgeView, previous: BridgeView, targets: readonly BatchReviewTarget[]): BatchOutcome | undefined {
  const results = next.reviewResults
  if (!next.enabled || next.sessionId !== previous.sessionId || next.reviewBatch !== previous.reviewBatch
    || !Array.isArray(results) || results.length !== targets.length) return
  const jobs = new Map(next.jobs.map(job => [job.id, job]))
  const stillHeld = new Set(next.jobs.filter(job => job.needsReview).map(job => job.sessionId ?? next.sessionId))
  const sessions = new Map(previous.jobs.map(job => [job.id, job.sessionId ?? previous.sessionId]))
  const bySession = new Map<string, { held: boolean; failed: boolean }>()
  for (const [i, result] of results.entries()) {
    if (result.id !== targets[i]?.id) return
    const session = sessions.get(result.id)
    if (result.state === 'released') {
      const job = jobs.get(result.id)
      if (job && (job.state !== 'uncertain' || job.needsReview !== false)) return
      if (!session) return
    } else if (result.state !== 'held' && result.state !== 'failed') return
    const key = session ?? targets[i]?.sessionId ?? result.id
    const entry = bySession.get(key) ?? { held: false, failed: false }
    // Held also means someone already reviewed it elsewhere. Then only the session's other tasks can keep it paused.
    if (result.state === 'held') entry.held ||= jobs.get(result.id)?.needsReview !== false
    else if (result.state === 'failed') entry.failed = true
    bySession.set(key, entry)
  }
  let ok = 0
  let held = 0
  let more = 0
  for (const [session, state] of bySession) {
    if (state.failed) continue
    if (state.held) held++
    else if (stillHeld.has(session)) more++
    else ok++
  }
  return { ok, held, more, lastError: '' }
}

export function batchOutcomeNotice(result: BatchOutcome, total: number, hasBinding: boolean): Notice {
  const { ok, held, more, lastError } = result
  if (ok === total) {
    return { tone: 'ok', text: localize(`已放开 ${ok} 个会话。原任务不会自动重发。`) }
  }
  if (hasBinding || more) {
    const rest = total - ok
    const details = [
      held && `状态有变，跳过 ${held} 个`,
      more && `${more} 个另有任务待核实`,
      rest > held + more && `${rest - held - more} 个未能解除`,
    ].filter(Boolean).join('，')
    return { tone: 'warn', text: localize(`已放开 ${ok}/${total} 个会话。${rest} 个仍暂停（${details}）。请刷新后核对。`) }
  }
  const failed = total - ok - held
  return {
    tone: ok > 0 || failed === 0 ? 'warn' : 'err',
    text: localize(`已放开 ${ok}/${total} 个会话${held > 0 ? `，另有 ${held} 个会话状态已变化，已跳过` : ''}${
      failed > 0 ? `，另有 ${failed} 笔未解除${lastError ? `：${lastError}` : ''}` : ''}。`),
  }
}

export function pruneBatchReview(
  current: BatchReview,
  view: BridgeView,
  reviewJobs: readonly BridgeJob[],
): BatchReview | null | undefined {
  const pending = new Map(reviewJobs.map(job => [job.id, job]))
  const updated = current.items.flatMap(item => {
    const job = pending.get(item.id)
    if (!job) return []
    return [!item.held && reviewBlocked(view, job) ? { ...item, held: true as const } : item]
  })
  if (updated.length !== current.items.length || updated.some((item, i) => item !== current.items[i])) {
    return updated.length ? { ...current, items: updated } : null
  }
  return undefined
}

/** The main session's own activity cannot block review in another work session. */
export function reviewBlocked(view: BridgeView, job: BridgeJob): boolean {
  return job.backgroundActive === true || job.stopping === true || (!view.enabled && job.mainReview !== true)
    || (!inWorker(job) && (!view.available || view.busy))
}

/** Work sessions T3 opened that hold nothing running, queued or waiting for review (the Host decides for good). */
export function cleanableWorkerCount(view: BridgeView, jobs: readonly BridgeJob[]): number {
  const workers = view.workers
  if (!workers || workers.length === 0) return 0
  const busy = new Set<string>()
  for (const job of jobs) {
    if (job.sessionId && (ACTIVE_STATES.has(job.state) || job.needsReview === true)) busy.add(job.sessionId)
  }
  let count = 0
  for (const worker of workers) {
    if (worker.state === 'idle' && !busy.has(worker.sessionId)) count++
  }
  return count
}

export function enableBlockReason(opts: {
  view: BridgeView; flashMissing: boolean; down: LinesDown | undefined; live: boolean; liveModel: boolean
}): string | null {
  const { view, flashMissing, down, live, liveModel } = opts
  return view.busy ? localize('会话空闲后才能启用。')
    : flashMissing ? localize('Smart Flash 未加载，暂无法启用。')
    : !view.available ? (
      down ? localize(ENABLE_BLOCK[down.kind] ?? `${down.label}，请先处理后再启用。`)
        : live && !liveModel ? localize(`先将模型切到「${LIVE_NAME}」。`)
        : localize('按上方提示处理后才能启用。')
    ) : null
}

export function acceptBlockReason(view: BridgeView, reconnectWhileBusy: boolean): string | null {
  return !view.enabled ? localize('桥接已停用，只能拒绝。')
    : reconnectWhileBusy ? null
    : !view.available || view.busy ? localize('当前会话无法确认配对。') : null
}

/** An unavailable session still allows these: name only the ones on screen right now. */
export function stillAllowedActions(opts: {
  view: BridgeView; remembered: boolean; manualActive: boolean; manualWithGrant: boolean; jobs: readonly BridgeJob[]
}): string[] {
  const { view, remembered, manualActive, manualWithGrant, jobs } = opts
  return [
    view.enabled ? localize('停用') : '',
    view.enabled && remembered ? (view.remember ? localize('撤销记住本机') : localize('撤销本机授权')) : '',
    view.enabled && (manualActive || (view.connected && !remembered)) ? (manualWithGrant ? localize('断开手动配对') : localize('断开')) : '',
    view.pending ? localize('拒绝配对') : '',
    jobs.some(job => JOB_STATES.get(job.state)?.cancellable === true) ? localize('取消任务') : '',
  ].filter(text => text !== '')
}

/** Whether a manual pairing that ended still needs the owner, even with another tool connected. */
export function pairingNeedsOwner(cause: DisconnectCause, unfinished: boolean, needsReview: boolean): boolean {
  return needsReview || unfinished || cause === 'expired' || cause === 'link-lost' || cause === 'dropped'
}

/**
 * What to do while not connected. A known cause of the disconnect (expiry, this panel's
 * disconnect, a revoked or lost link) outranks an older finished job, which only explains a
 * link that T3 itself closed or whose end the panel did not see.
 */
export function disconnectGuidanceModel({
  live, cause, endedAt, now, unfinished, needsReview, latestJob, hasLinkedProfile,
}: DisconnectGuidanceInput): DisconnectGuidanceModel {
  const codeHint = live ? '6 位数字' : '工具显示的校验码'
  // When the Host saw the link end, so the reason is not taken for an earlier one.
  const at = endedAt === undefined ? '' : `于 ${endedClock(endedAt, now)} `
  if (cause === 'expired') {
    return {
      tone: 'err',
      lead: localize('授权已失效'),
      text: localize(`：连接已${at}过期，不会静默重授。下一步：复制下方完整连接名给工具重新配对并由你本人输入 ${codeHint}；查询旧任务请复用原编号，勿重发。`),
    }
  }
  if (needsReview) {
    return {
      tone: 'warn',
      lead: localize('手动配对已断开，有待核实任务'),
      text: localize(hasLinkedProfile ? '：先在下方核对输出并解除暂停，切勿重发。如需手动连接，请重新配对。'
        : '：先在下方核对输出并解除暂停，再复制连接名给工具重新配对，切勿重发。'),
    }
  }
  if (unfinished) {
    return {
      text: localize(`手动配对已断开，仍有任务未结束。下一步：复制下方完整连接名给工具重新配对，再由你本人输入 ${codeHint}并用原任务号查状态，勿换号重发。`),
    }
  }
  // Another tool is still connected, so a manual pairing that simply ended needs nothing from the owner.
  if (hasLinkedProfile && !pairingNeedsOwner(cause, unfinished, needsReview)) {
    return { text: localize('要再手动连接一个工具，点「复制连接名」粘给它。') }
  }
  if (cause === 'manual') {
    return {
      text: localize(`已手动断开。如需重新连接，复制下方完整连接名给工具，再由你本人输入 ${codeHint}（重新配对默认只读）。`),
    }
  }
  if (cause === 'revoked') {
    return {
      text: localize(`授权已${at}撤销，连接不会自动恢复。如需重新连接，复制下方完整连接名给工具，再由你本人输入 ${codeHint}（重新配对默认只读）。`),
    }
  }
  if (cause === 'link-lost') {
    return {
      tone: 'warn',
      lead: localize(`连接已${at}意外中断`),
      text: localize(`：断开不等于任务已完成。下一步：先核对下方任务状态，再复制完整连接名给工具重新配对并由你本人输入 ${codeHint}。`),
    }
  }
  if (latestJob?.state === 'completed') {
    return {
      tone: 'ok',
      lead: localize('上次任务已完成，当前连接已结束'),
      text: localize(`：短客户端退出不影响已完成结果。下一步：如需继续，复制下方完整连接名给工具，由你本人输入 ${codeHint}（无需重发已完成任务）。`),
    }
  }
  if (latestJob?.state === 'failed') {
    return {
      tone: 'warn',
      lead: localize('当前已断开 · 最近任务失败'),
      text: localize(`：先看下方任务错误原因，再决定是否复制连接名给工具重新配对并输入 ${codeHint}。`),
    }
  }
  if (cause === 'dropped') {
    return {
      tone: 'warn',
      lead: localize('当前连接已断开'),
      text: localize(`：下一步：先核对下方任务状态，再复制完整连接名给工具重新配对并由你本人输入 ${codeHint}。`),
    }
  }
  if (cause === 'client-closed') {
    return {
      text: localize(`工具已${at}结束本次连接。如需继续，复制下方完整连接名给工具，再由你本人输入 ${codeHint}（重新配对默认只读）。`),
    }
  }
  return live
    ? { text: localize('下一步：点「复制连接名」，粘到 T3、Cursor 等工具的对话里，说“连上这个 DSH 会话”。工具会给出 6 位数字，由你本人在这里输入（约 10 分钟有效）。工具还没装过桥接？先在下面的「连接其他编程工具」里添加。') }
    : { text: localize('下一步：点「复制连接名」，粘到 T3、Cursor 等工具的对话里，说“连上这个 DSH 会话”。工具会给出 6 位数字，由你本人在这里输入。工具还没装过桥接？先在下面的「连接其他编程工具」里添加。') }
}

export function isHostDiagnostics(value: unknown): value is HostDiagnostics {
  return isRecord(value)
    && typeof value.bridgeVersion === 'string'
    && typeof value.flashAvailable === 'boolean'
    && Array.isArray(value.capabilities)
}

export function isLiveModel(view: BridgeView): boolean {
  return view.provider === LIVE_PROVIDER && view.model === LIVE_MODEL
}

export function isSimulated(view: BridgeView): boolean {
  if (view.simulation === true) return true
  if (SIMULATED.test(view.provider) || SIMULATED.test(view.model)) return true
  return view.route !== undefined && routeSimulated(view.route)
}

/** The Host's note on how the last connection ended; read only while none is open. */
export function endedLink(view: BridgeView): LinkEnd | undefined {
  const link: unknown = view.lastLink
  if (view.connected || !isRecord(link) || !finite(link.endedAt)) return undefined
  const reason = link.reason
  return reason === 'expired' || reason === 'revoked' || reason === 'link-lost' || reason === 'client-closed'
    ? { reason, endedAt: link.endedAt }
    : undefined
}

export function linkKey(link: LinkEnd | undefined): string | undefined {
  return link === undefined ? undefined : `${link.reason}@${link.endedAt}`
}

/** 「甲、乙或丙」 */
export function anyOf(items: readonly string[]): string {
  if (getUiLocale() === 'en') return new Intl.ListFormat('en', { type: 'disjunction' }).format(items.map(item => localize(item, 'en')))
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join('、')}或${items[items.length - 1]}`
}

/** Stable key for an open remember sub-form; excludes pendingReviewCount so count refreshes do not close it. */
export function rememberGrantKey(remember: RememberView | undefined): string {
  const grant = remember?.grant
  if (grant) return `${grant.sessionId}:${grant.write}:${grant.rememberedAt ?? ''}:${!!remember?.cleanupPending}`
  return remember?.unreadableRecord === true ? 'unreadable' : 'none'
}

/** One line for the result: 「已归档 3 个 T3 会话；跳过 2 个：1 个在跑、1 个等你核实」, only the non-zero reasons. */
export function cleanupText(value: unknown): string {
  const archived = isRecord(value) && finite(value.archived) && value.archived > 0 ? value.archived : 0
  const skipped = isRecord(value) && isRecord(value.skipped) ? value.skipped : {}
  const parts = CLEANUP_SKIPS.map(([key, word]) => [finite(skipped[key]) && skipped[key] > 0 ? skipped[key] : 0, word] as const)
    .filter(([count]) => count > 0)
  const total = parts.reduce((sum, [count]) => sum + count, 0)
  if (archived === 0 && total === 0) return localize('没有可以收起的 T3 会话。')
  const head = archived > 0 ? `已归档 ${archived} 个 T3 会话` : '没有归档'
  return localize(total > 0 ? `${head}；跳过 ${total} 个：${parts.map(([count, word]) => `${count} 个${word}`).join('、')}。` : `${head}。`)
}
