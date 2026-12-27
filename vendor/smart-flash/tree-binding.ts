/** Flash 1214 · R3 tree binding: rc.2 host events → Tasks (pure simulation side).
 *
 * Observe-only. It never creates, forks, wakes or stops an agent and never calls ctx.subagents;
 * it links children rc.2 has already created. Root-session pre-step and stream are out of scope.
 *
 * A child joins its parent's task only when every fact below came from the live host in this
 * process, about the same (parent, child) pair:
 *   1. fresh  — `agent/created` with source 'startup', child header.parentSession = parent
 *   2. descriptor — the child Session committed `subagent/descriptor` with mode 'continuable'
 *   3. created() accepted on the parent's Tasks (unknown/closed parent or serial mode → refused)
 *   4. registration — the parent Session committed `subagent/catalog` for the child, 'continuable'
 *   5. runId — `subagent/start` with local=true, same id and parentSessionId
 * Facts 1+2 → tasks.created (pending, cannot send). Facts 3+4+5 → tasks.bindChild(…, true).
 *
 * Why it waits for the catalog: rc.2 publishes `subagent/start` before the epoch is accepted or
 * the catalog entry is committed (activation.ts, ActivationBase.accepted). So a start event alone
 * does not prove registration.
 * Why cold recovery is always refused: rc.2 mints a fresh runId for every residency epoch,
 * resumes included (manager.ts runInfo / randomUUID), and does not append the descriptor again
 * on resume. A recovered child cannot present its old runId again, so it stays unverified. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type { Tasks } from './task.ts'

export type TreeRefusalReason =
  /** `agent/created` was a resume/clear/compact: rc.2 cannot prove the old runId again. */
  | 'resume-unprovable'
  /** Start/catalog/end for a child never created fresh in this process (or not a subagent). */
  | 'no-creation'
  /** External run: no local continuable Session to bind. */
  | 'external'
  /** The event names a different parent than the child's durable header. */
  | 'parent-mismatch'
  /** Descriptor or catalog mode is not 'continuable'. */
  | 'not-continuable'
  /** The parent session has no open task (unknown, closed or detached): orphan. */
  | 'orphan'
  /** The parent task is strict serial (parallelism = 1). */
  | 'serial'
  /** Tasks refused for another reason (duplicate session, cancelled task, …). */
  | 'refused'
  /** The child settled without its parent catalog registration ever being observed. */
  | 'never-registered'
  /** `subagent/end` for a different epoch than the bound runId. */
  | 'run-mismatch'

export type TreeRefusal = { readonly sessionId: string; readonly reason: TreeRefusalReason }

export type TreeBinding = {
  rootFor(sessionId: string): string | undefined
  ownsReturn(sender:string,parent:string):boolean
}

type Fact = {
  parentId: string
  fresh: boolean
  descriptor: boolean
  catalog: boolean
  runId: string | null
  /** Tasks that accepted created(); null = not linked (yet or ever). */
  linked: Tasks | null
  /** runId accepted by bindChild. */
  bound: string | null
  settled: boolean
  refused: boolean
  taskId?:string
}

const logs = new WeakMap<TreeBinding, TreeRefusal[]>()

/** Refusals recorded by a binding, oldest first (diagnostics and fixtures). */
export function treeRefusals(binding: TreeBinding): readonly TreeRefusal[] {
  return [...(logs.get(binding) ?? [])]
}

const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0
const rec = (x: unknown): Record<string, unknown> | undefined =>
  typeof x === 'object' && x !== null ? x as Record<string, unknown> : undefined

/** Header of a live Session, if shaped like rc.2's. */
function headerOf(session: unknown): { id: string; parentSession: string | undefined } | undefined {
  const h = rec(rec(session)?.header)
  if (!h || !str(h.id)) return undefined
  return { id: h.id, parentSession: str(h.parentSession) ? h.parentSession : undefined }
}

