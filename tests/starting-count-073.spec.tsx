// @vitest-environment jsdom
import { expect, it, onTestFinished } from 'vitest'
import type { BridgeView } from '../src/client/BridgePanel.tsx'
import { enabledLiveView, mountRealDock, T0, textOf } from './suites/first-run/harness.tsx'

const main = 'main-session'
// 出队即占工作名额。acquire 返回前，账本仍是 queued，尚无会话号和队列位置。
const starting = { id: 'job-starting', state: 'queued', updatedAt: T0 }
const parallel = { enabled: true, max: 2, running: 1, queued: 0 }

async function openPanel(over: Partial<BridgeView>) {
  const view = enabledLiveView({ sessionId: main, connected: true, allowSend: true, ...over })
  const dock = await mountRealDock({ sessionId: main, respond: async () => ({ ok: true, value: view }) })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  const load = dialog.querySelector('.hb-status-load')
  expect(load).not.toBeNull()
  return { dialog, load: textOf(load!) }
}

it('工作任务出队正在申请会话，头部只算一次在跑', async () => {
  const { load } = await openPanel({ parallel, jobs: [starting] })
  expect(load).toBe('在跑 1')
})

it('旧插件没有并行汇总，仍按任务行显示排队数并保留任务', async () => {
  const { dialog, load } = await openPanel({ jobs: [starting] })
  expect(load).toBe('排队 1')
  const row = dialog.querySelector('li.hb-job:not([hidden])')
  expect(row?.querySelector('.hb-job-id')?.getAttribute('title')).toBe(starting.id)
  expect(textOf(row!)).toContain('排队中')
})

it('工作任务正在申请会话时，另计明确绑定主会话的排队任务', async () => {
  const { load } = await openPanel({
    parallel,
    jobs: [starting, { id: 'job-main', sessionId: main, state: 'queued', updatedAt: T0 + 1 }],
  })
  expect(load).toBe('在跑 1 · 排队 1')
})
