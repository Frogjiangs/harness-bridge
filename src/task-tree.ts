/**
 * Which sessions belong to which bridge task (0.2.21).
 *
 * A subagent copies its parent's permission when it starts, may go on in the background after the task, may start
 * subagents of its own, and any of them may be gone before the next one lands. So nothing here is worked out from
 * who happens to be alive: a session is given its task once, from its parent's, and keeps it. All sessions of one
 * task share one object; stopping it stops every session in it, those still to come included.
 *
 * A session whose parent is an ordinary (root) session belongs to the bridge task whose turn was open there when it was
 * created; created in any other turn, or in none, it is the owner's, and so is everything it starts.
 *
 * DSH also wakes a session when a background subagent of its ends (a cancelled one too) or writes to it. A turn nothing
 * else started goes on with the task's work, so it is the task's, like its own turn: stopped with it, never after it.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'

export type TreeHost = {
  agents: { list(): readonly Agent[] }
  /** Header of a live session, or undefined. */
  header(id: string): TreeHeader | undefined
  /** The latest turn of a live session and whether it is still open; undefined when the host cannot tell. */
  turn?(id: string): { last: number; open: boolean } | undefined
  /** Background commands a session started (DSH jobs), and the way to end one. */
  jobs?(id: string): ReadonlyArray<{ id: string; startedAt: number; running: boolean; stopping?: boolean }>
  kill?(id: string, job: string): void
  /** The runtime is closing an idle child and will hand its result back to the root. */
  handingBack?(agent: Agent, root: string): boolean
}
export type TreeHeader = { parentSession?: unknown; origin?: unknown; delegationDepth?: number; createdAt?: number }

export type FollowWindow = { since: number; endedAt: number; cut: boolean; over: (() => void) | undefined }

export type TaskTree = {
  readonly root: string
  /** The grant the task came from ('device', or a manual peer's id); undefined when the caller names none. */
  readonly by: string | undefined
  readonly host: TreeHost
  readonly from: number
  to: number
  /** The task has not been answered yet, though its own turn may be over: it can still wait for its subagents. */
  open: boolean
  /** The task's own message; its turn is the task's. */
  message: string | undefined
  /** Number of that turn while it is the task's: not before it began, and not once the owner has joined it. */
  turn: number | undefined
  /** Later turns there that only its subagents or its background commands started: full [since, endedAt] window. */
  readonly follow: Map<number, FollowWindow>
  /** Follow turns the owner later joined mid-turn: keeps the pre-join [since, endedAt] window for late lookups. */
  readonly closedFollow: Array<{ since: number; endedAt: number; cut: boolean }>
  /** Background commands its turns in the session started. */
  readonly jobs: Set<string>
  stopped: boolean
  /** Stopped in mid-turn: a subagent being created at that moment may still land. */
  cut: boolean
  members: number
  /** Subagent session ids that joined this tree (used to stop leaked background commands even after a child closes). */
  readonly memberIds: Set<string>
  /** Told each session as it joins: the host keeps it on subscription lines, until what it returns is called. */
  readonly joined: Joined | undefined
}

export type Joined = (session: string) => (() => void) | void

/**
 * Pure DSH / preset auto-injected user-role context and reminder sources (never initiated by a human action).
 * Shared source of truth across `task-tree.ts`, `desktop-agent.ts` and `workers.ts`.
 * Excludes `'skill-invocation'` (human `/skill`), `'schedule'` (active followups), `'action-cards'` (human card decisions),
 * `'agent-message'`/`'subagent-settled'` (must verify TaskTree), and `'user-approval'`/`'working-directory'`/`'plan-mode'`
 * (idle main-session notices only, never work-session system sources).
 */
