/** Flash 1214 · R3 T5 dispatch core: one selection rule, one fair queue.
 *
 * `choose()` is pure: same work, lanes, clock and options → same Decision. It
 * filters first (hard gates), then compares in explainable stages; it never
 * collapses cost, latency and reliability into one score:
 *
 *   work gates   snapshot 1214 · ready · conflict keys · task parallelism
 *   lane gates   fixed route · allowed · quote eligible & fresh · capabilities ·
 *                not locked · bounded cost · paid only with the owner's grant
 *   availability cooldown · quota window · rate · busy · free slot (half-open = 1)
 *   tiers        included subscription before paid; paid only past the net-benefit
 *                gate (avoid a stall, hold a deadline, or save ≥ paidMinGainMs)
 *   stages       hot session stays → mode (speed/stable/share/deadline) → cash →
 *                scarce window share → protected reserve → list consumption
 *                (cold-cache loss) → cache hit → use-it-or-lose-it → preference
 *
 * `Dispatcher` owns the bounded fair queue and the in-flight leases it grants.
 * It never reserves money: the caller's invoke wrapper authorizes, reserves and
 * meters each real send (T4). Queued work holds no paid reservation.
 *
 * ── Usage: queue and capacity API ─────────────────────────────────────────
 * ```ts
 * import { Dispatcher } from './dispatch.ts'
 * import { HealthBoard } from './health.ts'
 * import { transfer } from './transfer.ts'
 *
 * const health = new HealthBoard()
 * health.configure('go', { limit: 40 })            // documented/account hard cap
 * health.configure('ollama', { limit: null })      // unknown: starts at 1, grows on evidence
 * const dispatcher = new Dispatcher({ health, timers: globalThis, onWake: drain })
 *
 * // lanes(): capacity/quote/readiness from meters + ledger. Report inFlight from
 * // sources OUTSIDE this dispatcher only (its own leases are added internally).
 * function drain(): void {
 *   const now = Date.now()
 *   const { assigned } = dispatcher.pump(lanes(), now, {
 *     choose: w => ({ paidAllowed: grantedRoutes(w.taskId), sticky: hotRoute(w) }),
 *     childSlots: id => hostFreeChildren(id), needsChild: w => w.needs.includes('child'),
 *   })
 *   for (const lease of assigned) void run(lease)
 * }
 *
 * const r = dispatcher.submit(work, { interactive: true, signal })
 * if (!r.accepted && r.reason === 'backpressure') keepUpstream(work)   // never dropped
 * drain()
 *
 * async function run(lease: Lease): Promise<void> {
 *   const leases = [lease]
 *   try {
 *     for await (const chunk of transfer({
 *       first: lease.route,
 *       invoke: (route, signal) => guardedInvoke(lease.work, route, signal), // T2/T4 wrapper
 *       fallback: failed => {
 *         const next = dispatcher.transferLease(lease.id, lanes(), Date.now())
 *         if (next) leases.push(next)
 *         return next?.route
 *       },
 *       observe: (route, o) => { const l = leases.find(x => x.route === route); if (l) dispatcher.observe(l.id, o) },
 *       signal,
 *     })) emit(chunk)
 *   } finally {
 *     for (const l of leases) dispatcher.release(l.id)   // slot back, queue wakes
 *   }
 * }
 *
 * // single decision without the queue (lanes must already include in-flight):
 * const d = choose(work, lanes().map(l => health.project(l, Date.now())), Date.now(), { paidAllowed: [] })
 * ```
 */
import { ROUTES } from './contracts.ts'
import type { Decision, Lane, Route, Work } from './contracts.ts'
import type { HealthBoard, Observation } from './health.ts'

// ───────────────────────────── options & results ─────────────────────────────

/** Balanced-share state (mode `share`): kept across delegations within a period. */
export type ShareState = {
  /** Target ratios (any scale); a route without a positive target takes no share. */
  target: Partial<Record<Route, number>>
  /** This period's list consumption divided by each plan's total. */
  normalized: Partial<Record<Route, number>>
}

export type ChooseOptions = {
  /** Paid routes the task owner approved a cap for (T4 still reserves per send). Default none. */
  paidAllowed?: readonly Route[]
  /** Route holding this work's hot session. */
  sticky?: Route
  /** Wait at most this long for a busy hot route when its release is known. Default 10 s. */
  stickyWaitMs?: number
  /** Estimated ms until a busy lane frees a slot for this work (null = unknown). */
  waitEstimateMs?: Partial<Record<Route, number | null>>
  /** Estimated ms to deliver once started (recent same-kind window; null = unknown). */
  runEstimateMs?: Partial<Record<Route, number | null>>
  /** Paying now must save at least this much time (unless it avoids a stall or holds a deadline). Default 15 min. */
  paidMinGainMs?: number
  share?: ShareState
  /** Final tie-break order. Default go → ollama → official. */
  preference?: readonly Route[]
  /** Capabilities per route, checked against `work.needs`; omitted = trust quote eligibility. */
  capabilities?: Partial<Record<Route, readonly string[]>>
  /** Requests of this task already in flight (for `intent.parallelism`). */
  taskInFlight?: number
  /** Conflict keys held by running work. */
  busyKeys?: Iterable<string>
  /** Recent reliability 0–1 for same-kind tool work (mode `stable`). */
  reliability?: Partial<Record<Route, number | null>>
  /** Routes whose remaining quota the user wants kept in reserve: used last within a tier. */
  protect?: readonly Route[]
  /** Next window reset per route: a new session prefers the subscription that expires unused first. */
  resetAtMs?: Partial<Record<Route, number | null>>
}

