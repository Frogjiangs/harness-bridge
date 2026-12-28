/**
 * Pure subscription-meter, route-summary, wait-text and time-formatting helpers for the Harness Bridge panel.
 *
 * Zero runtime dependencies on `@deepseek-ai/*`, React or the DOM: imports only `./panel-errors.ts`.
 */
import { WORK_ROUTES_RESTRICTED, localize, meterReason, normalizeReasonCode, redact } from './panel-errors.ts'
import type { BridgeView as BaseBridgeView } from './remote.ts'

export type Tone = 'ok' | 'info' | 'warn' | 'err' | 'muted'
export type Reading = { text: string; tone?: Tone }
export type RouteView = NonNullable<BaseBridgeView['route']> & {
  protocol?: 1
  lastUsed?: string
  lastReceipt?: { route: string; endpointId?: string; state: string; input?: number; output?: number }
}
export type RouteFields = { protocol: RouteView['protocol']; receipt: boolean; fixed: boolean }
export type UsageSnapshot = { grant: string; meters: Record<string, unknown>; routeFields: RouteFields }
/** One line of a subscription meter: a window or the included balance, as what is left. */
export type MeterRow = { key: string; label: string; remaining?: number; srPrefix?: string; value: string; note?: string; tone?: Tone }
export type MeterModel = {
  name: string; status?: Reading; rows: MeterRow[]; facts: Reading[]; stale: boolean; historical?: boolean; checked?: string
  /** One of several accounts: always the one-line form (tightest window), the rest on expanding, as in Flash. */
  account?: boolean
  /** Route summary row above multiple accounts (e.g. 「1/2 额度用完」). */
  groupHeader?: boolean
  /** Remaining accounts folded under 「另 N 个账号」 when 3+ accounts exist on one route. */
  moreAccounts?: MeterModel[]
  /** Recovery/reset text for exhausted or rate-limited meters. */
  recovery?: string
  /** Live account usability from Smart Flash (`false` when paused/resting even if the last quota reading is still fresh). */
  usable?: boolean
}
export type LinesDown = {
  kind: 'unconfigured' | 'restricted' | 'error' | 'exhausted' | 'protected' | 'fault' | 'limited'
  label: string; tone: Tone; back: string
}
export type MeterViewShape = {
  simulation?: boolean
  available?: boolean
  reason?: string
  route?: RouteView
}

/** The two subscription routes the real bridge may dispatch to. */
export const LIVE_ROUTES = ['go', 'ollama'] as const

export const ROUTES = new Map([
  ['go', 'OpenCode Go'], ['ollama', 'Ollama Cloud'], ['official', 'DeepSeek 官方'],
  ['qwen-token-plan', 'Qwen Token Plan'], ['qwen-token-plan-cn', 'Qwen Token Plan CN'],
  ['deepseek-api', 'DeepSeek 官方 API'], ['openrouter', 'OpenRouter'], ['opencode-zen', 'OpenCode Zen'],
  ['deepinfra', 'DeepInfra'], ['fireworks', 'Fireworks'], ['together', 'Together AI'],
  ['baseten', 'Baseten'], ['dashscope', '阿里云百炼'], ['volcengine', '火山方舟'],
  ['siliconflow', '硅基流动'], ['novita', 'Novita AI'], ['huggingface', 'Hugging Face'],
  ['vercel-ai-gateway', 'Vercel AI Gateway'],
])
export const MODES = new Map([
  ['auto', '自动选择'], ['balanced', '订阅优先'], ['stable', '稳定优先'], ['speed', '尽快完成'], ['share', '均衡消耗'],
  ['fixed', '本任务固定'],
])
/** Simulation windows (`label`, ratio `used`) and live subscription windows (`key`, `percent`). */
export const WINDOWS = new Map([
  ['5h', '5 小时'], ['session', '会话'], ['week', '本周'], ['month', '本月'],
  ['rolling', '5 小时'], ['weekly', '本周'], ['monthly', '本月'],
])
/**
 * When a live meter reading stops being current. Mirrors Smart Flash's own gate (FRESH in
 * dsh-smart-flash/subscription/routing.ts): a reading the router would no longer trust is never
 * shown as available here either.
 */
export const METER_FRESH = { ttlMs: 120_000, edgeMs: 30_000, edgePercent: 75, edgeUsd: 2, skewMs: 5_000 } as const
export const METER_FLAGS = new Set(['simulated', 'mock', 'source', 'scenario'])
export const PAYG_ROUTE_IDS = new Set([
  'official', 'deepseek-api', 'openrouter', 'opencode-zen', 'deepinfra', 'fireworks', 'together',
  'baseten', 'dashscope', 'volcengine', 'siliconflow', 'novita', 'huggingface', 'vercel-ai-gateway',
])
export const GO_BLOCK_PERCENT = 90
export const OLLAMA_MIN_USD = 1
export const SIMULATED = /(^|[^a-z])(mock|sim|simulated|simulation|synthetic|fake|demo|fixture)([^a-z]|$)/i

/** Said beside the enable button while no subscription can take a task (`linesDown`); a line error names itself. */
export const ENABLE_BLOCK: Partial<Record<LinesDown['kind'], string>> = {
  unconfigured: '请先到「设置 → 模型」添加订阅账号。',
  restricted: WORK_ROUTES_RESTRICTED + '。',
  exhausted: '订阅额度用完，等恢复后再启用。',
  protected: '订阅线路已到保护线，等恢复后再启用。',
  fault: '线路故障，隔一会儿再试。',
  limited: '订阅线路限流中，等恢复后再启用。',
}

