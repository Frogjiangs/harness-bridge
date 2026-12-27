/** Flash 1214 · R3 contract. Monetary amounts use native integer micros.
 * Percentages are ratios; timestamps are UTC milliseconds. */
export type Route = 'go' | 'ollama' | 'official'
export type TaskKey = { taskId: string; generation: number }
export type Attempt = TaskKey & { id: string; stepId: string; route: Route; grantVersion: number }
export type Mode = 'balanced' | 'speed' | 'stable' | 'share' | 'fixed'
export type Intent = { mode: Mode; parallelism?: number; fixed?: Route; deadlineMs?: number }
export type Currency = 'CNY' | 'USD'
export type Money = { currency: Currency; micro: bigint }
export type Work = TaskKey & {
  stepId: string; intent: Intent; ready: boolean; conflictKeys: readonly string[]
  allowed: readonly Route[]; snapshot: '1214'; needs: readonly string[]
  inputEstimate: number; outputEstimate: number; inputUpper: number | null
  maxOutput: number; cacheHitEstimate: Partial<Record<Route, number>>
}
export type Quote = {
  route: Route; eligible: boolean; reason: string; priceVersion: string
  asOfMs: number; expiresAtMs: number; cash: Money | null; list: Money | null
  reserve: Money | null; limitingWindowShare: number | null
}
export type Lane = {
  route: Route; accountRef: string; quote: Quote
  state: 'healthy' | 'busy' | 'locked' | 'cooldown' | 'trial'
  capacity: number; inFlight: number; pendingSlots: number
  rateReady: boolean; quotaReady: boolean; retryAtMs?: number
}
export type Grant = TaskKey & {
  grantVersion: number; commandId: string; poolId: string
  allowed: readonly Route[]; cap: Money; state: 'active' | 'revoked' | 'frozen' | 'closed'
}
export type Outcome = 'settled' | 'unknown' | 'not-sent'
export type Decision = { kind: 'dispatch'; route: Route; reason: string }
  | { kind: 'queue' | 'blocked'; reason: string; retryAtMs?: number }
export type BoundStep = TaskKey & { stepId: string; intent: Intent }
export const ROUTES: readonly Route[] = ['go','ollama','official']
export const MODEL: Record<Route,string> = {
  go: 'deepseek-v4.1-flash', ollama: 'deepseek-v4.1-flash:1214', official: 'deepseek-flash',
}
export const SMART_PROVIDER = 'smart-flash'
export const SMART_MODEL = 'flash-1214'
export const SIM_PROVIDER = (r: Route) => 'sf-mock-' + r
export type Meter = {
  windows: { label: string; used: number; resetsAt?: string }[]
  includedUsd?: number; purchasedUsd?: number; balanceCny?: number; available?: boolean
}
export type SimScenario = 'normal'|'busy'|'quota'|'refusal'|'interrupted'|'stale'|'drift'|'offline'

