// @vitest-environment jsdom
/**
 * N28 · 键盘、焦点、读屏与高对比回归用例（覆盖第 11 轮 U3 全部 Bridge 项及 0.2.20 记住本机 / 轮询稳态）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../../../src/client/BridgePanel.tsx'

const entryModule: string = '../../../src/client/index.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { __BRIDGE_CSS__?: string }).__BRIDGE_CSS__ = ''

const T0 = Date.UTC(2026, 11, 16, 17, 0, 0)
const MAIN = 'main-session'
const INTRO_KEY = 'harness-bridge:parallel-intro-0219'

type Job = BridgeView['jobs'][number]

const view = (over: Partial<BridgeView> = {}): BridgeView => ({
  sessionId: MAIN, simulation: false, available: true, busy: false,
  provider: 'smart-flash-live', model: 'flash-1214',
  enabled: true, alias: 'dsh-0123456789abcdef01234567', connected: true, allowSend: true, remembered: true,
  jobs: [],
  ...over,
})

const parallel = (over: Partial<NonNullable<BridgeView['parallel']>> = {}) =>
  ({ enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0, ...over })

function busyView(over: Partial<BridgeView> = {}): BridgeView {
  const running: Job[] = [1, 2, 3, 4].map(n => ({
    id: `t3-n28-run-0${n}`, state: 'running', updatedAt: T0 + n * 1000, sessionId: `w-${n}`, worker: true,
  }))
  const queued: Job[] = Array.from({ length: 8 }, (_, i) => ({
    id: `t3-n28-wait-0${i + 1}`, state: 'queued', updatedAt: T0 + 10_000 + i,
  }))
  return view({
    parallel: parallel({ running: 4, queued: 8 }),
    workers: [1, 2, 3, 4].map(n => ({ sessionId: `w-${n}`, title: `T3 · 第 ${n} 笔任务`, state: 'running' })),
    jobs: [...running, ...queued],
    ...over,
  })
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  localStorage.clear()
  vi.restoreAllMocks()
})

const tick = () => new Promise<void>(r => setTimeout(r, 0))
async function press(el: HTMLElement) {
  await act(async () => { el.click(); await tick() })
}

function mountPanel(
  initial: BridgeView,
  opts: {
    impl?: (a: PanelAction) => Promise<BridgeView | void>
    close?: (restoreFocus?: boolean) => void
    openSession?: (id: string) => boolean
  } = {},
) {
  let current = initial
  const send = vi.fn(async (action: PanelAction) => (await opts.impl?.(action)) ?? current)
  const close = vi.fn<(restoreFocus?: boolean) => void>(opts.close ?? (() => {}))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (v: BridgeView) => {
    current = v
    act(() => root.render(<BridgePanel view={v} send={send} close={close} openSession={opts.openSession} />))
  }
  render(initial)
  cleanups.push(() => act(() => root.unmount()))
  return { host, send, close, render }
}

async function mountDock(initial: BridgeView, opts: { openSession?: (id: string) => boolean } = {}) {
  const mod = await import(entryModule) as { apply: (ctx: unknown) => void }
  const holder: { comp?: ComponentType<Record<string, unknown>>; props?: Record<string, unknown> } = {}
  const reads: PanelAction[] = []
  const fakeCtx = {
    fiber: {},
    effect: (fn: () => () => void) => { const d = fn(); cleanups.push(d) },
    sessions: { subagentAddress: () => undefined },
    remote: {
      $host: { isLoopback: true },
      $mount: vi.fn(async () => undefined),
    },
    get: (name: string) => {
      if (name === 'remote.harnessBridge') {
        return {
          request: async (_sid: string, action: PanelAction) => {
            reads.push(action)
            return { ok: true, value: initial }
          },
        }
      }
      if (name === 'uiWorkspace' && opts.openSession) return { openSession: opts.openSession }
      return undefined
    },
    slots: {
      inject: (_slot: string, fn: () => void) => fn(),
      register: (def: { name: string; inject: (id: string) => Record<string, unknown> }, comp: ComponentType<Record<string, unknown>>) => {
        if (def.name === 'conversation.input.right') {
          holder.comp = comp
          holder.props = def.inject(MAIN)
        }
      },
    },
  }
  mod.apply(fakeCtx)
  if (!holder.comp || !holder.props) throw new Error('Dock did not register')
  const Comp = holder.comp
  const props = holder.props
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(<Comp {...props} />))
  cleanups.push(() => act(() => root.unmount()))
  return { host, reads }
}

describe('N28 · Bridge 键盘、焦点、读屏与样式修复', () => {
  it('U3-1: 并行开关与「最多」标签拆开，点「最多」不会误关并行且开关名称不含「最多」', async () => {
    const { host, send } = mountPanel(view({ parallel: parallel() }))
    await press(host.querySelector<HTMLButtonElement>('.hb-manage-toggle')!)
    const sw = host.querySelector<HTMLInputElement>('.hb-switch')!
    const switchLabel = sw.closest('label')!
    const maxLabel = host.querySelector<HTMLLabelElement>('.hb-parallel-max-label')!
    const select = host.querySelector<HTMLSelectElement>('.hb-select')!

    expect(switchLabel.textContent?.trim()).toBe('T3 可以同时派多笔')
    expect(switchLabel.textContent).not.toContain('最多')
    expect(maxLabel.htmlFor).toBe(select.id)
    expect(select.id).not.toBe('')

    // Clicking 「最多」 focuses select and does NOT toggle switch or fire set-parallel.
    await press(maxLabel)
    expect(send).not.toHaveBeenCalled()
    expect(sw.checked).toBe(true)
  })

  it('U3-2: 排队「展开/收起」与升级提示「知道了」移焦不掉到 body，「打开」关联任务编号且跳转后关面板', async () => {
    const openSession = vi.fn(() => true)
    const { host, close } = mountPanel(busyView(), { openSession })

    // Dismiss intro 「知道了」: focus moves back to panel, not body.
    const knowBtn = [...host.querySelectorAll<HTMLButtonElement>('.hb-intro .hb-btn--text')].find(b => b.textContent?.trim() === '知道了')!
    knowBtn.focus()
    await press(knowBtn)
    expect(document.activeElement).not.toBe(document.body)
    expect(host.contains(document.activeElement)).toBe(true)

    // Queue expand has informative aria-label and focuses first revealed queued row.
    const expandBtn = host.querySelector<HTMLButtonElement>('.hb-queue-toggle')!
    expect(expandBtn.getAttribute('aria-label')).toContain('展开排队中的 8 笔任务')
    expandBtn.focus()
    await press(expandBtn)
    expect(document.activeElement).not.toBe(document.body)
    expect((document.activeElement as HTMLElement)?.dataset.hbQueued).toBe('true')

    // Queue collapse has informative aria-label and returns focus to the collapsed toggle.
    const collapseBtn = host.querySelector<HTMLButtonElement>('.hb-queue-toggle')!
    expect(collapseBtn.getAttribute('aria-label')).toContain('收起排队任务')
    collapseBtn.focus()
    await press(collapseBtn)
    expect(document.activeElement).toBe(host.querySelector('.hb-queue-toggle'))

    // 「打开」 has aria-describedby pointing at task id and closes modal without restoring focus to trigger.
    const openBtn = host.querySelector<HTMLButtonElement>('.hb-job-open')!
    const descId = openBtn.getAttribute('aria-describedby')
    expect(descId).toBeTruthy()
    expect(document.getElementById(descId!)?.getAttribute('title')).toMatch(/^t3-n28-run-/)
    await press(openBtn)
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith(false)
  })

  it('U3-2 (Dock): 跳转工作会话后关面板不抢回焦点到触发器；面板内焦点落空时兜底回面板', async () => {
    const openSession = vi.fn(() => true)
    const { host } = await mountDock(busyView(), { openSession })
    const trigger = host.querySelector<HTMLButtonElement>('.hb-open')!
    trigger.focus()
    await press(trigger)
    const dialog = host.querySelector<HTMLDialogElement>('dialog.hb-modal')!
    expect(dialog.hasAttribute('open')).toBe(true)

    // Focusout to null / body inside open dialog lands back on .hb-panel.
    const refreshBtn = dialog.querySelector<HTMLButtonElement>('.hb-refresh')!
    refreshBtn.focus()
    await act(async () => {
      refreshBtn.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
      document.body.focus()
      await tick()
    })
    expect(dialog.contains(document.activeElement)).toBe(true)

    // Click 「打开」 closes modal without pulling focus back onto trigger.
    const openBtn = dialog.querySelector<HTMLButtonElement>('.hb-job-open')!
    await press(openBtn)
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(dialog.hasAttribute('open')).toBe(false)
    expect(document.activeElement).not.toBe(trigger)
  })

  it('U3-3: 任务等待秒数不设 role="status"；仅在等待原因变化时经单点 status 播报一次且不含秒数', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const baseJob = (waitSec: number, reason: 'queue' | 'worker'): Job => ({
      id: 't3-n28-wait-job',
      state: 'running',
      updatedAt: T0 + waitSec * 1000,
      waiting: { kind: reason, seconds: waitSec } as never,
    })
    const { host, render } = mountPanel(view({ jobs: [baseJob(2, 'queue')] }))
    const waitEl = host.querySelector('[data-hb="job-wait"]')
    if (waitEl) expect(waitEl.getAttribute('role')).toBeNull()

    const live = host.querySelector('[data-hb="wait-live"]')!
    expect(live.getAttribute('role')).toBe('status')
    const firstMsg = live.textContent ?? ''
    expect(firstMsg).not.toMatch(/\d+\s*秒/)

    // 2s later, only seconds ticked — live region must NOT add seconds or change text.
    render(view({ jobs: [baseJob(4, 'queue')] }))
    expect(live.textContent).toBe(firstMsg)
    expect(live.textContent).not.toMatch(/\d+\s*秒/)
  })

  it('U3-5: Shift+R 在面板内任意非输入控件上都触发刷新，但在输入框内不拦截', async () => {
    const { host, reads } = await mountDock(busyView())
    const trigger = host.querySelector<HTMLButtonElement>('.hb-open')!
    await press(trigger)
    const dialog = host.querySelector<HTMLDialogElement>('dialog.hb-modal')!
    const before = reads.filter(a => a.kind === 'read').length

    // Focus a <summary> (not .hb-trace-toggle) and press Shift+R -> triggers read!
    const summary = dialog.querySelector<HTMLElement>('.hb-details-summary')!
    summary.focus()
    await act(async () => {
      summary.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', shiftKey: true, bubbles: true, cancelable: true }))
      await tick()
    })
    const afterSummary = reads.filter(a => a.kind === 'read').length
    expect(afterSummary).toBeGreaterThan(before)

    // Focus find input and press Shift+R -> must NOT trigger refresh.
    await press(dialog.querySelector<HTMLButtonElement>('.hb-find-btn')!)
    const findInput = dialog.querySelector<HTMLInputElement>('.hb-find input')!
    findInput.focus()
    await act(async () => {
      findInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', shiftKey: true, bubbles: true, cancelable: true }))
      await tick()
    })
    expect(reads.filter(a => a.kind === 'read').length).toBe(afterSummary)
  })

  it('0.2.20 轮询稳态: 4 个在跑任务 updatedAt 交替刷新时列表顺序不跳动', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host, render } = mountPanel(busyView())
    const order = () => [...host.querySelectorAll<HTMLLIElement>('li.hb-job')]
      .filter(li => !li.hidden)
      .map(li => li.querySelector('.hb-job-id')?.getAttribute('title'))
    const initialOrder = order()
    expect(initialOrder).toEqual(['t3-n28-run-01', 't3-n28-run-02', 't3-n28-run-03', 't3-n28-run-04'])

    // Job 01 updates more recently on next 2s poll — visual order must stay pinned.
    const next = busyView()
    next.jobs = next.jobs.map(j => j.id === 't3-n28-run-01' ? { ...j, updatedAt: T0 + 99_000 } : j)
    render(next)
    expect(order()).toEqual(initialOrder)
  })

  it('0.2.20 记住这台电脑: 打开确认自动聚焦控件、Esc 分层收起不关「管理连接」且焦点回到触发按钮', async () => {
    const { host } = mountPanel(view({
      remembered: false,
      rememberEligible: true,
      rememberState: { eligible: true, remembered: false, busy: false } as never,
    } as Partial<BridgeView>))
    await press(host.querySelector<HTMLButtonElement>('.hb-manage-toggle')!)
    const openRemember = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('记住这台电脑'))
    if (!openRemember) return
    openRemember.focus()
    await press(openRemember)

    // Focus moved inside confirmation box (radio input).
    const confirmBox = host.querySelector<HTMLElement>('.hb-remember-confirm')!
    expect(confirmBox.contains(document.activeElement)).toBe(true)

    // Esc closes confirm box without closing 管理连接 and returns focus to opener.
    await act(async () => {
      confirmBox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await tick()
    })
    expect(host.querySelector('.hb-remember-confirm')).toBeNull()
    expect(host.querySelector('.hb-manage')).not.toBeNull()
    expect(document.activeElement).toBe(openRemember)
  })

  it('U3-1 & U3-5 CSS: 开关/下拉/单选有焦点环、开关与 chip 高 24px、禁用主按钮对比度合格、强制高对比有边框', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/client/bridge.css'), 'utf8')
    expect(css).toContain('.hb-switch:focus-visible')
    expect(css).toContain('.hb-select:focus-visible')
    expect(css).toContain('.hb-radio:focus-visible')
    expect(css).toMatch(/\.hb-switch\s*\{[\s\S]*?block-size:\s*24px/)
    expect(css).toMatch(/\.hb-btn--chip\s*\{[\s\S]*?min-block-size:\s*24px/)
    expect(css).toMatch(/\.hb-btn--primary:disabled[\s\S]*?color:\s*var\(--hb-muted\)/)
    expect(css).toMatch(/@media\s*\(forced-colors:\s*active\)[\s\S]*?\.hb-select/)
    expect(css).toMatch(/@media\s*\(forced-colors:\s*active\)[\s\S]*?forced-color-adjust:\s*none/)
  })
})