export const SYSTEM_PASSIVE_SOURCES: ReadonlySet<string> = new Set([
  'runtime-context', 'compact-checkpoint', 'model-selection', 'tool-registry',
  'system-prompt', 'hook', 'todo-reminder', 'ptc-mode', 'session-auto-resume',
  'agent-instructions', 'time-context', 'skill-catalog',
  'latest-reminder', 'repeat-tool-reminder', 'tmux-context',
  'session-reference', 'plugin-reference', 'timeline-priority',
  'cua-inputs-released', 'cua-held-inputs', 'cua-activity',
])
/** Passive notices DSH injects into `inbox.nextStep` when the owner changes approval policy, cwd or plan mode while idle. */
export const IDLE_SETTING_NOTICES: ReadonlySet<string> = new Set(['user-approval', 'working-directory', 'plan-mode'])

/** A subagent still being created when its task was stopped in mid-turn is the task's for this long, unless someone
 * began another turn there. A turn that ended by itself left none: DSH waits for its tool calls. */
export const STOP_WINDOW_MS = 10_000
/** Asked within this time of its creation, a session is told by the turn open right now; later, by the clock. */
const BIRTH_MS = 1_000
/** Sessions remembered after they are gone, so that what they started is still told apart. */
const REMEMBERED = 8_192
/** Tasks remembered per session: what one left behind may end, and wake the session, at any later time. */
const RUNS = 256

/** Session → its task; null: the owner's. Kept after the session is gone. */
const known = new Map<string, TaskTree | null>()
/** Root session → bridge tasks that ran there, oldest first. */
const runs = new Map<string, TaskTree[]>()

const idOf = (agent: Agent): string | undefined => { try { return String(agent.session.id) } catch { return undefined } }
const live = (host: TreeHost): readonly Agent[] => { try { return host.agents.list() } catch { return [] } }

/** The delegating parent of a subagent session. Side conversations, rewinds and forks are roots of their own. */
export function parentOf(header: TreeHeader | undefined): string | undefined {
  if (header?.parentSession === undefined) return undefined
  return header.origin === 'subagent' || (header.origin === undefined && (header.delegationDepth ?? 0) > 0)
    ? String(header.parentSession) : undefined
}

function remember(session: string, tree: TaskTree | null): void {
  if (known.size >= REMEMBERED) { const oldest = known.keys().next().value; if (oldest !== undefined) known.delete(oldest) }
  known.set(session, tree)
}

function matchesTurnWindow(at: number, open: boolean, from: number, to: number, cut: boolean): boolean {
  if (to === Infinity) return true
  if (cut && (open || at <= to + STOP_WINDOW_MS)) return true
  return !open && at >= from && at <= to
}

/** The bridge task whose turn this root session was in at that moment. */
function taskAt(host: TreeHost, root: string, at: number): TaskTree | undefined {
  const list = runs.get(root) ?? []
  if (list.length === 0) return undefined
  const turn = Math.abs(Date.now() - at) < BIRTH_MS ? host.turn?.(root) : undefined
  if (turn !== undefined) {
    const run = list.findLast(each => each.turn === turn.last || each.follow.has(turn.last))
    if (run === undefined) return undefined
    // Its turn is running. One that settled earlier while the turn went on (the owner joined it) has no more.
    if (run.turn === turn.last) {
      return matchesTurnWindow(at, turn.open, run.from, run.to, run.cut) ? run : undefined
    }
    const f = run.follow.get(turn.last)!
    return matchesTurnWindow(at, turn.open, f.since, f.endedAt, f.cut) ? run : undefined
  }
  let best: { run: TaskTree; start: number } | undefined
  const consider = (run: TaskTree, from: number, to: number, cut: boolean) => {
    if (at < from) return
    if (at <= to + (cut ? STOP_WINDOW_MS : 0)) {
      if (best === undefined || from >= best.start) best = { run, start: from }
    }
  }
  for (const run of list) {
    consider(run, run.from, run.to, run.cut)
    for (const f of run.follow.values()) consider(run, f.since, f.endedAt, f.cut)
    for (const f of run.closedFollow) consider(run, f.since, f.endedAt, f.cut)
  }
  return best?.run
}

/**
 * The task a session belongs to, or undefined: the owner's, or a root session. Decided the first time it is asked.
 * @param header - pass it for a session that is just going away and may no longer be listed.
 */
