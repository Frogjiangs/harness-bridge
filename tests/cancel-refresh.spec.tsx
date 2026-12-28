// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, hasButton, mountRealDock, openManage, press, settleMicrotasks, textOf,
  type RemoteResponder,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

it.each(['成功', '失败'])('手动刷新未返回时可两步取消并刷新到已停止，旧刷新随后%s也不改变结果', async outcome => {
  vi.useFakeTimers()
  const id = 'SF-run-077'
  const view = (state: 'running' | 'cancelling' | 'cancelled', updatedAt: number) => enabledLiveView({
    connected: true, allowSend: true,
    remember: { hasCompletedJob: true, eligible: true, needsRememberedArg: false },
    jobs: [{ id, state, updatedAt }],
  })
  const running = view('running', T0)
  const oldRead = Promise.withResolvers<Awaited<ReturnType<RemoteResponder>>>()
  const cancel = Promise.withResolvers<void>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId: running.sessionId,
    async respond(_sessionId, action) {
      if (action.kind === 'cancel') {
        await cancel.promise
        return { ok: true, value: view('cancelling', T0 + 100) }
      }
      if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      reads++
      if (reads === 2) return oldRead.promise
      return { ok: true, value: reads === 1 ? running : view('cancelled', T0 + 200) }
    },
  })
  onTestFinished(() => dock.dispose())
  const button = (name: string) => buttonNamed(dock.dialog(), name)
  const read = { sessionId: running.sessionId, action: { kind: 'read' } }
  const stop = { sessionId: running.sessionId, action: { kind: 'cancel', id } }
  const expectStopped = () => {
    expect(dock.calls).toEqual([read, read, stop, read])
    expect(textOf(dock.dialog())).toContain('已取消（运行时已确认）。')
    expect(textOf(dock.dialog())).not.toContain('刷新失败')
    expect(hasButton(dock.dialog(), '重新发送取消')).toBe(false)
    expect(button('刷新状态').getAttribute('aria-busy')).not.toBe('true')
  }

  try {
    await dock.openModal()
    await openManage(dock.dialog())
    await press(button('记住这台电脑'))
    expect(button('确认记住这台电脑').disabled).toBe(false)

    await press(button('刷新状态'))
    expect(dock.calls).toEqual([read, read])
    expect(button('确认记住这台电脑').disabled).toBe(true)
    await press(button('确认记住这台电脑'))

    expect(button('取消任务').disabled).toBe(false)
    await press(button('取消任务'))
    expect(document.activeElement).toBe(button('保留任务'))
    expect(dock.calls).toEqual([read, read])
    const confirm = button('确认取消')
    await act(async () => {
      confirm.click()
      confirm.click()
      await settleMicrotasks()
    })
    expect(dock.calls).toEqual([read, read, stop])

    await act(async () => {
      cancel.resolve()
      await settleMicrotasks()
    })
    expect(textOf(dock.dialog())).toContain('运行时已收到取消请求，正在停止…')
    await press(button('刷新状态'))
    expectStopped()
  } finally {
    await act(async () => {
      cancel.resolve()
      oldRead.resolve(outcome === '成功' ? { ok: true, value: running } : { ok: false, error: new Error('CLOSED') })
      await settleMicrotasks()
    })
  }
  expectStopped()
})
