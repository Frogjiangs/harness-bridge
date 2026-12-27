import type { Route } from './contracts.ts'

const HOUR = 60 * 60 * 1000

/** Provider-local weekdays and half-open billing intervals, independent of the host time zone. */
export function peak(route: Route, atMs: number, cnHoliday = false): boolean {
  const local = new Date(atMs + (route === 'official' ? 8 * HOUR : 0))
  if (!Number.isFinite(local.getTime())) throw new RangeError('Invalid tariff timestamp')
  const day = local.getUTCDay()
  if (day === 0 || day === 6 || (route === 'official' && cnHoliday)) return false
  const hour = local.getUTCHours()
  if (route === 'ollama') return hour >= 12 && hour < 18
  if (route === 'official') return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10)
}

/** The meter TTL is less than one hour, so at most one tariff boundary can affect a quote. */
export function tariffExpiry(route: Route, atMs: number, expiresAtMs: number, cnHoliday?: boolean): number {
  const nextHour = (Math.floor(atMs / HOUR) + 1) * HOUR
  return nextHour < expiresAtMs && peak(route, nextHour, cnHoliday) !== peak(route, atMs, cnHoliday)
    ? nextHour
    : expiresAtMs
}
