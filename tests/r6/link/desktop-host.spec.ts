// R6 / A03 on the desktop host (desktop.ts) inside a real DSH rc.2 fixture: wait saturation on
// the real listener, isolation between two sessions, grant time limits to the millisecond,
// the live host's owner-chosen extended grant, and revocation. Simulation routes only; no
// user profile, credential, network or real model.
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { parseView, request, type BridgeView, type PanelAction } from '../../../src/client/remote.ts'
import { desktopAgent } from '../../../src/desktop-agent.ts'
import { DesktopClient } from '../../../src/desktop-client.ts'
import { ABSOLUTE_MS, createDesktopHost, EXTENDED_MS, IDLE_MS, installDesktop } from '../../../src/desktop.ts'
import { connectLocal, type LocalConnection, type LocalLinkError } from '../../../src/local-link.ts'
import { TERMINAL } from '../../../src/protocol.ts'
import { JobStore } from '../../../src/store.ts'
import { SMART_MODEL, SMART_PROVIDER } from '../../../vendor/smart-flash/contracts.ts'
import { createDesktopFixture, type DesktopFixture } from '../../desktop-fixture.ts'

type View = BridgeView & { lastLink?: { reason: string; endedAt: number } }
type State = { paired: boolean; pending: boolean; extended?: boolean; ended?: { reason: string } }
type Gate = { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }

let fixture: DesktopFixture | undefined
let db: JobStore | undefined
let now = Date.now()
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  try { while (cleanups.length > 0) await cleanups.pop()?.() } finally {
    await fixture?.close()
    fixture = undefined
    db?.close()
    db = undefined
  }
})

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean | Promise<boolean>, ms = 5000) {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw Error('condition not met in time')
    await sleep(10)
  }
}

/** Simulation host (installDesktop), or the live host's rules (`live:true`) over the simulation's
 * agent entry: enough for pairing, time limits and revocation; nothing reaches a real model.
 * The clock is frozen unless a test moves `now`. */
async function setup(options: { live?: boolean; gate?: Gate } = {}) {
  now = Date.now()
  const store = db = new JobStore(':memory:')
  fixture = await createDesktopFixture(async (host, studio) => {
    await host.plugin({
      inject: ['llm', 'agents', 'typert', 'typertGateway', 'connection', 'sessions'],
      apply(ctx) {
        const gate = options.gate
        if (gate) ctx.on('agent/pre-step', async ({ signal }, next) => {
          gate.entered.resolve()
          if (!signal.aborted) await Promise.race([gate.release.promise, new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true }))])
          return next()
        })
        if (!options.live) { installDesktop(ctx, studio, store, () => now); return }
        createDesktopHost(ctx, {
          agent: desktopAgent(ctx), live: true, scope: 'live:',
          route: async () => ({ simulation: false, mode: 'auto', meters: {} }),
          snapshot: async () => undefined,
        }, store, () => now)
      },
    })
  })
  const f = fixture
  const scope = (options.live ? 'live:' : 'desktop:')
  const panel = async (sessionId: string = f.sessionId, action: PanelAction = { kind: 'read' }) =>
    parseView(await request(f.client, sessionId, action), sessionId) as View
  const enable = async (sessionId: string = f.sessionId) =>
    (await panel(sessionId, { kind: 'enable', alias: 'a03-' + randomUUID().slice(0, 8) })).alias
  /** As in Runner.submit, a queued main job already names its bound session.
   * Without this binding the live host correctly denies a temporary pairing. */
  const held = (sessionId: string = f.sessionId) =>
    store.create(scope + sessionId, 'held-' + randomUUID(), 'local-only', undefined, false, undefined, sessionId).job.id
  const ended = (sessionId: string = f.sessionId) => {
    const id = held(sessionId)
    store.transition(scope + sessionId, id, ['queued'], 'cancelled')
    return id
  }
  async function owner(sessionId: string, code: () => string | undefined, choice: { allowSend?: boolean; extended?: boolean }) {
    let id = ''
    await until(async () => {
      const pending = (await panel(sessionId)).pending
      id = pending?.id ?? ''
      return pending !== undefined && pending.code === code()
    })
    const extended = choice.extended === undefined ? {} : { extended: choice.extended }
    await panel(sessionId, { kind: 'pair', id, accept: true, allowSend: choice.allowSend ?? false, ...extended })
  }
  /** T3's real client: pairing code shown, the owner accepts in the panel. */
  async function pair(c: DesktopClient, alias: string, sessionId: string = f.sessionId, choice: { allowSend?: boolean; extended?: boolean } = {}) {
    const offer = await c.handle({ kind: 'pair', alias }) as { code?: string }
    await owner(sessionId, () => offer.code, choice)
    await until(async () => (await c.handle({ kind: 'connection' }) as State).paired)
  }
  /** A client that does not gate its own requests at all, as an old or hostile T3 would. */
  async function pairRaw(alias: string, sessionId: string = f.sessionId) {
    let code: string | undefined
    const connecting = connectLocal({ name: alias, onCode: c => { code = c }, timeoutMs: 10_000 })
    await owner(sessionId, () => code, { allowSend: true })
    const conn = await connecting
    cleanups.push(() => conn.close())
    return conn
  }
  return { f, panel, enable, held, ended, pair, pairRaw }
}

