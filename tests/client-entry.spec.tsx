// @vitest-environment jsdom
import { act, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BridgeView, PanelAction } from '../src/client/remote.ts'

type PanelProps = { view: BridgeView; send: (a: PanelAction) => Promise<BridgeView>; close: () => void }

// The panel itself is built separately; the entry is tested against its contract.
const panel = vi.hoisted(() => ({ props: undefined as PanelProps | undefined }))
vi.mock('../src/client/BridgePanel.tsx', async (importOriginal) => {
  const { createElement } = await import('react')
  return {
    ...await importOriginal<typeof import('../src/client/BridgePanel.tsx')>(),
    BridgePanel: (props: PanelProps) => {
      panel.props = props
      return createElement('div', { 'data-testid': 'panel' }, `${props.view.sessionId}:${props.view.pending?.code ?? '-'}`)
    },
  }
})
const remote = vi.hoisted(() => ({ request: vi.fn<(ctx: unknown, sessionId: string, command: unknown, stillWanted?: () => boolean, signal?: AbortSignal) => Promise<unknown>>() }))
vi.mock('../src/client/remote.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/client/remote.ts')>(),
  request: remote.request,
}))

// The entry is type-checked by tsconfig.client.json. A literal import here would
// pull the client-side Context augmentations into the Host compilation, so the
// module is loaded by a computed specifier and described by its public surface.
type Entry = {
  name: string
  inject: string[]
  BRIDGE_POLL_MS: number
  apply(ctx: never): void
}
const entryModule: string = '../src/client/index.tsx'
const entry = await import(/* @vite-ignore */ entryModule) as Entry

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Registration = {
  def: { name: string; id: string; order?: number; label?: string; inject: (id: string) => object }
  Component: ComponentType<object>
  disposed: boolean
}

function host(subagents: ReadonlySet<string> = new Set()) {
  const disposers: (() => void)[] = []
  const registered: Registration[] = []
  const ctx = {
    effect(fn: () => () => void) { disposers.push(fn()) },
    slots: {
      inject(_name: string, factory: () => () => void) { disposers.push(factory()) },
      register(def: Registration['def'], Component: ComponentType<object>) {
        const registration = { def, Component, disposed: false }
        registered.push(registration)
        return () => { registration.disposed = true }
      },
    },
    sessions: { subagentAddress: (id: string) => subagents.has(id) ? { parent: 'root' } : undefined },
  }
  entry.apply(ctx as never)
  const slot = (name: string) => {
    const found = registered.find(r => r.def.name === name)
    if (found === undefined) throw new Error(`no ${name} registration`)
    return found
  }
  return { ctx, registered, slot, dispose: () => { for (const d of disposers.splice(0).reverse()) d() } }
}

function view(sessionId: string, patch: Partial<BridgeView> = {}): BridgeView {
  return {
    sessionId, available: true, busy: false, model: 'flash-1214', provider: 'smart-flash',
    enabled: false, alias: '', connected: false, allowSend: false, jobs: [], ...patch,
  }
}

let container: HTMLDivElement
let root: Root
let teardown: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('__BRIDGE_CSS__', '.hb-dock{display:flex}')
  remote.request.mockReset()
  panel.props = undefined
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

async function mountDock(sessionId: string, subagents?: ReadonlySet<string>) {
  const h = host(subagents)
  teardown = h.dispose
  const { def, Component } = h.slot('conversation.input.right')
  await act(async () => { root.render(<Component {...def.inject(sessionId)}/>) })
  await flush()
  return { h, def, Component }
}

const button = () => container.querySelector('button.hb-open') as HTMLButtonElement
const dialog = () => container.querySelector('dialog') as HTMLDialogElement
const reads = () => remote.request.mock.calls.filter(([, , command]) => (command as PanelAction).kind === 'read')

async function openDialog(): Promise<void> {
  await act(async () => { button().click() })
  await flush()
}

