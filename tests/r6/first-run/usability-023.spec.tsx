// @vitest-environment jsdom
/**
 * R6 · 0.2.3 commercial-usability regressions.
 *
 * Real mounted `client/index.tsx` + `remote.ts` + `BridgePanel` + `TraceView` (and the
 * panel alone where only its rendering is in question). Zero mocked UI components,
 * zero forged `isTrusted`, zero real submissions, no network.
 *
 * Covers what the owner reported on the 0.2.2 window: 关闭 only reachable after scrolling
 * back up, tasks pushed below the first screen, management actions in the middle, long
 * ids crowding the summary, duplicated screen-reader text on the trigger, used-percent
 * meters and US$57.80323 precision; plus U1 (a remembered session between clients is
 * "ready", never an offline alarm) and stale meter readings (never "available").
 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../../../src/client/BridgePanel.tsx'
import {
  FULL_HOST_READY,
  FULL_HOST_NO_FLASH,
  T0,
  buttonNamed,
  completedTrace,
  dispatchKey,
  enabledLiveView,
  fieldLabelled,
  hasButton,
  liveView,
  loadMergedClientCss,
  mountRealDock,
  openManage,
  press,
  settleMicrotasks,
  textOf,
  typeNative,
  type MountedDock,
} from './harness.tsx'

const docks: MountedDock[] = []
const cleanups: (() => void)[] = []

afterEach(async () => {
  while (docks.length > 0) await docks.pop()?.dispose()
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function createDock(opts: Parameters<typeof mountRealDock>[0]): Promise<MountedDock> {
  const dock = await mountRealDock(opts)
  docks.push(dock)
  return dock
}

async function poll(dock: MountedDock, times = 1): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS * times)
    await settleMicrotasks()
  })
}

/** The panel alone, for what only its rendering decides. */
function mountPanel(initial: BridgeView, impl: (a: PanelAction) => Promise<BridgeView | void> = async () => {}, refreshError?: string) {
  let current = initial
  const send = vi.fn(async (action: PanelAction) => (await impl(action)) ?? current)
  const close = vi.fn<() => void>()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (v: BridgeView, error = refreshError) => {
    current = v
    act(() => root.render(<BridgePanel view={v} send={send} close={close} refreshError={error} />))
  }
  render(initial)
  cleanups.push(() => act(() => root.unmount()))
  return { host, send, close, render }
}

const ROUTE_BASE = { simulation: false, protocol: 1, mode: 'auto', lastUsed: 'go-1' } as const

function withMeters(meters: Record<string, unknown>, over: Partial<BridgeView> = {}): BridgeView {
  return enabledLiveView({
    connected: true,
    allowSend: true,
    route: { ...ROUTE_BASE, meters } as BridgeView['route'],
    ...over,
  })
}

function detailsNamed(scope: ParentNode, summary: string): HTMLDetailsElement {
  const hit = [...scope.querySelectorAll<HTMLDetailsElement>('details.hb-details')]
    .find(d => textOf(d.querySelector('summary') ?? d) === summary)
  if (hit === undefined) throw new Error(`未找到折叠项「${summary}」`)
  return hit
}

function meterOf(scope: ParentNode, name: string): HTMLElement {
  const hit = [...scope.querySelectorAll('.hb-meter')].find(m => textOf(m.querySelector('.hb-meter-name') ?? m) === name)
  if (!(hit instanceof HTMLElement)) throw new Error(`未找到用量项「${name}」`)
  return hit
}