const SAFE_WAIT_ROUTE = /^(?=.*[a-z])[a-z0-9][a-z0-9-]{0,31}$/
const SAFE_ENDPOINT_ID = /^[A-Za-z0-9._-]{1,64}$/
const MAX_ENDPOINT_IDS = 16
const ROUTE_KEYS_BY_LENGTH = [...ROUTES.keys()].sort((a, b) => b.length - a.length)
const WAIT_ROUTE_RESERVED = new Set(['auto', 'official'])
const WAIT_ROUTE_SECRET = /^(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox|akia|eyj)[-_]|^(?:bearer|token|secret|password)/i
const NOT_CONFIGURED_CODES = new Set(['NOT_CONFIGURED', 'PROVIDER_NOT_CONFIGURED', 'PROVIDER_REMOVED'])
const FAULT_CODES = new Set([
  'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504',
  'SERVICE_HTTP_500', 'SERVICE_HTTP_502', 'SERVICE_HTTP_503', 'SERVICE_HTTP_504',
  'UPSTREAM_UNAVAILABLE', 'STREAM_CLOSED', 'LINE_FAULT', 'ROUTE_FAULT',
  'EMPTY_RESPONSE', 'CONNECTION_RESET', 'ECONNRESET', 'NETWORK_ERROR',
])
const READ_FAILED_CODES = new Set(['METER_UNAVAILABLE', 'UNSUPPORTED_QUOTA_KIND', 'TIMEOUT', 'UPSTREAM_TIMEOUT'])
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

export const resetTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})
/** To the second: T3 often sends several tasks within one minute. */
export const startTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** A reported amount: a finite number that is not negative. Anything else is missing, never 0. */
export function amount(value: unknown): number | undefined {
  return finite(value) && value >= 0 ? value : undefined
}

export function stamp(ms: number): number {
  return Number.isFinite(ms) ? ms : 0
}

export function clock(ms: number, seconds = false): string {
  if (!Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  const parts = seconds ? [d.getHours(), d.getMinutes(), d.getSeconds()] : [d.getHours(), d.getMinutes()]
  return parts.map(n => String(n).padStart(2, '0')).join(':')
}

export function endedClock(at: number, now: number): string {
  return new Date(at).toDateString() === new Date(now).toDateString() ? clock(at) : resetTime.format(at)
}

/** A time of day today, otherwise with its date. */
export function when(at: number, now: number): string {
  return endedClock(at, now)
}

export function expiry(at: number, now: number): string {
  if (!Number.isFinite(at)) return '—'
  const left = at - now
  if (left <= 0) return localize(`已于 ${clock(at)} 到期，等待主控断开`)
  const mins = Math.max(1, Math.ceil(left / 60_000))
  if (mins <= 60) return localize(`约 ${mins} 分钟后（${clock(at)}）自动断开`)
  const hours = Math.floor(mins / 60)
  const rem = mins % 60
  const span = rem > 0 ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString()
  return localize(`约 ${span}后（${sameDay ? clock(at) : resetTime.format(at)}）自动断开`)
}

export function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

/** What is left, floored to match Smart Flash's remainText, never rounded into a false 0% or 100%. */
export function remainingText(value: number): string {
  if (!(value > 0)) return '0%'
  if (value < 1) return '<1%'
  if (value >= 100) return '100%'
  return `${Math.min(99, Math.floor(value + 1e-9))}%`
}

/** Two decimals; a positive amount under a cent is never shown as a real zero. */
export function money(value: number, currency = '¥'): string {
  if (!Number.isFinite(value)) return '—'
  if (value > 0 && value < 0.005) return `<${currency}0.01`
  return currency + value.toFixed(2)
}

export function validWaitRoute(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 32 && SAFE_WAIT_ROUTE.test(value)
    && !WAIT_ROUTE_RESERVED.has(value) && !WAIT_ROUTE_SECRET.test(value) ? value : undefined
}

export function waitRouteLabel(id: string): string {
  return localize(id === 'ollama' ? 'Ollama' : (ROUTES.get(id) ?? id))
}

/** Waiting reason without ticking seconds, used to announce state transitions once without 2s screen-reader spam. */
export function waitReasonText(wait: unknown, position?: number): string {
  if (wait === null || typeof wait !== 'object') return ''
  const { reason, route, since, position: waitPos } = wait as {
    reason?: unknown; route?: unknown; since?: unknown; position?: unknown
  }
  if (typeof since !== 'number' || !Number.isFinite(since) || since <= 0) return ''
  const rawPos = typeof position === 'number' ? position : typeof waitPos === 'number' ? waitPos : undefined
  const pos = rawPos !== undefined && Number.isInteger(rawPos) && rawPos >= 1 ? rawPos : undefined
  const prefix = pos !== undefined ? `排第 ${pos} 位 · ` : ''
  if (reason === 'session_busy') return localize(`${prefix}在等用户当前这一轮结束`)
  if (reason === 'worker_slot') return localize(`${prefix}并发已满，等空出工作会话`)
  const valid = validWaitRoute(route)
  const on = valid !== undefined ? waitRouteLabel(valid) : '订阅线路'
  const base = reason === 'capacity' ? `等 ${on} 空出名额` : reason === 'quota_check' ? `等 ${on} 查完额度`
    : reason === 'rate_limited' ? `${on} 限流，恢复后自动继续，不用重派` : reason === 'quota_reset' ? `等 ${on} 额度重置` : ''
  return localize(base ? `${prefix}${base}` : '')
}

/** A job's current wait, e.g. 「在等用户当前这一轮结束 · 已等 12 秒」 or 「并发已满，等空出工作会话 · 已等 12 秒」; empty when none or malformed. */
export function waitText(wait: unknown, now = Date.now(), position?: number): string {
  const what = waitReasonText(wait, position)
  if (!what) return ''
  const { since } = wait as { since: number }
  const elapsed = Math.max(1, Math.floor((now - since) / 1000))
  return localize(`${what} · 已等 ${elapsed} 秒`)
}

/** Who changed the line last, e.g. 「T3 在 11:20 改为只用 Ollama」 or any registered channel; empty without a valid record. */
export function pickedText(picked: unknown, mode: unknown): string {
  if (picked === null || typeof picked !== 'object') return ''
  const { by, at } = picked as { by?: unknown; at?: unknown }
  const to = mode === 'auto' ? '自动选路'
    : validWaitRoute(mode) ? `只用 ${waitRouteLabel(mode as string)}`
    : undefined
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0 || to === undefined) return ''
  const who = by === 't3' ? 'T3 在' : by === 'user' ? '你在' : '在'
  return localize(`${who} ${clock(at)} 改为${to}`)
}

