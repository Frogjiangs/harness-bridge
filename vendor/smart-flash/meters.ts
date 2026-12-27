import { MODEL, type Meter, type Money, type Quote, type Route, type Work } from './contracts.ts'
import { peak, tariffExpiry } from './schedule.ts'

export { peak } from './schedule.ts'
export type { Meter, Quote, Route, Work } from './contracts.ts'

export const PRICE_VERSION = 'r3-flash-1214-2026-12-15'
export const FLASH_1214 = 'deepseek/deepseek-v4.1-flash-1214'
const MAX_METER_AGE_MS = 120_000
const DAY = 86_400_000
const BASE_URL: Record<Route, string> = {
  go: 'https://opencode.ai/inference/go/openai/v1',
  ollama: 'https://ollama.com/v1',
  official: 'https://api.deepseek.com',
}

const GO_WINDOWS = [
  { key: 'rolling', label: '5h', monthlyPercent: 20n },
  { key: 'weekly', label: 'week', monthlyPercent: 50n },
  { key: 'monthly', label: 'month', monthlyPercent: 100n },
] as const
type WindowLabel = (typeof GO_WINDOWS)[number]['label']

/** Host-normalized evidence for one route/account; no runtime provider calls. */
export type Snapshot = {
  route: Route
  source: 'provider' | 'manual' | 'synthetic' | 'unknown'
  accountRef: string
  atMs: number
  asOfMs: number
  /** Earliest expiration of the evidence (meter, model mapping, prices and permissions). */
  expiresAtMs: number
  model: string
  canonicalId: string
  baseUrl: string
  capabilities: readonly string[]
  limits: { contextTokens: number; maxOutputTokens: number }
  priceVersion: string
  cnHoliday?: boolean
  raw: unknown
  /** Only an explicit false qualifies a subscription as protected from extra charges. */
  overageEnabled?: boolean
  go?: { subscription: boolean; region: string; stableSessionHeader: boolean; monthlyAllowanceMicro: bigint }
  /** Same-account allowance holds, using authoritative consumption when known, otherwise the reservation. */
  allowanceHolds?: readonly { seq: number; micro: bigint }[]
  /** Advance a window's watermark only when its readout is known to include that prefix of holds. */
  usageWatermark?: Partial<Record<WindowLabel, number>>
}

// Thousandths of a native micro-unit per token, in miss / hit / output order.
const OFF_PEAK_RATES: Record<Route, readonly [bigint, bigint, bigint]> = {
  go: [150n, 3n, 600n],
  ollama: [150n, 3n, 600n],
  official: [1000n, 20n, 4000n],
}

function count(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

export function quoteMicro(route: Route, busy: boolean, miss: number, hit: number, out: number): bigint {
  if (![miss, hit, out].every(count)) throw new RangeError('Token counts must be nonnegative safe integers')
  const [m, h, o] = OFF_PEAK_RATES[route]
  const subtotal = m * BigInt(miss) + h * BigInt(hit) + o * BigInt(out)
  return (subtotal * (busy ? 2n : 1n) + 999n) / 1000n
}

export function officialReserve(inputUpper: number, maxOutput: number): bigint {
  return quoteMicro('official', true, inputUpper, 0, maxOutput)
}

function fields(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function percent(value: unknown): number | undefined {
  return typeof value === 'number' && value >= 0 && value <= 100 ? value : undefined
}

function isoTime(value: unknown): string | undefined {
  return typeof value === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value))
    ? value
    : undefined
}

/** Provider decimal amounts: keep a display value and round any sub-micro remainder down for admission. */
function amount(value: unknown): { major: number; micro: bigint } | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return
  const major = Number(value)
  if (!Number.isFinite(major)) return
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value))
  if (!match) {
    if (typeof value === 'number' && value > 0 && value < 0.000001) return { major, micro: 0n }
    return
  }
  const micro = BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0').slice(0, 6))
  return { major, micro }
}

function goReadings(raw: unknown) {
  const root = fields(raw)
  const usage = root && ('usage' in root ? fields(root.usage) : root)
  return GO_WINDOWS.map(({ key, label, monthlyPercent }) => {
    const row = fields(usage?.[key])
    const value = percent(row?.percent)
    return {
      label, monthlyPercent, percent: count(value) ? value : undefined,
      resetsAt: isoTime(row?.resetsAt), status: row?.status,
    }
  })
}

