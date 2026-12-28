// A03 §4.2: long waits must not crowd out status, cancel or health on the same link.
// Real named pipes (throwaway names), the real Runner, JobStore and job API, as in
// an isolated wait-saturation probe. No DSH profile, model call or network.
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  connectLocal, defaultLocalLinkLane, listenLocal, LocalLinkError,
  type LocalConnection, type LocalLinkEndReason, type LocalLinkLimits,
} from '../../../src/local-link.ts'
import { jobs } from '../../../src/job-api.ts'
import { Runner } from '../../../src/runner.ts'
import { JobStore } from '../../../src/store.ts'

const WAIT_MS = 3000
/** A control reply counts as unblocked only well inside one wait period. */
const PROMPT_MS = WAIT_MS / 3

const cleanups: Array<() => unknown> = []
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()?.() })

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, ms = 3000) {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw Error('condition not met in time')
    await sleep(5)
  }
}
const linkName = () => `hb-lanes-${process.pid}-${randomBytes(5).toString('hex')}`
const forbidden = async (): Promise<never> => { throw Error('NO_MODEL_CALLS') }

type Outcome = { ok: true; at: number } | { ok: false; code: string; reason?: string; at: number }
const outcome = (p: Promise<unknown>): Promise<Outcome> => p.then(
  () => ({ ok: true as const, at: Date.now() }),
  (e: LocalLinkError) => ({ ok: false as const, code: e.code, reason: e.reason, at: Date.now() }),
)

/** One bridge listener over a real runner: a queued job that never runs (waits on it park until
 * their deadline) and an already cancelled one (cancel measures delivery). */
async function bridge(limits?: Partial<LocalLinkLimits>) {
  const db = new JobStore(':memory:')
  const scope = 'r6-lanes'
  const runner = new Runner(db, scope, { acquire: forbidden, run: forbidden }, { simulation: false, maxActive: 1 })
  const queued = db.create(scope, 'held', 'local-only').job.id
  const done = db.create(scope, 'ended', 'local-only').job.id
  db.transition(scope, done, ['queued'], 'cancelled')
  const parked = { now: 0 }
  const peers: string[] = []
  const gone: LocalLinkEndReason[] = []
  const alias = linkName()
  const listener = await listenLocal({
    name: alias,
    onPair: async peer => { peers.push(peer.id); return true },
    onDisconnect: (_id, reason) => { gone.push(reason) },
    async handle(_peer, body) {
      const parks = (body as { kind?: unknown } | null)?.kind === 'wait'
      if (parks) parked.now++
      try { return await jobs(runner, body, { desktop: true, live: true, canWrite: true, route: forbidden }) }
      finally { if (parks) parked.now-- }
    },
  }, limits)
  cleanups.push(async () => { await listener.close(); await runner.stop(); db.close() })
  const connect = async (): Promise<LocalConnection> => {
    const conn = await connectLocal({ name: alias, onCode: () => undefined, timeoutMs: 5000 })
    cleanups.push(() => conn.close())
    return conn
  }
  const wait = (conn: LocalConnection, ms = WAIT_MS) => conn.request({ kind: 'wait', id: queued, until: 'terminal', timeoutMs: ms })
  return { listener, queued, done, parked, peers, gone, connect, wait }
}

