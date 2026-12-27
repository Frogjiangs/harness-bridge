/** Flash 1214 · R3 T2 task tree.
 *
 * One root delegation = one taskId. Corrections, retries, window resets, recovery and the
 * registered subtree share it; a new delegation never inherits it. Bindings come only from
 * trusted host context (session ids, host step ids, activation events) — never from model output
 * or request bodies. Pure and synchronous: no I/O, no timers, no awaits. */
import { randomUUID } from 'node:crypto'
import { ROUTES } from './contracts.ts'
import type { BoundStep, Intent, Mode, Route, TaskKey } from './contracts.ts'

/** Outstanding items that keep a task from final delivery.
 * flight = in-flight model request, tool = running tool, child = created/active child session,
 * work = derived work registered by the task (workflow, queued mail…), delivery = pending delivery. */
export type HoldKind = 'flight' | 'tool' | 'child' | 'work' | 'delivery'
export type TaskState = 'open' | 'closing' | 'closed'
export type Hold = { readonly id: string; readonly kind: HoldKind }
export type TaskInfo = TaskKey & {
  readonly root: string; readonly state: TaskState
  /** false = the owner never stated a preference (show the non-blocking start card). */
  readonly explicit: boolean
  readonly intent: Intent; readonly serial: boolean; readonly holds: readonly Hold[]
}
type ChildStatus = 'pending' | 'active' | 'unverified' | 'ended'
type Child = { parentId: string; taskId: string; status: ChildStatus; runId: string | null }
type StepRec = { sessionId: string; taskId: string }
type Task = {
  taskId: string; generation: number; root: string; intent: Intent | null
  state: TaskState; holds: Map<string, HoldKind>
}
/** JSON-safe persisted form (see dump/load). */
export type TasksState = {
  v: 1
  tasks: { taskId: string; generation: number; root: string; intent: Intent | null; state: TaskState; holds: [string, HoldKind][] }[]
  sessions: [string, string][]
  children: [string, Child][]
  steps: [string, StepRec][]
}

const MODES: readonly Mode[] = ['balanced', 'speed', 'stable', 'share', 'fixed']
const HOLD_KINDS: readonly HoldKind[] = ['flight', 'tool', 'child', 'work', 'delivery']
export const DEFAULT_INTENT: Intent = Object.freeze({ mode: 'balanced' as const })
const childHold = (childId: string) => 'child:' + childId
const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0

/** Shape check. Fixed mode ⇔ a fixed route; parallelism is an integer ≥ 1 (1 = strict serial). */
export function validIntent(x: unknown): x is Intent {
  if (typeof x !== 'object' || x === null) return false
  const i = x as Record<string, unknown>
  if (!MODES.includes(i.mode as Mode)) return false
  if (i.parallelism !== undefined && !(Number.isSafeInteger(i.parallelism) && (i.parallelism as number) >= 1)) return false
  if (i.fixed !== undefined && !ROUTES.includes(i.fixed as Route)) return false
  if ((i.mode === 'fixed') !== (i.fixed !== undefined)) return false
  if (i.deadlineMs !== undefined && !(typeof i.deadlineMs === 'number' && Number.isFinite(i.deadlineMs))) return false
  return true
}

function freezeIntent(i: Intent): Intent {
  const o: Intent = { mode: i.mode }
  if (i.parallelism !== undefined) o.parallelism = i.parallelism
  if (i.fixed !== undefined) o.fixed = i.fixed
  if (i.deadlineMs !== undefined) o.deadlineMs = i.deadlineMs
  return Object.freeze(o)
}

export class Tasks {
  #tasks = new Map<string, Task>()
  /** root session → taskId of the delegation it currently drives. */
  #sessions = new Map<string, string>()
  /** child session → parent link (two-phase: pending → active). */
  #children = new Map<string, Child>()
  /** host step id → the task it was first bound to (a step never migrates). */
  #steps = new Map<string, StepRec>()

