// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  buttonNamed, enabledLiveView, liveView, mountRealDock, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

it('手动刷新未返回时仍能撤销本机授权，旧读数迟到不会恢复授权或重发撤销', async () => {
  vi.useFakeTimers()
  let state = enabledLiveView({ remembered: true, allowSend: true })
  let holdNextRead = false
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const dock = await mountRealDock({
    sessionId: state.sessionId,
    async respond(_sessionId, action) {
      if (action.kind === 'disconnect') state = liveView({ remembered: false })
      const snapshot = state
      if (action.kind === 'read' && holdNextRead) {
        holdNextRead = false
        await pending
      }
      return { ok: true, value: snapshot }
    },
  })
  onTestFinished(() => dock.dispose())
  const actions = () => dock.calls.map(({ action }) => action.kind)
  const label = () => dock.trigger().querySelector('.hb-open-text')?.textContent

  try {
    await dock.openModal()
    expect(label()).toBe('桥接 · 已记住本机')
    holdNextRead = true
    await press(buttonNamed(dock.dialog(), '刷新状态'))
    expect(actions()).toEqual(['read', 'read'])

    await press(buttonNamed(dock.dialog(), '管理连接'))
    const revoke = buttonNamed(dock.dialog(), '撤销本机授权')
    await press(revoke)
    expect(revoke.disabled, '手动刷新期间「撤销本机授权」被禁用').toBe(false)
    expect(actions(), '二次确认前不应发送撤销').toEqual(['read', 'read'])
    await press(buttonNamed(dock.dialog(), '确认撤销'))
    expect(actions(), '确认后应立即撤销，无需等待刷新返回').toEqual(['read', 'read', 'disconnect'])
    expect(textOf(dock.dialog())).toContain('已撤销本机授权并断开连接')
    expect(label()).toBe('桥接')
  } finally {
    await act(async () => {
      release()
      await settleMicrotasks()
    })
  }

  expect(label()).toBe('桥接')
  expect(textOf(dock.dialog())).not.toContain('已记住本机 · 仅当前会话')
  expect(actions()).toEqual(['read', 'read', 'disconnect'])
})
