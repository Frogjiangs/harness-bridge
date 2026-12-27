import { expect, it, vi } from 'vitest'
import { createDesktopHealth } from '../src/health-report.ts'
import type { LiveWaitView } from '../src/live-service.ts'
import { C, hold, openBridge, type Bridge } from './r6/audit/s06/kit.ts'

// The fixture queues real AgentLoop requests at its simulated line but lacks
// Smart Flash's optional wait notifications. Publish those at the service boundary.
function observeLineWaits(b: Bridge) {
  type Report = (wait: LiveWaitView | undefined) => void
  const listeners = new Map<string, Report>()
  const service = b.host.ctx.get('smartFlashSubscriptions') as unknown as Record<symbol, object>
  Object.assign(service[Symbol.for('cordis.original')] ?? service, {
    observeWait(id: string, report: Report) {
      listeners.set(id, report)
      return () => listeners.delete(id)
    },
  })

  // The first worker already holds the only line. Let the test read occupancy
  // before and after the blocked requests announce their waits.
  const blocked = new Map<string, () => void>()
  const acquire = b.host.knobs.slot!
  b.host.knobs.slot = async (id, signal, purpose) => {
    const report = purpose === undefined ? listeners.get(id) : undefined
    if (!report) return acquire(id, signal, purpose)
    const since = Date.now()
    blocked.set(id, () => report({ reason: 'capacity', route: 'go', since }))
    try {
      await acquire(id, signal, purpose)
    } finally {
      blocked.delete(id)
      report(undefined)
    }
  }
  return blocked
}

async function checkLoad(b: Bridge, running: number, waiting: number) {
  const [host, view] = await Promise.all([b.health(), b.control({ kind: 'read' })])
  // Check the connector's public projection of this exact host reply, too.
  const health = await createDesktopHealth({ handle: async () => host }, { rememberedMode: true, home: () => b.dir })()
  for (const [source, counts] of Object.entries({ host: host.parallel, bridge_health: health.parallel, owner: view.parallel })) {
    expect.soft(counts, source).toMatchObject({ running, queued: 0 })
    if (waiting) expect.soft(counts, source).toMatchObject({ waiting })
    else expect.soft(counts, source).not.toHaveProperty('waiting')
  }
}

it('等线路的工作任务仍占名额，停止后移除等待数，主会话不计入两项', async () => {
  const b = await openBridge({ flashTotal: 5, capacity: 1, parallel: { enabled: true, max: 2 } })
  const gate = Promise.withResolvers<void>()
  try {
    b.on('active', hold('active', gate.promise))
    const active = await b.submit('load-active', 'active', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('active')).toHaveLength(1), { timeout: 5000 })

    const blocked = observeLineWaits(b)
    const main = await b.submit('load-main', 'main')
    const worker = await b.submit('load-worker', 'worker', C.NEW)
    await vi.waitFor(() => expect(blocked.size).toBe(2), { timeout: 5000 })
    const workerId = (await b.status(worker.id)).sessionId!
    expect(workerId).not.toBe(b.main)
    blocked.get(b.main)!()
    const waiting = { state: 'running', waiting: { reason: 'capacity' } }
    expect(await b.status(main.id)).toMatchObject(waiting)
    await checkLoad(b, 2, 0)

    blocked.get(workerId)!()
    expect(await b.status(worker.id)).toMatchObject(waiting)
    await checkLoad(b, 2, 1)

    await b.control({ kind: 'cancel', id: worker.id })
    await expect.poll(() => b.status(worker.id), { timeout: 5000 }).toMatchObject({ state: 'cancelled' })
    expect(await b.status(main.id)).toMatchObject(waiting)
    expect(await b.status(active.id)).toMatchObject({ state: 'running' })
    await checkLoad(b, 1, 0)

    gate.resolve()
    const done = await b.settle([active.id, main.id])
    expect(done.map(job => job?.state)).toEqual(['completed', 'completed'])
    expect(b.sendsOf('worker')).toHaveLength(0)
    await checkLoad(b, 0, 0)
  } finally {
    gate.resolve()
    await b.close()
  }
}, 30_000)
