// @vitest-environment jsdom
/**
 * Bilingual Chinese / English UI tests for BridgePanel, TraceView, and Settings page (index.tsx).
 *
 * Verifies:
 * 1. Default Chinese mode renders identically with 100% compatibility.
 * 2. Clicking `data-hb="lang-toggle"` switches the entire panel (title -> "T3 Task Bridge",
 *    subscriptions, tasks, review confirmation, connection & access settings, diagnostics,
 *    rules, manage connection, and TraceView) to English and persists `'en'` in localStorage.
 * 3. Clicking `data-hb="lang-toggle"` again restores Chinese cleanly.
 * 4. Settings page and panel stay synchronized in real time when toggled from either side.
 * 5. Setting `document.documentElement.lang = 'en'` automatically starts in English mode.
 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { TraceView, type JobTrace } from '../src/client/TraceView.tsx'
import { LOCALE_STORAGE_KEY, getUiLocale, resetUiLocaleForTest } from '../src/client/i18n.ts'
import { T0, enabledLiveView, mountRealDock, settleMicrotasks } from './suites/first-run/harness.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const INTRO_KEY = 'harness-bridge:parallel-intro-0219'
const cleanups: (() => void)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  resetUiLocaleForTest()
  localStorage.clear()
  document.documentElement.lang = ''
  vi.restoreAllMocks()
})

const tick = () => new Promise<void>(r => setTimeout(r, 0))
const textOf = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

/** Visible text inside `root` excluding the `EN / 中文` language toggle button itself. */
function textWithoutLangToggle(root: HTMLElement): string {
  const clone = root.cloneNode(true) as HTMLElement
  for (const btn of clone.querySelectorAll('[data-hb="lang-toggle"]')) btn.remove()
  // DSH 的模型菜单在英文界面也写「智能订阅」，叫人去选时要照它的真名写。
  return textOf(clone).replaceAll('Flash 1214 · 智能订阅', 'Flash 1214')
}

function richView(over: Partial<BridgeView> = {}): BridgeView {
  const completedTrace: JobTrace = {
    id: 'job-done-001',
    state: 'completed',
    endpoint: 'go-1',
    steps: [
      { phase: 'queued', at: T0 },
      { phase: 'running', at: T0 + 2_000 },
      { phase: 'first-output', at: T0 + 4_000 },
      { phase: 'completed', at: T0 + 11_000 },
    ],
  }
  return {
    sessionId: 'i18n-session-01',
    simulation: false,
    available: true,
    busy: false,
    provider: 'smart-flash-live',
    model: 'flash-1214',
    enabled: true,
    alias: 'dsh-0123456789abcdef01234567',
    connected: true,
    allowSend: true,
    remembered: true,
    remember: {
      grant: {
        sessionId: 'i18n-session-01',
        sessionLabel: 'Workspace Main',
        isCurrentSession: true,
        write: true,
        rememberedAt: T0 - 120_000,
      },
      hasCompletedJob: true,
      eligible: true,
      needsRememberedArg: false,
    },
    parallel: {
      enabled: true,
      max: 4,
      effective: 4,
      available: true,
      running: 0,
      queued: 0,
      folders: true,
    },
    host: {
      bridgeVersion: '0.4.103',
      flashAvailable: true,
      capabilities: [
        { id: 'smart-flash.subscriptions', available: true, version: '0.6.13' },
        { id: 'bridge.plugin', available: true, version: '0.4.103' },
      ],
    },
    route: {
      simulation: false,
      protocol: 1,
      mode: 'auto',
      lastUsed: 'go-1',
      meters: {
        go: {
          eligible: true,
          checkedAt: T0 - 5_000,
          windows: [{ key: 'rolling', percent: 25, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }],
        },
        ollama: {
          eligible: true,
          checkedAt: T0 - 5_000,
          includedUsd: 16,
          allowanceUsd: 20,
        },
      },
      accounts: [
        {
          route: 'go',
          group: 'g1',
          label: 'Go Primary',
          meter: {
            eligible: true,
            checkedAt: T0 - 5_000,
            windows: [{ key: 'rolling', percent: 25, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }],
          },
        },
        {
          route: 'go',
          group: 'g2',
          label: 'Go Backup',
          meter: {
            eligible: true,
            checkedAt: T0 - 5_000,
            windows: [{ key: 'rolling', percent: 10, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }],
          },
        },
      ],
    } as BridgeView['route'],
    jobs: [
      {
        id: 'job-review-001',
        state: 'uncertain',
        needsReview: true,
        error: 'PREVIOUS_OWNER_LOST',
        startedAt: T0 - 30_000,
        updatedAt: T0 - 1_000,
      },
      {
        id: 'job-done-001',
        state: 'completed',
        updatedAt: T0 - 10_000,
        trace: completedTrace,
      },
    ],
    ...over,
  }
}

