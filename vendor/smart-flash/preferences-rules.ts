import { ROUTES, type Mode, type Route } from './contracts.ts'

export type AutoMode = Exclude<Mode, 'fixed'>
export type ModeRule = { days: number[]; start: string; end: string; zone: string; mode: AutoMode }
export type ProjectPreferences = {
  revision: number
  allowed: Route[]
  mode: AutoMode
  share: number
  slots: Record<Route, number>
  rules: ModeRule[]
}
export type PreferencesValue = Omit<ProjectPreferences, 'revision'>

export const AUTO_MODES: readonly AutoMode[] = ['balanced', 'speed', 'stable', 'share']
export const PREFERENCES_SCHEMA = 1
export const MAX_SLOTS = 64
export const MAX_RULES = 64
export const MAX_PROJECT_LENGTH = 512
/** 等待另一连接释放写锁的时长。超时则本次保存报 unavailable，可重试。 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000

export type PreferencesErrorCode = 'invalid' | 'conflict' | 'corrupt' | 'closed' | 'unavailable'

export class PreferencesError extends Error {
  readonly code: PreferencesErrorCode
  /** conflict / corrupt：文件中该项目当前的版本号（无记录为 0）。 */
  readonly current: number | undefined
  constructor(code: PreferencesErrorCode, message: string, options: { cause?: unknown; current?: number } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PreferencesError'
    this.code = code
    this.current = options.current
  }
}

/** 默认偏好：三家都允许、balanced、份额 0.5、槽位 go 2 / ollama 3 / official 1、无时段规则。每次返回新对象。 */
export function defaultPreferences(): ProjectPreferences {
  return {
    revision: 0,
    allowed: ['go', 'ollama', 'official'],
    mode: 'balanced',
    share: 0.5,
    slots: { go: 2, ollama: 3, official: 1 },
    rules: [],
  }
}

/** atMs（UTC 毫秒）时生效的自动模式。纯函数：不读时钟、不改 value；value.mode 或规则不合法则报 invalid。 */
export function modeAt(value: ProjectPreferences, atMs: number): AutoMode {
  const fail: Fail = (message) => { throw new PreferencesError('invalid', message) }
  if (typeof atMs !== 'number' || !Number.isFinite(atMs) || Number.isNaN(new Date(atMs).getTime())) {
    fail('atMs must be a UTC millisecond timestamp')
  }
  if (!isRecord(value)) fail('preferences must be an object')
  const base = parseMode(value.mode, 'mode', fail)
  for (const rule of parseRules(value.rules, fail)) {
    if (inWindow(rule, atMs)) return rule.mode
  }
  return base
}

export type Fail = (message: string) => never

const BODY_KEYS = ['allowed', 'mode', 'share', 'slots', 'rules'] as const
const RULE_KEYS = ['days', 'start', 'end', 'zone', 'mode'] as const
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function checkProject(project: unknown): void {
  if (typeof project !== 'string' || project.length === 0 || project.length > MAX_PROJECT_LENGTH || project.includes('\0')) {
    throw new PreferencesError('invalid', `project must be a non-empty string of at most ${MAX_PROJECT_LENGTH} characters`)
  }
}

/** 只认白名单字段：多出的字段（密钥、授权、固定任务……）整体拒绝，缺字段也拒绝。 */
function exactKeys(value: Record<string, unknown>, keys: readonly string[], where: string, fail: Fail, ignored: readonly string[] = []): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key) && !ignored.includes(key)) {
      fail(`${where} has an unsupported field; only ${keys.join(', ')} are stored (never secrets, grants or fixed tasks)`)
    }
  }
  for (const key of keys) if (!Object.hasOwn(value, key)) fail(`${where}.${key} is required`)
}

/** 校验并重建一份只含白名单字段的新对象，与输入不共享任何数组或对象。 */
export function parseBody(input: unknown, fail: Fail): PreferencesValue {
  if (!isRecord(input)) fail('preferences must be an object')
  exactKeys(input, BODY_KEYS, 'preferences', fail, ['revision'])

  const allowed: Route[] = []
  const routes = input.allowed
  if (!Array.isArray(routes) || routes.length === 0 || routes.length > ROUTES.length) fail(`allowed must list 1–${ROUTES.length} routes`)
  for (let i = 0; i < routes.length; i++) {
    const route: unknown = routes[i]
    if (typeof route !== 'string' || !(ROUTES as readonly string[]).includes(route)) fail(`allowed must only contain ${ROUTES.join(', ')}`)
    if (allowed.includes(route as Route)) fail('allowed repeats a route')
    allowed.push(route as Route)
  }

  const mode = parseMode(input.mode, 'mode', fail)

  const share = input.share
  if (typeof share !== 'number' || !Number.isFinite(share) || share < 0 || share > 1) fail('share must be a ratio from 0 to 1')

  const counts = input.slots
  if (!isRecord(counts)) fail('slots must be an object')
  exactKeys(counts, ROUTES, 'slots', fail)
  const slots = {} as Record<Route, number>
  for (const route of ROUTES) {
    const n = counts[route]
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_SLOTS) fail(`slots.${route} must be an integer from 0 to ${MAX_SLOTS}`)
    slots[route] = n + 0
  }

  return { allowed, mode, share: share + 0, slots, rules: parseRules(input.rules, fail) }
}

