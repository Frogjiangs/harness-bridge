import { describe, expect, it } from 'vitest'
import { createDesktopHealth } from '../../../src/health-report.ts'
import { liveHealth } from './fake-host.ts'

const base = { enabled: true, max: 5, running: 3, queued: 4, folders: true }

async function project(fields: Record<string, unknown>) {
  const parallel = {
    ...base, ...fields,
    title: 'private-title', sessions: ['private-session'], cwd: 'private-folder',
  }
  const health = createDesktopHealth({
    handle: async () => ({ ...liveHealth(true), paired: true, remembered: true, parallel }),
  }, {
    rememberedMode: true, home: () => 'fixture',
    probes: { read: () => undefined, alive: () => false, bootedAt: () => 0 },
  })
  const reply = await health()
  expect(JSON.stringify(reply)).not.toContain('private-')
  return reply.parallel
}

describe('bridge_health parallel activity (0.4.73)', () => {
  it.each([
    { waiting: 2 },
    { stopping: 1 },
    { waiting: 1, stopping: 1 },
    { waiting: 2, stopping: 1 },
  ])('reports %j within running without changing capacity or queue size', async counts => {
    expect(await project(counts)).toStrictEqual({ ...base, ...counts })
  })

  it('keeps folders off and omits both counts for an older host', async () => {
    expect(await project({ folders: false })).toStrictEqual({ ...base, folders: false })
  })

  it.each([
    { waiting: '2' },
    { stopping: '1' },
  ])('does not trust a non-numeric count %j', async fields => {
    expect(await project(fields)).toStrictEqual(base)
  })

  it('never reports more waiting and stopping jobs together than are running', async () => {
    const { waiting = 0, stopping = 0, ...rest } = await project({ waiting: 2, stopping: 2 }) as {
      waiting?: number; stopping?: number
    }
    expect(rest).toStrictEqual(base)
    for (const count of [waiting, stopping]) {
      expect(Number.isSafeInteger(count)).toBe(true)
      expect(count).toBeGreaterThanOrEqual(0)
    }
    expect(waiting + stopping).toBeLessThanOrEqual(base.running)
  })
})
