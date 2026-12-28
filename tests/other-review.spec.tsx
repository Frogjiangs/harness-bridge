// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { buttonNamed, liveView, press, textOf } from './suites/first-run/harness.tsx'

const main = 'main-082'
const label = '研发主线'
type GrantStatus = Pick<NonNullable<BridgeView['remember']>, 'unverified' | 'cleanupPending'>

function mount() {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  onTestFinished(() => {
    act(() => root.unmount())
    host.remove()
  })
  let view: BridgeView
  const send = vi.fn(async (_: PanelAction) => view)
  const openSession = vi.fn((_: string) => true)
  const close = vi.fn()

  function render(pendingReviewCount?: number, status: GrantStatus = {}) {
    view = liveView({
      sessionId: 'ordinary-082',
      remember: {
        hasCompletedJob: false, eligible: false, needsRememberedArg: false, ...status,
        grant: {
          sessionId: main, sessionLabel: label, isCurrentSession: false, write: true,
          ...(pendingReviewCount === undefined ? {} : { pendingReviewCount }),
        },
      },
    })
    act(() => root.render(<BridgePanel view={view} send={send} openSession={openSession} close={close} />))
    const note = host.querySelector('[data-hb="other-session"]')
    if (!note) throw new Error('普通对话缺少主会话提示')
    return note
  }
  return { render, send, openSession, close }
}

it('普通对话显示主会话名、待核实笔数和查看入口，点击只跳转，不确认或重发', async () => {
  const { render, send, openSession, close } = mount()
  const note = render(12)
  const text = textOf(note)
  expect(text).toContain(label)
  expect(text).toMatch(/(?<![-\d])12\s*笔/)
  expect(text).toMatch(/待核实|等你核实/)
  expect(text).toContain('桥接')
  expect(note.querySelectorAll('button')).toHaveLength(1)
  expect(openSession).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()

  await press(buttonNamed(note, '打开主会话'))
  expect(openSession).toHaveBeenCalledTimes(1)
  expect(openSession).toHaveBeenCalledWith(main)
  expect(close).toHaveBeenCalledWith(false)
  expect(send).not.toHaveBeenCalled()
})

it('旧版未提供笔数时保留主会话连接提示和入口', () => {
  const note = mount().render()
  expect(textOf(note)).toContain(label)
  expect(textOf(note)).toContain('已连接')
  expect(textOf(note)).not.toMatch(/核实|\d+\s*笔/)
  expect(buttonNamed(note, '打开主会话').disabled).toBe(false)
})

it.each([undefined, 0])('刷新后笔数变为 %s，同一面板清掉旧的核实提示', count => {
  const { render, send } = mount()
  expect(textOf(render(3))).toMatch(/3\s*笔/)
  const note = render(count)
  expect(textOf(note)).toContain('已连接')
  expect(textOf(note)).not.toMatch(/核实|\d+\s*笔/)
  expect(send).not.toHaveBeenCalled()
})

it.each([
  { status: { unverified: true }, warning: /授权.*未核实/ },
  { status: { cleanupPending: true }, warning: /记录.*未清除/ },
])('授权状态为 $status 时优先提示授权问题，忽略旧笔数', ({ status, warning }) => {
  const { render, send } = mount()
  const note = render(5, status)
  expect(textOf(note)).toContain(label)
  expect(textOf(note)).toMatch(warning)
  expect(textOf(note)).not.toMatch(/已连接|\d+\s*笔|任务.*核实/)
  expect(send).not.toHaveBeenCalled()
})
