// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView } from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, enabledLiveView, hasButton, liveView, mountRealDock, openManage, press,
  settleMicrotasks, textOf, type RemoteResponder,
} from './suites/first-run/harness.tsx'

type Reply = Awaited<ReturnType<RemoteResponder>>

const OTHER_SESSION_ID = 'other-ordinary-session-082'
const MAIN_SESSION_ID = 'main-remembered-session-082'
const MAIN_SESSION_LABEL = '主工作台'

beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

function otherSessionView(options: {
  enabled?: boolean
  write?: boolean
  pendingReviewCount?: number
} = {}): BridgeView {
  const { enabled = false, write = true, pendingReviewCount } = options
  const grant = {
    sessionId: MAIN_SESSION_ID,
    sessionLabel: MAIN_SESSION_LABEL,
    isCurrentSession: false,
    write,
    rememberedAt: T0 - 60_000,
    ...(pendingReviewCount !== undefined ? { pendingReviewCount } : {}),
  }
  const base = enabled
    ? enabledLiveView({ sessionId: OTHER_SESSION_ID })
    : liveView({ sessionId: OTHER_SESSION_ID })
  return {
    ...base,
    remembered: false,
    rememberVersion: 1,
    remember: {
      grant,
      hasCompletedJob: true,
      eligible: true,
      needsRememberedArg: false,
    },
  }
}

function otherNote(scope: ParentNode): HTMLElement {
  const el = scope.querySelector('[data-hb="other-session"] .hb-other-session-text')
  if (!(el instanceof HTMLElement)) throw new Error('未找到其他会话提示 [data-hb="other-session"] .hb-other-session-text')
  return el
}

function radioByValue(scope: ParentNode, value: 'read-only' | 'allow-send'): HTMLInputElement {
  const input = scope.querySelector(`input[type="radio"][value="${value}"]`)
  if (!(input instanceof HTMLInputElement)) throw new Error(`未找到单选框「${value}」`)
  return input
}

const readCall = { sessionId: OTHER_SESSION_ID, action: { kind: 'read' as const } }

it('未启用的普通非主会话打开后推进多个轮询周期不自动轮询', async () => {
  const dock = await mountRealDock({
    sessionId: OTHER_SESSION_ID,
    async respond(sessionId, action) {
      if (sessionId !== OTHER_SESSION_ID || action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      return { ok: true, value: otherSessionView({ pendingReviewCount: 2 }) }
    },
  })
  onTestFinished(() => dock.dispose())

  await dock.openModal()
  expect(dock.dialog().open).toBe(true)
  expect(dock.calls).toEqual([readCall])
  expect(textOf(otherNote(dock.dialog()))).toBe('主会话 主工作台 现在有 2 笔任务等你核实。打开后点「桥接」查看。')

  await advance(dock.entry.BRIDGE_POLL_MS * 5)
  expect(dock.calls).toEqual([readCall])
})

it('切回可见时放弃切走前的在途慢读并发起新读，旧待核实数晚回不覆盖界面', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get')
  visibility.mockReturnValue('visible')
  const slowRead = Promise.withResolvers<Reply>()
  const freshRead = Promise.withResolvers<Reply>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId: OTHER_SESSION_ID,
    async respond(sessionId, action) {
      if (sessionId !== OTHER_SESSION_ID || action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      switch (++reads) {
        case 1: return { ok: true, value: otherSessionView({ pendingReviewCount: 2 }) }
        case 2: return slowRead.promise
        case 3: return freshRead.promise
        default: throw new Error('意外的第 ' + reads + ' 次读取')
      }
    },
  })
  onTestFinished(async () => {
    await dock.dispose()
    slowRead.resolve({ ok: true, value: otherSessionView({ pendingReviewCount: 2 }) })
    freshRead.resolve({ ok: true, value: otherSessionView() })
  })

  await dock.openModal()
  expect(dock.calls).toEqual([readCall])
  expect(textOf(otherNote(dock.dialog()))).toBe('主会话 主工作台 现在有 2 笔任务等你核实。打开后点「桥接」查看。')

  await press(buttonNamed(dock.dialog(), '刷新状态'))
  expect(dock.calls).toEqual([readCall, readCall])

  visibility.mockReturnValue('hidden')
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    await settleMicrotasks()
  })
  expect(dock.calls).toEqual([readCall, readCall])

  visibility.mockReturnValue('visible')
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    await settleMicrotasks()
  })
  expect(dock.calls).toEqual([readCall, readCall, readCall])

  await act(async () => {
    freshRead.resolve({ ok: true, value: otherSessionView() })
    await settleMicrotasks()
  })
  expect(textOf(otherNote(dock.dialog()))).toBe('主会话 主工作台 已连接本机桥接。')
  expect(textOf(dock.dialog())).not.toContain('等你核实')
  expect(textOf(dock.dialog())).not.toContain('2 笔')
  expect(textOf(dock.dialog())).not.toContain('刷新失败')

  await act(async () => {
    slowRead.resolve({ ok: true, value: otherSessionView({ pendingReviewCount: 2 }) })
    await settleMicrotasks()
  })
  expect(dock.calls).toEqual([readCall, readCall, readCall])
  expect(textOf(otherNote(dock.dialog()))).toBe('主会话 主工作台 已连接本机桥接。')
  expect(textOf(dock.dialog())).not.toContain('2 笔')
  expect(textOf(dock.dialog())).not.toContain('刷新失败')
})

