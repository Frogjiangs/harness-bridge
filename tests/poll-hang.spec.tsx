// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, liveView, mountRealDock, openManage, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => { vi.useRealTimers() })

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

async function hangSecondRead(source: string) {
  const initial = enabledLiveView()
  const oldRead = Promise.withResolvers<void>()
  let reads = 0
  const dock = await mountRealDock({
    sessionId: initial.sessionId,
    async respond(_sessionId, action) {
      if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      switch (++reads) {
        case 1: return { ok: true, value: initial }
        case 2:
          await oldRead.promise
          return { ok: true, value: initial }
        case 3: return { ok: true, value: enabledLiveView({ connected: true }) }
        default: return { ok: true, value: enabledLiveView({ remembered: true }) }
      }
    },
  })
  onTestFinished(async () => {
    await dock.dispose()
    oldRead.resolve()
  })
  const refresh = () => buttonNamed(dock.dialog(), '刷新状态')
  const label = () => dock.trigger().querySelector('.hb-open-text')?.textContent
  const read = { sessionId: initial.sessionId, action: { kind: 'read' } }
  const expectReads = (count: number) => expect(dock.calls).toEqual(Array(count).fill(read))
  const release = async () => {
    await act(async () => { oldRead.resolve(); await settleMicrotasks() })
  }
  await dock.openModal()
  expectReads(1)
  expect(label()).toBe('桥接 · 等待配对')
  if (source === '自动') await advance(dock.entry.BRIDGE_POLL_MS)
  else await press(refresh())
  expectReads(2)
  return { dock, expectReads, refresh, label, release }
}

it.each(['自动', '手动'])('%s刷新卡住后 30 秒内可重试，不积压轮询，手动核实后恢复自动刷新并忽略迟到的旧状态', async source => {
  const { dock, expectReads, refresh, label, release } = await hangSecondRead(source)
  await advance(30_000)
  expectReads(2)
  expect(label()).toBe('桥接 · 状态未确认')
  expect(refresh().disabled).toBe(false)
  expect(refresh().getAttribute('aria-disabled')).not.toBe('true')
  expect(refresh().getAttribute('aria-busy')).not.toBe('true')

  await advance(31_000)
  expectReads(2)
  await press(refresh())
  expectReads(3)
  expect(label()).toBe('桥接 · 已连接')
  expect(textOf(dock.dialog())).not.toContain('刷新失败')

  // 旧请求仍悬着，下一次自动刷新必须独立取得新状态。
  await advance(dock.entry.BRIDGE_POLL_MS)
  expectReads(4)
  expect(label()).toBe('桥接 · 已记住本机')
  await release()
  expectReads(4)
  expect(label()).toBe('桥接 · 已记住本机')
  expect(textOf(dock.dialog())).not.toContain('刷新失败')
  await advance(dock.entry.BRIDGE_POLL_MS)
  expectReads(5)
})

it('自动刷新卡住时关闭面板，跨过超时并收到旧回执也不再读写', async () => {
  const { dock, expectReads, release } = await hangSecondRead('自动')
  await press(buttonNamed(dock.dialog(), '关闭面板'))
  expect(dock.dialog().open).toBe(false)
  await advance(61_000)
  expectReads(2)
  await release()
  await advance(dock.entry.BRIDGE_POLL_MS)
  expectReads(2)
  expect(dock.dialog().open).toBe(false)
})

it('撤销授权超过 30 秒仍等原回执，不重发也不提前报失败', async () => {
  const initial = enabledLiveView({ remembered: true, allowSend: true })
  const write = Promise.withResolvers<void>()
  const dock = await mountRealDock({
    sessionId: initial.sessionId,
    async respond(_sessionId, action) {
      if (action.kind === 'read') return { ok: true, value: initial }
      if (action.kind !== 'disconnect') throw new Error('非预期操作 ' + action.kind)
      await write.promise
      return { ok: true, value: liveView({ remembered: false }) }
    },
  })
  onTestFinished(async () => {
    await dock.dispose()
    write.resolve()
  })
  const actions = () => dock.calls.map(({ action }) => action.kind)
  const button = (name: string) => buttonNamed(dock.dialog(), name)
  await dock.openModal()
  await openManage(dock.dialog())
  await press(button('撤销本机授权'))
  await press(button('确认撤销'))
  expect(actions()).toEqual(['read', 'disconnect'])

  for (const ms of [30_000, 31_000]) {
    await advance(ms)
    expect(actions()).toEqual(['read', 'disconnect'])
    expect(button('刷新状态').disabled).toBe(true)
    expect(textOf(dock.dialog())).toContain('正在撤销本机授权…')
    expect(textOf(dock.dialog())).not.toContain('撤销本机授权：')
    expect(textOf(dock.dialog())).not.toContain('已撤销本机授权并断开连接')
  }

  await act(async () => { write.resolve(); await settleMicrotasks() })
  expect(actions()).toEqual(['read', 'disconnect'])
  expect(textOf(dock.dialog())).toContain('已撤销本机授权并断开连接')
  expect(button('刷新状态').disabled).toBe(false)
})