export function treeOf(host: TreeHost, session: string, header: TreeHeader | undefined = host.header(session)): TaskTree | undefined {
  const seen = known.get(session)
  if (seen !== undefined) return seen ?? undefined
  const chain: Array<{ id: string; header: TreeHeader }> = []
  let id = session, at = header, tree: TaskTree | null = null
  // Up to the first ancestor already known, or to the root session.
  for (let depth = 0; depth < 64; depth++) {
    const parent = parentOf(at)
    if (parent === undefined || at === undefined) break
    chain.push({ id, header: at })
    const up = known.get(parent)
    if (up !== undefined) { tree = up; break }
    const above = host.header(parent)
    if (parentOf(above) === undefined) { tree = taskAt(host, parent, at.createdAt ?? Date.now()) ?? null; break }
    id = parent; at = above
  }
  for (const { id: member } of chain.reverse()) {
    remember(member, tree)
    if (tree === null) continue
    tree.members++
    tree.memberIds.add(member)
    try { tree.joined?.(member) } catch { /* Smart Flash may be away */ }
  }
  return chain.length > 0 ? tree ?? undefined : undefined
}

/**
 * Whether a message claimed at a step or waiting in `inbox.nextStep` is an owner/external intervention.
 * Never hardcoded to `kind === 'user'`: catches `retry`, `plan-mode`, `user-question-reply`, `action-cards`,
 * `goal`, `skill-invocation`, foreign `agent-message`/`subagent-settled`, unknown sources, etc.
 */
export function isOwnerMessage(
  entry: { id?: unknown; source?: unknown; content?: unknown } | undefined,
  host: TreeHost,
  sessionId: string,
  tree?: TaskTree,
  ownMessageId?: string,
  allowIdleSettingNotices = false,
): boolean {
  if (ownMessageId !== undefined && String(entry?.id) === ownMessageId) return false
  const source = entry?.source as { kind?: unknown; senderSessionId?: unknown } | undefined
  const kind = source?.kind
  if (typeof kind !== 'string') return true
  if (SYSTEM_PASSIVE_SOURCES.has(kind)) return false
  if (allowIdleSettingNotices && IDLE_SETTING_NOTICES.has(kind)) return false
  // Background completion notices arriving mid-turn never hand an already-open bridge turn over to the owner
  // (matches stepOf's rule: only active human words/actions change whose open turn it is).
  if (kind === 'subagent-settled' || kind === 'tool-jobs') return false
  if (kind === 'agent-message') {
    if (typeof source?.senderSessionId !== 'string' || source.senderSessionId.length === 0) return true
    const senderTree = treeOf(host, source.senderSessionId)
    return tree !== undefined ? senderTree !== tree : senderTree?.root !== sessionId
  }
  return true
}

const scan = (host: TreeHost): void => { for (const agent of live(host)) { const id = idOf(agent); if (id !== undefined) treeOf(host, id) } }

/** A bridge task starts in this root session: subagents created there from now on are its own. The caller's step,
 * request and tool guards must be on by now, and stay on: what a task leaves behind outlives it. */
export function beginTask(root: string, by: string | undefined, host: TreeHost, joined?: Joined): TaskTree {
  scan(host) // those alive already are settled first: an earlier task's, or the owner's
  const tree: TaskTree = { root, by, host, from: Date.now(), to: Infinity, open: true, message: undefined, turn: undefined, follow: new Map(), closedFollow: [], jobs: new Set(), stopped: false, cut: false, members: 0, memberIds: new Set(), joined }
  runs.set(root, [...(runs.get(root) ?? []).slice(1 - RUNS), tree])
  return tree
}

/** Its own turn is over; what it left in the background goes on and stays its own. */
export function endTask(tree: TaskTree): void {
  if (tree.to === Infinity) tree.to = Date.now()
  collect(tree, tree.from)
  scan(tree.host)
}

