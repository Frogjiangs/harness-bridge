/** Flash 1214 · R3 T2/T4 send guard.
 *
 * Every managed send passes: admit() (bind + eligibility + grant + ledger hold) → wire() (one-time
 * re-check at the real send point) → finish(). Anything not positively known is denied.
 * A guard is built for exactly one rail: 'sim' permits only reach `sf-mock-*` providers and only
 * produce `simulated` receipts; 'real' permits never reach a mock and never accept sim grants.
 * Synchronous by design: admission, sends and revocations are ordered at one point. */
import { MODEL, ROUTES, SIM_PROVIDER, SMART_MODEL, SMART_PROVIDER } from './contracts.ts'
import type { Attempt, BoundStep, Currency, Grant, Money, Outcome, Quote, Route, TaskKey } from './contracts.ts'
import type { Tasks } from './task.ts'

export type Rail = 'real' | 'sim'

/** Money ledger (C's ledger-store adapted by the integrator). Only sends that may cost money reach it.
 * reserve must return exactly 'held' to admit; anything else (incl. a Promise or a throw) denies. */
export interface Ledger {
  reserve(a: Attempt, q: Quote): 'held' | 'denied'
  finish(id: string, result: Outcome, actual?: bigint): void
  revoke(k: TaskKey): void
  /** Optional: receives every grant change (issue / revoke / close) for its own cap bookkeeping. */
  grant?(g: Grant): void
}

export type DenyReason =
  | 'unbound' | 'not-managed' | 'route-unknown' | 'model-mismatch' | 'provider-unknown' | 'rail-mismatch'
  | 'attempt-reused' | 'stale' | 'fixed-route' | 'quote-mismatch' | 'quote-ineligible' | 'quote-expired'
  | 'cost-unknown' | 'reserve-unknown' | 'no-grant' | 'grant-ambiguous' | 'concurrency' | 'ledger-denied'

export type Permit = {
  readonly id: string; readonly taskId: string; readonly generation: number; readonly stepId: string
  readonly route: Route; readonly provider: string; readonly rail: Rail
  /** May create a money charge (ledger hold taken). */
  readonly paid: boolean
  readonly poolId: string | null; readonly grantVersion: number
}
export type Admission = { ok: true; permit: Permit } | { ok: false; reason: DenyReason }
/** 'real' = real money may have moved; 'simulated' = mock rail, never a payment; 'none' = no charge. */
export type Receipt = { id: string; route: Route; rail: Rail; outcome: Outcome; charge: 'real' | 'simulated' | 'none' }

export type SendRequest = {
  /** From tasks.step() with trusted host context; undefined = unbound/auxiliary → denied. */
  step: BoundStep | undefined
  /** Unique physical attempt id (a retry/transfer is a new id). */
  attemptId: string
  /** What the user's request selected. Only the logical smart route may be managed. */
  origin: { provider: string; model: string }
  route: Route; provider: string; model: string
  quote: Quote
}

const CURRENCIES: readonly Currency[] = ['CNY', 'USD']
const SIM_PREFIX = SIM_PROVIDER('go').slice(0, -'go'.length)
const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0
export function validMoney(m: unknown): m is Money {
  if (typeof m !== 'object' || m === null) return false
  const x = m as Record<string, unknown>
  return CURRENCIES.includes(x.currency as Currency) && typeof x.micro === 'bigint' && x.micro >= 0n
}
const freezeGrant = (g: Grant): Grant => Object.freeze({ ...g, allowed: Object.freeze([...g.allowed]), cap: Object.freeze({ ...g.cap }) })

/** Owner-issued grants for one rail. cap is the TOTAL for (taskId, poolId, currency) across
 * generations — re-approval replaces the total and bumps grantVersion; it never adds a new pack. */
