// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, hasButton, kvValue, liveView, mountRealDock, openManage, press,
  settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

const sessionId = 'session-revoke-081'
const remember = { hasCompletedJob: true, eligible: true, needsRememberedArg: false }
const grant = { sessionId, isCurrentSession: true, write: false, rememberedAt: T0 }

it.each([
  { result: '旧记录待清除', timeout: false },
  { result: '旧记录待清除', timeout: true },
  { result: '同一会话的新授权', timeout: false },
])('撤销清理失败后，刷新确认前不能重发撤销，刷新返回$result（超时重试 $timeout）', async ({ result, timeout }) => {
  vi.useFakeTimers()
  const initial = enabledLiveView({
    sessionId, connected: true, remembered: true, rememberVersion: 3, remember: { ...remember, grant },
  })
  const version = 17
  const refreshed = result === '旧记录待清除'
    ? enabledLiveView({
        sessionId, remembered: false, rememberVersion: version, remember: { ...remember, grant, cleanupPending: true },
      })
    : enabledLiveView({
        sessionId, connected: true, remembered: true, allowSend: true, rememberVersion: version,
        remember: { ...remember, grant: { ...grant, write: true, rememberedAt: T0 + 1000 } },
      })
  const cleared = enabledLiveView({ sessionId, remember, rememberVersion: version + 1 })
  const refresh = Promise.withResolvers<void>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId,
    async respond(_sessionId, action) {
      if (action.kind === 'read') {
        if (++reads === 1) return { ok: true, value: initial }
        await refresh.promise
        return { ok: true, value: refreshed }
      }
      if (action.kind === 'forgetDevice') return { ok: false, error: new Error('DEVICE_CLEANUP_FAILED') }
      if (action.kind === 'clear-revoked') return { ok: true, value: cleared }
      throw new Error('非预期操作 ' + action.kind)
    },
  })
  onTestFinished(async () => {
    await dock.dispose()
    refresh.resolve()
  })
  await dock.openModal()
  const dialog = dock.dialog()
  const button = (name: string) => buttonNamed(dialog, name)
  const writes = () => dock.calls.filter(call => call.action.kind !== 'read')
  const revoke = { sessionId, action: { kind: 'forgetDevice' } }
  async function tryAgainBeforeRefresh() {
    // 入口可以隐藏、禁用，或在最后确认时拦住。实际发给宿主的写请求只能有第一次。
    if (hasButton(dialog, '撤销记住本机')) await press(button('撤销记住本机'))
    if (hasButton(dialog, '确认撤销')) await press(button('确认撤销'))
    expect(writes()).toEqual([revoke])
  }

  await openManage(dialog)
  await press(button('撤销记住本机'))
  await press(button('确认撤销'))
  expect(reads).toBe(2)
  expect(button('刷新状态').getAttribute('aria-busy')).toBe('true')
  await tryAgainBeforeRefresh()
  if (timeout) {
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(textOf(dialog)).toContain('刷新失败')
    await tryAgainBeforeRefresh()
    await press(button('刷新状态'))
    expect(reads).toBe(3)
    await tryAgainBeforeRefresh()
  }
  await act(async () => {
    refresh.resolve()
    await settleMicrotasks()
  })
  expect(writes()).toEqual([revoke])
  expect(hasButton(dialog, '确认撤销')).toBe(false)
  if (result === '同一会话的新授权') {
    expect(kvValue(dialog, '记住权限')).toBe('可发单')
    expect(textOf(dialog)).not.toContain('未清除')
    await press(button('撤销记住本机'))
    expect(textOf(dialog)).toContain('通过这份授权')
    await press(button('取消'))
    expect(writes()).toEqual([revoke])
    return
  }

  expect(kvValue(dialog, '记住权限')).toBe('已停止，记录待清除')
  await press(button('撤销记住本机'))
  expect(writes()).toEqual([revoke])
  await press(button('确认撤销'))
  expect(writes()).toEqual([revoke, { sessionId, action: { kind: 'clear-revoked', version } }])
  expect(hasButton(dialog, '撤销记住本机')).toBe(false)
})

it('正常记住本机的授权正在恢复，桥接尚未启用时不报记录未清除', async () => {
  vi.useFakeTimers()
  const restoring = liveView({
    sessionId, enabled: false, remembered: true, rememberVersion: 3,
    remember: { ...remember, grant, needsRememberedArg: true },
  })
  const dock = await mountRealDock({
    sessionId,
    async respond() { return { ok: true, value: restoring } },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  expect(dock.calls).toEqual([{ sessionId, action: { kind: 'read' } }])
  expect(textOf(dock.dialog())).toContain('已记住本机')
  expect(textOf(dock.dialog())).not.toMatch(/未清除|记录待清除|重试撤销/)
})
