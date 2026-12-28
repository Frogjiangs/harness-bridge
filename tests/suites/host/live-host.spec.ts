/**
 * A01 · the live bridge core without a hard Smart Flash dependency.
 *
 * Real @deepseek-ai/cordis 4.2 (DSH 0.3.0-rc.2) hosts in memory: the
 * production AgentLoop, sessions, Typert gateway and local-owner connection
 * from the shared desktop fixture, plus the live entry (src/live-index.ts).
 * Smart Flash is a stub plugin providing `smartFlashSubscriptions`; no
 * simulator is installed. DSH_HOME is a private temp directory and `fetch` is
 * blocked while a fixture is open: nothing here touches the user's DSH, a
 * network or a model.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import * as liveIndex from '../../../src/live-index.ts'
import {
  CapabilityRegistry, FLASH_CAPABILITY, HOST_CAPABILITIES, activationRecord, attachCapabilities,
  capabilitiesOf, inspectHost, liveRoute, parseActivation, subscriptionsOf, type ActivationRecord,
} from '../../../src/live-service.ts'
import { NATIVE_CAPABILITY_IDS } from '../../../src/native-inspection.ts'
import { parseView, request } from '../../../src/client/remote.ts'
import { createDesktopFixture } from '../../desktop-fixture.ts'

const ACTIVE = 2
const RECORD_KEYS = ['at', 'bridgeVersion', 'capabilities', 'flashAvailable', 'phase', 'pid']

type Calls = string[]

/** A stand-in for Smart Flash's subscription service: the stable contract, next to the old `view` that nothing reads. */
function flashService(tag: string, calls: Calls, extra: Record<string, unknown> = {}) {
  return {
    apiVersion: 1,
    project(sessionId: string) {
      calls.push(`${tag}:project:${sessionId}`)
      return { pick: 'auto', meters: { go: { eligible: true, checkedAt: 1 } }, officialBalanceServesT3: false,
        lastDispatch: { route: 'go', endpointId: 'go-1', provider: 'opencode-go', model: 'm', admittedAt: 1 } }
    },
    ...extra,
    view(sessionId: string) {
      calls.push(`${tag}:view:${sessionId}`)
      return {
        endpointPlan: { groups: ['secret-plan'] }, endpoints: [{ baseURL: 'https://example.invalid/v1' }],
        pick: 'auto', active: 'go-1', meters: { go: { eligible: true, checkedAt: 1 } },
        receipts: [{ provider: 'opencode-go', label: 'acct-label' }], message: 'flash says hi',
      }
    },
    pick(sessionId: string, value: string) { calls.push(`${tag}:pick:${sessionId}:${value}`) },
    owns(provider: string, _model: string, sessionId: string) {
      calls.push(`${tag}:owns:${sessionId}`)
      return provider === 'opencode-go'
    },
  }
}

/** A Smart Flash stand-in plugin; `make` runs on every (re)load, so a restart provides a new instance. */
function flashPlugin(make: () => object) {
  return {
    name: 'smart-flash-subscriptions',
    apply(ctx: Context) { ctx.provide('smartFlashSubscriptions', make()) },
  }
}