describe('request lanes on one link', () => {
  it('at the old saturation point (16 waits) status, cancel and health still answer while 8 waits stay parked', async () => {
    const b = await bridge()
    const conn = await b.connect()
    expect(conn.lanes).toEqual({ control: 16, wait: 8 })
    const sent = Date.now()
    const waits = Array.from({ length: 16 }, () => outcome(b.wait(conn)))
    await until(() => b.parked.now === 8)
    const start = Date.now()
    const [status, cancel, health] = await Promise.all([
      conn.request({ kind: 'status', id: b.queued }),
      conn.request({ kind: 'cancel', id: b.done }),
      conn.request({ kind: 'health' }),
    ])
    expect(Date.now() - start).toBeLessThan(PROMPT_MS)
    expect(b.parked.now).toBe(8) // answered while the waits were still parked, not after they ended
    expect(status).toMatchObject({ id: b.queued, state: 'queued' })
    expect(cancel).toMatchObject({ id: b.done, state: 'cancelled' })
    expect(health).toMatchObject({ ready: true })
    const replies = await Promise.all(waits)
    const refused = replies.filter(r => !r.ok)
    expect(refused).toHaveLength(8)
    for (const r of refused) {
      expect(r).toMatchObject({ code: 'E_LINK_BUSY', reason: 'wait-lane-full' })
      expect(r.at - sent).toBeLessThan(PROMPT_MS) // refused at once, never by timing out
    }
    expect(replies.filter(r => r.ok)).toHaveLength(8)
  })

  it('at the new saturation point the next wait is refused at once and every control slot still serves', async () => {
    const b = await bridge({ maxWaits: 3, maxInFlight: 4 })
    const conn = await b.connect()
    expect(conn.lanes).toEqual({ control: 4, wait: 3 })
    const waits = Array.from({ length: 3 }, () => b.wait(conn))
    await until(() => b.parked.now === 3)
    const start = Date.now()
    // All four control slots at once, with every wait slot taken.
    const control = await Promise.all([
      conn.request({ kind: 'status', id: b.queued }),
      conn.request({ kind: 'cancel', id: b.done }),
      conn.request({ kind: 'health' }),
      conn.request({ kind: 'events', id: b.queued }),
    ])
    expect(control[0]).toMatchObject({ state: 'queued' })
    expect(control[1]).toMatchObject({ state: 'cancelled' })
    const extra = await outcome(b.wait(conn))
    expect(extra).toMatchObject({ ok: false, code: 'E_LINK_BUSY', reason: 'wait-lane-full' })
    // A wait that answers at once does not park, so it is a control request.
    expect(await conn.request({ kind: 'wait', id: b.queued, timeoutMs: 0 })).toMatchObject({ job: { state: 'queued' } })
    expect(Date.now() - start).toBeLessThan(PROMPT_MS)
    expect(b.parked.now).toBe(3)
    for (const reply of await Promise.all(waits)) expect(reply).toMatchObject({ job: { state: 'queued' } })
  })

  it('keeps the control cap exactly as before, independent of the wait lane', async () => {
    const release = Promise.withResolvers<void>()
    let held = 0
    const alias = linkName()
    const listener = await listenLocal({
      name: alias, onPair: async () => true,
      async handle(_peer, body) {
        if ((body as { kind?: string }).kind === 'wait') { await sleep(100); return 'waited' }
        held++
        await release.promise
        return 'done'
      },
    }, { maxInFlight: 2, maxWaits: 1 })
    cleanups.push(() => listener.close())
    const conn = await connectLocal({ name: alias, onCode: () => undefined, timeoutMs: 5000 })
    cleanups.push(() => conn.close())
    const hung = [conn.request({ kind: 'status' }), conn.request({ kind: 'status' })]
    await until(() => held === 2)
    await expect(conn.request({ kind: 'status' })).rejects.toMatchObject({ code: 'E_LINK_BUSY', reason: 'control-lane-full' })
    expect(await conn.request({ kind: 'wait', id: 'x' })).toBe('waited') // its own lane
    release.resolve()
    expect(await Promise.all(hung)).toEqual(['done', 'done'])
  })

  it('classifies only a parking wait into the wait lane, and an unclassifiable request never into control', async () => {
    expect(defaultLocalLinkLane('p', { kind: 'wait', id: 'a' })).toBe('wait')
    expect(defaultLocalLinkLane('p', { kind: 'wait', id: 'a', timeoutMs: 1 })).toBe('wait')
    expect(defaultLocalLinkLane('p', { kind: 'wait', id: 'a', timeoutMs: 0 })).toBe('control')
    for (const body of [{ kind: 'status', id: 'a' }, { kind: 'cancel' }, { kind: 'health' }, null, 'wait', ['wait'], Object.create({ kind: 'wait' })]) {
      expect(defaultLocalLinkLane('p', body)).toBe('control')
    }
    const release = Promise.withResolvers<void>()
    const alias = linkName()
    const listener = await listenLocal({
      name: alias, onPair: async () => true,
      lane: () => { throw Error('classifier bug') },
      handle: async () => { await release.promise; return 'done' },
    }, { maxWaits: 1 })
    cleanups.push(() => listener.close())
    const conn = await connectLocal({ name: alias, onCode: () => undefined, timeoutMs: 5000 })
    cleanups.push(() => conn.close())
    const first = conn.request({ kind: 'status' })
    await expect(conn.request({ kind: 'status' })).rejects.toMatchObject({ code: 'E_LINK_BUSY', reason: 'wait-lane-full' })
    release.resolve()
    expect(await first).toBe('done')
  })
})