const jobsOf = (host: TreeHost, session: string) => { try { return host.jobs?.(session) ?? [] } catch { return [] } }
/** Its turn that began then is over: one session runs one turn at a time, so every command started since is its own. */
function collect(tree: TaskTree, since: number): void {
  for (const job of jobsOf(tree.host, tree.root)) if (job.startedAt >= since) tree.jobs.add(job.id)
}
/** Ends the background commands a session has running. */
function endJobs(host: TreeHost, session: string, since = 0): void {
  for (const job of jobsOf(host, session)) if (job.running && job.startedAt >= since) try { host.kill?.(session, job.id) } catch { /* ended */ }
}

/** Stop a task's whole tree, now and for good: live ones are cancelled, none of it steps or sends again. */
export function stopTree(tree: TaskTree): number {
  tree.stopped = true
  scan(tree.host)
  const now = Date.now()
  if (tree.to === Infinity) { tree.to = now; tree.cut = true; collect(tree, tree.from) }
  // A turn its subagents woke is let go a moment after it ends: what it started is its own by then, too.
  for (const f of tree.follow.values()) if (f.endedAt === Infinity) collect(tree, f.since)
  // Until the task is answered, every command its turns started stops with it. Those of an answered one go on (a server
  // it was asked to start), but cannot wake the session once the grant is gone.
  if (tree.open) for (const job of jobsOf(tree.host, tree.root)) {
    if (job.running && tree.jobs.has(job.id)) try { tree.host.kill?.(tree.root, job.id) } catch { /* ended */ }
  }
  const turn = tree.host.turn?.(tree.root)
  const openFollow = turn?.open === true ? tree.follow.get(turn.last) : undefined
  for (const [t, f] of tree.follow) {
    if (f.endedAt === Infinity) {
      const cutting = openFollow === f
      tree.follow.set(t, { since: f.since, endedAt: now, cut: f.cut || cutting, over: f.over })
    }
  }
  let n = 0
  const ended = new Set<string>()
  for (const agent of live(tree.host)) {
    const id = idOf(agent)
    if (id === undefined || treeOf(tree.host, id) !== tree) continue
    try { agent.cancel({ kind: 'user' }); n++ } catch { /* already ended */ }
    endJobs(tree.host, id)
    ended.add(id)
  }
  // A subagent that already closed before stopTree() is no longer in live(), yet may still own running commands while open.
  if (tree.open) {
    for (const id of tree.memberIds) {
      if (!ended.has(id)) endJobs(tree.host, id)
    }
  }
  // A turn its subagents started in the session itself. Words the owner has queued stay, and start their own.
  if (openFollow !== undefined) {
    endJobs(tree.host, tree.root, openFollow.since)
    const agent = live(tree.host).find(each => idOf(each) === tree.root)
    try {
      if (agent !== undefined && !agent.inbox.nextStep.some(entry => isOwnerMessage(entry, tree.host, tree.root, tree, undefined, true))) {
        agent.cancel({ kind: 'user' }, { keepInbox: true }); n++
      }
    } catch { /* already ended */ }
  }
  return n
}

/**
 * Stop every subagent bridge tasks started in this session, background ones included. The owner's are never touched.
 * @param by - only tasks of this grant (and of an unnamed one); all of them when absent.
 */
export function stopDelegated(root: string, by?: string): number {
  let n = 0
  for (const tree of runs.get(root) ?? []) if (by === undefined || tree.by === undefined || tree.by === by) n += stopTree(tree)
  return n
}

/**
 * The session's permission was lowered. What tasks left behind, and a running one's subagents and commands, keep the
 * wider one they started with: they stop. A running task with none of those goes on, under the new permission.
 * @returns whether the running task's own turn must stop with them.
 */
export function stopWider(root: string): boolean {
  const running = delegatedTurn(root)
  for (const tree of runs.get(root) ?? []) if (tree.to !== Infinity || running) stopTree(tree)
  return running
}

/** The bridge task this session is at work for right now, or undefined: one of its subagents, its own turn, or a later
 * one that only its subagents or commands started. */
