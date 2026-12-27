/**
 * Shared real-mount harness for R6 B09 / C06 tests.
 *
 * Mounts the real `src/client/index.tsx` -> `src/client/remote.ts` ->
 * `src/client/BridgePanel.tsx` -> `src/client/TraceView.tsx` stack inside
 * jsdom/ReactDOM without mocking any UI child component or `remote.ts`.
 *
 * Hard safety boundaries:
 * - Never forges `isTrusted: true` or reaches into React internal `__reactProps$`.
 * - Never issues real submissions, network requests, browser launches, or reads user profiles.
 * - Uses only public local `BridgeView` fixtures and real DOM events.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { BridgeView, HostDiagnostics, JobTrace, PanelAction } from '../../../src/client/BridgePanel.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

export type ClientEntry = {
  name: string
  inject: string[]
  BRIDGE_POLL_MS: number
  apply(ctx: never): void
}

// Keep tsconfig.json (Host) decoupled from client-side Context augmentations,
// matching `tests/client-entry.spec.tsx` and `tests/panel-r6.spec.tsx`.
const ENTRY_SPECIFIER: string = '../../../src/client/index.tsx'
let cachedEntry: ClientEntry | undefined

export async function loadClientEntry(): Promise<ClientEntry> {
  if (cachedEntry === undefined) {
    cachedEntry = await import(/* @vite-ignore */ ENTRY_SPECIFIER) as ClientEntry
  }
  return cachedEntry
}

/** Merge `src/client/*.css` in exact `scripts/build.mjs` filename sort order. */
export function loadMergedClientCss(): { files: string[]; css: string } {
  const dir = resolve(process.cwd(), 'src/client')
  const files = readdirSync(dir).filter(name => name.endsWith('.css')).sort()
  const css = files.map(name => readFileSync(resolve(dir, name), 'utf8')).join('\n')
  return { files, css }
}

export const T0 = Date.UTC(2026, 11, 16, 2, 0, 0)
export const LINK_NAME = 'dsh-daily-debug-0123456789abcdef'

export const FULL_HOST_READY: HostDiagnostics = {
  bridgeVersion: '0.2.2',
  flashAvailable: true,
  capabilities: [
    { id: 'smart-flash.subscriptions', available: true, version: '0.2.2' },
    { id: 'bridge.plugin', available: true, version: '0.2.2' },
    { id: 'dsh.llm-pi-ai', available: true, version: '0.3.0-rc.2' },
    { id: 'dsh.agents', available: true },
    { id: 'dsh.sessions', available: true },
    { id: 'dsh.llm', available: true },
    { id: 'dsh.sandbox-policy', available: true },
    { id: 'dsh.remote', available: true },
    { id: 'dsh.connection', available: true },
    { id: 'dsh.plugin-packages', available: true },
  ],
}

export const FULL_HOST_NO_FLASH: HostDiagnostics = {
  bridgeVersion: '0.2.2',
  flashAvailable: false,
  capabilities: [
    { id: 'smart-flash.subscriptions', available: false, version: '0.2.2' },
    ...FULL_HOST_READY.capabilities.slice(1),
  ],
}

export function liveView(over: Partial<BridgeView> = {}): BridgeView {
  return {
    sessionId: 'r6-first-run-session',
    simulation: false,
    available: true,
    busy: false,
    provider: 'smart-flash-live',
    model: 'flash-1214',
    enabled: false,
    alias: '',
    connected: false,
    allowSend: false,
    host: FULL_HOST_READY,
    jobs: [],
    ...over,
  }
}

export function enabledLiveView(over: Partial<BridgeView> = {}): BridgeView {
  return liveView({ enabled: true, alias: LINK_NAME, ...over })
}

export function completedTrace(id = 'SF-ccf4d5aa', start = T0): JobTrace {
  return {
    id,
    state: 'completed',
    steps: [
      { phase: 'queued', at: start },
      { phase: 'running', at: start + 120 },
      { phase: 'first-output', at: start + 480 },
      { phase: 'completed', at: start + 1806 },
    ],
  }
}

export type RemoteResponder = (
  sessionId: string,
  action: PanelAction,
) => Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }>

type SlotRegistration = {
  def: {
    name: string
    id: string
    order?: number
    label?: string
    inject: (sessionId: string) => Record<string, unknown>
  }
  Component: ComponentType<Record<string, unknown>>
  disposed: boolean
}

export interface StepRecord {
  kind: 'click' | 'input' | 'key' | 'ime'
  detail: string
}