function ollamaReadings(raw: unknown) {
  const root = fields(raw)
  const included = fields(root?.included)
  const balance = amount(included?.balance_usd)
  const allowance = amount(included?.allowance_usd)
  const purchased = amount(fields(root?.purchased)?.balance_usd)
  const resetsAt = isoTime(included?.resets_at ?? fields(included?.period)?.until)
  // A balance alongside explicit legacy windows is not evidence of an unrestricted monthly plan.
  const legacy = included?.session !== undefined || included?.weekly !== undefined || root?.weekly !== undefined
  const monthly = !legacy && balance && allowance && allowance.major > 0 && balance.major <= allowance.major
    ? { balance, allowance, resetsAt }
    : undefined
  const windows: Meter['windows'] = []
  if (monthly) {
    windows.push({ label: 'month', used: 1 - monthly.balance.major / monthly.allowance.major, resetsAt })
  } else {
    const session = fields(included?.session)
    const weekly = fields(included?.weekly ?? root?.weekly)
    for (const [label, row] of [['session', session], ['week', weekly]] as const) {
      const remaining = percent(row?.remaining_percent)
      if (remaining !== undefined) windows.push({ label, used: (100 - remaining) / 100, resetsAt: isoTime(row?.resets_at) })
    }
  }
  return { balance, purchased, monthly, windows }
}

function officialReadings(raw: unknown) {
  const root = fields(raw)
  const rows: unknown[] = Array.isArray(root?.balance_infos) ? root.balance_infos : []
  const cny = rows.map(fields).filter(row => row?.currency === 'CNY')
  return {
    available: typeof root?.is_available === 'boolean' ? root.is_available : undefined,
    balance: cny.length === 1 ? amount(cny[0]?.total_balance) : undefined,
  }
}

export function parseMeter(route: Route, raw: unknown): Meter {
  if (route === 'go') {
    return { windows: goReadings(raw).flatMap(row => row.percent === undefined ? [] : [
      { label: row.label, used: row.percent / 100, resetsAt: row.resetsAt },
    ]) }
  }
  if (route === 'ollama') {
    const { windows, balance, purchased } = ollamaReadings(raw)
    return { windows, includedUsd: balance?.major, purchasedUsd: purchased?.major }
  }
  const { available, balance } = officialReadings(raw)
  return { windows: [], available, balanceCny: balance?.major }
}

function unreflected(s: Snapshot, window: WindowLabel): bigint {
  const through = s.usageWatermark?.[window] ?? -1
  return (s.allowanceHolds ?? []).reduce((sum, hold) => hold.seq > through ? sum + hold.micro : sum, 0n)
}

function timestamp(n: number): boolean {
  return Number.isFinite(new Date(n).getTime())
}

