// @vitest-environment node
/**
 * 0.4.106 · C06 (slow resumed submits must not starve cancel/health/status behind full control lane)
 * & W4-9 reconnect-storm regression (remembered-device maxPending scaling on concurrent reconnects).
 *
 * Uses real listenLocal, connectLocal, Lanes, RememberedClient, Runner, JobStore, and jobs().
 * No DSH profile, model call, or network access.
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Lanes } from '../src/desktop-client.ts'
import { jobs } from '../src/job-api.ts'
import {
  connectLocal,
  defaultLocalLinkLane,
  listenLocal,
  LocalLinkError,
  type LocalConnection,
  type LocalLinkLimits,
} from '../src/local-link.ts'
import { RememberedClient } from '../src/remembered-client.ts'
import { devicePipe, enrollDevice, loadDevice } from '../src/remembered-device.ts'
import { Runner } from '../src/runner.ts'
import { JobStore } from '../src/store.ts'
import type { Command } from '../src/protocol.ts'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 15_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 4000): Promise<void> {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(5)
  }
}

const linkName = (tag: string) => `hb-c06-${tag}-${process.pid}-${randomBytes(4).toString('hex')}`
const forbidden = async (): Promise<never> => { throw new Error('NO_ROUTE_CALLS') }

function withBarrier<T = void>() {
  const gate = Promise.withResolvers<T>()
  cleanups.push(() => { gate.resolve(undefined as T) })
  return gate
}

function mute(promises: readonly Promise<unknown>[]): void {
  for (const p of promises) void p.catch(() => undefined)
}

describe('C06 · slow resumed submits never block cancel, health or status on Lanes', () => {
  it('delivers cancel, health and status immediately while 16 slow resumed submits block on a load barrier, keeping control <= 16 and 8 waits independent', async () => {
    const db = new JobStore(':memory:')
    const scope = 'c06-lanes'
    const mainSession = 'main-c06'
    const runEntered = withBarrier()
    const runRelease = withBarrier()
    let mainAborted = false

    const runner = new Runner(
      db,
      scope,
      {
        acquire: async sid => sid ?? mainSession,
        async run(sessionId, _text, signal) {
          if (sessionId === mainSession) {
            runEntered.resolve()
            await new Promise<void>(resolve => {
              if (signal.aborted) { mainAborted = true; resolve(); return }
              signal.addEventListener('abort', () => { mainAborted = true; resolve() }, { once: true })
              void runRelease.promise.then(() => resolve())
            })
            if (signal.aborted) return { stopReason: 'cancelled', text: '' }
            return { stopReason: 'end_turn', text: 'main-done' }
          }
          return { stopReason: 'end_turn', text: `resumed-${sessionId}` }
        },
      },
      {
        simulation: false,
        session: mainSession,
        maxActive: 20,
        maxQueued: 64,
        workers: { slots: () => 16, maxQueued: 64 },
      },
    )

    // Separate queued job for parking 8 independent waits throughout the test.
    const waitTarget = db.create(scope, 'parked-wait-target', 'local-only', undefined, false, undefined, mainSession).job.id

    const loadBarrier = withBarrier()
    let controlInFlight = 0
    let peakControlInFlight = 0
    let submitInFlight = 0
    let peakSubmitInFlight = 0
    let waitInFlight = 0
    let peakWaitInFlight = 0
    let slowSubmitsAtBarrier = 0
    let cancelArrivedAtHost = 0

    const alias = linkName('core')
    const listener = await listenLocal({
      name: alias,
      lane: defaultLocalLinkLane,
      onPair: async () => true,
      async handle(_peer, body, signal) {
        const lane = defaultLocalLinkLane('', body)
        const cmd = body as Command
        if (lane === 'wait') {
          waitInFlight++
          peakWaitInFlight = Math.max(peakWaitInFlight, waitInFlight)
        } else {
          controlInFlight++
          peakControlInFlight = Math.max(peakControlInFlight, controlInFlight)
          if (cmd.kind === 'submit') {
            submitInFlight++
            peakSubmitInFlight = Math.max(peakSubmitInFlight, submitInFlight)
          }
        }
        try {
          if (cmd.kind === 'submit' && cmd.sessionId?.startsWith('worker-resume-')) {
            // Simulates desktop.ts -> workers.prepare() blocking on archived session load/unarchive before submit returns.
            slowSubmitsAtBarrier++
            await loadBarrier.promise
          }
          if (cmd.kind === 'cancel') cancelArrivedAtHost++
          return await jobs(runner, body, {
            desktop: true,
            live: true,
            canWrite: true,
            sessionId: mainSession,
            signal,
            route: forbidden,
            workers: {
              target: sid => sid,
              owns: sid => sid.startsWith('worker-resume-'),
            },
          })
        } finally {
          if (lane === 'wait') {
            waitInFlight--
          } else {
            if (cmd.kind === 'submit') submitInFlight--
            controlInFlight--
          }
        }
      },
    })
    cleanups.push(async () => {
      loadBarrier.resolve()
      runRelease.resolve()
      await listener.close()
      await runner.stop()
      db.close()
    })

    const conn = await connectLocal({ name: alias, onCode: () => undefined, timeoutMs: 5000 })
    cleanups.push(() => conn.close())
    expect(conn.lanes).toEqual({ control: 16, wait: 8 })
    const lanes = new Lanes(conn)

    // 1. Start a real cancellable task on the main session.
    const startedJob = await lanes.send(
      { kind: 'submit', requestId: 'c06-run-1', text: 'long-running task' },
      5000,
    ) as { id: string; state: string }
    await runEntered.promise

    // 2. Park 8 independent waits on waitTarget to prove the wait lane stays completely isolated.
    const waits = Array.from({ length: 8 }, (_, i) =>
      lanes.send({ kind: 'wait', id: waitTarget, after: i, until: 'terminal', timeoutMs: 2500 }, 6000),
    )
    mute(waits)
    await until(() => waitInFlight === 8)

    // 3. Saturate with 16 slow resumed submits on 16 distinct worker sessions, all stuck at loadBarrier.
    const slowSubmits = Array.from({ length: 16 }, (_, i) =>
      lanes.send(
        {
          kind: 'submit',
          requestId: `c06-resume-${i + 1}`,
          text: `resume worker ${i + 1}`,
          sessionId: `worker-resume-${i + 1}`,
        },
        20_000,
      ),
    )
    mute(slowSubmits)

    // Wait until the slow submits fill up to their limit (15 after fix; 16 before fix).
    await until(() => slowSubmitsAtBarrier >= 15)
    await sleep(40)

    // 4. Without releasing loadBarrier: cancel, health, and status MUST all succeed immediately!
    const urgentStart = Date.now()
    const cancelReply = await lanes.send({ kind: 'cancel', id: startedJob.id }, 1000) as { id: string; state: string }
    const cancelMs = Date.now() - urgentStart

    expect(cancelArrivedAtHost).toBe(1)
    expect(cancelMs).toBeLessThan(900)
    expect(cancelReply.id).toBe(startedJob.id)
    expect(['cancelling', 'cancelled']).toContain(cancelReply.state)
    await until(() => mainAborted)

    const [healthReply, statusReply] = await Promise.all([
      lanes.send({ kind: 'health' }, 1000) as Promise<{ ready: boolean }>,
      lanes.send({ kind: 'status', id: startedJob.id }, 1000) as Promise<{ id: string; state: string }>,
    ])
    expect(healthReply).toMatchObject({ ready: true })
    expect(statusReply.id).toBe(startedJob.id)

    // Strict concurrency invariants while barrier is still held.
    expect(slowSubmitsAtBarrier).toBe(15)
    expect(peakSubmitInFlight).toBeLessThanOrEqual(15)
    expect(peakControlInFlight).toBeLessThanOrEqual(16)
    expect(waitInFlight).toBe(8)
    expect(peakWaitInFlight).toBe(8)

    // 5. Release the barrier: all 16 slow submits (including the queued 16th) drain cleanly.
    loadBarrier.resolve()
    const submitReplies = await Promise.all(slowSubmits) as Array<{ id: string; requestId?: string }>
    expect(submitReplies).toHaveLength(16)
    expect(slowSubmitsAtBarrier).toBe(16)
    expect(peakControlInFlight).toBeLessThanOrEqual(16)

    const waitReplies = await Promise.all(waits)
    expect(waitReplies).toHaveLength(8)
    expect(controlInFlight).toBe(0)
    expect(waitInFlight).toBe(0)
  })

  it('keeps RememberedClient cancel, health and status responsive under 16 slow resumed submits (20s submit vs 5s cancel)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-c06-rem-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
    enrollDevice(dir, 'sess-c06', true)
    const device = loadDevice(dir)!

    const loadBarrier = withBarrier()
    let controlInFlight = 0
    let peakControlInFlight = 0
    let submitArrived = 0
    let cancelArrived = 0

    const listener = await listenLocal({
      name: devicePipe(device),
      deviceKey: device.key,
      lane: defaultLocalLinkLane,
      onPair: async () => true,
      async handle(_peer, body) {
        const cmd = body as Command
        controlInFlight++
        peakControlInFlight = Math.max(peakControlInFlight, controlInFlight)
        try {
          if (cmd.kind === 'health') {
            return { target: 'desktop', simulation: false, subscriptionOnly: true, mode: 'subscription', write: true, ready: true }
          }
          if (cmd.kind === 'submit') {
            submitArrived++
            await loadBarrier.promise
            return { id: cmd.requestId, state: 'queued', sessionId: cmd.sessionId }
          }
          if (cmd.kind === 'cancel') {
            cancelArrived++
            return { id: cmd.id, state: 'cancelled' }
          }
          if (cmd.kind === 'status') {
            return { id: cmd.id, state: 'running' }
          }
          return { ok: true }
        } finally {
          controlInFlight--
        }
      },
    })
    cleanups.push(async () => {
      loadBarrier.resolve()
      await listener.close()
    })

    const client = new RememberedClient(dir)
    cleanups.push(() => client.close())
    expect(await client.handle({ kind: 'health' })).toMatchObject({ paired: true, allowSend: true })

    const slowSubmits = Array.from({ length: 16 }, (_, i) =>
      client.handle({
        kind: 'submit',
        requestId: `rem-sub-${i + 1}`,
        text: `slow resume ${i + 1}`,
        sessionId: `w-${i + 1}`,
      }),
    )
    mute(slowSubmits)

    await until(() => submitArrived >= 15)
    await sleep(40)

    const guardTimeout = <T>(p: Promise<T>, label: string) => {
      void p.catch(() => undefined)
      return Promise.race([
        p,
        sleep(1200).then(() => { throw new Error(`${label} blocked behind slow submits`) }),
      ])
    }

    const cancelReply = await guardTimeout(client.handle({ kind: 'cancel', id: 'job-active' }), 'cancel')
    expect(cancelArrived).toBe(1)
    expect(cancelReply).toEqual({ id: 'job-active', state: 'cancelled' })

    const healthReply = await guardTimeout(client.handle({ kind: 'health' }), 'health')
    expect(healthReply).toMatchObject({ paired: true, ready: true })

    const statusReply = await guardTimeout(client.handle({ kind: 'status', id: 'job-active' }), 'status')
    expect(statusReply).toEqual({ id: 'job-active', state: 'running' })

    expect(submitArrived).toBe(15)
    expect(peakControlInFlight).toBeLessThanOrEqual(16)

    loadBarrier.resolve()
    const results = await Promise.all(slowSubmits)
    expect(results).toHaveLength(16)
    expect(submitArrived).toBe(16)
    expect(peakControlInFlight).toBeLessThanOrEqual(16)
    expect(controlInFlight).toBe(0)
  })

  it('orders queued cancel ahead of queued status/health and queued submits, preserving FIFO within each class', async () => {
    const slowGate = withBarrier()
    const statusGate = withBarrier()
    const order: string[] = []
    let inFlight = 0
    let peakInFlight = 0

    const alias = linkName('prio')
    const listener = await listenLocal({
      name: alias,
      lane: defaultLocalLinkLane,
      onPair: async () => true,
      async handle(_peer, body) {
        const cmd = body as Command
        inFlight++
        peakInFlight = Math.max(peakInFlight, inFlight)
        try {
          if (cmd.kind === 'submit') {
            order.push(`submit:${cmd.requestId}`)
            if (cmd.requestId === 's1') await slowGate.promise
            return { id: cmd.requestId }
          }
          if (cmd.kind === 'status') {
            order.push(`status:${cmd.id}`)
            if (cmd.id === 'st1') await statusGate.promise
            return { id: cmd.id }
          }
          if (cmd.kind === 'cancel') {
            order.push(`cancel:${cmd.id}`)
            return { id: cmd.id }
          }
          return { ok: true }
        } finally {
          inFlight--
        }
      },
    }, { maxInFlight: 2, maxWaits: 2 })
    cleanups.push(async () => {
      slowGate.resolve()
      statusGate.resolve()
      await listener.close()
    })

    const conn = await connectLocal({ name: alias, onCode: () => undefined, timeoutMs: 5000 })
    cleanups.push(() => conn.close())
    const lanes = new Lanes(conn)

    // Occupy slow slot (1/1) with s1 and reserved slot (2/2) with st1.
    const s1 = lanes.send({ kind: 'submit', requestId: 's1', text: 'one' }, 5000)
    const st1 = lanes.send({ kind: 'status', id: 'st1' }, 5000)
    mute([s1, st1])
    await until(() => order.length === 2)

    // Enqueue slow submits first, then normal status, then urgent cancels.
    const s2 = lanes.send({ kind: 'submit', requestId: 's2', text: 'two' }, 5000)
    const s3 = lanes.send({ kind: 'submit', requestId: 's3', text: 'three' }, 5000)
    const st2 = lanes.send({ kind: 'status', id: 'st2' }, 5000)
    const c1 = lanes.send({ kind: 'cancel', id: 'c1' }, 5000)
    const c2 = lanes.send({ kind: 'cancel', id: 'c2' }, 5000)
    mute([s2, s3, st2, c1, c2])

    // Release st1 while s1 is still blocked: c1 -> c2 -> st2 must all run while s2/s3 stay queued.
    statusGate.resolve()
    await Promise.all([st1, c1, c2, st2])
    expect(order.slice(2)).toEqual(['cancel:c1', 'cancel:c2', 'status:st2'])

    // Release s1: s2 then s3 drain in FIFO order.
    slowGate.resolve()
    await Promise.all([s1, s2, s3])
    expect(order.slice(5)).toEqual(['submit:s2', 'submit:s3'])
    expect(peakInFlight).toBeLessThanOrEqual(2)
    expect(inFlight).toBe(0)
  })

  it('never deadlocks when negotiated control capacity is 1: submit still runs, cancel preempts queued submit, and waits stay independent', async () => {
    const firstSubmitGate = withBarrier()
    const waitGate = withBarrier()
    const order: string[] = []
    let controlInFlight = 0
    let peakControl = 0
    let waitInFlight = 0

    const alias = linkName('cap1')
    const listener = await listenLocal({
      name: alias,
      lane: defaultLocalLinkLane,
      onPair: async () => true,
      async handle(_peer, body) {
        const lane = defaultLocalLinkLane('', body)
        const cmd = body as Command
        if (lane === 'wait') {
          waitInFlight++
          try {
            await waitGate.promise
            return { waited: true }
          } finally {
            waitInFlight--
          }
        }
        controlInFlight++
        peakControl = Math.max(peakControl, controlInFlight)
        try {
          if (cmd.kind === 'submit') {
            order.push(`submit:${cmd.requestId}`)
            if (cmd.requestId === 'cap1-s1') await firstSubmitGate.promise
            return { id: cmd.requestId }
          }
          if (cmd.kind === 'cancel') {
            order.push(`cancel:${cmd.id}`)
            return { id: cmd.id, state: 'cancelled' }
          }
          if (cmd.kind === 'status') {
            order.push(`status:${cmd.id}`)
            return { id: cmd.id, state: 'queued' }
          }
          return { ready: true }
        } finally {
          controlInFlight--
        }
      },
    }, { maxInFlight: 1, maxWaits: 2 })
    cleanups.push(async () => {
      firstSubmitGate.resolve()
      waitGate.resolve()
      await listener.close()
    })

    const conn = await connectLocal({ name: alias, onCode: () => undefined, timeoutMs: 5000 })
    cleanups.push(() => conn.close())
    expect(conn.lanes).toEqual({ control: 1, wait: 2 })
    const lanes = new Lanes(conn)

    const s1 = lanes.send({ kind: 'submit', requestId: 'cap1-s1', text: 'first' }, 5000)
    mute([s1])
    await until(() => order.includes('submit:cap1-s1'))

    // Independent waits still park while the single control slot is held by submit.
    const w1 = lanes.send({ kind: 'wait', id: 'j1', after: 0, timeoutMs: 3000 }, 5000)
    const w2 = lanes.send({ kind: 'wait', id: 'j2', after: 0, timeoutMs: 3000 }, 5000)
    mute([w1, w2])
    await until(() => waitInFlight === 2)

    // Queue another submit, a status, and a cancel behind s1.
    const s2 = lanes.send({ kind: 'submit', requestId: 'cap1-s2', text: 'second' }, 5000)
    const st = lanes.send({ kind: 'status', id: 'j1' }, 5000)
    const cn = lanes.send({ kind: 'cancel', id: 'j1' }, 5000)
    mute([s2, st, cn])

    firstSubmitGate.resolve()
    await Promise.all([s1, s2, st, cn])
    expect(order).toEqual(['submit:cap1-s1', 'cancel:j1', 'status:j1', 'submit:cap1-s2'])
    expect(peakControl).toBe(1)

    waitGate.resolve()
    await Promise.all([w1, w2])
    expect(controlInFlight).toBe(0)
    expect(waitInFlight).toBe(0)
    expect(await lanes.send({ kind: 'health' }, 2000)).toEqual({ ready: true })
  })

  it('remains backward-compatible with legacy hosts that omit lanes in accept', async () => {
    const slowGate = withBarrier()
    const waitGate = withBarrier()
    let waitInFlight = 0
    let submitArrived = 0
    let cancelArrived = 0

    const alias = linkName('legacy')
    const listener = await listenLocal({
      name: alias,
      lane: defaultLocalLinkLane,
      onPair: async () => true,
      async handle(_peer, body) {
        const lane = defaultLocalLinkLane('', body)
        const cmd = body as Command
        if (lane === 'wait') {
          waitInFlight++
          try { await waitGate.promise; return { ok: true } } finally { waitInFlight-- }
        }
        if (cmd.kind === 'submit') {
          submitArrived++
          await slowGate.promise
          return { id: cmd.requestId }
        }
        if (cmd.kind === 'cancel') {
          cancelArrived++
          return { id: cmd.id, state: 'cancelled' }
        }
        return { ready: true }
      },
    })
    cleanups.push(async () => {
      slowGate.resolve()
      waitGate.resolve()
      await listener.close()
    })

    const realConn = await connectLocal({ name: alias, onCode: () => undefined, timeoutMs: 5000 })
    cleanups.push(() => realConn.close())
    // Wrap real connection to simulate an older host whose E{accept} omitted `lanes`.
    const legacyConn: LocalConnection = {
      request: (body, deadlineMs) => realConn.request(body, deadlineMs),
      close: () => realConn.close(),
      lanes: undefined,
      closed: realConn.closed,
    }
    const lanes = new Lanes(legacyConn)

    // With 8 parked waits on a legacy 16-slot shared pool, controlSlots() = 8 -> slowCap = 7, leaving 1 reserved slot.
    const waits = Array.from({ length: 8 }, (_, i) =>
      lanes.send({ kind: 'wait', id: `lw-${i}`, after: i, timeoutMs: 3000 }, 5000),
    )
    mute(waits)
    await until(() => waitInFlight === 8)

    const submits = Array.from({ length: 8 }, (_, i) =>
      lanes.send({ kind: 'submit', requestId: `leg-s-${i + 1}`, text: `legacy ${i + 1}` }, 10_000),
    )
    mute(submits)
    await until(() => submitArrived >= 7)
    await sleep(40)

    const cancelReply = await lanes.send({ kind: 'cancel', id: 'leg-job' }, 1000)
    expect(cancelArrived).toBe(1)
    expect(cancelReply).toEqual({ id: 'leg-job', state: 'cancelled' })
    expect(submitArrived).toBe(7)

    slowGate.resolve()
    waitGate.resolve()
    await Promise.all([...submits, ...waits])
    expect(submitArrived).toBe(8)
  })

  it('drains queued requests cleanly on disconnect with zero resend, and enforces QUEUE_MAX while still letting cancel use a free reserved slot', async () => {
    // Part A: disconnect/revocation drains all queued slow + urgent entries immediately without ever resending.
    const slowGateA = withBarrier()
    const statusGateA = withBarrier()
    let peerIdA = ''
    let hostReceivedA = 0
    const aliasA = linkName('disc')
    const listenerA = await listenLocal({
      name: aliasA,
      lane: defaultLocalLinkLane,
      onPair: async peer => { peerIdA = peer.id; return true },
      async handle(_peer, body) {
        hostReceivedA++
        const cmd = body as Command
        if (cmd.kind === 'submit') await slowGateA.promise
        if (cmd.kind === 'status') await statusGateA.promise
        return { ok: true }
      },
    }, { maxInFlight: 2, maxWaits: 2 })
    cleanups.push(async () => {
      slowGateA.resolve()
      statusGateA.resolve()
      await listenerA.close()
    })

    const connA = await connectLocal({ name: aliasA, onCode: () => undefined, timeoutMs: 5000 })
    cleanups.push(() => connA.close())
    const lanesA = new Lanes(connA)

    const inFlightSubmit = lanesA.send({ kind: 'submit', requestId: 'd-s1', text: 'held' }, 10_000)
    const inFlightStatus = lanesA.send({ kind: 'status', id: 'd-st1' }, 10_000)
    mute([inFlightSubmit, inFlightStatus])
    await until(() => hostReceivedA === 2)

    const queuedAll = [
      ...Array.from({ length: 5 }, (_, i) => lanesA.send({ kind: 'submit', requestId: `d-q-${i}`, text: 'queued' }, 10_000)),
      lanesA.send({ kind: 'cancel', id: 'd-c1' }, 10_000),
      lanesA.send({ kind: 'cancel', id: 'd-c2' }, 10_000),
    ]
    mute(queuedAll)

    const disconnectAt = Date.now()
    listenerA.disconnect(peerIdA, 'revoked')
    const settled = await Promise.allSettled([inFlightSubmit, inFlightStatus, ...queuedAll])
    expect(Date.now() - disconnectAt).toBeLessThan(1000)
    for (const s of settled) {
      expect(s.status).toBe('rejected')
      if (s.status === 'rejected') {
        expect(s.reason).toBeInstanceOf(LocalLinkError)
        expect((s.reason as LocalLinkError).code).toBe('E_LINK_REVOKED')
      }
    }
    await sleep(30)
    expect(hostReceivedA).toBe(2)

    // Part B: 64 queued submits hit QUEUE_MAX = 64, yet cancel still bypasses into the free reserved slot.
    const slowGateB = withBarrier()
    let hostSubmitsB = 0
    let hostCancelsB = 0
    const aliasB = linkName('qcap')
    const listenerB = await listenLocal({
      name: aliasB,
      lane: defaultLocalLinkLane,
      onPair: async () => true,
      async handle(_peer, body) {
        const cmd = body as Command
        if (cmd.kind === 'submit') {
          hostSubmitsB++
          await slowGateB.promise
          return { id: cmd.requestId }
        }
        if (cmd.kind === 'cancel') {
          hostCancelsB++
          return { id: cmd.id, state: 'cancelled' }
        }
        return { ok: true }
      },
    }, { maxInFlight: 2, maxWaits: 2 })
    cleanups.push(async () => {
      slowGateB.resolve()
      await listenerB.close()
    })

    const connB = await connectLocal({ name: aliasB, onCode: () => undefined, timeoutMs: 5000 })
    cleanups.push(() => connB.close())
    const lanesB = new Lanes(connB)

    // 1 active submit + 64 queued submits = QUEUE_MAX (64) full.
    const activeSubmit = lanesB.send({ kind: 'submit', requestId: 'q-0', text: 'active' }, 10_000)
    mute([activeSubmit])
    await until(() => hostSubmitsB === 1)
    const queued64 = Array.from({ length: 64 }, (_, i) =>
      lanesB.send({ kind: 'submit', requestId: `q-${i + 1}`, text: `queued ${i + 1}` }, 10_000),
    )
    mute(queued64)

    // 65th queued submit MUST be rejected immediately with E_LINK_BUSY (control-lane-full).
    await expect(
      lanesB.send({ kind: 'submit', requestId: 'q-overflow', text: 'too many' }, 10_000),
    ).rejects.toMatchObject({ code: 'E_LINK_BUSY', reason: 'control-lane-full' })

    // Even with 64 submits queued, slot #2 is free: cancel MUST bypass the slow queue and succeed immediately!
    expect(await lanesB.send({ kind: 'cancel', id: 'q-urgent' }, 1000)).toEqual({ id: 'q-urgent', state: 'cancelled' })
    expect(hostCancelsB).toBe(1)
    expect(hostSubmitsB).toBe(1)

    // Close locally: all queued submits fail promptly and never hit the host.
    const closeAt = Date.now()
    connB.close()
    const closedResults = await Promise.allSettled([activeSubmit, ...queued64])
    expect(Date.now() - closeAt).toBeLessThan(1000)
    expect(closedResults.every(r => r.status === 'rejected')).toBe(true)
    expect(hostSubmitsB).toBe(1)
  })
})

describe('W4-9 · remembered-device concurrent reconnect burst scaling (maxPeers: 32)', () => {
  async function runBurst(count: number, onPairDelayMs: number, limits: Partial<LocalLinkLimits>) {
    const alias = linkName(`burst${count}`)
    const deviceKey = randomBytes(32)
    const listener = await listenLocal({
      name: alias,
      deviceKey,
      lane: defaultLocalLinkLane,
      onPair: async () => {
        if (onPairDelayMs > 0) await sleep(onPairDelayMs)
        return true
      },
      handle: async (peerId, body) => ({ peerId, body }),
    }, limits)
    cleanups.push(() => listener.close())

    const settled = await Promise.allSettled(
      Array.from({ length: count }, async (_, idx) => {
        const conn = await connectLocal({ name: alias, deviceKey, onCode: () => undefined, timeoutMs: 5000 })
        cleanups.push(() => conn.close())
        const res = await conn.request({ idx })
        return { conn, res }
      }),
    )
    const ok = settled.filter(s => s.status === 'fulfilled')
    const busy = settled.filter(
      s => s.status === 'rejected' && s.reason instanceof LocalLinkError && s.reason.code === 'E_LINK_BUSY',
    )
    const other = settled.filter(
      s => s.status === 'rejected' && !(s.reason instanceof LocalLinkError && s.reason.code === 'E_LINK_BUSY'),
    )
    return { alias, deviceKey, ok, busy, other }
  }

  it('accepts 12 simultaneous remembered-device reconnects with 5ms async onPair and zero spurious E_LINK_BUSY', async () => {
    const { ok, busy, other } = await runBurst(12, 5, { maxPeers: 32 })
    expect(other).toEqual([])
    expect(busy).toHaveLength(0)
    expect(ok).toHaveLength(12)
  })

  it('accepts up to 32 simultaneous remembered-device reconnects and rejects the 33rd with E_LINK_BUSY', async () => {
    const { alias, deviceKey, ok, busy, other } = await runBurst(32, 5, { maxPeers: 32 })
    expect(other).toEqual([])
    expect(busy).toHaveLength(0)
    expect(ok).toHaveLength(32)

    await expect(
      connectLocal({ name: alias, deviceKey, onCode: () => undefined, timeoutMs: 4000 }),
    ).rejects.toMatchObject({ code: 'E_LINK_BUSY', reason: 'busy' })
  })

  it('preserves default maxPending=4 for manual pairing and respects explicit maxPending overrides', async () => {
    // Manual pairing (no deviceKey, default limits): 4 awaiting -> 5th rejected immediately as busy.
    const manualAlias = linkName('manual-cap')
    const holdManual = withBarrier<boolean>()
    let manualAwaiting = 0
    const manualListener = await listenLocal({
      name: manualAlias,
      onPair: () => { manualAwaiting++; return holdManual.promise },
      handle: async () => 'ok',
    })
    cleanups.push(async () => {
      holdManual.resolve(false)
      await manualListener.close()
    })

    const pending4 = Array.from({ length: 4 }, () =>
      connectLocal({ name: manualAlias, onCode: () => undefined, timeoutMs: 10_000 }).catch(() => undefined),
    )
    await until(() => manualAwaiting === 4)
    await expect(
      connectLocal({ name: manualAlias, onCode: () => undefined, timeoutMs: 4000 }),
    ).rejects.toMatchObject({ code: 'E_LINK_BUSY', reason: 'busy' })
    holdManual.resolve(false)
    await Promise.all(pending4)

    // Explicit maxPending: 2 with deviceKey + maxPeers: 32 is strictly honored.
    const explicitAlias = linkName('explicit-cap')
    const key = randomBytes(32)
    const holdExplicit = withBarrier<boolean>()
    let explicitAwaiting = 0
    const explicitListener = await listenLocal({
      name: explicitAlias,
      deviceKey: key,
      onPair: () => { explicitAwaiting++; return holdExplicit.promise },
      handle: async () => 'ok',
    }, { maxPeers: 32, maxPending: 2 })
    cleanups.push(async () => {
      holdExplicit.resolve(false)
      await explicitListener.close()
    })

    const pending2 = Array.from({ length: 2 }, () =>
      connectLocal({ name: explicitAlias, deviceKey: key, onCode: () => undefined, timeoutMs: 10_000 }).catch(() => undefined),
    )
    await until(() => explicitAwaiting === 2)
    await expect(
      connectLocal({ name: explicitAlias, deviceKey: key, onCode: () => undefined, timeoutMs: 4000 }),
    ).rejects.toMatchObject({ code: 'E_LINK_BUSY', reason: 'busy' })
    holdExplicit.resolve(false)
    await Promise.all(pending2)
  })
})