it('reopen 重入时在途慢读不阻塞新读，晚回也不覆盖新结果', async () => {
  const slowRead = Promise.withResolvers<Reply>()
  const freshRead = Promise.withResolvers<Reply>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId: OTHER_SESSION_ID,
    async respond(sessionId, action) {
      if (sessionId !== OTHER_SESSION_ID || action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      switch (++reads) {
        case 1: return slowRead.promise
        case 2: return freshRead.promise
        default: throw new Error('意外的第 ' + reads + ' 次读取')
      }
    },
  })
  onTestFinished(async () => {
    await dock.dispose()
    slowRead.resolve({ ok: true, value: otherSessionView({ pendingReviewCount: 2 }) })
    freshRead.resolve({ ok: true, value: otherSessionView() })
  })

  await dock.openModal()
  expect(dock.dialog().open).toBe(true)
  expect(dock.calls).toEqual([readCall])

  // 面板仍在等待首次慢读时再次触发 reopen，必须放弃旧读并立刻发起新读。
  await advance(5_000)
  await dock.openModal()
  expect(dock.calls).toEqual([readCall, readCall])

  await act(async () => {
    freshRead.resolve({ ok: true, value: otherSessionView() })
    await settleMicrotasks()
  })
  expect(textOf(otherNote(dock.dialog()))).toBe('主会话 主工作台 已连接本机桥接。')
  expect(textOf(dock.dialog())).not.toContain('等你核实')
  expect(textOf(dock.dialog())).not.toContain('2 笔')
  expect(textOf(dock.dialog())).not.toContain('刷新失败')

  await act(async () => {
    slowRead.resolve({ ok: true, value: otherSessionView({ pendingReviewCount: 2 }) })
    await settleMicrotasks()
  })
  expect(textOf(otherNote(dock.dialog()))).toBe('主会话 主工作台 已连接本机桥接。')
  expect(textOf(dock.dialog())).not.toContain('2 笔')
  expect(textOf(dock.dialog())).not.toContain('刷新失败')

  // 被放弃的旧读超时器已清除，跨过 15 秒也不会误报超时或触发轮询。
  await advance(15_000)
  expect(dock.calls).toEqual([readCall, readCall])
  expect(textOf(dock.dialog())).not.toContain('刷新失败')
  expect(textOf(dock.dialog())).not.toContain('等了 15 秒')
})