export function taskOf(host: TreeHost, session: string): TaskTree | undefined {
  if (runs.size === 0) return undefined
  const tree = treeOf(host, session)
  if (tree !== undefined) return tree
  const list = runs.get(session)
  const turn = list === undefined ? undefined : host.turn?.(session)
  return turn?.open === true ? list!.findLast(run => run.turn === turn.last || run.follow.has(turn.last)) : undefined
}

/** Who a message a step takes in comes from: a subagent session (a message it relayed, or with `settled` DSH's notice that
 * it ended), a background command that ended, the author of a user's line, by message id (a bridge task's own, or the
 * owner), or a setting the owner changed (`setting`: DSH's approval / working-directory notice). */
export type Writer = { session: string; settled?: boolean } | { job: string } | { message: string | undefined } | { setting: string }

/** The task whose subagent or command a completion notice tells the end of, once the task's own turn is over. Never
 * infer ownership from the message text, a similar title or another session. */
export function completedOf(host: TreeHost, root: string, writer: Writer | undefined): TaskTree | undefined {
  if (!writer) return undefined
  const ended = (run: TaskTree | null | undefined): run is TaskTree => run?.host === host && run.root === root && run.to !== Infinity
  if ('session' in writer && writer.settled) {
    const run = known.get(writer.session)
    return ended(run) ? run : undefined
  }
  return 'job' in writer ? runs.get(root)?.find(run => ended(run) && run.jobs.has(writer.job)) : undefined
}

/**
 * Asked at every step of every session, before anything else decides: whose step it is.
 * @returns the bridge task it belongs to; undefined: the owner's. One word of the owner's makes the turn theirs, and so
 * does anything of theirs among what started it.
 */
export function stepOf(host: TreeHost, session: string, turn: number, step: number, writers: readonly Writer[]): TaskTree | undefined {
  if (runs.size === 0) return undefined
  const tree = treeOf(host, session)
  if (tree !== undefined) return tree
  if (step === 1) overFollow(session, turn)
  const list = runs.get(session) ?? []
  // A setting notice starts no turn and is nobody's work: it only tells that the owner changed something meanwhile.
  const said = writers.filter((writer): writer is Exclude<Writer, { setting: string }> => !('setting' in writer))
  const from = said.map(writer => 'session' in writer ? treeOf(host, writer.session) : 'job' in writer
    ? list.find(run => run.jobs.has(writer.job)) : list.find(run => writer.message !== undefined && run.message === writer.message))
  const own = list.find(run => run.message !== undefined && said.some(writer => 'message' in writer && writer.message === run.message))
  if (own !== undefined) own.turn ??= turn
  const current = list.findLast(run => run.turn === turn || run.follow.has(turn))
  if (current !== undefined) {
    // Only someone's words change whose turn it is, as isOwnerMessage tells them (desktop-agent hands the task over at the
    // same step): a line not the task's, a relay from outside its tree, or, in its own turn past the step that took its
    // message, a setting the owner changed. A command or subagent of the owner's that ends meanwhile does not.
    const claims = current.message !== undefined && said.some(writer => 'message' in writer && writer.message === current.message)
    const spoke = said.some((writer, i) => 'message' in writer ? from[i] === undefined
      : 'session' in writer && writer.settled !== true && from[i] !== current)
      || (current.turn === turn && !claims && writers.some(writer => 'setting' in writer))
    if (!spoke) return current
    leave(current, turn)
    return undefined
  }
  if (step !== 1 || from.length === 0 || from.some(run => run === undefined)) return undefined
  // Nobody but its subagents or commands started this turn. Of several tasks, one that may go on.
  const going = from.findLast(run => !run!.stopped) ?? from.at(-1)!
  if (going.root !== session) return undefined
  if (!list.includes(going)) runs.set(session, [...list, going])
  let over: (() => void) | undefined
  try { over = going.joined?.(session) ?? undefined } catch { /* Smart Flash may be away */ }
  going.follow.set(turn, { since: Date.now(), endedAt: Infinity, cut: false, over: over ?? (() => {}) })
  return going
}
/** The owner joined a turn of the task's: from here on it is theirs, with all it starts. */
function leave(run: TaskTree, turn: number): void {
  if (run.follow.has(turn)) {
    release(run, turn)
    const closed = run.follow.get(turn)
    if (closed !== undefined) run.closedFollow.push({ since: closed.since, endedAt: closed.endedAt, cut: false })
    run.follow.delete(turn)
  }
  if (run.turn !== turn) return
  if (run.to === Infinity) { run.to = Date.now(); collect(run, run.from) }
  run.turn = undefined; run.cut = false
}
function release(run: TaskTree, turn: number): void {
  const was = run.follow.get(turn)
  if (was === undefined || (was.over === undefined && was.endedAt !== Infinity)) return
  // Lock any subagent created during this follow turn before closing its [since, endedAt] window.
  scan(run.host)
  const endedAt = was.endedAt === Infinity ? Date.now() : was.endedAt
  collect(run, was.since)
  run.follow.set(turn, { since: was.since, endedAt, cut: was.cut, over: undefined })
  try { was.over?.() } catch { /* went with Smart Flash */ }
}
/** Turns its subagents started there are over: all of them, or all but the one now starting. */
export function overFollow(session: string, except?: number): void {
  const list = runs.get(session)
  if (list === undefined || list.length === 0) return
  const hosts = new Set<TreeHost>()
  for (const run of list) {
    for (const [turn, f] of run.follow) {
      if (turn !== except && (f.over !== undefined || f.endedAt === Infinity)) hosts.add(run.host)
    }
  }
  for (const host of hosts) scan(host)
  for (const run of list) for (const turn of run.follow.keys()) if (turn !== except) release(run, turn)
}

