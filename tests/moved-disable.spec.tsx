// @vitest-environment jsdom
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, kvValue, liveView, mountRealDock, openManage, press, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

const A = 'session-A-081'
const B = 'session-B-081'
const snippet = JSON.stringify({ mcpServers: { 'dsh-bridge': { command: 'node', args: ['dsh-bridge.mjs', '--remembered'] } } })
const current = {
  hasCompletedJob: true, eligible: true, needsRememberedArg: true, t3ConfigSnippet: snippet,
  grant: { sessionId: A, isCurrentSession: true, write: false, rememberedAt: T0 },
}
const other = {
  ...current,
  grant: { sessionId: B, isCurrentSession: false, write: false, rememberedAt: T0 + 1000 },
}

it('A 打开停用确认后授权移到 B，按回执告知 A 已停用，不误报本机授权已撤销', async () => {
  vi.useFakeTimers()
  let state = enabledLiveView({
    sessionId: A, connected: true, remembered: true, remember: current, rememberVersion: 1,
    sessionLinks: { manual: 'read', remembered: 'off' },
  })
  const dock = await mountRealDock({
    sessionId: A,
    async respond(_sessionId, action) {
      if (action.kind === 'disable') {
        state = liveView({ sessionId: A, remember: state.remember, rememberVersion: state.rememberVersion })
      } else if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      return { ok: true, value: state }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  await openManage(dialog)
  expect(kvValue(dialog, '已记住会话')).toBe('当前会话')
  await press(buttonNamed(dialog, '停用并撤销全部授权'))
  const confirm = buttonNamed(dialog, '确认停用')
  expect(dock.calls.filter(call => call.action.kind !== 'read')).toEqual([])

  // 另一面板换绑，A 的手动连接仍在。这里不刷新，A 从停用回执才得知变更。
  state = { ...state, remembered: false, remember: other, rememberVersion: 2 }
  await press(confirm)
  expect(dock.calls.filter(call => call.action.kind !== 'read')).toEqual([{ sessionId: A, action: { kind: 'disable' } }])
  const feedback = textOf(dialog.querySelector('.hb-feedback')!)
  expect(feedback).toContain('已停用')
  expect(feedback).toMatch(/(?:本|当前|这个|此|该)会话|这里/)
  expect(feedback).not.toMatch(/(?:并|已|同时)撤销了?(?:本机授权|记住本机)|授权已被?撤销/)
  expect(textOf(dialog)).toContain(B)
})

it('旧宿主对 A 和 B 都给出配置片段时，A 只在记住自己时显示 T3 配置指引', async () => {
  vi.useFakeTimers()
  // 旧宿主没有 sessionLinks 和 rememberVersion，手动配对不随记住本机的归属变化。
  let state = enabledLiveView({ sessionId: A, connected: true, remembered: true, remember: current })
  const dock = await mountRealDock({
    sessionId: A,
    async respond(_sessionId, action) {
      if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      return { ok: true, value: state }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  await openManage(dialog)
  expect(dialog.querySelector('[data-hb-t3-snippet]')?.textContent).toBe(snippet)

  state = { ...state, remembered: false, remember: other }
  await press(buttonNamed(dialog, '刷新状态'))
  await openManage(dialog)
  expect(kvValue(dialog, '已记住会话')).toBe(B)
  expect(textOf(dialog)).not.toMatch(/--remembered|改好 T3 的 MCP 设置/)
  expect(dialog.querySelector('[data-hb-t3-snippet]')).toBeNull()
  expect(dock.calls.filter(call => call.action.kind !== 'read')).toEqual([])
})
