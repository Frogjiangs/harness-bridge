/**
 * A06 unit tests: activation records, the old `router` field, the diagnosis
 * table and the bridge_health handler around a stub client. No link, no DSH,
 * no user home: records live in a temp home or behind injected probes.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LocalLinkError } from '../../../src/local-link.ts'
import {
  BOOT_SLACK_MS, BRIDGE_ACTIVATION, DIAGNOSTIC_STATES, HealthProbeError, NEXT, UPGRADE_PLUGIN, createDesktopHealth,
  defaultProbes, diagnose, hostEvidence, isOlderVersion, routerHealth,
  type ClientView, type DiagnoseInput, type Diagnostics, type HostEvidence, type HostProbes,
} from '../../../src/health-report.ts'
import { bridgeRecord, deadPid, legacyRecord, liveHealth, tempHome } from './fake-host.ts'

const ALIVE = 4242
const BOOT = Date.now() - 3_600_000
/** Probes over the real files of a temp home; pid 4242 runs, 7 cannot be checked, any other pid is gone. */
const probes: HostProbes = {
  alive: pid => pid === ALIVE ? true : pid === 7 ? undefined : false,
  bootedAt: () => BOOT,
  read: defaultProbes.read,
}

const homes: Array<ReturnType<typeof tempHome>> = []
function home() {
  const h = tempHome()
  homes.push(h)
  return h
}
afterEach(() => { for (const h of homes.splice(0)) h.remove() })

const KEYS = new Set(['state', 'next', 'version', 'flashAvailable', 'capabilities'])
const TEXTS = new Set<string>(Object.values(NEXT))

/** The contract every diagnosis keeps, whatever the input. */
function contract(d: Diagnostics) {
  expect(Object.keys(d).every(key => KEYS.has(key))).toBe(true)
  expect(DIAGNOSTIC_STATES).toContain(d.state)
  expect(TEXTS.has(d.next)).toBe(true)
  return d
}