function readRecord(file: string): ActivationRecord | undefined {
  try {
    return parseActivation(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return undefined
  }
}

function rawRecord(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

function capability(inspection: { capabilities: { id: string }[] }, id: string) {
  return inspection.capabilities.find(item => item.id === id)
}

/** A live bridge in a fresh real host; `fiber` is the plugin's own fiber. */
async function liveFixture() {
  let bridge: Fiber | undefined
  const f = await createDesktopFixture({ async installBundle(host) { bridge = await host.plugin(liveIndex) } })
  if (bridge === undefined) throw new Error('live entry did not load')
  return { ...f, bridge, file: liveIndex.activationPath() }
}

describe('live entry without Smart Flash', () => {
  it('declares no Smart Flash injection and loads on native services alone', async () => {
    expect(liveIndex.inject).not.toContain('smartFlashSubscriptions')
    const f = await liveFixture()
    try {
      expect(f.bridge.state).toBe(ACTIVE)
      expect(f.host.get('smartFlashSubscriptions')).toBeUndefined()
      expect(subscriptionsOf(f.bridge.ctx)).toBeUndefined()

      const host = inspectHost(f.bridge.ctx)
      expect(host.bridgeVersion).toBe('dev')
      expect(host.flashAvailable).toBe(false)
      expect(host.capabilities.map(item => item.id)).toEqual(HOST_CAPABILITIES)
      expect(capability(host, FLASH_CAPABILITY)).toEqual({ id: FLASH_CAPABILITY, available: false })
      for (const id of ['dsh.agents', 'dsh.sessions', 'dsh.llm', 'dsh.remote', 'dsh.connection']) {
        expect(capability(host, id), id).toMatchObject({ available: true })
      }
      // JSON-safe, and the same answer from any context below the bridge.
      expect(JSON.parse(JSON.stringify(host))).toEqual(host)
      expect(capabilitiesOf(f.bridge.ctx.extend({}))).toBe(capabilitiesOf(f.bridge.ctx))
    } finally {
      await f.close()
    }
  })

  it('still answers the owner panel read-only, with nothing that could execute', async () => {
    const f = await liveFixture()
    try {
      const view = parseView(await request(f.client, f.sessionId, { kind: 'read' }), f.sessionId)
      expect(view).toMatchObject({ sessionId: f.sessionId, simulation: false, enabled: false, available: false, connected: false })
      expect(view.route).toBeUndefined()
      // A panel read can include the host snapshot as it is (A11 renders `view.host`).
      expect(inspectHost(f.bridge.ctx).flashAvailable).toBe(false)
    } finally {
      await f.close()
    }
  })

  it('writes the activation record with exactly the agreed fields once active, and closed on unload', async () => {
    const f = await liveFixture()
    let closed = false
    try {
      await expect.poll(() => readRecord(f.file)?.phase).toBe('ready')
      const raw = rawRecord(f.file)!
      expect(Object.keys(raw).sort()).toEqual(RECORD_KEYS)
      const record = readRecord(f.file)!
      expect(record).toMatchObject({ bridgeVersion: 'dev', flashAvailable: false, pid: process.pid, phase: 'ready' })
      expect(record.capabilities.map(item => item.id)).toEqual(HOST_CAPABILITIES)
      // Written only once the bridge's own fiber was active.
      expect(record.at).toBeGreaterThan(0)
      expect(f.bridge.state).toBe(ACTIVE)
      // No identity, session, path, configuration or credential.
      const text = readFileSync(f.file, 'utf8')
      for (const secret of [f.sessionId, tmpdir(), userInfo().username, 'harness-bridge-desktop-', 'sqlite']) {
        expect(text.toLowerCase(), secret).not.toContain(secret.toLowerCase())
      }

      await f.bridge.dispose()
      closed = true
      expect(readRecord(f.file)).toMatchObject({ phase: 'closed', pid: process.pid })

      // Reload in the same host: ready again.
      const again = await f.host.plugin(liveIndex)
      expect(again.state).toBe(ACTIVE)
      await expect.poll(() => readRecord(f.file)?.phase).toBe('ready')
      await again.dispose()
      expect(readRecord(f.file)?.phase).toBe('closed')
    } finally {
      if (!closed) await f.bridge.dispose().catch(() => {})
      await f.close()
    }
  })
})

describe('Smart Flash as an optional capability', () => {
  it('binds while provided, revokes on withdrawal and rebinds a new instance without restarting the bridge', async () => {
    const f = await liveFixture()
    const calls: Calls = []
    try {
      const uid = f.bridge.uid
      await expect.poll(() => readRecord(f.file)?.flashAvailable).toBe(false)

      const flashA = await f.host.plugin(flashPlugin(() => flashService('A', calls, { version: '0.2.1' })))
      await expect.poll(() => inspectHost(f.bridge.ctx).flashAvailable).toBe(true)
      expect(capability(inspectHost(f.bridge.ctx), FLASH_CAPABILITY)).toEqual({ id: FLASH_CAPABILITY, available: true, version: '0.2.1' })
      expect(capabilitiesOf(f.bridge.ctx)?.registered(FLASH_CAPABILITY)).toBe(true)
      await expect.poll(() => readRecord(f.file)?.flashAvailable).toBe(true)

      const heldA = subscriptionsOf(f.bridge.ctx)!
      expect(heldA.owns('opencode-go', 'm', f.sessionId)).toBe(true)
      expect(calls).toEqual([`A:owns:${f.sessionId}`])

      // Withdraw: the capability and every accessor of the old instance fail closed.
      await flashA.dispose()
      expect(inspectHost(f.bridge.ctx).flashAvailable).toBe(false)
      expect(capability(inspectHost(f.bridge.ctx), FLASH_CAPABILITY)).toEqual({ id: FLASH_CAPABILITY, available: false })
      expect(capabilitiesOf(f.bridge.ctx)?.registered(FLASH_CAPABILITY)).toBe(false)
      expect(subscriptionsOf(f.bridge.ctx)).toBeUndefined()
      expect(() => heldA.owns('opencode-go', 'm', f.sessionId)).toThrow('SUBSCRIPTION_UNAVAILABLE')
      expect(() => heldA.view(f.sessionId)).toThrow('SUBSCRIPTION_UNAVAILABLE')
      expect(() => heldA.pick(f.sessionId, 'go')).toThrow('SUBSCRIPTION_UNAVAILABLE')
      await expect.poll(() => readRecord(f.file)?.flashAvailable).toBe(false)
      expect(f.bridge.uid).toBe(uid)
      expect(f.bridge.state).toBe(ACTIVE)

      // A new instance is bound again; the accessor of the old one never reaches it.
      let generation = 0
      const flashB = await f.host.plugin(flashPlugin(() => flashService(`B${++generation}`, calls)))
      await expect.poll(() => inspectHost(f.bridge.ctx).flashAvailable).toBe(true)
      expect(() => heldA.owns('opencode-go', 'm', f.sessionId)).toThrow('SUBSCRIPTION_UNAVAILABLE')
      const heldB1 = subscriptionsOf(f.bridge.ctx)!
      heldB1.pick(f.sessionId, 'ollama')
      expect(calls.at(-1)).toBe(`B1:pick:${f.sessionId}:ollama`)

      // Restart in place: the provision changes, so the held accessor is revoked too.
      await flashB.restart()
      await expect.poll(() => inspectHost(f.bridge.ctx).flashAvailable).toBe(true)
      expect(() => heldB1.view(f.sessionId)).toThrow('SUBSCRIPTION_UNAVAILABLE')
      expect(liveRoute(subscriptionsOf(f.bridge.ctx)!.view(f.sessionId))).toMatchObject({ protocol: 1, mode: 'auto', lastUsed: 'go-1' })
      expect(calls.at(-1)).toBe(`B2:project:${f.sessionId}`)
      expect(calls.filter(call => call.startsWith('A:'))).toHaveLength(1)

      // The bridge itself was never restarted, and its panel kept answering.
      expect(f.bridge.uid).toBe(uid)
      const view = parseView(await request(f.client, f.sessionId, { kind: 'read' }), f.sessionId)
      expect(view.sessionId).toBe(f.sessionId)

      await flashB.dispose()
      expect(inspectHost(f.bridge.ctx).flashAvailable).toBe(false)
      await expect.poll(() => readRecord(f.file)?.flashAvailable).toBe(false)
    } finally {
      await f.close()
    }
  })

  it('loads with Smart Flash already present and reports it in the first record', async () => {
    const calls: Calls = []
    let bridge: Fiber | undefined
    const f = await createDesktopFixture({
      async installBundle(host) {
        await host.plugin(flashPlugin(() => flashService('P', calls, { version: '0.2.1' })))
        bridge = await host.plugin(liveIndex)
      },
    })
    try {
      const file = liveIndex.activationPath()
      await expect.poll(() => readRecord(file)?.phase).toBe('ready')
      expect(readRecord(file)).toMatchObject({ flashAvailable: true })
      expect(capability(readRecord(file)!, FLASH_CAPABILITY)).toMatchObject({ available: true, version: '0.2.1' })
      expect(inspectHost(bridge!.ctx).flashAvailable).toBe(true)
    } finally {
      await f.close()
    }
  })
})

describe('activation record ownership', () => {
  it('never lets an older or another process overwrite the newest record', async () => {
    const first = await liveFixture()
    const home = process.env.DSH_HOME
    const second = await createDesktopFixture({ async installBundle() {} })
    let other: Fiber | undefined
    try {
      await expect.poll(() => readRecord(first.file)?.phase).toBe('ready')
      // A second live instance in this process reporting to the same record (only it sees Flash).
      await second.host.plugin(flashPlugin(() => flashService('S', [])))
      const own = process.env.DSH_HOME
      process.env.DSH_HOME = home
      try {
        other = await second.host.plugin(liveIndex)
      } finally {
        process.env.DSH_HOME = own
      }
      await expect.poll(() => readRecord(first.file)?.flashAvailable).toBe(true)

      // The older instance closes: the newest keeps the record.
      await first.bridge.dispose()
      expect(readRecord(first.file)).toMatchObject({ phase: 'ready', flashAvailable: true })

      // A newer one starts, then closes: the remaining instance takes the record back.
      process.env.DSH_HOME = home
      let third: Fiber
      try {
        third = await first.host.plugin(liveIndex)
      } finally {
        process.env.DSH_HOME = own
      }
      await expect.poll(() => readRecord(first.file)?.flashAvailable).toBe(false)
      await third.dispose()
      expect(readRecord(first.file)).toMatchObject({ phase: 'ready', flashAvailable: true })

      // Another process has claimed the record: closing here leaves it alone.
      const foreign = { ...readRecord(first.file)!, pid: process.pid + 100_000, phase: 'ready' }
      writeFileSync(first.file, JSON.stringify(foreign))
      await other.dispose()
      other = undefined
      expect(readRecord(first.file)).toEqual(foreign)
    } finally {
      await other?.dispose().catch(() => {})
      await second.close()
      await first.close()
    }
  })
})

describe('route projection', () => {
  const legacy = {
    endpointPlan: { groups: ['plan'] }, endpoints: [{ baseURL: 'https://example.invalid' }], pick: 'go',
    active: 'go-1', meters: { go: { eligible: true, checkedAt: 5, windows: [{ key: '5h', percent: 40, status: 'ok' }] } },
    receipts: [{ route: 'go', provider: 'opencode-go', label: 'x' }], message: 'note',
  }
  const dispatch = { route: 'go', endpointId: 'go-1', provider: 'opencode-go', model: 'deepseek-v4.1-flash', admittedAt: 100, account: 'acct-1' }
  const stable = {
    apiVersion: 1, pick: 'auto', meters: { ollama: { eligible: false, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE', checkedAt: 9 } },
    active: dispatch,
    lastDispatch: { ...dispatch, route: 'ollama', endpointId: 'ollama-1', admittedAt: 50 },
    lastReceipt: { ...dispatch, route: 'ollama', endpointId: 'ollama-1', admittedAt: 50, state: 'ok', input: 46, output: 15 },
    auxiliary: { ...dispatch, purpose: 'title', state: 'refused', input: 3 },
  }

  it('does not read a view without the stable contract', () => {
    expect(() => liveRoute(legacy)).toThrow('LIVE_VIEW_INVALID')
    expect(() => liveRoute({ ...legacy, apiVersion: 2 })).toThrow('LIVE_VIEW_INVALID')
  })

  it('reads the stable projection: active only in flight, last dispatch and receipts allowlisted', () => {
    const route = liveRoute(stable)
    expect(route).toEqual({
      simulation: false, protocol: 1, mode: 'auto',
      active: 'go-1', inFlight: { route: 'go', endpointId: 'go-1', admittedAt: 100 },
      lastUsed: 'ollama-1', lastDispatch: { route: 'ollama', endpointId: 'ollama-1', admittedAt: 50 },
      lastReceipt: { route: 'ollama', endpointId: 'ollama-1', admittedAt: 50, state: 'ok', input: 46, output: 15 },
      auxiliary: { route: 'go', endpointId: 'go-1', admittedAt: 100, purpose: 'title', state: 'refused', input: 3 },
      meters: { ollama: { eligible: false, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE', checkedAt: 9 } },
    })
    const text = JSON.stringify(route)
    for (const leak of ['opencode-go', 'deepseek', 'provider', 'model', 'acct', 'account']) expect(text).not.toContain(leak)

    const idle = liveRoute({ ...stable, active: undefined })
    expect(idle.active).toBeUndefined()
    expect(idle.inFlight).toBeUndefined()
    expect(idle).toMatchObject({ protocol: 1, lastUsed: 'ollama-1' })

    // Nothing has run yet: nothing in flight and nothing used, which the stable contract can state.
    expect(liveRoute({ apiVersion: 1, pick: 'go', meters: {} })).toEqual({ simulation: false, protocol: 1, mode: 'go', meters: {} })
    // A receipt without its dispatch still names the endpoint used last.
    expect(liveRoute({ apiVersion: 1, pick: 'go', meters: {}, lastReceipt: stable.lastReceipt }))
      .toMatchObject({ lastUsed: 'ollama-1', lastReceipt: { state: 'ok' } })
  })

  it('reports stale values as display-only and does not change their original timestamp', () => {
    const state=liveRoute({apiVersion:1,pick:'auto',meters:{ollama:{
      eligible:true,stale:true,checkedAt:100,lastAttemptAt:300,includedUsd:0,
    }}})
    expect(state.meters.ollama).toEqual({eligible:false,stale:true,checkedAt:100,lastAttemptAt:300,includedUsd:0})
  })

  it('drops whatever does not validate', () => {
    const route = liveRoute({
      apiVersion: 1, pick: 'auto', meters: {},
      active: { route: 'official', endpointId: 'x' },
      lastDispatch: { route: 'go', endpointId: 'https://example.invalid/v1', admittedAt: -1 },
      lastReceipt: { route: 'go', endpointId: 'me@example.invalid', state: 'unsent', input: 1 },
      auxiliary: { route: 'ollama', purpose: 'Title with spaces', state: 'done', input: 1.5, output: -2 },
    })
    expect(route).toEqual({
      simulation: false, protocol: 1, mode: 'auto', meters: {},
      lastUsed: 'go', lastDispatch: { route: 'go' }, auxiliary: { route: 'ollama' },
    })
    expect(() => liveRoute({ apiVersion: 1, pick: 'official', meters: {} })).toThrow('LIVE_VIEW_INVALID')
    expect(() => liveRoute(null)).toThrow('LIVE_VIEW_INVALID')
  })

  it('reads only the stable contract through subscriptionsOf, never the old view', async () => {
    const root = new Context()
    const calls: Calls = []
    const projections: string[] = []
    const fiber = await root.plugin(flashPlugin(() => flashService('L', calls, {
      apiVersion: 1,
      project(sessionId: string) {
        projections.push(sessionId)
        return { ...stable, endpointPlan: { leak: true }, receipts: [{ provider: 'opencode-go' }] }
      },
    })))
    try {
      const service = subscriptionsOf(root)!
      const view = service.view('s1') as Record<string, unknown>
      expect(projections).toEqual(['s1'])
      expect(calls).toEqual([])
      expect(view.apiVersion).toBe(1)
      expect(Object.keys(view)).not.toContain('endpointPlan')
      expect(liveRoute(view)).toMatchObject({ protocol: 1, active: 'go-1', lastUsed: 'ollama-1' })
    } finally {
      await fiber.dispose()
    }

    // A contract it does not know, or none: loaded, but not readable, and the old view is not used instead.
    const future = await root.plugin(flashPlugin(() => flashService('F', calls, { apiVersion: 2, project: () => stable })))
    try {
      expect(() => subscriptionsOf(root)!.view('s2')).toThrow('LIVE_VIEW_INVALID')
      expect(calls).toEqual([])
    } finally {
      await future.dispose()
    }

    // Stable contract only, no old view: still served; an asynchronous projection is refused.
    const only = await root.plugin(flashPlugin(() => ({
      apiVersion: 1, project: (id: string) => id === 'later' ? Promise.resolve(stable) : stable,
      pick() {}, owns: () => false,
    })))
    try {
      expect(liveRoute(subscriptionsOf(root)!.view('now'))).toMatchObject({ protocol: 1 })
      expect(() => subscriptionsOf(root)!.view('later')).toThrow('LIVE_VIEW_INVALID')
    } finally {
      await only.dispose()
    }

    // A rejecting projection is refused at once and its rejection absorbed (no unhandled rejection).
    const rejecting = await root.plugin(flashPlugin(() => ({
      apiVersion: 1, project: () => Promise.reject(new Error('flash internal detail')), pick() {}, owns: () => false,
    })))
    try {
      expect(() => subscriptionsOf(root)!.view('s3')).toThrow('LIVE_VIEW_INVALID')
      await new Promise(resolve => setImmediate(resolve))
    } finally {
      await rejecting.dispose()
    }

    // Whatever `pick` answers is handed back, so the caller can refuse an unconfirmed (pending) pick.
    const pending = Promise.resolve()
    const picking = await root.plugin(flashPlugin(() => ({ view: () => legacy, pick: () => pending, owns: () => false })))
    try {
      expect(subscriptionsOf(root)!.pick('s4', 'go')).toBe(pending)
    } finally {
      await picking.dispose()
    }

    // Not shaped like the contract, or not even inspectable: never served, never a throw.
    const broken = await root.plugin(flashPlugin(() => ({ view: () => legacy, pick() {} })))
    try {
      expect(subscriptionsOf(root)).toBeUndefined()
      expect(inspectHost(root).flashAvailable).toBe(false)
    } finally {
      await broken.dispose()
    }
    const hostile = await root.plugin(flashPlugin(() => ({ get pick() { throw new Error('boom') }, owns: () => true, view: () => legacy })))
    try {
      expect(subscriptionsOf(root)).toBeUndefined()
      expect(inspectHost(root).flashAvailable).toBe(false)
    } finally {
      await hostile.dispose()
    }
  })
})

describe('capability registry', () => {
  it('lists only declared capabilities, and a revoke only ever removes its own registration', () => {
    const registry = new CapabilityRegistry()
    const changes: number[] = []
    registry.onChange(() => changes.push(changes.length))
    registry.declare('a.one')
    registry.declare('b.two', () => '1.2.3')
    expect(() => registry.declare('a.one')).toThrow('CAPABILITY_ALREADY_DECLARED')
    expect(() => registry.declare('Bad Id')).toThrow('CAPABILITY_ID_INVALID')
    expect(() => registry.register('c.three', () => ({ available: true }))).toThrow('CAPABILITY_NOT_DECLARED')
    expect(registry.list()).toEqual([{ id: 'a.one', available: false }, { id: 'b.two', available: false, version: '1.2.3' }])

    const revokeOld = registry.register('a.one', () => ({ available: true, version: '0.1.0' }))
    expect(() => registry.register('a.one', () => ({ available: true }))).toThrow('CAPABILITY_ALREADY_REGISTERED')
    expect(registry.list()[0]).toEqual({ id: 'a.one', available: true, version: '0.1.0' })
    revokeOld()
    const revokeNew = registry.register('a.one', () => ({ available: true }))
    revokeOld()
    expect(registry.registered('a.one')).toBe(true)
    revokeNew()
    revokeNew()
    expect(registry.registered('a.one')).toBe(false)
    expect(changes).toHaveLength(4)

    registry.register('b.two', () => { throw new Error('probe failed') })
    expect(registry.list()[1]).toEqual({ id: 'b.two', available: false })
    registry.close()
    expect(() => registry.register('a.one', () => ({ available: true }))).toThrow('CAPABILITIES_CLOSED')
    expect(registry.list()).toEqual([{ id: 'a.one', available: false }, { id: 'b.two', available: false, version: '1.2.3' }])
  })

  it('reports only plain semantic versions', () => {
    const registry = new CapabilityRegistry()
    for (const id of ['v.a', 'v.b', 'v.c', 'v.d']) registry.declare(id)
    registry.register('v.a', () => ({ available: true, version: 'C:\\Users\\someone\\plugin' }))
    registry.register('v.b', () => ({ available: true, version: '1.2.3-rc.2+build.7' }))
    registry.register('v.c', () => ({ available: true, version: `1.0.0-${'x'.repeat(80)}` }))
    registry.register('v.d', () => ({ available: 'yes' as unknown as boolean, version: '1.0.0' }))
    expect(registry.list()).toEqual([
      { id: 'v.a', available: true },
      { id: 'v.b', available: true, version: '1.2.3-rc.2+build.7' },
      { id: 'v.c', available: true },
      { id: 'v.d', available: false, version: '1.0.0' },
    ])
  })

  it('is attached per bridge fiber and detached on unload', async () => {
    const root = new Context()
    let registry: CapabilityRegistry | undefined
    let inner: Context | undefined
    const fiber = await root.plugin({
      name: 'registry-host',
      apply(ctx: Context) {
        registry = attachCapabilities(ctx)
        ctx.plugin({ name: 'registry-child', apply(child: Context) { inner = child } })
      },
    })
    expect(capabilitiesOf(fiber.ctx)).toBe(registry)
    expect(capabilitiesOf(inner!)).toBe(registry)
    expect(capabilitiesOf(root)).toBeUndefined()
    expect(registry!.list().map(item => item.id)).toEqual(HOST_CAPABILITIES)
    // Natives are registered at once; Smart Flash only when it is bound.
    for (const id of NATIVE_CAPABILITY_IDS) expect(registry!.registered(id)).toBe(true)
    expect(registry!.registered(FLASH_CAPABILITY)).toBe(false)
    await fiber.dispose()
    expect(capabilitiesOf(fiber.ctx)).toBeUndefined()
    for (const id of NATIVE_CAPABILITY_IDS) expect(registry!.registered(id)).toBe(false)
    // Without a registry the same capabilities are read live.
    expect(inspectHost(root).capabilities.map(item => item.id)).toEqual(HOST_CAPABILITIES)
  })
})

describe('activation record format', () => {
  const valid = {
    bridgeVersion: '0.2.2', flashAvailable: true, pid: 4242, at: 1_765_000_000_000, phase: 'ready',
    capabilities: [{ id: FLASH_CAPABILITY, available: true, version: '0.2.1' }, { id: 'dsh.agents', available: true }],
  }

  it('rebuilds a valid record and nothing else', () => {
    expect(parseActivation({ ...valid, sessionId: 's', token: 'secret' })).toEqual(valid)
    expect(parseActivation({ ...valid, capabilities: [{ id: 'dsh.agents', available: true, version: '/home/x', extra: 1 }] }))
      .toEqual({ ...valid, capabilities: [{ id: 'dsh.agents', available: true }] })
  })

  it('refuses anything malformed', () => {
    const broken: unknown[] = [
      null, [], 'x',
      { ...valid, phase: 'starting' },
      { ...valid, pid: 0 }, { ...valid, pid: 1.5 }, { ...valid, at: -1 },
      { ...valid, bridgeVersion: 'C:\\x y' }, { ...valid, flashAvailable: 'yes' },
      { ...valid, capabilities: {} },
      { ...valid, capabilities: [{ id: 'Bad Id', available: true }] },
      { ...valid, capabilities: [{ id: 'dsh.agents', available: true }, { id: 'dsh.agents', available: false }] },
      { ...valid, capabilities: Array.from({ length: 33 }, (_, i) => ({ id: `cap.n${i}`, available: true })) },
    ]
    for (const value of broken) expect(parseActivation(value), JSON.stringify(value)).toBeUndefined()
  })

  it('is what activationRecord produces', async () => {
    const root = new Context()
    const record = activationRecord(root, 'closed', 123)
    expect(parseActivation(JSON.parse(JSON.stringify(record)))).toEqual(record)
    expect(record).toMatchObject({ pid: process.pid, at: 123, phase: 'closed', bridgeVersion: 'dev' })
  })
})
