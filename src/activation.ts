/** Shared activation writer. The outer plugin can report a missing DSH
 * service even when Cordis cannot activate the dependent desktop fiber. */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { createDshHostCaps } from './dsh-caps.ts'
import { NATIVE_PROBES } from './native-inspection.ts'
import { hostVersion, missingHostCapabilities, nativeServices } from './host-compat.ts'
import {
  ACTIVATION_DIR, ACTIVATION_FILE, FLASH_PACKAGES, SUBSCRIPTIONS_SERVICE,
  activationRecord, bridgeVersion, parseActivation,
  type ActivationPhase, type ActivationRecord, type CapabilityRegistry,
} from './live-service.ts'

/** DSH ships the path helper with the runtime. Only consult its version if the
 * host does not publish one, and only on a failed check. */
function runtimeVersion(ctx: Context): string {
  try {
    const declared = ctx.get('dshVersion')
    return hostVersion(declared ?? createRequire(import.meta.url)('@deepseek-ai/dsh-home-paths/package.json').version)
  } catch { return 'unknown' }
}

function reportMismatch(ctx: Context, missingCapabilities: string[]) {
  try {
    mkdirSync(dshPath('state', ...ACTIVATION_DIR), { recursive: true, mode: 0o700 })
    const file = dshPath('state', ...ACTIVATION_DIR, ACTIVATION_FILE)
    const record: ActivationRecord = {
      phase: 'incompatible', bridgeVersion: bridgeVersion(), hostVersion: runtimeVersion(ctx), missingCapabilities,
      flashAvailable: false, capabilities: [], pid: process.pid, at: Date.now(),
    }
    const body = JSON.stringify(record) + '\n'
    const writer: Writer = { file, rewrite() { if (ours(file)) replaceFile(file, body, writer) } }
    instances().live.push(writer)
    replaceFile(file, body, writer)
    return () => {
      if (releaseWriter(writer) && ours(file)) {
        const closed: ActivationRecord = { phase: 'closed', bridgeVersion: record.bridgeVersion,
          flashAvailable: false, capabilities: [], pid: process.pid, at: Date.now() }
        return replaceClosing(file, JSON.stringify(closed) + '\n', writer)
      }
    }
  } catch {
    // Failure to report must never start the bridge or break DSH.
    return () => {}
  }
}

/** Cordis does not call apply at all for a missing hard injection. Keep a
 * diagnostic entry alive outside the real dependency lifetime. Recheck every
 * new provision, never on a task, timer or model request. */
export function guardedDesktop(ctx: Context, start: (bound: Context) => void, simulation = false): void {
  let endPending: ReturnType<typeof reportMismatch> | undefined
  const bound = ctx.inject(nativeServices, function harnessBridgeDesktop(inner: Context) {
    const missing = missingHostCapabilities(inner, simulation)
    // Hand off the record before releasing its previous writer to avoid a false close.
    if (missing.length) {
      inner.effect(() => reportMismatch(inner, missing), 'harness-bridge: incompatible host')
    }
    void endPending?.()
    endPending = undefined
    if (!missing.length) start(inner)
  })
  // FiberState.PENDING in both supported Cordis versions. DSH imports providers
  // asynchronously. Don't block apply: the loader waits for this plugin too.
  if (bound.state === 0) {
    ctx.effect(() => {
      let active = true
      const report = () => {
        if (!active || bound.state !== 0) return
        const missing = missingHostCapabilities(ctx, simulation)
        if (missing.length) endPending = reportMismatch(ctx, missing)
      }
      const loader = ctx.get('loader') as { await(): Promise<void> } | undefined
      let check: NodeJS.Immediate | undefined
      if (typeof loader?.await === 'function') {
        void Promise.resolve().then(() => loader.await()).then(report, report)
      } else check = setImmediate(report)
      return () => {
        active = false
        if (check) clearImmediate(check)
        return endPending?.()
      }
    }, 'harness-bridge: pending host services')
  }
}