export function modeText(mode: unknown): string {
  if (typeof mode !== 'string' || mode === '') return '—'
  const route = ROUTES.get(mode)
  return localize(MODES.get(mode) ?? (route ? `指定 ${route}` : redact(mode, 64)))
}

export function routeFields(route: RouteView): RouteFields {
  return {
    protocol: route.protocol,
    receipt: route.protocol !== undefined && typeof route.lastReceipt?.route === 'string',
    fixed: route.mode === 'fixed' && typeof route.fixed === 'string' && route.fixed !== '',
  }
}

export function routeSimulated(route: RouteView): boolean {
  if (route.simulation === true) return true
  const meters = route.meters
  if (!isRecord(meters)) return false
  const flagged = (m: Record<string, unknown>) =>
    m.simulated === true || m.mock === true || (typeof m.source === 'string' && SIMULATED.test(m.source))
  return flagged(meters) || Object.values(meters).some(m => isRecord(m) && flagged(m))
}

/** Sanitize an account's `endpointIds` list: keep safe short unique IDs only, omit when empty. */
export function sanitizeEndpointIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  for (const item of value) {
    if (seen.size >= MAX_ENDPOINT_IDS) break
    if (typeof item === 'string' && SAFE_ENDPOINT_ID.test(item) && !WAIT_ROUTE_SECRET.test(item)) {
      seen.add(item)
    }
  }
  return seen.size > 0 ? [...seen] : undefined
}

/** Friendly display name for an endpoint ID (e.g. `go-1` -> 「OpenCode Go · 主号」 or 「OpenCode Go」). */
export function formatEndpointName(endpointId: string, accounts?: readonly unknown[]): string {
  return localize(endpointName(endpointId, accounts))
}

const endpointIndexCache = new WeakMap<readonly unknown[], Map<string, string>>()

function endpointNameIndex(accounts: readonly unknown[]): Map<string, string> {
  const cached = endpointIndexCache.get(accounts)
  if (cached !== undefined) return cached
  const map = new Map<string, string>()
  for (const item of accounts) {
    if (!isRecord(item)) continue
    const ids = sanitizeEndpointIds(item.endpointIds)
    if (!ids) continue
    const routeId = typeof item.route === 'string' ? item.route : ''
    const routeName = routeId !== '' ? (ROUTES.get(routeId) ?? redact(routeId, 24)) : ''
    const rawLabel = typeof item.label === 'string' ? item.label.trim() : ''
    let resolved = ''
    if (rawLabel === '默认额度组') resolved = routeName ? `${routeName} 默认账号` : '默认账号'
    else if (rawLabel !== '') {
      const clean = redact(rawLabel, 32)
      if (clean !== '') {
        resolved = routeName === '' || clean.toLowerCase().includes(routeName.toLowerCase()) ? clean : `${routeName} · ${clean}`
      }
    }
    if (resolved === '' && routeName !== '') resolved = routeName
    if (resolved !== '') {
      for (const id of ids) if (!map.has(id)) map.set(id, resolved)
    }
  }
  endpointIndexCache.set(accounts, map)
  return map
}

function endpointName(endpointId: string, accounts?: readonly unknown[]): string {
  const raw = typeof endpointId === 'string' ? endpointId.trim() : ''
  if (raw === '') return ''
  if (Array.isArray(accounts)) {
    const hit = endpointNameIndex(accounts).get(raw)
    if (hit !== undefined) return hit
  }
  const exact = ROUTES.get(raw)
  if (exact !== undefined) return exact
  for (const key of ROUTE_KEYS_BY_LENGTH) {
    if (raw.startsWith(`${key}-`) && /^\d+(?:-\d+)*$/.test(raw.slice(key.length + 1))) {
      return ROUTES.get(key) ?? redact(raw, 64)
    }
  }
  return redact(raw, 64)
}

/** One line per subscription: auto choice, the route in use now, otherwise the last one. */
export function routeLine(route: RouteView, accounts?: readonly unknown[]): string {
  const mode = route.mode === 'auto' ? '自动选路' : modeText(route.mode)
  const list = accounts ?? (Array.isArray(route.accounts) ? route.accounts : undefined)
  const active = typeof route.active === 'string' && route.active !== '' ? `正在用 ${formatEndpointName(route.active, list)}`
    : typeof route.lastUsed === 'string' && route.lastUsed !== '' ? `上次 ${formatEndpointName(route.lastUsed, list)}` : ''
  return localize(active ? `${mode} · ${active}` : mode)
}

/** The window with the least left (first in order on ties), for the narrow one-line view. */
export function tightestRow(rows: readonly MeterRow[]): MeterRow | undefined {
  let tight: MeterRow | undefined
  for (const row of rows) {
    if (row.remaining === undefined) continue
    if (tight === undefined || row.remaining < (tight.remaining ?? 100)) tight = row
  }
  return tight ?? rows[0]
}

export function compactTail(meter: MeterModel, tight: MeterRow): string {
  const parts: string[] = []
  if (tight.key !== 'balance') parts.push(tight.label)
  if (meter.historical) {
    if (tight.key === 'balance' && tight.note) parts.push(tight.note.split(' · ')[0] ?? tight.note)
    parts.push('没读到用量')
  } else if (meter.stale) {
    if (tight.key === 'balance' && tight.note) parts.push(tight.note.split(' · ')[0] ?? tight.note)
    parts.push('待更新')
  } else if (tight.note) {
    const segs = tight.note.split(' · ')
    if (tight.key === 'balance') parts.push(segs[0] ?? tight.note)
    else parts.push(segs.find(s => s.endsWith('重置') || s.endsWith('恢复') || /^resets[ ~]/i.test(s)) ?? segs[0] ?? tight.note)
  } else if (meter.status) {
    parts.push(meter.status.text)
  }
  return localize(parts.filter(Boolean).join(' · '))
}

