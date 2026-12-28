// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { parseView } from '../src/client/remote.ts'
import {
  T0, buttonNamed, enabledLiveView, hasButton, liveView, press, textOf,
} from './suites/first-run/harness.tsx'

const main = 'main-075'
const worker = 'worker-075'
const id = 'review-075'
const resume = '已停止，继续会话…'
const confirm = '我看过了，已停止'
const warning = '后台子任务还在运行'

type Entry = '主会话本身的任务' | '主会话里的工作任务' | '工作会话面板'

function snapshot(entry: Entry, active: boolean) {
  // 旧桌面端和后台已结束的快照都不带这个字段。其余状态保持不变。
  const background = active ? { backgroundActive: true as const } : {}
  if (entry === '工作会话面板') {
    return liveView({
      sessionId: worker,
      workerOf: { mainSessionId: main, state: 'active', pendingReviewJobId: id, ...background },
    })
  }
  const inWorker = entry === '主会话里的工作任务'
  return enabledLiveView({
    sessionId: main, connected: true, remembered: true, allowSend: true,
    workers: inWorker ? [{ sessionId: worker, title: '核对目录', state: 'review' }] : [],
    jobs: [{
      id, state: 'uncertain', error: 'UPSTREAM_TIMEOUT', needsReview: true, updatedAt: T0,
      ...(inWorker ? { sessionId: worker, worker: true } : {}), ...background,
    }],
  })
}

function mount(entry: Entry, active: boolean) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  onTestFinished(() => {
    act(() => root.unmount())
    host.remove()
  })
  const close = vi.fn()
  const openSession = vi.fn((_: string) => true)
  let current: BridgeView
  const send = vi.fn(async (_: PanelAction) => current)
  function render(running: boolean) {
    const raw = snapshot(entry, running)
    current = parseView(raw, raw.sessionId)
    act(() => root.render(<BridgePanel view={current} send={send} close={close} openSession={openSession} />))
  }
  render(active)

  function scope() {
    if (entry === '工作会话面板') return host
    const row = host.querySelector(`[title="${id}"]`)?.closest('li:not([hidden])')
    if (!row) throw new Error(`找不到待核实任务 ${id}`)
    return row
  }

  async function expectBlocked() {
    expect(textOf(scope())).toContain(warning)
    for (const label of [resume, confirm]) {
      if (!hasButton(scope(), label)) continue
      const button = buttonNamed(scope(), label)
      expect(button.disabled).toBe(true)
      await press(button)
    }
    expect(send).not.toHaveBeenCalled()
  }

  async function openReview() {
    expect(textOf(scope())).not.toContain(warning)
    expect(hasButton(scope(), confirm)).toBe(false)
    const opener = buttonNamed(scope(), resume)
    expect(opener.disabled).toBe(false)
    await press(opener)
    expect(send).not.toHaveBeenCalled()
    expect(buttonNamed(scope(), confirm).disabled).toBe(false)
  }

  async function expectPersonalReview() {
    await openReview()
    // jsdom 的点击不能代替本人确认。
    await press(buttonNamed(scope(), confirm))
    expect(textOf(scope())).toContain('只有你亲手点击才能解除暂停')
    expect(send).not.toHaveBeenCalled()
  }

  return { host, render, scope, close, openSession, send, expectBlocked, openReview, expectPersonalReview }
}

describe.each<Entry>(['主会话本身的任务', '主会话里的工作任务', '工作会话面板'])('%s · 单笔待核实', entry => {
  it('后台仍在运行时拦住确认，保留查看会话的入口', async () => {
    const panel = mount(entry, true)
    await panel.expectBlocked()
    await press(buttonNamed(panel.host, entry === '工作会话面板' ? '回到主会话' : '去对话查看'))
    if (entry === '主会话本身的任务') expect(panel.openSession).not.toHaveBeenCalled()
    else expect(panel.openSession).toHaveBeenCalledExactlyOnceWith(entry === '工作会话面板' ? main : worker)
    expect(panel.close).toHaveBeenCalledOnce()
    expect(panel.send).not.toHaveBeenCalled()
  })

  it('确认框打开后发现后台仍在运行，立即拦住，结束后须从第一步重新确认', async () => {
    const panel = mount(entry, false)
    await panel.openReview()
    panel.render(true)
    await panel.expectBlocked()
    panel.render(false)
    expect(panel.send).not.toHaveBeenCalled()
    await panel.expectPersonalReview()
  })

  it('旧桌面端没有后台标记时仍可按原流程两步核实', async () => {
    await mount(entry, false).expectPersonalReview()
  })
})
