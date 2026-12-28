/** Optional DSH APIs. Keep live handles, session data and exception text out of health reports. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

export type DshFeatureId = 'pending-remote-events' | 'live-client-check' | 'computer-use-active' | 'cua-program-cleanup'
  | 'working-directory-projection' | 'working-directory-host' | 'session-read-events' | 'incremental-session-read'
  | 'agent-resume-controller' | 'agent-pause-events' | 'fiber-task-lifecycle' | 'fiber-signal' | 'settings-navigation' | 'locale'
export type DshDegradedCode = 'NO_PENDING_REMOTE_EVENTS' | 'NO_LIVE_CLIENT_CHECK' | 'NO_CUA_PROGRAM_CLEANUP'
  | 'NO_WORKING_DIRECTORY_PROJECTION' | 'NO_WORKING_DIRECTORY_HOST' | 'NO_SESSION_READ_EVENTS'
  | 'NO_AGENT_RESUME_CONTROLLER' | 'NO_FIBER_TASK_LIFECYCLE'
export type DshDriftCode = 'DRIFT_UNKNOWN_MESSAGE_SOURCE' | 'DRIFT_REMOTE_EXEC_HOST_ACTIVE'
  | 'DRIFT_CUA_TOOLS_GUARDED' | 'DRIFT_UNRECOGNIZED_SANDBOX_MODE' | 'DRIFT_OPTIONAL_API_THREW'
export type DshDriftItem = Readonly<{ code: DshDriftCode; subject?: string; count: number; firstSeenAt: number }>
export type DshCompatReport = Readonly<{
  features: readonly DshFeatureId[]
  degraded: readonly DshDegradedCode[]
  drift: readonly DshDriftItem[]
}>
export type ExecHostRef = Readonly<{ id: string; cwd: string }>
export type DshDirectory = Readonly<{ cwd?: string; execHost?: ExecHostRef; unverified?: boolean }>
type Pending = Readonly<{ event: string; agentId: string }>
type Gateway = { getPendingRemoteEvents?(): unknown; hasLiveClient?(): unknown }
type Directory = { get?(session: object): unknown; host?(session: object): unknown }
type Projection = { has?(key: string): unknown; stateOf?(s: object, key: string): unknown }
type Data = { getState?(s: object, key: string): { value?: unknown; meta?: { error?: boolean } } | undefined }
type Fiber = { task?<T>(fn: () => Promise<T>): Promise<T>; signal?: AbortSignal }
type PauseEvent = { agent: Agent; id: string }
type Programs = { releaseInputs?(agent: Agent): Promise<void> | void }
// These are bridge-owned identifiers. Even a short ASCII string supplied by a plugin can be a secret.
const SUBJECTS = new Set(['typertGateway', 'computerUse', 'cuaPrograms', 'workingDirectory', 'workingDirectoryHost',
  'sessionReadEvents', 'sessionController', 'sessionProjections', 'sessionData', 'sessions', 'fiber', 'settingsNavigation', 'locale', 'agent-pause-events'])
type SessionView = {
  header?: { cwd?: unknown }; meta?: { cwd?: unknown }; readEvents?: unknown
  workingDirectory?: unknown; workingDirectoryHost?: unknown
}

export type DshHostCaps = ReturnType<typeof buildCaps>
const hosts = new WeakMap<Context, DshHostCaps>()

/** Share observations between workers, the task entry and health, never cache optional service instances. */
export function createDshHostCaps(ctx: Context): DshHostCaps {
  let caps = hosts.get(ctx)
  if (!caps) { caps = buildCaps(ctx); hosts.set(ctx, caps) }
  return caps
}