/** One live bridge instance's writer. */
type Writer = { readonly file: string; rewrite(): void }
/** A record write still waiting for a held file; `by` asked for it, `claimedBy` is the pid on disk when it did. */
type Pending = { body: string; by: Writer; claimedBy: number | undefined; attempt: number; closing?: boolean; settled?: () => void; timer?: NodeJS.Timeout }
/** Shared by every copy of this module in the process: the live instances, oldest first, and each record's waiting write. */
type Instances = { live: Writer[]; pending?: Map<string, Pending> }
const INSTANCES = Symbol.for('harness-bridge.activation-instances')

function instances(): Instances {
  const scope = globalThis as unknown as Record<symbol, Instances | undefined>
  let shared = scope[INSTANCES]
  if (shared === undefined || !Array.isArray(shared.live)) {
    shared = { live: [] }
    scope[INSTANCES] = shared
  }
  return shared
}

function pendingWrites(): Map<string, Pending> {
  const shared = instances()
  if (!(shared.pending instanceof Map)) shared.pending = new Map()
  return shared.pending
}

/** `FiberState.ACTIVE` in @deepseek-ai/cordis 4.2 (a const enum, so not importable at runtime). */
const FIBER_ACTIVE = 2
const WATCHED_SERVICES = new Set<string>([
  SUBSCRIPTIONS_SERVICE,
  ...NATIVE_PROBES.flatMap(probe => 'service' in probe ? [probe.service] : []),
])
const WATCHED_PLUGINS = new Set<string>([
  ...FLASH_PACKAGES,
  ...NATIVE_PROBES.flatMap(probe => 'plugin' in probe ? [probe.plugin] : []),
])

function watchedPlugin(fiber: Fiber): boolean {
  try {
    const entry = (fiber as { entry?: { options?: { name?: unknown } } }).entry
    const module = entry?.options?.name
    return typeof module === 'string' && WATCHED_PLUGINS.has(module)
  } catch {
    return false
  }
}

/** The pid of the record on disk, if it is a valid record. */
function recordedPid(file: string): number | undefined {
  try {
    return parseActivation(JSON.parse(readFileSync(file, 'utf8')))?.pid
  } catch {
    return undefined
  }
}

function ours(file: string): boolean {
  const pid = recordedPid(file)
  return pid === undefined || pid === process.pid
}

function latest(file: string): Writer | undefined {
  return instances().live.findLast(writer => writer.file === file)
}

/** Only the last instance may close the record, even across a failed upgrade. */
function releaseWriter(writer: Writer): boolean {
  const live = instances().live
  const index = live.indexOf(writer)
  if (index < 0) return false
  dropPending(writer.file, writer)
  const wasOwner = latest(writer.file) === writer
  live.splice(index, 1)
  if (!wasOwner) return false
  const successor = latest(writer.file)
  successor?.rewrite()
  return successor === undefined
}

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES'])
/** Waits before each retry while another process holds the record; after the last one the write is dropped. */
const RETRY_MS = [10, 20, 30] as const

/**
 * Replace `file` with `body` in one rename, so the CLI reads the old or the
 * new record and never part of one. The record is never written in place.
 */
function tryReplace(file: string, body: string): 'done' | 'held' | 'failed' {
  const temp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temp, body, { mode: 0o600 })
    renameSync(temp, file)
    return 'done'
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* nothing to clean */ }
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' && RETRYABLE.has(code) ? 'held' : 'failed'
  }
}

/**
 * Write the record now; while another process holds the file, retry on a
 * timer instead of blocking the host. A newer body replaces the waiting one,
 * so an older record never lands after a newer one, and a retry is dropped
 * once another process has claimed the record. Failures never reach the bridge.
 */
function replaceFile(file: string, body: string, by: Writer, settled?: () => void): void {
  const pending = pendingWrites()
  stop(pending.get(file))
  const write: Pending = { body, by, claimedBy: recordedPid(file), attempt: 0, closing: !!settled, settled }
  pending.set(file, write)
  attemptWrite(file, write)
}

