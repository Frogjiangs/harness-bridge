/** Flash 1214 · R3 T7 owner control.
 *
 * applyCommand() is the only way to change preference or money for a task. The principal comes from
 * the injected host-authenticated session (Auth), never from the command body. Cards are
 * fire-and-forget: nothing here waits for a reply, and no card or preference ever creates a grant. */
import { ROUTES } from './contracts.ts'
import type { Grant, Intent, Money, Route, TaskKey } from './contracts.ts'
import { Tasks, validIntent } from './task.ts'
import { Grants, Guard, validMoney } from './guard.ts'
import type { Ledger, Rail } from './guard.ts'

export type Principal = { id: string; role: string; channel: string }
/** Host-authenticated identity. Only role 'owner' on channel 'owner-control' that owns the task may
 * command it; read-only sharers, agents, tools and chat text are denied. */
export interface Auth {
  principal(): Principal | undefined
  owns(p: Principal, taskId: string): boolean
}

type Base = { commandId: string; taskId: string; generation: number }
export type OwnerCommand = Base & (
  | { kind: 'prefer'; intent: Intent }
  | { kind: 'approve'; poolId: string; allowed: readonly Route[]; cap: Money }
  | { kind: 'reject'; poolId: string }
  | { kind: 'revoke'; poolId?: string }
  /** Owner actively reopens a rejected/revoked pool so a new approval card may be shown. */
  | { kind: 'reopen'; poolId: string }
  | { kind: 'close' }
)
export type CommandResult = 'applied' | 'stale' | 'denied'

export type Advice = 'quiet' | 'recommend-and-ask' | 'report-keep-running'
export type Card = {
  cardId: string; kind: 'start' | 'approval' | 'progress'; taskId: string; generation: number
  text: string; atMs: number
  /** Mock rail: the card is a simulation and must never read as a payment. */
  simulated: boolean
  /** Replaces the earlier card with the same cardId (same task+pool or task+reason). */
  update: boolean
  poolId?: string; reason?: string; expiresAtMs?: number; advice?: Advice
}
export type PoolState = 'idle' | 'asked' | 'approved' | 'rejected' | 'revoked'
type PoolCard = { state: PoolState; cardId: string | null; reason: string | null; expiresAtMs: number | null }
export type ControlState = { v: 1; used: string[]; pools: [string, PoolCard][]; started: string[]; progress: [string, string][]; seq: number }

export const START_TEXT = '将按现有订阅开始。要改成串行，还是尽快并行？不回复也继续。'
/** Absolute extra wait before any report; recovery must be ≥ 15 min and ≥ 25 % of the delay to ask. */
export const NOTICE_SEC = 1800, RECOVER_MIN_SEC = 900, RECOVER_SHARE = 0.25

/** C18: judged by absolute extra wait on the critical path; ratios only assist. */
export function delayAdvice(d: { baselineSec: number; revisedSec: number; recoverableSec?: number }): Advice {
  const extra = d.revisedSec - d.baselineSec
  if (!Number.isFinite(extra)) return 'report-keep-running'
  if (extra < NOTICE_SEC) return 'quiet'
  const r = d.recoverableSec
  if (r !== undefined && Number.isFinite(r) && r >= RECOVER_MIN_SEC && r >= extra * RECOVER_SHARE) return 'recommend-and-ask'
  return 'report-keep-running'
}

const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0
const KINDS = ['prefer', 'approve', 'reject', 'revoke', 'reopen', 'close'] as const
function wellFormed(c: unknown): c is OwnerCommand {
  if (typeof c !== 'object' || c === null) return false
  const x = c as Record<string, unknown>
  if (!str(x.commandId) || !str(x.taskId) || !Number.isSafeInteger(x.generation) || (x.generation as number) < 1) return false
  switch (x.kind) {
    case 'prefer': return validIntent(x.intent)
    case 'approve': return str(x.poolId) && Array.isArray(x.allowed) && x.allowed.length > 0 &&
      x.allowed.every(r => ROUTES.includes(r as Route)) && validMoney(x.cap) && (x.cap as Money).micro > 0n
    case 'reject': case 'reopen': return str(x.poolId)
    case 'revoke': return x.poolId === undefined || str(x.poolId)
    case 'close': return true
    default: return false
  }
}