describe('Harness Bridge client entry', () => {
  it('installs its stylesheet and slots, and removes them when the plugin unloads', () => {
    const h = host()
    expect(entry.name).toBe('@personal/harness-bridge/client')
    expect(entry.inject).toEqual(['slots', 'remote', 'sessions'])
    const sheet = document.head.querySelector('style[data-harness-bridge]')
    expect(sheet?.textContent).toBe('.hb-dock{display:flex}')
    expect(h.registered.map(r => [r.def.name, r.def.id])).toEqual([
      ['conversation.input.right', 'harness-bridge'], ['settings.section', 'harness-bridge'],
    ])
    h.dispose()
    expect(document.head.querySelector('style[data-harness-bridge]')).toBeNull()
    expect(h.registered.every(r => r.disposed)).toBe(true)
  })

  it('explains the bridge in settings', async () => {
    const h = host()
    teardown = h.dispose
    const { def, Component } = h.slot('settings.section')
    expect(def.label).toContain('Harness Bridge')
    await act(async () => { root.render(<Component {...def.inject('')}/>) })
    expect(container.textContent).toContain('仅本机 DSH 所有者')
    expect(container.textContent).toContain('当前打开的会话')
    expect(container.textContent).toContain('已记住本机')
    expect(container.textContent).toContain('撤销记住本机')
  })

  it('reads only the current session and opens its control dialog beside the input', async () => {
    remote.request.mockImplementation(async (_ctx, sessionId, _action, wanted) => {
      expect(wanted?.()).toBe(true)
      return view(sessionId, { enabled: true, connected: true, alias: 'desk' })
    })
    await mountDock('alpha')
    expect(remote.request).not.toHaveBeenCalled()
    expect(button().textContent).toBe('桥接')
    expect(dialog().hasAttribute('open')).toBe(false)
    expect(panel.props).toBeUndefined()

    await openDialog()
    expect(remote.request).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'alpha', { kind: 'read' }, expect.any(Function), expect.any(AbortSignal))
    expect(remote.request.mock.calls[0][3]!()).toBe(false)
    expect(dialog().hasAttribute('open')).toBe(true)
    expect(panel.props?.view).toEqual(view('alpha', { enabled: true, connected: true, alias: 'desk' }))
    expect(remote.request.mock.calls.every(([, sessionId]) => sessionId === 'alpha')).toBe(true)

    await act(async () => { panel.props?.close() })
    expect(dialog().hasAttribute('open')).toBe(false)
    expect(container.querySelector('[data-testid="panel"]')).toBeNull()
  })

  it('updates pairing, recent jobs and an expired connection while open', async () => {
    let current = view('alpha', { enabled: true, alias: 'desk' })
    remote.request.mockImplementation(async (_ctx, sessionId, command) => {
      const action = command as PanelAction
      if (action.kind === 'pair') current = view(sessionId, { enabled: true, alias: 'desk', connected: action.accept, allowSend: action.allowSend })
      return current
    })
    await mountDock('alpha')
    // Closed dialogs do not poll.
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS * 3) })
    expect(reads()).toHaveLength(0)

    await openDialog()
    expect(reads()).toHaveLength(1)
    current = view('alpha', { enabled: true, alias: 'desk', pending: { id: 'p1', code: '481-207' }, expiresAt: 60_000 })
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS) })
    expect(reads()).toHaveLength(2)
    expect(container.querySelector('[data-testid="panel"]')?.textContent).toBe('alpha:481-207')
    expect(button().textContent).toBe('桥接 · 待确认配对')

    await act(async () => { await panel.props?.send({ kind: 'pair', id: 'p1', accept: true, allowSend: false }) })
    expect(remote.request).toHaveBeenLastCalledWith(expect.anything(), 'alpha', { kind: 'pair', id: 'p1', accept: true, allowSend: false })
    expect(panel.props?.view.connected).toBe(true)
    expect(button().textContent).toBe('桥接 · 已连接')
    current = { ...current, jobs: [{ id: 'job', state: 'running', updatedAt: Date.now() }], expiresAt: Date.now() + 30_000 }
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS) })
    expect(panel.props?.view.jobs?.[0]?.state).toBe('running')
    expect(panel.props?.view.expiresAt).toBe(current.expiresAt)
    current = { ...current, connected: false, expiresAt: undefined }
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS) })
    expect(panel.props?.view.connected).toBe(false)
    expect(panel.props?.view.expiresAt).toBeUndefined()
    expect(button().textContent).toBe('桥接 · 等待配对')
    await act(async () => { panel.props?.close() })
    const settled = remote.request.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS * 5) })
    expect(remote.request).toHaveBeenCalledTimes(settled)
  })

  it('reopens from a fresh snapshot even if the previous panel still has a slow read', async () => {
    const previous = Promise.withResolvers<BridgeView>()
    remote.request.mockResolvedValueOnce(view('alpha', { enabled: true }))
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(view('alpha', { enabled: true, remembered: true }))
    await mountDock('alpha')
    await openDialog()
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS) })
    const slowSignal = remote.request.mock.calls[1][4] as AbortSignal
    expect(slowSignal.aborted).toBe(false)
    await act(async () => { panel.props?.close() })
    expect(slowSignal.aborted).toBe(true)
    await openDialog()
    expect(panel.props?.view.remembered).toBe(true)
    await act(async () => { previous.resolve(view('alpha', { enabled: true, pending: { id: 'old', code: '' } })) })
    expect(panel.props?.view.remembered).toBe(true)
    expect(panel.props?.view.pending).toBeUndefined()
    expect(reads()).toHaveLength(3)
  })

  it('does not get stuck loading if an action fails while the panel reopens', async () => {
    const saving = Promise.withResolvers<BridgeView>()
    remote.request.mockResolvedValueOnce(view('alpha'))
      .mockReturnValueOnce(saving.promise)
      .mockResolvedValueOnce(view('alpha', { enabled: true, alias: 'fresh' }))
    await mountDock('alpha')
    await openDialog()
    const result = panel.props!.send({ kind: 'enable', alias: 'desk' }).catch(() => {})
    await act(async () => { panel.props?.close() })
    await openDialog()
    await act(async () => { saving.reject(new Error('SESSION_BUSY')); await result })
    await flush()
    expect(panel.props?.view.alias).toBe('fresh')
    expect(reads()).toHaveLength(2)
  })

  it('suspends reads while the window is hidden and refreshes when visible again', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    visibility.mockReturnValue('hidden')
    remote.request.mockResolvedValue(view('alpha', { enabled: true, connected: true }))
    await mountDock('alpha')
    await openDialog()
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS * 3) })
    expect(reads()).toHaveLength(0)
    visibility.mockReturnValue('visible')
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(reads()).toHaveLength(1)
    visibility.mockReturnValue('hidden')
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS * 3) })
    expect(reads()).toHaveLength(1)
  })

  it('stops refreshing once the bridge is disabled', async () => {
    let current = view('alpha', { enabled: true, alias: 'desk', pending: { id: 'p1', code: '111-222' } })
    remote.request.mockImplementation(async (_ctx, sessionId, command) => {
      if ((command as PanelAction).kind === 'disable') current = view(sessionId)
      return current
    })
    await mountDock('alpha')
    await openDialog()
    await act(async () => { await panel.props?.send({ kind: 'disable' }) })
    expect(panel.props?.view.enabled).toBe(false)
    expect(panel.props?.view.pending).toBeUndefined()
    const settled = remote.request.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS * 5) })
    expect(remote.request).toHaveBeenCalledTimes(settled)
  })

  it('sends one action at a time and keeps a slow read from overwriting it', async () => {
    let current = view('alpha', { enabled: true, pending: { id: 'p1', code: '000-000' } })
    let holdNextRead = false
    let release: (() => void) | undefined
    remote.request.mockImplementation(async (_ctx, sessionId, command) => {
      if ((command as PanelAction).kind === 'cancel') { current = view(sessionId, { enabled: true }); return current }
      const snapshot = current
      if (!holdNextRead) return snapshot
      holdNextRead = false
      return await new Promise(resolve => { release = () => resolve(snapshot) })
    })
    await mountDock('alpha')
    await openDialog()
    // A poll read in flight still sees the pending pairing ...
    holdNextRead = true
    const before = reads().length
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS * 3) })
    expect(release).toBeDefined()
    expect(reads()).toHaveLength(before + 1)
    // ... while the owner cancels it, twice in a row: one request goes out.
    await act(async () => {
      const send = panel.props?.send
      const [first, duplicate] = await Promise.allSettled([send?.({ kind: 'cancel', id: 'p1' }), send?.({ kind: 'cancel', id: 'p1' })])
      expect(first?.status).toBe('fulfilled')
      expect(duplicate?.status).toBe('rejected')
    })
    expect(remote.request.mock.calls.filter(([, , c]) => (c as PanelAction).kind === 'cancel')).toHaveLength(1)
    expect(panel.props?.view.pending).toBeUndefined()
    // The stale read lands last and is ignored.
    await act(async () => { release?.(); await vi.advanceTimersByTimeAsync(0) })
    expect(panel.props?.view.pending).toBeUndefined()
  })

  it('reports refusals and never renders a view of another session', async () => {
    await mountDock('alpha')
    remote.request.mockResolvedValueOnce(view('beta', { enabled: true }))
    await openDialog()
    expect(button().textContent).toBe('桥接 · 不可用')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('宿主没有返回本会话的有效状态')
    expect(container.querySelector('[role="alert"]')?.textContent).not.toContain('another session')
    remote.request.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'harness-bridge/local-owner-required' }))
    await act(async () => { (container.querySelector('.hb-loading button') as HTMLButtonElement).click() })
    expect(panel.props).toBeUndefined()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('仅本机 DSH 所有者')

    remote.request.mockResolvedValueOnce(view('alpha'))
    await act(async () => { (container.querySelector('.hb-loading button') as HTMLButtonElement).click() })
    await flush()
    expect(panel.props?.view.sessionId).toBe('alpha')
    expect(container.querySelector('[role="alert"]')).toBeNull()

    remote.request.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'harness-bridge/session-unavailable' }))
    await act(async () => {
      await expect(panel.props?.send({ kind: 'cancel', id: 'job1' })).rejects.toThrow('当前会话未在宿主中打开')
    })
    expect(panel.props?.view.enabled).toBe(false)
  })

  it('starts over for a new session and drops replies after it leaves', async () => {
    let answer: ((value: unknown) => void) | undefined
    remote.request.mockImplementation(async (_ctx, sessionId) => view(sessionId, { enabled: true, alias: sessionId }))
    const { h, def, Component } = await mountDock('alpha')
    await openDialog()
    expect(panel.props?.view.sessionId).toBe('alpha')

    remote.request.mockImplementation((_ctx, sessionId) => sessionId === 'alpha'
      ? new Promise(resolve => { answer = resolve })
      : Promise.resolve(view(sessionId, { enabled: true, alias: sessionId })))
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS) })
    expect(answer).toBeDefined()
    panel.props = undefined
    await act(async () => { root.render(<Component {...def.inject('beta')}/>) })
    await flush()
    expect(dialog().hasAttribute('open')).toBe(false)
    expect(container.querySelector('[data-session]')?.getAttribute('data-session')).toBe('beta')
    expect(button().textContent).toBe('桥接')
    answer?.(view('alpha', { enabled: true, alias: 'late' }))
    await flush()
    expect(panel.props).toBeUndefined()

    // Unloading the plugin withdraws everything; no timer survives it.
    await openDialog()
    expect(remote.request.mock.calls.at(-1)?.[1]).toBe('beta')
    await act(async () => { root.render(<></>) })
    h.dispose()
    teardown = undefined
    const settled = remote.request.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(entry.BRIDGE_POLL_MS * 5) })
    expect(remote.request).toHaveBeenCalledTimes(settled)
    expect(document.head.querySelector('style[data-harness-bridge]')).toBeNull()
  })

  it('shows no entry for subagent sessions', async () => {
    await mountDock('child', new Set(['child']))
    expect(container.innerHTML).toBe('')
    expect(remote.request).not.toHaveBeenCalled()
  })
})
