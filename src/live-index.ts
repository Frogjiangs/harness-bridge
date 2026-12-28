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
 * reports incompatible interfaces before opening the journal. Otherwise it
 * holds `{ ...inspectHost(ctx), pid, at, phase }`, written atomically
 * once the plugin is active (`ready`), again whenever a reported capability
 * changes, and on unload (`closed`). Within one process only the newest live
 * instance writes it, and an instance closing never overwrites the record of a
 * newer instance or of another process. It is a self-report for the local CLI:
 * it holds no identity, session, pairing, command, message, path, configuration
 * or credential, and a write failure never affects the bridge.
 */
import type { Context } from '@deepseek-ai/cordis'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { prepareConnector, desktopNodePath } from './live-connector.ts'
import { selectInstalledConnector } from './device-maintenance.ts'
import { JobStore } from './store.ts'
import { installLiveDesktop } from './live-desktop.ts'
import { guardedDesktop, installActivation } from './activation.ts'
import {
  ACTIVATION_DIR, ACTIVATION_FILE, FLASH_CAPABILITY, SUBSCRIPTIONS_SERVICE,
  attachCapabilities, bridgeVersion, flashState,
  type CapabilityRegistry,
} from './live-service.ts'

export { installActivation }
export const name = 'harness-bridge-live'
/** The inner desktop fiber owns the native injections, including teardown and rebinding. */
export const inject: string[] = []
/** The live job journal, beside (never inside) the simulation's `desktop-jobs.sqlite` and `simulation.sqlite`. */
export const LIVE_JOBS_FILE = 'live-desktop-jobs.sqlite'

/** Where the activation record of this DSH home is. */
export function activationPath(): string {
  return dshPath('state', ...ACTIVATION_DIR, ACTIVATION_FILE)
}

export function apply(owner: Context): void {
  guardedDesktop(owner, ctx => startDesktop(ctx, owner))
}

function startDesktop(ctx: Context, owner: Context) {
  const dir = dshPath('state', ...ACTIVATION_DIR)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const registry = attachCapabilities(ctx, owner.fiber)
  const activation = installActivation(ctx, registry, join(dir, ACTIVATION_FILE))
  const jobs = new JobStore(join(dir, LIVE_JOBS_FILE))
  ctx.effect(() => () => jobs.close(), 'harness-bridge: close live jobs')
  let node: string | undefined
  installLiveDesktop(ctx, jobs, Date.now, dir, {
    connectorCliPath: () => {
      const selected = selectInstalledConnector({ deviceDir: dir })
      return selected?.tooOld ? null : selected?.entry
    },
    connectorNodePath: () => node,
  })
  setImmediate(() => {
    void prepareConnector(dir, join(import.meta.dirname, 'connector'), bridgeVersion())
    void desktopNodePath().then(path => { node = path })
  })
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