/** Root sessions currently tracked in TaskTree matching `match` (even if evicted from Workers' in-memory cache). */
export function delegatedRoots(match: (root: string) => boolean): string[] {
  const out: string[] = []
  for (const root of runs.keys()) if (match(root)) out.push(root)
  return out
}

/** Whether a bridge task in this session left subagents that still exist, running or parked: a parked one can be
 * woken later and keeps the permission it started with. */
export function hasDelegated(root: string): boolean {
  return childActivity(root, false) !== 'idle'
}

type ReviewActivity = 'working' | 'retained' | 'idle'

/** Do not unlock a review during a child turn or its handover. A parked child or a server the
 * task started makes an idle reading unreliable, but must not keep manual review locked forever. */
export function reviewActivity(root: string): ReviewActivity {
  return childActivity(root, true)
}

function childActivity(root: string, review: boolean): ReviewActivity {
  const list = runs.get(root)
  if (list === undefined) return 'idle'
  let retained = false
  for (const host of new Set(list.map(run => run.host))) {
    for (const agent of live(host)) {
      const id = idOf(agent), tree = id === undefined ? undefined : treeOf(host, id)
      if (!tree || tree.root !== root || tree.stopped) continue
      if (!review) return 'retained'
      retained = true
      try {
        if (agent.status !== 'idle' || tree.host.handingBack?.(agent, root)) return 'working'
      } catch { /* closing: it still prevents an idle reading */ }
    }
    const active = list.filter(run => run.host === host && !run.stopped)
    if (active.some(run => run.follow.size > 0)) {
      const turn = host.turn?.(root)
      if (turn?.open && active.some(run => run.follow.has(turn.last))) return 'working'
    }
    if (review && !retained && active.some(run => run.jobs.size > 0)) {
      retained = jobsOf(host, root).some(job => (job.running || job.stopping) && active.some(run => run.jobs.has(job.id)))
    }
  }
  return retained ? 'retained' : 'idle'
}
/** Whether the bridge task running in this session right now has started anything that keeps the permission it started
 * with: a subagent, or a background command still running. */
export function delegatedTurn(root: string): boolean {
  const run = runs.get(root)?.at(-1)
  if (run === undefined || run.to !== Infinity) return false
  scan(run.host)
  return run.members > 0 || jobsOf(run.host, root).some(job => job.running && job.startedAt >= run.from)
}

/** Tests only. */
export function resetTrees(): void { known.clear(); runs.clear() }