export type ControlOptions = {
  tasks: Tasks; grants: Grants; guard: Guard; auth: Auth
  ledger?: Ledger
  /** Fire-and-forget UI sink. Return value ignored; throws and rejections are swallowed. */
  notify?: (card: Card) => unknown
  now?: () => number
}

export class Control {
  #tasks: Tasks; #grants: Grants; #guard: Guard; #auth: Auth; #ledger: Ledger | undefined
  #notify: ((card: Card) => unknown) | undefined; #now: () => number
  #used = new Set<string>()
  #pools = new Map<string, PoolCard>()
  #started = new Set<string>()
  #progress = new Map<string, string>()
  #seq = 0

  constructor(o: ControlOptions) {
    if (o.grants.rail !== o.guard.rail) throw new TypeError('Control: grants and guard rails differ')
    this.#tasks = o.tasks; this.#grants = o.grants; this.#guard = o.guard; this.#auth = o.auth
    this.#ledger = o.ledger; this.#notify = o.notify; this.#now = o.now ?? Date.now
  }

  get rail(): Rail { return this.#grants.rail }

  applyCommand(c: OwnerCommand): CommandResult {
    if (!wellFormed(c) || !KINDS.includes(c.kind)) return 'denied'
    let p: Principal | undefined
    try { p = this.#auth.principal() } catch { p = undefined }
    if (!p || !str(p.id) || p.role !== 'owner' || p.channel !== 'owner-control') return 'denied'
    let owns = false
    try { owns = this.#auth.owns(p, c.taskId) === true } catch { owns = false }
    if (!owns) return 'denied'
    if (this.#used.has(c.commandId)) return 'stale'
    const info = this.#tasks.info(c.taskId)
    if (!info) return 'denied'
    // Authority-reducing orders (reject/revoke/close) are honoured from any earlier card of the same
    // task; widening or config orders (approve/prefer/reopen) must match the current generation.
    const reducing = c.kind === 'reject' || c.kind === 'revoke' || c.kind === 'close'
    if (info.state !== 'open' || (reducing ? c.generation > info.generation : c.generation !== info.generation)) return 'stale'
    const k: TaskKey = { taskId: info.taskId, generation: info.generation }
    const r = this.#apply(c, k)
    if (r === 'applied') this.#used.add(c.commandId)
    return r
  }

  /** Before the first dispatch of a task with no stated preference: show the start card once and
   * return immediately. Wired as Guard.onFirstDispatch by createSmartControl. */
  preflight(k: TaskKey): void {
    const info = k ? this.#tasks.info(k.taskId) : undefined
    if (!info || info.state !== 'open' || info.explicit || this.#started.has(info.taskId)) return
    this.#started.add(info.taskId)
    this.#emit({ cardId: 'start:' + info.taskId, kind: 'start', taskId: info.taskId, generation: info.generation, text: START_TEXT, update: false })
  }

  /** Non-blocking approval card, deduplicated per (root task, pool): a new cause updates the same
   * card; after reject/revoke nothing is asked again until the owner reopens. Never grants. */
  askApproval(k: TaskKey, poolId: string, a: { reason: string; text?: string; expiresAtMs?: number }): 'shown' | 'updated' | 'suppressed' {
    const info = k ? this.#tasks.info(k.taskId) : undefined
    if (!info || info.state !== 'open' || !str(poolId) || !a || !str(a.reason)) return 'suppressed'
    const pc = this.#pool(info.taskId, poolId)
    if (pc.state === 'rejected' || pc.state === 'revoked') return 'suppressed'
    const update = pc.state === 'asked' && pc.cardId !== null
    const cardId = update ? pc.cardId! : `approval:${info.taskId}:${poolId}:${++this.#seq}`
    pc.state = 'asked'; pc.cardId = cardId; pc.reason = a.reason; pc.expiresAtMs = a.expiresAtMs ?? null
    const card: Omit<Card, 'simulated' | 'atMs'> = {
      cardId, kind: 'approval', taskId: info.taskId, generation: info.generation, poolId, reason: a.reason,
      text: a.text ?? `任务 ${info.taskId}：${a.reason}。上限包括全部子任务、重试和未结占用。`, update,
    }
    if (a.expiresAtMs !== undefined) card.expiresAtMs = a.expiresAtMs
    this.#emit(card)
    return update ? 'updated' : 'shown'
  }

  /** C18 progress report, merged per (task, reason). 'quiet' emits nothing. */
  report(k: TaskKey, reason: string, d: { baselineSec: number; revisedSec: number; recoverableSec?: number }): Advice {
    const advice = delayAdvice(d)
    const info = k ? this.#tasks.info(k.taskId) : undefined
    if (advice === 'quiet' || !info || !str(reason)) return advice
    const key = info.taskId + '\u0000' + reason
    const prev = this.#progress.get(key)
    const cardId = prev ?? `progress:${info.taskId}:${++this.#seq}`
    this.#progress.set(key, cardId)
    const text = advice === 'recommend-and-ask'
      ? `预计晚 ${fmt(d.revisedSec - d.baselineSec)}，可选加速约追回 ${fmt(d.recoverableSec ?? 0)}；需要你决定，已继续。`
      : `预计晚 ${fmt(d.revisedSec - d.baselineSec)}，${d.recoverableSec === undefined ? '暂无可靠的加速估计' : `多花钱只追回约 ${fmt(d.recoverableSec)}`}。建议维持现状，已继续。`
    this.#emit({ cardId, kind: 'progress', taskId: info.taskId, generation: info.generation, reason, advice, text, update: prev !== undefined })
    return advice
  }

  pool(taskId: string, poolId: string): PoolState { return this.#pools.get(taskId + '\u0000' + poolId)?.state ?? 'idle' }

  dump(): ControlState {
    return { v: 1, used: [...this.#used], pools: [...this.#pools].map(([k, v]) => [k, { ...v }]), started: [...this.#started], progress: [...this.#progress], seq: this.#seq }
  }
  load(s: ControlState): void {
    if (!s || s.v !== 1) throw new TypeError('Control.load: unsupported state')
    this.#used = new Set(s.used); this.#pools = new Map(s.pools.map(([k, v]) => [k, { ...v }]))
    this.#started = new Set(s.started); this.#progress = new Map(s.progress); this.#seq = s.seq
  }

  #apply(c: OwnerCommand, k: TaskKey): CommandResult {
    switch (c.kind) {
      case 'prefer': {
        // A preference (even "as fast as possible") never creates or widens a grant.
        if (!this.#tasks.setIntent(k, c.intent)) return 'denied'
        this.#started.add(k.taskId)
        return 'applied'
      }
      case 'approve': {
        const pc = this.#pool(k.taskId, c.poolId)
        if (pc.state === 'rejected' || pc.state === 'revoked') return 'stale'
        if (pc.state === 'asked' && pc.expiresAtMs !== null && this.#now() >= pc.expiresAtMs) return 'stale'
        // One pool per route+currency: never let two caps cover the same sends.
        for (const g of this.#grants.list(k.taskId)) {
          if (g.poolId === c.poolId || g.state !== 'active') continue
          if (g.cap.currency === c.cap.currency && g.allowed.some(r => c.allowed.includes(r))) return 'denied'
        }
        let g: Grant
        try { g = this.#grants.issue(k, c.commandId, c.poolId, c.allowed, c.cap) } catch { return 'denied' }
        this.#sync(g)
        pc.state = 'approved'
        return 'applied'
      }
      case 'reject': {
        const pc = this.#pool(k.taskId, c.poolId)
        if (pc.state === 'rejected' || pc.state === 'revoked') return 'stale'
        pc.state = 'rejected'   // declines the ask; an existing unrejected grant stays usable
        return 'applied'
      }
      case 'revoke': {
        const pools = c.poolId !== undefined ? [c.poolId] : this.#poolIds(k.taskId)
        for (const id of pools) {
          const g = this.#grants.set(k.taskId, id, 'revoked')
          if (g) this.#sync(g)
          this.#pool(k.taskId, id).state = 'revoked'
        }
        this.#guard.revoke(k)
        return 'applied'
      }
      case 'reopen': {
        const pc = this.#pool(k.taskId, c.poolId)
        if (pc.state !== 'rejected' && pc.state !== 'revoked') return 'stale'
        pc.state = 'idle'; pc.cardId = null; pc.reason = null; pc.expiresAtMs = null
        return 'applied'
      }
      case 'close': {
        for (const g0 of this.#grants.list(k.taskId)) {
          const g = this.#grants.set(k.taskId, g0.poolId, 'closed')
          if (g) this.#sync(g)
        }
        this.#guard.revoke(k)
        this.#tasks.cancel(k)
        return 'applied'
      }
    }
  }

  #poolIds(taskId: string): string[] {
    const ids = new Set(this.#grants.list(taskId).map(g => g.poolId))
    const prefix = taskId + '\u0000'
    for (const key of this.#pools.keys()) if (key.startsWith(prefix)) ids.add(key.slice(prefix.length))
    return [...ids]
  }
  #pool(taskId: string, poolId: string): PoolCard {
    const key = taskId + '\u0000' + poolId
    let pc = this.#pools.get(key)
    if (!pc) this.#pools.set(key, pc = { state: 'idle', cardId: null, reason: null, expiresAtMs: null })
    return pc
  }
  #sync(g: Grant): void {
    try { this.#ledger?.grant?.(g) } catch { /* ledger reports on its own */ }
  }
  #emit(card: Omit<Card, 'simulated' | 'atMs'>): void {
    const sim = this.#grants.rail === 'sim'
    const full: Card = { ...card, simulated: sim, atMs: this.#now(), text: sim ? '［模拟，不是付款］' + card.text : card.text }
    try {
      const r = this.#notify?.(full)
      if (r && typeof (r as PromiseLike<unknown>).then === 'function') (r as PromiseLike<unknown>).then(undefined, () => undefined)
    } catch { /* a card must never block work */ }
  }
}

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0 分钟'
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60)
  return h > 0 ? `${h} 小时${m > 0 ? ` ${m} 分钟` : ''}` : `${m} 分钟`
}

/** One-call wiring for the integrator: shared Tasks + rail-bound Grants/Guard/Control, with the
 * start card guaranteed before the first admission of every task without a stated preference. */
export function createSmartControl(o: {
  rail: Rail; ledger: Ledger; auth: Auth
  providers?: Partial<Record<Route, string>>; notify?: (card: Card) => unknown; now?: () => number
}): { tasks: Tasks; grants: Grants; guard: Guard; control: Control } {
  const tasks = new Tasks()
  const grants = new Grants(o.rail)
  let control: Control | undefined
  const guard = new Guard({
    tasks, grants, ledger: o.ledger, rail: o.rail,
    ...(o.providers ? { providers: o.providers } : {}), ...(o.now ? { now: o.now } : {}),
    onFirstDispatch: k => control?.preflight(k),
  })
  control = new Control({
    tasks, grants, guard, auth: o.auth, ledger: o.ledger,
    ...(o.notify ? { notify: o.notify } : {}), ...(o.now ? { now: o.now } : {}),
  })
  return { tasks, grants, guard, control }
}