it('已启用非主会话在管理连接展开二次确认时，pendingReviewCount 变化不重置步骤与单选，grant.write 变化会正常重置', async () => {
  let state: { write: boolean; pendingReviewCount?: number } = { write: true, pendingReviewCount: 1 }
  const dock = await mountRealDock({
    sessionId: OTHER_SESSION_ID,
    async respond(sessionId, action) {
      if (sessionId !== OTHER_SESSION_ID || action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      return { ok: true, value: otherSessionView({ enabled: true, ...state }) }
    },
  })
  onTestFinished(() => dock.dispose())

  await dock.openModal()
  expect(dock.calls).toEqual([readCall])
  await openManage(dock.dialog())

  // 1) 撤销记住本机二次确认：pendingReviewCount 1 -> 2 -> undefined 保持展开，grant.write 变化时重置。
  await press(buttonNamed(dock.dialog(), '撤销记住本机'))
  expect(dock.dialog().querySelector('[data-hb-remember-form="revoke"]')).not.toBeNull()
  expect(hasButton(dock.dialog(), '确认撤销')).toBe(true)

  state = { write: true, pendingReviewCount: 2 }
  await advance(dock.entry.BRIDGE_POLL_MS)
  expect(dock.calls).toHaveLength(2)
  expect(dock.dialog().querySelector('[data-hb-remember-form="revoke"]')).not.toBeNull()
  expect(hasButton(dock.dialog(), '确认撤销')).toBe(true)

  state = { write: true, pendingReviewCount: undefined }
  await advance(dock.entry.BRIDGE_POLL_MS)
  expect(dock.calls).toHaveLength(3)
  expect(dock.dialog().querySelector('[data-hb-remember-form="revoke"]')).not.toBeNull()
  expect(hasButton(dock.dialog(), '确认撤销')).toBe(true)

  state = { write: false, pendingReviewCount: undefined }
  await advance(dock.entry.BRIDGE_POLL_MS)
  expect(dock.calls).toHaveLength(4)
  expect(dock.dialog().querySelector('[data-hb-remember-form="revoke"]')).toBeNull()
  expect(hasButton(dock.dialog(), '确认撤销')).toBe(false)
  expect(hasButton(dock.dialog(), '撤销记住本机')).toBe(true)

  // 2) 换到当前会话二次确认与权限单选：pendingReviewCount 1 -> 2 -> undefined 不重置步骤和单选，grant.write 变化时重置。
  state = { write: false, pendingReviewCount: 1 }
  await advance(dock.entry.BRIDGE_POLL_MS)
  expect(dock.calls).toHaveLength(5)

  await press(buttonNamed(dock.dialog(), '换到当前会话'))
  expect(dock.dialog().querySelector('[data-hb-remember-form="switch"]')).not.toBeNull()
  expect(radioByValue(dock.dialog(), 'read-only').checked).toBe(true)
  expect(radioByValue(dock.dialog(), 'allow-send').checked).toBe(false)

  await press(radioByValue(dock.dialog(), 'allow-send'))
  expect(radioByValue(dock.dialog(), 'allow-send').checked).toBe(true)
  expect(radioByValue(dock.dialog(), 'read-only').checked).toBe(false)

  state = { write: false, pendingReviewCount: 2 }
  await advance(dock.entry.BRIDGE_POLL_MS)
  expect(dock.calls).toHaveLength(6)
  expect(dock.dialog().querySelector('[data-hb-remember-form="switch"]')).not.toBeNull()
  expect(radioByValue(dock.dialog(), 'allow-send').checked).toBe(true)
  expect(hasButton(dock.dialog(), '确认换到当前会话')).toBe(true)

  state = { write: false, pendingReviewCount: undefined }
  await advance(dock.entry.BRIDGE_POLL_MS)
  expect(dock.calls).toHaveLength(7)
  expect(dock.dialog().querySelector('[data-hb-remember-form="switch"]')).not.toBeNull()
  expect(radioByValue(dock.dialog(), 'allow-send').checked).toBe(true)
  expect(hasButton(dock.dialog(), '确认换到当前会话')).toBe(true)

  state = { write: true, pendingReviewCount: undefined }
  await advance(dock.entry.BRIDGE_POLL_MS)
  expect(dock.calls).toHaveLength(8)
  expect(dock.dialog().querySelector('[data-hb-remember-form="switch"]')).toBeNull()
  expect(hasButton(dock.dialog(), '换到当前会话')).toBe(true)

  await press(buttonNamed(dock.dialog(), '换到当前会话'))
  expect(radioByValue(dock.dialog(), 'read-only').checked).toBe(true)
  expect(radioByValue(dock.dialog(), 'allow-send').checked).toBe(false)
})