export function meterPriority(m: MeterModel): number {
  if (m.status?.tone === 'err') return 0
  if (m.status?.tone === 'warn' || (!m.historical && m.usable === false)) return 1
  if (m.stale || m.historical || m.status?.tone === 'muted') return 2
  return 3
}

const FOLDED_WARNS: ReadonlyArray<readonly [string, string]> = [
  ['到保护线', '到保护线'],
  ['额度用完', '额度用完'],
  ['线路故障', '线路故障'],
  ['限流中', '限流中'],
]

/** Summary shown on a multi-account header or folded 「另 N 个账号」 row: lists every non-zero error/warning/unavailable/unread (and optionally stale) category so red errors never hide exhausted, unavailable or unread accounts. */
export function summarizeFolded(items: readonly MeterModel[], options?: { includeStale?: boolean }): Reading | undefined {
  const parts: string[] = []
  let hasErr = false
  let hasWarn = false
  const errs = items.filter(m => m.status?.tone === 'err')
  if (errs.length > 0) {
    hasErr = true
    const byLabel = new Map<string, number>()
    for (const m of errs) {
      const label = m.status!.text
      byLabel.set(label, (byLabel.get(label) ?? 0) + 1)
    }
    for (const [label, count] of byLabel) parts.push(`${count} 个${label}`)
  }
  const matches = (m: MeterModel, prefix: string) =>
    m.status?.tone !== 'err' && (m.status?.text.startsWith(prefix) || m.status?.text.startsWith(localize(prefix, 'en')))
  for (const [prefix, label] of FOLDED_WARNS) {
    const n = items.filter(m => matches(m, prefix)).length
    if (n > 0) {
      hasWarn = true
      parts.push(`${n} 个${label}`)
    }
  }
  const isNamedWarn = (m: MeterModel) => FOLDED_WARNS.some(([prefix]) => matches(m, prefix))
  const isUnread = (m: MeterModel) => matches(m, '没读到用量')
  const isUnavailable = (m: MeterModel) =>
    m.status?.tone !== 'err' && !isNamedWarn(m) && !isUnread(m)
    && (m.usable === false || m.status?.tone === 'warn')
  const unavailable = items.filter(isUnavailable).length
  if (unavailable > 0) {
    hasWarn = true
    parts.push(`${unavailable} 个暂不可用`)
  }
  const unread = items.filter(isUnread).length
  if (unread > 0) parts.push(`${unread} 个没读到用量`)
  if (options?.includeStale) {
    const stale = items.filter(m =>
      m.stale && m.status?.tone !== 'err' && !isNamedWarn(m) && !isUnavailable(m) && !isUnread(m),
    ).length
    if (stale > 0) parts.push(`${stale} 个待更新`)
  }
  if (parts.length === 0) return undefined
  return { text: localize(parts.join('、')), tone: hasErr ? 'err' : hasWarn ? 'warn' : 'muted' }
}

/** Summary shown on the folded 「另 N 个账号」 row: reports every non-zero issue (including `usable: false` and stale readings) and only says 「都可用」 when every folded account is usable and fresh. */
export function summarizeMoreAccounts(rest: readonly MeterModel[]): Reading | undefined {
  const problem = summarizeFolded(rest, { includeStale: true })
  if (problem !== undefined) return problem
  const allHealthy = rest.every(m => m.usable !== false && !m.stale && !m.historical && (m.status === undefined || m.status.tone === 'ok'))
  if (allHealthy) {
    const remains = rest
      .map(m => tightestRow(m.rows)?.remaining)
      .filter((n): n is number => n !== undefined && Number.isFinite(n))
    return remains.length > 0
      ? { text: localize(`都可用 · 最少剩 ${remainingText(Math.min(...remains))}`), tone: 'muted' }
      : { text: localize('都可用'), tone: 'muted' }
  }
  return undefined
}

function reportedReason(value: Record<string, unknown>): string | undefined {
  const code = value.meterReasonCode
  return code === 'AUTH_INVALID' || code === 'QUOTA_EXHAUSTED' || code === 'MODEL_NOT_FOUND'
    || code === 'METER_UNAVAILABLE' || code === 'UNSUPPORTED_QUOTA_KIND' ? code : undefined
}

/** Smart Flash puts the code next to the meter, including when a failed read has no meter. */
export function accountMeter(account: Record<string, unknown>, fallback?: unknown): unknown {
  const code = reportedReason(account)
  if (!code) return fallback ?? account.meter
  const meter = account.meter ?? fallback
  return { ...(isRecord(meter) ? meter : {}), meterReasonCode: code }
}

/** A failed first read may supply an account code before any route reading exists. */
export function meterSource(route: RouteView | undefined): Record<string, unknown> | undefined {
  let source = route?.meters
  if (!Array.isArray(route?.accounts)) return source
  for (const a of route.accounts) {
    if (!isRecord(a) || typeof a.route !== 'string' || !reportedReason(a) || source?.[a.route] !== undefined) continue
    source = { ...source, [a.route]: accountMeter(a) }
  }
  return source
}

const rawReasonCodeCache = new WeakMap<Record<string, unknown>, { reason: unknown; code: string }>()

export function rawReasonCode(value: Record<string, unknown>): string {
  const reported = reportedReason(value)
  if (reported) return reported
  const cached = rawReasonCodeCache.get(value)
  if (cached !== undefined && cached.reason === value.reason) return cached.code
  const raw = typeof value.reason === 'string' ? value.reason.trim() : ''
  let code = ''
  if (raw !== '') {
    const upper = raw.toUpperCase().replaceAll('-', '_')
    if (/^[A-Z0-9_]{2,72}$/.test(upper)) code = upper
    else if (/401|密钥无效|密钥已失效|密钥失效|凭据无效|认证失败|无权查询/.test(raw)) code = 'HTTP_401'
    else if (/402|余额不足|欠费/.test(raw)) code = 'HTTP_402'
    else if (/403|无权限|没权限|没有权限|禁止访问|地区不可用|区域不可用|region\s*unavailable/i.test(raw)) code = 'HTTP_403'
    else if (/404|找不到模型|模型名不对|模型不存在|未找到模型/.test(raw)) code = 'HTTP_404'
    else if (/429|限流|请求过快|频率受限|冷却中/.test(raw)) code = 'RATE_LIMITED'
    else if (/503|502|500|504|线路故障|断流|中断|空回复|上游不可用|服务不可用|连接断开|连接失败/.test(raw)) code = 'UPSTREAM_UNAVAILABLE'
    else if (/保护线/.test(raw)) code = 'PROTECTION_LINE'
    else if (/订阅额度不足|套餐余量不足|额度已?用完/.test(raw)) code = 'INSUFFICIENT_INCLUDED_ALLOWANCE'
    else if (/超时|没读到用量|读取失败|查询失败|查不到额度/.test(raw)) code = 'METER_UNAVAILABLE'
    else code = upper
  }
  rawReasonCodeCache.set(value, { reason: value.reason, code })
  return code
}

