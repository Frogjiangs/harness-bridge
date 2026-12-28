/**
 * A06 with the real DesktopClient('subscription') over the real local link,
 * against a stand-in live host (fake-host.ts) and a temp DSH home. Covers what
 * the health query may and may not do: it never pairs, never sends anything
 * but `health`, and only a live peer's answer reads as ready or read-only.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopClient } from '../../../src/desktop-client.ts'
import { NEXT, createDesktopHealth, type Diagnostics } from '../../../src/health-report.ts'
import { bridgeRecord, deadPid, fakeLiveHost, liveHealth, percentile, tempHome, type FakeHost } from './fake-host.ts'

type Reply = Record<string, unknown> & { diagnostics: Diagnostics }

/**
 * A running process that is not this one, standing in for the DSH host's pid.
 * The reader rejects its own pid: the connector never writes a record, so a
 * record naming it must carry a reused pid.
 */
const HOST_PID = process.ppid

const opened: Array<{ close: () => unknown }> = []
afterEach(async () => {
  for (const item of opened.splice(0).reverse()) await item.close()
})

function setup() {
  const home = tempHome()
  const client = new DesktopClient('subscription')
  opened.push({ close: () => home.remove() }, { close: () => client.close() })
  const health = createDesktopHealth(client, { home: () => home.home })
  return { home, client, health: () => health() as Promise<Reply> }
}

async function host(options?: Parameters<typeof fakeLiveHost>[0]): Promise<FakeHost> {
  const h = await fakeLiveHost(options)
  opened.push(h)
  return h
}

/** The test is the owner: it asks for one pairing and the fake host approves it. */
async function pair(client: DesktopClient, alias: string) {
  const first = await client.handle({ kind: 'pair', alias }) as { code?: string }
  await expect.poll(async () => (await client.handle({ kind: 'connection' }) as { paired?: boolean }).paired, { timeout: 8000 }).toBe(true)
  return first
}