describe('activation records', () => {
  it('no record at all is absent', () => {
    expect(hostEvidence(home().home, probes)).toEqual({ status: 'absent' })
  })

  it('a live A01 record is loaded, with its version, Flash state and capabilities', () => {
    const h = home()
    h.bridge(bridgeRecord(ALIVE))
    expect(hostEvidence(h.home, probes)).toEqual({
      status: 'loaded', source: 'bridge', version: '0.3.0-r6', flashAvailable: true,
      capabilities: [{ id: 'smart-flash.subscriptions', available: true, version: '0.2.1' }, { id: 'dsh.sessions', available: true }],
    })
  })

  it('an A01 record of a gone process, or one written before this boot, never reads as loaded', () => {
    const h = home()
    h.bridge(bridgeRecord(99))
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'exited', source: 'bridge' })
    // A pid reused after a reboot: the process runs, but it is not the one that wrote the record.
    h.bridge(bridgeRecord(ALIVE, 'ready', { at: BOOT - BOOT_SLACK_MS - 1 }))
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'exited', source: 'bridge' })
    // Within the clock slack the pid decides.
    h.bridge(bridgeRecord(ALIVE, 'ready', { at: BOOT - BOOT_SLACK_MS + 60_000 }))
    expect(hostEvidence(h.home, probes).status).toBe('loaded')
  })

  it('a pid that cannot be checked is unverified, not loaded', () => {
    const h = home()
    h.bridge(bridgeRecord(7))
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'unverified', source: 'bridge' })
  })

  it('a closed A01 record of a live process keeps only the version', () => {
    const h = home()
    h.bridge(bridgeRecord(ALIVE, 'closed'))
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'closed', source: 'bridge', version: '0.3.0-r6' })
  })

  it('reports Flash separately after Bridge unload without treating either plugin as a connection', () => {
    const h = home()
    h.bridge(bridgeRecord(ALIVE, 'closed', {flashAvailable:false}))
    for (const phase of ['panel', 'closed']) {
      h.legacy({ ...legacyRecord(ALIVE, phase), version: '0.2.10' })
      const host = hostEvidence(h.home, probes)
      expect(diagnose({host})).toEqual({
        state: 'unavailable', next: NEXT.bridgeClosed, version: '0.3.0-r6', flashAvailable: phase === 'panel',
      })
    }
    h.legacy({ ...legacyRecord(ALIVE+1), version: '0.2.10' })
    expect(hostEvidence(h.home, {...probes, alive: () => true})).not.toHaveProperty('flashAvailable')
  })

  it('malformed A01 records are unreadable, field by field', () => {
    const h = home()
    const bad: unknown[] = [
      'not json', '[]', 'null', '{"pid":4242}',
      bridgeRecord(ALIVE, 'ready', { pid: '4242' }),
      bridgeRecord(ALIVE, 'ready', { pid: -1 }),
      bridgeRecord(ALIVE, 'ready', { phase: 'starting' }),
      bridgeRecord(ALIVE, 'ready', { at: 'now' }),
      bridgeRecord(ALIVE, 'ready', { bridgeVersion: 'C:\\Users\\someone' }),
      bridgeRecord(ALIVE, 'ready', { flashAvailable: 'yes' }),
    ]
    for (const record of bad) {
      h.bridge(record)
      expect(hostEvidence(h.home, probes), JSON.stringify(record)).toEqual({ status: 'unreadable', source: 'bridge' })
    }
  })

  it('a record caught mid-write is read once more', () => {
    const h = home()
    const full = JSON.stringify(bridgeRecord(ALIVE))
    let reads = 0
    const racing: HostProbes = { ...probes, read: path => path.endsWith(join(...BRIDGE_ACTIVATION)) && reads++ === 0 ? full.slice(0, 20) : probes.read(path) }
    h.bridge(full)
    expect(hostEvidence(h.home, racing).status).toBe('loaded')
    expect(reads).toBe(2)
  })

  it('an oversized or unreadable record is unreadable', () => {
    const h = home()
    h.bridge({ ...bridgeRecord(ALIVE), padding: 'x'.repeat(70 * 1024) })
    expect(hostEvidence(h.home, probes).status).toBe('unreadable')
    const failing: HostProbes = { ...probes, read: () => { throw Object.assign(Error('denied'), { code: 'EACCES' }) } }
    expect(hostEvidence(h.home, failing).status).toBe('unreadable')
  })

  it('capabilities keep valid, distinct entries only; values are never copied raw', () => {
    const h = home()
    h.bridge(bridgeRecord(ALIVE, 'ready', {
      capabilities: [
        { id: 'smart-flash.subscriptions', available: true, version: '0.2.1' },
        { id: 'smart-flash.subscriptions', available: false },
        { id: 'C:/Users/someone', available: true },
        { id: 'Dsh.Upper', available: true },
        { id: 'dsh.llm', available: 'yes' },
        { id: 'dsh.agents', available: true, version: '/etc/passwd', note: 'dropped' },
        'dsh.remote', null,
      ],
    }))
    expect(hostEvidence(h.home, probes).capabilities).toEqual([
      { id: 'smart-flash.subscriptions', available: true, version: '0.2.1' },
      { id: 'dsh.agents', available: true },
    ])
    h.bridge(bridgeRecord(ALIVE, 'ready', { capabilities: Array.from({ length: 40 }, (_, i) => ({ id: `cap.n${i}`, available: true })) }))
    expect(hostEvidence(h.home, probes).capabilities).toHaveLength(32)
  })

  it('0.2.1 Smart Flash records: live phases are loaded, closed is closed, others are not', () => {
    const h = home()
    for (const phase of ['ready', 'panel', 'request']) {
      h.legacy(legacyRecord(ALIVE, phase))
      expect(hostEvidence(h.home, probes)).toEqual({ status: 'loaded', source: 'legacy', flashAvailable: true })
    }
    h.legacy(legacyRecord(ALIVE, 'closed'))
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'closed', source: 'legacy', flashAvailable: false })
    h.legacy(legacyRecord(99))
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'exited', source: 'legacy' })
    h.legacy({ ...legacyRecord(ALIVE), mode: 'simulation' })
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'unreadable', source: 'legacy' })
    // Its version is Smart Flash's, never reported as the bridge's.
    h.legacy(legacyRecord(ALIVE))
    expect(hostEvidence(h.home, probes).version).toBeUndefined()
  })

  it('a live A01 record decides; a stale one yields to a live 0.2.1 record (rollback)', () => {
    const h = home()
    h.legacy(legacyRecord(ALIVE))
    h.bridge(bridgeRecord(99))
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'loaded', source: 'legacy', flashAvailable: true })
    // The bridge was disabled in the running DSH while Smart Flash stayed: the bridge's word wins.
    h.bridge(bridgeRecord(ALIVE, 'closed'))
    expect(hostEvidence(h.home, probes).status).toBe('closed')
    expect(hostEvidence(h.home, probes).source).toBe('bridge')
    h.bridge(bridgeRecord(ALIVE))
    expect(hostEvidence(h.home, probes).source).toBe('bridge')
  })

  it('failing both records, the least conclusive finding is kept', () => {
    const h = home()
    h.bridge(bridgeRecord(99))
    h.legacy('garbage')
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'unreadable', source: 'legacy' })
    h.legacy(legacyRecord(7))
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'unverified', source: 'legacy' })
    h.legacy(legacyRecord(98))
    expect(hostEvidence(h.home, probes)).toEqual({ status: 'exited', source: 'bridge' })
  })

  it('the real probes: this process is never the host, a just-exited child is gone', async () => {
    expect(defaultProbes.alive(process.pid)).toBe(false)
    expect(defaultProbes.alive(await deadPid())).toBe(false)
    expect(defaultProbes.bootedAt()).toBeLessThanOrEqual(Date.now())
    expect(defaultProbes.read(join(home().home, 'missing.json'))).toBeUndefined()
  })
})