export class Grants {
  readonly rail: Rail
  #byTask = new Map<string, Map<string, Grant>>()
  constructor(rail: Rail) {
    if (rail !== 'real' && rail !== 'sim') throw new TypeError('Grants: rail must be real|sim')
    this.rail = rail
  }
  get(taskId: string, poolId: string): Grant | undefined { return this.#byTask.get(taskId)?.get(poolId) }
  list(taskId: string): readonly Grant[] { return [...(this.#byTask.get(taskId)?.values() ?? [])] }
  /** Active grant covering route+currency; 'ambiguous' if more than one pool would match. */
  match(taskId: string, route: Route, currency: Currency): Grant | 'ambiguous' | undefined {
    let hit: Grant | undefined
    for (const g of this.list(taskId)) {
      if (g.state !== 'active' || g.cap.currency !== currency || !g.allowed.includes(route)) continue
      if (hit) return 'ambiguous'
      hit = g
    }
    return hit
  }
  issue(k: TaskKey, commandId: string, poolId: string, allowed: readonly Route[], cap: Money): Grant {
    if (!str(commandId) || !str(poolId) || !validMoney(cap) || cap.micro <= 0n) throw new TypeError('Grants.issue: bad grant')
    if (allowed.length === 0 || !allowed.every(r => ROUTES.includes(r))) throw new TypeError('Grants.issue: bad routes')
    const prev = this.get(k.taskId, poolId)
    if (prev && prev.cap.currency !== cap.currency) throw new TypeError('Grants.issue: pool currency is fixed')
    const g = freezeGrant({
      taskId: k.taskId, generation: k.generation, grantVersion: (prev?.grantVersion ?? 0) + 1,
      commandId, poolId, allowed: [...new Set(allowed)], cap, state: 'active',
    })
    this.#pool(k.taskId).set(poolId, g)
    return g
  }
  /** State change bumps grantVersion so unsent permits of the old version die at wire(). */
  set(taskId: string, poolId: string, state: Grant['state']): Grant | undefined {
    const prev = this.get(taskId, poolId)
    if (!prev || prev.state === state) return prev
    const g = freezeGrant({ ...prev, state, grantVersion: prev.grantVersion + 1 })
    this.#pool(taskId).set(poolId, g)
    return g
  }
  dump(): { rail: Rail; grants: (Omit<Grant, 'cap'> & { cap: { currency: Currency; micro: string } })[] } {
    const grants = [...this.#byTask.values()].flatMap(m => [...m.values()]).map(g => ({ ...g, cap: { currency: g.cap.currency, micro: g.cap.micro.toString() } }))
    return { rail: this.rail, grants }
  }
  load(s: ReturnType<Grants['dump']>): void {
    if (!s || s.rail !== this.rail) throw new TypeError('Grants.load: rail mismatch (sim and real never mix)')
    this.#byTask.clear()
    for (const g of s.grants) this.#pool(g.taskId).set(g.poolId, freezeGrant({ ...g, cap: { currency: g.cap.currency, micro: BigInt(g.cap.micro) } }))
  }
  #pool(taskId: string): Map<string, Grant> {
    let m = this.#byTask.get(taskId)
    if (!m) this.#byTask.set(taskId, m = new Map())
    return m
  }
}

export type GuardOptions = {
  tasks: Tasks; grants: Grants; ledger: Ledger; rail: Rail
  /** Real-rail managed provider id per route. Missing route = that route is not wired (denied). */
  providers?: Partial<Record<Route, string>>
  now?: () => number
  /** Called once per task before its first admission (non-blocking start card). Must not throw/await. */
  onFirstDispatch?: (k: TaskKey) => void
}

type PermitRec = { p: Permit; state: 'issued' | 'wired' | 'unknown' | 'done' | 'void' }

export class Guard {
  readonly rail: Rail
  #tasks: Tasks; #grants: Grants; #ledger: Ledger; #now: () => number
  #providers: Partial<Record<Route, string>>
  #onFirst: ((k: TaskKey) => void) | undefined
  #permits = new Map<string, PermitRec>()
  #announced = new Set<string>()

  constructor(o: GuardOptions) {
    if (o.rail !== 'real' && o.rail !== 'sim') throw new TypeError('Guard: rail must be real|sim')
    if (o.grants.rail !== o.rail) throw new TypeError('Guard: grants rail differs from guard rail')
    const providers: Partial<Record<Route, string>> = {}
    if (o.rail === 'real') {
      for (const r of ROUTES) {
        const id = o.providers?.[r]
        if (id === undefined) continue
        if (!str(id) || id.startsWith(SIM_PREFIX) || id === SMART_PROVIDER) throw new TypeError('Guard: bad real provider for ' + r)
        providers[r] = id
      }
    }
    this.rail = o.rail; this.#tasks = o.tasks; this.#grants = o.grants; this.#ledger = o.ledger
    this.#providers = providers; this.#now = o.now ?? Date.now; this.#onFirst = o.onFirstDispatch
  }

  /** Decide one physical attempt. On ok, a flight hold (and for paid sends a ledger hold) is taken;
   * the caller must call wire() right before sending and finish() afterwards. */
  admit(r: SendRequest): Admission {
    const deny = (reason: DenyReason): Admission => ({ ok: false, reason })
    if (!r || !r.step || !str(r.step.stepId)) return deny('unbound')
    if (!r.origin || r.origin.provider !== SMART_PROVIDER || r.origin.model !== SMART_MODEL) return deny('not-managed')
    if (!ROUTES.includes(r.route)) return deny('route-unknown')
    if (r.model !== MODEL[r.route]) return deny('model-mismatch')
    const rail = this.#railOf(r.route, r.provider)
    if (!rail) return deny('provider-unknown')
    if (rail !== this.rail) return deny('rail-mismatch')
    if (!str(r.attemptId) || this.#permits.has(r.attemptId)) return deny('attempt-reused')
    const s = r.step
    if (!this.#tasks.verify(s)) return deny('stale')
    if (!this.#announced.has(s.taskId)) {
      this.#announced.add(s.taskId)
      try { this.#onFirst?.({ taskId: s.taskId, generation: s.generation }) } catch { /* a card must never block work */ }
    }
    const intent = this.#tasks.info(s.taskId)!.intent
    if (intent.mode === 'fixed' && intent.fixed !== r.route) return deny('fixed-route')

    const q = r.quote, now = this.#now()
    if (!q || q.route !== r.route) return deny('quote-mismatch')
    if (q.eligible !== true) return deny('quote-ineligible')
    if (!(q.asOfMs <= now && now < q.expiresAtMs)) return deny('quote-expired')
    if (!validMoney(q.cash)) return deny('cost-unknown')
    const reserve = q.reserve
    const paid = r.route === 'official' || q.cash.micro > 0n || (reserve !== null && (!validMoney(reserve) || reserve.micro > 0n))
    let grant: Grant | undefined
    if (paid) {
      if (!validMoney(reserve) || reserve.currency !== q.cash.currency || reserve.micro <= 0n || reserve.micro < q.cash.micro) return deny('reserve-unknown')
      const m = this.#grants.match(s.taskId, r.route, reserve.currency)
      if (m === 'ambiguous') return deny('grant-ambiguous')
      if (!m) return deny('no-grant')
      grant = m
    }
    if (!this.#tasks.start(s, 'flight', r.attemptId)) return deny('concurrency')
    const permit: Permit = Object.freeze({
      id: r.attemptId, taskId: s.taskId, generation: s.generation, stepId: s.stepId,
      route: r.route, provider: r.provider, rail, paid,
      poolId: grant?.poolId ?? null, grantVersion: grant?.grantVersion ?? 0,
    })
    if (paid) {
      let res: unknown
      try {
        res = this.#ledger.reserve({ taskId: s.taskId, generation: s.generation, id: r.attemptId, stepId: s.stepId, route: r.route, grantVersion: permit.grantVersion }, q)
      } catch { res = 'denied' }
      if (res !== 'held') {
        this.#tasks.release(s, r.attemptId)
        this.#permits.set(r.attemptId, { p: permit, state: 'void' })
        return deny('ledger-denied')
      }
    }
    this.#permits.set(r.attemptId, { p: permit, state: 'issued' })
    return { ok: true, permit }
  }

  /** One-time re-check at the real send point. `provider` is the endpoint about to be hit.
   * false = do not send; the permit is void and its hold released as provably not sent. */
  wire(id: string, provider: string): boolean {
    const rec = this.#permits.get(id)
    if (!rec || rec.state !== 'issued') return false
    const p = rec.p
    const step: BoundStep = { taskId: p.taskId, generation: p.generation, stepId: p.stepId, intent: this.#tasks.info(p.taskId)?.intent ?? { mode: 'balanced' } }
    let ok = provider === p.provider && this.#railOf(p.route, provider) === this.rail && this.#tasks.verify(step)
    if (ok && p.paid) {
      const g = this.#grants.get(p.taskId, p.poolId!)
      ok = !!g && g.state === 'active' && g.grantVersion === p.grantVersion
    }
    if (!ok) { this.#void(rec); return false }
    rec.state = 'wired'
    return true
  }

  /** Report the attempt result. Unknown outcome strings are treated as 'unknown' (money stays held).
   * A later finish() after 'unknown' is the late reconciliation. Repeats after done are no-ops. */
  finish(id: string, outcome: Outcome, actual?: bigint): Receipt | undefined {
    const rec = this.#permits.get(id)
    if (!rec || rec.state === 'done' || rec.state === 'void') return undefined
    const o: Outcome = outcome === 'settled' || outcome === 'not-sent' ? outcome : 'unknown'
    if (rec.state === 'unknown' && o === 'unknown') return undefined
    const p = rec.p
    let booked = true
    if (p.paid) {
      try { this.#ledger.finish(id, o, actual) } catch { booked = false }
    }
    if (rec.state === 'issued' || rec.state === 'wired') this.#tasks.release({ taskId: p.taskId, generation: p.generation }, id)
    rec.state = o === 'unknown' || !booked ? 'unknown' : 'done'
    if (!booked) return { id, route: p.route, rail: p.rail, outcome: 'unknown', charge: p.rail === 'real' ? 'real' : 'simulated' }
    const charge = !p.paid || o === 'not-sent' ? 'none' : p.rail === 'real' ? 'real' : 'simulated'
    return { id, route: p.route, rail: p.rail, outcome: o, charge }
  }

  /** Void every issued-but-unsent permit of the task and tell the ledger. Returns how many died.
   * Wired/unknown attempts keep their holds (money not provably unspent). */
  revoke(k: TaskKey): number {
    let n = 0
    for (const rec of this.#permits.values()) {
      if (rec.p.taskId === k.taskId && rec.state === 'issued') { this.#void(rec); n++ }
    }
    this.#ledger.revoke(k)   // in-memory permits are already dead; a failed write must reach the owner
    return n
  }

  permit(id: string): Permit | undefined { return this.#permits.get(id)?.p }

  #railOf(route: Route, provider: string): Rail | undefined {
    if (!ROUTES.includes(route) || !str(provider)) return undefined
    if (provider === SIM_PROVIDER(route)) return 'sim'
    if (this.rail === 'real' && this.#providers[route] === provider) return 'real'
    return undefined
  }

  #void(rec: PermitRec): void {
    const p = rec.p
    rec.state = 'void'
    if (p.paid) { try { this.#ledger.finish(p.id, 'not-sent') } catch { /* reported by ledger */ } }
    this.#tasks.release({ taskId: p.taskId, generation: p.generation }, p.id)
  }
}