describe('0.2.3 · 关闭入口固定可见：读取中、失败、普通、授权等待、长历史', () => {
  it('首次读取失败后重试：按钮保留焦点，显示进行中且不重复调用宿主', async () => {
    const gate = Promise.withResolvers<{ ok: true; value: BridgeView }>()
    let first = true
    const dock = await createDock({ sessionId: 'initial-retry',
      async respond() {
        if (!first) return gate.promise
        first = false
        return { ok: false, error: new Error('读取超时') }
      },
    })
    await dock.openModal()
    const retry = buttonNamed(dock.dialog(), '重试')
    act(() => retry.focus())
    await press(retry)
    expect(textOf(dock.dialog())).toContain('重试中')
    expect(textOf(dock.dialog())).not.toContain('读取失败')
    expect(dock.dialog().querySelector('.hb-frame')?.getAttribute('aria-busy')).toBe('true')
    expect(document.activeElement).toBe(retry)
    await press(retry)
    expect(dock.calls).toHaveLength(2)
    await act(async () => {
      gate.resolve({ ok: true, value: enabledLiveView({ sessionId: 'initial-retry' }) })
      await settleMicrotasks()
    })
    expect(dock.dialog().querySelector('.hb-panel')).not.toBeNull()
  })
  it('每种状态都有顶栏「关闭」与底部「关闭」，两者都在唯一的滚动区 .hb-body 之外，并都能关闭', async () => {
    vi.useFakeTimers()
    let held: ((value: unknown) => void) | undefined
    let mode: 'hold' | 'fail' | 'normal' | 'pending' | 'long' = 'hold'
    const long = Array.from({ length: 20 }, (_, i) => ({ id: `SF-long-${String(i).padStart(2, '0')}`, state: 'completed', updatedAt: T0 + (20 - i) * 1000 }))
    const dock = await createDock({
      sessionId: 'u023-close',
      async respond(sessionId) {
        if (mode === 'hold') return { ok: true, value: await new Promise(resolve => { held = resolve }) }
        if (mode === 'fail') return { ok: false, error: Object.assign(new Error('gone'), { code: 'harness-bridge/not-loaded' }) }
        if (mode === 'pending') return { ok: true, value: enabledLiveView({ sessionId, pending: { id: 'req-close', code: '246813' } }) }
        if (mode === 'long') return { ok: true, value: enabledLiveView({ sessionId, connected: true, allowSend: true, jobs: long }) }
        return { ok: true, value: enabledLiveView({ sessionId, connected: true }) }
      },
    })
    const exits = () => {
      const dialog = dock.dialog()
      const bodies = dialog.querySelectorAll('.hb-body')
      expect(bodies).toHaveLength(1)
      const top = dialog.querySelector('.hb-header button[aria-label="关闭面板"]')
      const bottom = dialog.querySelector('.hb-footer .hb-footer-close')
      expect(top).toBeInstanceOf(HTMLButtonElement)
      expect(bottom).toBeInstanceOf(HTMLButtonElement)
      expect(bodies[0]!.contains(top)).toBe(false)
      expect(bodies[0]!.contains(bottom)).toBe(false)
      expect((top as HTMLButtonElement).disabled).toBe(false)
      expect((bottom as HTMLButtonElement).disabled).toBe(false)
      return { top: top as HTMLButtonElement, bottom: bottom as HTMLButtonElement }
    }

    // Reading: the frame is there before any reply.
    await dock.openModal()
    expect(textOf(dock.dialog())).toContain('正在读取当前会话的桥接状态')
    await press(exits().top)
    expect(dock.dialog().hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(dock.trigger())
    await act(async () => { held?.(enabledLiveView({ sessionId: 'u023-close' })); await settleMicrotasks() })

    // Failure.
    mode = 'fail'
    await dock.openModal()
    expect(dock.dialog().querySelector('.hb-flash [role="alert"]')?.textContent).toContain('桥接插件没在运行')
    await press(exits().bottom)
    expect(dock.dialog().hasAttribute('open')).toBe(false)

    // Normal, then a pairing request arriving (it is the first thing in the body), then a long history.
    mode = 'normal'
    await dock.openModal()
    exits()
    mode = 'pending'
    await poll(dock)
    exits()
    expect(dock.dialog().querySelector('.hb-body')?.firstElementChild?.classList.contains('hb-pair')).toBe(true)
    mode = 'long'
    await poll(dock)
    expect(dock.dialog().querySelectorAll('li.hb-job')).toHaveLength(20)
    await press(exits().bottom)
    expect(dock.dialog().hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(dock.trigger())
  })

  it('样式契约：打开的对话框是纵向弹性框，只有 .hb-body 滚动，顶栏与底栏不叠在内容上，关闭的对话框保持隐藏', () => {
    const css = loadMergedClientCss().css.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/\.hb-modal\[open\]\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/)
    // Only the open dialog gets a display value: a closed one keeps the browser's display: none.
    expect(css).not.toMatch(/\.hb-modal\s*\{[^}]*display:/)
    expect(css).toMatch(/\.hb-modal \.hb-body\s*\{[^}]*overflow:\s*auto/)
    expect(css).toMatch(/\.hb-body\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-block-size:\s*0/)
    expect(css).toMatch(/\.hb-header\s*\{[^}]*flex:\s*none/)
    expect(css).toMatch(/\.hb-footer\s*\{[^}]*flex:\s*none/)
    expect(css).not.toMatch(/\.hb-(?:header|footer)\s*\{[^}]*position:\s*(?:fixed|absolute)/)
    // Folded history really is hidden although .hb-job sets a display of its own.
    expect(css).toMatch(/\.hb-job\[hidden\]\s*\{[^}]*display:\s*none/)
  })
})

describe('0.2.3 · 首屏优先级：任务与实际线路在前，详情按需，管理动作低噪可找', () => {
  it('4 条任务全部在首屏顺序内；会话长 ID 只在折叠的「连接与授权」里；危险动作不在首屏', async () => {
    const sessionId = 'session-00000000-0000-4000-8000-0000000000a1'
    const dock = await createDock({
      sessionId,
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          sessionId,
          remembered: true,
          connected: true,
          allowSend: true,
          host: FULL_HOST_READY,
          jobs: Array.from({ length: 4 }, (_, i) => ({
            id: `SF-first-${i + 1}`, state: 'completed', updatedAt: T0 + (4 - i) * 1000,
            trace: completedTrace(`SF-first-${i + 1}`, T0),
          })),
          route: { ...ROUTE_BASE, lastReceipt: { route: 'go', endpointId: 'go-1', state: 'ok' }, meters: { go: { eligible: true, checkedAt: Date.now(), windows: [{ key: 'rolling', percent: 10 }] } } } as BridgeView['route'],
        }),
      }),
    })
    await dock.openModal()
    const dialog = dock.dialog()
    const titles = [...dialog.querySelectorAll('.hb-body > .hb-section h3.hb-section-title')].map(h => textOf(h))
    // 线路并进「订阅剩余」的标题行，额度和线路都排在任务之前，不被历史压到底部
    expect(titles.indexOf('订阅剩余')).toBeGreaterThanOrEqual(0)
    expect(titles.indexOf('订阅剩余')).toBeLessThan(titles.findIndex(t => t.startsWith('任务')))
    expect(dialog.querySelector('.hb-usage .hb-route-line')).not.toBeNull()
    expect([...dialog.querySelectorAll('li.hb-job')].filter(li => !li.hasAttribute('hidden'))).toHaveLength(4)
    expect(hasButton(dialog, '显示较早的 0 个')).toBe(false)

    // The long session id: only inside the closed details, with a copy button; nowhere else.
    const details = detailsNamed(dialog, '连接与授权')
    expect(details.open).toBe(false)
    expect(textOf(details)).toContain(sessionId)
    const outside = textOf(dialog).replace(textOf(details), '')
    expect(outside).not.toContain(sessionId)
    expect(details.querySelector('button.hb-copy')?.getAttribute('aria-label')).toBe('复制会话编号')

    // No revoke/disable/disconnect until 管理连接 is opened; the toggle is in the footer.
    for (const name of ['撤销本机授权', '停用桥接', '断开连接']) expect(hasButton(dialog, name)).toBe(false)
    const toggle = buttonNamed(dialog, '管理连接')
    expect(dialog.querySelector('.hb-footer')?.contains(toggle)).toBe(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  })

  it('12 条历史：首屏 4 条，其余 8 条折叠；展开后在轮询刷新中保持展开，进行中和待核实任务永远可见', async () => {
    vi.useFakeTimers()
    const jobs = [
      ...Array.from({ length: 10 }, (_, i) => ({ id: `SF-old-${i + 1}`, state: 'completed', updatedAt: T0 + (20 - i) * 1000 })),
      // Older, but they need the owner: always in the visible part.
      { id: 'SF-still-running', state: 'running', updatedAt: T0 },
      { id: 'SF-needs-review', state: 'uncertain', needsReview: true, updatedAt: T0 - 1000 },
    ]
    const dock = await createDock({
      sessionId: 'u023-fold',
      respond: async () => ({ ok: true, value: enabledLiveView({ sessionId: 'u023-fold', connected: true, allowSend: true, jobs }) }),
    })
    await dock.openModal()
    const visible = () => [...dock.dialog().querySelectorAll('li.hb-job')].filter(li => !li.hasAttribute('hidden'))
    expect(visible()).toHaveLength(4)
    expect(textOf(visible()[0]!)).toContain('SF-needs-review')
    expect(textOf(visible()[1]!)).toContain('SF-still-running')
    const jump = dock.dialog().querySelector<HTMLButtonElement>('.hb-jump')!
    expect(textOf(dock.dialog().querySelector('.hb-header .hb-chip')!)).toContain('1 笔待核实')
    expect(textOf(jump.parentElement!)).toContain('先到对话确认已停')
    await press(jump)
    expect(document.activeElement).toBe(visible()[0])
    const more = buttonNamed(dock.dialog(), '显示较早的 8 个')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    await press(more)
    expect(visible()).toHaveLength(12)
    await poll(dock, 2)
    expect(visible()).toHaveLength(12)
    expect(buttonNamed(dock.dialog(), '收起较早的任务').getAttribute('aria-expanded')).toBe('true')
  })

  it('不必滚过任务历史：首屏「订阅用量」一次直达用量区，移动焦点且不请求宿主', async () => {
    const sectionView = withMeters({ go: { eligible: true, checkedAt: T0, windows: [{ key: 'rolling', percent: 10 }] } })
    const dock = await createDock({
      sessionId: 'usage-jump', respond: async sessionId => ({ ok: true, value: { ...sectionView, sessionId } }),
    })
    await dock.openModal()
    const dialog = dock.dialog()
    const section = dialog.querySelector<HTMLElement>('.hb-usage')!
    const scroll = vi.fn()
    Object.defineProperty(section, 'scrollIntoView', { value: scroll })
    // 订阅剩余已排在任务列表之前，首屏即见，不再需要跳转钮；也不为此请求宿主
    expect(document.getElementById(section.getAttribute('aria-labelledby')!)?.textContent).toBe('订阅剩余')
    const jobs = dialog.querySelector('.hb-jobs-section')!
    expect(section.compareDocumentPosition(jobs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(hasButton(dialog, '订阅用量')).toBe(false)
    expect(scroll).not.toHaveBeenCalled()
    expect(dock.calls.map(c => c.action.kind)).toEqual(['read'])
  })
})

