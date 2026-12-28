// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  enabledLiveView, mountRealDock, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

const A = 'slow-save-a'
const B = 'slow-save-b'
const save = (max: number) => ({ sessionId: A, action: { kind: 'parallel', enabled: true, max } })

async function choose(menu: HTMLSelectElement, max: number) {
  expect(menu.matches(':enabled')).toBe(true)
  await act(async () => {
    menu.value = String(max)
    menu.dispatchEvent(new Event('change', { bubbles: true }))
    await settleMicrotasks()
  })
}

it.each(['留在设置页', '切出设置再回来', '会话 A → B → A'])(
  '保存 A 的并行上限后%s，超时只读、不重复保存，迟到回执后能再改 A',
  async route => {
    vi.useFakeTimers()
    const pending = Promise.withResolvers<void>()
    let saved = 2
    const host = await mountRealDock({
      async respond(sessionId, action) {
        if (sessionId === A && action.kind === 'parallel') {
          if (action.max === 4) await pending.promise
          saved = action.max
        } else if (action.kind !== 'read') throw Error('非预期操作 ' + action.kind)
        // 在保存真正完成前，重新进设置和手动查询读到的仍是原上限。
        return { ok: true, value: enabledLiveView({
          sessionId, connected: true, remembered: true, allowSend: true,
          parallel: { enabled: true, max: sessionId === A ? saved : 6, running: 0, queued: 0 },
        }) }
      },
    })
    onTestFinished(async () => {
      await host.dispose()
      pending.resolve()
    })
    const dock = host.registrations.find(r => r.def.name === 'conversation.input.right')!
    const settings = host.registrations.find(r => r.def.name === 'settings.section')!
    const show = async (sessionId: string, open = true) => {
      await act(async () => {
        host.root.render(<>
          <dock.Component {...dock.def.inject(sessionId)} />
          {open && <settings.Component {...settings.def.inject('')} />}
        </>)
      })
    }
    const live = () => host.container.querySelector<HTMLElement>('[data-hb="settings-live"]')!
    const limit = () => live().querySelector<HTMLSelectElement>('select[aria-label="最多几个工作会话"]')
    const writes = () => host.calls.filter(call => call.action.kind !== 'read')
    const tryAgain = async () => {
      const menu = limit()
      if (menu?.matches(':enabled') && menu.value !== '4') await choose(menu, 4)
      expect(writes()).toEqual([save(4)])
    }

    await show(A)
    expect(limit()?.value).toBe('2')
    await choose(limit()!, 4)
    expect(writes()).toEqual([save(4)])
    if (route === '切出设置再回来') {
      await show(A, false)
      expect(live()).toBeNull()
      await show(A)
    } else if (route === '会话 A → B → A') {
      await show(B)
      expect(limit()?.value).toBe('6')
      await show(A)
    }
    await tryAgain()

    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    await tryAgain()
    // 超时后可以复用原刷新按钮，也可以另给一个查询按钮。
    const buttons = [...live().querySelectorAll<HTMLButtonElement>('button:enabled:not([aria-disabled="true"])')]
      .filter(button => textOf(button) !== '打开桥接面板')
    const query = buttons.find(button => textOf(button) !== '刷新状态') ?? buttons[0]
    expect(query).toBeDefined()
    const before = host.calls.length
    await press(query)
    expect(host.calls.slice(before)).toEqual([{ sessionId: A, action: { kind: 'read' } }])
    await tryAgain()

    await act(async () => { pending.resolve(); await settleMicrotasks() })
    expect(writes()).toEqual([save(4)])
    await choose(limit()!, 8)
    expect(writes()).toEqual([save(4), save(8)])
    expect(limit()?.value).toBe('8')
  },
)
