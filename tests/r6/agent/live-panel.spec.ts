/**
 * R6 · A02 — the live desktop host's panel view (live-desktop.ts through
 * desktop.ts) on the real DSH runtime: whether Smart Flash is missing, the
 * session's model is wrong, or Smart Flash is unloaded and reloaded, the
 * owner's panel answers at once with the accurate reason, and reading it
 * never sends anything or waits on Smart Flash.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DESKTOP_CODES } from '../../../src/desktop-agent.ts'
import { LIVE_CODES } from '../../../src/live-agent.ts'
import { installLiveDesktop } from '../../../src/live-desktop.ts'
import { SUBSCRIPTIONS_SERVICE } from '../../../src/live-service.ts'
import { connectLocal, type LocalConnection } from '../../../src/local-link.ts'
import { JobStore } from '../../../src/store.ts'
import { GO, LIVE, PAID, drain, held, openLiveHost, type LiveHost } from './live-fixture.ts'

vi.setConfig({ testTimeout: 20_000 })

type Installed = ReturnType<typeof installLiveDesktop>
const opened: Array<{ host: LiveHost; db: JobStore }> = []
afterEach(async () => {
  for (const { host, db } of opened.splice(0)) {
    await host.close()
    db.close()
  }
})

async function setup(options: Parameters<typeof openLiveHost>[0] = {}) {
  const host = await openLiveHost({ panel: true, ...options })
  const db = new JobStore(':memory:')
  opened.push({ host, db })
  let installed: Installed | undefined
  await host.ctx.plugin({
    name: 'harness-bridge-live(test)',
    inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
    apply(ctx: Context) { installed = installLiveDesktop(ctx, db) },
  })
  if (installed === undefined) throw new Error('live desktop did not install')
  const { control } = installed
  /** One panel read; it must answer promptly whatever Smart Flash does. */
  const read = async (id: string) => {
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('panel read did not answer')), 2_000).unref())
    return Promise.race([control(id, { kind: 'read' }), timeout])
  }
  return { host, control, read }
}