describe('0.2.3 · 刷新保留上次已确认状态、焦点、滚动、展开项与输入', () => {
  it('订阅投影读取失败时，连接与任务继续刷新，原用量和时间作为不可用的历史保留，原位重试', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(T0 + 10_000)
    const sessionId = 'partial-usage'
    const go = (percent: number, checkedAt: number) => ({
      ...ROUTE_BASE, active: 'go-in-flight', lastReceipt: { route: 'go', endpointId: 'go-previous', state: 'ok' },
      meters: { go: { eligible: true, checkedAt, windows: [{ key: 'rolling', percent }] } },
    })
    let route: BridgeView['route'] = go(20, T0)
    let jobs: BridgeView['jobs'] = []
    const dock = await createDock({
      sessionId, respond: async () => ({ ok: true, value: enabledLiveView({
        sessionId, connected: true, allowSend: true, route, jobs,
      }) }),
    })
    await dock.openModal()
    const dialog = dock.dialog()
    const routing = dialog.querySelector('.hb-route .hb-kv')!
    expect(textOf(routing)).toContain('go-in-flight')
    expect(textOf(routing)).toContain('go-previous')
    const fields = [...routing.querySelectorAll('dt')].map(textOf)
    expect(fields).toEqual(['模式', '在途', '最近派发', '上次回执'])
    const initial = meterOf(dialog, 'OpenCode Go')
    expect(textOf(initial)).toContain('剩余 80%')
    const queryTime = textOf(initial.querySelector('.hb-meter-time')!).replace('查询于 ', '')
    const refresh = buttonNamed(dialog, '刷新状态')
    act(() => refresh.focus())
    route = undefined
    jobs = [{ id: 'SF-new-receipt', state: 'completed', updatedAt: T0 + 10_000 }]
    await press(refresh)
    expect(document.activeElement).toBe(refresh)
    expect(textOf(dialog.querySelector('.hb-status')!)).toContain('已连接')
    expect(textOf(dialog)).toContain('SF-new-receipt')
    expect(dialog.querySelector('.hb-route .hb-kv')).toBe(routing)
    expect([...routing.querySelectorAll('dt')].map(textOf)).toEqual(fields)
    expect([...routing.querySelectorAll('dd')].map(textOf)).toEqual(fields.map(() => '未核实'))
    expect(textOf(dialog.querySelector('.hb-usage')!)).toContain('读取失败 · 点 ↻ 重试')
    expect(textOf(dialog.querySelector('.hb-usage')!)).toContain('点 ↻ 重试')
    const history = meterOf(dialog, 'OpenCode Go')
    expect(history).toBe(initial)
    expect(history.classList.contains('hb-meter--stale')).toBe(true)
    expect(textOf(history)).toContain('剩余 80%')
    expect(textOf(history)).toContain(queryTime.replace(' 查询', ''))
    expect(textOf(dialog.querySelector('.hb-readout')!)).not.toContain('读取失败')
    expect(textOf(history)).not.toContain('订阅可用')
    expect(dialog.querySelector('.hb-usage')).not.toBeNull()
    route = go(35, T0 + 10_000)
    await press(refresh)
    expect(document.activeElement).toBe(refresh)
    expect(dialog.querySelector('.hb-route .hb-kv')).toBe(routing)
    expect(textOf(routing)).toContain('go-in-flight')
    expect(textOf(meterOf(dialog, 'OpenCode Go'))).toContain('剩余 65%')
    expect(meterOf(dialog, 'OpenCode Go').classList.contains('hb-meter--stale')).toBe(false)
    expect(textOf(dialog.querySelector('.hb-usage')!)).not.toContain('读取失败')
  })

  it.each([
    ['停用', { enabled: false, connected: false, allowSend: false, route: undefined }],
    ['卸载', { host: FULL_HOST_NO_FLASH, route: undefined }],
    ['授权丢失', { connected: false, remembered: false, allowSend: false, route: undefined }],
    ['新的授权范围', { allowSend: false, route: undefined }],
    ['凭据已换、读数未返回', { route: { ...ROUTE_BASE, meters: {} } }],
  ] satisfies Array<[string, Partial<BridgeView>]>)('%s 后，旧用量不能在下次读取失败时复活', async (_name, change) => {
    const sessionId = 'usage-scope'
    const basis = withMeters({ ollama: { eligible: true, checkedAt: Date.now(), includedUsd: 5, allowanceUsd: 20 } }, { sessionId })
    let current = basis
    const dock = await createDock({ sessionId, respond: async () => ({ ok: true, value: current }) })
    await dock.openModal()
    const dialog = dock.dialog()
    expect(textOf(meterOf(dialog, 'Ollama Cloud'))).toContain('剩余 25%')
    const refresh = buttonNamed(dialog, '刷新状态')
    current = { ...basis, ...change }
    await press(refresh)
    expect(dialog.querySelector('.hb-bar-fill')).toBeNull()
    current = { ...basis, route: undefined }
    await press(refresh)
    expect(textOf(dialog.querySelector('.hb-usage')!)).toContain('读取失败 · 点 ↻ 重试')
    expect(dialog.querySelector('.hb-bar-fill')).toBeNull()
  })

  it('切换会话后首读没有用量，不显示上一个会话的历史读数', async () => {
    const dock = await createDock({ sessionId: 'old-usage', respond: async sessionId => ({ ok: true, value: sessionId === 'old-usage'
      ? withMeters({ ollama: { eligible: true, checkedAt: Date.now(), includedUsd: 7, allowanceUsd: 10 } }, { sessionId })
      : enabledLiveView({ sessionId, connected: true, allowSend: true }),
    }) })
    await dock.openModal()
    expect(textOf(meterOf(dock.dialog(), 'Ollama Cloud'))).toContain('剩余 70%')
    await dock.renderSession('new-usage')
    await dock.openModal()
    expect(textOf(dock.dialog().querySelector('.hb-usage')!)).toContain('读取失败 · 点 ↻ 重试')
    expect(dock.dialog().querySelector('.hb-bar-fill')).toBeNull()
  })

  it('Ctrl+F 后 Shift+Tab 回到「结束查找」，第一下 Esc 结束查找并还焦，下一下才关闭面板', async () => {
    const jobs = Array.from({ length: 5 }, (_, i) => ({
      id: 'SF-find-esc-' + i, updatedAt: T0 - i * 1000, state: 'completed',
    }))
    const dock = await createDock({
      sessionId: 'find-esc', respond: async sessionId => ({
        ok: true, value: enabledLiveView({ sessionId, connected: true, jobs }),
      }),
    })
    await dock.openModal()
    const dialog = dock.dialog()
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    const input = dialog.querySelector<HTMLInputElement>('.hb-find input')!
    expect(document.activeElement).toBe(input)
    const toggle = buttonNamed(dialog, '结束查找')
    expect(toggle.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // jsdom does not do native Tab traversal; move to the preceding focusable control.
    act(() => toggle.focus())
    await dispatchKey(toggle, 'Escape')
    expect(dialog.hasAttribute('open')).toBe(true)
    expect(dialog.querySelector('.hb-find input')).toBeNull()
    expect(document.activeElement).toBe(buttonNamed(dialog, '查找任务'))
    await act(async () => {
      toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true, bubbles: true, cancelable: true }))
    })
    expect(dialog.hasAttribute('open')).toBe(true)
    await dispatchKey(toggle, 'Escape')
    expect(dialog.hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(dock.trigger())
  })

  it('长列表可按中文状态、端点或原号就地查找；不折叠待核任务，不发送输入，组字和焦点跨轮询保留', async () => {
    vi.useFakeTimers()
    const sessionId = 'local-find'
    const jobs = Array.from({length: 22}, (_, i) => ({
      id: 'SF-recent-' + i, updatedAt: T0 - i * 1000, state: i === 9 ? 'failed' : 'completed',
      trace: { ...completedTrace('SF-recent-' + i), endpoint: i === 10 ? 'ollama-1' : 'go-1' },
    }))
    const dock = await createDock({ sessionId, respond: async () => ({ok: true, value: enabledLiveView({
      sessionId, connected: true, jobs: [...jobs, {id:'SF-review', state:'uncertain', needsReview:true, updatedAt:T0-20000}],
    })}) })
    await dock.openModal()
    const panel = dock.dialog()
    const visible = () => [...panel.querySelectorAll('.hb-job:not([hidden]) .hb-job-id')].map(el => el.textContent)
    expect(panel.querySelectorAll('.hb-job')).toHaveLength(20)
    expect(buttonNamed(panel, '查找任务').getAttribute('title')).toContain('最近 20 条')
    const toggle = buttonNamed(panel, '查找任务')
    await press(toggle)
    const input = panel.querySelector<HTMLInputElement>('.hb-find input')!
    expect(document.activeElement).toBe(input)
    const before = dock.calls.length
    act(() => {input.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}))})
    await typeNative(input, 'shibai')
    await dispatchKey(input, 'Escape', { isComposing:true })
    expect(visible()).toHaveLength(4)
    await typeNative(input, '失败')
    act(() => {input.dispatchEvent(new CompositionEvent('compositionend', {bubbles:true}))})
    expect(visible()).toEqual(['SF-review','SF-recent-9'])
    await typeNative(input, 'OLLAMA-1')
    expect(visible()).toEqual(['SF-review','SF-recent-10'])
    await typeNative(input, 'recent-11')
    expect(visible()).toEqual(['SF-review','SF-recent-11'])
    expect(dock.calls).toHaveLength(before)
    await poll(dock)
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('recent-11')
    expect(JSON.stringify(dock.calls)).not.toContain('recent-11')
    await typeNative(input, '找不到')
    expect(visible()).toEqual(['SF-review'])
    expect(textOf(panel)).toContain('条里没有。更早的任务回 T3 用任务号查。')
    await dispatchKey(input, 'Escape')
    expect(document.activeElement).toBe(toggle)
    expect(visible()).toHaveLength(4)
    expect(panel.querySelector('.hb-find input')).toBeNull()
    await act(async () => {
      toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    const fresh = panel.querySelector<HTMLInputElement>('.hb-find input')!
    expect(document.activeElement).toBe(fresh)
    expect(fresh.value).toBe('')
    await dispatchKey(fresh, 'Escape')
    await dispatchKey(toggle, 'Escape')
    await dock.openModal()
    // Immediately after opening, there has been no Tab or click inside the panel.
    const body = dock.dialog().querySelector<HTMLElement>('.hb-body')!
    Object.defineProperty(body, 'scrollHeight', {value: 1234, configurable: true})
    expect((await dispatchKey(document.activeElement!, 'End')).defaultPrevented).toBe(true)
    expect(body.scrollTop).toBe(1234)
    await dispatchKey(document.activeElement!, 'Home')
    expect(body.scrollTop).toBe(0)
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {key:'f',ctrlKey:true,bubbles:true,cancelable:true}))
      await settleMicrotasks()
    })
    expect(document.activeElement).toBe(dock.dialog().querySelector('.hb-find input'))
    expect((await dispatchKey(document.activeElement!, 'End')).defaultPrevented).toBe(false)
  })

  it('查找期间 Esc 仍先收起聚焦的时间线或解除暂停确认，再结束查找', async () => {
    const id = 'SF-review-in-find'
    const jobs = [{
      id, state: 'uncertain', needsReview: true, updatedAt: T0, trace: { ...completedTrace(id), state: 'uncertain' },
    }, ...Array.from({ length: 4 }, (_, i) => ({ id: 'SF-find-' + i, updatedAt: T0 - i * 1000, state: 'completed' }))]
    const dock = await createDock({
      sessionId: 'find-esc-nested', respond: async sessionId => ({
        ok: true, value: enabledLiveView({ sessionId, connected: true, jobs }),
      }),
    })
    await dock.openModal()
    const dialog = dock.dialog()
    const find = buttonNamed(dialog, '查找任务')
    await press(find)
    const input = dialog.querySelector<HTMLInputElement>('.hb-find input')!
    const trace = dialog.querySelector<HTMLButtonElement>('button.hb-trace-toggle')!
    await press(trace)
    act(() => trace.focus())
    await dispatchKey(trace, 'Escape')
    expect(trace.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trace)
    expect(dialog.querySelector('.hb-find input')).toBe(input)

    const opener = buttonNamed(dialog, '已停止，继续会话…')
    await press(opener)
    const safe = buttonNamed(dialog, '暂不解除')
    const confirm = buttonNamed(dialog, '我看过了，已停止')
    expect(document.getElementById(confirm.getAttribute('aria-describedby')!)?.textContent).toContain(id)
    expect(document.activeElement).toBe(safe)
    await dispatchKey(safe, 'Escape')
    expect(document.activeElement).toBe(buttonNamed(dialog, '已停止，继续会话…'))
    expect(dialog.querySelector('.hb-find input')).toBe(input)
    await dispatchKey(document.activeElement!, 'Escape')
    expect(dialog.hasAttribute('open')).toBe(true)
    expect(dialog.querySelector('.hb-find input')).toBeNull()
    expect(document.activeElement).toBe(find)
    expect(dock.calls.map(c => c.action.kind)).toEqual(['read'])
  })

  it('新回执不把正在读的第四条时间线折进历史；手动收起后恢复四条预览', async () => {
    vi.useFakeTimers()
    const sessionId = 'new-receipts'
    const job = (i: number) => {
      const id = 'SF-history-' + i
      return { id, state: 'completed', trace: completedTrace(id), updatedAt: T0 + i * 1000 }
    }
    let jobs = [4, 3, 2, 1, 0].map(job)
    const dock = await createDock({ sessionId,
      respond: async () => ({ ok: true, value: enabledLiveView({ sessionId, connected: true, jobs }) }),
    })
    await dock.openModal()
    const panel = dock.dialog()
    const toggle = panel.querySelectorAll<HTMLButtonElement>('.hb-trace-toggle')[3]!
    const row = toggle.closest('li.hb-job') as HTMLLIElement
    act(() => toggle.focus())
    await press(toggle)
    for (let i = 5; i <= 7; i++) {
      jobs = [job(i), ...jobs]
      await poll(dock)
      expect(row.hidden).toBe(false)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(document.activeElement).toBe(toggle)
    }
    const calls = dock.calls.length
    await act(async () => {
      toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', shiftKey: true, bubbles: true, cancelable: true }))
      await settleMicrotasks()
    })
    expect(dock.calls.length).toBe(calls + 1)
    expect(document.activeElement).toBe(toggle)
    expect(panel.querySelectorAll('.hb-job:not([hidden])')).toHaveLength(5)
    await press(buttonNamed(panel, '显示较早的 3 个'))
    await press(buttonNamed(panel, '收起较早的任务'))
    expect(row.hidden).toBe(true)
    expect(panel.querySelectorAll('.hb-job:not([hidden])')).toHaveLength(4)
  })

  it('轮询与手动刷新不重挂：焦点、滚动位置、打开的详情与时间线都保留，手动刷新时焦点不掉出对话框', async () => {
    vi.useFakeTimers()
    let jobs = [{ id: 'SF-keep-1', state: 'running', updatedAt: T0, trace: { id: 'SF-keep-1', state: 'running', steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 80 }] } }]
    const dock = await createDock({
      sessionId: 'u023-keep',
      respond: async () => ({ ok: true, value: enabledLiveView({ sessionId: 'u023-keep', connected: true, allowSend: true, host: FULL_HOST_READY, jobs }) }),
    })
    await dock.openModal()
    const body = dock.dialog().querySelector('.hb-body') as HTMLElement
    const toggle = dock.dialog().querySelector('button.hb-trace-toggle') as HTMLButtonElement
    await press(toggle)
    const details = detailsNamed(dock.dialog(), '连接与授权')
    await press(details.querySelector('summary') as HTMLElement)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(details.open).toBe(true)
    act(() => { body.scrollTop = 140; toggle.focus() })

    jobs = [{ ...jobs[0]!, updatedAt: T0 + 500, trace: { ...jobs[0]!.trace, steps: [...jobs[0]!.trace.steps, { phase: 'first-output', at: T0 + 400 }] } }]
    await poll(dock, 2)
    expect(dock.dialog().querySelector('.hb-body')).toBe(body)
    expect(body.scrollTop).toBe(140)
    expect(document.activeElement).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(details.open).toBe(true)

    // A manual refresh keeps its own button focusable (aria-disabled, not disabled) while it runs.
    const refresh = buttonNamed(dock.dialog(), '刷新状态')
    act(() => { refresh.focus() })
    await press(refresh)
    expect(textOf(dock.dialog())).toContain('状态已刷新。')
    // A refresh never adds a separate notice above the scrollport.
    expect(dock.dialog().querySelector('.hb-flash .hb-notice')).toBeNull()
    expect(textOf(dock.dialog().querySelector('.hb-header')!)).toContain('状态已刷新。')
    expect(dock.dialog().contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(refresh)
    expect(body.scrollTop).toBe(140)
  })

  it('刷新不清空正在输入的别名与（模拟环境）校验码', async () => {
    vi.useFakeTimers()
    let state: BridgeView = liveView({ sessionId: 'u023-input' })
    const dock = await createDock({ sessionId: 'u023-input', respond: async () => ({ ok: true, value: state }) })
    await dock.openModal()
    await typeNative(fieldLabelled(dock.dialog(), '会话别名'), '前端调试')
    await press(buttonNamed(dock.dialog(), '刷新状态'))
    expect(fieldLabelled(dock.dialog(), '会话别名').value).toBe('前端调试')

    state = enabledLiveView({ sessionId: 'u023-input', simulation: true, provider: 'smart-flash', pending: { id: 'req-keep', code: '482913' } })
    await press(buttonNamed(dock.dialog(), '刷新状态'))
    await typeNative(fieldLabelled(dock.dialog(), 'T3 显示的校验码'), '4829')
    await poll(dock, 3)
    expect(fieldLabelled(dock.dialog(), 'T3 显示的校验码').value).toBe('4829')
  })

  it('轮询失败保留上次确认的时间和任务，提醒重试；轮询恢复后清除告警并更新确认时间', async () => {
    vi.useFakeTimers()
    let failing = false
    const dock = await createDock({
      sessionId: 'u023-stale',
      async respond(sessionId) {
        if (failing) return { ok: false, error: new Error('CLOSED') }
        return { ok: true, value: enabledLiveView({ sessionId, connected: true, allowSend: true, jobs: [{ id: 'SF-seen-1', state: 'completed', updatedAt: T0 }] }) }
      },
    })
    await dock.openModal()
    const dialog = dock.dialog()
    const readout = dialog.querySelector('.hb-readout')!
    const alert = readout.querySelector('.hb-read-error')!
    const confirmed = dialog.querySelector('time') as HTMLTimeElement
    const at = confirmed.dateTime
    const chip = () => textOf(dialog.querySelector('.hb-header .hb-chip')!)
    expect(chip()).toMatch(/^已连接 T3 · /)

    failing = true
    await poll(dock)
    expect(chip()).toBe('连接未确认')
    expect(confirmed.dateTime).toBe(at)
    expect(alert.getAttribute('role')).toBe('alert')
    expect(textOf(alert)).toBe('刷新失败：桥接插件没在运行，可能正在重新加载，请稍后再试。')
    expect(textOf(dialog)).toContain('SF-seen-1')
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 状态未确认')

    failing = false
    await poll(dock)
    expect(chip()).toMatch(/^已连接 T3 · /)
    expect(dialog.querySelector('.hb-readout')).toBe(readout)
    expect(textOf(alert)).toBe('')
    expect(confirmed.dateTime).not.toBe(at)
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 已连接')
  })

  it('真实客户端读取超时再重试：同一按钮保留焦点，直到成功才替换读数和确认时间', async () => {
    vi.useFakeTimers({ now: T0 })
    const sessionId = 'r6-refresh-retry'
    const old = withMeters({ ollama: { includedUsd: 25, allowanceUsd: 50, eligible: true, checkedAt: T0 } }, {
      sessionId, jobs: [{ id: 'SF-refresh-keep', state: 'completed', updatedAt: T0, trace: completedTrace('SF-refresh-keep', T0) }],
    })
    const failed = Promise.withResolvers<{ ok: false; error: Error }>()
    const retry = Promise.withResolvers<{ ok: true; value: BridgeView }>()
    const outcomes = [Promise.resolve({ ok: true as const, value: old }), failed.promise, retry.promise]
    const dock = await createDock({ sessionId, respond: async () => outcomes.shift()! })
    await dock.openModal()
    const dialog = dock.dialog()
    const time = dialog.querySelector('time') as HTMLTimeElement
    const refresh = buttonNamed(dialog, '刷新状态')
    const close = buttonNamed(dialog, '关闭面板')
    const body = dialog.querySelector<HTMLElement>('.hb-body')!
    const anchor = dialog.querySelector('.hb-job-head')
    const readout = dialog.querySelector('.hb-readout')!
    const alert = readout.querySelector('.hb-read-error')!
    const space = () => {
      expect(document.activeElement).toBe(refresh)
      expect(dialog.querySelector('.hb-refresh')).toBe(refresh)
      expect(dialog.querySelector('.hb-close')).toBe(close)
      expect(dialog.querySelector('.hb-body')).toBe(body)
      expect(dialog.querySelector('.hb-job-head')).toBe(anchor)
      expect(dialog.querySelector('.hb-readout')).toBe(readout)
      expect(body.scrollTop).toBe(140)
    }
    const retained = () => {
      space()
      expect(time.dateTime).toBe(new Date(T0).toISOString())
      expect(textOf(meterOf(dialog, 'Ollama Cloud'))).toContain('剩余 50%')
    }
    act(() => { body.scrollTop = 140; refresh.focus() })

    await press(refresh)
    expect(refresh.getAttribute('aria-disabled')).toBe('true')
    retained()
    await act(async () => { failed.resolve({ ok: false, error: new Error('读取超时') }); await settleMicrotasks() })
    expect(alert.getAttribute('role')).toBe('alert')
    expect(textOf(alert)).toBe('刷新失败：读取超时。')
    expect(textOf(dialog)).toContain('连接未确认')
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 状态未确认')
    retained()

    await press(refresh)
    expect(textOf(readout)).toContain('正在重试，仍显示上次确认的状态')
    expect(textOf(dialog)).toContain('连接未确认')
    retained()
    vi.setSystemTime(T0 + 1000)
    await act(async () => {
      retry.resolve({ ok: true, value: { ...old, route: withMeters({
        ollama: { includedUsd: 10, allowanceUsd: 50, eligible: true, checkedAt: T0 + 1000 },
      }).route } })
      await settleMicrotasks()
    })
    space()
    expect(time.dateTime).toBe(new Date(T0 + 1000).toISOString())
    expect(textOf(meterOf(dialog, 'Ollama Cloud'))).toContain('剩余 20%')
    expect(textOf(alert)).toBe('')
    expect(textOf(dialog)).toContain('状态已刷新。')
    expect(dock.calls.map(c => c.action.kind)).toEqual(['read', 'read', 'read'])
  })

  it('面板内手动刷新失败同样标记为未确认，直到宿主给出新的状态', async () => {
    let fail = true
    const { host, render } = mountPanel(enabledLiveView({ connected: true }), async action => {
      if (action.kind === 'read' && fail) throw new Error('主控离线')
    })
    await press(buttonNamed(host, '刷新状态'))
    expect(textOf(host)).toContain('刷新失败：主控离线')
    expect(textOf(host.querySelector('.hb-header .hb-chip')!)).toBe('连接未确认')
    fail = false
    render(enabledLiveView({ connected: true }))
    expect(textOf(host.querySelector('.hb-header .hb-chip')!)).toMatch(/^已连接 T3 · /)
    expect(textOf(host.querySelector('.hb-header')!)).toContain('更新')
    expect(textOf(host)).not.toContain('主控离线')
  })

  it('关闭期间不刷新，入口不再声称在线；切换会话立即清空旧数据', async () => {
    const dock = await createDock({
      sessionId: 'u023-alpha',
      respond: async sessionId => ({
        ok: true,
        value: enabledLiveView({ sessionId, alias: `link-${sessionId}`, connected: sessionId === 'u023-alpha', jobs: sessionId === 'u023-alpha' ? [{ id: 'SF-alpha-only', state: 'completed', updatedAt: T0 }] : [] }),
      }),
    })
    await dock.openModal()
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 已连接')
    await press(buttonNamed(dock.dialog(), '关闭面板'))
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接')
    expect(dock.trigger().className).not.toContain('hb-open--connected')

    await dock.renderSession('u023-beta')
    expect(textOf(dock.container)).not.toContain('SF-alpha-only')
    expect(textOf(dock.container)).not.toContain('link-u023-alpha')
    await dock.openModal()
    expect(textOf(dock.dialog())).not.toContain('SF-alpha-only')
    expect(textOf(dock.dialog())).toContain('link-u023-beta')
  })
})