function mountPanel(initial: BridgeView, impl?: (a: PanelAction) => Promise<BridgeView | void>) {
  let current = initial
  const send = vi.fn(async (a: PanelAction) => (await impl?.(a)) ?? current)
  const close = vi.fn()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (v: BridgeView) => {
    current = v
    act(() => root.render(<BridgePanel view={v} send={send} close={close} />))
  }
  render(initial)
  cleanups.push(() => act(() => root.unmount()))
  return { host, send, close, render }
}

async function press(el: Element) {
  await act(async () => {
    ;(el as HTMLElement).click()
    await tick()
  })
}

describe('Harness Bridge 中英双语切换（BridgePanel / TraceView / Settings）', () => {
  it('默认中文态完全正常，点 lang-toggle 切英文并落盘 localStorage，再点切回中文恢复原状', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')

    const { host } = mountPanel(richView())
    const panel = host.querySelector<HTMLElement>('[data-hb="panel"]')!
    const toggleBtn = () => host.querySelector<HTMLButtonElement>('[data-hb="lang-toggle"]')!

    // 1. 默认中文态
    expect(getUiLocale()).toBe('zh')
    expect(panel.getAttribute('lang')).toBe('zh-CN')
    expect(textOf(host.querySelector('[data-hb="title"]'))).toBe('任务桥接')
    expect(textOf(toggleBtn())).toBe('EN')
    expect(toggleBtn().classList.contains('hb-lang-btn')).toBe(true)
    expect(textOf(host.querySelector('.hb-usage'))).toContain('订阅剩余')
    expect(textOf(host.querySelector('.hb-jobs-section'))).toContain('任务')
    expect(textOf(host.querySelector('[data-hb="manage-toggle"]'))).toBe('管理连接')
    expect(textOf(host.querySelector('[data-hb="footer-close"]'))).toBe('关闭')

    // 确认语言按钮位于刷新按钮左侧
    const refreshBtn = host.querySelector<HTMLButtonElement>('[data-hb="refresh"]')!
    expect(toggleBtn().compareDocumentPosition(refreshBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // 展开所有可展开区（连接与授权、诊断、规则、待核实确认框、管理连接、TraceView 详情）
    for (const details of host.querySelectorAll<HTMLDetailsElement>('details.hb-details')) {
      details.open = true
      await act(async () => {
        details.dispatchEvent(new Event('toggle'))
        await tick()
      })
    }
    await press(host.querySelector('[data-hb="manage-toggle"]')!)
    await press(host.querySelector('.hb-trace-toggle')!)
    const reconcileOpener = [...host.querySelectorAll('button')].find(b => textOf(b) === '已停止，继续会话…')!
    await press(reconcileOpener)
    expect(textOf(host)).toContain('我看过了，已停止')

    // 2. 点击切换到英文
    await press(toggleBtn())
    expect(getUiLocale()).toBe('en')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en')
    expect(panel.getAttribute('lang')).toBe('en')
    expect(textOf(host.querySelector('[data-hb="title"]'))).toBe('Task Bridge')
    expect(textOf(toggleBtn())).toBe('中文')

    const enText = textWithoutLangToggle(panel)
    // 订阅区、任务区、待核实确认框、设置项、诊断、规则、管理连接与时间线全为英文
    expect(enText).toContain('Subscriptions')
    expect(enText).toContain('OpenCode Go · 2 accounts')
    expect(enText).toContain('Tasks')
    expect(enText).toContain('Verified, it stopped')
    expect(enText).toContain('Not yet')
    expect(enText).toContain('Connection & access')
    expect(enText).toContain('Allow T3 to run parallel tasks')
    expect(enText).toContain('Allow T3 to pick folders')
    expect(enText).toContain('Diagnostics')
    expect(enText).toContain('Smart routing (read-only)')
    expect(enText).toContain('Host diagnostics')
    expect(enText).toContain('Rules')
    expect(enText).toContain('Manage connection')
    expect(enText).toContain('Remembered session')
    expect(enText).toContain('Change permission')
    expect(enText).toContain('Revoke remembered device')
    expect(enText).toContain('Disable and revoke all access')
    expect(enText).toContain('Details')
    expect(enText).toContain('Queued')
    expect(enText).toContain('Execution started')
    expect(enText).toContain('First output')
    expect(enText).toContain('Completed')
    expect(textOf(host.querySelector('[data-hb="footer-close"]'))).toBe('Close')
    // 英文模式下（除切换按钮「中文」外）整张面板零残留汉字
    expect(enText.match(/.{0,20}[\u4e00-\u9fff]+.{0,20}/g)).toBeNull()

    // 3. 再次点击切回中文恢复原状
    await press(toggleBtn())
    expect(getUiLocale()).toBe('zh')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh')
    expect(panel.getAttribute('lang')).toBe('zh-CN')
    expect(textOf(host.querySelector('[data-hb="title"]'))).toBe('任务桥接')
    expect(textOf(toggleBtn())).toBe('EN')
    expect(textOf(host.querySelector('.hb-usage'))).toContain('订阅剩余')
    expect(textOf(host.querySelector('[data-hb="manage-toggle"]'))).toBe('管理连接')
    expect(textOf(host.querySelector('[data-hb="footer-close"]'))).toBe('关闭')
    expect(textOf(host)).toContain('我看过了，已停止')
    expect(textOf(host)).toContain('T3 可以同时派多笔')
  })

  it('设置页与面板通过全局 lang-toggle 实时双向联动，输入栏按钮也同步切换 桥接 / Bridge', async () => {
    const view = enabledLiveView({
      sessionId: 'i18n-sync-sess',
      route: { simulation: false, mode: 'auto', protocol: 1, meters: {}, officialBalanceServesT3: false },
      connected: true,
      allowSend: true,
      remembered: true,
      parallel: { enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0, folders: false },
    })
    const dock = await mountRealDock({
      sessionId: 'i18n-sync-sess',
      async respond() { return { ok: true, value: view } },
    })
    cleanups.push(() => { void dock.dispose() })

    const dockReg = dock.registrations.find(r => r.def.name === 'conversation.input.right')!
    const settingsReg = dock.registrations.find(r => r.def.name === 'settings.section')!
    await act(async () => {
      dock.root.render(<>
        <dockReg.Component {...dockReg.def.inject('i18n-sync-sess')} />
        <settingsReg.Component {...settingsReg.def.inject('')} />
      </>)
      await settleMicrotasks()
    })

    const settings = () => dock.container.querySelector<HTMLElement>('[data-hb="settings-section"]')!
    const settingsToggle = () => settings().querySelector<HTMLButtonElement>('[data-hb="lang-toggle"]')!

    // 默认中文态
    expect(textOf(settings().querySelector('h3'))).toBe('Harness Bridge · 本地会话桥接')
    expect(textOf(settingsToggle())).toBe('EN')
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接')

    // 点设置页右上角 EN 按钮 -> 设置页与输入栏触发按钮立刻切英文
    await press(settingsToggle())
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en')
    expect(textOf(settings().querySelector('h3'))).toBe('Harness Bridge · Local Session Bridge')
    expect(textOf(settingsToggle())).toBe('中文')
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('Bridge')
    expect(textWithoutLangToggle(settings())).toContain('Allow T3 to run parallel tasks')
    expect(textWithoutLangToggle(settings())).toContain('Open Bridge Panel')
    expect(textWithoutLangToggle(settings())).toContain('First-time manual pairing')
    expect(textWithoutLangToggle(settings())).toContain('Bridge tasks use subscription quota only; official balance is not billed.')
    expect(textWithoutLangToggle(settings())).not.toContain('pay-as-you-go charges')
    expect(textWithoutLangToggle(settings())).not.toMatch(/[\u4e00-\u9fff]/)

    // 打开面板后已是英文态，点面板里的「中文」按钮 -> 面板、设置页与触发按钮同时切回中文
    await dock.openModal()
    expect(textOf(dock.dialog().querySelector('[data-hb="title"]'))).toBe('Task Bridge')
    const panelToggle = dock.dialog().querySelector<HTMLButtonElement>('[data-hb="lang-toggle"]')!
    expect(textOf(panelToggle)).toBe('中文')

    await press(panelToggle)
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh')
    expect(textOf(dock.dialog().querySelector('[data-hb="title"]'))).toBe('任务桥接')
    expect(textOf(settings().querySelector('h3'))).toBe('Harness Bridge · 本地会话桥接')
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 已连接')
  })

  it('设置 document.documentElement.lang = "en" 时自动进入英文态（含启用表单、配对框与独立 TraceView）', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.clear()
    document.documentElement.lang = 'en'

    expect(getUiLocale()).toBe('en')

    // 1. 未启用表单 + 独立 TraceView 均自动英文
    const { host, render } = mountPanel(richView({
      enabled: false,
      connected: false,
      allowSend: false,
      remembered: false,
      remember: undefined,
      parallel: undefined,
      route: undefined,
      jobs: [],
    }))
    const panel = host.querySelector<HTMLElement>('[data-hb="panel"]')!
    expect(panel.getAttribute('lang')).toBe('en')
    expect(textOf(host.querySelector('[data-hb="title"]'))).toBe('Task Bridge')
    expect(textOf(host.querySelector('[data-hb="lang-toggle"]'))).toBe('中文')
    expect(textWithoutLangToggle(panel)).toContain('Enable bridge')
    expect(textWithoutLangToggle(panel)).toContain('Session alias')
    expect(textWithoutLangToggle(panel)).not.toMatch(/[\u4e00-\u9fff]/)

    // 2. 配对框自动英文
    render(richView({
      connected: false,
      allowSend: false,
      remembered: false,
      remember: undefined,
      pending: { id: 'pair-en-1', code: '482913' },
      jobs: [],
    }))
    expect(textWithoutLangToggle(panel)).toContain('Tool pairing request')
    expect(textWithoutLangToggle(panel)).toContain('Allow this tool to send and cancel tasks')
    expect(textWithoutLangToggle(panel)).toContain('Keep connected for 12 hours')
    expect(textWithoutLangToggle(panel)).toContain('Confirm pairing')
    expect(textWithoutLangToggle(panel)).not.toMatch(/[\u4e00-\u9fff]/)

    // 3. 独立 TraceView 自动英文
    const traceHost = document.createElement('div')
    document.body.append(traceHost)
    const traceRoot = createRoot(traceHost)
    cleanups.push(() => act(() => traceRoot.unmount()))
    act(() => traceRoot.render(
      <TraceView trace={{
        id: 'standalone-en-1',
        state: 'completed',
        steps: [
          { phase: 'queued', at: T0 },
          { phase: 'running', at: T0 + 1_000 },
          { phase: 'first-output', at: T0 + 2_000 },
          { phase: 'completed', at: T0 + 5_000 },
        ],
      }} />,
    ))
    expect(textOf(traceHost)).toBe('Queued 1sRan 4sDetails')
    act(() => traceHost.querySelector<HTMLButtonElement>('.hb-trace-toggle')!.click())
    expect(textOf(traceHost)).toContain('Completed')
    expect(traceHost.querySelector('[role="region"]')?.getAttribute('aria-label')).toBe('Task standalone-en-1 timeline details')
    expect(textOf(traceHost)).not.toMatch(/[\u4e00-\u9fff]/)
  })
})
