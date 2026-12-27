/** Flash 1214 · R3 T5/T6 lane health.
 *
 * One board per Host keeps, for every account lane, the failure class it last
 * saw, the cooldown/half-open state and the learned concurrency. It never sends
 * anything: no probes, no retries. `project()` folds that state onto a `Lane`
 * built by the caller, so `choose()` stays a pure function of its inputs.
 *
 * Initial values follow plan T5/T6 and are replayable engineering defaults,
 * not provider limits:
 * - 2 consecutive transient service failures → cooldown 30 s, each failed
 *   trial doubles it up to 10 min; a longer server Retry-After wins.
 * - After cooldown one natural request at a time may try the lane (half-open);
 *   2 consecutive successes return it to service with capacity 1.
 * - Unknown concurrency starts at 1; every 8 completions +1 only when the lane
 *   was saturated with backlog and the wait did not get worse; congestion 429 or
 *   two slow windows (first useful chunk median > 2 × low-load baseline) halve
 *   it, never below 1. Documented/account limits are hard caps.
 */
import type { Lane, Route } from './contracts.ts'

/** What one finished attempt says about its lane. */
export type HealthOutcome =
  | 'ok'
  /** Explicit 429 congestion: shed load, honour Retry-After. Not an outage. */
  | 'rate-limited'
  /** Quota / balance exhausted: wait for the real reset, no probing. */
  | 'quota'
  /** 5xx and similar service failures. */
  | 'server'
  /** Transport failure (connection refused/reset before output). */
  | 'transport'
  /** No first useful chunk within the limit, or total time limit hit. */
  | 'timeout'
  /** Useful output stopped arriving (progress gap). */
  | 'stalled'
  /** Stream cut after it started (bare EOF / disconnect). */
  | 'interrupted'
  /** 401/403/region/version: needs a human change, lane is locked. */
  | 'auth'
  /** Other 4xx: problem of this request, says nothing about the lane. */
  | 'client'
  /** Caller cancelled: neutral. */
  | 'cancelled'

/** Attributable feedback for one attempt (plan T5 `observe(route, s)`). */
export type Observation = {
  /** UTC ms when the attempt ended. */
  atMs: number
  outcome: HealthOutcome
  /** Account lane; omitted means the route-wide entry. */
  accountRef?: string
  /** ms from send to the first useful (semantic) chunk. */
  firstChunkMs?: number
  /** ms from send to end. */
  latencyMs?: number
  /** Provider Retry-After in ms. */
  retryAfterMs?: number
  /** Known quota reset, UTC ms. */
  resetAtMs?: number
  /** The lane was full and work was waiting when this request was admitted. */
  saturated?: boolean
  /** How long the work waited in the local queue before dispatch. */
  queueWaitMs?: number
  /** In-flight on the lane when a congestion signal arrived. */
  inFlight?: number
  /** Ended locally without termination evidence: the remote slot may still be busy. */
  unconfirmed?: boolean
  /** Whether this result is the half-open trial request (Dispatcher sets it per lease).
   * false: an older request's result does not decide or release the trial; omitted: may be. */
  trial?: boolean
  /** Actual usage, diagnostics only; money is settled by the ledger. */
  usage?: { inputTokens: number; outputTokens: number }
}

export type HealthConfig = {
  failuresToCooldown: number
  cooldownBaseMs: number
  cooldownMaxMs: number
  trialSuccesses: number
  recoverCapacity: number
  sampleSize: number
  slowFactor: number
  slowWindows: number
}

export const HEALTH_DEFAULTS: Readonly<HealthConfig> = Object.freeze({
  failuresToCooldown: 2,
  cooldownBaseMs: 30_000,
  cooldownMaxMs: 600_000,
  trialSuccesses: 2,
  recoverCapacity: 1,
  sampleSize: 8,
  slowFactor: 2,
  slowWindows: 2,
})

export type Phase = 'healthy' | 'cooldown' | 'trial' | 'locked'

/** Read-only view of one lane's health, for UI and decision reasons. */
export type HealthStatus = {
  phase: Phase
  /** Learned concurrency, null when the lane is not calibrated here. */
  capacity: number | null
  limit: number | null
  retryAtMs?: number
  /** Remote slots that ended locally without termination evidence. */
  unconfirmed: number
  reason: string
  /** "observed usable" vs a documented value: unknown limits are never claimed. */
  capacitySource: 'documented' | 'observed' | 'unknown'
}

type Sample = { ttft: number | null; saturated: boolean; wait: number | null }