describe('R6.026 · 按键刷新与待核实任务', () => {
  it('第四条时间线聚焦时 Shift+R 原位刷新，编辑输入、IME、连按和 Esc 分层不受干扰', async () => {
    vi.useFakeTimers()
    const sessionId = 'r6-read-key'
    const jobs = Array.from({ length: 4 }, (_, i) => {
      const id = `SF-key-${i + 1}`
      return { id, state: 'completed', updatedAt: T0 - i * 1000, trace: completedTrace(id, T0 - i * 1000) }
    })
    const dock = await createDock({
      sessionId,
      respond: async () => ({ ok: true, value: enabledLiveView({ sessionId, jobs, pending: { id: 'key-pair', code: '482913' } }) }),
    })
    await dock.openModal()
    const dialog = dock.dialog()
    const body = dialog.querySelector<HTMLElement>('.hb-body')!
    const input = fieldLabelled(dialog, 'T3 显示的校验码')
    const timeline = dialog.querySelectorAll<HTMLButtonElement>('button.hb-trace-toggle')[3]!
    const key = async (target: HTMLElement, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', {
        key: 'R', shiftKey: true, bubbles: true, cancelable: true, ...init,
      })
      await act(async () => { target.dispatchEvent(event); await settleMicrotasks() })
      return event
    }
    expect(textOf(timeline.closest('.hb-job')!)).toContain('SF-key-4')
    expect(buttonNamed(dialog, '刷新状态').title).toContain('Shift+R')
    expect(buttonNamed(dialog, '刷新状态').hasAttribute('aria-keyshortcuts')).toBe(false)
    expect(timeline.title).toContain('Shift+R')
    expect(timeline.getAttribute('aria-keyshortcuts')).toBe('Shift+R')
    act(() => input.focus())
    expect((await key(input)).defaultPrevented).toBe(false)
    expect((await key(dock.trigger())).defaultPrevented).toBe(false)
    await press(timeline)
    act(() => { body.scrollTop = 320; timeline.focus() })
    expect((await key(timeline, { isComposing: true })).defaultPrevented).toBe(false)
    expect((await key(timeline, { ctrlKey: true })).defaultPrevented).toBe(false)
    expect((await key(timeline, { key: 'r', shiftKey: false })).defaultPrevented).toBe(false)
    expect(dock.calls).toHaveLength(1)
    expect((await key(timeline)).defaultPrevented).toBe(true)
    await key(timeline, { repeat: true })
    expect(dock.calls.map(c => c.action.kind)).toEqual(['read', 'read'])
    expect(document.activeElement).toBe(timeline)
    expect(body.scrollTop).toBe(320)
    expect(timeline.getAttribute('aria-expanded')).toBe('true')
    await dispatchKey(timeline, 'Escape')
    expect(timeline.getAttribute('aria-expanded')).toBe('false')
    expect(dialog.hasAttribute('open')).toBe(true)
    expect(document.activeElement).toBe(timeline)
    await dispatchKey(timeline, 'Escape')
    expect(dialog.hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(dock.trigger())
  })

  it.each([false, true])('待核实（需复核=%s）在错误和时间线之间给出明确信息且不重复', needsReview => {
    const id = 'SF-uncertain'
    const { host } = mountPanel(enabledLiveView({ jobs: [{
      id, state: 'uncertain', error: 'EXECUTION_TIMEOUT', needsReview, updatedAt: T0,
      trace: { ...completedTrace(id, T0), state: 'uncertain' },
    }] }))
    const next = host.querySelector('.hb-job-next')!
    // 错误在时间线前；需复核时顶部横幅已给「先到对话确认已停，不要重发」，行内给出原因和确认提示
    expect(textOf(next)).toContain('执行阶段超时')
    expect(next.nextElementSibling?.querySelector('.hb-trace')).not.toBeNull()
    if (needsReview) {
      expect(textOf(host.querySelector('.hb-read-note')!)).toContain('先到对话确认已停，不要重发')
      expect(textOf(next)).toContain('确认已停后再继续')
    } else {
      expect(textOf(next)).toContain('执行阶段超时')
    }
  })
})