export function isSubscriptionMeterEntry(key: string, value: Record<string, unknown>): boolean {
  if (value.billing === 'payg') return false
  if (value.billing === 'subscription') return true
  return !PAYG_ROUTE_IDS.has(key)
}

function isNotConfiguredCode(value: Record<string, unknown>, code: string): boolean {
  if (reportedReason(value)) return false
  if (NOT_CONFIGURED_CODES.has(code)) return true
  const raw = typeof value.reason === 'string' ? value.reason : ''
  return /DSH 中没有这个供应商|DSH 中未配置该供应商/.test(raw)
}

function hardErrorCode(code: string): string | undefined {
  if (code === 'AUTH_INVALID' || code === 'HTTP_401' || code === 'SERVICE_HTTP_401' || code === 'UNAUTHORIZED' || code === 'INVALID_API_KEY' || code === 'INVALID_CREDENTIAL' || code === 'AUTH_FAILED') return localize('密钥无效')
  if (code === 'HTTP_402' || code === 'SERVICE_HTTP_402' || code === 'PAYMENT_REQUIRED' || code === 'INSUFFICIENT_BALANCE') return localize('余额不足')
  if (code === 'HTTP_403' || code === 'SERVICE_HTTP_403' || code === 'FORBIDDEN' || code === 'PERMISSION_DENIED' || code === 'REGION_UNAVAILABLE') return localize('没权限')
  if (code === 'HTTP_404' || code === 'SERVICE_HTTP_404' || code === 'MODEL_NOT_CONFIGURED' || code === 'MODEL_NOT_FOUND') return localize('找不到模型')
  if (code === 'INVALID_PROVIDER_BINDING' || code === 'UNAPPROVED_PROVIDER_TARGET' || code === 'PROVIDER_CHANGED') return localize('供应商配置有误')
  return undefined
}

function isExhaustedByZeroCode(value: Record<string, unknown>, code: string): boolean {
  if (reportedReason(value)) return code === 'QUOTA_EXHAUSTED'
  if (amount(value.includedUsd) === 0) return true
  if (Array.isArray(value.windows) && value.windows.some(w =>
    isRecord(w) && ((finite(w.used) && w.used >= 1) || (finite(w.percent) && w.percent >= 100)))) {
    return true
  }
  return code === 'INSUFFICIENT_INCLUDED_ALLOWANCE' || code === 'QUOTA_EXCEEDED' || code === 'SUBSCRIPTION_EXHAUSTED'
    || code === 'INSUFFICIENT_CREDITS' || code === 'QUOTA_LOW'
}

type MeterClassification = {
  code: string
  notConfigured: boolean
  hardErr: string | undefined
  fault: boolean
  rateLimited: boolean
  exhausted: boolean
  atProtectionLine: boolean
  readFailed: boolean
}

/** Single-pass meter classification computing `rawReasonCode` once instead of ~55 cascaded regex scans. */
function classifyMeter(value: Record<string, unknown>, hasReading?: boolean): MeterClassification {
  const reported = reportedReason(value)
  if (reported) {
    return {
      code: reported, notConfigured: false, hardErr: hardErrorCode(reported), fault: false, rateLimited: false,
      exhausted: reported === 'QUOTA_EXHAUSTED', atProtectionLine: false, readFailed: READ_FAILED_CODES.has(reported),
    }
  }
  const code = rawReasonCode(value)
  const notConfigured = isNotConfiguredCode(value, code)
  const hardErr = notConfigured ? undefined : hardErrorCode(code)
  if (notConfigured || hardErr !== undefined) {
    return { code, notConfigured, hardErr, fault: false, rateLimited: false, exhausted: false, atProtectionLine: false, readFailed: false }
  }
  const explicitReadFailed = value.readFailed === true
  const fault = !explicitReadFailed && FAULT_CODES.has(code)
  const isRateCode = code === 'RATE_LIMITED' || code === 'HTTP_429' || code === 'SERVICE_HTTP_429'
  const exhaustedByZero = !explicitReadFailed && !fault && !isRateCode && isExhaustedByZeroCode(value, code)
  const rateLimited = !explicitReadFailed && !fault && (
    isRateCode || (!exhaustedByZero && Array.isArray(value.windows) && value.windows.some(w => isRecord(w) && w.status === 'rate-limited'))
  )
  const exhausted = exhaustedByZero
  let atProtectionLine = false
  if (!explicitReadFailed && !fault && !isRateCode && !READ_FAILED_CODES.has(code) && !exhaustedByZero) {
    if (code === 'PROTECTION_LINE' || code === 'AT_PROTECTION_LINE') {
      atProtectionLine = true
    } else if (value.eligible === false || value.available === false) {
      const inc = amount(value.includedUsd)
      if (inc !== undefined && inc > 0 && inc < OLLAMA_MIN_USD) {
        atProtectionLine = true
      } else if (Array.isArray(value.windows) && value.windows.some(w =>
        isRecord(w) && (
          (finite(w.used) && w.used >= GO_BLOCK_PERCENT / 100 && w.used < 1)
          || (finite(w.percent) && w.percent >= GO_BLOCK_PERCENT && w.percent < 100)
        ))) {
        atProtectionLine = true
      }
    }
  }
  const reading = hasReading ?? ((Array.isArray(value.windows) && value.windows.length > 0) || amount(value.includedUsd) !== undefined)
  const readFailed = explicitReadFailed || (!fault && !rateLimited && !exhausted && !atProtectionLine
    && (READ_FAILED_CODES.has(code) || (value.eligible === false && !reading && code === '')))
  return { code, notConfigured, hardErr, fault, rateLimited, exhausted, atProtectionLine, readFailed }
}