function parseMode(value: unknown, where: string, fail: Fail): AutoMode {
  if (value === 'fixed') fail(`${where} cannot be fixed: a fixed route belongs to a task, not to project preferences`)
  if (typeof value !== 'string' || !(AUTO_MODES as readonly string[]).includes(value)) fail(`${where} must be one of ${AUTO_MODES.join(', ')}`)
  return value as AutoMode
}

function parseRules(value: unknown, fail: Fail): ModeRule[] {
  if (!Array.isArray(value) || value.length > MAX_RULES) fail(`rules must be a list of at most ${MAX_RULES} rules`)
  const rules: ModeRule[] = []
  for (let i = 0; i < value.length; i++) rules.push(parseRule(value[i], `rules[${i}]`, fail))
  return rules
}

function parseRule(value: unknown, where: string, fail: Fail): ModeRule {
  if (!isRecord(value)) fail(`${where} must be an object`)
  exactKeys(value, RULE_KEYS, where, fail)

  const list = value.days
  if (!Array.isArray(list) || list.length === 0 || list.length > 7) fail(`${where}.days must list 1–7 weekdays`)
  const days: number[] = []
  for (let i = 0; i < list.length; i++) {
    const day: unknown = list[i]
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6) fail(`${where}.days must use 0 (Sunday) … 6 (Saturday)`)
    if (days.includes(day)) fail(`${where}.days repeats a weekday`)
    days.push(day + 0)
  }

  const { start, end } = value
  const from = minutes(start, false)
  if (typeof start !== 'string' || from === null) fail(`${where}.start must be HH:MM from 00:00 to 23:59`)
  const to = minutes(end, true)
  if (typeof end !== 'string' || to === null) fail(`${where}.end must be HH:MM from 00:00 to 24:00`)
  if (from === to) fail(`${where}.start and end must differ (use 00:00–24:00 for a whole day)`)

  const zone = value.zone
  if (typeof zone !== 'string' || zone.length === 0 || zone.length > 64 || !knownZone(zone)) {
    fail(`${where}.zone must be an IANA time zone such as Asia/Shanghai`)
  }
  return { days, start, end, zone, mode: parseMode(value.mode, `${where}.mode`, fail) }
}

/** HH:MM → 当日分钟数；end 允许 24:00（= 1440）。 */
function minutes(value: unknown, endOfDay: boolean): number | null {
  if (typeof value !== 'string') return null
  if (endOfDay && value === '24:00') return 1440
  const match = CLOCK.exec(value)
  return match === null ? null : Number(match[1]) * 60 + Number(match[2])
}

// ———————————————————————————— 时段 ————————————————————————————

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(zone: string): Intl.DateTimeFormat {
  let format = formatters.get(zone)
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', numberingSystem: 'latn',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    })
    formatters.set(zone, format)
  }
  return format
}

function knownZone(zone: string): boolean {
  try {
    formatter(zone)
    return true
  } catch {
    return false
  }
}

/** atMs 在 zone 中的墙上时间：星期（0=周日）与当日分钟数。 */
function wallClock(zone: string, atMs: number): { weekday: number; minute: number } {
  let year = 1970, month = 1, day = 1, hour = 0, minute = 0
  for (const part of formatter(zone).formatToParts(atMs)) {
    const n = Number(part.value)
    if (part.type === 'year') year = n
    else if (part.type === 'month') month = n
    else if (part.type === 'day') day = n
    else if (part.type === 'hour') hour = n % 24
    else if (part.type === 'minute') minute = n
  }
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return { weekday: date.getUTCDay(), minute: hour * 60 + minute }
}

function inWindow(rule: ModeRule, atMs: number): boolean {
  const start = minutes(rule.start, false) ?? 0
  const end = minutes(rule.end, true) ?? 0
  const { weekday, minute } = wallClock(rule.zone, atMs)
  if (start < end) return rule.days.includes(weekday) && minute >= start && minute < end
  // 跨日：开始那天的 start 之后，或前一天开始、今天 end 之前。
  return (rule.days.includes(weekday) && minute >= start) || (rule.days.includes((weekday + 6) % 7) && minute < end)
}

