// @vitest-environment jsdom
/**
 * 0.4.83 · 已启用桥接的非主会话在「管理连接」中展示主会话待核实提示条（[data-hb-remember-review]）：
 * - 不污染主视图（已启用非主会话主视图不出现 [data-hb="other-session"]）
 * - 条件渲染与打开主会话跳转（成功关窗 / 失败提示左侧会话列表且不关窗 / 无 openSession 不渲染按钮 / 零写请求）
 * - 2 秒轮询刷新 pendingReviewCount 期间不重置打开中的二次确认框与 allowSend 单选
 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, enabledLiveView, hasButton, mountRealDock, openManage, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

const OTHER_SESSION_ID = 'other-enabled-session-083'
const MAIN_SESSION_ID = 'main-remembered-session-083'
const MAIN_SESSION_LABEL = '研发主线'

type EnabledViewOptions = {
  isCurrentSession?: boolean
  write?: boolean
  pendingReviewCount?: number
  cleanupPending?: boolean
  unverified?: boolean
  sessionId?: string
}

function enabledRememberView(options: EnabledViewOptions = {}): BridgeView {
  const {
    isCurrentSession = false,
    write = true,
    pendingReviewCount,
    cleanupPending,
    unverified,
    sessionId = isCurrentSession ? MAIN_SESSION_ID : OTHER_SESSION_ID,
  } = options
  return enabledLiveView({
    sessionId,
    remembered: isCurrentSession,
    rememberVersion: 1,
    remember: {
      hasCompletedJob: true,
      eligible: true,
      needsRememberedArg: false,
      ...(cleanupPending === undefined ? {} : { cleanupPending }),
      ...(unverified === undefined ? {} : { unverified }),
      grant: {
        sessionId: MAIN_SESSION_ID,
        sessionLabel: MAIN_SESSION_LABEL,
        isCurrentSession,
        write,
        rememberedAt: T0 - 60_000,
        ...(pendingReviewCount === undefined ? {} : { pendingReviewCount }),
      },
    },
  })
}

function mountPanel(options: {
  view: BridgeView
  openSession?: (sessionId: string) => boolean
}) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  onTestFinished(() => {
    act(() => root.unmount())
    host.remove()
  })
  const send = vi.fn(async (_: PanelAction) => options.view)
  const close = vi.fn((_restoreFocus?: boolean) => {})
  act(() => {
    root.render(
      <BridgePanel
        view={options.view}
        send={send}
        close={close}
        {...(options.openSession === undefined ? {} : { openSession: options.openSession })}
      />,
    )
  })
  return { host, send, close }
}

function requireReviewNotice(scope: ParentNode): HTMLElement {
  const active = scope.querySelector('[data-hb-remember="active"]')
  if (!(active instanceof HTMLElement)) throw new Error('未找到管理连接中的记住本机区域 [data-hb-remember="active"]')
  const review = active.querySelector('[data-hb-remember-review]')
  if (!(review instanceof HTMLElement)) throw new Error('未找到管理连接中的主会话待核实提示条 [data-hb-remember-review]')
  return review
}

function expectReviewCopy(review: HTMLElement, count: number): void {
  const text = textOf(review)
  expect(text).toMatch(new RegExp(`(?<![-\\d])${count}\\s*笔`))
  expect(text).toMatch(/待核实|等你核实/)
  expect(text).toContain('桥接')
}

function expectReviewAfterConfirm(scope: ParentNode, kind: 'switch' | 'revoke'): HTMLElement {
  const confirm = scope.querySelector(`[data-hb-remember-form="${kind}"]`)
  if (!(confirm instanceof HTMLElement)) throw new Error(`未找到二次确认框 [data-hb-remember-form="${kind}"]`)
  const review = requireReviewNotice(scope)
  expect(confirm.contains(review)).toBe(false)
  expect(confirm.compareDocumentPosition(review) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
  return review
}

function radioByValue(scope: ParentNode, value: 'read-only' | 'allow-send'): HTMLInputElement {
  const input = scope.querySelector(`input[type="radio"][value="${value}"]`)
  if (!(input instanceof HTMLInputElement)) throw new Error(`未找到单选框「${value}」`)
  return input
}

describe('0.4.83 · 已启用非主会话在管理连接中提示主会话待核实任务', () => {
  it('主视图无 [data-hb="other-session"]；打开管理连接显示提示并可仅跳转打开主会话且零写请求', async () => {
    const openSession = vi.fn((_: string) => true)
    const { host, send, close } = mountPanel({
      view: enabledRememberView({ pendingReviewCount: 3 }),
      openSession,
    })

    expect(host.querySelector('[data-hb="other-session"]')).toBeNull()
    expect(host.querySelector('[data-hb-remember-review]')).toBeNull()

    await openManage(host)
    expect(host.querySelector('[data-hb="other-session"]')).toBeNull()

    const review = requireReviewNotice(host)
    expectReviewCopy(review, 3)
    expect(review.querySelectorAll('button')).toHaveLength(1)

    const openBtn = buttonNamed(review, '打开主会话')
    expect(openBtn.disabled).toBe(false)
    expect(openSession).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()

    await press(openBtn)
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(openSession).toHaveBeenCalledWith(MAIN_SESSION_ID)
    expect(close).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('openSession 返回 false 时显示左侧会话列表错误提示，不关窗且零写请求', async () => {
    const openSession = vi.fn((_: string) => false)
    const { host, send, close } = mountPanel({
      view: enabledRememberView({ pendingReviewCount: 3 }),
      openSession,
    })

    await openManage(host)
    const review = requireReviewNotice(host)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    await press(buttonNamed(review, '打开主会话'))

    expect(openSession).toHaveBeenCalledTimes(1)
    expect(openSession).toHaveBeenCalledWith(MAIN_SESSION_ID)
    expect(close).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()

    const alert = host.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(textOf(alert!)).toContain('左侧会话列表')
    expect(host.querySelector('[data-hb-remember-review]')).not.toBeNull()
  })

  it('无 openSession 时仍显示待核实提示，但不渲染「打开主会话」按钮', async () => {
    const { host, send } = mountPanel({
      view: enabledRememberView({ pendingReviewCount: 3 }),
    })

    expect(host.querySelector('[data-hb="other-session"]')).toBeNull()
    await openManage(host)

    const review = requireReviewNotice(host)
    expectReviewCopy(review, 3)
    expect(textOf(review)).toContain('左侧会话列表')
    expect(textOf(review)).not.toContain('打开后点「桥接」')
    expect(hasButton(review, '打开主会话')).toBe(false)
    expect(review.querySelectorAll('button')).toHaveLength(0)
    expect(hasButton(host, '打开主会话')).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  type HiddenCase = {
    name: string
    pendingReviewCount?: number
    cleanupPending?: boolean
    unverified?: boolean
  }
  const hiddenCases: readonly HiddenCase[] = [
    { name: 'pendingReviewCount 为 undefined' },
    { name: 'pendingReviewCount 为 0', pendingReviewCount: 0 },
    { name: 'cleanupPending 为 true', pendingReviewCount: 4, cleanupPending: true },
    { name: 'unverified 为 true', pendingReviewCount: 4, unverified: true },
  ]
  it.each(hiddenCases)('$name 时，管理连接中不出现 [data-hb-remember-review]', async ({
    pendingReviewCount, cleanupPending, unverified,
  }) => {
    const openSession = vi.fn((_: string) => true)
    const { host, send } = mountPanel({
      view: enabledRememberView({ pendingReviewCount, cleanupPending, unverified }),
      openSession,
    })

    await openManage(host)
    expect(host.querySelector('[data-hb-remember="active"]')).not.toBeNull()
    expect(host.querySelector('[data-hb-remember-review]')).toBeNull()
    expect(host.querySelector('[data-hb="other-session"]')).toBeNull()
    expect(hasButton(host, '打开主会话')).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('当前本身就是主会话（grant.isCurrentSession === true）时，管理连接中不出现 [data-hb-remember-review]', async () => {
    const openSession = vi.fn((_: string) => true)
    const { host, send } = mountPanel({
      view: enabledRememberView({ isCurrentSession: true, pendingReviewCount: 3 }),
      openSession,
    })

    await openManage(host)
    expect(host.querySelector('[data-hb-remember="active"]')).not.toBeNull()
    expect(host.querySelector('[data-hb-remember-review]')).toBeNull()
    expect(host.querySelector('[data-hb="other-session"]')).toBeNull()
    expect(hasButton(host, '打开主会话')).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('0.4.83 · 管理连接轮询刷新 pendingReviewCount 保留二次确认与单选状态', () => {
  beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
      await settleMicrotasks()
    })
  }

  it('展开「换到当前会话」并切换 allowSend 后，轮询 1 → 2 → undefined 不重置确认框与单选，归零后提示条消失', async () => {
    let pendingReviewCount: number | undefined = 1
    const dock = await mountRealDock({
      sessionId: OTHER_SESSION_ID,
      async respond(sessionId, action) {
        if (sessionId !== OTHER_SESSION_ID || action.kind !== 'read') {
          throw new Error(`非预期操作 ${action.kind}`)
        }
        return { ok: true, value: enabledRememberView({ write: true, pendingReviewCount }) }
      },
    })
    onTestFinished(() => dock.dispose())

    await dock.openModal()
    expect(dock.calls).toEqual([{ sessionId: OTHER_SESSION_ID, action: { kind: 'read' } }])
    expect(dock.dialog().querySelector('[data-hb="other-session"]')).toBeNull()

    await openManage(dock.dialog())
    expectReviewCopy(requireReviewNotice(dock.dialog()), 1)

    await press(buttonNamed(dock.dialog(), '换到当前会话'))
    expectReviewCopy(expectReviewAfterConfirm(dock.dialog(), 'switch'), 1)
    expect(radioByValue(dock.dialog(), 'read-only').checked).toBe(true)
    expect(radioByValue(dock.dialog(), 'allow-send').checked).toBe(false)

    await press(radioByValue(dock.dialog(), 'allow-send'))
    expect(radioByValue(dock.dialog(), 'allow-send').checked).toBe(true)
    expect(radioByValue(dock.dialog(), 'read-only').checked).toBe(false)

    pendingReviewCount = 2
    await advance(dock.entry.BRIDGE_POLL_MS)
    expect(dock.calls).toHaveLength(2)
    expect(dock.calls.every(c => c.action.kind === 'read')).toBe(true)
    expect(dock.dialog().querySelector('[data-hb="other-session"]')).toBeNull()
    const switchReview2 = expectReviewAfterConfirm(dock.dialog(), 'switch')
    expectReviewCopy(switchReview2, 2)
    expect(textOf(switchReview2)).not.toMatch(/(?<![-\d])1\s*笔/)
    expect(radioByValue(dock.dialog(), 'allow-send').checked).toBe(true)
    expect(radioByValue(dock.dialog(), 'read-only').checked).toBe(false)
    expect(hasButton(dock.dialog(), '确认换到当前会话')).toBe(true)

    pendingReviewCount = undefined
    await advance(dock.entry.BRIDGE_POLL_MS)
    expect(dock.calls).toHaveLength(3)
    expect(dock.calls.every(c => c.action.kind === 'read')).toBe(true)
    expect(dock.dialog().querySelector('[data-hb-remember-review]')).toBeNull()
    expect(dock.dialog().querySelector('[data-hb-remember-form="switch"]')).not.toBeNull()
    expect(radioByValue(dock.dialog(), 'allow-send').checked).toBe(true)
    expect(radioByValue(dock.dialog(), 'read-only').checked).toBe(false)
    expect(hasButton(dock.dialog(), '确认换到当前会话')).toBe(true)
  })

  it('展开「撤销记住本机」二次确认后，轮询 1 → 2 → undefined 不重置确认框，归零后提示条消失且确认框保留', async () => {
    let pendingReviewCount: number | undefined = 1
    const dock = await mountRealDock({
      sessionId: OTHER_SESSION_ID,
      async respond(sessionId, action) {
        if (sessionId !== OTHER_SESSION_ID || action.kind !== 'read') {
          throw new Error(`非预期操作 ${action.kind}`)
        }
        return { ok: true, value: enabledRememberView({ write: true, pendingReviewCount }) }
      },
    })
    onTestFinished(() => dock.dispose())

    await dock.openModal()
    expect(dock.calls).toEqual([{ sessionId: OTHER_SESSION_ID, action: { kind: 'read' } }])
    expect(dock.dialog().querySelector('[data-hb="other-session"]')).toBeNull()

    await openManage(dock.dialog())
    expectReviewCopy(requireReviewNotice(dock.dialog()), 1)

    await press(buttonNamed(dock.dialog(), '撤销记住本机'))
    expectReviewCopy(expectReviewAfterConfirm(dock.dialog(), 'revoke'), 1)
    expect(hasButton(dock.dialog(), '确认撤销')).toBe(true)

    pendingReviewCount = 2
    await advance(dock.entry.BRIDGE_POLL_MS)
    expect(dock.calls).toHaveLength(2)
    expect(dock.calls.every(c => c.action.kind === 'read')).toBe(true)
    expect(dock.dialog().querySelector('[data-hb="other-session"]')).toBeNull()
    const revokeReview2 = expectReviewAfterConfirm(dock.dialog(), 'revoke')
    expectReviewCopy(revokeReview2, 2)
    expect(textOf(revokeReview2)).not.toMatch(/(?<![-\d])1\s*笔/)
    expect(hasButton(dock.dialog(), '确认撤销')).toBe(true)

    pendingReviewCount = undefined
    await advance(dock.entry.BRIDGE_POLL_MS)
    expect(dock.calls).toHaveLength(3)
    expect(dock.calls.every(c => c.action.kind === 'read')).toBe(true)
    expect(dock.dialog().querySelector('[data-hb-remember-review]')).toBeNull()
    expect(dock.dialog().querySelector('[data-hb-remember-form="revoke"]')).not.toBeNull()
    expect(hasButton(dock.dialog(), '确认撤销')).toBe(true)
  })
})
