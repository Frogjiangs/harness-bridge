/**
 * Live DSH Desktop host: the pairing host of desktop.ts with the Smart Flash
 * subscription port. The local-owner pairing, named-pipe link, idempotent
 * submission, wait, expiry and revocation contracts apply unchanged. What
 * differs is what the host serves:
 * - the agent entry admits only `smart-flash-live/flash-1214` (live-agent.ts);
 * - health, panel views and job records report `simulation:false`;
 * - jobs live under their own `live:` scope (and, from live-index.ts, in their
 *   own file), so no simulated record, review or result is visible here;
 * - the route projection is the live view's pick, what is in flight, what ran
 *   last and the meters, read as it stands (never a refresh). A pick goes to
 *   `service.pick` for the bound session only, with the owner's send
 *   permission, while it is idle.
 * Smart Flash is optional: without its service the panel still answers, with
 * the session's reason `subscription-unavailable` and no route section, and a
 * route read fails with `SUBSCRIPTION_UNAVAILABLE`. The service is called
 * synchronously and never awaited, so neither a panel action nor a T3 route
 * read can be held by it; an answer that is not ready at once (a promise) is
 * a contract breach and reads as unavailable.
 * Nothing here imports or registers a simulator, ledger, wallet or provider.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createDesktopHost, type DesktopHostOptions, type DesktopPort } from './desktop.ts'
import { liveDesktopAgent } from './live-agent.ts'
import { SUBSCRIPTIONS_SERVICE, isLivePick, liveRoute, subscriptionsOf, type LiveRouteView, type SmartFlashSubscriptions } from './live-service.ts'
export type { SmartFlashSubscriptions } from './live-service.ts'
import { isValidPick } from './protocol.ts'
import type { JobStore } from './store.ts'
import { PARALLEL_MAX } from './workers.ts'

/** Job scope prefix of the live host. The simulation host uses `desktop:`. */
export const LIVE_SCOPE = 'live:'

/** A promise where a synchronous answer is due: never awaited, and its eventual rejection is absorbed. */
function pending(value: unknown): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false
  let then: unknown
  try {
    then = (value as { then?: unknown }).then
  } catch {
    return true
  }
  if (typeof then !== 'function') return false
  try {
    void Promise.resolve(value).catch(() => {})
  } catch { /* nothing more to absorb */ }
  return true
}

/**
 * Install the live host on `ctx`: the owner's panel RPC and, per enabled
 * session, one local listener. Nothing is enabled, paired or sendable until the
 * local owner acts in the panel.
 * @param ctx - plugin context; the subscription service is read from it on every use.
 * @param db - the live job journal.
 * @param now - clock, for expiry.
 * @param deviceDir - where desktop.ts keeps the remembered local device, when the host keeps one.
 */
/** How long one reading of Smart Flash's subscription lines (`lines` in its projection) is reused. */
export const LINES_TTL_MS = 5_000

export type LiveDesktopPort = DesktopPort & {
  /** 0.2.21: coalesced notification when Smart Flash reports subscription capacity increase, line recovery, or limit change. */
  onCapacity?(cb: () => void): () => void
}