describe('0.2.3 · 入口读屏文字不重复', () => {
  it('已记住本机：打开与关闭后读屏文字中每个短语只出现一次，按钮本身不带 title', async () => {
    let connected = false
    const dock = await createDock({
      sessionId: 'u023-a11y',
      respond: async sessionId => ({ ok: true, value: enabledLiveView({ sessionId, remembered: true, connected, allowSend: true }) }),
    })
    const spoken = () => textOf(dock.trigger())
    const once = (text: string) => {
      for (const phrase of ['桥接', '已记住本机', '仅当前会话', '真实订阅']) {
        expect(text.split(phrase).length - 1, `${phrase} in ${text}`).toBeLessThanOrEqual(1)
      }
    }
    await dock.openModal()
    expect(spoken()).toBe('桥接 · 已记住本机（仅当前会话）')
    once(spoken())
    expect(dock.trigger().hasAttribute('title')).toBe(false)
    once(dock.trigger().querySelector('.hb-open-text')?.getAttribute('title') ?? '')

    connected = true
    await press(buttonNamed(dock.dialog(), '刷新状态'))
    expect(spoken()).toBe('桥接 · 已连接（已记住本机，仅当前会话）')
    once(spoken())

    await press(buttonNamed(dock.dialog(), '关闭面板'))
    // Closed: only the lasting choice remains, never a live "已连接".
    expect(spoken()).toBe('桥接 · 已记住本机（仅当前会话）')
    once(spoken())
  })
})