  /** Explicit new delegation (managed root input or "new task" in the UI). Always a fresh taskId,
   * so no grant or budget is inherited. The previous task of the session keeps its long tail. */
  begin(sessionId: string, intent?: Intent): TaskKey {
    if (!str(sessionId)) throw new TypeError('begin: sessionId required')
    const t: Task = {
      taskId: 'task-' + randomUUID(), generation: 1, root: sessionId,
      intent: intent !== undefined && validIntent(intent) ? freezeIntent(intent) : null,
      state: 'open', holds: new Map(),
    }
    this.#tasks.set(t.taskId, t)
    this.#sessions.set(sessionId, t.taskId)
    return { taskId: t.taskId, generation: t.generation }
  }

  /** Open task the session currently works for: its root delegation, else an activated child link. */
  current(sessionId: string): TaskKey | undefined {
    const t = this.#sessionTask(sessionId)
    return t ? { taskId: t.taskId, generation: t.generation } : undefined
  }

  /** "Correct this task" from trusted UI context. Same taskId, no new authorization.
   * Returns undefined when identity does not match → caller treats the input as a new task. */
  correct(sessionId: string, k: TaskKey): TaskKey | undefined {
    const t = this.#sessionTask(sessionId)
    if (!t || !k || t.taskId !== k.taskId || !(k.generation <= t.generation)) return undefined
    return { taskId: t.taskId, generation: t.generation }
  }

  /** Unbind a root session (scheduled message, unknown origin, unmanaged entry). Later steps of
   * that session stay unbound until begin(). Children and the old task's long tail are untouched. */
  detach(sessionId: string): boolean {
    return this.#sessions.delete(sessionId)
  }