/** Build the live DesktopPort (separated for focused testing of `flashTotal` and `onCapacity`). */
export function createLiveDesktopPort(
  ctx: Context,
  now = Date.now,
  extra: Pick<DesktopPort, 'workerHost' | 'flashTotal'> = {},
): LiveDesktopPort {
  const subscriptions = () => subscriptionsOf(ctx)
  const lineCache = new Map<string, { at: number; total: number | undefined; servesT3: boolean | undefined; version: number | undefined }>()

  function readCachedProjection(sessionId: string): { total: number | undefined; servesT3: boolean | undefined } {
    const service = subscriptions()
    if (service === undefined) {
      lineCache.clear()
      return { total: undefined, servesT3: undefined }
    }
    const at = now()
    let version: number | undefined
    try { version = service.linesVersion?.() } catch { version = undefined }
    const cached = lineCache.get(sessionId)
    if (cached !== undefined && at >= cached.at && at - cached.at < LINES_TTL_MS && cached.version === version) {
      return { total: cached.total, servesT3: cached.servesT3 }
    }
    let total: number | undefined
    let servesT3: boolean | undefined
    let view: unknown
    try { view = service.view(sessionId) } catch { view = undefined }
    if (view !== undefined && !pending(view) && typeof view === 'object' && view !== null) {
      const lines = (view as { lines?: unknown }).lines
      if (typeof lines === 'number' && Number.isInteger(lines) && lines > 0 && lines <= PARALLEL_MAX) total = lines
      const flag = (view as { officialBalanceServesT3?: unknown }).officialBalanceServesT3
      if (typeof flag === 'boolean') servesT3 = flag
    }
    lineCache.set(sessionId, { at, total, servesT3, version })
    return { total, servesT3 }
  }

  // 0.2.21 C3: single coalesced subscription to Smart Flash's `onLinesChanged`, rebound across Flash reloads.
  const capacityListeners = new Set<() => void>()
  let stopLines: (() => void) | undefined
  let stopServiceWatch: (() => void) | undefined
  let notifyScheduled = false
  let notifying = false
  let closed = false

  function emitCapacity(): void {
    lineCache.clear()
    if (closed || notifying || notifyScheduled || !capacityListeners.size) return
    notifyScheduled = true
    queueMicrotask(() => {
      notifyScheduled = false
      if (closed || !capacityListeners.size) return
      notifying = true
      try {
        for (const cb of [...capacityListeners]) {
          try { cb() } catch { /* listener failure cannot break dispatch */ }
        }
      } finally {
        notifying = false
      }
    })
  }

  function detachLines(): void {
    const stop = stopLines
    stopLines = undefined
    try { stop?.() } catch { /* already withdrawn */ }
  }

  function bindLines(announce = false): void {
    detachLines()
    if (closed || !capacityListeners.size) return
    const service = subscriptions()
    if (service === undefined) {
      lineCache.clear()
      return
    }
    try {
      stopLines = service.onLinesChanged?.(() => emitCapacity())
    } catch {
      stopLines = undefined
    }
    if (announce) emitCapacity()
  }

  function ensureServiceWatch(): void {
    if (stopServiceWatch !== undefined) return
    const events = ctx as unknown as { on?: (event: string, listener: (name: string) => void) => () => void }
    if (typeof events.on === 'function') {
      try {
        stopServiceWatch = events.on('internal/service', serviceName => {
          if (serviceName === SUBSCRIPTIONS_SERVICE && capacityListeners.size) bindLines(true)
        })
      } catch { /* minimal context */ }
    }
  }

  if (typeof (ctx as unknown as { effect?: unknown }).effect === 'function') {
    ctx.effect(() => () => {
      closed = true
      capacityListeners.clear()
      detachLines()
      try { stopServiceWatch?.() } catch { /* ignore */ }
      stopServiceWatch = undefined
      lineCache.clear()
    }, 'harness-bridge: release live capacity listeners')
  }

  /** A failure leaves the host as a fixed code, never as Smart Flash's own message. */
  function project(service: SmartFlashSubscriptions, sessionId: string, readOnly: boolean): LiveRouteView {
    let view: unknown
    try {
      view = service.view(sessionId)
    } catch {
      throw Error('ROUTE_UNAVAILABLE')
    }
    if (pending(view)) throw Error('ROUTE_UNAVAILABLE')
    try {
      return liveRoute(view, { readOnly })
    } catch {
      throw Error('ROUTE_UNAVAILABLE')
    }
  }

  return {
    agent: liveDesktopAgent(ctx, subscriptions),
    live: true,
    scope: LIVE_SCOPE,
    workerHost: extra.workerHost,
    /** Subscription requests Smart Flash can run at once right now (learned limits included, pay-as-you-go never).
     * It comes in the stable projection: the full view with its channels does not cross to the Bridge. */
    // Smart Flash rescans its providers for every projection and the dispatcher asks often:
    // one reading is reused for LINES_TTL_MS (and invalidated immediately by `onCapacity` / `linesVersion`).
    flashTotal: extra.flashTotal ?? (sessionId => readCachedProjection(sessionId).total),
    onCapacity(cb) {
      if (closed) return () => {}
      const wasEmpty = capacityListeners.size === 0
      capacityListeners.add(cb)
      if (wasEmpty) {
        ensureServiceWatch()
        bindLines(false)
      }
      return () => {
        capacityListeners.delete(cb)
        if (!capacityListeners.size) {
          detachLines()
          try { stopServiceWatch?.() } catch { /* ignore */ }
          stopServiceWatch = undefined
        }
      }
    },
    officialBalance: () => { try { return subscriptions()?.officialBalanceEnabled?.() === true } catch { return false } },
    officialBalanceServesT3: sessionId => readCachedProjection(sessionId).servesT3,
    refresh: () => {
      const service = subscriptions()
      if (service === undefined) return
      lineCache.clear()
      try {
        const result: unknown = service.refresh?.()
        pending(result)
      } catch { /* non-blocking best-effort */ }
    },
    observe: (id, receive, options) => subscriptions()?.observeDispatch?.(id, receive, options),
    followPick: (sessionId, parentSessionId) => { try { subscriptions()?.followPick?.(sessionId, parentSessionId) } catch { /* ignore */ } },
    observeWait: (id, receive) => subscriptions()?.observeWait?.(id, receive),
    async route(sessionId, pick, write) {
      const service = subscriptions()
      if (service === undefined) throw Error('SUBSCRIPTION_UNAVAILABLE')
      if (pick !== undefined) {
        if (!isLivePick(pick) || !isValidPick(pick)) throw Error('INVALID_ROUTE')
        if (pick !== 'auto') {
          let current: unknown
          try { current = service.view(sessionId) } catch { current = undefined }
          if (current !== undefined && !pending(current) && typeof current === 'object' && current !== null) {
            const obj = current as Record<string, unknown>
            if (Array.isArray(obj.subscriptionRoutes)) {
              if (!obj.subscriptionRoutes.includes(pick)) throw Error('ROUTE_REFUSED')
            } else if (Array.isArray(obj.channels)) {
              const ch = (obj.channels as Array<Record<string, unknown>>).find(c => c !== null && typeof c === 'object' && c.id === pick)
              if (ch && ch.billing !== 'subscription') throw Error('ROUTE_REFUSED')
            }
          }
        }
        let answer: unknown
        try {
          // Only T3 picks through the bridge: the owner picks in Smart Flash's own panel.
          answer = service.pick(sessionId, pick, 't3')
        } catch {
          throw Error('ROUTE_REFUSED')
        }
        // An unconfirmed pick is not reported as made.
        if (pending(answer)) throw Error('ROUTE_REFUSED')
        lineCache.delete(sessionId)
      }
      // Read-only peers (write !== true) never receive user-defined account names.
      return project(service, sessionId, !write)
    },
    async snapshot(sessionId) {
      const service = subscriptions()
      if (service === undefined) return undefined
      try {
        return project(service, sessionId, false)
      } catch {
        return undefined
      }
    },
  }
}

export function installLiveDesktop(ctx: Context, db: JobStore, now = Date.now, deviceDir?: string,
  extra: Pick<DesktopPort, 'workerHost' | 'flashTotal'> & DesktopHostOptions = {}) {
  const port = createLiveDesktopPort(ctx, now, extra)
  return createDesktopHost(ctx, port, db, now, deviceDir, extra)
}
