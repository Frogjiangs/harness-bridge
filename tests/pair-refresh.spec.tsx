// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  buttonNamed, enabledLiveView, fieldLabelled, hasButton, mountRealDock, openManage,
  press, settleMicrotasks, textOf, typeNative,
} from './r6/first-run/harness.tsx'
import type { BridgeView, PanelAction } from '../src/client/BridgePanel.tsx'

afterEach(() => { vi.useRealTimers() })

async function openWithSlowRefresh(initial: BridgeView, after: BridgeView) {
  vi.useFakeTimers()
  const { sessionId } = initial
  const read = { sessionId, action: { kind: 'read' } }
  const oldRead = Promise.withResolvers<void>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId,
    async respond(_sessionId, action) {
      if (action.kind !== 'read') return { ok: true, value: after }
      if (++reads === 2) await oldRead.promise
      return { ok: true, value: initial }
    },
  })
  onTestFinished(async () => {
    await dock.dispose()
    oldRead.resolve()
  })
  await dock.openModal()
  const button = (name: string) => buttonNamed(dock.dialog(), name)
  const label = () => dock.trigger().querySelector('.hb-open-text')?.textContent
  async function refresh() {
    await press(button('刷新状态'))
    expect(dock.calls).toEqual([read, read])
    expect(button('刷新状态').getAttribute('aria-busy')).toBe('true')
  }
  async function checkBeforeAndAfterOldRead(action: PanelAction, checkPanel: () => void) {
    const check = () => {
      expect(dock.calls).toEqual([read, read, { sessionId, action }])
      expect(label()).toBe('桥接 · 等待配对')
      expect(button('刷新状态').getAttribute('aria-busy')).not.toBe('true')
      checkPanel()
    }
    check()
    await act(async () => {
      oldRead.resolve()
      await settleMicrotasks()
    })
    check()
  }
  return { dock, button, label, refresh, checkBeforeAndAfterOldRead }
}

it('手动刷新悬住时，校验码一致也不能确认配对，拒绝不会授予发送权限或发单', async () => {
  // 模拟线路允许 jsdom 原生输入，真实面板仍走完整的配对和刷新流程。
  const idle = enabledLiveView({ simulation: true, provider: 'smart-flash' })
  const pending = { id: 'pair-077', code: '482913' }
  const { dock, button, refresh, checkBeforeAndAfterOldRead } =
    await openWithSlowRefresh({ ...idle, pending }, idle)
  await typeNative(fieldLabelled(dock.dialog(), 'T3 显示的校验码'), pending.code)
  await press(fieldLabelled(dock.dialog(), '允许 T3 发送和取消任务'))
  expect(button('确认配对').disabled).toBe(false)

  await refresh()
  expect(textOf(dock.dialog())).toContain('校验码一致')
  expect(fieldLabelled(dock.dialog(), '允许 T3 发送和取消任务').checked).toBe(true)
  expect(button('确认配对').disabled).toBe(true)
  await press(button('确认配对'))
  expect(dock.calls.map(call => call.action.kind)).toEqual(['read', 'read'])
  expect(button('拒绝').disabled).toBe(false)
  await press(button('拒绝'))
  await checkBeforeAndAfterOldRead({ kind: 'pair', id: pending.id, accept: false, allowSend: false }, () => {
    expect(textOf(dock.dialog())).toContain('已拒绝该配对请求')
    expect(hasButton(dock.dialog(), '确认配对')).toBe(false)
  })
})

it('手动刷新悬住时可断开未记住的连接，旧的已连接读数迟到也不会复连', async () => {
  const idle = enabledLiveView({ remembered: false })
  const { dock, button, label, refresh, checkBeforeAndAfterOldRead } =
    await openWithSlowRefresh({ ...idle, connected: true, allowSend: true }, idle)
  expect(label()).toBe('桥接 · 已连接')
  await refresh()
  await openManage(dock.dialog())
  expect(button('断开连接').disabled).toBe(false)
  await press(button('断开连接'))
  await checkBeforeAndAfterOldRead({ kind: 'disconnect' }, () => {
    expect(textOf(dock.dialog())).toContain('已断开 T3 连接')
    expect(textOf(dock.dialog())).toContain('当前已断开 · 已手动断开')
  })
})