describe('desktop connector health, real link', () => {
  it('unpaired: answers from the client and the records, never opens a link', async () => {
    const { home, health } = setup()
    const h = await host()
    let reply = await health()
    expect(reply).toMatchObject({ target: 'desktop', paired: false, pending: false, simulation: false, mode: 'subscription', allowSend: false,
      router: { host: 'not-confirmed' } })
    expect(reply.diagnostics).toEqual({ state: 'unknown', next: NEXT.noRecord })
    home.bridge(bridgeRecord(HOST_PID))
    reply = await health()
    expect(reply.diagnostics).toMatchObject({ state: 'loaded', next: NEXT.loaded, version: '0.3.0-r6', flashAvailable: true })
    home.bridge(bridgeRecord(await deadPid()))
    expect((await health()).diagnostics).toEqual({ state: 'unavailable', next: NEXT.hostExited })
    for (let i = 0; i < 5; i++) await health()
    expect(h.pairings()).toBe(0)
    expect(h.received).toEqual([])
  })

  it('paired with send permission: the peer decides ready, the old fields stay as they were', async () => {
    const { home, client, health } = setup()
    home.bridge(bridgeRecord(HOST_PID))
    const h = await host({ write: true })
    const shown = await pair(client, h.alias)
    expect(shown.code).toMatch(/^\d{6}$/)
    h.received.length = 0
    const reply = await health()
    expect(reply).toEqual({
      ...liveHealth(true), parallel: { enabled: false, max: 0, running: 0, queued: 0, supported: false }, router: { host: 'not-confirmed' },
      diagnostics: { state: 'ready', next: NEXT.ready, version: '0.3.0-r6', flashAvailable: true,
        capabilities: [{ id: 'smart-flash.subscriptions', available: true, version: '0.2.1' }, { id: 'dsh.sessions', available: true }] },
    })
    // Only a health request reached the host: no pairing, no submission, nothing that extends the grant.
    expect(h.received).toEqual(['health'])
    expect(h.pairings()).toBe(1)
    expect(JSON.stringify(reply)).not.toContain(shown.code!)
    expect(JSON.stringify(reply)).not.toContain(h.alias)
  })

  it('reports Flash unavailable with either read-only or write permission', async () => {
    const { home, client, health } = setup()
    home.bridge(bridgeRecord(HOST_PID, 'ready', { flashAvailable: false }))
    const h = await host({ write: false })
    await pair(client, h.alias)
    expect((await health()).diagnostics).toMatchObject({ state: 'read-only', next: NEXT.readOnlyWithoutFlash, flashAvailable: false })
    h.answer(() => liveHealth(true))
    expect((await health()).diagnostics).toMatchObject({ state: 'ready', next: NEXT.readyWithoutFlash, flashAvailable: false })
  })

  it('a paused main session never offers sessionId:"new" over a manual pairing, an older plugin or no free slot', async () => {
    const { home, client, health } = setup()
    home.bridge(bridgeRecord(HOST_PID))
    const h = await host()
    await pair(client, h.alias)
    h.received.length = 0
    const remembered = createDesktopHealth(client, { home: () => home.home, rememberedMode: true })
    const slots = (max: number) => ({ enabled: true, max, running: 0, queued: 0, folders: false })
    const paused = (sessionState: string, parallel?: unknown) => () =>
      ({ ...liveHealth(true), flashAvailable: true, canSendNow: false, sessionState, ...(parallel === undefined ? {} : { parallel }) })
    const cases: Array<[string, () => unknown, () => Promise<unknown>, string]> = [
      ['manual pairing, main busy', paused('busy', slots(3)), health, NEXT.sessionBusy],
      ['manual pairing, main held', paused('review-required', slots(3)), health, NEXT.sessionReview],
      ['older plugin, main held', paused('review-required'), remembered, NEXT.sessionReview],
      ['older plugin, main busy', paused('busy'), remembered, NEXT.sessionBusy],
      ['no free slot, main held', paused('review-required', slots(0)), remembered, NEXT.sessionReview],
      ['parallel off, main busy', paused('busy', { ...slots(4), enabled: false }), remembered, NEXT.sessionBusy],
      // Only all of it together: the main session is paused, independent work may still start.
      ['remembered, main busy, slot free', paused('busy', slots(3)), remembered, NEXT.mainBusyParallel],
      ['remembered, main held, slot free', paused('review-required', slots(1)), remembered, NEXT.mainReviewParallel],
    ]
    for (const [name, answer, ask, next] of cases) {
      h.answer(answer)
      const reply = await ask() as Reply
      expect({ name, ...reply.diagnostics }).toMatchObject({ name, state: 'ready', next })
      if (next !== NEXT.mainBusyParallel && next !== NEXT.mainReviewParallel) expect(reply.diagnostics.next).not.toContain('sessionId')
    }
    // Health stayed a health check: nothing was submitted or paired again.
    expect(h.received).toEqual(cases.map(() => 'health'))
    expect(h.pairings()).toBe(1)
  })

  it('a session DSH has not opened since it restarted: a remembered grant is told to submit, a code pairing is not', async () => {
    const { home, client, health } = setup()
    home.bridge(bridgeRecord(HOST_PID))
    const h = await host()
    await pair(client, h.alias)
    const remembered = createDesktopHealth(client, { home: () => home.home, rememberedMode: true })
    const cold = { flashAvailable: true, sessionState: 'session-not-live' }
    // The plugin decides; plugins before 0.6.0 say false.
    for (const canSendNow of [true, false]) {
      h.answer(() => ({ ...liveHealth(true), ...cold, canSendNow }))
      expect(await remembered()).toMatchObject({ canSendNow, sessionState: 'session-not-live', diagnostics: { state: 'ready', next: NEXT.coldSession } })
    }
    // A code pairing does not open a session.
    expect(await health()).toMatchObject({ canSendNow: false, diagnostics: { next: NEXT.sessionUnavailable } })
  })

  it('revoked or expired by the host: disconnected, and health never re-pairs', async () => {
    for (const reason of ['revoked', 'expired'] as const) {
      const { home, client, health } = setup()
      home.bridge(bridgeRecord(HOST_PID))
      const h = await host()
      await pair(client, h.alias)
      expect((await health()).diagnostics.state).toBe('ready')
      h.disconnect(reason)
      await expect.poll(async () => (await health()).diagnostics.state).toBe('disconnected')
      const reply = await health()
      // DesktopClient sees the goodbye itself and keeps why (`ended.reason`): the wording follows it.
      expect(reply).toMatchObject({ paired: false, error: 'LINK_LOST', ended: { reason } })
      expect(reply.diagnostics).toMatchObject({ next: reason === 'expired' ? NEXT.expired : NEXT.revokedByOwner, version: '0.3.0-r6' })
      for (let i = 0; i < 3; i++) await health()
      expect(h.pairings()).toBe(1)
    }
  })

  it('the host closing its listener: disconnected, or unavailable once its process is gone', async () => {
    const { home, client, health } = setup()
    home.bridge(bridgeRecord(HOST_PID))
    const h = await host()
    await pair(client, h.alias)
    await h.close()
    await expect.poll(async () => (await health()).diagnostics.state).toBe('disconnected')
    expect((await health()).diagnostics.next).toBe(NEXT.hostClosedLink)
    home.bridge(bridgeRecord(await deadPid()))
    expect((await health()).diagnostics).toEqual({ state: 'unavailable', next: NEXT.hostExited })
  })

  it('a refused pairing is unpaired; a name nobody listens on depends on the records', async () => {
    const { home, client, health } = setup()
    const h = await host({ approve: false })
    await client.handle({ kind: 'pair', alias: h.alias })
    // While the owner decides it is unpaired with the code check as the step; once refused, a new pairing.
    await expect.poll(async () => (await health()).diagnostics.next).toBe(NEXT.pairRefused)
    expect((await health()).diagnostics.state).toBe('unpaired')

    const gone = 'r6-health-' + '0'.repeat(24)
    await client.handle({ kind: 'pair', alias: gone })
    await expect.poll(async () => (await health()).diagnostics.state).toBe('unavailable')
    expect((await health()).diagnostics.next).toBe(NEXT.unreachable)
    home.bridge(bridgeRecord(HOST_PID))
    expect((await health()).diagnostics).toMatchObject({ state: 'unpaired', next: NEXT.noListener })
  })

  it('a simulation peer is refused at pairing and never served', async () => {
    const { client, health } = setup()
    const h = await host()
    h.answer(() => ({ ...liveHealth(true), simulation: true }))
    await client.handle({ kind: 'pair', alias: h.alias })
    await expect.poll(async () => (await health()).diagnostics.next).toBe(NEXT.unverifiedPeer)
    const reply = await health()
    expect(reply.paired).toBe(false)
    expect(reply.diagnostics.state).toBe('unpaired')
  })

  it('a peer that turns into something else after pairing is unavailable, with no facts credited', async () => {
    const { home, client, health } = setup()
    home.bridge(bridgeRecord(HOST_PID))
    const h = await host()
    await pair(client, h.alias)
    h.answer(() => ({ ...liveHealth(true), target: 'acp' }))
    expect((await health()).diagnostics).toEqual({ state: 'unavailable', next: NEXT.wrongPeer })
  })

  it('disconnecting here is disconnected with a re-pair step', async () => {
    const { home, client, health } = setup()
    home.bridge(bridgeRecord(HOST_PID))
    const h = await host()
    await pair(client, h.alias)
    await client.handle({ kind: 'disconnect' })
    const reply = await health()
    expect(reply).toMatchObject({ paired: false, ended: { reason: 'closed' } })
    expect(reply.diagnostics).toMatchObject({ state: 'disconnected', next: NEXT.closedHere })
    // Health after an orderly close neither reconnects nor pairs again.
    expect(h.pairings()).toBe(1)
  })

  it('latency: 30 health calls each, unpaired and paired', async () => {
    const { home, client, health } = setup()
    home.bridge(bridgeRecord(HOST_PID))
    const measure = async () => {
      const samples: number[] = []
      for (let i = 0; i < 30; i++) {
        const started = performance.now()
        await health()
        samples.push(performance.now() - started)
      }
      return { n: samples.length, p50: percentile(samples, 50), p95: percentile(samples, 95), max: Math.max(...samples) }
    }
    const unpaired = await measure()
    const h = await host()
    await pair(client, h.alias)
    const paired = await measure()
    console.log('[A06 latency ms]', JSON.stringify({ unpaired, paired }, (_k, v) => typeof v === 'number' ? Math.round(v * 100) / 100 : v))
    expect(unpaired.p95).toBeLessThan(300)
    expect(paired.p95).toBeLessThan(300)
  })
})