describe('router (the field bridge_health always had)', () => {
  it('keeps its old values', () => {
    const h = home()
    expect(routerHealth(h.home, probes)).toEqual({ host: 'not-confirmed' })
    h.legacy(legacyRecord(ALIVE))
    expect(routerHealth(h.home, probes)).toEqual({ host: 'started', panelSeen: false, requestSeen: false })
    h.legacy({ ...legacyRecord(ALIVE, 'request'), registered: false, panel: true, admitted: true })
    expect(routerHealth(h.home, probes)).toEqual({ host: 'starting', panelSeen: true, requestSeen: true })
    h.legacy(legacyRecord(ALIVE, 'closed'))
    expect(routerHealth(h.home, probes)).toEqual({ host: 'inactive' })
    h.legacy({ ...legacyRecord(ALIVE), mode: 'other' })
    expect(routerHealth(h.home, probes)).toEqual({ host: 'inactive' })
    h.legacy(legacyRecord(99))
    expect(routerHealth(h.home, probes)).toEqual({ host: 'not-confirmed' })
    h.legacy({ ...legacyRecord(ALIVE), at: BOOT - BOOT_SLACK_MS - 1 })
    expect(routerHealth(h.home, probes)).toEqual({ host: 'not-confirmed' })
    h.legacy('null')
    expect(routerHealth(h.home, probes)).toEqual({ host: 'not-confirmed' })
  })
})

const loaded: HostEvidence = { status: 'loaded', source: 'bridge', version: '0.3.0-r6', flashAvailable: true, capabilities: [{ id: 'dsh.sessions', available: true }] }
const noFlash: HostEvidence = { ...loaded, flashAvailable: false }
const legacy: HostEvidence = { status: 'loaded', source: 'legacy', flashAvailable: true }
const absent: HostEvidence = { status: 'absent' }
const exited: HostEvidence = { status: 'exited', source: 'bridge' }
const fresh: ClientView = { paired: false, pending: false }
const lost = (ended?: string): ClientView => ({ paired: false, pending: false, error: 'LINK_LOST', ...(ended ? { ended } : {}) })
const failed = (error: string, ended?: string): ClientView => ({ paired: false, pending: false, error, ...(ended ? { ended } : {}) })
const ok = (reply: unknown) => ({ ok: true as const, reply })
const fail = (code?: string, reason?: string) => ({ ok: false as const, ...(code ? { code } : {}), ...(reason ? { reason } : {}) })
/** desktop.ts's `parallel` for a remembered grant: `max` is already the effective number of work-session slots. */
const par = (max: unknown = 3, enabled = true) => ({ enabled, max, running: 0, queued: 0, folders: false })
/** The main session cannot take a turn now; `parallel` absent is a plugin from before 0.2.19. */
const paused = (sessionState: string, parallel?: unknown, extra: Record<string, unknown> = {}) =>
  ok({ ...liveHealth(true), flashAvailable: true, canSendNow: false, sessionState, ...(parallel === undefined ? {} : { parallel }), ...extra })

