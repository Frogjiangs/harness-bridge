// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, liveView, mountRealDock, openManage, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

it.each([
  ['撤销记住本机', '确认撤销', 'forgetDevice'],
  ['停用并撤销全部授权', '确认停用', 'disable'],
])('「%s」等待回执时关闭面板，成功后入口不再显示已记住本机，旧刷新不覆盖、操作不重发', async (name, confirm, kind) => {
  vi.useFakeTimers()
  const sessionId = 'close-revoke-080'
  const remember = { hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false }
  const initial = enabledLiveView({
    sessionId, connected: true, remembered: true, allowSend: true, rememberVersion: 1,
    remember: { ...remember, grant: { sessionId, isCurrentSession: true, write: true, rememberedAt: T0 } },
  })
  const revoked = kind === 'disable'
    ? liveView({ sessionId, remembered: false })
    : enabledLiveView({ sessionId, remembered: false, remember, rememberVersion: 2 })
  const oldRead = Promise.withResolvers<void>()
  const receipt = Promise.withResolvers<void>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId,
    async respond(_sessionId, action) {
      if (action.kind === kind) {
        await receipt.promise
        return { ok: true, value: revoked }
      }
      if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      const request = ++reads
      if (request === 2) await oldRead.promise
      return { ok: true, value: request <= 2 ? initial : revoked }
    },
  })
  onTestFinished(async () => {
    await dock.dispose()
    receipt.resolve()
    oldRead.resolve()
  })
  const button = (label: string) => buttonNamed(dock.dialog(), label)
  const read = { sessionId, action: { kind: 'read' } }
  const write = { sessionId, action: { kind } }
  const expectClosed = () => {
    expect(dock.dialog().open).toBe(false)
    expect(textOf(dock.trigger())).not.toContain('已记住本机')
    expect(dock.calls).toEqual([read, read, write])
  }

  await dock.openModal()
  expect(textOf(dock.trigger())).toContain('已记住本机')
  await openManage(dock.dialog())
  await press(button('刷新状态'))
  expect(dock.calls).toEqual([read, read])
  await press(button(name))
  await press(button(confirm))
  expect(dock.calls).toEqual([read, read, write])
  await press(button('关闭面板'))
  expect(dock.dialog().open).toBe(false)

  await act(async () => { receipt.resolve(); await settleMicrotasks() })
  expectClosed()
  await act(async () => { oldRead.resolve(); await settleMicrotasks() })
  expectClosed()
  await act(async () => { await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS * 2) })
  expectClosed()

  await dock.openModal()
  expect(dock.calls).toEqual([read, read, write, read])
  expect(textOf(dock.trigger())).not.toContain('已记住本机')
})