function client(mode: 'simulation' | 'subscription' = 'simulation') {
  const c = new DesktopClient(mode)
  cleanups.push(() => c.close())
  return c
}

async function secondSession(f: DesktopFixture) {
  const cwd = await mkdtemp(join(tmpdir(), 'hb-a03-'))
  const sessionId = `desktop-${randomUUID()}`
  const handle = await f.host.agents.create({
    sessionId: SessionId(sessionId), agentOptions: { provider: SMART_PROVIDER, model: SMART_MODEL }, meta: { cwd },
  })
  cleanups.push(async () => { await handle.dispose(); await rm(cwd, { recursive: true, force: true, maxRetries: 3 }) })
  return sessionId
}

type Outcome = { settled: boolean; ok?: boolean; code?: string; reason?: string }
function track(p: Promise<unknown>): Outcome {
  const out: Outcome = { settled: false }
  p.then(() => { out.settled = true; out.ok = true }, (e: LocalLinkError) => {
    out.settled = true
    out.ok = false
    out.code = e.code
    out.reason = e.reason
  })
  return out
}

describe('wait saturation on the real desktop listener', () => {
  it('a raw client holding every wait slot cannot block status, cancel or health; another session submits and finishes meanwhile', async () => {
    const { f, enable, held, ended, pair, pairRaw } = await setup()
    const aliasA = await enable()
    const raw: LocalConnection = await pairRaw(aliasA)
    expect(raw.lanes).toEqual({ control: 16, wait: 8 })
    const parkedJob = held()
    const doneJob = ended()
    const waits = Array.from({ length: 16 }, () => track(raw.request({ kind: 'wait', id: parkedJob, until: 'terminal', timeoutMs: 8000 })))
    await until(() => waits.filter(w => w.settled).length === 8)
    expect(waits.filter(w => w.settled).every(w => w.code === 'E_LINK_BUSY' && w.reason === 'wait-lane-full')).toBe(true)

    const start = Date.now()
    expect(await raw.request({ kind: 'status', id: parkedJob })).toMatchObject({ state: 'queued' })
    expect(await raw.request({ kind: 'cancel', id: doneJob })).toMatchObject({ state: 'cancelled' })
    expect(await raw.request({ kind: 'health' })).toMatchObject({ ready: true, target: 'desktop' })
    expect(Date.now() - start).toBeLessThan(1000)
    expect(waits.filter(w => !w.settled)).toHaveLength(8) // still parked

    // A second DSH session, its own listener and runner: a real (simulated) task completes.
    const sessionB = await secondSession(f)
    const b = client()
    await pair(b, await enable(sessionB), sessionB, { allowSend: true })
    const ack = await b.handle({ kind: 'submit', requestId: 'b-1', text: '只测试模拟通路。' }) as { id: string }
    const reply = await b.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 6000 }) as { job: { state: string; sessionId: string } }
    expect(reply.job).toMatchObject({ state: 'completed', sessionId: sessionB })
    expect(waits.filter(w => !w.settled)).toHaveLength(8) // session A's waits never let go meanwhile
    await expect(b.handle({ kind: 'status', id: parkedJob })).rejects.toThrow() // and B cannot see A's job
  }, 30_000)

  it('a targeted cancel reaches a running task while the same link has every wait slot parked on it', async () => {
    const gate: Gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    const { enable, pair } = await setup({ gate })
    try {
      const c = client()
      await pair(c, await enable(), undefined, { allowSend: true })
      const ack = await c.handle({ kind: 'submit', requestId: 'held', text: '测试在途取消' }) as { id: string }
      await gate.entered.promise
      const waits = Array.from({ length: 8 }, (_, i) => track(c.handle({ kind: 'wait', id: ack.id, after: 100 + i, until: 'terminal', timeoutMs: 10_000 })))
      await expect(c.handle({ kind: 'wait', id: ack.id, after: 99, until: 'terminal', timeoutMs: 10_000 })).rejects.toMatchObject({ message: 'TOO_MANY_WAITS' })
      const start = Date.now()
      expect(await c.handle({ kind: 'status', id: ack.id })).toMatchObject({ state: 'running' })
      expect(await c.handle({ kind: 'cancel', id: ack.id })).toMatchObject({ state: expect.stringMatching(/^(cancelling|cancelled)$/) })
      expect(Date.now() - start).toBeLessThan(1000)
      await until(() => waits.every(w => w.settled), 8000)
      expect(waits.every(w => w.ok)).toBe(true)
      const final = await c.handle({ kind: 'status', id: ack.id }) as { state: string }
      expect(TERMINAL.has(final.state)).toBe(true)
      expect(final.state).not.toBe('completed')
    } finally { gate.release.resolve() }
  }, 30_000)
})

