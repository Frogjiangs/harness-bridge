// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, fieldLabelled, hasButton, liveView, mountRealDock,
  openManage, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

it.each([
  ['撤销本机授权', '成功'],
  ['撤销本机授权', '失败'],
  ['取消任务', '成功'],
  ['取消任务', '失败'],
])('确认%s后写请求未返回，旧刷新先%s仍须保持写入忙锁', async (operation, outcome) => {
  vi.useFakeTimers()
  const cancel = operation === '取消任务'
  const id = 'SF-run-077'
  const initial = cancel ? enabledLiveView({
    connected: true, allowSend: true,
    remember: { hasCompletedJob: true, eligible: true, needsRememberedArg: false },
    jobs: [{ id, state: 'running', updatedAt: T0 }],
  }) : enabledLiveView({ remembered: true, allowSend: true })
  const { sessionId } = initial
  const read = { sessionId, action: { kind: 'read' } }
  const write = { sessionId, action: cancel ? { kind: 'cancel', id } : { kind: 'disconnect' } }
  const oldRead = Promise.withResolvers<void>()
  const pendingWrite = Promise.withResolvers<void>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId,
    async respond(_sessionId, action) {
      if (action.kind === 'read') {
        if (++reads === 1) return { ok: true, value: initial }
        await oldRead.promise
        if (outcome === '失败') return { ok: false, error: new Error('CLOSED') }
        return { ok: true, value: { ...initial, jobs: [{ id: 'SF-old-077', state: 'running', updatedAt: T0 }] } }
      }
      if (action.kind !== write.action.kind) throw new Error('非预期操作 ' + action.kind)
      await pendingWrite.promise
      return { ok: true, value: cancel
        ? { ...initial, jobs: [{ id, state: 'cancelling', updatedAt: T0 + 100 }] }
        : liveView({ remembered: false }) }
    },
  })
  onTestFinished(() => dock.dispose())
  const button = (name: string) => buttonNamed(dock.dialog(), name)
  const busy = () => dock.dialog().querySelector('[data-hb="panel"]')?.getAttribute('aria-busy')
  const confirm = cancel ? '确认取消' : '确认撤销'
  const pending = cancel ? '正在发送取消请求…' : '正在撤销本机授权…'
  const done = cancel ? '运行时已收到取消请求，正在停止…' : '已撤销本机授权并断开连接'
  const expectWriting = () => {
    expect(dock.calls).toEqual([read, read, write])
    expect(busy()).toBe('true')
    expect(button('刷新状态').disabled).toBe(true)
    if (cancel) expect(button('确认记住这台电脑').disabled).toBe(true)
    expect(textOf(dock.dialog())).toContain(pending)
    expect(textOf(dock.dialog())).not.toContain(done)
    expect(textOf(dock.dialog())).not.toContain('刷新失败')
    expect(textOf(dock.dialog())).not.toContain('SF-old-077')
  }

  try {
    await dock.openModal()
    await openManage(dock.dialog())
    if (cancel) {
      await press(button('记住这台电脑'))
      const allowSend = fieldLabelled(dock.dialog(), '可发单')
      await press(allowSend)
      expect(allowSend.checked).toBe(true)
      expect(button('确认记住这台电脑').disabled).toBe(false)
    }
    await press(button('刷新状态'))
    expect(dock.calls).toEqual([read, read])
    expect(button(operation).disabled).toBe(false)
    await press(button(operation))
    expect(dock.calls).toEqual([read, read])
    await press(button(confirm))
    expectWriting()

    // 只放行旧刷新。写请求仍挂起时，重新从当前面板找按钮并尝试操作。
    await act(async () => {
      oldRead.resolve()
      await settleMicrotasks()
    })
    expectWriting()
    const repeat = button(cancel ? '正在发送取消…' : '正在撤销…')
    expect(repeat.disabled).toBe(true)
    await press(repeat)
    expect(hasButton(dock.dialog(), confirm)).toBe(false)
    if (cancel) {
      expect(button('断开连接').disabled).toBe(true)
      await press(button('断开连接'))
      await press(button('确认记住这台电脑'))
    }
    expectWriting()

    await act(async () => {
      pendingWrite.resolve()
      await settleMicrotasks()
    })
    expect(dock.calls).toEqual([read, read, write])
    expect(busy()).toBe('false')
    expect(button('刷新状态').disabled).toBe(false)
    expect(textOf(dock.dialog())).toContain(done)
    expect(textOf(dock.dialog())).not.toContain(pending)
    expect(textOf(dock.dialog())).not.toContain('刷新失败')
    if (cancel) expect(button('确认记住这台电脑').disabled).toBe(false)
  } finally {
    await act(async () => {
      oldRead.resolve()
      pendingWrite.resolve()
      await settleMicrotasks()
    })
  }
})