function buildCaps(ctx: Context) {
  const drift = new Map<string, DshDriftItem>()
  function recordDrift(code: DshDriftCode, subject?: string) {
    if (subject && !SUBJECTS.has(subject)) subject = undefined
    const key = code + '/' + (subject ?? '')
    const prev = drift.get(key)
    if (!prev && drift.size >= 32) return
    drift.set(key, Object.freeze({ code, ...(subject ? { subject } : {}), count: (prev?.count ?? 0) + 1,
      firstSeenAt: prev?.firstSeenAt ?? Date.now() }))
  }
  function probe<T>(key: string, read: () => T): T | undefined {
    try { return read() } catch { recordDrift('DRIFT_OPTIONAL_API_THREW', key); return undefined }
  }
  const service = <T>(key: string) => ctx.get(key) as T | undefined
  const gateway = () => service<Gateway>('typertGateway')
  const fiber = () => ctx.fiber as unknown as Fiber | undefined
  function fiberSignal() {
    return probe('fiber', () => {
      const signal = fiber()?.signal
      return typeof signal?.addEventListener === 'function' && typeof signal.removeEventListener === 'function'
        ? signal : undefined
    })
  }
  let sawPauseEvent = false
  function observeAgentPauses(change: (agent: Agent, id: string, paused: boolean) => void) {
    // Older event buses may accept any name. Only a real payload proves support.
    const listen = (event: 'agent/paused' | 'agent/resumed') =>
      ctx.on(event as never, ((payload: PauseEvent) => {
        if (!payload?.agent?.session?.id || typeof payload.id !== 'string' || !payload.id) return
        sawPauseEvent = true
        probe('agent-pause-events', () => change(payload.agent, payload.id, event === 'agent/paused'))
      }) as never)
    // Cordis owns both subscriptions for the lifetime of this desktop entry.
    probe('agent-pause-events', () => {
      const off = listen('agent/paused')
      try { listen('agent/resumed') } catch (error) { off?.(); throw error }
    })
  }
  const pending = () => gateway()?.getPendingRemoteEvents?.()
  function pendingRemoteEvents(): readonly Pending[] | undefined {
    return probe('typertGateway', () => {
      const raw = pending()
      if (!Array.isArray(raw)) return undefined
      const out: Pending[] = []
      for (const item of raw) {
        probe('typertGateway', () => {
          const event = item?.event, id = item?.agentId
          if (typeof event === 'string' && event.trim() && id != null && String(id)) out.push({ event, agentId: String(id) })
        })
      }
      return out
    })
  }
  // A missing gateway used to mean no pending prompts. A failed lookup must still mean unknown activity.
  function hasPendingRemoteEvents() {
    return probe('typertGateway', () => { const raw = pending(); return Array.isArray(raw) && raw.length > 0 })
  }
  function hasLiveClient() {
    const value = probe('typertGateway', () => gateway()?.hasLiveClient?.())
    return typeof value === 'boolean' ? value : undefined
  }
  function computerUseProvider() {
    const value = probe('computerUse', () => service<{ providerName?: unknown }>('computerUse')?.providerName)
    return typeof value === 'string' && value.length ? value : undefined
  }
  async function releaseCuaInputs(agent: Agent) {
    try { await service<Programs>('cuaPrograms')?.releaseInputs?.(agent) }
    catch { recordDrift('DRIFT_OPTIONAL_API_THREW', 'cuaPrograms') }
  }
  async function runFiberTask<T>(fn: () => Promise<T>): Promise<T> {
    const owner = probe('fiber', () => { const f = fiber(); return typeof f?.task === 'function' ? f : undefined })
    if (!owner) return fn()
    let started = false
    try {
      return await owner.task!(() => { started = true; return fn() })
    } catch (error) {
      if (started) throw error
      recordDrift('DRIFT_OPTIONAL_API_THREW', 'fiber')
      return fn()
    }
  }

  // Prefer the owning service. Older installations may expose just a projection or the creation header.
  function readDirectory(session?: SessionView) {
    const directory = probe('workingDirectory', () => service<Directory>('workingDirectory'))
    const get = probe('workingDirectory', () => typeof directory?.get === 'function')
    const hostMethod = probe('workingDirectoryHost', () => typeof directory?.host === 'function')
    const projected = (key: 'workingDirectory' | 'workingDirectoryHost', s: SessionView, strictError = false) => {
      if (s[key] !== undefined) return s[key]
      let knownFailure = false
      const projections = probe('sessionProjections', () => service<Projection>('sessionProjections'))
      if (typeof projections?.stateOf === 'function') {
        let known: boolean | undefined
        if (typeof projections.has === 'function') {
          try {
            const hasKey = projections.has(key)
            known = hasKey === true ? true : hasKey === false ? false : undefined
          } catch {
            recordDrift('DRIFT_OPTIONAL_API_THREW', 'sessionProjections')
            if (strictError) knownFailure = true
            known = false
          }
        }
        if (known !== false) {
          try {
            const value = projections.stateOf(s, key)
            if (value !== undefined) return value
          } catch {
            // DSH 0.3 sessionProjections without `has()` may throw on unknown keys; a registered key (`has(key) === true`)
            // throwing is a real projection execution failure and must fail closed unless a reliable replacement exists.
            recordDrift('DRIFT_OPTIONAL_API_THREW', 'sessionProjections')
            if (strictError && known === true) knownFailure = true
          }
        }
      }
      const data = probe('sessionData', () => service<Data>('sessionData'))
      if (typeof data?.getState === 'function') {
        let state: { value?: unknown; meta?: { error?: boolean } } | undefined
        try { state = data.getState(s, key) } catch {
          recordDrift('DRIFT_OPTIONAL_API_THREW', 'sessionData')
          if (strictError && knownFailure) throw Error('unreadable projection')
          return undefined
        }
        if (state?.meta?.error) {
          recordDrift('DRIFT_OPTIONAL_API_THREW', 'sessionData')
          if (strictError) throw Error('unreadable projection')
          return undefined
        }
        if (state?.value !== undefined) return state.value
      }
      if (strictError && knownFailure) throw Error('unreadable projection')
      return undefined
    }
    const value = session && probe('workingDirectory', () => get ? directory!.get!(session) : projected('workingDirectory', session))
    const fallback = () => session?.header?.cwd ?? session?.meta?.cwd
    const path = value ?? probe('workingDirectory', fallback)
    const cwd = typeof path === 'string' ? path : undefined
    let hasHost = hostMethod === true
    const selected = probe('workingDirectoryHost', (): DshDirectory => {
      if (!session) return {}
      if (hostMethod === undefined) return { unverified: true }
      const host = hostMethod ? directory!.host!(session) ?? session.workingDirectoryHost : projected('workingDirectoryHost', session, true)
      hasHost ||= host !== undefined
      if (host == null) return { cwd }
      recordDrift('DRIFT_REMOTE_EXEC_HOST_ACTIVE')
      const { id, cwd: remotePath } = host as Partial<ExecHostRef>
      if (typeof id !== 'string' || !id || typeof remotePath !== 'string') return { unverified: true }
      return { cwd, execHost: { id, cwd: remotePath } }
    })
    return { location: selected ?? { unverified: true }, hasDirectory: get === true || value !== undefined, hasHost }
  }
  function workingDirectoryOf(session: SessionView): DshDirectory {
    return readDirectory(session).location
  }

  function snapshot(target?: SessionView | string): DshCompatReport {
    const session = typeof target === 'string'
      ? probe('sessions', () => service<{ get(id: string): SessionView | undefined }>('sessions')?.get(target)) : target
    const features: DshFeatureId[] = [], degraded: DshDegradedCode[] = []
    function check(key: string, id: DshFeatureId, test: () => boolean, missing?: DshDegradedCode) {
      if (probe(key, test)) features.push(id)
      else if (missing) degraded.push(missing)
    }
    check('typertGateway', 'pending-remote-events', () => typeof gateway()?.getPendingRemoteEvents === 'function', 'NO_PENDING_REMOTE_EVENTS')
    check('typertGateway', 'live-client-check', () => typeof gateway()?.hasLiveClient === 'function', 'NO_LIVE_CLIENT_CHECK')
    if (computerUseProvider()) {
      features.push('computer-use-active')
      recordDrift('DRIFT_CUA_TOOLS_GUARDED')
    }
    check('cuaPrograms', 'cua-program-cleanup', () => typeof service<Programs>('cuaPrograms')?.releaseInputs === 'function', 'NO_CUA_PROGRAM_CLEANUP')
    check('sessionController', 'agent-resume-controller', () => typeof service<{ resolveAgent?: unknown }>('sessionController')?.resolveAgent === 'function', 'NO_AGENT_RESUME_CONTROLLER')
    if (sawPauseEvent) features.push('agent-pause-events')
    const { hasDirectory, hasHost } = readDirectory(session)
    check('workingDirectory', 'working-directory-projection', () => hasDirectory, 'NO_WORKING_DIRECTORY_PROJECTION')
    check('workingDirectoryHost', 'working-directory-host', () => hasHost, 'NO_WORKING_DIRECTORY_HOST')
    if (session) {
      check('sessionReadEvents', 'session-read-events', () => typeof session.readEvents === 'function', 'NO_SESSION_READ_EVENTS')
      check('sessionReadEvents', 'incremental-session-read', () => typeof session.readEvents === 'function' && session.readEvents.length >= 1)
    }
    check('fiber', 'fiber-task-lifecycle', () => typeof fiber()?.task === 'function', 'NO_FIBER_TASK_LIFECYCLE')
    check('fiber', 'fiber-signal', () => typeof fiber()?.signal?.aborted === 'boolean')
    // Client-only services can be absent on a perfectly healthy host.
    check('settingsNavigation', 'settings-navigation', () => typeof service<{ open?: unknown }>('settingsNavigation')?.open === 'function')
    check('locale', 'locale', () => typeof service<{ getLocale?: unknown }>('locale')?.getLocale === 'function')
    return Object.freeze({ features: Object.freeze(features), degraded: Object.freeze(degraded),
      drift: Object.freeze([...drift.values()]) })
  }

  return { snapshot, recordDrift, workingDirectoryOf, pendingRemoteEvents, hasPendingRemoteEvents, hasLiveClient,
    computerUseProvider, releaseCuaInputs, runFiberTask, fiberSignal, observeAgentPauses }
}