describe('0.2.3 · U1 已记住本机且当前无活跃客户端', () => {
  it('连接按需开关不挤动上次成功，重启后保留原任务自己的端点', () => {
    const id = 'SF-history'
    const jobs = [{ id, state: 'completed', updatedAt: T0, trace: { ...completedTrace(id, T0), endpoint: 'ollama-1' } }]
    const snapshot = enabledLiveView({ remembered: true, connected: false, allowSend: true, jobs,
      route: { ...ROUTE_BASE, lastUsed: undefined } as BridgeView['route'] })
    const { host, render } = mountPanel(snapshot)
    const summary = () => textOf(host.querySelector('.hb-details .hb-details-body')!)
    const previous = summary()
    expect(previous).toContain('ollama-1')
    expect(textOf(host.querySelector('.hb-route')!)).toContain('本次启动后暂无')
    render({ ...snapshot, connected: true })
    expect(summary()).toBe(previous)
    render({ ...snapshot, connected: true, route: ROUTE_BASE as BridgeView['route'] })
    expect(summary()).toBe(previous)
  })
  it('主状态为「随时可用 · T3 发单时自动连上」，补充「当前无活跃客户端」；不出现断开/未连接告警，也不称在线', async () => {
    const lastLink = { reason: 'link-lost' as const, endedAt: T0 }
    const dock = await createDock({
      sessionId: 'u023-u1',
      respond: async sessionId => ({
        ok: true,
        value: { ...enabledLiveView({ sessionId, remembered: true, connected: false, allowSend: true, jobs: [{ id: 'SF-u1-done', state: 'completed', updatedAt: T0 }] }), lastLink },
      }),
    })
    await dock.openModal()
    const header = dock.dialog().querySelector('.hb-header')!
    const chip = header.querySelector('.hb-chip')!
    expect(textOf(chip)).toBe('随时可用 · T3 发单时自动连上')
    expect(chip.className).toContain('hb-tone--ok')
    const text = textOf(dock.dialog())
    expect(text.match(/现在没有 T3 连着/g)).toHaveLength(1)
    expect(text).toContain('随时可用 · T3 发单时自动连上')
    for (const alarm of ['当前已断开', '当前未连接', '连接意外中断', '已连接', '授权已失效']) expect(text).not.toContain(alarm)
    expect(dock.dialog().querySelector('.hb-body .hb-banner.hb-tone--err, .hb-body .hb-banner.hb-tone--warn')).toBeNull()
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 已记住本机')
    expect(text).toContain('上次成功')
  })

  it('仍有任务运行时只说明「当前无活跃客户端」与任务状态；普通连接的断开与撤回提示不受影响', () => {
    const running = [{ id: 'SF-u1-run', state: 'running', updatedAt: T0 }]
    const remembered = mountPanel(enabledLiveView({ remembered: true, connected: false, jobs: running }))
    const text = textOf(remembered.host)
    expect(text).toContain('仍有任务在跑。用原任务号查，不要换号重发。')
    expect(text.match(/现在没有 T3 连着/g)).toHaveLength(1)
    expect(text).not.toContain('T3 未连接')
    expect(text).not.toContain('断开不等于已完成')

    const ordinary = mountPanel({ ...enabledLiveView({ connected: false, jobs: running }), lastLink: { reason: 'link-lost', endedAt: T0 } } as BridgeView)
    expect(textOf(ordinary.host)).toContain('T3 没连着，仍有任务在跑。断开不等于完成')
    expect(textOf(ordinary.host)).toContain('当前已断开 · 连接意外中断')
    const revoked = mountPanel({ ...enabledLiveView({ connected: false }), lastLink: { reason: 'revoked', endedAt: T0 } } as BridgeView)
    expect(textOf(revoked.host)).toContain('当前已断开 · 授权已撤销')
  })
})

