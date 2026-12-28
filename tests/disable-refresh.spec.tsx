// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  buttonNamed, enabledLiveView, hasButton, liveView, mountRealDock, openManage, press, settleMicrotasks, textOf,
  type RemoteResponder,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

it.each(['成功', '失败'])('手动刷新悬住仍可二次确认停用桥接，旧刷新随后%s不恢复授权或覆盖停用结果', async outcome => {
  vi.useFakeTimers()
  const connected = enabledLiveView({ connected: true, remembered: true, allowSend: true })
  const { sessionId } = connected
  const oldRead = Promise.withResolvers<Awaited<ReturnType<RemoteResponder>>>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId,
    async respond(_sessionId, action) {
      if (action.kind === 'disable') return { ok: true, value: liveView({ remembered: false }) }
      if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      if (++reads === 2) return oldRead.promise
      return { ok: true, value: connected }
    },
  })
  onTestFinished(() => dock.dispose())
  const button = (name: string) => buttonNamed(dock.dialog(), name)
  const label = () => dock.trigger().querySelector('.hb-open-text')?.textContent
  const read = { sessionId, action: { kind: 'read' } }
  const disable = { sessionId, action: { kind: 'disable' } }
  const expectDisabled = () => {
    expect(dock.calls).toEqual([read, read, disable])
    expect(label()).toBe('桥接')
    expect(textOf(dock.trigger())).not.toContain('已记住本机')
    expect(hasButton(dock.dialog(), '启用桥接')).toBe(true)
    expect(hasButton(dock.dialog(), '管理连接')).toBe(false)
    expect(textOf(dock.dialog())).toContain('已停用桥接并撤销本机授权')
    expect(textOf(dock.dialog())).not.toContain('刷新失败')
    expect(button('刷新状态').getAttribute('aria-busy')).not.toBe('true')
  }

  try {
    await dock.openModal()
    expect(label()).toBe('桥接 · 已连接')
    expect(textOf(dock.trigger())).toContain('已记住本机')
    await press(button('刷新状态'))
    expect(dock.calls).toEqual([read, read])

    await openManage(dock.dialog())
    expect(button('停用并撤销全部授权').disabled).toBe(false)
    await press(button('停用并撤销全部授权'))
    expect(textOf(dock.dialog())).toContain('撤销下列工具的授权，以后要重新授权才能再连：T3')
    expect(document.activeElement).toBe(button('取消'))
    expect(dock.calls).toEqual([read, read])
    await press(button('取消'))
    expect(hasButton(dock.dialog(), '确认停用')).toBe(false)
    expect(dock.calls).toEqual([read, read])

    await press(button('停用并撤销全部授权'))
    expect(dock.calls).toEqual([read, read])
    await press(button('确认停用'))
    expectDisabled()
  } finally {
    await act(async () => {
      oldRead.resolve(outcome === '成功' ? { ok: true, value: connected } : { ok: false, error: new Error('CLOSED') })
      await settleMicrotasks()
    })
  }
  expectDisabled()
  await act(async () => { await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS * 2) })
  expect(dock.calls).toEqual([read, read, disable])
})