describe('live panel status', () => {
  it('answers without Smart Flash: subscription-unavailable, no route, and enabling is refused', async () => {
    const { host, control, read } = await setup({ flash: false })
    await host.open('s-panel')
    const view = await read('s-panel')
    expect(view).toMatchObject({
      sessionId: 's-panel', simulation: false, available: false, busy: false, ...LIVE,
      reason: LIVE_CODES.UNAVAILABLE, enabled: false, connected: false,
    })
    expect(view.route).toBeUndefined()
    await expect(control('s-panel', { kind: 'enable', alias: 'qa' })).rejects.toThrow('SESSION_NOT_READY')
    expect((await read('s-panel')).enabled).toBe(false)
    expect(host.sends()).toHaveLength(0)
  })

  it('names a wrong model, an effort setting and a bypassed sandbox precisely, and still shows the route', async () => {
    const { host, control, read } = await setup()
    await host.open('s-paid', PAID)
    await host.open('s-effort', { ...LIVE, reasoningEffort: 'turbo' })
    for (const level of ['off', 'minimal', 'medium', 'xhigh'] as const) {
      await host.open(`s-effort-${level}`, { ...LIVE, reasoningEffort: level })
    }
    await host.open('s-bypass')
    host.setSandboxMode('s-bypass', 'danger-full-access')
    expect(await read('s-paid')).toMatchObject({ available: false, ...PAID, reason: LIVE_CODES.NOT_LIVE })
    expect(await read('s-effort')).toMatchObject({ available: false, ...LIVE, reason: LIVE_CODES.EFFORT })
    for (const level of ['off', 'minimal', 'medium', 'xhigh'] as const) {
      expect(await read(`s-effort-${level}`)).toMatchObject({ available: true, ...LIVE })
    }
    expect(await read('s-bypass')).toMatchObject({ available: false, reason: LIVE_CODES.BYPASS })
    // An enabled session switched to another model: the reason changes, the route section stays.
    const agent = await host.open('s-switched')
    await control('s-switched', { kind: 'enable', alias: 'qa-switched' })
    agent.model.select({ ...PAID })
    const switched = await read('s-switched')
    expect(switched).toMatchObject({ enabled: true, available: false, ...PAID, reason: LIVE_CODES.NOT_LIVE })
    expect(switched.route).toMatchObject({ simulation: false, protocol: 1, mode: 'auto' })
    expect(host.sends()).toHaveLength(0)
  })

  it('follows Smart Flash being unloaded and reloaded, read after read, without sending anything', async () => {
    const { host, control, read } = await setup()
    await host.open('s-cycle')
    await control('s-cycle', { kind: 'enable', alias: 'qa-cycle' })
    expect(await read('s-cycle')).toMatchObject({ available: true, route: { simulation: false, protocol: 1, mode: 'auto' } })
    await host.unloadFlash()
    const gone = await read('s-cycle')
    expect(gone).toMatchObject({ available: false, reason: LIVE_CODES.UNAVAILABLE })
    expect(gone.route).toBeUndefined()
    await host.loadFlash()
    expect(await read('s-cycle')).toMatchObject({ available: true, route: { simulation: false, protocol: 1, mode: 'auto' } })
    expect(host.sends()).toHaveLength(0)
    expect(host.knobs.leases).toHaveLength(0)
  })

  it('an isolated Smart Flash projection failure leaves the original owner read and local grant usable', async () => {
    const { host, control, read } = await setup()
    const sessionId = 's-quota-read'
    await host.open(sessionId)
    const enabled = await control(sessionId, { kind: 'enable', alias: 'qa-quota-read' })
    let link: LocalConnection | undefined
    // The deployed Cordis port exposes its provision under this symbol.
    const original = Symbol.for('cordis.original')
    type Service = { project(id: string): unknown }
    const proxy = host.ctx.get(SUBSCRIPTIONS_SERVICE) as Service & { [original]?: Service }
    const project = vi.spyOn(proxy[original] ?? proxy, 'project')
    try {
      const connecting = connectLocal({ name: enabled.alias, onCode: () => {}, timeoutMs: 2000 })
      void connecting.catch(() => {})
      let pairingId: string | undefined
      await vi.waitFor(async () => {
        pairingId = (await read(sessionId)).pending?.id
        expect(pairingId).toBeDefined()
      })
      await control(sessionId, { kind: 'pair', id: pairingId!, accept: true, allowSend: true })
      link = await connecting
      const good = await read(sessionId)
      expect(good.route?.meters).toHaveProperty('go')
      // One read may consult the projection twice (send readiness, then the route section): fail it for the whole read.
      project.mockImplementation(() => { throw Error('private projection detail') })
      const failed = await read(sessionId)
      project.mockRestore()
      expect(failed).toMatchObject({
        sessionId, simulation: false, enabled: true, connected: true, allowSend: true, available: true,
        host: { flashAvailable: true }, jobs: good.jobs,
      })
      expect(failed.route).toBeUndefined()
      expect(JSON.stringify(failed)).not.toContain('private projection detail')
      expect((await read(sessionId)).route?.meters).toEqual(good.route?.meters)
      expect(host.sends()).toHaveLength(0)
    } finally {
      link?.close()
      project.mockRestore()
    }
  })

  it('shows a dispatch in flight as active, and afterwards only as used last', async () => {
    const { host, control, read } = await setup()
    await host.open('s-flight')
    await control('s-flight', { kind: 'enable', alias: 'qa-flight' })
    const gate = Promise.withResolvers<void>()
    host.go.script('s-flight', held(gate.promise))
    const call = drain(host.ctx.llm.stream({ ...LIVE, sessionId: SessionId('s-flight'), messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] }))
    await vi.waitFor(() => expect(host.go.sendsFor('s-flight')).toHaveLength(1))
    const during = await read('s-flight')
    expect(during.route).toMatchObject({ active: `${GO.route}-1` })
    gate.resolve()
    await call
    const after = await read('s-flight')
    expect(after.route).toMatchObject({ lastUsed: `${GO.route}-1` })
    expect(after.route?.active).toBeUndefined()
  })

  it('never waits on a Smart Flash that answers with a promise', async () => {
    const { host, control, read } = await setup()
    await host.open('s-slow')
    await control('s-slow', { kind: 'enable', alias: 'qa-slow' })
    await host.unloadFlash()
    // A legacy-shaped service whose answers never arrive.
    const stuck = () => new Promise(() => {})
    const slow = host.ctx.plugin({
      name: 'slow-subscriptions', apply(ctx: Context) {
        ctx.provide('smartFlashSubscriptions', { view: stuck, pick: stuck, owns: () => false })
      },
    })
    await slow
    const view = await read('s-slow')
    // No live route is registered behind this service: it is not taken as one, and its view is not awaited.
    expect(view).toMatchObject({ enabled: true, available: false, reason: LIVE_CODES.UNVERIFIED })
    expect(view.route).toBeUndefined()
    expect(host.sends()).toHaveLength(0)
    await slow.dispose()
    expect(await read('s-slow')).toMatchObject({ reason: LIVE_CODES.UNAVAILABLE })
  })

  it('keeps the panel\'s own refusal codes for sessions it cannot serve', async () => {
    const { host, read } = await setup()
    await host.open('s-root')
    await host.open('s-child', LIVE, { parentSession: SessionId('s-root'), origin: 'subagent', delegationDepth: 1 })
    expect(await read('s-child')).toMatchObject({ available: false, reason: DESKTOP_CODES.NOT_ROOT })
  })
})