export type LaneVerdict = {
  lane: Lane
  /** Passed every gate that does not depend on time or slots. */
  eligible: boolean
  /** Can start now. */
  available: boolean
  paid: boolean
  free: number
  why: string
  readyAtMs?: number
}

export type Choice = { decision: Decision; lane?: Lane; verdicts: readonly LaneVerdict[] }

const MINUTE = 60_000
const DEFAULT_PAID_MIN_GAIN_MS = 15 * MINUTE
const DEFAULT_STICKY_WAIT_MS = 10_000

// ───────────────────────────── helpers ─────────────────────────────

export function laneKey(l: Pick<Lane, 'route' | 'accountRef'>): string {
  return l.route + '|' + l.accountRef
}

export function freeSlots(l: Lane): number {
  return Math.max(0, Math.floor(l.capacity) - l.inFlight - l.pendingSlots)
}

function isPaid(l: Lane): boolean {
  return l.quote.cash !== null && l.quote.cash.micro > 0n
}

export function fmtMs(ms: number): string {
  if (!Number.isFinite(ms)) return 'unknown'
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`
  if (ms < MINUTE) return `${Math.round(ms / 1000)}s`
  if (ms < 60 * MINUTE) return `${Math.round(ms / MINUTE)}m`
  return `${(ms / (60 * MINUTE)).toFixed(1)}h`
}

const SEVERITY: Record<Lane['state'], number> = { healthy: 0, busy: 1, trial: 2, cooldown: 3, locked: 4 }

/** One account counts once: duplicates (e.g. two Host windows) never add capacity. */
export function mergeLanes(lanes: readonly Lane[]): Lane[] {
  const groups = new Map<string, Lane[]>()
  for (const l of lanes) {
    const k = laneKey(l)
    const g = groups.get(k)
    if (g) g.push(l)
    else groups.set(k, [l])
  }
  const out: Lane[] = []
  for (const g of groups.values()) {
    const first = g[0]!
    if (g.length === 1) { out.push(first); continue }
    let state: Lane['state'] = first.state
    let retryAtMs: number | undefined
    for (const l of g) {
      if (SEVERITY[l.state] > SEVERITY[state]) state = l.state
      if (l.retryAtMs !== undefined) retryAtMs = retryAtMs === undefined ? l.retryAtMs : Math.max(retryAtMs, l.retryAtMs)
    }
    const merged: Lane = {
      ...first,
      quote: { ...first.quote, eligible: g.every(l => l.quote.eligible), expiresAtMs: Math.min(...g.map(l => l.quote.expiresAtMs)) },
      state,
      capacity: Math.min(...g.map(l => l.capacity)),
      inFlight: g.reduce((s, l) => s + l.inFlight, 0),
      pendingSlots: g.reduce((s, l) => s + l.pendingSlots, 0),
      rateReady: g.every(l => l.rateReady),
      quotaReady: g.every(l => l.quotaReady),
    }
    if (retryAtMs !== undefined) merged.retryAtMs = retryAtMs
    else delete merged.retryAtMs
    out.push(merged)
  }
  return out
}

function pinnedRoute(w: Work): Route | undefined {
  return w.intent.mode === 'fixed' || w.intent.fixed !== undefined ? w.intent.fixed : undefined
}

// ───────────────────────────── gates ─────────────────────────────

/** Gate one lane for one work. Exported for explanations and tests. */
export function assessLane(work: Work, lane: Lane, now: number, o: ChooseOptions = {}): LaneVerdict {
  const r = lane.route
  const free = freeSlots(lane)
  const paid = isPaid(lane)
  const no = (why: string): LaneVerdict => ({ lane, eligible: false, available: false, paid, free, why })
  const pin = pinnedRoute(work)
  if (pin !== undefined && pin !== r) return no(`task is fixed to ${pin}`)
  if (!work.allowed.includes(r)) return no('route not allowed for this work')
  if (lane.quote.route !== r) return no('quote belongs to another route')
  if (!lane.quote.eligible) return no(`not eligible: ${lane.quote.reason || 'refused by meter'}`)
  if (!(now < lane.quote.expiresAtMs)) return no('quote expired')
  const caps = o.capabilities?.[r]
  if (caps !== undefined) {
    const missing = work.needs.find(n => !caps.includes(n))
    if (missing !== undefined) return no(`missing capability ${missing}`)
  }
  if (lane.state === 'locked') return no('locked: needs a manual change')
  const cash = lane.quote.cash
  if (cash === null) return no('extra cost has no upper bound')
  if (paid) {
    if (!(o.paidAllowed ?? []).includes(r)) return no('paid route not authorized for this task')
    if (lane.quote.reserve === null) return no('paid route without a reserve bound')
  }
  if (lane.capacity <= 0 && lane.inFlight + lane.pendingSlots === 0 && lane.state === 'healthy') {
    return no('no capacity on this lane')
  }
  const until = lane.retryAtMs !== undefined && lane.retryAtMs > now ? lane.retryAtMs : undefined
  const wait = (why: string): LaneVerdict => ({
    lane, eligible: true, available: false, paid, free, why, ...(until !== undefined ? { readyAtMs: until } : {}),
  })
  if (lane.state === 'cooldown') return wait('cooling down')
  if (!lane.quotaReady) return wait('quota window exhausted')
  if (!lane.rateReady) return wait('rate limited')
  const share = lane.quote.limitingWindowShare
  if (share !== null && share > 1) return wait('work does not fit the remaining window')
  if (lane.state === 'busy') return wait('busy')
  if (free <= 0) {
    return wait(lane.state === 'trial' ? 'half-open trial already running' : `full (${lane.inFlight + lane.pendingSlots}/${lane.capacity})`)
  }
  return { lane, eligible: true, available: true, paid, free, why: lane.state === 'trial' ? 'half-open trial' : 'free' }
}

// ───────────────────────────── ranking ─────────────────────────────

type Stage = {
  label: string
  value: (v: LaneVerdict) => number | null
  dir: 'min' | 'max'
  tol?: (best: number) => number
}

function narrow(pool: LaneVerdict[], s: Stage, notes: string[]): LaneVerdict[] {
  if (pool.length < 2) return pool
  const vals = pool.map(v => s.value(v))
  const known = vals.filter((x): x is number => x !== null && Number.isFinite(x))
  if (known.length === 0) return pool
  const best = s.dir === 'min' ? Math.min(...known) : Math.max(...known)
  const tol = s.tol ? s.tol(best) : 0
  const keep = pool.filter((_, i) => {
    const x = vals[i]
    if (x === null || x === undefined || !Number.isFinite(x)) return false
    return s.dir === 'min' ? x <= best + tol : x >= best - tol
  })
  if (keep.length > 0 && keep.length < pool.length) notes.push(s.label)
  return keep.length > 0 ? keep : pool
}

const rel = (p: number, abs = 0) => (best: number): number => Math.max(abs, Math.abs(best) * p)

function sameCurrency(pool: readonly LaneVerdict[], pick: (l: Lane) => { currency: string } | null): boolean {
  const first = pick(pool[0]!.lane)?.currency
  return first !== undefined && pool.every(v => pick(v.lane)?.currency === first)
}

export function shareDeficit(r: Route, s: ShareState): number | null {
  const t = s.target[r]
  if (t === undefined || !(t > 0)) return null
  let tSum = 0
  let nSum = 0
  for (const route of ROUTES) {
    const tr = s.target[route]
    if (tr !== undefined && tr > 0) { tSum += tr; nSum += Math.max(0, s.normalized[route] ?? 0) }
  }
  const have = nSum > 0 ? Math.max(0, s.normalized[r] ?? 0) / nSum : 0
  return t / tSum - have
}

function rank(pool0: readonly LaneVerdict[], work: Work, now: number, o: ChooseOptions): { pick: LaneVerdict; notes: string[] } {
  const notes: string[] = []
  if (o.sticky !== undefined) {
    const hot = pool0.find(v => v.lane.route === o.sticky)
    if (hot) return { pick: hot, notes: ['keeps the hot session'] }
  }
  let pool = [...pool0]
  const run = (v: LaneVerdict): number | null => o.runEstimateMs?.[v.lane.route] ?? null
  const deadline = work.intent.deadlineMs
  switch (work.intent.mode) {
    case 'speed':
      pool = narrow(pool, { label: 'earliest delivery', value: run, dir: 'min', tol: rel(0.05) }, notes)
      break
    case 'stable':
      pool = narrow(pool, { label: 'healthy over half-open', value: v => (v.lane.state === 'healthy' ? 0 : 1), dir: 'min' }, notes)
      pool = narrow(pool, { label: 'more reliable recently', value: v => o.reliability?.[v.lane.route] ?? null, dir: 'max', tol: () => 0.02 }, notes)
      break
    case 'share':
      if (o.share) {
        const s = o.share
        pool = narrow(pool, { label: 'largest share gap', value: v => shareDeficit(v.lane.route, s), dir: 'max', tol: () => 1e-9 }, notes)
      }
      break
    default:
      break
  }
  if (deadline !== undefined) {
    pool = narrow(pool, {
      label: 'meets the deadline',
      value: v => { const t = run(v); return t === null ? null : now + t <= deadline ? 0 : 1 },
      dir: 'min',
    }, notes)
  }
  if (pool.length > 1 && pool.every(v => v.paid) && sameCurrency(pool, l => l.quote.cash)) {
    pool = narrow(pool, { label: 'less new cash', value: v => Number(v.lane.quote.cash!.micro), dir: 'min' }, notes)
  }
  pool = narrow(pool, { label: 'less of the scarcest window', value: v => v.lane.quote.limitingWindowShare, dir: 'min', tol: rel(0.05, 0.001) }, notes)
  if (o.protect !== undefined && o.protect.length > 0) {
    const p = o.protect
    pool = narrow(pool, { label: 'keeps the protected reserve', value: v => (p.includes(v.lane.route) ? 1 : 0), dir: 'min' }, notes)
  }
  if (pool.length > 1 && sameCurrency(pool, l => l.quote.list)) {
    pool = narrow(pool, { label: 'lower list consumption', value: v => (v.lane.quote.list === null ? null : Number(v.lane.quote.list.micro)), dir: 'min', tol: rel(0.02) }, notes)
  }
  pool = narrow(pool, { label: 'warmer cache', value: v => work.cacheHitEstimate[v.lane.route] ?? null, dir: 'max', tol: () => 0.02 }, notes)
  if (o.sticky === undefined) {
    pool = narrow(pool, { label: 'subscription that expires unused first', value: v => o.resetAtMs?.[v.lane.route] ?? null, dir: 'min' }, notes)
  }
  const pref = o.preference ?? ROUTES
  const order = (r: Route): number => { const i = pref.indexOf(r); return i < 0 ? pref.length + ROUTES.indexOf(r) : i }
  pool.sort((a, b) => order(a.lane.route) - order(b.lane.route) || b.free - a.free || (a.lane.accountRef < b.lane.accountRef ? -1 : a.lane.accountRef > b.lane.accountRef ? 1 : 0))
  if (pool0.length > 1 && notes.length === 0) notes.push('preference order')
  return { pick: pool[0]!, notes }
}

// ───────────────────────────── choose ─────────────────────────────

function waitOf(v: LaneVerdict, now: number, o: ChooseOptions): number | null {
  const est = o.waitEstimateMs?.[v.lane.route]
  if (typeof est === 'number' && Number.isFinite(est)) return Math.max(0, est)
  return v.readyAtMs !== undefined ? Math.max(0, v.readyAtMs - now) : null
}

function summary(vs: readonly LaneVerdict[]): string {
  return vs.map(v => `${v.lane.route}${vs.filter(x => x.lane.route === v.lane.route).length > 1 ? '/' + v.lane.accountRef : ''}: ${v.why}`).join('; ')
}

function suggestion(vs: readonly LaneVerdict[]): string {
  const s = vs.filter(v => !v.eligible && v.why === 'paid route not authorized for this task' && v.free > 0)
  return s.length === 0 ? '' : ` — suggestion: ${s.map(v => v.lane.route).join('/')} has free capacity if the owner approves a cap for this task`
}

/** Full decision with the lane and every verdict (for the queue, UI and tests). */
export function chooseLane(work: Work, lanes: readonly Lane[], now: number, o: ChooseOptions = {}): Choice {
  const verdicts = mergeLanes(lanes).map(l => assessLane(work, l, now, o))
  const out = (decision: Decision, lane?: Lane): Choice => (lane ? { decision, lane, verdicts } : { decision, verdicts })
  const queue = (reason: string, retryAtMs?: number): Choice =>
    out(retryAtMs !== undefined && Number.isFinite(retryAtMs) ? { kind: 'queue', reason, retryAtMs } : { kind: 'queue', reason })

  if (work.snapshot !== '1214') return out({ kind: 'blocked', reason: 'model snapshot is not Flash 1214' })
  if (work.intent.mode === 'fixed' && work.intent.fixed === undefined) return out({ kind: 'blocked', reason: 'fixed mode without a route' })
  if (!work.ready) return queue('not ready: waiting for dependencies')
  if (o.busyKeys !== undefined) {
    const busy = o.busyKeys instanceof Set ? (o.busyKeys as ReadonlySet<string>) : new Set(o.busyKeys)
    const k = work.conflictKeys.find(x => busy.has(x))
    if (k !== undefined) return queue(`conflict key "${k}" is held by running work`)
  }
  const cap = work.intent.parallelism
  if (cap !== undefined && (o.taskInFlight ?? 0) >= Math.max(1, Math.floor(cap))) {
    return queue(`task parallelism ${Math.max(1, Math.floor(cap))} reached`)
  }

  const eligible = verdicts.filter(v => v.eligible)
  if (eligible.length === 0) {
    const pin = pinnedRoute(work)
    const head = pin !== undefined ? `fixed to ${pin}, no substitution` : 'no eligible route'
    return out({ kind: 'blocked', reason: `${head}: ${summary(verdicts)}${suggestion(verdicts)}` })
  }

  // A busy hot route with a known, short release: wait for it instead of a cold start.
  if (o.sticky !== undefined) {
    const hot = eligible.find(v => v.lane.route === o.sticky)
    const limit = o.stickyWaitMs ?? DEFAULT_STICKY_WAIT_MS
    if (hot && !hot.available && !hot.paid) {
      const w = waitOf(hot, now, o)
      if (w !== null && w <= limit) return queue(`keeps the hot session on ${hot.lane.route}: frees in ~${fmtMs(w)}`, now + w)
    }
  }

  const available = eligible.filter(v => v.available)
  const included = available.filter(v => !v.paid)
  const paidNow = available.filter(v => v.paid)
  const dispatch = (v: LaneVerdict, notes: readonly string[], extra = ''): Choice => {
    const others = verdicts.filter(x => x !== v)
    const why = [v.why === 'free' ? '' : v.why, notes.length > 0 ? 'chosen for ' + notes.join(', ') : '', extra]
      .filter(s => s !== '').join('; ')
    const ctx = others.length > 0 ? ` | ${summary(others)}` : ''
    return out({ kind: 'dispatch', route: v.lane.route, reason: `${v.lane.route}${v.paid ? ' (paid)' : ''}${why ? ': ' + why : ''}${ctx}` }, v.lane)
  }
  const runOf = (vs: readonly LaneVerdict[]): number | null => {
    const xs = vs.map(v => o.runEstimateMs?.[v.lane.route]).filter((x): x is number => typeof x === 'number' && Number.isFinite(x))
    return xs.length === 0 ? null : Math.min(...xs)
  }
  const deadline = work.intent.deadlineMs

  if (included.length > 0) {
    const { pick, notes } = rank(included, work, now, o)
    if (paidNow.length > 0 && deadline !== undefined) {
      const ri = runOf([pick])
      const rp = runOf(paidNow)
      if (ri !== null && rp !== null && now + ri > deadline && now + rp <= deadline) {
        const { sticky: _hot, ...noSticky } = o
        const p = rank(paidNow, work, now, noSticky)
        return dispatch(p.pick, p.notes, `holds the deadline (subscription ~${fmtMs(ri)}, paid ~${fmtMs(rp)})`)
      }
    }
    return dispatch(pick, notes)
  }

  if (paidNow.length > 0) {
    const later = eligible.filter(v => !v.paid)
    const p = rank(paidNow, work, now, o)
    if (later.length === 0) return dispatch(p.pick, p.notes, 'no subscription lane can take this work: paying avoids a stall')
    const waits = later.map(v => waitOf(v, now, o)).filter((x): x is number => x !== null)
    if (waits.length === 0) {
      return queue(`subscription lanes busy with no release estimate: waiting instead of paying | ${summary(later)}`)
    }
    const wait = Math.min(...waits)
    const ri = runOf(later) ?? 0
    const rp = runOf(paidNow) ?? 0
    const gain = wait + ri - rp
    if (deadline !== undefined && now + wait + ri > deadline && now + rp <= deadline) {
      return dispatch(p.pick, p.notes, `subscription would miss the deadline by ~${fmtMs(now + wait + ri - deadline)}`)
    }
    const minGain = o.paidMinGainMs ?? DEFAULT_PAID_MIN_GAIN_MS
    if (gain >= minGain) return dispatch(p.pick, p.notes, `paying now saves ~${fmtMs(gain)}`)
    return queue(`subscription frees in ~${fmtMs(wait)}; paying would save only ~${fmtMs(Math.max(0, gain))} | ${summary(later)}`, now + wait)
  }

  const times = eligible.map(v => waitOf(v, now, o)).filter((x): x is number => x !== null).map(w => now + w)
  const retryAt = times.length > 0 ? Math.min(...times) : undefined
  return queue(`all eligible lanes busy: ${summary(eligible)}${suggestion(verdicts)}`, retryAt)
}

/** Plan T5 output: `choose(work, lanes, now) → Decision`. Pure. */
export function choose(work: Work, lanes: readonly Lane[], now: number, options?: ChooseOptions): Decision {
  return chooseLane(work, lanes, now, options).decision
}

/** `min(ready independent work, user limit − running, eligible free slots[, host child slots])`. */
export function newDispatchUpperBound(x: {
  readyIndependent: number; freeSlots: number; userLimit?: number; running?: number; childSlots?: number
}): number {
  let n = Math.min(x.readyIndependent, x.freeSlots)
  if (x.userLimit !== undefined) n = Math.min(n, x.userLimit - (x.running ?? 0))
  if (x.childSlots !== undefined) n = Math.min(n, x.childSlots)
  return Math.max(0, Math.floor(n))
}

// ───────────────────────────── share ledger ─────────────────────────────

/** Balanced-share memory for one project/account set/policy period. Never creates requests. */
export class ShareLedger {
  #target: Partial<Record<Route, number>>
  #normalized: Partial<Record<Route, number>> = {}
  #periodEndMs: number | undefined

  constructor(target: Partial<Record<Route, number>>, periodEndMs?: number) {
    this.#target = { ...target }
    this.#periodEndMs = periodEndMs
  }

  /** Add one settled attempt: list consumption over the plan's total for the period. */
  record(route: Route, listConsumption: number, planTotal: number): void {
    if (!(planTotal > 0) || !(listConsumption >= 0) || !Number.isFinite(listConsumption)) return
    this.#normalized[route] = (this.#normalized[route] ?? 0) + listConsumption / planTotal
  }

  setTarget(target: Partial<Record<Route, number>>): void { this.#target = { ...target } }

  /** New period: end at the earliest next monthly reset of the participating routes. */
  startPeriod(periodEndMs: number): void { this.#normalized = {}; this.#periodEndMs = periodEndMs }

  view(now: number): ShareState {
    if (this.#periodEndMs !== undefined && now >= this.#periodEndMs) { this.#normalized = {}; this.#periodEndMs = undefined }
    return { target: { ...this.#target }, normalized: { ...this.#normalized } }
  }

  toJSON(): { target: Partial<Record<Route, number>>; normalized: Partial<Record<Route, number>>; periodEndMs: number | null } {
    return { target: { ...this.#target }, normalized: { ...this.#normalized }, periodEndMs: this.#periodEndMs ?? null }
  }

  static fromJSON(j: { target: Partial<Record<Route, number>>; normalized: Partial<Record<Route, number>>; periodEndMs: number | null }): ShareLedger {
    const s = new ShareLedger(j.target, j.periodEndMs ?? undefined)
    s.#normalized = { ...j.normalized }
    return s
  }
}

// ───────────────────────────── queue ─────────────────────────────

export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export type DispatcherOptions = {
  /** Per-Host bound; a full queue answers backpressure, it never drops. Default 256. */
  maxQueued?: number
  /** Rounds after which a waiting entry is promoted to the interactive class. Default 2. */
  agingRounds?: number
  health?: HealthBoard
  /** With `onWake`: one timer at the nearest due point (cooldown, Retry-After, reset). */
  timers?: Timers
  onWake?: () => void
}

export type SubmitOptions = { interactive?: boolean; now?: number; signal?: AbortSignal }

export type SubmitResult =
  | { accepted: true; queued: number }
  | { accepted: false; reason: 'backpressure' | 'duplicate' | 'stale-generation' | 'cancelled' }

export type PumpContext = {
  choose?: ChooseOptions | ((work: Work) => ChooseOptions)
  /** Remaining host child-execution slots (rc.2 maxActiveSubagents) per task tree. */
  childSlots?: number | ((taskId: string) => number)
  /** Whether starting this work needs a new child execution line. */
  needsChild?: (work: Work) => boolean
}

export type Lease = {
  readonly id: number
  readonly work: Work
  readonly route: Route
  readonly accountRef: string
  readonly reason: string
  readonly trial: boolean
  readonly startedAt: number
  readonly queuedMs: number
  /** The lane was left full with work still waiting (capacity growth evidence). */
  readonly saturated: boolean
  /** Routes already used by this step (a step never gets a third). */
  readonly tried: readonly Route[]
}

export type Waiting = { work: Work; decision: Decision; rounds: number; enqueuedAt: number }

export type PumpResult = {
  assigned: Lease[]
  waiting: Waiting[]
  nextWakeAt?: number
}

type QueueEntry = {
  id: string
  work: Work
  seq: number
  enqueuedAt: number
  interactive: boolean
  rounds: number
  last: Decision
  detach?: () => void
}

type MutableLease = { -readonly [K in keyof Lease]: Lease[K] }

function workId(w: Pick<Work, 'taskId' | 'generation' | 'stepId'>): string {
  return `${w.taskId}#${w.generation}#${w.stepId}`
}

