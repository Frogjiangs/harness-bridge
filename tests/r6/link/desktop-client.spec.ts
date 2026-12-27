// R6 / A03: the T3-side DesktopClient on a busy link, its reuse of one valid connection and the
// reasons it reports. A minimal host: real named pipe, the listener identity proof, Runner and
// JobStore through the job API. No DSH, model, profile or network.
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopClient } from '../../../src/desktop-client.ts'
import { listenerIdentity } from '../../../src/identity.ts'
import { jobs } from '../../../src/job-api.ts'
import { listenLocal, type LocalLinkEndReason, type LocalLinkLimits } from '../../../src/local-link.ts'
import { Runner } from '../../../src/runner.ts'
import { JobStore } from '../../../src/store.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()?.() })

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean | Promise<boolean>, ms = 4000) {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw Error('condition not met in time')
    await sleep(10)
  }
}
const forbidden = async (): Promise<never> => { throw Error('NO_MODEL_CALLS') }
type State = { paired: boolean; pending: boolean; code?: string; error?: string; ended?: { reason: string; at: number }; generation?: number }

async function host(options: { approve?: () => Promise<boolean>; limits?: Partial<LocalLinkLimits> } = {}) {
  const identity = listenerIdentity('a03-client')
  const db = new JobStore(':memory:')
  const scope = 'a03-client'
  const runner = new Runner(db, scope, { acquire: forbidden, run: forbidden }, { simulation: true, maxActive: 1 })
  const queued = db.create(scope, 'held', 'local-only').job.id
  const done = db.create(scope, 'ended', 'local-only').job.id
  db.transition(scope, done, ['queued'], 'cancelled')
  const codes = new Map<string, string>()
  const peers: string[] = []
  const gone: LocalLinkEndReason[] = []
  const seen = { requests: 0, parked: 0 }
  const tune = { healthDelayMs: 0 }
  const listener = await listenLocal({
    name: identity.alias,
    onPair: async ({ id, code }) => {
      peers.push(id)
      codes.set(id, code)
      return options.approve ? options.approve() : true
    },
    async handle(peer, body) {
      seen.requests++
      const msg = body as { kind?: string; nonce?: string }
      if (msg.kind === 'identity') return identity.prove(String(msg.nonce), codes.get(peer) ?? '')
      if (msg.kind === 'health' && tune.healthDelayMs > 0) await sleep(tune.healthDelayMs)
      const parks = msg.kind === 'wait'
      if (parks) seen.parked++
      try { return await jobs(runner, body, { desktop: true, canWrite: true, route: forbidden }) }
      finally { if (parks) seen.parked-- }
    },
    onDisconnect: (_id, reason) => { gone.push(reason) },
  }, options.limits)
  cleanups.push(async () => { await listener.close(); await runner.stop(); db.close() })
  return { alias: identity.alias, listener, queued, done, peers, gone, seen, tune }
}

function client() {
  const c = new DesktopClient()
  cleanups.push(() => c.close())
  return c
}
const state = async (c: DesktopClient) => await c.handle({ kind: 'connection' }) as State

async function pair(c: DesktopClient, alias: string) {
  await c.handle({ kind: 'pair', alias })
  await until(async () => (await state(c)).paired)
  return c
}

describe('DesktopClient on a saturated link', () => {
  it('parks at most the announced waits, shares identical ones, refuses the rest at once and keeps control reachable', async () => {
    const h = await host()
    const c = await pair(client(), h.alias)
    const parked = Array.from({ length: 8 }, (_, i) => c.handle({ kind: 'wait', id: h.queued, after: i, timeoutMs: 2000 }))
    await until(() => h.seen.parked === 8)
    const sent = h.seen.requests
    const twin = c.handle({ kind: 'wait', id: h.queued, after: 0, timeoutMs: 2000 }) // same as a parked one
    const refusedAt = Date.now()
    await expect(c.handle({ kind: 'wait', id: h.queued, after: 99, timeoutMs: 2000 }))
      .rejects.toMatchObject({ code: 'E_LINK_BUSY', message: 'TOO_MANY_WAITS', reason: 'wait-lane-full' })
    expect(Date.now() - refusedAt).toBeLessThan(200)
    expect(h.seen.requests).toBe(sent) // neither the twin nor the refused wait reached the host
    const start = Date.now()
    expect(await c.handle({ kind: 'status', id: h.queued })).toMatchObject({ state: 'queued' })
    expect(await c.handle({ kind: 'cancel', id: h.done })).toMatchObject({ state: 'cancelled' })
    expect(await state(c)).toMatchObject({ paired: true })
    expect(await c.handle({ kind: 'health' })).toMatchObject({ ready: true })
    expect(Date.now() - start).toBeLessThan(1000)
    expect(h.seen.parked).toBe(8) // still parked: control did not wait for them
    const [first] = await Promise.all(parked)
    const joined = await twin
    expect(joined).toEqual(first)
    expect(joined).not.toBe(first) // a copy, never a shared object
  })

  it('queues a burst of control requests within the announced slots instead of failing it', async () => {
    const h = await host({ limits: { maxInFlight: 2 } })
    const c = await pair(client(), h.alias)
    const replies = await Promise.all(Array.from({ length: 40 }, () => c.handle({ kind: 'status', id: h.queued })))
    expect(replies.every(reply => (reply as { state: string }).state === 'queued')).toBe(true)
  })

  it('bounds that queue, and a closed link fails what is still queued at once', async () => {
    const h = await host({ limits: { maxInFlight: 1 } })
    const c = await pair(client(), h.alias)
    h.tune.healthDelayMs = 300
    const queued = Array.from({ length: 65 }, () => c.handle({ kind: 'health' }).then(() => 'ok', (e: { code?: string }) => e.code))
    await expect(c.handle({ kind: 'health' })).rejects.toMatchObject({ code: 'E_LINK_BUSY', reason: 'control-lane-full' })
    const closedAt = Date.now()
    c.close()
    const results = await Promise.all(queued)
    expect(Date.now() - closedAt).toBeLessThan(1000)
    expect(results.filter(r => r === 'E_LINK_CLOSED').length).toBeGreaterThanOrEqual(64)
  })

  it('keeps a valid link when one connection check is slow, and says the check did not finish', async () => {
    const h = await host()
    const c = await pair(client(), h.alias)
    h.tune.healthDelayMs = 3000
    expect(await state(c)).toMatchObject({ paired: true, check: 'E_LINK_TIMEOUT' })
    h.tune.healthDelayMs = 0
    expect(await c.handle({ kind: 'status', id: h.queued })).toMatchObject({ state: 'queued' })
    expect(h.peers).toHaveLength(1) // no second pairing
  })
})