/** Actionable auth/billing/permission/model errors: the ONLY meter failures that use red. */
export function meterHardError(value: Record<string, unknown>): string | undefined {
  return hardErrorCode(rawReasonCode(value))
}

export function meterIsExhausted(value: Record<string, unknown>): boolean {
  return classifyMeter(value).exhausted
}

export function meterResetAt(value: Record<string, unknown>, now: number, mode: 'exhausted' | 'rate-limited'): number | undefined {
  const candidates: number[] = []
  const direct = [value.retryAtMs, value.until]
  for (const d of direct) {
    if (finite(d) && d > now) candidates.push(d)
  }
  if (typeof value.resetsAt === 'string') {
    const parsed = Date.parse(value.resetsAt)
    if (Number.isFinite(parsed) && parsed > now) candidates.push(parsed)
  } else if (finite(value.resetsAt) && value.resetsAt > now) {
    candidates.push(value.resetsAt)
  }
  if (Array.isArray(value.windows)) {
    const isFull = (w: Record<string, unknown>) =>
      (finite(w.used) && w.used >= 1) || (finite(w.percent) && w.percent >= 100)
    const isProtection = (w: Record<string, unknown>) =>
      (finite(w.used) && w.used >= GO_BLOCK_PERCENT / 100) || (finite(w.percent) && w.percent >= GO_BLOCK_PERCENT)
    const hasFull = mode === 'exhausted' && value.windows.some(w => isRecord(w) && isFull(w))
    const matched: number[] = []
    const anyFuture: number[] = []
    for (const w of value.windows) {
      if (!isRecord(w) || typeof w.resetsAt !== 'string') continue
      const ts = Date.parse(w.resetsAt)
      if (!Number.isFinite(ts) || ts <= now) continue
      anyFuture.push(ts)
      const isRl = w.status === 'rate-limited'
      const isNonOk = typeof w.status === 'string' && w.status !== 'ok'
      if (mode === 'rate-limited') {
        if (isRl) matched.push(ts)
      } else if (hasFull) {
        if (isFull(w) || isNonOk) matched.push(ts)
      } else if (isProtection(w) || isNonOk) {
        matched.push(ts)
      }
    }
    if (matched.length > 0) candidates.push(mode === 'exhausted' ? Math.max(...matched) : Math.min(...matched))
    else if (!hasFull) candidates.push(...anyFuture)
  }
  if (candidates.length === 0) return undefined
  return Math.min(...candidates)
}

/** Unified future timestamp: within 24h -> 「HH:MM」; 1-6 days -> 「周X HH:MM」; 7+ days -> 「M月D日 HH:MM」. */
export function formatTargetTime(at: number, now: number): string {
  const diff = at - now
  if (diff <= 86_400_000) return clock(at)
  const d = new Date(at)
  if (diff < 7 * 86_400_000) return localize(`${WEEKDAYS[d.getDay()]} ${clock(at)}`)
  return localize(`${d.getMonth() + 1}月${d.getDate()}日 ${clock(at)}`)
}

export function formatRecovery(at: number | undefined, now: number): string {
  if (at === undefined || !Number.isFinite(at) || at <= now) return ''
  const diff = at - now
  if (diff <= 86_400_000) return localize(`约 ${clock(at)} 恢复`)
  return formatTargetTime(at, now)
}

export function subscriptionMeterRecords(view: MeterViewShape): Record<string, unknown>[] {
  if (view.simulation !== false || !view.route || routeSimulated(view.route)) return []
  const meters = meterSource(view.route)
  if (!isRecord(meters)) return []
  const listed = (view.route as { subscriptionRoutes?: unknown }).subscriptionRoutes
  const subSet = Array.isArray(listed) && listed.every(x => typeof x === 'string') ? new Set(listed) : null
  const out: Record<string, unknown>[] = []
  for (const [k, v] of Object.entries(meters)) {
    if (METER_FLAGS.has(k) || !isRecord(v)) continue
    if (!(subSet !== null ? subSet.has(k) : isSubscriptionMeterEntry(k, v))) continue
    const accounts = Array.isArray(view.route.accounts) ? view.route.accounts.filter(a => isRecord(a) && a.route === k) : []
    if (accounts.some(a => reportedReason(a))) {
      for (const a of accounts) {
        const meter = accountMeter(a, accounts.length === 1 ? v : undefined)
        out.push(isRecord(meter) ? meter : {})
      }
    } else out.push(v)
  }
  return out
}