  /** Phase 1 (`agent/created`, no runId yet): pending record, sending denied. Refused in serial
   * mode, for unknown/closed parents and for already-known sessions. */
  created(parentId: string, childId: string): boolean {
    if (!str(parentId) || !str(childId) || parentId === childId) return false
    if (this.#children.has(childId) || this.#sessions.has(childId)) return false
    const t = this.#sessionTask(parentId)
    if (!t || isSerial(t)) return false
    this.#children.set(childId, { parentId, taskId: t.taskId, status: 'pending', runId: null })
    t.holds.set(childHold(childId), 'child')
    return true
  }

  /** Phase 2 (real activation): needs the pending record from created(), the same parent, a runId and
   * a successful parent-catalog registration. Ordinary forks / unknown sessions have no pending
   * record and are refused. After load() an active child must re-present the same runId. */
  bindChild(parentId: string, childId: string, runId: string, registered: boolean): boolean {
    if (registered !== true || !str(runId) || !str(parentId) || !str(childId)) return false
    const c = this.#children.get(childId)
    if (!c || c.parentId !== parentId) return false
    const t = this.#tasks.get(c.taskId)
    if (!t || t.state !== 'open') return false
    if (c.status === 'active') return c.runId === runId
    if (c.status === 'unverified') {
      if (c.runId !== runId) return false
    } else if (c.status !== 'pending') return false
    if (isSerial(t)) return false
    c.status = 'active'; c.runId = runId
    return true
  }

  /** Child session finished (or was cancelled): its hold is collected. */
  endChild(childId: string): boolean {
    const c = this.#children.get(childId)
    if (!c || c.status === 'ended') return false
    c.status = 'ended'
    const t = this.#tasks.get(c.taskId)
    if (t) this.release({taskId:t.taskId,generation:t.generation}, childHold(childId))
    return true
  }

  /** Bind a host step to a task. `purpose` set = auxiliary call (title, translation, compaction…)
   * → never bound. A step stays on the task it was first bound to; another session cannot claim it. */
  step(sessionId: string, stepId: string, purpose?: string): BoundStep | undefined {
    if (purpose !== undefined || !str(sessionId) || !str(stepId)) return undefined
    const rec = this.#steps.get(stepId)
    if (rec) {
      if (rec.sessionId !== sessionId) return undefined
      const t = this.#tasks.get(rec.taskId)
      if (!t || t.state !== 'open' || !this.#sessionMayAct(sessionId, t)) return undefined
      return bound(t, stepId)
    }
    const t = this.#sessionTask(sessionId)
    if (!t) return undefined
    this.#steps.set(stepId, { sessionId, taskId: t.taskId })
    return bound(t, stepId)
  }

  /** Owner/explicit preference change. Applies to later work only; bumps generation so older
   * bound steps, permits and cards become stale. Never touches money. */
  setIntent(k: TaskKey, intent: Intent): boolean {
    const t = k ? this.#tasks.get(k.taskId) : undefined
    if (!t || t.state !== 'open' || k.generation !== t.generation || !validIntent(intent)) return false
    t.intent = freezeIntent(intent)
    t.generation += 1
    return true
  }

  /** True when `s` is still a live binding: open task, current generation, step bound to it,
   * and its session still allowed to act (root or active child). */
  verify(s: BoundStep): boolean {
    if (!s || !str(s.stepId)) return false
    const t = this.#tasks.get(s.taskId)
    const rec = this.#steps.get(s.stepId)
    return !!t && !!rec && t.state === 'open' && s.generation === t.generation &&
      rec.taskId === t.taskId && this.#sessionMayAct(rec.sessionId, t)
  }

  /** Admit and record a flight or tool for a verified step. Serial: at most one flight-or-tool in the
   * whole tree (earlier parallel items drain first). parallelism=n: at most n flights. */
  start(s: BoundStep, kind: 'flight' | 'tool', id: string): boolean {
    if ((kind !== 'flight' && kind !== 'tool') || !str(id) || !this.verify(s)) return false
    const t = this.#tasks.get(s.taskId)!
    if (t.holds.has(id)) return false
    let flights = 0, tools = 0
    for (const h of t.holds.values()) { if (h === 'flight') flights++; else if (h === 'tool') tools++ }
    const p = t.intent?.parallelism
    if (p === 1 && flights + tools > 0) return false
    if (p !== undefined && kind === 'flight' && flights >= p) return false
    t.holds.set(id, kind)
    return true
  }

  /** Register long-tail work (workflow, queued mail, pending delivery). Accepted for any generation
   * while the task is not closed, so tracking is never lost to a config change. */
  track(k: TaskKey, kind: 'work' | 'delivery', id: string): boolean {
    const t = k ? this.#tasks.get(k.taskId) : undefined
    if (!t || t.state === 'closed' || !(k.generation <= t.generation) || !str(id)) return false
    if (kind !== 'work' && kind !== 'delivery') return false
    const prev = t.holds.get(id)
    if (prev !== undefined) return prev === kind
    t.holds.set(id, kind)
    return true
  }

  /** Collect any hold (any generation of the same task). A closing task closes once drained. */
  release(k: TaskKey, id: string): boolean {
    const t = k ? this.#tasks.get(k.taskId) : undefined
    if (!t || !t.holds.delete(id)) return false
    if (t.state === 'closing' && t.holds.size === 0) this.#finalize(t)
    return true
  }

  outstanding(k: TaskKey): readonly Hold[] {
    const t = k ? this.#tasks.get(k.taskId) : undefined
    return t ? [...t.holds].map(([id, kind]) => ({ id, kind })) : []
  }

  info(taskId: string): TaskInfo | undefined {
    const t = this.#tasks.get(taskId)
    if (!t) return undefined
    return {
      taskId: t.taskId, generation: t.generation, root: t.root, state: t.state,
      explicit: t.intent !== null, intent: t.intent ?? DEFAULT_INTENT, serial: isSerial(t),
      holds: this.outstanding(t),
    }
  }

  /** Stop new sends now (owner close / cancel). Pending children can no longer start, so they are
   * dropped; running items drain and the task closes when the last hold is released. */
  cancel(k: TaskKey): boolean {
    const t = k ? this.#tasks.get(k.taskId) : undefined
    if (!t || t.state !== 'open' || !(k.generation <= t.generation)) return false
    t.state = 'closing'
    for (const [id, c] of this.#children) {
      if (c.taskId === t.taskId && (c.status === 'pending' || c.status === 'unverified')) {
        c.status = 'ended'; t.holds.delete(childHold(id))
      }
    }
    if (t.holds.size === 0) this.#finalize(t)
    return true
  }

  /** Final delivery. Only with the current generation and nothing outstanding (root, subtree,
   * pending delivery, registered work, in-flight). Unknown charges stay in the ledger. */
  close(k: TaskKey): boolean {
    const t = k ? this.#tasks.get(k.taskId) : undefined
    if (!t || t.state === 'closed' || k.generation !== t.generation || t.holds.size > 0) return false
    this.#finalize(t)
    return true
  }

  /** JSON-safe snapshot for persistence. */
  dump(): TasksState {
    return {
      v: 1,
      tasks: [...this.#tasks.values()].map(t => ({
        taskId: t.taskId, generation: t.generation, root: t.root, intent: t.intent,
        state: t.state, holds: [...t.holds],
      })),
      sessions: [...this.#sessions],
      children: [...this.#children].map(([id, c]) => [id, { ...c }]),
      steps: [...this.#steps].map(([id, r]) => [id, { ...r }]),
    }
  }

  /** Cold recovery. In-process flights/tools died with the process (their money stays in the
   * ledger); active children must re-prove activation with the same runId before sending. */
  load(s: TasksState): void {
    if (!s || s.v !== 1) throw new TypeError('load: unsupported state')
    const tasks = new Map<string, Task>()
    for (const r of s.tasks) {
      const holds = new Map<string, HoldKind>()
      for (const [id, kind] of r.holds) if (HOLD_KINDS.includes(kind) && kind !== 'flight' && kind !== 'tool') holds.set(id, kind)
      const t: Task = {
        taskId: r.taskId, generation: r.generation, root: r.root,
        intent: r.intent !== null && validIntent(r.intent) ? freezeIntent(r.intent) : null,
        state: r.state, holds,
      }
      if (t.state === 'closing' && holds.size === 0) t.state = 'closed'
      tasks.set(t.taskId, t)
    }
    this.#tasks = tasks
    this.#sessions = new Map(s.sessions)
    this.#children = new Map(s.children.map(([id, c]) => [id, {
      parentId: c.parentId, taskId: c.taskId, runId: c.runId,
      status: c.status === 'active' ? 'unverified' : c.status,
    }]))
    this.#steps = new Map(s.steps.map(([id, r]) => [id, { ...r }]))
  }

  #sessionTask(sessionId: string): Task | undefined {
    if (!str(sessionId)) return undefined
    const own = this.#sessions.get(sessionId)
    if (own !== undefined) {
      const t = this.#tasks.get(own)
      return t && t.state === 'open' ? t : undefined
    }
    const c = this.#children.get(sessionId)
    if (!c || c.status !== 'active') return undefined
    const t = this.#tasks.get(c.taskId)
    return t && t.state === 'open' ? t : undefined
  }

  #sessionMayAct(sessionId: string, t: Task): boolean {
    if (t.root === sessionId) return true
    const c = this.#children.get(sessionId)
    return !!c && c.taskId === t.taskId && c.status === 'active'
  }

  #finalize(t: Task): void {
    t.state = 'closed'
    t.holds.clear()
    for (const [id, r] of this.#steps) if (r.taskId === t.taskId) this.#steps.delete(id)
    for (const [id, c] of this.#children) if (c.taskId === t.taskId) this.#children.delete(id)
    for (const [sid, tid] of this.#sessions) if (tid === t.taskId) this.#sessions.delete(sid)
  }
}

function isSerial(t: Task): boolean { return t.intent?.parallelism === 1 }
function bound(t: Task, stepId: string): BoundStep {
  return { taskId: t.taskId, generation: t.generation, stepId, intent: t.intent ?? DEFAULT_INTENT }
}
