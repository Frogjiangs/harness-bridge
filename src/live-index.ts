/**
 * Harness Bridge · live DSH Desktop entry for DSH 0.3.0-rc.2 (`name`, `inject`,
 * `apply`; package `@personal/harness-bridge`).
 *
 * The bridge core loads on DSH's native services alone. Smart Flash is an
 * optional capability, not an injection: its `smartFlashSubscriptions` service
 * is bound while the real Smart Flash plugin provides it, revoked the moment it
 * is withdrawn and bound again when it returns, without restarting the bridge
 * or keeping anything of the old instance. Without it the owner's panel still
 * answers and the host can still be inspected; nothing can execute. The only
 * live selection the host ever serves is `smart-flash-live/flash-1214`. It
 * never imports or registers a simulator, ledger, wallet or model provider.
 * index.ts, the isolated simulation entry, owns the same panel RPC, so the two
 * are never loaded together.
 *
 * Off by default. A local owner can authorize a manual connection in the
 * panel, or enroll a specific previously used session on this device. The
 * latter alone can reconnect after restart. Jobs are kept in their
 * own file and scope, so no simulated pairing, grant, record or result carries
 * over.
 *
 * Activation record: `dshPath('state', 'harness-bridge', 'activation.json')`
 * holds exactly `{ ...inspectHost(ctx), pid, at, phase }`, written atomically
 * once the plugin is active (`ready`), again whenever a reported capability
 * changes, and on unload (`closed`). Within one process only the newest live
 * instance writes it, and an instance closing never overwrites the record of a
 * newer instance or of another process. It is a self-report for the local CLI:
 * it holds no identity, session, pairing, command, message, path, configuration
 * or credential, and a write failure never affects the bridge.
 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { JobStore } from './store.ts'
import { installLiveDesktop } from './live-desktop.ts'
import { NATIVE_PROBES } from './native-inspection.ts'
import {
  ACTIVATION_DIR, ACTIVATION_FILE, FLASH_CAPABILITY, FLASH_PACKAGE, SUBSCRIPTIONS_SERVICE,
  activationRecord, attachCapabilities, flashState, parseActivation,
  type ActivationPhase, type CapabilityRegistry,
} from './live-service.ts'

export const name = 'harness-bridge-live'
/** DSH's native services only. Smart Flash is bound when present (see {@link bindSmartFlash}), never required. */
export const inject = ['llm', 'sessions', 'agents', 'sessionPersistence', 'typert', 'typertGateway', 'connection']
/** The live job journal, beside (never inside) the simulation's `desktop-jobs.sqlite` and `simulation.sqlite`. */
export const LIVE_JOBS_FILE = 'live-desktop-jobs.sqlite'

/** Where the activation record of this DSH home is. */
export function activationPath(): string {
  return dshPath('state', ...ACTIVATION_DIR, ACTIVATION_FILE)
}

export function apply(ctx: Context): void {
  const dir = dshPath('state', ...ACTIVATION_DIR)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const registry = attachCapabilities(ctx)
  const activation = installActivation(ctx, registry, join(dir, ACTIVATION_FILE))
  const jobs = new JobStore(join(dir, LIVE_JOBS_FILE))
  ctx.effect(() => () => jobs.close(), 'harness-bridge: close live jobs')
  installLiveDesktop(ctx, jobs, Date.now, dir)
  bindSmartFlash(ctx, registry)
  activation.arm()
}

/**
 * Register Smart Flash's subscription routing as a capability exactly while
 * its service is provided. A child fiber injects the service, so Cordis
 * revokes the registration before Smart Flash unloads and registers it again
 * once a new instance provides it; the bridge itself keeps running throughout.
 * Nothing of the service is captured: every report and every use reads the
 * provision active at that moment.
 * @param ctx - the live host's plugin context.
 * @param registry - the bridge's capability registry.
 */
export function bindSmartFlash(ctx: Context, registry: CapabilityRegistry): void {
  ctx.inject([SUBSCRIPTIONS_SERVICE], function harnessBridgeSmartFlash(flash: Context) {
    let revoke: () => void
    try {
      revoke = registry.register(FLASH_CAPABILITY, () => flashState(flash))
    } catch (error) {
      // The bridge is unloading: there is nothing left to register with.
      if (error instanceof Error && error.message === 'CAPABILITIES_CLOSED') return
      throw error
    }
    flash.effect(() => revoke, 'harness-bridge: revoke the smart flash capability')
  })
}

// ---------------------------------------------------------------------------
// Activation record
// ---------------------------------------------------------------------------

/** One live bridge instance's writer. */
type Writer = { readonly file: string; rewrite(): void }
/** A record write still waiting for a held file; `by` asked for it, `claimedBy` is the pid on disk when it did. */
type Pending = { body: string; by: Writer; claimedBy: number | undefined; attempt: number; closing?: boolean; timer?: NodeJS.Timeout }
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
  FLASH_PACKAGE,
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
function replaceFile(file: string, body: string, by: Writer, closing = false): void {
  const pending = pendingWrites()
  stop(pending.get(file))
  const write: Pending = { body, by, claimedBy: recordedPid(file), attempt: 0, closing }
  pending.set(file, write)
  attemptWrite(file, write)
}

function attemptWrite(file: string, write: Pending): void {
  const pending = pendingWrites()
  write.timer = undefined
  if (pending.get(file) !== write) return
  if (write.closing) {
    if (instances().live.some(live => live.file === file)) {
      pending.delete(file)
      return
    }
    const pid = recordedPid(file)
    if (pid !== undefined && pid !== process.pid) {
      pending.delete(file)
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
  pending.delete(file)
}

function stop(write: Pending | undefined): void {
  if (write?.timer !== undefined) clearTimeout(write.timer)
  if (write !== undefined) write.timer = undefined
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
function replaceClosing(file: string, body: string, by: Writer): void {
  replaceFile(file, body, by, true)
}

/**
 * Keep the activation record of one bridge instance. `arm()` starts it once
 * the bridge is installed; `ready` is first written one turn after the
 * plugin's fiber is active, so bindings that settle in the same turn (Smart
 * Flash) are already in it.
 */
function installActivation(ctx: Context, registry: CapabilityRegistry, file: string) {
  const self = ctx.fiber
  const shared = instances()
  let armed = false
  let ready = false
  let closed = false
  let timer: NodeJS.Immediate | undefined

  const record = (phase: ActivationPhase) => JSON.stringify(activationRecord(ctx, phase)) + '\n'
  const write = (phase: ActivationPhase) => replaceFile(file, record(phase), writer)
  // The newest live instance of this process for the same record writes it.
  const peers = () => shared.live.filter(writer => writer.file === file)
  const owner = () => peers().at(-1) === writer
  // A newer process that claimed the record keeps it; this one no longer reports there.
  const ours = () => {
    const pid = recordedPid(file)
    return pid === undefined || pid === process.pid
  }
  const writer: Writer = {
    file,
    rewrite() {
      if (!closed && ready && owner() && ours()) write('ready')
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
    return () => {
      closed = true
      unsubscribe()
      if (timer !== undefined) clearImmediate(timer)
      timer = undefined
      dropPending(file, writer)
      const wasOwner = owner()
      const index = shared.live.indexOf(writer)
      if (index >= 0) shared.live.splice(index, 1)
      const successor = peers().at(-1)
      if (successor !== undefined) {
        // Another live instance of this process takes the record back.
        if (wasOwner) successor.rewrite()
        return
      }
      if (ours()) replaceClosing(file, record('closed'), writer)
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