export class StepTracker {
  readonly steps: StepRecord[] = []
  record(kind: StepRecord['kind'], detail: string): void {
    this.steps.push({ kind, detail })
  }
  get count(): number {
    return this.steps.length
  }
  reset(): void {
    this.steps.length = 0
  }
}

export interface MountedDock {
  entry: ClientEntry
  container: HTMLDivElement
  root: Root
  calls: Array<{ sessionId: string; action: PanelAction }>
  registrations: SlotRegistration[]
  setLoopback(value: boolean): void
  setRemoteMounted(value: boolean): void
  renderSession(sessionId: string): Promise<void>
  renderSettings(): Promise<void>
  trigger(): HTMLButtonElement
  dialog(): HTMLDialogElement
  openModal(tracker?: StepTracker): Promise<void>
  dispose(): Promise<void>
}

export interface MountDockOptions {
  sessionId?: string
  subagents?: ReadonlySet<string>
  isLoopback?: boolean
  remoteMounted?: boolean
  respond: RemoteResponder
}

export async function mountRealDock(options: MountDockOptions): Promise<MountedDock> {
  const entry = await loadClientEntry()
  const { css } = loadMergedClientCss()
  ;(globalThis as Record<string, unknown>).__BRIDGE_CSS__ = css

  let isLoopback = options.isLoopback ?? true
  let remoteMounted = options.remoteMounted ?? true
  const subagents = options.subagents ?? new Set<string>()
  const calls: Array<{ sessionId: string; action: PanelAction }> = []
  const disposers: Array<() => void> = []
  const registrations: SlotRegistration[] = []
  const fiber = { id: `fiber-${Math.random().toString(36).slice(2)}` }
  let mounted = false

  const remoteService = {
    async request(sessionId: string, action: PanelAction) {
      calls.push({ sessionId, action })
      return options.respond(sessionId, action)
    },
  }

  const ctx = {
    fiber,
    effect(fn: () => () => void) {
      disposers.push(fn())
    },
    remote: {
      get $host() {
        return { isLoopback }
      },
      async $mount() {
        if (remoteMounted) mounted = true
      },
    },
    get(key: string) {
      if (key === 'remote.harnessBridge') {
        return remoteMounted && mounted ? remoteService : undefined
      }
      return undefined
    },
    slots: {
      inject(_name: string, factory: () => () => void) {
        disposers.push(factory())
      },
      register(def: SlotRegistration['def'], Component: ComponentType<Record<string, unknown>>) {
        const reg: SlotRegistration = { def, Component, disposed: false }
        registrations.push(reg)
        return () => { reg.disposed = true }
      },
    },
    sessions: {
      subagentAddress(id: string) {
        return subagents.has(id) ? { parent: 'root-session' } : undefined
      },
    },
  }

  entry.apply(ctx as never)

  const dockReg = registrations.find(r => r.def.name === 'conversation.input.right')
  if (dockReg === undefined) throw new Error('client/index.tsx did not register conversation.input.right')

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)

  const renderSession = async (sessionId: string) => {
    const props = dockReg.def.inject(sessionId)
    await act(async () => {
      root.render(<dockReg.Component {...props} />)
      await settleMicrotasks()
    })
  }

  const renderSettings = async () => {
    const settingsReg = registrations.find(r => r.def.name === 'settings.section')
    if (settingsReg === undefined) throw new Error('client/index.tsx did not register settings.section')
    const props = settingsReg.def.inject('')
    await act(async () => {
      root.render(<settingsReg.Component {...props} />)
      await settleMicrotasks()
    })
  }

  if (options.sessionId !== undefined) {
    await renderSession(options.sessionId)
  }

  const trigger = () => {
    const btn = container.querySelector('button.hb-open')
    if (!(btn instanceof HTMLButtonElement)) throw new Error('未找到桥接入口按钮 button.hb-open')
    return btn
  }

  const dialog = () => {
    const dlg = container.querySelector('dialog.hb-modal')
    if (!(dlg instanceof HTMLDialogElement)) throw new Error('未找到对话框 dialog.hb-modal')
    return dlg
  }

  const openModal = async (tracker?: StepTracker) => {
    tracker?.record('click', trigger().querySelector('.hb-open-text')?.textContent?.trim() ?? '桥接')
    await press(trigger())
  }

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await act(async () => {
      root.unmount()
      await settleMicrotasks()
    })
    container.remove()
    for (const d of disposers.splice(0).reverse()) d()
  }

  return {
    entry,
    container,
    root,
    calls,
    registrations,
    setLoopback(value: boolean) { isLoopback = value },
    setRemoteMounted(value: boolean) { remoteMounted = value; if (!value) mounted = false },
    renderSession,
    renderSettings,
    trigger,
    dialog,
    openModal,
    dispose,
  }
}