describe('0.2.3 · 用量与 Flash 显示剩余：Go 100−percent，Ollama 按余额；缺字段、真实零、过期各自明确', () => {
  it('新鲜读数：Go 已用 18% 显示剩余 82%；Ollama 余额 US$57.80323 / US$100 向下取整显示剩余 57% 且金额只保留两位', () => {
    const now = Date.now()
    const { host } = mountPanel(withMeters({
      go: { eligible: true, checkedAt: now - 2_000, windows: [{ key: 'rolling', percent: 18, status: 'ok' }, { key: 'weekly', percent: 0, status: 'ok' }] },
      ollama: { eligible: true, checkedAt: now - 2_000, includedUsd: 57.80323, allowanceUsd: 100 },
    }))
    const go = meterOf(host, 'OpenCode Go')
    expect(textOf(go)).toContain('5 小时 剩余 82%')
    expect(textOf(go)).toContain('周 剩余 100%')
    expect(go.classList.contains('hb-meter--stale')).toBe(false)
    expect(textOf(go)).not.toContain('读数已过期')
    expect((go.querySelector('.hb-bar-fill') as HTMLElement).style.width).toBe('82%')
    const ollama = meterOf(host, 'Ollama Cloud')
    expect(textOf(ollama)).toContain('套餐 剩余 57%')
    expect(textOf(ollama)).toContain('$57.80 / $100.00')
    expect(textOf(host)).not.toContain('57.80323')
    expect(textOf(host)).not.toContain('已用')
  })

  it('真实零与缺字段分开：Go 用满显示已用完与剩余 0%，Ollama 余额 0 显示已用完与 $0.00 / $20.00；缺余额写「余额未报告」，缺整项写「未返回用量」', () => {
    const now = Date.now()
    const zero = mountPanel(withMeters({
      go: { eligible: false, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE', checkedAt: now - 1_000, windows: [{ key: 'rolling', percent: 100, status: 'ok' }] },
      ollama: { eligible: false, checkedAt: now - 1_000, includedUsd: 0, allowanceUsd: 20 },
    }))
    expect(textOf(meterOf(zero.host, 'OpenCode Go'))).toContain('已用完')
    expect(textOf(meterOf(zero.host, 'OpenCode Go'))).toContain('5 小时 剩余 0%')
    expect(textOf(meterOf(zero.host, 'Ollama Cloud'))).toContain('已用完')
    expect(textOf(meterOf(zero.host, 'Ollama Cloud'))).toContain('套餐 剩余 0% $0.00 / $20.00')

    const missing = mountPanel(withMeters({ go: { eligible: true, checkedAt: now - 1_000 } }))
    expect(textOf(meterOf(missing.host, 'OpenCode Go'))).toContain('未返回额度明细')
    expect(textOf(meterOf(missing.host, 'Ollama Cloud'))).toContain('未返回用量')
    expect(textOf(missing.host)).not.toContain('剩余 0%')
    expect(textOf(missing.host)).not.toContain('$0.00')

    const noBalance = mountPanel(withMeters({ ollama: { eligible: true, checkedAt: now - 1_000, windows: [] } }))
    expect(textOf(meterOf(noBalance.host, 'Ollama Cloud'))).toContain('余额未报告')
  })

  it('宿主标记 stale（额度服务暂时失败，保留上次读数）：显示灰态「待刷新」、读数时间与失败时间，绝不称「订阅可用」', () => {
    const now = Date.now()
    const { host } = mountPanel(withMeters({
      go: {
        eligible: false, stale: true, reason: 'TIMEOUT',
        checkedAt: now - 10 * 60_000, lastAttemptAt: now - 30_000,
        windows: [{ key: 'rolling', percent: 30, status: 'ok' }],
      },
    }))
    const go = meterOf(host, 'OpenCode Go')
    expect(go.classList.contains('hb-meter--stale')).toBe(true)
    expect(textOf(go)).toContain('待刷新')
    expect(textOf(go)).toContain('5 小时 剩余 70%')
    expect(textOf(go)).toContain('查询')
    expect(textOf(go)).toContain('重查失败')
    expect(textOf(go)).not.toContain('可用')
    expect(textOf(host)).toContain('灰色为上次读数')
  })

  it('面板自行判定过期：超过 2 分钟、接近额度边缘超过 30 秒、窗口已重置、缺读数时间或时间在未来，均显示「待刷新」且不称「订阅可用」', () => {
    const now = Date.now()
    const cases: Array<[string, Record<string, unknown>]> = [
      ['超过 2 分钟', { eligible: true, checkedAt: now - 3 * 60_000, windows: [{ key: 'rolling', percent: 20, status: 'ok' }] }],
      ['接近边缘', { eligible: true, checkedAt: now - 45_000, windows: [{ key: 'rolling', percent: 80, status: 'ok' }] }],
      ['窗口已重置', { eligible: true, checkedAt: now - 5_000, windows: [{ key: 'rolling', percent: 40, status: 'ok', resetsAt: new Date(now - 1_000).toISOString() }] }],
      ['缺读数时间', { eligible: true, windows: [{ key: 'rolling', percent: 40, status: 'ok' }] }],
      ['时间在未来', { eligible: true, checkedAt: now + 60_000, windows: [{ key: 'rolling', percent: 40, status: 'ok' }] }],
    ]
    for (const [label, meter] of cases) {
      const { host } = mountPanel(withMeters({ go: meter }))
      const go = meterOf(host, 'OpenCode Go')
      expect(textOf(go), label).toContain('待刷新')
      expect(textOf(go), label).not.toContain('订阅可用')
    }
    // The same edge reading 10 s old is still current.
    const fresh = mountPanel(withMeters({ go: { eligible: true, checkedAt: now - 10_000, windows: [{ key: 'rolling', percent: 80, status: 'ok' }] } }))
    expect(meterOf(fresh.host, 'OpenCode Go').classList.contains('hb-meter--stale')).toBe(false)
    expect(textOf(meterOf(fresh.host, 'OpenCode Go'))).toContain('剩余 20%')
  })
})

describe('0.2.3 · 长 ID 可复制但不挤占常用信息', () => {
  it('任务编号保持完整文本（视觉截断）并可一键复制；剪贴板被拒时选中完整编号', async () => {
    const id = 'R6-022-auto-001-7f3c2a9e-51b4-4d0c-9b7e-long-identifier'
    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    cleanups.push(() => { Reflect.deleteProperty(navigator, 'clipboard') })
    const { host } = mountPanel(enabledLiveView({ connected: true, jobs: [{ id, state: 'completed', updatedAt: T0, trace: { ...completedTrace(id, T0), endpoint: 'go-1' } }] }))
    const row = host.querySelector('li.hb-job') as HTMLElement
    expect(row.querySelector('.hb-job-id')?.textContent).toBe(id)
    expect(row.querySelector('.hb-job-id')?.getAttribute('title')).toBe(id)
    // State, endpoint and time share the line with the id; the id is what gives way.
    expect(textOf(row.querySelector('.hb-job-head')!)).toContain('已完成')
    expect(textOf(row.querySelector('.hb-trace-line')!)).toContain('go-1')

    const copy = row.querySelector('button.hb-copy') as HTMLButtonElement
    expect(copy.getAttribute('aria-label')).toBe('复制任务编号')
    await press(copy)
    expect(writeText).toHaveBeenCalledWith(id)
    expect(textOf(host.querySelector('.hb-flash')!)).toContain('已复制任务编号。')

    writeText.mockRejectedValueOnce(new Error('denied'))
    await press(copy)
    expect(window.getSelection()?.toString()).toBe(id)
    expect(textOf(host.querySelector('.hb-flash')!)).toContain('已选中任务编号，请按 Ctrl+C 复制。')
  })
})

describe('0.2.3 · 「管理连接」层级：Esc 先收起、动作后焦点不丢', () => {
  it('Esc 在底栏内只收起管理区，其他位置的 Esc 照常关闭对话框；断开成功后管理区收起、焦点回到「管理连接」', async () => {
    let connected = true
    const dock = await createDock({
      sessionId: 'u023-manage',
      async respond(sessionId, action) {
        if (action.kind === 'disconnect') connected = false
        return { ok: true, value: enabledLiveView({ sessionId, connected, allowSend: connected }) }
      },
    })
    await dock.openModal()
    await openManage(dock.dialog())
    const toggle = buttonNamed(dock.dialog(), '管理连接')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(dock.dialog().querySelector('.hb-manage')?.getAttribute('role')).toBe('group')
    expect(textOf(dock.dialog().querySelector('.hb-manage')!)).toContain('断开不等于任务已完成')

    // IME composition in progress: Esc is left alone entirely.
    const imeEsc = await dispatchKey(buttonNamed(dock.dialog(), '断开连接'), 'Escape', { isComposing: true, keyCode: 229 })
    expect(imeEsc.defaultPrevented).toBe(false)
    expect(hasButton(dock.dialog(), '断开连接')).toBe(true)

    const esc = await dispatchKey(buttonNamed(dock.dialog(), '断开连接'), 'Escape')
    expect(esc.defaultPrevented).toBe(true)
    expect(dock.dialog().hasAttribute('open')).toBe(true)
    expect(hasButton(dock.dialog(), '断开连接')).toBe(false)
    expect(document.activeElement).toBe(toggle)

    await openManage(dock.dialog())
    await press(buttonNamed(dock.dialog(), '断开连接'))
    expect(textOf(dock.dialog())).toContain('已断开 T3 连接。')
    expect(buttonNamed(dock.dialog(), '管理连接').getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(buttonNamed(dock.dialog(), '管理连接'))

    // Esc on the body closes the dialog as before.
    await dispatchKey(dock.dialog().querySelector('.hb-body')!, 'Escape')
    expect(dock.dialog().hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(dock.trigger())
  })

  it('读取完成替换加载框后，焦点留在对话框内（Esc 可达），不会掉到页面', async () => {
    let held: ((value: unknown) => void) | undefined
    const dock = await createDock({
      sessionId: 'u023-focus',
      respond: async sessionId => ({ ok: true, value: await new Promise(resolve => { held = () => resolve(enabledLiveView({ sessionId })) }) }),
    })
    await dock.openModal()
    const loadingClose = dock.dialog().querySelector('.hb-header button[aria-label="关闭面板"]') as HTMLButtonElement
    act(() => { loadingClose.focus() })
    await act(async () => { held?.(undefined); await settleMicrotasks() })
    expect(dock.dialog().querySelector('.hb-panel')).not.toBeNull()
    expect(dock.dialog().contains(document.activeElement)).toBe(true)
    await dispatchKey(document.activeElement!, 'Escape')
    expect(dock.dialog().hasAttribute('open')).toBe(false)
  })
})
