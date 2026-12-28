// @vitest-environment jsdom
/**
 * 设置页的费用说法只有一种（0.5.44）：桥接任务只用订阅额度，不扣官方余额。
 * Smart Flash 报 false、报 true、没报、没有会话、还没读完，说的都是同一句：不确认就不派单，所以这句始终成立。
 */
import { act, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BridgeView, PanelAction } from '../src/client/remote.ts'

const remote = vi.hoisted(() => ({
  request: vi.fn<
    (ctx: unknown, sessionId: string, command: unknown, stillWanted?: () => boolean, signal?: AbortSignal) => Promise<unknown>
  >(),
}))
vi.mock('../src/client/remote.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/client/remote.ts')>(),
  request: remote.request,
}))

type Entry = {
  apply(ctx: never): void
}
const entryModule: string = '../src/client/index.tsx'
const entry = await import(/* @vite-ignore */ entryModule) as Entry

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Registration = {
  def: { name: string; id: string; inject: (id: string) => Record<string, unknown> }
  Component: ComponentType<Record<string, unknown>>
}

const OLD_CLAUSE = 'Smart Flash 开启官方余额时，桥接任务也可能按量扣费。'
const CLAUSE = '桥接任务只用订阅额度，不扣官方余额。'
const PREFIX = '真实订阅 · 仅当前会话：连接默认只能查看。你勾选发送权限后，外部工具才能向这个会话发送真实任务，会消耗你已有的订阅额度；'
const SUFFIX = '勾选不代表替你批准工具调用或审批。'

function createHost() {
  const disposers: (() => void)[] = []
  const registered: Registration[] = []
  const ctx = {
    remote: { $host: { isLoopback: true } },
    effect(fn: () => () => void) { disposers.push(fn()) },
    slots: {
      inject(_name: string, factory: () => () => void) { disposers.push(factory()) },
      register(def: Registration['def'], Component: ComponentType<Record<string, unknown>>) {
        registered.push({ def, Component })
        return () => {}
      },
    },
    sessions: { subagentAddress: () => undefined },
  }
  entry.apply(ctx as never)
  const slot = (name: string) => {
    const found = registered.find(r => r.def.name === name)
    if (!found) throw new Error(`missing slot ${name}`)
    return found
  }
  return {
    slot,
    dispose: () => { for (const d of disposers.splice(0).reverse()) d() },
  }
}

function makeView(route?: BridgeView['route']): BridgeView {
  return {
    sessionId: 'settings-104-sess',
    simulation: false,
    available: true,
    busy: false,
    model: 'flash-1214',
    provider: 'smart-flash-live',
    enabled: true,
    alias: 'desk-104',
    connected: true,
    allowSend: true,
    jobs: [],
    ...(route === undefined ? {} : { route }),
  }
}

let container: HTMLDivElement
let root: Root
let teardown: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('__BRIDGE_CSS__', '')
  remote.request.mockReset()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  teardown?.()
  teardown = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function flush(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
}

async function mountSettingsWithView(viewResult: BridgeView | Promise<BridgeView> | null) {
  const h = createHost()
  teardown = h.dispose
  const dockSlot = h.slot('conversation.input.right')
  const settingsSlot = h.slot('settings.section')
  const DockComp = dockSlot.Component
  const SettingsComp = settingsSlot.Component

  if (viewResult === null) {
    // 仅渲染设置页（无活跃会话 dock，view 为 null）
    await act(async () => {
      root.render(<SettingsComp {...settingsSlot.def.inject('')} />)
    })
    await flush()
    return container.querySelector('[data-hb="settings-section"]')!
  }

  remote.request.mockImplementation(async (_ctx, _sid, command) => {
    expect((command as PanelAction).kind).toBe('read')
    return await viewResult
  })

  await act(async () => {
    root.render(
      <>
        <DockComp {...dockSlot.def.inject('settings-104-sess')} />
        <SettingsComp {...settingsSlot.def.inject('')} />
      </>,
    )
  })
  await flush()
  return container.querySelector('[data-hb="settings-section"]')!
}

const saysOnce = (section: Element, label = '') => {
  expect(section.textContent ?? '', label).toContain(`${PREFIX}${CLAUSE}${SUFFIX}`)
  expect(section.textContent ?? '', label).not.toContain(OLD_CLAUSE)
}

describe('设置页 · 费用说法只有一种', () => {
  it('Smart Flash 报 false、报 true、没报或没有线路时，说的是同一句', async () => {
    for (const route of [
      { simulation: false, protocol: 1 as const, mode: 'auto', officialBalanceServesT3: false, meters: {} },
      { simulation: false, protocol: 1 as const, mode: 'auto', officialBalanceServesT3: true, meters: {} },
      { simulation: false, protocol: 1 as const, mode: 'auto', meters: {} },
      undefined,
    ]) {
      saysOnce(await mountSettingsWithView(makeView(route)), JSON.stringify(route))
      await act(async () => { root.render(<></>) })
      teardown?.()
      teardown = undefined
    }
  })

  it('没有会话、或状态还没读完时，也是同一句，读完不变', async () => {
    saysOnce(await mountSettingsWithView(null))
    await act(async () => { root.render(<></>) })
    teardown?.()
    teardown = undefined

    // 有 dock 但 read 仍在飞行中（view 尚未返回）
    const pending = Promise.withResolvers<BridgeView>()
    const loading = await mountSettingsWithView(pending.promise)
    saysOnce(loading)
    await act(async () => {
      pending.resolve(makeView({
        simulation: false,
        protocol: 1,
        mode: 'auto',
        officialBalanceServesT3: false,
        meters: {},
      }))
      await vi.advanceTimersByTimeAsync(0)
    })
    saysOnce(loading)
  })
})
