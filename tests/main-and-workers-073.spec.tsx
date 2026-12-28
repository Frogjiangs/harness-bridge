// @vitest-environment jsdom
import { expect, it } from 'vitest'
import type { BridgeJob } from '../src/client/BridgePanel.tsx'
import { enabledLiveView, mountRealDock, T0, textOf } from './suites/first-run/harness.tsx'

const main = { id: 'job-main', sessionId: 'main-session', state: 'running', updatedAt: T0 }
const worker = { id: 'job-worker', sessionId: 'work-session', worker: true, state: 'running', updatedAt: T0 }

async function headerLoad(jobs: BridgeJob[], queued = 0) {
  const view = enabledLiveView({
    sessionId: main.sessionId, connected: true, allowSend: true, busy: true,
    parallel: { enabled: true, max: 2, running: 2, queued },
    // 两笔工作任务只有一笔出现在当前页。
    totalJobs: jobs.length + 1, jobs,
  })
  const dock = await mountRealDock({ sessionId: view.sessionId, respond: async () => ({ ok: true, value: view }) })
  try {
    await dock.openModal()
    const load = dock.dialog().querySelector('.hb-status-load')
    expect(load).not.toBeNull()
    return textOf(load!)
  } finally {
    await dock.dispose()
  }
}

it('头部把主会话正在跑的一笔加到两笔工作任务上', async () => {
  expect(await headerLoad([worker, main])).toBe('在跑 3')
})

it('主会话等线路单列，未分配会话的工作任务只计一次排队', async () => {
  const load = await headerLoad([
    { ...main, waiting: { reason: 'capacity', route: 'go', since: T0 - 1000 } },
    worker,
    { id: 'job-queued', state: 'queued', updatedAt: T0, position: 1, waiting: { reason: 'worker_slot', since: T0 } },
  ], 1)
  expect(load).toBe('在跑 2 · 等线路 1 · 排队 1')
})
