// @vitest-environment jsdom
import { expect, it, onTestFinished } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, hasButton, mountRealDock, press, textOf,
} from './suites/first-run/harness.tsx'

function desktopView(stopping: boolean) {
  const workers = ['核对目录', '检查日志', '整理结果'].map((title, i) => ({
    sessionId: `worker-${i}`, title, state: 'review' as const,
  }))
  // 桌面端在停止得到确认前仍计入占用。交回名额后只去掉 stopping，仍需本人核实。
  const held = stopping ? 1 : 0
  return enabledLiveView({
    connected: true, remembered: true, allowSend: true, workers,
    parallel: { enabled: true, max: 3, running: held, stopping: held, queued: 0 },
    jobs: workers.map(({ sessionId }, i) => ({
      id: `review-${i}`, sessionId, worker: true, updatedAt: T0 + i,
      startedAt: new Date(2026, 11, 14, 9, 5, 10 + i).getTime(),
      state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED', needsReview: true,
      ...(i === 0 && stopping ? { stopping: true } : {}),
    })),
  })
}

async function openPanel() {
  let view = desktopView(true)
  const dock = await mountRealDock({
    sessionId: view.sessionId, respond: async () => ({ ok: true, value: view }),
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  return {
    dialog,
    row(id: string) {
      const item = dialog.querySelector(`[title="${id}"]`)?.closest('li:not([hidden])')
      if (!item) throw new Error(`找不到任务 ${id}`)
      return item
    },
    async refreshAfterStop() {
      view = desktopView(false)
      await press(buttonNamed(dialog, '刷新状态'))
    },
  }
}

it('正在停的工作任务不能解除暂停，相邻任务仍可核实，刷新后原任务恢复可操作', async () => {
  const { row, refreshAfterStop } = await openPanel()
  const resume = '已停止，继续会话…'
  const confirm = '我看过了，已停止'
  const held = row('review-0')
  if (hasButton(held, resume)) {
    const button = buttonNamed(held, resume)
    expect.soft(button.disabled).toBe(true)
    await press(button)
  }
  expect.soft(hasButton(held, confirm)).toBe(false)

  await press(buttonNamed(row('review-1'), resume))
  expect(buttonNamed(row('review-1'), confirm).disabled).toBe(false)
  await press(buttonNamed(row('review-1'), '暂不解除'))

  await refreshAfterStop()
  await press(buttonNamed(row('review-0'), resume))
  expect(buttonNamed(row('review-0'), confirm).disabled).toBe(false)
})

it('批量核实只列出已经停下的两个工作会话', async () => {
  const { dialog } = await openPanel()
  await press(buttonNamed(dialog, '批量核实…'))
  const group = dialog.querySelector('[role="group"][aria-label="核实会话"]')!
  expect(group).not.toBeNull()
  const confirm = '解除 2 个会话的暂停'
  expect([...group.querySelectorAll('button')].map(textOf)).toEqual(['取消', confirm])
  expect(buttonNamed(group, confirm).disabled).toBe(false)
  const rows = group.querySelectorAll(':is(ul:not([role]), ol:not([role]), [role="list"])[aria-label="本次解除"] li')
  expect(rows).toHaveLength(2)
  expect(group.querySelectorAll('li')).toHaveLength(2)
  // 按更新时间从新到旧，每行的会话、提交时间和任务号要对得上。
  for (const [index, title, time, id] of [
    [0, '整理结果', '12/14 09:05:12', 'review-2'],
    [1, '检查日志', '12/14 09:05:11', 'review-1'],
  ] as const) {
    const row = textOf(rows[index])
    expect(row).toContain(title)
    expect(row).toContain(time)
    expect(row.match(/review-\d+/g)).toEqual([id])
  }
  expect(textOf(group)).not.toContain('核对目录')
  expect(textOf(group)).not.toContain('review-0')
})
