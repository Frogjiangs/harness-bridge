// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView } from '../src/client/BridgePanel.tsx'
import { enabledLiveView, T0, textOf } from './suites/first-run/harness.tsx'

function headerLoad(view: BridgeView) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    act(() => root.render(<BridgePanel view={view} send={async () => view} close={vi.fn()} />))
    const load = host.querySelector('.hb-status-load')
    expect(load).not.toBeNull()
    return textOf(load!)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
}

it('按全局占用拆分在跑、等线路和正在停，当前页只显示部分任务', () => {
  const parallel = { enabled: true, max: 4, running: 4, waiting: 2, stopping: 1, queued: 3 }
  const view = enabledLiveView({
    connected: true, allowSend: true, parallel, totalJobs: 8,
    jobs: [
      { id: 'job-wait', state: 'running', updatedAt: T0, waiting: { reason: 'capacity', route: 'go', since: T0 - 1000 } },
      { id: 'job-stopping', state: 'running', updatedAt: T0 - 1000, stopping: true },
      { id: 'job-stopped', state: 'cancelled', updatedAt: T0 - 2000 },
    ],
  })
  expect(headerLoad(view)).toBe('在跑 1 · 等线路 2 · 正在停 1 · 排队 3')
})

it('所有占用都在停时只显示正在停的总数，省略 waiting 也不显示在跑', () => {
  const view = enabledLiveView({
    connected: true, allowSend: true, totalJobs: 4,
    parallel: { enabled: true, max: 4, running: 4, stopping: 4, queued: 0 },
    jobs: [{ id: 'job-stopping', state: 'running', updatedAt: T0, stopping: true }],
  })
  expect(headerLoad(view)).toBe('正在停 4')
})