/** Quote account eligibility and money; task grants, readiness and slots are checked by dispatch. */
export function quote(r: Route, s: Snapshot, w: Work): Quote {
  let expiresAtMs = Math.min(s.expiresAtMs, s.asOfMs + MAX_METER_AGE_MS)
  const result = (reason: string, cash: Money | null = null, list: Money | null = null,
    reserve: Money | null = null, limitingWindowShare: number | null = null): Quote => ({
    route: r, eligible: reason === 'ok', reason, priceVersion: s.priceVersion,
    asOfMs: s.asOfMs, expiresAtMs, cash, list, reserve, limitingWindowShare,
  })

  if (!['provider', 'manual', 'synthetic'].includes(s.source) || !s.accountRef.trim()) return result('unknown-source')
  if (![s.atMs, s.asOfMs, expiresAtMs].every(timestamp) || s.asOfMs > s.atMs || s.atMs >= expiresAtMs) return result('stale')
  if (s.route !== r || (s.baseUrl.replace(/\/$/, '') !== BASE_URL[r] && !(r === 'official' && s.baseUrl.replace(/\/$/, '') === `${BASE_URL.official}/v1`))) {
    return result('endpoint-mismatch')
  }
  if (s.model !== MODEL[r] || s.canonicalId !== FLASH_1214 || w.snapshot !== '1214') return result('model-mismatch')
  if (s.priceVersion !== PRICE_VERSION) return result('price-unknown')
  if (!w.allowed.includes(r)) return result('route-not-allowed')
  if (w.needs.some(need => !s.capabilities.includes(need)
    || (r === 'ollama' && ['structured-output', 'json-schema', 'strict-json'].includes(need.replace(/_/g, '-'))))) {
    return result('unsupported-capability')
  }
  if (w.inputUpper === null) return result('input-bound-unknown')
  if (![w.inputEstimate, w.outputEstimate, w.inputUpper, w.maxOutput].every(count)
    || w.inputEstimate > w.inputUpper || w.outputEstimate > w.maxOutput || w.maxOutput === 0) return result('invalid-tokens')
  if (![s.limits.contextTokens, s.limits.maxOutputTokens].every(count) || w.maxOutput > s.limits.maxOutputTokens
    || w.inputUpper > s.limits.contextTokens - w.maxOutput) return result('resource-limit')

  expiresAtMs = tariffExpiry(r, s.atMs, expiresAtMs, s.cnHoliday)
  const hitRate = w.cacheHitEstimate[r]
  // Cache that has not been measured for this route is modeled as a miss, not borrowed from another route.
  const hit = hitRate !== undefined && hitRate > 0 && hitRate <= 1 ? Math.floor(w.inputEstimate * hitRate) : 0
  const list = quoteMicro(r, peak(r, s.atMs, s.cnHoliday), w.inputEstimate - hit, hit, w.outputEstimate)
  const reserve = quoteMicro(r, true, w.inputUpper, 0, w.maxOutput)
  const money = (micro: bigint): Money => ({ currency: r === 'official' ? 'CNY' : 'USD', micro })

  if (r === 'official') {
    const wallet = officialReadings(s.raw)
    if (wallet.available !== true || !wallet.balance) return result('wallet-unavailable')
    if (wallet.balance.micro < reserve) return result('wallet-insufficient')
    return result('ok', money(list), money(list), money(reserve))
  }

  if (s.overageEnabled !== false) return result(s.overageEnabled === true ? 'overage-enabled' : 'billing-unknown')
  if (s.allowanceHolds?.some(hold => !count(hold.seq) || typeof hold.micro !== 'bigint' || hold.micro < 0n)
    || Object.values(s.usageWatermark ?? {}).some(mark => mark !== -1 && !count(mark))) return result('quota-unknown')

  let remaining: bigint
  if (r === 'go') {
    if (s.go?.subscription !== true) return result('go-credential')
    if (s.go.region !== 'Global') return result('go-region')
    if (s.go.stableSessionHeader !== true) return result('go-session-header')
    const monthly = s.go.monthlyAllowanceMicro
    if (typeof monthly !== 'bigint' || monthly <= 0n) return result('quota-unknown')
    remaining = monthly
    for (const window of goReadings(s.raw)) {
      if (!window.resetsAt || window.percent === undefined) return result('quota-unknown')
      const resetMs = Date.parse(window.resetsAt)
      expiresAtMs = Math.min(expiresAtMs, resetMs)
      if (resetMs <= s.atMs) return result('stale')
      if (window.status === 'rate-limited' || window.percent === 100) return result('quota-exhausted')
      if (window.status !== 'ok') return result('quota-unknown')
      // Convert every window to its Flash monthly allowance equivalent; reserve one percentage point for rounding.
      const free = monthly * window.monthlyPercent * BigInt(99 - window.percent) / 10_000n - unreflected(s, window.label)
      if (free < remaining) remaining = free
    }
  } else {
    const { monthly } = ollamaReadings(s.raw)
    if (!monthly) return result('included-quota-unknown')
    if (monthly.resetsAt) {
      const resetMs = Date.parse(monthly.resetsAt)
      expiresAtMs = Math.min(expiresAtMs, resetMs)
      if (resetMs <= s.atMs) return result('stale')
    }
    remaining = monthly.balance.micro - unreflected(s, 'month')
  }

  if (reserve > remaining) return result('quota-exhausted')
  return result('ok', money(0n), money(list), money(reserve), Number(list) / Number(remaining))
}

/** Known-good, entirely synthetic inputs for the offline host/UI. The wallet is not an authorization. */
export function demoSnapshot(r: Route, atMs: number): Snapshot {
  const snapshot: Snapshot = {
    route: r, source: 'synthetic', accountRef: `demo-${r}`,
    atMs, asOfMs: atMs, expiresAtMs: atMs + MAX_METER_AGE_MS,
    model: MODEL[r], canonicalId: FLASH_1214, baseUrl: BASE_URL[r], priceVersion: PRICE_VERSION,
    capabilities: ['text', 'tools', 'reasoning'], limits: { contextTokens: 128_000, maxOutputTokens: 32_000 },
    overageEnabled: false, raw: null,
  }
  const date = new Date(atMs)
  const nextMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString()
  if (r === 'go') {
    const nextWeek = new Date(Math.floor(atMs / DAY) * DAY + ((8 - date.getUTCDay()) % 7 || 7) * DAY).toISOString()
    return {
      ...snapshot,
      go: { subscription: true, region: 'Global', stableSessionHeader: true, monthlyAllowanceMicro: 100_000_000n },
      raw: { usage: {
        rolling: { status: 'ok', percent: 36, resetsAt: new Date(atMs + 5 * 60 * 60 * 1000).toISOString() },
        weekly: { status: 'ok', percent: 62, resetsAt: nextWeek },
        monthly: { status: 'ok', percent: 48, resetsAt: nextMonth },
      } },
    }
  }
  if (r === 'ollama') return {
    ...snapshot, raw: { included: { allowance_usd: 60, balance_usd: 36, resets_at: nextMonth }, purchased: { balance_usd: 0 } },
  }
  return { ...snapshot, raw: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '86.20' }] } }
}
