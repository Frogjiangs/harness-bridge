// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { PanelAction } from '../src/client/remote.ts'
import {
  buttonNamed, enabledLiveView, hasButton, liveView, loadClientEntry, loadMergedClientCss,
  press, settleMicrotasks, textOf, type MountedDock,
} from './suites/first-run/harness.tsx'

type Slot = MountedDock['registrations'][number]
type Surface = 'dialog' | 'settings'
const sessionId = 'offline-first-retry-080'
const read = { id: sessionId, action: { kind: 'read' } }

// 30 秒只是观察时刻，不绑定界面采用的具体超时值。
async function waitForSample() {
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
}

async function openBlocked(surface: Surface, blocked: '$mount' | 'request') {
  const entry = await loadClientEntry()
  const slots = new Map<string, Pick<Slot, 'def' | 'Component'>>()
  const dispose: Array<() => void> = []
  const gate = Promise.withResolvers<void>()
  const fiber = {}
  let attempts = 0, mounts = 0, mounted = false
  const calls: Array<{ id: string; action: PanelAction }> = []
  const service = {
    async request(id: string, action: PanelAction) {
      calls.push({ id, action })
      if (id !== sessionId || action.kind !== 'read') throw Error('只允许读取测试会话')
      if (blocked === 'request' && calls.length === 1) {
        await gate.promise
        return { ok: true, value: enabledLiveView({ sessionId, connected: true }) }
      }
      return { ok: true, value: liveView({ sessionId }) }
    },
  }
  const ctx = {
    // remote.ts 每次进入本机请求查一次 fiber。共用挂载时也能看见尚未发到服务的重试。
    get fiber() { attempts++; return fiber },
    remote: {
      $host: { isLoopback: true },
      async $mount() {
        mounts++
        if (blocked === '$mount') await gate.promise
        mounted = true
      },
    },
    get(key: string) { return key === 'remote.harnessBridge' && mounted ? service : undefined },
    sessions: { subagentAddress: () => undefined },
    effect(fn: () => () => void) { dispose.push(fn()) },
    slots: {
      inject(_name: string, factory: () => () => void) { dispose.push(factory()) },
      register(def: Slot['def'], Component: Slot['Component']) {
        slots.set(def.name, { def, Component })
        return () => slots.delete(def.name)
      },
    },
  }

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  onTestFinished(async () => {
    await act(async () => { root.unmount(); gate.resolve(); await settleMicrotasks() })
    host.remove()
    for (const clean of dispose.reverse()) clean()
    visibility.mockRestore()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })
  vi.stubGlobal('__BRIDGE_CSS__', loadMergedClientCss().css)
  entry.apply(ctx as never)
  const dock = slots.get('conversation.input.right')!
  const settings = slots.get('settings.section')!
  const dialog = surface === 'dialog'
  await act(async () => {
    root.render(<>
      <dock.Component {...dock.def.inject(sessionId)} />
      {!dialog && <settings.Component {...settings.def.inject('')} />}
    </>)
  })
  if (dialog) await press(host.querySelector<HTMLButtonElement>('button.hb-open')!)
  const scope = () => host.querySelector<HTMLElement>(dialog ? 'dialog.hb-modal[open]' : '[data-hb="settings-live"]')!
  const retry = () => {
    const button = buttonNamed(scope(), '重试')
    expect(button.disabled).toBe(false)
    expect(button.getAttribute('aria-disabled')).not.toBe('true')
    return button
  }
  const expectReads = (started: number, sent: number) => {
    expect(mounts, '同一会话只挂载一次').toBe(1)
    expect(attempts, '包括等待挂载的读取').toBe(started)
    expect(calls, '服务只能收到当前会话的只读请求').toEqual(Array(sent).fill(read))
  }
  const expectFresh = () => {
    const status = scope().querySelector(dialog ? '.hb-panel .hb-status .hb-chip' : '[data-hb="settings-status"]')
    expect(status && textOf(status)).toBe('未连接')
  }
  const release = async () => {
    await act(async () => { gate.resolve(); await settleMicrotasks() })
  }

  const sent = blocked === 'request' ? 1 : 0
  expectReads(1, sent)
  expect(hasButton(scope(), '重试')).toBe(false)
  await waitForSample()
  retry()
  await waitForSample()
  expectReads(1, sent)
  return { retry, release, expectReads, expectFresh }
}

describe.each(['dialog', 'settings'] as const)('%s 首屏读取超时', surface => {
  it('request 卡住不自行重发，点一次重试只读一次，旧回执不能覆盖新状态', async () => {
    const page = await openBlocked(surface, 'request')
    await press(page.retry())
    page.expectReads(2, 2)
    page.expectFresh()
    await page.release()
    page.expectFresh()
    await waitForSample()
    page.expectReads(2, 2)
    page.expectFresh()
  })

  it('$mount 卡住时重试共用原挂载，挂载完成后只发最新一次读取', async () => {
    const page = await openBlocked(surface, '$mount')
    await press(page.retry())
    page.expectReads(2, 0)
    await page.release()
    page.expectReads(2, 1)
    page.expectFresh()
    await waitForSample()
    page.expectReads(2, 1)
  })

  it('$mount 在超时后完成，没点重试就不补发过期的读取', async () => {
    const page = await openBlocked(surface, '$mount')
    await page.release()
    page.expectReads(1, 0)
    await press(page.retry())
    page.expectReads(2, 1)
    page.expectFresh()
  })
})
