// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  buttonNamed, enabledLiveView, fieldLabelled, mountRealDock, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

const parallel = 'T3 可以同时派多笔'
const folders = 'T3 可以自己选文件夹'
const max = 6

describe.each([
  { label: parallel, other: folders, action: { kind: 'parallel', enabled: false, max },
    done: '已关闭同时派多笔。在跑的会做完，不再新建会话。' },
  { label: folders, other: parallel, action: { kind: 'folders', enabled: false },
    done: '已关闭：T3 不能再自己选文件夹，正在那些文件夹里跑的已叫停。' },
])('连接与授权 · $label', ({ label, other, action, done }) => {
  async function open(initiallyOn: boolean, accepted = true) {
    vi.useFakeTimers()
    const view = (on: boolean) => enabledLiveView({
      connected: true, remembered: true, allowSend: true,
      parallel: {
        enabled: label === parallel ? on : true, folders: label === folders ? on : true,
        max, effective: max, available: true, running: 0, queued: 0,
      },
    })
    const initial = view(initiallyOn)
    const { sessionId } = initial
    const refresh = Promise.withResolvers<void>()
    const write = Promise.withResolvers<void>()
    let reads = 0
    const dock = await mountRealDock({
      sessionId,
      async respond(_sessionId, request) {
        if (request.kind === 'read') {
          if (++reads > 1) await refresh.promise
          return { ok: true, value: initial }
        }
        if (request.kind !== action.kind) throw new Error('非预期操作 ' + request.kind)
        await write.promise
        return { ok: true, value: accepted ? view(false) : initial }
      },
    })
    onTestFinished(async () => {
      await dock.dispose()
      refresh.resolve()
      write.resolve()
    })
    await dock.openModal()
    const dialog = dock.dialog()
    const summary = [...dialog.querySelectorAll('summary')].find(el => textOf(el) === '连接与授权')!
    await press(summary)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    const details = summary.closest('details')!
    expect(details.open).toBe(true)
    const toggle = () => fieldLabelled(details, label)
    const sibling = () => fieldLabelled(details, other)
    const limit = () => details.querySelector<HTMLSelectElement>('select[aria-label="最多几个工作会话"]')!
    const retry = () => buttonNamed(dialog, '刷新状态')
    const read = { sessionId, action: { kind: 'read' } }
    const expectOnce = () => expect(dock.calls).toEqual([read, read, { sessionId, action }])

    expect(toggle().checked).toBe(initiallyOn)
    expect(toggle().disabled).toBe(false)
    expect(limit().disabled).toBe(!initiallyOn && label === parallel)
    await press(retry())
    expect(retry().getAttribute('aria-busy')).toBe('true')
    await press(retry())
    expect(dock.calls).toEqual([read, read])
    expect(limit().disabled).toBe(true)
    expect(limit().value).toBe(String(max))
    return { dock, dialog, toggle, sibling, limit, retry, expectOnce, read, refresh, write }
  }

  it('手动刷新未返回时不能打开，刷新完成后恢复可用', async () => {
    const { dock, toggle, read, refresh } = await open(false)
    expect(toggle().disabled).toBe(true)
    await press(toggle())
    expect(toggle().checked).toBe(false)
    await act(async () => { refresh.resolve(); await settleMicrotasks() })
    expect(toggle().disabled).toBe(false)
    expect(toggle().checked).toBe(false)
    expect(dock.calls).toEqual([read, read])
  })

  it.each(['关闭先返回', '旧刷新先返回'])('手动刷新未返回时能关且只发一次，%s', async order => {
    const { dialog, toggle, sibling, limit, retry, expectOnce, refresh, write } = await open(true)
    const expectSaving = async () => {
      expect(toggle().disabled || toggle().getAttribute('aria-disabled') === 'true').toBe(true)
      expect(sibling().disabled).toBe(true)
      expect(limit().disabled).toBe(true)
      expect(retry().disabled).toBe(true)
      await press(toggle())
      await press(sibling())
      expectOnce()
      expect(toggle().checked).toBe(false)
      expect(textOf(dialog)).toContain('正在保存…')
      expect(textOf(dialog)).not.toContain(done)
    }
    const expectClosed = () => {
      expectOnce()
      expect(toggle().checked).toBe(false)
      expect(sibling().checked).toBe(true)
      expect(limit().value).toBe(String(max))
      expect(limit().disabled).toBe(label === parallel)
      expect(retry().disabled).toBe(false)
      expect(textOf(dialog.querySelector('.hb-feedback')!)).toContain(done)
      expect(textOf(dialog)).not.toContain('正在保存…')
    }

    expect(toggle().disabled).toBe(false)
    await press(toggle())
    await expectSaving()
    if (order === '旧刷新先返回') {
      await act(async () => { refresh.resolve(); await settleMicrotasks() })
      await expectSaving()
    }
    await act(async () => { write.resolve(); await settleMicrotasks() })
    expectClosed()
    if (order === '关闭先返回') {
      await act(async () => { refresh.resolve(); await settleMicrotasks() })
      expectClosed()
    }
  })

  it('宿主未确认关闭时恢复开关并提示没改成', async () => {
    const { dialog, toggle, expectOnce, refresh, write } = await open(true, false)
    await press(toggle())
    await act(async () => { write.resolve(); await settleMicrotasks() })
    await act(async () => { refresh.resolve(); await settleMicrotasks() })
    expectOnce()
    expect(toggle().checked).toBe(true)
    expect(toggle().disabled).toBe(false)
    expect(textOf(toggle().closest('[role="group"]')!.querySelector('[role="alert"]')!)).toContain('没改成')
    expect(textOf(dialog)).not.toContain(done)
  })
})