/** Why no subscription can take a task now, in the header's words; undefined while one can, or while nothing says so. */
export function linesDown(view: MeterViewShape, now: number): LinesDown | undefined {
  const reason = normalizeReasonCode(view.reason ?? '')
  // Updating Smart Flash comes first: with it unconfirmed, no quota reading decides whether a task may go.
  if (reason === 'smart-flash-outdated') return undefined
  if (reason === 'work-routes-restricted' || (view.simulation === false && view.route?.workRoutesRestricted === true
    && !routeSimulated(view.route) && Array.isArray(view.route.subscriptionRoutes) && view.route.subscriptionRoutes.length === 0)) {
    return { kind: 'restricted', label: localize('工作线路受限'), tone: 'warn', back: '' }
  }
  const records = subscriptionMeterRecords(view)
  const classified = records.map(m => ({ m, c: classifyMeter(m) }))
  const hasExplicitReadFailed = records.some(m => m.readFailed === true)
  const named = view.simulation === false && view.route && !routeSimulated(view.route) ? view.route.subscriptionRoutes : undefined
  const notConfigured = (Array.isArray(named) && named.length === 0)
    || (classified.length > 0 && classified.every(x => x.c.notConfigured))
  const hardList = classified.map(x => x.c.hardErr).filter((x): x is string => x !== undefined)
  const hard = hardList.length > 0 && classified.every(({ m, c }) =>
    (reportedReason(m) && c.hardErr !== undefined)
    || (m.readFailed !== true && (c.hardErr !== undefined || c.notConfigured || m.eligible === false || m.available === false)))
    ? hardList[0] : undefined
  const exhausted = view.simulation === false && view.route && !routeSimulated(view.route) && (
    (view.route as { subscriptionExhausted?: unknown }).subscriptionExhausted === true
      ? !hasExplicitReadFailed
      : classified.length > 0 && !hasExplicitReadFailed && classified.some(x => x.c.exhausted)
        && classified.every(x => x.c.exhausted || x.c.atProtectionLine || x.c.notConfigured || x.m.eligible === false || x.m.available === false)
  )
  const protectedLine = classified.length > 0 && !hasExplicitReadFailed && classified.some(x => x.c.atProtectionLine)
    && classified.every(x => x.c.atProtectionLine || x.c.exhausted || x.c.notConfigured || x.m.eligible === false || x.m.available === false)
  const fault = classified.length > 0 && !hasExplicitReadFailed && classified.some(x => x.c.fault)
    && classified.every(x => x.c.fault || x.c.notConfigured || x.m.eligible === false || x.m.available === false)
  const rateLimited = classified.length > 0 && !hasExplicitReadFailed && classified.some(x => x.c.rateLimited)
    && classified.every(x => x.c.rateLimited || x.c.notConfigured || x.m.eligible === false || x.m.available === false)
  const until = (kind: LinesDown['kind'], text: string, mode: 'exhausted' | 'rate-limited'): LinesDown => {
    const times = records.map(m => meterResetAt(m, now, mode)).filter((t): t is number => t !== undefined)
    const earliest = times.length > 0 ? Math.min(...times) : undefined
    const back = formatRecovery(earliest, now)
    return { kind, label: localize(back ? `${text} · ${back}` : text), tone: 'warn', back }
  }
  return ['subscription-not-configured', 'not-configured', 'provider-not-configured'].includes(reason) || notConfigured
    ? { kind: 'unconfigured', label: localize('未接入'), tone: 'muted', back: '' }
    : hard !== undefined ? { kind: 'error', label: hard, tone: 'err', back: '' }
    : reason === 'subscription-exhausted' || exhausted ? until('exhausted', '额度用完', 'exhausted')
    : protectedLine ? until('protected', '到保护线', 'exhausted')
    : fault ? until('fault', '线路故障', 'rate-limited')
    : rateLimited ? until('limited', '限流中', 'rate-limited')
    : undefined
}

type WindowFacts = { key: string; label: string; used?: number; limited: boolean; rateLimited: boolean; resets: number; rolledOver: boolean }

/** One quota window as reported: `used` is a 0–1 ratio (simulation) or `percent` 0–100 (live). */
function windowFacts(w: unknown, now: number): WindowFacts | null {
  if (!isRecord(w)) return null
  const key = typeof w.label === 'string' ? w.label : typeof w.key === 'string' ? w.key : ''
  if (key === '') return null
  const used = finite(w.used) && w.used >= 0 && w.used <= 1 ? w.used * 100
    : finite(w.percent) && w.percent >= 0 && w.percent <= 100 ? w.percent
    : undefined
  const status = typeof w.status === 'string' ? w.status : undefined
  const resets = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : Number.NaN
  return {
    key, label: localize(WINDOWS.get(key) ?? redact(key, 24)), used,
    limited: status !== undefined && status !== 'ok', rateLimited: status === 'rate-limited',
    resets, rolledOver: Number.isFinite(resets) && resets <= now,
  }
}

/**
 * One route meter, old or new format, read as what is left. Only values the host returned are
 * shown: nothing is estimated, priced or filled in. A live reading is current only while Smart
 * Flash itself would trust it (see METER_FRESH): `stale` from the host, a reset window, an old,
 * future or missing check time all mark it expired, and an expired reading is never "available".
 */
