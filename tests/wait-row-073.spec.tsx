// @vitest-environment jsdom
import { expect, it, onTestFinished } from 'vitest'
import type { BridgeJob } from '../src/client/BridgePanel.tsx'
import { buttonNamed, enabledLiveView, mountRealDock, press, T0, textOf } from './suites/first-run/harness.tsx'

async function openJob(initial: BridgeJob) {
  const viewFor = (job: BridgeJob) => enabledLiveView({ connected: true, allowSend: true, jobs: [job] })
  let view = viewFor(initial)
  const dock = await mountRealDock({
    sessionId: view.sessionId,
    respond: async () => ({ ok: true, value: view }),
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  function row() {
    const rows = dialog.querySelectorAll('li.hb-job:not([hidden])')
    expect(rows).toHaveLength(1)
    return rows[0]!
  }
  return {
    row,
    async refresh(job: BridgeJob) {
      view = viewFor(job)
      await press(buttonNamed(dialog, '刷新状态'))
    },
  }
}

const id = 'SF-wait-073'
const running: BridgeJob = {
  id, state: 'running', updatedAt: T0,
  trace: { id, state: 'running', steps: [
    { phase: 'queued', at: T0 - 3000 },
    { phase: 'running', at: T0 - 2000 },
    { phase: 'waiting', at: T0 - 1000 },
  ] },
}
const waiting = { reason: 'capacity', route: 'go', since: T0 - 1000 }

it('主会话已请求取消，和工作会话使用同一状态，不能再次取消', async () => {
  const { row } = await openJob({ id, state: 'cancelling', updatedAt: T0 })
  expect(textOf(row())).toContain('正在停')
  expect(row().querySelector('button[aria-label="取消任务"]')).toBeNull()
})

it('占着工作名额等线路时，任务行仍可取消，不同时显示运行中或等待首字', async () => {
  const { row } = await openJob({ ...running, waiting })
  const job = row()
  expect(textOf(job)).toContain('等线路')
  expect(textOf(job)).not.toMatch(/运行中|等待首字/)
  expect(buttonNamed(job, '取消任务').disabled).toBe(false)
})

it('线路恢复后，同一任务保留等待历史，刷新后显示运行中', async () => {
  const { row, refresh } = await openJob({ ...running, waiting })
  expect(textOf(row())).toContain('等线路')
  await refresh({ ...running, updatedAt: T0 + 1000 })
  const text = textOf(row())
  expect(text).toContain('运行中')
  expect(text).toContain('等待首字')
  expect(text).not.toContain('等线路')
})

it.each([
  ['worker_slot', '等空出工作会话'],
  ['session_busy', '等用户当前这一轮结束'],
])('排队时显示「%s」对应的原因，不误报等线路', async (reason, message) => {
  const { row } = await openJob({
    id, state: 'queued', updatedAt: T0, waiting: { reason, since: T0 - 1000 },
  })
  const text = textOf(row())
  expect(text).toContain(message)
  expect(text).not.toContain('等线路')
})
