// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { buttonNamed, dispatchKey, enabledLiveView, press, textOf } from './suites/first-run/harness.tsx'

const title = 'T3 · 登录页核对'
const groupSelector = '[role="group"][aria-label="核实会话"]'
const regionSelector = '[role="region"][aria-label="待核实会话名单"]'
const jobs = Array.from({ length: 30 }, (_, i) => ({
  id: `ab76${String(i + 1).padStart(4, '0')}feed`,
  sessionId: `worker-${i}`, worker: true, state: 'uncertain', needsReview: true,
  startedAt: new Date(2026, 11, 24, 9, 5, i).getTime(),
  updatedAt: new Date(2026, 11, 24, 10, 0).getTime(),
}))

async function openBatch() {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  onTestFinished(() => {
    act(() => root.unmount())
    host.remove()
  })
  const view = enabledLiveView({
    connected: true, remembered: true, allowSend: true, jobs,
    workers: jobs.map(({ sessionId }) => ({ sessionId, title, state: 'review' as const })),
  })
  const send = vi.fn(async (_: PanelAction) => view)
  const close = vi.fn()
  function render(next: BridgeView['jobs']) {
    act(() => root.render(<BridgePanel view={{ ...view, jobs: next }} send={send} close={close} />))
  }
  function review() {
    const group = host.querySelector<HTMLElement>(groupSelector)
    expect(group).not.toBeNull()
    const region = group!.querySelector<HTMLElement>(regionSelector)
    expect(region).not.toBeNull()
    return { group: group!, region: region! }
  }
  render(jobs)
  await press(buttonNamed(host, '批量核实…'))
  expect(send).not.toHaveBeenCalled()
  return { host, review, render, send, close }
}

function expectRows(region: HTMLElement, label: string, expected: typeof jobs) {
  const list = region.querySelector(`ul[aria-label="${label}"]`)
  expect(list).not.toBeNull()
  const rows = [...list!.querySelectorAll(':scope > li')]
  expect(rows).toHaveLength(expected.length)
  const byId = new Map(rows.map(row => {
    const line = textOf(row)
    expect(line).toContain(title)
    const ids = line.match(/\b[0-9a-f]{8}\b/g) ?? []
    expect(ids).toHaveLength(1)
    return [ids[0]!, line] as const
  }))
  expect(byId.size).toBe(expected.length)
  for (const job of expected) {
    const seconds = String(new Date(job.startedAt).getSeconds()).padStart(2, '0')
    expect(byId.get(job.id.slice(0, 8))).toContain(`12/24 09:05:${seconds} 提交`)
  }
}

it('批量核实逐行列出 30 个同名会话的提交时间和不同的八位任务号，跳过的会话单列且不计入解除数', async () => {
  const { review, render, send } = await openBatch()
  const initial = review()
  expectRows(initial.region, '本次解除', jobs)
  expect(initial.group.querySelector('ul[aria-label="这次不放开"]')).toBeNull()
  expect(buttonNamed(initial.group, '解除 30 个会话的暂停').disabled).toBe(false)

  const held = jobs[14]!
  render(jobs.map(job => job === held ? { ...job, backgroundActive: true } : job))
  const updated = review()
  expectRows(updated.region, '本次解除', jobs.filter(job => job !== held))
  expectRows(updated.region, '这次不放开', [held])
  expect(buttonNamed(updated.group, '解除 29 个会话的暂停').disabled).toBe(false)
  expect(send).not.toHaveBeenCalled()
})

it('焦点在长名单时 End 和 Home 只滚动名单，Esc 收起核实区，面板保持打开且不发送', async () => {
  const { host, review, send, close } = await openBatch()
  const { region } = review()
  expect(region.tabIndex).toBe(0)
  const body = host.querySelector<HTMLElement>('.hb-body')!
  Object.defineProperties(region, { scrollHeight: { value: 1200 }, clientHeight: { value: 240 } })
  Object.defineProperties(body, { scrollHeight: { value: 1800 }, clientHeight: { value: 600 } })
  body.scrollTop = 140
  act(() => region.focus())
  expect(document.activeElement).toBe(region)

  expect((await dispatchKey(region, 'End')).defaultPrevented).toBe(true)
  // jsdom 不会像浏览器一样把 scrollTop 限制在最大滚动距离。
  expect(region.scrollTop).toBeGreaterThanOrEqual(region.scrollHeight - region.clientHeight)
  expect(body.scrollTop).toBe(140)
  expect((await dispatchKey(region, 'Home')).defaultPrevented).toBe(true)
  expect(region.scrollTop).toBe(0)
  expect(body.scrollTop).toBe(140)

  expect((await dispatchKey(region, 'Escape')).defaultPrevented).toBe(true)
  expect(host.querySelector(groupSelector)).toBeNull()
  expect(buttonNamed(host, '批量核实…').disabled).toBe(false)
  expect(close).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})