function attemptWrite(file: string, write: Pending): void {
  const pending = pendingWrites()
  write.timer = undefined
  if (pending.get(file) !== write) return
  if (write.closing) {
    if (instances().live.some(live => live.file === file)) {
      dropPending(file, write.by)
      return
    }
    const pid = recordedPid(file)
    if (pid !== undefined && pid !== process.pid) {
      dropPending(file, write.by)
      return
    }
  } else if (write.attempt > 0) {
    const pid = recordedPid(file)
    if (pid !== undefined && pid !== process.pid && pid !== write.claimedBy) {
      pending.delete(file)
      return
    }
  }
  if (tryReplace(file, write.body) === 'held' && write.attempt < RETRY_MS.length) {
    write.timer = setTimeout(() => attemptWrite(file, write), RETRY_MS[write.attempt++])
    write.timer.unref()
    return
  }
  dropPending(file, write.by)
}

function stop(write: Pending | undefined): void {
  if (write?.timer !== undefined) clearTimeout(write.timer)
  if (write !== undefined) write.timer = undefined
  write?.settled?.()
}

/** Drop the write still waiting for `file` (only `by`'s, when given): nothing may land after its instance is gone. */
function dropPending(file: string, by?: Writer): void {
  const pending = pendingWrites()
  const write = pending.get(file)
  if (write === undefined || (by !== undefined && write.by !== by)) return
  stop(write)
  pending.delete(file)
}

/** The closing record: bounded non-blocking retries while held, dropped at once if a new instance or process takes over. */
function replaceClosing(file: string, body: string, by: Writer): Promise<void> {
  return new Promise(resolve => replaceFile(file, body, by, resolve))
}

/**
 * Keep the activation record of one bridge instance. `arm()` starts it once
 * the bridge is installed; `ready` is first written one turn after the
 * plugin's fiber is active, so bindings that settle in the same turn (Smart
 * Flash) are already in it.
 */
export function installActivation(ctx: Context, registry: CapabilityRegistry, file: string) {
  const self = ctx.fiber
  const caps = createDshHostCaps(ctx)
  const shared = instances()
  let armed = false
  let ready = false
  let closed = false
  let timer: NodeJS.Immediate | undefined

  const record = (phase: ActivationPhase) => JSON.stringify(activationRecord(ctx, phase)) + '\n'
  const write = (phase: ActivationPhase) => replaceFile(file, record(phase), writer)
  // The newest live instance of this process for the same record writes it.
  const owner = () => latest(file) === writer
  const writer: Writer = {
    file,
    rewrite() {
      if (!closed && ready && owner() && ours(file)) write('ready')
    },
  }
  const schedule = () => {
    if (closed || !ready || timer !== undefined) return
    timer = setImmediate(() => {
      timer = undefined
      writer.rewrite()
    })
    timer.unref()
  }
  const start = () => {
    if (closed || ready || !armed || self.state !== FIBER_ACTIVE) return
    ready = true
    // Claim the record: the newest instance (and process) to start reports.
    shared.live.push(writer)
    dropPending(file)
    timer = setImmediate(() => {
      timer = undefined
      if (!closed && owner()) write('ready')
    })
    timer.unref()
  }

  ctx.effect(() => {
    const unsubscribe = registry.onChange(schedule)
    const signal = caps.fiberSignal()
    const close = async () => {
      if (closed) return
      closed = true
      unsubscribe()
      if (timer !== undefined) clearImmediate(timer)
      timer = undefined
      if (releaseWriter(writer) && ours(file)) await replaceClosing(file, record('closed'), writer)
    }
    if (!signal) {
      // Cordis 4.2 does not delay disposal for retries.
      return () => { void caps.runFiberTask(close).catch(() => {}) }
    }
    // Cordis refuses new tasks once unloading begins and waits for active ones
    // BEFORE disposing effects. Register now and release the task on abort.
    const ending = Promise.withResolvers<void>()
    const abort = () => ending.resolve()
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    const closing = caps.runFiberTask(async () => {
      await ending.promise
      await close()
    }).catch(() => {})
    return () => {
      signal.removeEventListener('abort', abort)
      abort()
      return closing
    }
  }, 'harness-bridge: activation record')
  ctx.on('internal/status', fiber => {
    if (fiber === self) start()
    else if (watchedPlugin(fiber)) schedule()
  })
  ctx.on('internal/service', serviceName => {
    if (WATCHED_SERVICES.has(serviceName)) schedule()
  })

  return {
    /** Everything is installed: write `ready` as soon as the plugin is active. */
    arm() {
      armed = true
      start()
    },
  }
}