export function meterModel(key: string, value: unknown, live: boolean, now: number, historical = false): MeterModel {
  const name = localize(ROUTES.get(key) ?? redact(key, 24))
  if (!isRecord(value)) return { name, status: { text: localize('未返回用量'), tone: 'muted' }, rows: [], facts: [], stale: false }
  const windows = (Array.isArray(value.windows) ? value.windows.slice(0, 4) : [])
    .map(w => windowFacts(w, now))
    .filter((w): w is WindowFacts => w !== null)
  const included = amount(value.includedUsd)
  const hasReading = windows.length > 0 || included !== undefined
  const cls = classifyMeter(value, hasReading)
  if (!historical && cls.notConfigured) {
    return { name, status: { text: localize('未接入'), tone: 'muted' }, rows: [], facts: [], stale: false }
  }
  const allowanceRaw = amount(value.allowanceUsd)
  const allowance = allowanceRaw !== undefined && allowanceRaw > 0 ? allowanceRaw : undefined
  const purchased = amount(value.purchasedUsd)
  const cny = amount(value.balanceCny)
  const checkedAt = finite(value.checkedAt) && value.checkedAt > 0 ? value.checkedAt : undefined
  const lastAttemptAt = finite(value.lastAttemptAt) && value.lastAttemptAt > 0 ? value.lastAttemptAt : undefined
  const reported = reportedReason(value)
  const reason = reported ? meterReason(reported) : typeof value.reason === 'string' && value.reason.trim() !== '' ? meterReason(value.reason) : ''
  const hardErr = !historical ? cls.hardErr : undefined
  const quotaUnknown = value.quotaUnknown === true
  const nearEdge = windows.some(w => w.used !== undefined && w.used >= METER_FRESH.edgePercent)
    || (included !== undefined && included < METER_FRESH.edgeUsd)
  const ttl = nearEdge ? METER_FRESH.edgeMs : METER_FRESH.ttlMs
  const aged = checkedAt !== undefined && (checkedAt > now + METER_FRESH.skewMs || now - checkedAt > ttl)
  // Only what a reader could take for the current state can go out of date: numbers, or "available".
  // A quota-unknown channel judges availability from real responses (402/429), not a timed meter.
  const claims = !quotaUnknown && value.readFailed !== true && (value.eligible === true || hasReading)
  const expired = !historical && hardErr === undefined && (
    (!quotaUnknown && value.stale === true)
    || (live && !quotaUnknown && (windows.some(w => w.rolledOver) || (claims && (checkedAt === undefined || aged))))
  )
  const lineFault = !historical && !expired && cls.fault
  const readFailed = !historical && (!expired || !!reported) && !lineFault && cls.readFailed
  const rateLimited = !historical && !expired && !lineFault && !readFailed && cls.rateLimited
  const exhausted = !historical && !expired && !lineFault && !readFailed && !rateLimited && cls.exhausted
  const atProtectionLine = !historical && !expired && !lineFault && !readFailed && !rateLimited && !exhausted
    && cls.atProtectionLine
  const dimmed = historical || expired

  const rows: MeterRow[] = windows.map((w, i) => {
    const remaining = w.used === undefined ? undefined : clampPercent(100 - w.used)
    const notes = [
      w.rateLimited && !exhausted ? localize('限流中') : w.limited && remaining !== 0 ? localize('窗口受限') : '',
      w.rolledOver ? localize('已重置') : Number.isFinite(w.resets) ? localize(`${formatTargetTime(w.resets, now)} 重置`) : '',
    ].filter(text => text !== '')
    return {
      key: `w:${i}:${w.key}`, label: w.label, remaining,
      srPrefix: remaining === undefined ? undefined : localize('剩余 '),
      value: remaining === undefined ? localize('未报告') : remainingText(remaining),
      note: notes.length > 0 ? notes.join(' · ') : undefined,
      tone: dimmed ? 'muted' : remaining === undefined ? 'muted' : w.limited || remaining < 25 ? 'warn' : undefined,
    }
  })
  if (included !== undefined) {
    const remaining = allowance === undefined ? undefined : clampPercent(included / allowance * 100)
    rows.push({
      key: 'balance', label: localize('套餐'), remaining,
      srPrefix: remaining === undefined ? undefined : localize('剩余 '),
      value: remaining === undefined ? localize(`套餐余额 ${money(included, '$')}`) : remainingText(remaining),
      note: remaining === undefined ? localize('总额未报告') : `${money(included, '$')} / ${money(allowance ?? 0, '$')}`,
      tone: dimmed ? 'muted' : included < OLLAMA_MIN_USD || (remaining !== undefined && remaining < 25) ? 'warn' : undefined,
    })
  } else if (live && key === 'ollama' && hardErr === undefined && !lineFault && !readFailed && !rateLimited && !quotaUnknown) {
    rows.push({ key: 'balance', label: localize('套餐'), value: localize('余额未报告'), tone: 'muted' })
  }

  const facts: Reading[] = []
  if (purchased !== undefined && purchased > 0) facts.push({ text: localize(`另购余额 ${money(purchased, '$')}（不计入套餐）`) })
  if (cny !== undefined) facts.push({ text: localize(`余额 ${money(cny)}`) })
  if (expired) {
    if (lastAttemptAt !== undefined) facts.push({ text: localize(`${when(lastAttemptAt, now)} 重查失败${reason ? `（${reason}）` : ''}`) })
    else if (value.eligible === false && reason) facts.push({ text: localize(`上次查询：${reason}`) })
  }
  if (!dimmed && !quotaUnknown && value.eligible === true && rows.length === 0) facts.push({ text: localize('未返回额度明细') })

  const recovery = (exhausted || atProtectionLine) ? formatRecovery(meterResetAt(value, now, 'exhausted'), now)
    : (rateLimited || lineFault) ? formatRecovery(meterResetAt(value, now, 'rate-limited'), now)
    : ''
  // Unified UX vocabulary & tones (aligned with Smart Flash 0.6.12/13): red ONLY for actionable
  // auth/billing/permission/model failures; protection line, line fault and auth errors NEVER fall back to 「没读到用量，会自动再查」.
  const status: Reading | undefined = historical ? undefined
    : hardErr !== undefined ? { text: hardErr, tone: 'err' }
    : lineFault ? { text: recovery ? localize(`线路故障 · ${recovery}`) : localize('线路故障'), tone: 'warn' }
    : readFailed ? { text: localize('没读到用量，会自动再查'), tone: 'muted' }
    : expired ? { text: localize('待更新'), tone: 'muted' }
    : rateLimited ? { text: recovery ? localize(`限流中 · ${recovery}`) : localize('限流中'), tone: 'warn' }
    : exhausted ? { text: recovery ? localize(`额度用完 · ${recovery}`) : localize('额度用完'), tone: 'warn' }
    : atProtectionLine ? { text: recovery ? localize(`到保护线 · ${recovery}`) : localize('到保护线'), tone: 'warn' }
    : value.eligible === true ? (quotaUnknown && rows.length === 0 ? { text: localize('可用 · 额度查不到'), tone: 'ok' } : undefined)
    : value.eligible === false ? { text: reason || localize('暂不可用'), tone: 'warn' }
    : value.available === false ? { text: reason || localize('暂不可用'), tone: 'warn' }
    : !hasReading && facts.length === 0 ? { text: localize('待更新'), tone: 'muted' }
    : undefined
  // Keep query time consistently in the left column across normal, expired and failed-read states.
  const checked = historical
    ? (checkedAt !== undefined ? localize(`${when(checkedAt, now)} 上次查询`) : localize('上次查询时间未知'))
    : expired
      ? (checkedAt !== undefined ? localize(`${when(checkedAt, now)} 查询`) : localize('查询时间未知'))
      : checkedAt !== undefined ? localize(`${when(checkedAt, now)} 查询`) : undefined
  return { name, status, rows, facts, stale: expired, historical, checked, ...(recovery ? { recovery } : {}) }
}