export class Dispatcher {
  readonly #max: number
  readonly #aging: number
  readonly #health: HealthBoard | undefined
  readonly #timers: Timers | undefined
  readonly #onWake: (() => void) | undefined
  #queue: QueueEntry[] = []
  readonly #leases = new Map<number, MutableLease>()
  readonly #generation = new Map<string, number>()
  readonly #handedOver = new Set<number>()
  /** Leases holding a half-open token not yet returned by an observation or release. */
  readonly #trialTokens = new Set<number>()
  #seq = 0
  #leaseSeq = 0
  #cursor = 0
  #timer: unknown
  #timerArmed = false
  #soon = false

  constructor(o: DispatcherOptions = {}) {
    this.#max = Math.max(1, Math.floor(o.maxQueued ?? 256))
    this.#aging = Math.max(1, Math.floor(o.agingRounds ?? 2))
    this.#health = o.health
    this.#timers = o.timers
    this.#onWake = o.onWake
  }

  get size(): number { return this.#queue.length }
  get running(): number { return this.#leases.size }
  leases(): readonly Lease[] { return [...this.#leases.values()] }

  /** Queue one ready-or-pending work item. A full queue returns backpressure; nothing is dropped. */
  submit(work: Work, opts: SubmitOptions = {}): SubmitResult {
    if (opts.signal?.aborted) return { accepted: false, reason: 'cancelled' }
    const gen = this.#generation.get(work.taskId)
    if (gen !== undefined && work.generation < gen) return { accepted: false, reason: 'stale-generation' }
    const id = workId(work)
    if (this.#queue.some(e => e.id === id) || [...this.#leases.values()].some(l => workId(l.work) === id)) {
      return { accepted: false, reason: 'duplicate' }
    }
    if (this.#queue.length >= this.#max) return { accepted: false, reason: 'backpressure' }
    this.#generation.set(work.taskId, Math.max(gen ?? work.generation, work.generation))
    const entry: QueueEntry = {
      id, work, seq: this.#seq++, enqueuedAt: opts.now ?? Date.now(), interactive: opts.interactive === true,
      rounds: 0, last: { kind: 'queue', reason: 'queued' },
    }
    const signal = opts.signal
    if (signal) {
      const onAbort = (): void => { this.#remove(entry) }
      signal.addEventListener('abort', onAbort, { once: true })
      entry.detach = () => signal.removeEventListener('abort', onAbort)
    }
    this.#queue.push(entry)
    this.#wakeSoon()
    return { accepted: true, queued: this.#queue.length }
  }

  /** Replace a queued item (readiness, intent, grant changed); wakes the queue. */
  update(work: Work): boolean {
    const e = this.#queue.find(x => x.id === workId(work))
    if (!e) return false
    e.work = work
    this.#wakeSoon()
    return true
  }

  /** Remove queued items of a task (optionally one step): zero sends. Returns the count. */
  cancel(taskId: string, stepId?: string): number {
    const hit = this.#queue.filter(e => e.work.taskId === taskId && (stepId === undefined || e.work.stepId === stepId))
    for (const e of hit) this.#remove(e)
    return hit.length
  }

  /** Health feedback for one lease's attempt (wire `transfer({ observe })` here). Returns the half-open token once. */
  observe(leaseId: number, observation: Omit<Observation, 'accountRef' | 'trial'>): boolean {
    const l = this.#leases.get(leaseId)
    if (!l) return false
    this.#health?.observe(l.route, {
      saturated: l.saturated, queueWaitMs: l.queuedMs, ...observation, accountRef: l.accountRef, trial: l.trial,
    })
    this.#trialTokens.delete(leaseId)
    return true
  }

  /** Release a lease's slot (attempt ended); optional health feedback; wakes the queue.
   * An unobserved half-open token (e.g. the send was refused before going out) is returned here. */
  release(leaseId: number, observation?: Omit<Observation, 'accountRef' | 'trial'>): boolean {
    const l = this.#leases.get(leaseId)
    if (!l) return false
    if (observation) this.observe(leaseId, observation)
    if (this.#trialTokens.delete(leaseId)) this.#health?.undispatched(l.route, l.accountRef)
    this.#leases.delete(leaseId)
    this.#handedOver.delete(leaseId)
    this.#wakeSoon()
    return true
  }

  /** One safe handover for a running step: same work, another route, never a third. */
  transferLease(leaseId: number, lanes: readonly Lane[], now: number, ctx: PumpContext = {}): Lease | undefined {
    const l = this.#leases.get(leaseId)
    if (!l) return undefined
    // A step gets at most two sends: a handover lease never hands over again,
    // and one lease hands over at most once.
    if (l.tried.length > 0 || this.#handedOver.has(leaseId)) return undefined
    const tried = new Set<Route>([l.route])
    const sim = this.#simulate(lanes, now).filter(x => !tried.has(x.route))
    const opts = { ...this.#opts(ctx, l.work) }
    delete opts.busyKeys
    delete opts.taskInFlight
    delete opts.sticky
    const choice = chooseLane(l.work, sim, now, opts)
    if (choice.decision.kind !== 'dispatch' || !choice.lane) return undefined
    const lane = choice.lane
    const trial = lane.state === 'trial'
    const next: MutableLease = {
      id: ++this.#leaseSeq, work: l.work, route: lane.route, accountRef: lane.accountRef,
      reason: 'handover: ' + choice.decision.reason, trial, startedAt: now, queuedMs: 0, saturated: false,
      tried: [...tried],
    }
    this.#leases.set(next.id, next)
    if (trial && this.#health) { this.#health.dispatched(lane.route, lane.accountRef, now); this.#trialTokens.add(next.id) }
    this.#handedOver.add(leaseId)
    return next
  }

  /** One fair scheduling round over the queue. */
  pump(lanes: readonly Lane[], now: number, ctx: PumpContext = {}): PumpResult {
    const sim = this.#simulate(lanes, now)
    const simByKey = new Map(sim.map(l => [laneKey(l), l]))
    const busy = new Set<string>()
    const running = new Map<string, number>()
    for (const l of this.#leases.values()) {
      for (const k of l.work.conflictKeys) busy.add(k)
      running.set(l.work.taskId, (running.get(l.work.taskId) ?? 0) + 1)
    }
    const childUsed = new Map<string, number>()
    const entries = [...this.#queue].sort((a, b) => a.seq - b.seq)

    const info = new Map<QueueEntry, { cls: 0 | 1; restricted: Route | undefined }>()
    const demand = new Map<Route, number>()
    for (const e of entries) {
      const opts = this.#opts(ctx, e.work)
      const routes = new Set(sim.filter(l => assessLane(e.work, l, now, opts).eligible).map(l => l.route))
      const restricted = routes.size === 1 ? [...routes][0] : undefined
      const cls: 0 | 1 = e.interactive || e.rounds >= this.#aging ? 0 : 1
      info.set(e, { cls, restricted })
      if (restricted !== undefined && e.work.ready) demand.set(restricted, (demand.get(restricted) ?? 0) + 1)
    }

    const roots: string[] = []
    for (const e of entries) if (!roots.includes(e.work.taskId)) roots.push(e.work.taskId)
    if (roots.length > 0) {
      const k = this.#cursor % roots.length
      roots.push(...roots.splice(0, k))
    }

    const assigned: MutableLease[] = []
    const done = new Set<QueueEntry>()
    for (const cls of [0, 1] as const) {
      for (const restrictedPass of [true, false]) {
        const perRoot = new Map<string, QueueEntry[]>()
        for (const e of entries) {
          const i = info.get(e)!
          if (i.cls !== cls || (i.restricted !== undefined) !== restrictedPass) continue
          const list = perRoot.get(e.work.taskId)
          if (list) list.push(e)
          else perRoot.set(e.work.taskId, [e])
        }
        let progressed = true
        while (progressed) {
          progressed = false
          for (const root of roots) {
            const e = perRoot.get(root)?.shift()
            if (!e) continue
            progressed = true
            const i = info.get(e)!
            if (i.restricted !== undefined && e.work.ready) demand.set(i.restricted, Math.max(0, (demand.get(i.restricted) ?? 1) - 1))
            const lease = this.#try(e, i.restricted, sim, simByKey, now, ctx, busy, running, childUsed, demand)
            if (lease) { assigned.push(lease); done.add(e) }
          }
        }
      }
    }

    for (const e of done) this.#remove(e, false)
    for (const e of this.#queue) e.rounds += 1
    this.#cursor += 1
    const waiting: Waiting[] = this.#queue.map(e => ({ work: e.work, decision: e.last, rounds: e.rounds, enqueuedAt: e.enqueuedAt }))
    for (const l of assigned) {
      const lane = simByKey.get(laneKey(l))
      l.saturated = lane !== undefined && freeSlots(lane) === 0 && waiting.length > 0
    }
    const nextWakeAt = this.#nextWake(sim, now)
    this.#arm(nextWakeAt, now)
    return { assigned, waiting, ...(nextWakeAt !== undefined ? { nextWakeAt } : {}) }
  }

  /** Nearest instant a lane, cooldown or queued reason may change (no new input needed). */
  nextWakeAt(lanes: readonly Lane[], now: number): number | undefined {
    return this.#nextWake(this.#simulate(lanes, now), now)
  }

  /** Current queue in dispatch-reason form, for UI. */
  snapshot(): { queued: Waiting[]; running: readonly Lease[] } {
    return {
      queued: this.#queue.map(e => ({ work: e.work, decision: e.last, rounds: e.rounds, enqueuedAt: e.enqueuedAt })),
      running: this.leases(),
    }
  }

  #try(
    e: QueueEntry, restricted: Route | undefined, sim: Lane[], simByKey: Map<string, Lane>, now: number,
    ctx: PumpContext, busy: Set<string>, running: Map<string, number>, childUsed: Map<string, number>,
    demand: Map<Route, number>,
  ): MutableLease | undefined {
    const w = e.work
    const newest = this.#generation.get(w.taskId)
    if (newest !== undefined && w.generation < newest) {
      e.last = { kind: 'blocked', reason: `stale generation ${w.generation} < ${newest}` }
      return undefined
    }
    if (ctx.needsChild?.(w) === true) {
      const slots = typeof ctx.childSlots === 'function' ? ctx.childSlots(w.taskId) : ctx.childSlots ?? Number.POSITIVE_INFINITY
      if ((childUsed.get(w.taskId) ?? 0) >= slots) {
        e.last = { kind: 'queue', reason: `host child execution slots exhausted (${slots})` }
        return undefined
      }
    }
    const opts: ChooseOptions = { ...this.#opts(ctx, w), taskInFlight: running.get(w.taskId) ?? 0, busyKeys: busy }
    let choice = chooseLane(w, sim, now, opts)
    if (choice.decision.kind === 'dispatch' && choice.lane && restricted === undefined) {
      const lane = choice.lane
      const need = demand.get(lane.route) ?? 0
      if (need > 0 && freeSlots(lane) <= need && !isPaid(lane)) {
        const k = laneKey(lane)
        const alt = chooseLane(w, sim.filter(l => laneKey(l) !== k), now, opts)
        if (alt.decision.kind === 'dispatch' && alt.lane && !isPaid(alt.lane)) {
          choice = { ...alt, decision: { ...alt.decision, reason: `${alt.decision.reason} (left ${lane.route} to work only it can run)` } }
        }
      }
    }
    e.last = choice.decision
    if (choice.decision.kind !== 'dispatch' || !choice.lane) return undefined
    const lane = simByKey.get(laneKey(choice.lane))
    if (!lane) return undefined
    lane.inFlight += 1
    const trial = lane.state === 'trial'
    for (const k of w.conflictKeys) busy.add(k)
    running.set(w.taskId, (running.get(w.taskId) ?? 0) + 1)
    if (ctx.needsChild?.(w) === true) childUsed.set(w.taskId, (childUsed.get(w.taskId) ?? 0) + 1)
    const lease: MutableLease = {
      id: ++this.#leaseSeq, work: w, route: lane.route, accountRef: lane.accountRef, reason: choice.decision.reason,
      trial, startedAt: now, queuedMs: Math.max(0, now - e.enqueuedAt), saturated: false, tried: [],
    }
    this.#leases.set(lease.id, lease)
    if (trial && this.#health) { this.#health.dispatched(lane.route, lane.accountRef, now); this.#trialTokens.add(lease.id) }
    return lease
  }

  #opts(ctx: PumpContext, w: Work): ChooseOptions {
    return typeof ctx.choose === 'function' ? ctx.choose(w) : { ...(ctx.choose ?? {}) }
  }

  #simulate(lanes: readonly Lane[], now: number): Lane[] {
    return mergeLanes(lanes).map(l => {
      const p = this.#health ? this.#health.project(l, now) : l
      let mine = 0
      for (const x of this.#leases.values()) if (x.route === p.route && x.accountRef === p.accountRef) mine += 1
      return { ...p, inFlight: p.inFlight + mine }
    })
  }

  #nextWake(sim: readonly Lane[], now: number): number | undefined {
    let t: number | undefined
    const take = (x: number | undefined): void => { if (x !== undefined && x > now && (t === undefined || x < t)) t = x }
    for (const l of sim) take(l.retryAtMs)
    take(this.#health?.nextWakeAt(now))
    for (const e of this.#queue) take(e.last.kind === 'dispatch' ? undefined : e.last.retryAtMs)
    return t
  }

  #remove(e: QueueEntry, wake = true): void {
    const i = this.#queue.indexOf(e)
    if (i < 0) return
    this.#queue.splice(i, 1)
    e.detach?.()
    if (wake) this.#wakeSoon()
  }

  #arm(at: number | undefined, now: number): void {
    const t = this.#timers
    const f = this.#onWake
    if (!t || !f) return
    if (this.#timerArmed) { t.clearTimeout(this.#timer); this.#timerArmed = false }
    if (at === undefined) return
    this.#timerArmed = true
    this.#timer = t.setTimeout(() => { this.#timerArmed = false; f() }, Math.max(0, at - now))
  }

  #wakeSoon(): void {
    const t = this.#timers
    const f = this.#onWake
    if (!t || !f || this.#soon) return
    this.#soon = true
    t.setTimeout(() => { this.#soon = false; f() }, 0)
  }
}

/** One planning round for a batch (e.g. "100 wanted → 50 independent → 40 run, 10 queue"). */
export function plan(
  works: readonly Work[], lanes: readonly Lane[], now: number,
  ctx: PumpContext & { health?: HealthBoard; interactive?: (w: Work) => boolean } = {},
): { assigned: Lease[]; assignedByRoute: Record<Route, number>; queued: number; waiting: Waiting[]; rejected: number } {
  const d = new Dispatcher({ maxQueued: Math.max(256, works.length), ...(ctx.health ? { health: ctx.health } : {}) })
  let rejected = 0
  for (const w of works) if (!d.submit(w, { now, interactive: ctx.interactive?.(w) ?? false }).accepted) rejected += 1
  const r = d.pump(lanes, now, ctx)
  const assignedByRoute: Record<Route, number> = { go: 0, ollama: 0, official: 0 }
  for (const a of r.assigned) assignedByRoute[a.route] += 1
  return { assigned: r.assigned, assignedByRoute, queued: d.size, waiting: r.waiting, rejected }
}
