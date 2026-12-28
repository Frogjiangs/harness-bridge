// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, hasButton, kvValue, mountRealDock, openManage, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

it.each([
  ['管理连接', '成功'],
  ['管理连接', '失败'],
  ['改权限', '成功'],
  ['换到当前会话', '成功'],
])('从「%s」手动刷新未回时仍可取消再撤销记住本机，旧刷新随后%s不改变撤销结果', async (start, outcome) => {
  vi.useFakeTimers()
  const sessionId = 'session-077'
  const current = start !== '换到当前会话'
  const remember = { hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false }
  const initial = enabledLiveView({
    sessionId, connected: current, remembered: current, allowSend: current, rememberVersion: 1,
    remember: {
      ...remember, needsRememberedArg: !current,
      grant: {
        sessionId: current ? sessionId : 'other-077', isCurrentSession: current, write: true, rememberedAt: T0,
      },
    },
  })
  const revoked = enabledLiveView({ sessionId, remember, rememberVersion: 2 })
  const oldRead = Promise.withResolvers<void>()
  const forget = Promise.withResolvers<void>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId,
    async respond(_sessionId, action) {
      if (action.kind === 'forgetDevice') {
        await forget.promise
        return { ok: true, value: revoked }
      }
      if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      if (++reads === 1) return { ok: true, value: initial }
      await oldRead.promise
      if (outcome === '失败') return { ok: false, error: new Error('CLOSED') }
      return { ok: true, value: initial }
    },
  })
  onTestFinished(() => dock.dispose())
  const button = (name: string) => buttonNamed(dock.dialog(), name)
  const read = { sessionId, action: { kind: 'read' } }
  const revoke = { sessionId, action: { kind: 'forgetDevice' } }
  const expectRevoked = () => {
    expect(dock.calls).toEqual([read, read, revoke])
    expect(textOf(dock.dialog())).toContain('已撤销记住本机')
    expect(textOf(dock.dialog())).toContain('已请求停止')
    expect(textOf(dock.dialog())).not.toContain('在跑的任务已停下')
    expect(textOf(dock.dialog())).not.toContain('刷新失败')
    expect(textOf(dock.trigger())).not.toContain('已记住本机')
    expect(dock.dialog().querySelector('[data-hb-remember-summary]')).toBeNull()
    expect(hasButton(dock.dialog(), '撤销记住本机')).toBe(false)
    expect(button('记住这台电脑').disabled).toBe(false)
  }

  try {
    await dock.openModal()
    await openManage(dock.dialog())
    expect(kvValue(dock.dialog(), '已记住会话')).toBe(current ? '当前会话' : 'other-077')
    if (current) expect(textOf(dock.trigger())).toContain('已记住本机')
    const confirm = current ? '确认更改记住权限' : '确认换到当前会话'
    if (start !== '管理连接') {
      await press(button(start))
      expect(button(confirm).disabled).toBe(false)
    }
    await press(button('刷新状态'))
    expect(button('刷新状态').getAttribute('aria-busy')).toBe('true')
    expect(dock.calls).toEqual([read, read])

    if (start !== '管理连接') {
      expect(button(confirm).disabled).toBe(true)
      await press(button(confirm))
      expect(button('取消').disabled).toBe(false)
      await press(button('取消'))
      expect(hasButton(dock.dialog(), confirm)).toBe(false)
      expect(dock.calls).toEqual([read, read])
    }

    expect(button('撤销记住本机').disabled).toBe(false)
    await press(button('撤销记住本机'))
    expect(textOf(dock.dialog())).toContain('通过这份授权')
    expect(document.activeElement).toBe(button('取消'))
    expect(button('确认撤销').disabled).toBe(false)
    expect(dock.calls).toEqual([read, read])
    await press(button('取消'))
    expect(hasButton(dock.dialog(), '确认撤销')).toBe(false)
    expect(dock.calls).toEqual([read, read])

    await press(button('撤销记住本机'))
    const confirmRevoke = button('确认撤销')
    expect(dock.calls).toEqual([read, read])
    await act(async () => {
      confirmRevoke.click()
      confirmRevoke.click()
      await settleMicrotasks()
    })
    expect(dock.calls).toEqual([read, read, revoke])
    expect(button('撤销记住本机').disabled).toBe(true)
    await act(async () => {
      forget.resolve()
      await settleMicrotasks()
    })
    expectRevoked()
  } finally {
    await act(async () => {
      forget.resolve()
      oldRead.resolve()
      await settleMicrotasks()
    })
  }
  expectRevoked()
})
