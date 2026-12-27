import { describe, expect, it } from 'vitest'
import { createDesktopHealth, NEXT } from '../../../src/health-report.ts'
import { effectiveLimit, PARALLEL_MAX, WORKER_QUEUE } from '../../../src/workers.ts'
import { liveHealth } from './fake-host.ts'

async function health(parallel: object) {
  const reply = await createDesktopHealth({
    handle: async () => ({
      ...liveHealth(true), flashAvailable: true, canSendNow: false, sessionState: 'busy',
      parallel: { enabled: true, title: 'private-task', sessions: ['private-session'], ...parallel },
    }),
  }, {
    rememberedMode: true, home: () => 'unused',
    probes: { read: () => undefined, alive: () => false, bootedAt: () => 0 },
  })()
  expect(JSON.stringify(reply)).not.toMatch(/private-task|private-session/)
  return reply
}

describe('bridge_health · 工作会话并行容量', () => {
  it('宿主预留主会话后还有 9999 个位置，已占用的 1001 个原样显示', async () => {
    const max = effectiveLimit({ enabled: true, max: PARALLEL_MAX }, 10_000)
    const reply = await health({ max, running: 1001, queued: 0, folders: true })
    expect(reply.parallel).toStrictEqual({ enabled: true, max: 9999, running: 1001, queued: 0, folders: true })
    expect(reply.diagnostics).toMatchObject({ next: NEXT.mainBusyParallel })
  })

  it('满载时保留实际占用和独立的排队数', async () => {
    const reply = await health({ max: 1001, running: 1001, queued: WORKER_QUEUE, folders: false })
    expect(reply.parallel).toStrictEqual({ enabled: true, max: 1001, running: 1001, queued: 256, folders: false })
    expect(reply.diagnostics).toMatchObject({ next: NEXT.sessionBusy })
  })

  it('排队数越界时只将排队数归零，满载仍是满载', async () => {
    const reply = await health({ max: 4, running: 4, queued: WORKER_QUEUE + 1 })
    expect(reply.parallel).toStrictEqual({ enabled: true, max: 4, running: 4, queued: 0 })
  })

  it('宿主明确报告零占用时正常显示空闲', async () => {
    const reply = await health({ max: 4, running: 0, queued: 0 })
    expect(reply.parallel).toStrictEqual({ enabled: true, max: 4, running: 0, queued: 0 })
  })

  it.each([10_000, -1, 1.5, '4'])('无效上限 %j 不抹掉已有占用，也不建议另开会话', async max => {
    const reply = await health({ max, running: 1001, queued: 2, folders: 'yes' })
    expect(reply.parallel).toStrictEqual({ enabled: expect.any(Boolean), max: 0, running: 1001, queued: 2 })
    expect(reply.diagnostics).toMatchObject({ next: NEXT.sessionBusy })
  })

  it.each([10_000, -1, 1.5, '4'])('无效占用 %j 归零时不能把四个位置报成空闲', async running => {
    const { parallel } = await health({ max: 4, running, queued: 0 })
    expect(parallel).toStrictEqual({ enabled: expect.any(Boolean), max: expect.any(Number), running: 0, queued: 0 })
    const { enabled, max } = parallel as { enabled: boolean; max: number }
    if (enabled) expect(max).toBe(0)
  })
})
