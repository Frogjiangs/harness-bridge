// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  buttonNamed, enabledLiveView, fieldLabelled, hasButton, mountRealDock,
  press, settleMicrotasks, typeNative,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

it.each([
  { name: '自动连接只读，手动配对可发单', remembered: 'read', allowSend: true, manual: 'write', success: true },
  { name: '自动连接可发单，手动配对只读', remembered: 'write', allowSend: false, manual: 'read', success: true },
  { name: '仅自动连接可发单，手动连接未建立', remembered: 'write', allowSend: true, manual: 'off', success: false },
  { name: '自动连接可发单，手动申请发单却只返回只读', remembered: 'write', allowSend: true, manual: 'read', success: false },
] as const)('$name，按本次手动权限反馈，重复点击只确认一次', async ({ remembered, allowSend, manual, success }) => {
  vi.useFakeTimers()
  const sessionId = 'manual-pairing-079'
  const pending = { id: 'pair-079', code: '482913' }
  const write = remembered === 'write'
  const remember = {
    grant: { sessionId, isCurrentSession: true, write },
    hasCompletedJob: true, eligible: true, needsRememberedArg: false,
  }
  // 沿用 pair-refresh 的模拟线路，允许 jsdom 原生输入。自动连接在线时总体权限取自它。
  const base = enabledLiveView({
    sessionId, simulation: true, provider: 'smart-flash',
    connected: true, remembered: true, allowSend: write, remember,
  })
  const reply = Promise.withResolvers<void>()
  const dock = await mountRealDock({
    sessionId,
    async respond(_sessionId, action) {
      if (action.kind === 'read') {
        return { ok: true, value: { ...base, pending, sessionLinks: { manual: 'off', remembered } } }
      }
      await reply.promise
      return { ok: true, value: {
        ...base, sessionLinks: { manual, remembered },
        remember: { ...remember, needsRememberedArg: manual !== 'off' },
      } }
    },
  })
  onTestFinished(async () => {
    await dock.dispose()
    reply.resolve()
  })

  await dock.openModal()
  const panel = dock.dialog()
  await typeNative(fieldLabelled(panel, '工具显示的校验码'), pending.code)
  const checkbox = fieldLabelled(panel, '允许这个工具发送和取消任务')
  expect(checkbox.checked).toBe(false)
  if (allowSend) await press(checkbox)
  const confirm = buttonNamed(panel, '确认配对')
  expect(confirm.disabled).toBe(false)
  await press(confirm)
  expect(confirm.disabled).toBe(true)
  await press(confirm)
  await act(async () => {
    reply.resolve()
    await settleMicrotasks()
  })

  expect(dock.calls).toEqual([
    { sessionId, action: { kind: 'read' } },
    { sessionId, action: { kind: 'pair', id: pending.id, accept: true, allowSend } },
  ])
  expect(hasButton(panel, '确认配对')).toBe(false)
  const notice = panel.querySelector('.hb-feedback .hb-notice')?.textContent
  if (success) {
    expect(notice).toContain('已确认配对')
    expect(notice).toMatch(allowSend ? /可发送|可发单/ : /仅可查看|只能查看|只读/)
    if (!allowSend && remembered === 'write') {
      expect(notice).toContain('手动配对')
      expect(notice).toMatch(/记住本机.*可发单/)
      expect(notice).not.toContain('T3 仅可查看')
    }
  } else {
    expect(notice).toContain('确认配对：')
  }
})