describe('grant time limits', () => {
  it('ordinary grant: 5 minutes idle, to the millisecond; an extended request on the simulation host stays ordinary', async () => {
    const { panel, enable, pair } = await setup()
    const c = client()
    await pair(c, await enable(), undefined, { extended: true })
    const approved = now
    expect(await panel()).toMatchObject({ connected: true, expiresAt: approved + IDLE_MS })
    expect((await panel()).extended).toBeUndefined()
    now = approved + IDLE_MS - 1
    expect(await c.handle({ kind: 'list' })).toEqual([]) // still valid, and this use restarts the idle time
    now += IDLE_MS
    await expect(c.handle({ kind: 'list' })).rejects.toMatchObject({ code: 'E_LINK_REVOKED', reason: 'expired' })
    expect(await c.handle({ kind: 'connection' })).toMatchObject({ paired: false, ended: { reason: 'expired' } })
    expect(await panel()).toMatchObject({ connected: false, lastLink: { reason: 'expired', endedAt: now } })
  })

  it('ordinary grant: 30 minutes at most even when used every few minutes', async () => {
    const { panel, enable, pair } = await setup()
    const c = client()
    await pair(c, await enable())
    const approved = now
    for (let t = IDLE_MS - 1000; t < ABSOLUTE_MS; t += IDLE_MS - 1000) {
      now = approved + t
      await c.handle({ kind: 'list' })
    }
    now = approved + ABSOLUTE_MS - 1
    expect(await c.handle({ kind: 'list' })).toEqual([])
    now = approved + ABSOLUTE_MS
    await expect(c.handle({ kind: 'list' })).rejects.toMatchObject({ code: 'E_LINK_REVOKED', reason: 'expired' })
    expect(await panel()).toMatchObject({ connected: false, lastLink: { reason: 'expired' } })
  })

  it('live host, owner-checked extended grant: 12 hours, never cut by idle time, reported on both sides', async () => {
    const { panel, enable, pair } = await setup({ live: true })
    const c = client('subscription')
    await pair(c, await enable(), undefined, { extended: true })
    const approved = now
    expect(await panel()).toMatchObject({ connected: true, extended: true, expiresAt: approved + EXTENDED_MS })
    expect(await c.handle({ kind: 'connection' })).toMatchObject({ paired: true, extended: true })
    expect(await c.handle({ kind: 'health' })).toMatchObject({ simulation: false, extended: true })
    now = approved + 3 * IDLE_MS // no request for 15 minutes
    expect(await panel()).toMatchObject({ connected: true, extended: true })
    now = approved + EXTENDED_MS - 1
    expect(await c.handle({ kind: 'list' })).toEqual([])
    now = approved + EXTENDED_MS
    expect(await panel()).toMatchObject({ connected: false, lastLink: { reason: 'expired' } })
    await until(async () => !(await c.handle({ kind: 'connection' }) as State).paired)
    expect(await c.handle({ kind: 'connection' })).toMatchObject({ ended: { reason: 'expired' } })
  })

  it('live host without the owner check keeps the ordinary limits', async () => {
    const { panel, enable, pair } = await setup({ live: true })
    const c = client('subscription')
    await pair(c, await enable(), undefined, { extended: false })
    const approved = now
    expect(await panel()).toMatchObject({ connected: true, expiresAt: approved + IDLE_MS })
    expect(await c.handle({ kind: 'health' })).not.toHaveProperty('extended')
    now = approved + IDLE_MS
    expect(await panel()).toMatchObject({ connected: false, lastLink: { reason: 'expired' } })
  })
})