describe('isolation between peers and sessions', () => {
  it('gives every peer of a listener its own lanes', async () => {
    const b = await bridge()
    const a = await b.connect()
    const c = await b.connect()
    const flood = Array.from({ length: 9 }, () => outcome(b.wait(a)))
    await until(() => b.parked.now === 8)
    const own = Array.from({ length: 8 }, () => b.wait(c))
    await until(() => b.parked.now === 16) // the other peer still parks all of its own
    const start = Date.now()
    expect(await c.request({ kind: 'status', id: b.queued })).toMatchObject({ state: 'queued' })
    expect(await a.request({ kind: 'cancel', id: b.done })).toMatchObject({ state: 'cancelled' })
    expect(Date.now() - start).toBeLessThan(PROMPT_MS)
    expect((await Promise.all(flood)).filter(r => !r.ok)).toHaveLength(1)
    await Promise.all(own)
  })

  it("does not let one session's saturated link slow another session", async () => {
    const first = await bridge()
    const second = await bridge()
    const a = await first.connect()
    const b = await second.connect()
    const flood = Array.from({ length: 16 }, () => outcome(first.wait(a)))
    await until(() => first.parked.now === 8)
    const start = Date.now()
    const [status, cancel, health] = await Promise.all([
      b.request({ kind: 'status', id: second.queued }),
      b.request({ kind: 'cancel', id: second.done }),
      b.request({ kind: 'health' }),
    ])
    expect([status, cancel, health]).toMatchObject([{ state: 'queued' }, { state: 'cancelled' }, { ready: true }])
    // The second session's own waits come and go while the first one is still saturated.
    const quick = await Promise.all(Array.from({ length: 8 }, () => second.wait(b, 200)))
    expect(quick.every(reply => (reply as { job: { state: string } }).job.state === 'queued')).toBe(true)
    expect(Date.now() - start).toBeLessThan(PROMPT_MS)
    expect(first.parked.now).toBe(8)
    await Promise.all(flood)
  })
})

describe('why a link ended', () => {
  it('reports an orderly close, a revocation, an expiry and a closing listener on both sides', async () => {
    const b = await bridge()
    const orderly = await b.connect()
    orderly.close()
    expect(await orderly.closed).toMatchObject({ code: 'E_LINK_CLOSED', reason: 'closed-locally' })
    await until(() => b.gone.length === 1)

    const revoked = await b.connect()
    b.listener.disconnect(b.peers.at(-1)!)
    expect(await revoked.closed).toMatchObject({ code: 'E_LINK_REVOKED', reason: 'revoked' })

    const expired = await b.connect()
    const parked = outcome(b.wait(expired))
    await until(() => b.parked.now === 1)
    b.listener.disconnect(b.peers.at(-1)!, 'expired')
    expect(await parked).toMatchObject({ ok: false, code: 'E_LINK_REVOKED', reason: 'expired' }) // an open wait ends with it
    await expect(expired.request({ kind: 'health' })).rejects.toMatchObject({ code: 'E_LINK_REVOKED', reason: 'expired' })

    const last = await b.connect()
    await b.listener.close()
    expect(await last.closed).toMatchObject({ code: 'E_LINK_CLOSED', reason: 'closing' })
    expect(b.gone).toEqual(['client-closed', 'revoked', 'expired', 'closing'])
  })
})