export function registerTree(ctx: Context, lookup: (sessionId: string) => Tasks | undefined): TreeBinding {
  const facts = new Map<string, Fact>()
  const log: TreeRefusal[] = []
  const refuse = (sessionId: string, reason: TreeRefusalReason): void => { log.push({ sessionId, reason }) }

  /** Tasks owning `sessionId`: the Tasks that linked it as a child here, else the host lookup. */
  const tasksFor = (sessionId: string): Tasks | undefined => facts.get(sessionId)?.linked ?? lookup(sessionId)

  const fact = (childId: string, parentId: string): Fact | undefined => {
    const f = facts.get(childId)
    if (f) {
      if (f.parentId !== parentId) { refuse(childId, 'parent-mismatch'); return undefined }
      return f
    }
    const n: Fact = {
      parentId, fresh: false, descriptor: false, catalog: false, runId: null,
      linked: null, bound: null, settled: false, refused: false,
    }
    facts.set(childId, n)
    return n
  }

  const advance = (childId: string, f: Fact): void => {
    if (f.refused || f.settled) return
    if (f.linked === null) {
      if (!f.fresh || !f.descriptor) return
      const tasks = tasksFor(f.parentId)
      const k = tasks?.current(f.parentId)
      if (!tasks || !k) { f.refused = true; refuse(childId, 'orphan'); return }
      if (!tasks.created(f.parentId, childId)) {
        f.refused = true
        refuse(childId, tasks.info(k.taskId)?.serial ? 'serial' : 'refused')
        return
      }
      f.linked = tasks
      f.taskId = k.taskId
    }
    if (f.bound !== null || !f.catalog || f.runId === null) return
    const tasks = f.linked
    if (tasks.bindChild(f.parentId, childId, f.runId, true)) { f.bound = f.runId; return }
    const k = tasks.current(f.parentId)
    const serial = k !== undefined && tasks.info(k.taskId)?.serial === true
    // Stays pending: no sends. The hold is still collected at disposal or end.
    refuse(childId, serial ? 'serial' : 'refused')
  }

  ctx.on('agent/created', (payload: unknown) => {
    const p = rec(payload)
    const agent = rec(p?.agent)
    const h = headerOf(agent?.session)
    if (!agent || !h || !h.parentSession || h.id !== agent.id || h.parentSession === h.id) return undefined
    if (p?.source !== 'startup') { refuse(h.id, 'resume-unprovable'); return undefined }
    const f = fact(h.id, h.parentSession)
    if (!f || f.linked !== null || f.refused) return undefined
    f.fresh = true
    advance(h.id, f)
    return undefined
  })

  ctx.on('session/event', (session: unknown, event: unknown) => {
    const h = headerOf(session)
    const e = rec(event)
    const data = rec(e?.data)
    if (!h || !e || !data) return
    if (e.type === 'subagent/descriptor') {
      if (!h.parentSession) return
      // rc.2 may commit the descriptor before publishing agent/created.
      // advance() still requires both events and a matching live activation.
      const f = fact(h.id,h.parentSession)
      if (!f) return
      if (f.parentId !== h.parentSession) { refuse(h.id, 'parent-mismatch'); return }
      if (data.mode !== 'continuable') { f.refused = true; refuse(h.id, 'not-continuable'); return }
      f.descriptor = true
      advance(h.id, f)
    } else if (e.type === 'subagent/catalog') {
      const childId = data.childId
      if (!str(childId)) return
      const f = facts.get(childId)
      if (!f) { refuse(childId, 'no-creation'); return }
      if (f.parentId !== h.id) { refuse(childId, 'parent-mismatch'); return }
      if (data.mode !== 'continuable') { refuse(childId, 'not-continuable'); return }
      f.catalog = true
      advance(childId, f)
    }
  })

  ctx.on('subagent/start', (info: unknown) => {
    const i = rec(info)
    if (!i || !str(i.id) || !str(i.parentSessionId) || !str(i.runId)) return
    if (i.local !== true) { refuse(i.id, 'external'); return }
    const f = facts.get(i.id)
    if (!f || !f.fresh) { refuse(i.id, 'no-creation'); return }
    if (f.parentId !== i.parentSessionId) { refuse(i.id, 'parent-mismatch'); return }
    if (f.runId !== null && f.runId !== i.runId) { refuse(i.id, 'run-mismatch'); return }
    f.runId = i.runId
    advance(i.id, f)
  })

  ctx.on('subagent/end', (info: unknown) => {
    const i = rec(info)
    if (!i || !str(i.id) || !str(i.parentSessionId) || !str(i.runId)) return
    const f = facts.get(i.id)
    if (!f || f.linked === null || f.settled) return
    if (f.parentId !== i.parentSessionId) { refuse(i.id, 'parent-mismatch'); return }
    const epoch = f.bound ?? f.runId
    if (epoch !== null && epoch !== i.runId) { refuse(i.id, 'run-mismatch'); return }
    if (f.bound === null) refuse(i.id, 'never-registered')
    f.settled = true
    f.linked.endChild(i.id)
  })

  // A child disposed before any bound epoch (startup rollback, refused activation) releases its
  // pending hold. Bound children are collected by their own `subagent/end` (rc.2 emits it after
  // disposal), so an epoch is never ended twice or by the wrong event.
  ctx.on('agent/disposed', (payload: unknown) => {
    const agent = rec(rec(payload)?.agent)
    if (!agent || !str(agent.id)) return
    const f = facts.get(agent.id)
    if (!f || f.linked === null || f.bound !== null || f.settled) return
    f.settled = true
    f.linked.endChild(agent.id)
  })

  const binding: TreeBinding = {
    ownsReturn(sender,parent) {
      const child=facts.get(sender)
      if(!child?.bound || !child.settled || !child.taskId || child.parentId!==parent)return false
      return tasksFor(parent)?.current(parent)?.taskId===child.taskId
    },
    rootFor(sessionId: string): string | undefined {
      if (!str(sessionId)) return undefined
      const tasks = tasksFor(sessionId)
      const k = tasks?.current(sessionId)
      return k ? tasks?.info(k.taskId)?.root : undefined
    },
  }
  logs.set(binding, log)
  return binding
}