describe('revocation and the end of a connection', () => {
  it('revoking an extended grant takes effect at once: the open wait ends, nothing re-pairs, and a fresh client must ask again', async () => {
    const { f, panel, enable, pair, held } = await setup({ live: true })
    const c = client('subscription')
    const alias = await enable()
    await pair(c, alias, undefined, { extended: true })
    const job = held()
    expect(await c.handle({ kind: 'status', id: job })).toMatchObject({ id: job, sessionId: f.sessionId, state: 'queued' })
    const wait = track(c.handle({ kind: 'wait', id: job, until: 'terminal', timeoutMs: 15_000 }))
    await sleep(100)
    expect(wait, 'wait must still be pending before the owner disconnects').toEqual({ settled: false })
    const revokedAt = Date.now()
    expect(await panel(undefined, { kind: 'disconnect' })).toMatchObject({ connected: false, lastLink: { reason: 'revoked' } })
    await until(() => wait.settled, 2000)
    expect(Date.now() - revokedAt).toBeLessThan(1000)
    expect(wait).toMatchObject({ ok: false, code: 'E_LINK_REVOKED', reason: 'revoked' })
    expect(await c.handle({ kind: 'connection' })).toMatchObject({ paired: false, ended: { reason: 'revoked' } })
    await expect(c.handle({ kind: 'status', id: job })).rejects.toThrow('PAIR_REQUIRED')
    await sleep(200)
    expect((await panel()).pending).toBeUndefined() // no automatic pairing attempt

    // A new process has nothing to reuse: it starts a pairing that only the owner can grant.
    const fresh = client('subscription')
    await expect(fresh.handle({ kind: 'status', id: job })).rejects.toThrow('PAIR_REQUIRED')
    const offer = await fresh.handle({ kind: 'pair', alias }) as State
    expect(offer).toMatchObject({ pending: true, paired: false })
    await until(async () => (await panel()).pending !== undefined)
  })

  it('a client that ends its own connection leaves the finished task and an orderly end on the panel', async () => {
    const { panel, enable, pair } = await setup()
    const c = client()
    await pair(c, await enable(), undefined, { allowSend: true })
    const ack = await c.handle({ kind: 'submit', requestId: 'once', text: '只测试模拟通路。' }) as { id: string }
    const reply = await c.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 6000 }) as { job: { state: string } }
    expect(reply.job.state).toBe('completed')
    c.close()
    await until(async () => !(await panel()).connected)
    const view = await panel()
    expect(view).toMatchObject({ connected: false, lastLink: { reason: 'client-closed' } })
    expect(view.jobs[0]).toMatchObject({ id: ack.id, state: 'completed' })
  })
})