describe('diagnosis', () => {
  const table: Array<[string, DiagnoseInput, Diagnostics['state'], string]> = [
    // Paired: the peer's reply is the only way to ready / read-only.
    ['peer with send permission', { host: loaded, probe: ok(liveHealth(true)) }, 'ready', NEXT.ready],
    ['paired, current turn active', { host: loaded, probe: ok({ ...liveHealth(true), canSendNow:false, sessionState:'busy' }) }, 'ready', NEXT.sessionBusy],
    ['paired, previous outcome unverified', { host: loaded, probe: ok({ ...liveHealth(true), canSendNow:false, sessionState:'review-required' }) }, 'ready', NEXT.sessionReview],
    ['paired, not accepting jobs', { host: loaded, probe: ok({ ...liveHealth(true), canSendNow:false }) }, 'ready', NEXT.sessionUnavailable],
    ['remembered but cold', { host: loaded, rememberedMode:true, probe: ok({ ...liveHealth(true), canSendNow:false, sessionState:'session-not-live' }) }, 'ready', NEXT.coldSession],
    ['busy cannot mask read-only permission', { host: loaded, probe: ok({ ...liveHealth(false), canSendNow:false, sessionState:'busy' }) }, 'read-only', NEXT.readOnly],
    // Only the main session is paused: a remembered grant that may send, with Flash and a free work-session slot, can start independent work.
    ['remembered, main busy, a work-session slot free', { host: loaded, rememberedMode: true, probe: paused('busy', par()) }, 'ready', NEXT.mainBusyParallel],
    ['remembered, main held for review, a work-session slot free', { host: loaded, rememberedMode: true, probe: paused('review-required', par()) }, 'ready', NEXT.mainReviewParallel],
    ['remembered, main held, one slot, no record', { host: absent, rememberedMode: true, probe: paused('review-required', par(1)) }, 'ready', NEXT.mainReviewParallel],
    ['remembered, main held, parallel switched off', { host: loaded, rememberedMode: true, probe: paused('review-required', par(4, false)) }, 'ready', NEXT.sessionReview],
    ['remembered, main busy, parallel switched off', { host: loaded, rememberedMode: true, probe: paused('busy', par(4, false)) }, 'ready', NEXT.sessionBusy],
    ['manual pairing, main busy, host says parallel', { host: loaded, probe: paused('busy', par()) }, 'ready', NEXT.sessionBusy],
    ['manual pairing, main held, host says parallel', { host: loaded, probe: paused('review-required', par()) }, 'ready', NEXT.sessionReview],
    ['remembered read-only, main held', { host: loaded, rememberedMode: true, probe: paused('review-required', par(), { write: false }) }, 'read-only', NEXT.rememberedReadOnly],
    ['remembered, main busy, no slot', { host: loaded, rememberedMode: true, probe: paused('busy', par(0)) }, 'ready', NEXT.sessionBusy],
    ['remembered, main held, no slot', { host: loaded, rememberedMode: true, probe: paused('review-required', par(0)) }, 'ready', NEXT.sessionReview],
    ['remembered, main held, slot count not a number', { host: loaded, rememberedMode: true, probe: paused('review-required', par('3')) }, 'ready', NEXT.sessionReview],
    ['remembered, main held, slot count negative', { host: loaded, rememberedMode: true, probe: paused('review-required', par(-1)) }, 'ready', NEXT.sessionReview],
    ['remembered, older plugin without parallel, main held', { host: loaded, rememberedMode: true, probe: paused('review-required') }, 'ready', NEXT.sessionReview],
    ['remembered, older plugin without parallel, main busy', { host: loaded, rememberedMode: true, probe: paused('busy') }, 'ready', NEXT.sessionBusy],
    ['remembered, main held, Flash unavailable', { host: loaded, rememberedMode: true, probe: paused('review-required', par(), { flashAvailable: false }) }, 'ready', NEXT.readyWithoutFlash],
    ['remembered, main held, Flash not confirmed', { host: absent, rememberedMode: true, probe: ok({ ...liveHealth(true), canSendNow: false, sessionState: 'review-required', parallel: par() }) }, 'ready', NEXT.sessionReview],
    ['remembered, main cold, slot free', { host: loaded, rememberedMode: true, probe: paused('session-not-live', par()) }, 'ready', NEXT.coldSession],
    ['peer with send permission, no record', { host: absent, probe: ok(liveHealth(true)) }, 'ready', NEXT.ready],
    ['peer with send permission, Flash unavailable', { host: noFlash, probe: ok(liveHealth(true)) }, 'ready', NEXT.readyWithoutFlash],
    ['peer says Flash is back', { host: noFlash, probe: ok({ ...liveHealth(true), flashAvailable: true }) }, 'ready', NEXT.ready],
    ['peer without send permission', { host: loaded, probe: ok(liveHealth(false)) }, 'read-only', NEXT.readOnly],
    ['read-only peer, Flash unavailable', { host: noFlash, probe: ok(liveHealth(false)) }, 'read-only', NEXT.readOnlyWithoutFlash],
    ['peer reports a simulation', { host: loaded, probe: ok({ ...liveHealth(true), simulation: true }) }, 'unavailable', NEXT.wrongPeer],
    ['peer serves another target', { host: loaded, probe: ok({ ...liveHealth(true), target: 'acp' }) }, 'unavailable', NEXT.wrongPeer],
    ['peer reply is not an object', { host: loaded, probe: ok(null) }, 'unavailable', NEXT.wrongPeer],
    ['peer not ready', { host: loaded, probe: ok({ ...liveHealth(true), ready: false }) }, 'unknown', NEXT.hostNotReady],
    ['owner revoked', { host: loaded, probe: fail('E_LINK_REVOKED', 'revoked') }, 'disconnected', NEXT.revokedByOwner],
    ['grant expired (link)', { host: loaded, probe: fail('E_LINK_REVOKED', 'expired') }, 'disconnected', NEXT.expired],
    ['revoked, reason unknown', { host: loaded, probe: fail('E_LINK_REVOKED') }, 'disconnected', NEXT.authLost],
    ['remembered grant revoked during a probe', { host: loaded, probe: fail('E_LINK_REVOKED', 'revoked'), rememberedMode: true }, 'disconnected', NEXT.rememberedRequired],
    ['grant expired (host)', { host: loaded, probe: fail('PAIR_EXPIRED') }, 'disconnected', NEXT.expired],
    ['host no longer knows the peer', { host: loaded, probe: fail('UNPAIRED') }, 'disconnected', NEXT.authLost],
    ['listener closed in order', { host: loaded, probe: fail('E_LINK_CLOSED', 'closing') }, 'disconnected', NEXT.hostClosedLink],
    ['link failed', { host: absent, probe: fail('E_LINK_CLOSED') }, 'disconnected', NEXT.linkLost],
    ['link failed, host exited', { host: exited, probe: fail('E_LINK_CLOSED') }, 'unavailable', NEXT.hostExited],
    ['host did not answer in time', { host: loaded, probe: fail('E_LINK_TIMEOUT') }, 'unknown', NEXT.probeTimeout],
    ['request slots full', { host: loaded, probe: fail('E_LINK_BUSY', 'control-lane-full') }, 'unknown', NEXT.probeBusy],
    ['unexplained failure', { host: loaded, probe: fail() }, 'unknown', NEXT.probeFailed],
    ['paired yet unprobed', { host: loaded, client: { paired: true, pending: false } }, 'unknown', NEXT.probeFailed],
    // Not paired.
    ['pairing awaits the owner', { host: absent, client: { paired: false, pending: true } }, 'unpaired', NEXT.confirmCode],
    ['host exited', { host: exited, client: fresh }, 'unavailable', NEXT.hostExited],
    ['host exited after a loss', { host: exited, client: lost('link-lost') }, 'unavailable', NEXT.hostExited],
    ['bridge disabled', { host: { status: 'closed', source: 'bridge', version: '0.3.0-r6' }, client: fresh }, 'unavailable', NEXT.bridgeClosed],
    ['Smart Flash disabled (0.2.1)', { host: { status: 'closed', source: 'legacy', flashAvailable: false }, client: fresh }, 'unavailable', NEXT.flashClosed],
    ['closed by this client', { host: loaded, client: { ...fresh, ended: 'closed' } }, 'disconnected', NEXT.closedHere],
    ['revoked by the owner', { host: loaded, client: lost('revoked') }, 'disconnected', NEXT.revokedByOwner],
    ['grant expired', { host: loaded, client: lost('expired') }, 'disconnected', NEXT.expired],
    ['listener went away', { host: loaded, client: lost('host-closed') }, 'disconnected', NEXT.hostClosedLink],
    ['pipe failed', { host: loaded, client: lost('link-lost') }, 'disconnected', NEXT.linkLost],
    ['protocol failure on a link', { host: loaded, client: lost('protocol') }, 'disconnected', NEXT.linkLost],
    ['protocol failure while pairing', { host: loaded, client: failed('E_LINK_PROTOCOL', 'protocol') }, 'unpaired', NEXT.handshake],
    ['owner refused', { host: loaded, client: failed('E_LINK_REJECTED', 'rejected') }, 'unpaired', NEXT.pairRefused],
    ['nobody confirmed in time', { host: absent, client: failed('E_LINK_TIMEOUT', 'pair-timeout') }, 'unpaired', NEXT.pairRefused],
    ['nobody listens, host loaded', { host: loaded, client: failed('E_LINK_UNAVAILABLE', 'unreachable') }, 'unpaired', NEXT.noListener],
    ['nobody listens, host unknown', { host: absent, client: failed('E_LINK_UNAVAILABLE', 'unreachable') }, 'unavailable', NEXT.unreachable],
    ['no free peer slot', { host: loaded, client: failed('E_LINK_BUSY', 'busy') }, 'unpaired', NEXT.hostFull],
    ['device keys differ', { host: loaded, client: failed('E_LINK_PROTOCOL', 'device-key') }, 'unpaired', NEXT.deviceKey],
    ['identity proof failed', { host: loaded, client: failed('LINK_FAILED', 'unverified') }, 'unpaired', NEXT.unverifiedPeer],
    ['not the live desktop host', { host: loaded, client: failed('LINK_FAILED', 'unexpected-peer') }, 'unpaired', NEXT.unverifiedPeer],
    ['pairing cancelled here', { host: loaded, client: { ...fresh, ended: 'cancelled' } }, 'loaded', NEXT.loaded],
    // A client without `ended` (before A03) is read by `error`.
    ['old client: link lost', { host: loaded, client: lost() }, 'disconnected', NEXT.linkLost],
    ['old client: refused', { host: loaded, client: failed('E_LINK_REJECTED') }, 'unpaired', NEXT.pairRefused],
    ['old client: nobody listens', { host: loaded, client: failed('E_LINK_UNAVAILABLE') }, 'unpaired', NEXT.noListener],
    ['old client: nobody listens, no record', { host: absent, client: failed('E_LINK_UNAVAILABLE') }, 'unavailable', NEXT.unreachable],
    ['old client: verification failed', { host: loaded, client: failed('LINK_FAILED') }, 'unpaired', NEXT.unverifiedPeer],
    ['old client: closed while pairing', { host: loaded, client: failed('E_LINK_CLOSED') }, 'unpaired', NEXT.pairClosed],
    ['old client: bad name', { host: loaded, client: failed('E_LINK_NAME') }, 'unpaired', NEXT.badAlias],
    ['old client: anything else', { host: loaded, client: failed('E_LINK_FRAME') }, 'unpaired', NEXT.pairFailed],
    ['unknown end reason falls back to error', { host: loaded, client: failed('E_LINK_BUSY', 'something-new') }, 'unpaired', NEXT.hostFull],
    ['wrapper holds a grant but cannot reach the host', { host: loaded, client: failed('LINK_UNAVAILABLE') }, 'disconnected', NEXT.grantUnreachable],
    ['wrapper grant unreachable, host exited', { host: exited, client: failed('LINK_UNAVAILABLE') }, 'unavailable', NEXT.hostExited],
    // Records alone.
    ['bridge loaded', { host: loaded, client: fresh }, 'loaded', NEXT.loaded],
    ['bridge loaded without Flash', { host: noFlash, client: fresh }, 'loaded', NEXT.loadedWithoutFlash],
    ['manual listener unavailable because Flash is absent', { host: noFlash, client: failed('E_LINK_UNAVAILABLE', 'unreachable') }, 'unpaired', NEXT.loadedWithoutFlash],
    ['bridge loaded, remembered grant absent', { host: loaded, client: fresh, rememberedMode: true }, 'loaded', NEXT.rememberedRequired],
    ['0.2.1 Smart Flash loaded', { host: legacy, client: fresh }, 'loaded', NEXT.loadedLegacy],
    ['no record', { host: absent, client: fresh }, 'unknown', NEXT.noRecord],
    ['record unreadable', { host: { status: 'unreadable', source: 'bridge' }, client: fresh }, 'unknown', NEXT.unconfirmed],
    ['pid unverifiable', { host: { status: 'unverified', source: 'legacy' }, client: fresh }, 'unknown', NEXT.unconfirmed],
  ]
  it.each(table)('%s', (_name, input, state, next) => {
    const d = contract(diagnose(input))
    expect(d.state).toBe(state)
    expect(d.next).toBe(next)
  })

  it('carries live facts only; the peer overrides the record field by field', () => {
    expect(diagnose({ host: loaded, client: fresh })).toEqual({
      state: 'loaded', next: NEXT.loaded, version: '0.3.0-r6', flashAvailable: true, capabilities: [{ id: 'dsh.sessions', available: true }],
    })
    expect(diagnose({ host: legacy, client: fresh })).toEqual({ state: 'loaded', next: NEXT.loadedLegacy, flashAvailable: true })
    expect(diagnose({ host: exited, client: fresh })).toEqual({ state: 'unavailable', next: NEXT.hostExited })
    const peer = { ...liveHealth(true), bridgeVersion: '0.3.1', capabilities: [{ id: 'dsh.llm', available: false }] }
    expect(diagnose({ host: loaded, probe: ok(peer) })).toEqual({
      state: 'ready', next: NEXT.ready, version: '0.3.1', flashAvailable: true, capabilities: [{ id: 'dsh.llm', available: false }],
    })
    // Nothing of the host's record is credited to a peer that is not the live host.
    expect(diagnose({ host: loaded, probe: ok({ ...liveHealth(true), simulation: true }) })).toEqual({ state: 'unavailable', next: NEXT.wrongPeer })
  })

  it('without a successful probe nothing is ever ready or read-only, and no stale record is loaded', () => {
    const hosts: HostEvidence[] = [loaded, noFlash, legacy, absent, exited, { status: 'closed', source: 'bridge' }, { status: 'closed', source: 'legacy' },
      { status: 'unverified' }, { status: 'unreadable' }]
    const clients: Array<ClientView | undefined> = [undefined, fresh, { paired: true, pending: false }, { paired: false, pending: true },
      lost(), lost('revoked'), failed('E_LINK_REJECTED', 'rejected'), failed('E_LINK_UNAVAILABLE', 'unreachable'), { ...fresh, ended: 'closed' }]
    const probes = [undefined, fail('E_LINK_TIMEOUT'), fail('E_LINK_REVOKED'), fail('E_LINK_BUSY'), fail()]
    for (const host of hosts) for (const client of clients) for (const probe of probes) {
      const d = contract(diagnose({ host, client, probe }))
      expect(['ready', 'read-only']).not.toContain(d.state)
      if (host.status !== 'loaded') expect(d.state).not.toBe('loaded')
    }
  })

  it('every next text is one distinct, non-empty instruction', () => {
    const texts = Object.values(NEXT)
    expect(new Set(texts).size).toBe(texts.length)
    for (const text of texts) {
      expect(text).toMatch(/^[^\n]{8,120}$/)
      // Separate the condition from the next action even when each is a full sentence.
      expect(text).toMatch(/^[^：。]+[：。].+。$/)
      expect(text.endsWith('。')).toBe(true)
    }
  })

  it('only the main-paused advice offers sessionId:"new"; it names the main session and never a renumbered resend', () => {
    const offering = Object.entries(NEXT).filter(([, text]) => text.includes('sessionId:"new"')).map(([key]) => key).sort()
    expect(offering).toEqual(['mainBusyParallel', 'mainReviewParallel'])
    for (const text of [NEXT.mainBusyParallel, NEXT.mainReviewParallel]) {
      expect(text.startsWith('主会话')).toBe(true)
      expect(text).toContain('不要换 requestId 重发')
    }
    expect(NEXT.mainReviewParallel).toContain('按原任务号核对')
    // Where the owner does it, and that only the owner can say it has stopped.
    expect(NEXT.mainReviewParallel).toContain('DSH 主会话点「桥接」')
    expect(NEXT.mainReviewParallel).toContain('本人确认')
    expect(NEXT.mainBusyParallel).toContain('当前回合结束')
  })
})

