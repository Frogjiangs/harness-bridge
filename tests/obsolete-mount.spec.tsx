// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { PanelAction } from '../src/client/remote.ts'
import {
  buttonNamed, enabledLiveView, liveView, loadClientEntry, loadMergedClientCss,
  press, settleMicrotasks, textOf, type MountedDock,
} from './suites/first-run/harness.tsx'

type Slot = MountedDock['registrations'][number]
type Surface = 'dialog' | 'settings'
const A = 'obsolete-mount-a'
const B = 'obsolete-mount-b'

async function pendingMount(first: Surface) {
  const entry = await loadClientEntry()
  const slots = new Map<string, Pick<Slot, 'def' | 'Component'>>()
  const dispose: Array<() => void> = []
  const gate = Promise.withResolvers<void>()
  const fiber = {}
  let attempts = 0, mounts = 0, mounted = false
  const calls: MountedDock['calls'] = []
  const service = {
    async request(sessionId: string, action: PanelAction) {
      calls.push({ sessionId, action })
      if ((sessionId !== A && sessionId !== B) || action.kind !== 'read') throw Error('只允许读取测试会话')
      const value = sessionId === A ? liveView({ sessionId }) : enabledLiveView({ sessionId, connected: true })
      return { ok: true, value }
    },
  }
  const ctx = {
    // 和 first-retry 一样，观察进入 remote.ts 的读取，确认两个页面都已在等同一次挂载。
    get fiber() { attempts++; return fiber },
    remote: {
      $host: { isLoopback: true },
      async $mount() {
        mounts++
        await gate.promise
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
  const render = async (sessionId: string, showSettings: boolean) => {
    await act(async () => {
      root.render(<>
        <dock.Component {...dock.def.inject(sessionId)} />
        {showSettings && <settings.Component {...settings.def.inject('')} />}
      </>)
    })
  }
  const scope = (surface: Surface) => host.querySelector<HTMLElement>(
    surface === 'dialog' ? 'dialog.hb-modal[open]' : '[data-hb="settings-live"]',
  )
  const open = async (surface: Surface) => {
    if (surface === 'dialog') await press(host.querySelector<HTMLButtonElement>('button.hb-open')!)
    else await render(A, true)
    expect(scope(surface)).not.toBeNull()
  }
  const close = async (surface: Surface) => {
    if (surface === 'dialog') await press(buttonNamed(scope(surface)!, '关闭面板'))
    else await render(A, false)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(scope(surface)).toBeNull()
  }
  const waiting = (started: number) => {
    expect(attempts).toBe(started)
    expect(mounts).toBe(1)
    expect(calls).toEqual([])
  }
  const release = async (remaining?: Surface, sessionId = A) => {
    await act(async () => { gate.resolve(); await settleMicrotasks() })
    expect(mounted).toBe(true)
    expect(mounts).toBe(1)
    expect(calls).toEqual(remaining ? [{ sessionId, action: { kind: 'read' } }] : [])
    if (!remaining) return
    const status = scope(remaining)?.querySelector(
      remaining === 'dialog' ? '.hb-panel .hb-status .hb-chip' : '[data-hb="settings-status"]',
    )
    expect(status && textOf(status)).toBe(sessionId === A ? '未连接' : '已连接 · 只能查看')
  }
  await render(A, false)
  await open(first)
  waiting(1)
  return { render, scope, open, close, waiting, release }
}

describe.each(['dialog', 'settings'] as const)('%s 首次读取还在等 $mount', surface => {
  it('主动关闭后挂载成功，服务收不到已关闭页面的读取', async () => {
    const page = await pendingMount(surface)
    await page.close(surface)
    await page.release()
    expect(page.scope(surface)).toBeNull()
  })

  it('关闭又重开同一会话，共用原挂载，只发新一次读取', async () => {
    const page = await pendingMount(surface)
    await page.close(surface)
    await page.open(surface)
    page.waiting(2)
    await page.release(surface)
  })

  it('与另一页面一起等挂载，关闭发起挂载的页面后，另一页仍能读取和显示结果', async () => {
    const other = surface === 'dialog' ? 'settings' : 'dialog'
    const page = await pendingMount(surface)
    await page.open(other)
    page.waiting(2)
    await page.close(surface)
    await page.release(other)
    expect(page.scope(surface)).toBeNull()
  })

  it('从 A 切到 B，挂载完成后只读取 B 并显示 B 的状态', async () => {
    const page = await pendingMount(surface)
    // 设置页保留在原位，弹层随旧输入栏卸载，用户在新输入栏再次打开。
    await page.render(B, surface === 'settings')
    if (surface === 'dialog') {
      expect(page.scope('dialog')).toBeNull()
      await page.open('dialog')
    }
    page.waiting(2)
    await page.release(surface, B)
  })
})