describe('DesktopClient connection reuse and reasons', () => {
  it('reuses the one valid link for the same name, refuses another name and never asks the owner twice', async () => {
    const h = await host()
    const c = await pair(client(), h.alias)
    expect(await c.handle({ kind: 'pair', alias: h.alias })).toMatchObject({ paired: true, reused: true, generation: 1 })
    expect(h.peers).toHaveLength(1)
    const other = await host()
    await expect(c.handle({ kind: 'pair', alias: other.alias })).rejects.toThrow('ALREADY_PAIRING_OR_PAIRED')
    expect(other.peers).toHaveLength(0)
    // No keep-alive: an idle client sends nothing.
    const before = h.seen.requests
    await sleep(300)
    expect(h.seen.requests).toBe(before)
  })

  it('answers a repeated pairing request with the same pending code while the owner decides', async () => {
    const approve = Promise.withResolvers<boolean>()
    const h = await host({ approve: () => approve.promise })
    const c = client()
    const first = await c.handle({ kind: 'pair', alias: h.alias }) as State
    expect(first).toMatchObject({ pending: true, paired: false, code: expect.stringMatching(/^\d{6}$/) })
    expect(await c.handle({ kind: 'pair', alias: h.alias })).toMatchObject({ pending: true, code: first.code })
    // The client shows the code a moment before the owner is asked; then exactly one prompt.
    await until(() => h.peers.length === 1)
    await sleep(100)
    expect(h.peers).toHaveLength(1)
    approve.resolve(true)
    await until(async () => (await state(c)).paired)
  })

  it('records why each link ended and never pairs again by itself', async () => {
    const h = await host()
    const c = await pair(client(), h.alias)
    h.listener.disconnect(h.peers[0]!)
    await until(async () => !(await state(c)).paired)
    expect(await state(c)).toMatchObject({ paired: false, error: 'LINK_LOST', ended: { reason: 'revoked' }, generation: 1 })
    await expect(c.handle({ kind: 'status', id: h.queued })).rejects.toThrow('PAIR_REQUIRED')
    await sleep(100)
    expect(h.peers).toHaveLength(1) // nothing tried to pair again

    await pair(c, h.alias) // only an explicit pairing, with a new owner decision
    expect(h.peers).toHaveLength(2)
    h.listener.disconnect(h.peers[1]!, 'expired')
    await until(async () => !(await state(c)).paired)
    expect(await state(c)).toMatchObject({ ended: { reason: 'expired' }, generation: 2 })

    await pair(c, h.alias)
    c.close()
    expect(await state(c)).toMatchObject({ paired: false, ended: { reason: 'closed' } })
    await until(() => h.gone.length === 3)
    expect(h.gone).toEqual(['revoked', 'expired', 'client-closed']) // the host saw an orderly goodbye

    await pair(c, h.alias)
    await h.listener.close()
    await until(async () => !(await state(c)).paired)
    expect(await state(c)).toMatchObject({ ended: { reason: 'host-closed' }, generation: 4 })
  })

  it('names a refused, an unreachable and a cancelled pairing', async () => {
    const h = await host({ approve: async () => false })
    const c = client()
    await c.handle({ kind: 'pair', alias: h.alias })
    await until(async () => !(await state(c)).pending)
    expect(await state(c)).toMatchObject({ paired: false, error: 'E_LINK_REJECTED', ended: { reason: 'rejected' } })

    await c.handle({ kind: 'pair', alias: `nobody-${randomBytes(4).toString('hex')}-${'0'.repeat(24)}` })
    await until(async () => !(await state(c)).pending)
    expect(await state(c)).toMatchObject({ error: 'E_LINK_UNAVAILABLE', ended: { reason: 'unreachable' } })

    const waiting = await host({ approve: () => new Promise<boolean>(() => undefined) })
    await c.handle({ kind: 'pair', alias: waiting.alias })
    expect(await state(c)).toMatchObject({ pending: true })
    expect(await c.handle({ kind: 'disconnect' })).toMatchObject({ pending: false, paired: false, ended: { reason: 'cancelled' } })
  })
})