/** Internal per-lane record (exported for snapshots only). */
export type HealthEntry = {
  phase: Phase
  transientStreak: number
  cooldownMs: number
  cooldownUntil: number
  trialInFlight: number
  trialStreak: number
  lockReason: string
  rateUntil: number
  /** 0 = not exhausted; Infinity = exhausted with unknown reset. */
  quotaUntil: number
  capacity: number | null
  limit: number | null
  unconfirmed: number
  samples: Sample[]
  baselineTtft: number | null
  slowStreak: number
  lastWaitMedian: number | null
  lastReason: string
}

const TRANSIENT: ReadonlySet<HealthOutcome> = new Set(['server', 'transport', 'timeout', 'stalled', 'interrupted'])

const SEVERITY: Record<Lane['state'], number> = { healthy: 0, busy: 1, trial: 2, cooldown: 3, locked: 4 }

const WILDCARD = '*'

function key(route: Route, accountRef: string | undefined): string {
  return route + '|' + (accountRef ?? WILDCARD)
}

function fresh(): HealthEntry {
  return {
    phase: 'healthy', transientStreak: 0, cooldownMs: 0, cooldownUntil: 0,
    trialInFlight: 0, trialStreak: 0, lockReason: '', rateUntil: 0, quotaUntil: 0,
    capacity: null, limit: null, unconfirmed: 0, samples: [], baselineTtft: null,
    slowStreak: 0, lastWaitMedian: null, lastReason: 'no observations',
  }
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

/** Serializable subset: cooldowns, locks and learned capacity survive a restart. */
export type HealthSnapshot = {
  v: 1
  entries: Record<string, Omit<HealthEntry, 'samples' | 'trialInFlight'>>
}

export class HealthBoard {
  readonly config: Readonly<HealthConfig>
  readonly #entries = new Map<string, HealthEntry>()

  constructor(config: Partial<HealthConfig> = {}) {
    this.config = Object.freeze({ ...HEALTH_DEFAULTS, ...config })
  }

  /** Start calibrating a lane: `limit` is a documented/account hard cap (null = unknown). */
  configure(route: Route, c: { accountRef?: string; limit?: number | null; initial?: number } = {}): void {
    let e = c.accountRef === undefined ? this.#entries.get(key(route, undefined)) : this.#entries.get(key(route, c.accountRef))
    if (!e) {
      // A new account entry inherits route-wide state (cooldown, lock, quota) instead of shadowing it.
      const wide = this.#entries.get(key(route, undefined))
      e = wide ? { ...wide, samples: [...wide.samples] } : fresh()
      this.#entries.set(key(route, c.accountRef), e)
    }
    e.limit = c.limit === undefined || c.limit === null ? null : Math.max(0, Math.floor(c.limit))
    const start = Math.max(1, Math.floor(c.initial ?? 1))
    e.capacity = e.limit === null ? start : Math.min(e.limit, start)
  }

  /** Record one attempt's outcome. Stale or neutral signals never unlock a lane. */
  observe(route: Route, o: Observation): void {
    for (const e of this.#targets(route, o.accountRef)) this.#apply(e, o)
  }

  /** Account-attributed results update that account's entry, or the route-wide one it reads from;
   * route-wide results update every entry of the route. Nothing is ever shadowed by a fresh entry. */
  #targets(route: Route, accountRef: string | undefined): HealthEntry[] {
    if (accountRef !== undefined) {
      const found = this.#find(route, accountRef)
      return [found ?? this.#entry(route, accountRef)]
    }
    const all: HealthEntry[] = []
    for (const [k, e] of this.#entries) if (k.startsWith(route + '|')) all.push(e)
    return all.length > 0 ? all : [this.#entry(route, undefined)]
  }

  #apply(e: HealthEntry, o: Observation): void {
    const c = this.config
    const at = o.atMs
    this.#tick(e, at)
    if (o.unconfirmed === true) e.unconfirmed += 1
    if (e.phase === 'trial' && o.trial === false
      && o.outcome !== 'auth' && o.outcome !== 'quota' && o.outcome !== 'rate-limited') {
      // An older request finishing during half-open neither decides nor releases the trial.
      e.lastReason = `non-trial ${o.outcome} during half-open (ignored)`
      return
    }
    if (e.phase === 'trial' && e.trialInFlight > 0 && o.trial !== false && o.outcome !== 'ok' && !TRANSIENT.has(o.outcome)) {
      e.trialInFlight -= 1
    }
    switch (o.outcome) {
      case 'ok': {
        e.transientStreak = 0
        if (e.phase === 'cooldown') {
          // A late success is a recovery signal: half-open, not straight back to full
          // service, and it is not itself one of the trial successes.
          e.phase = 'trial'; e.trialStreak = 0; e.trialInFlight = 0
          e.lastReason = 'recovery signal during cooldown'
          return
        }
        if (e.phase === 'trial') {
          if (e.trialInFlight > 0) e.trialInFlight -= 1
          e.trialStreak += 1
          if (e.trialStreak >= c.trialSuccesses) {
            e.phase = 'healthy'; e.trialStreak = 0; e.cooldownMs = 0
            e.capacity = e.limit === null ? c.recoverCapacity : Math.min(e.limit, c.recoverCapacity)
            e.lastReason = `recovered after ${c.trialSuccesses} consecutive trial successes`
          } else {
            e.lastReason = `trial success ${e.trialStreak}/${c.trialSuccesses}`
          }
          return
        }
        if (e.phase === 'healthy') this.#sample(e, o)
        e.lastReason = 'ok'
        return
      }
      case 'rate-limited': {
        e.transientStreak = 0
        if (o.retryAfterMs !== undefined && o.retryAfterMs > 0) e.rateUntil = Math.max(e.rateUntil, at + o.retryAfterMs)
        const base = e.capacity ?? Math.max(1, o.inFlight ?? 1)
        e.capacity = Math.max(1, Math.floor(base / 2))
        if (e.limit !== null) e.capacity = Math.min(e.capacity, Math.max(1, e.limit))
        e.samples = []
        if (e.phase === 'trial') e.trialStreak = 0
        e.lastReason = 'congestion 429: capacity halved' + (o.retryAfterMs ? `, retry after ${o.retryAfterMs} ms` : '')
        return
      }
      case 'quota': {
        e.quotaUntil = o.resetAtMs !== undefined && o.resetAtMs > at ? o.resetAtMs : Number.POSITIVE_INFINITY
        if (e.phase === 'trial') e.trialStreak = 0
        e.lastReason = e.quotaUntil === Number.POSITIVE_INFINITY
          ? 'quota exhausted: waiting for a meter refresh or reset signal'
          : `quota exhausted until ${new Date(e.quotaUntil).toISOString()}`
        return
      }
      case 'auth': {
        e.phase = 'locked'; e.trialInFlight = 0; e.trialStreak = 0
        e.lockReason = 'credential/permission/version error: needs a manual change'
        e.lastReason = e.lockReason
        return
      }
      case 'client':
      case 'cancelled':
        e.lastReason = o.outcome === 'client' ? 'request-specific error (no lane effect)' : 'cancelled (no lane effect)'
        return
      default: {
        // transient service failure
        if (e.phase === 'locked') return
        if (e.phase === 'cooldown') {
          // In-flight requests sent before the cooldown: only a longer Retry-After matters.
          if (o.retryAfterMs !== undefined) e.cooldownUntil = Math.max(e.cooldownUntil, at + o.retryAfterMs)
          return
        }
        if (e.phase === 'trial') {
          if (e.trialInFlight > 0) e.trialInFlight -= 1
          const next = Math.min(c.cooldownMaxMs, Math.max(c.cooldownBaseMs, e.cooldownMs * 2))
          this.#cool(e, at, next, o.retryAfterMs, `trial failed (${o.outcome})`)
          return
        }
        e.transientStreak += 1
        if (e.transientStreak >= c.failuresToCooldown) {
          const next = e.cooldownMs > 0 ? Math.min(c.cooldownMaxMs, e.cooldownMs * 2) : c.cooldownBaseMs
          this.#cool(e, at, next, o.retryAfterMs, `${e.transientStreak} consecutive ${o.outcome} failures`)
        } else {
          e.lastReason = `${o.outcome} failure ${e.transientStreak}/${c.failuresToCooldown}`
        }
      }
    }
  }

  /** The dispatcher started a request on this lane (claims the half-open token). */
  dispatched(route: Route, accountRef?: string, now?: number): void {
    const e = this.#find(route, accountRef)
    if (!e) return
    if (now !== undefined) this.#tick(e, now)
    if (e.phase === 'trial') e.trialInFlight += 1
  }

  /** Release a claimed half-open token without a verdict (e.g. queue cancel before send). */
  undispatched(route: Route, accountRef?: string): void {
    const e = this.#find(route, accountRef)
    if (e && e.trialInFlight > 0) e.trialInFlight -= 1
  }

  /** External recovery signal (status page, meter refresh): cooldown → half-open. */
  recovered(route: Route, accountRef?: string): void {
    for (const e of this.#each(route, accountRef)) {
      if (e.phase === 'cooldown') { e.phase = 'trial'; e.trialStreak = 0; e.trialInFlight = 0; e.lastReason = 'recovery signal' }
    }
  }

  /** A human fixed credentials/permissions: back to a small trial capacity. */
  unlock(route: Route, accountRef?: string): void {
    for (const e of this.#each(route, accountRef)) {
      if (e.phase !== 'locked') continue
      e.phase = 'trial'; e.trialStreak = 0; e.trialInFlight = 0; e.lockReason = ''
      e.lastReason = 'unlocked by owner: trial'
    }
  }

  /** Quota window reset observed by the meters. */
  quotaReset(route: Route, accountRef?: string): void {
    for (const e of this.#each(route, accountRef)) { e.quotaUntil = 0; e.lastReason = 'quota reset' }
  }

  /** Termination evidence for `n` unconfirmed remote slots (or owner confirmation). */
  confirmEnded(route: Route, accountRef?: string, n = 1): void {
    for (const e of this.#each(route, accountRef)) e.unconfirmed = Math.max(0, e.unconfirmed - n)
  }

  status(route: Route, accountRef: string | undefined, now: number): HealthStatus {
    const e = this.#find(route, accountRef)
    if (!e) return { phase: 'healthy', capacity: null, limit: null, unconfirmed: 0, reason: 'no observations', capacitySource: 'unknown' }
    this.#tick(e, now)
    const retry = this.#retryAt(e, now)
    return {
      phase: e.phase, capacity: e.capacity, limit: e.limit, unconfirmed: e.unconfirmed,
      reason: e.phase === 'locked' ? e.lockReason : e.lastReason,
      capacitySource: e.limit !== null ? 'documented' : e.capacity !== null ? 'observed' : 'unknown',
      ...(retry !== undefined ? { retryAtMs: retry } : {}),
    }
  }

  /** Fold health onto a caller-built lane. Never loosens what the caller reported. */
  project(lane: Lane, now: number): Lane {
    const e = this.#find(lane.route, lane.accountRef)
    if (!e) return lane
    this.#tick(e, now)
    let state: Lane['state'] = lane.state
    const raise = (s: Lane['state']): void => { if (SEVERITY[s] > SEVERITY[state]) state = s }
    let capacity = lane.capacity
    if (e.capacity !== null) capacity = Math.min(capacity, e.capacity)
    if (e.limit !== null) capacity = Math.min(capacity, e.limit)
    let retryAtMs = lane.retryAtMs
    const later = (t: number): void => { retryAtMs = retryAtMs === undefined ? t : Math.max(retryAtMs, t) }
    if (e.phase === 'locked') raise('locked')
    if (e.phase === 'cooldown') { raise('cooldown'); later(e.cooldownUntil) }
    if (e.phase === 'trial') {
      raise('trial')
      capacity = e.trialInFlight > 0 ? 0 : Math.min(capacity, 1)
    }
    const rateReady = lane.rateReady && !(e.rateUntil > now)
    if (e.rateUntil > now) later(e.rateUntil)
    const quotaReady = lane.quotaReady && !(e.quotaUntil > now)
    if (e.quotaUntil > now && Number.isFinite(e.quotaUntil)) later(e.quotaUntil)
    const out: Lane = {
      ...lane, state, capacity, rateReady, quotaReady,
      pendingSlots: lane.pendingSlots + e.unconfirmed,
    }
    if (retryAtMs !== undefined) out.retryAtMs = retryAtMs
    return out
  }

  /** Earliest future instant at which some lane may become usable again. */
  nextWakeAt(now: number): number | undefined {
    let best: number | undefined
    for (const e of this.#entries.values()) {
      const t = this.#retryAt(e, now)
      if (t !== undefined && t > now && (best === undefined || t < best)) best = t
    }
    return best
  }

  toJSON(): HealthSnapshot {
    const entries: HealthSnapshot['entries'] = {}
    for (const [k, e] of this.#entries) {
      entries[k] = {
        phase: e.phase, transientStreak: e.transientStreak, cooldownMs: e.cooldownMs,
        cooldownUntil: e.cooldownUntil, trialStreak: e.trialStreak, lockReason: e.lockReason,
        rateUntil: e.rateUntil, quotaUntil: Number.isFinite(e.quotaUntil) ? e.quotaUntil : -1,
        capacity: e.capacity, limit: e.limit, unconfirmed: e.unconfirmed, baselineTtft: e.baselineTtft,
        slowStreak: e.slowStreak, lastWaitMedian: e.lastWaitMedian, lastReason: e.lastReason,
      }
    }
    return { v: 1, entries }
  }

  static fromJSON(snapshot: HealthSnapshot, config: Partial<HealthConfig> = {}): HealthBoard {
    const board = new HealthBoard(config)
    for (const [k, raw] of Object.entries(snapshot.entries)) {
      // A trial in flight before the restart has no verdict: restart conservatively in half-open.
      board.#entries.set(k, {
        ...fresh(), ...raw, samples: [], trialInFlight: 0,
        quotaUntil: raw.quotaUntil === -1 ? Number.POSITIVE_INFINITY : raw.quotaUntil,
      })
    }
    return board
  }

  #entry(route: Route, accountRef: string | undefined): HealthEntry {
    const k = key(route, accountRef)
    let e = this.#entries.get(k)
    if (!e) { e = fresh(); this.#entries.set(k, e) }
    return e
  }

  /** Existing entries a management call reaches: one account, or every entry of the route. */
  #each(route: Route, accountRef: string | undefined): HealthEntry[] {
    if (accountRef !== undefined) { const e = this.#find(route, accountRef); return e ? [e] : [] }
    const all: HealthEntry[] = []
    for (const [k, e] of this.#entries) if (k.startsWith(route + '|')) all.push(e)
    return all
  }

  #find(route: Route, accountRef: string | undefined): HealthEntry | undefined {
    return this.#entries.get(key(route, accountRef)) ?? this.#entries.get(key(route, undefined))
  }

  #tick(e: HealthEntry, now: number): void {
    if (e.phase === 'cooldown' && now >= e.cooldownUntil) {
      e.phase = 'trial'; e.trialStreak = 0; e.trialInFlight = 0
      e.lastReason = 'cooldown over: one natural request may try the lane'
    }
  }

  #cool(e: HealthEntry, at: number, ms: number, retryAfterMs: number | undefined, why: string): void {
    e.phase = 'cooldown'; e.cooldownMs = ms; e.trialStreak = 0; e.trialInFlight = 0; e.transientStreak = 0
    e.cooldownUntil = at + Math.max(ms, retryAfterMs ?? 0)
    e.samples = []
    e.lastReason = `${why}: cooldown ${Math.round((e.cooldownUntil - at) / 1000)} s`
  }

  #retryAt(e: HealthEntry, now: number): number | undefined {
    let t: number | undefined
    const take = (x: number): void => { if (x > now && (t === undefined || x > t)) t = x }
    if (e.phase === 'cooldown') take(e.cooldownUntil)
    take(e.rateUntil)
    if (Number.isFinite(e.quotaUntil)) take(e.quotaUntil)
    return t
  }

  #sample(e: HealthEntry, o: Observation): void {
    if (e.capacity === null) return
    e.samples.push({ ttft: o.firstChunkMs ?? null, saturated: o.saturated === true, wait: o.queueWaitMs ?? null })
    if (e.samples.length < this.config.sampleSize) return
    const window = e.samples
    e.samples = []
    const ttft = median(window.flatMap(s => s.ttft === null ? [] : [s.ttft]))
    const wait = median(window.flatMap(s => s.wait === null ? [] : [s.wait]))
    const saturated = window.filter(s => s.saturated).length * 2 > window.length
    if (ttft !== null) {
      if (e.baselineTtft === null || (!saturated && ttft < e.baselineTtft)) e.baselineTtft = ttft
      if (ttft > this.config.slowFactor * e.baselineTtft) e.slowStreak += 1
      else e.slowStreak = 0
    }
    if (e.slowStreak >= this.config.slowWindows) {
      e.capacity = Math.max(1, Math.floor(e.capacity / 2))
      e.slowStreak = 0
      e.lastReason = 'first useful chunk slowed for 2 windows: capacity halved'
    } else if (saturated && e.slowStreak === 0 && (wait === null || e.lastWaitMedian === null || wait <= e.lastWaitMedian)) {
      const next = e.capacity + 1
      e.capacity = e.limit === null ? next : Math.min(e.limit, next)
      e.lastReason = `saturated with backlog and healthy: capacity → ${e.capacity}`
    }
    if (wait !== null) e.lastWaitMedian = wait
  }
}
