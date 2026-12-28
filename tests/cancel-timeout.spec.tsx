// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, hasButton, mountRealDock, press, settleMicrotasks, textOf,
  type RemoteResponder,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

it.each(['成功', '失败'])('手动刷新 15 秒超时后仍能取消原任务一次，旧刷新迟到%s也不覆盖已取消结果', async outcome => {
  vi.useFakeTimers({ now: T0 })
  const id = 'SF-run-080'
  const view = (state: 'running' | 'cancelling' | 'cancelled') => enabledLiveView({
    connected: true, allowSend: true,
    jobs: [{ id, state, updatedAt: Date.now() }],
  })
  const running = view('running')
  const { sessionId } = running
  const oldRead = Promise.withResolvers<Awaited<ReturnType<RemoteResponder>>>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId,
    async respond(_sessionId, action) {
      if (action.kind === 'cancel') return { ok: true, value: view('cancelling') }
      if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      if (++reads === 2) return oldRead.promise
      return { ok: true, value: reads === 1 ? running : view('cancelled') }
    },
  })
  onTestFinished(async () => {
    await dock.dispose()
    oldRead.resolve({ ok: true, value: running })
  })
  const button = (name: string) => buttonNamed(dock.dialog(), name)
  const label = () => dock.trigger().querySelector('.hb-open-text')?.textContent
  const read = { sessionId, action: { kind: 'read' } }
  const stop = { sessionId, action: { kind: 'cancel', id } }
  const expectStopped = () => {
    expect(dock.calls).toEqual([read, read, stop, read])
    expect(textOf(dock.dialog())).toContain(id)
    expect(textOf(dock.dialog())).toContain('已取消（运行时已确认）。')
    expect(textOf(dock.dialog())).not.toContain('刷新失败')
    expect(hasButton(dock.dialog(), '取消任务')).toBe(false)
    expect(hasButton(dock.dialog(), '重新发送取消')).toBe(false)
    expect(label()).toBe('桥接 · 已连接')
  }

  await dock.openModal()
  expect(textOf(dock.dialog())).toContain(id)
  expect(textOf(dock.dialog())).toContain('运行中')
  expect(button('取消任务').disabled).toBe(false)
  await press(button('刷新状态'))
  await act(async () => { await vi.advanceTimersByTimeAsync(14_999) })
  expect(button('刷新状态').getAttribute('aria-busy')).toBe('true')
  expect(textOf(dock.dialog())).not.toContain('刷新失败')

  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(dock.calls).toEqual([read, read])
  expect(label()).toBe('桥接 · 状态未确认')
  expect(textOf(dock.dialog())).toContain('刷新失败')
  expect(button('刷新状态').getAttribute('aria-busy')).not.toBe('true')
  expect(button('取消任务').disabled).toBe(false)
  await press(button('取消任务'))
  expect(dock.calls).toEqual([read, read])
  const confirm = button('确认取消')
  await act(async () => {
    confirm.click()
    confirm.click()
    await settleMicrotasks()
  })
  expect(dock.calls).toEqual([read, read, stop])
  expect(textOf(dock.dialog())).toContain('运行时已收到取消请求，正在停止…')
  await press(button('刷新状态'))
  expectStopped()

  await act(async () => {
    oldRead.resolve(outcome === '成功' ? { ok: true, value: running } : { ok: false, error: new Error('CLOSED') })
    await settleMicrotasks()
  })
  expectStopped()
})