describe('bridge_health handler', () => {
  type Call = { kind: string }
  function stub(answer: (call: Call) => unknown) {
    const calls: Call[] = []
    return { calls, client: { handle: async (command: Call) => { calls.push(command); return answer(command) } } }
  }
  const unpairedState = { target: 'desktop', alias: 'qa-123456789012345678901234', paired: false, pending: true, code: '123456', simulation: false, mode: 'subscription', allowSend: false }

  it('keeps the client state and router, adds diagnostics, sends exactly one health', async () => {
    const h = home()
    h.legacy(legacyRecord(ALIVE))
    const { calls, client } = stub(() => unpairedState)
    const reply = await createDesktopHealth(client, { home: () => h.home, probes })()
    expect(calls).toEqual([{ kind: 'health' }])
    expect(reply).toEqual({ ...unpairedState, router: { host: 'started', panelSeen: false, requestSeen: false },
      diagnostics: { state: 'unpaired', next: NEXT.confirmCode, flashAvailable: true } })
    // The pairing code and the connection name stay where they were, never in diagnostics.
    expect(JSON.stringify((reply as { diagnostics: unknown }).diagnostics)).not.toMatch(/123456|qa-/)
  })

  it('keeps the host reply as it was and diagnoses it', async () => {
    const h = home()
    h.bridge(bridgeRecord(ALIVE))
    const { calls, client } = stub(() => liveHealth(false))
    const reply = await createDesktopHealth(client, { home: () => h.home, probes })()
    expect(calls).toHaveLength(1)
    expect(reply).toMatchObject({ ...liveHealth(false), router: { host: 'not-confirmed' } })
    expect((reply as { diagnostics: Diagnostics }).diagnostics).toMatchObject({ state: 'read-only', next: NEXT.readOnly, version: '0.3.0-r6' })
  })

  it('keeps actual probe failures as errors, with a redacted diagnosis', async () => {
    const h = home()
    const cases: Array<[unknown, Diagnostics['state'], string]> = [
      [new LocalLinkError('E_LINK_TIMEOUT', 'no response within 5000 ms'), 'unknown', NEXT.probeTimeout],
      [new LocalLinkError('E_LINK_BUSY', 'full', { reason: 'control-lane-full' }), 'unknown', NEXT.probeBusy],
      [new LocalLinkError('E_LINK_REVOKED', 'revoked', { reason: 'expired' }), 'disconnected', NEXT.expired],
      [new LocalLinkError('E_LINK_REMOTE', 'PAIR_EXPIRED'), 'disconnected', NEXT.expired],
      [new LocalLinkError('E_LINK_REMOTE', 'UNPAIRED'), 'disconnected', NEXT.authLost],
      [Error('failed at C:\\Users\\someone\\secret.txt'), 'unknown', NEXT.probeFailed],
      ['plain string', 'unknown', NEXT.probeFailed],
    ]
    for (const [error, state, next] of cases) {
      const { calls, client } = stub(() => { throw error })
      const failure = await createDesktopHealth(client, { home: () => h.home, probes })().catch((e: unknown) => e)
      expect(calls).toHaveLength(1)
      expect(failure).toBeInstanceOf(HealthProbeError)
      expect(failure).toMatchObject({ cause: error, diagnostics: { state, next } })
      expect(JSON.stringify(failure)).not.toMatch(/Users|secret|plain string|5000/)
    }
  })

  it('a wrapping client: its merged peer reply is the probe, its own snapshot is a client state even with ready:false', async () => {
    const h = home()
    h.bridge(bridgeRecord(ALIVE))
    const base = { target: 'desktop', simulation: false, mode: 'subscription', pending: false }
    const cases: Array<[Record<string, unknown>, Diagnostics['state'], string]> = [
      [{ ...liveHealth(true), ...base, paired: true, remembered: true, allowSend: true }, 'ready', NEXT.ready],
      [{ ...liveHealth(false), ...base, paired: true, remembered: true, allowSend: false }, 'read-only', NEXT.rememberedReadOnly],
      [{ ...base, paired: false, remembered: true, ready: false, allowSend: false, error: 'LINK_UNAVAILABLE' }, 'disconnected', NEXT.grantUnreachable],
      [{ ...base, paired: false, remembered: false, ready: false, allowSend: false }, 'loaded', NEXT.rememberedRequired],
      [{ ...base, paired: true, ready: false }, 'unknown', NEXT.probeFailed],
    ]
    for (const [answer, state, next] of cases) {
      const { calls, client } = stub(() => answer)
      const reply = await createDesktopHealth(client, { home: () => h.home, probes, rememberedMode: typeof answer.remembered === 'boolean' })() as Record<string, unknown> & { diagnostics: Diagnostics }
      expect(calls).toHaveLength(1)
      expect(reply).toMatchObject(answer)
      expect(reply.diagnostics).toMatchObject({ state, next })
    }
  })

  it('reads the home on every call; a home that cannot be resolved is unconfirmed', async () => {
    const h = home()
    let where = join(h.home, 'nowhere')
    const { client } = stub(() => ({ ...unpairedState, pending: false, code: undefined }))
    const health = createDesktopHealth(client, { home: () => where, probes })
    expect(((await health()) as { diagnostics: Diagnostics }).diagnostics.state).toBe('unknown')
    h.bridge(bridgeRecord(ALIVE))
    where = h.home
    expect(((await health()) as { diagnostics: Diagnostics }).diagnostics.state).toBe('loaded')
    const broken = createDesktopHealth(client, { home: () => { throw Error('no home') }, probes })
    expect(await broken()).toMatchObject({ router: { host: 'not-confirmed' }, diagnostics: { state: 'unknown', next: NEXT.unconfirmed } })
  })

  it('defaults to DSH_HOME as DSH resolves it', async () => {
    const h = home()
    h.bridge(bridgeRecord(process.ppid))
    const saved = process.env.DSH_HOME
    process.env.DSH_HOME = h.home
    try {
      const { client } = stub(() => ({ ...unpairedState, pending: false }))
      const reply = await createDesktopHealth(client)() as { diagnostics: Diagnostics }
      expect(reply.diagnostics).toMatchObject({ state: 'loaded', version: '0.3.0-r6' })
    } finally {
      if (saved === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = saved
    }
  })

  it('a record file that is not JSON never breaks the reply', () => {
    const h = home()
    h.bridge('{')
    writeFileSync(join(h.home, 'state', 'harness-bridge', 'activation.json'), Buffer.from([0xff, 0xfe, 0x00]))
    expect(contract(diagnose({ host: hostEvidence(h.home, probes), client: fresh }))).toEqual({ state: 'unknown', next: NEXT.unconfirmed })
  })

  it('prompts to upgrade the plugin when the reported plugin version is lower than the connector', async () => {
    expect(isOlderVersion('0.2.15', '0.2.16')).toBe(true)
    expect(isOlderVersion('0.2.9', '0.2.16')).toBe(true)
    expect(isOlderVersion('0.2.16-rc.1', '0.2.16')).toBe(true)
    expect(isOlderVersion('0.2.16', '0.2.16')).toBe(false)
    expect(isOlderVersion('0.2.17', '0.2.16')).toBe(false)
    expect(isOlderVersion('0.3.0-r6', '0.2.16')).toBe(false)
    expect(isOlderVersion('dev', '0.2.16')).toBe(false)
    expect(isOlderVersion(undefined, '0.2.16')).toBe(false)

    // Peer health reply reports 0.2.15 against 0.2.16 connector (ready and read-only).
    const h = home()
    const readyOld = diagnose({ host: absent, probe: ok({ ...liveHealth(true), bridgeVersion: '0.2.15' }), connectorVersion: '0.2.16' })
    expect(readyOld).toMatchObject({ state: 'ready', version: '0.2.15' })
    expect(readyOld.next).toBe(`${NEXT.ready}${UPGRADE_PLUGIN}`)

    const roOld = diagnose({ host: absent, probe: ok({ ...liveHealth(false), bridgeVersion: '0.2.15' }), connectorVersion: '0.2.16' })
    expect(roOld).toMatchObject({ state: 'read-only', version: '0.2.15' })
    expect(roOld.next).toBe(`${NEXT.readOnly}${UPGRADE_PLUGIN}`)

    // Activation record reports 0.2.15 before pairing; peer 0.2.16 overrides it without a false warning.
    h.bridge(bridgeRecord(ALIVE, 'ready', { bridgeVersion: '0.2.15' }))
    const loadedOld = await createDesktopHealth(stub(() => ({ ...unpairedState, pending: false })).client, {
      home: () => h.home, probes, connectorVersion: '0.2.16',
    })() as { diagnostics: Diagnostics }
    expect(loadedOld.diagnostics).toMatchObject({ state: 'loaded', version: '0.2.15', next: `${NEXT.loaded}${UPGRADE_PLUGIN}` })

    const upgraded = await createDesktopHealth(stub(() => ({ ...liveHealth(true), bridgeVersion: '0.2.16' })).client, {
      home: () => h.home, probes, connectorVersion: '0.2.16',
    })() as { diagnostics: Diagnostics }
    expect(upgraded.diagnostics).toMatchObject({ state: 'ready', version: '0.2.16', next: NEXT.ready })
  })
})
