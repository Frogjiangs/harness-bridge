// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  buttonNamed, enabledLiveView, mountRealDock, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

const A = 'double-switch-a'
const closeParallel = { sessionId: A, action: { kind: 'parallel', enabled: false, max: 6 } }

it.each(['设置页', '桥接面板'])('先在%s关闭 A 的并行，保存未回时换入口再关，只提交一次且两边最终都关闭', async first => {
  vi.useFakeTimers()
  const pending = Promise.withResolvers<void>()
  let enabled = true
  const host = await mountRealDock({
    async respond(sessionId, action) {
      if (action.kind === 'parallel') {
        await pending.promise
        enabled = action.enabled
      } else if (action.kind !== 'read') throw Error('非预期操作 ' + action.kind)
      // 保存完成前，新打开的入口仍会读到开启状态。
      return { ok: true, value: enabledLiveView({
        sessionId, connected: true, remembered: true, allowSend: true,
        parallel: { enabled, max: 6, running: 0, queued: 0 },
      }) }
    },
  })
  onTestFinished(async () => {
    await host.dispose()
    pending.resolve()
  })

  const dock = host.registrations.find(r => r.def.name === 'conversation.input.right')!
  const settings = host.registrations.find(r => r.def.name === 'settings.section')!
  const showSettings = async (open: boolean) => {
    await act(async () => {
      host.root.render(<>
        <dock.Component {...dock.def.inject(A)} />
        {open && <settings.Component {...settings.def.inject('')} />}
      </>)
    })
  }
  const live = () => host.container.querySelector<HTMLElement>('[data-hb="settings-live"]')!
  const settingsSwitch = () => live().querySelector<HTMLInputElement>('input.hb-parallel-switch')
  const panelSwitch = async () => {
    const summary = [...host.dialog().querySelectorAll('summary')].find(el => textOf(el) === '连接与授权')
    if (summary && !summary.closest('details')!.open) {
      await press(summary)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    }
    return host.dialog().querySelector<HTMLInputElement>('input.hb-parallel-switch')
  }
  const writes = () => host.calls.filter(call => call.action.kind !== 'read')
  const settingsFirst = first === '设置页'
  await showSettings(settingsFirst)
  if (!settingsFirst) await host.openModal()
  const initial = settingsFirst ? settingsSwitch() : await panelSwitch()
  expect(initial?.checked).toBe(true)
  await press(initial!)
  expect(writes()).toEqual([closeParallel])

  if (settingsFirst) {
    await press(buttonNamed(live(), '打开桥接面板'))
    expect(host.dialog().open).toBe(true)
  } else {
    await press(buttonNamed(host.dialog(), '关闭面板'))
    await showSettings(true)
  }
  // 另一处可能已经同步、暂时锁住或在等回执。只对仍显示开启的开关再点关闭。
  const other = settingsFirst ? await panelSwitch() : settingsSwitch()
  if (other?.checked) await press(other)
  expect(writes()).toEqual([closeParallel])

  await act(async () => { pending.resolve(); await settleMicrotasks() })
  await act(async () => { await vi.advanceTimersByTimeAsync(host.entry.BRIDGE_POLL_MS) })
  if (settingsFirst) {
    expect((await panelSwitch())?.checked).toBe(false)
    await press(buttonNamed(host.dialog(), '关闭面板'))
    expect(settingsSwitch()?.checked).toBe(false)
  } else {
    expect(settingsSwitch()?.checked).toBe(false)
    await press(buttonNamed(live(), '打开桥接面板'))
    expect((await panelSwitch())?.checked).toBe(false)
  }
  expect(writes()).toEqual([closeParallel])
})