/** Flush queued Promises and microtasks without requiring real timers. */
export async function settleMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
}

export function textOf(el: ParentNode): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/** Read a `<dt>`/`<dd>` pair inside any `<dl>` without relying on inline text spacing. */
export function kvValue(scope: ParentNode, key: string): string {
  const terms = [...scope.querySelectorAll('dt')]
  const hit = terms.find(dt => textOf(dt) === key)
  const dd = hit?.nextElementSibling
  if (!hit || dd?.tagName !== 'DD') {
    throw new Error(`未找到键值项「${key}」，现有：${terms.map(t => textOf(t)).join(' / ')}`)
  }
  return textOf(dd)
}

/** Read a TraceView stage metric tile by its Chinese label. */
export function traceMetric(scope: ParentNode, label: string): string {
  const tiles = [...scope.querySelectorAll('.hb-trace-metric')]
  const hit = tiles.find(tile => textOf(tile.querySelector('.hb-trace-metric-k') ?? tile) === label)
  if (!hit) {
    throw new Error(`未找到时间线指标「${label}」`)
  }
  return textOf(hit.querySelector('.hb-trace-metric-v') ?? hit)
}

export function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const all = [...scope.querySelectorAll('button')]
  const hit = all.find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name)
  if (!hit) {
    throw new Error(`未找到按钮「${name}」，现有按钮：${all.map(b => b.textContent?.trim()).join(' / ')}`)
  }
  return hit
}

export function hasButton(scope: ParentNode, name: string): boolean {
  return [...scope.querySelectorAll('button')].some(
    b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name,
  )
}

export function fieldLabelled(scope: ParentNode, label: string): HTMLInputElement {
  const match = [...scope.querySelectorAll('label')].find(l => l.textContent?.includes(label))
  const input = match?.htmlFor ? document.getElementById(match.htmlFor) : match?.querySelector('input')
  if (!(input instanceof HTMLInputElement)) throw new Error(`未找到输入控件「${label}」`)
  return input
}

/** Genuine DOM click (isTrusted stays false in jsdom; never forged). */
export async function press(el: HTMLElement, tracker?: StepTracker, label?: string): Promise<void> {
  tracker?.record('click', label ?? el.textContent?.trim() ?? el.tagName)
  await act(async () => {
    el.click()
    await settleMicrotasks()
  })
}

/**
 * 0.2.3: disconnecting, revoking and disabling sit behind 「管理连接」 in the panel footer.
 * Opens it (one real click, recorded like any other step) unless it is already open.
 */
export async function openManage(scope: ParentNode, tracker?: StepTracker): Promise<void> {
  const toggle = buttonNamed(scope, '管理连接')
  if (toggle.getAttribute('aria-expanded') !== 'true') await press(toggle, tracker)
}

/** Native DOM input update (isTrusted stays false in jsdom; never forged). */
export async function typeNative(input: HTMLInputElement, value: string, tracker?: StepTracker): Promise<void> {
  tracker?.record('input', `${input.id || 'input'}=${value}`)
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settleMicrotasks()
  })
}

export async function dispatchKey(
  target: EventTarget,
  key: string,
  opts: { isComposing?: boolean; keyCode?: number } = {},
  tracker?: StepTracker,
): Promise<KeyboardEvent> {
  tracker?.record('key', `${key}${opts.isComposing ? '(IME)' : ''}`)
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    isComposing: opts.isComposing ?? false,
  })
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
  }
  await act(async () => {
    target.dispatchEvent(ev)
    await settleMicrotasks()
  })
  return ev
}

export async function startIme(target: EventTarget, tracker?: StepTracker): Promise<void> {
  tracker?.record('ime', 'compositionstart')
  await act(async () => {
    target.dispatchEvent(new Event('compositionstart', { bubbles: true }))
    await settleMicrotasks()
  })
}

export async function endIme(input: HTMLInputElement, committedValue: string, tracker?: StepTracker): Promise<void> {
  tracker?.record('ime', `compositionend:${committedValue}`)
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(input, committedValue)
    input.dispatchEvent(new Event('compositionend', { bubbles: true }))
    await settleMicrotasks()
  })
}
