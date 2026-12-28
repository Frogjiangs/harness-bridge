// @vitest-environment jsdom
/**
 * 0.4.106 · Lock 1: Black-box regression tests for pure UI modular refactoring & frontend perf.
 *
 * Covers:
 * 1. Multi-layer Esc unwind & cross-subcomponent focus return (never dropping to document.body).
 * 2. Atomic reset of cross-section confirmations upon a new pairing request.
 * 3. Cross-subcomponent EnableForm -> ConnectionName alias handoff.
 * 4. 0.4.104 vocabulary + slim bars + usable=false + EN/ZH toggle with zero leaked Han chars.
 * 5. 20-job polling & search state/focus survival + hot-path scale sanity.
 * 6. Directory-level static boundary (zero @deepseek-ai/* in pure UI) & single-file line-count gate.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeJob, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import { connectionChip, projectJobs, repeatedReasonIds } from '../src/client/panel-jobs.ts'
import { linesDown, meterModel, meterPriority } from '../src/client/panel-meters.ts'
import { traceErrorLabel } from '../src/client/trace-model.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 27, 8, 0, 0)
const INTRO_KEY = 'harness-bridge:parallel-intro-0219'
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  resetUiLocaleForTest()
  localStorage.clear()
  document.documentElement.lang = ''
  vi.restoreAllMocks()
})

const tick = () => new Promise<void>(r => setTimeout(r, 0))
const textOf = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

function textWithoutLangToggle(root: HTMLElement): string {
  const clone = root.cloneNode(true) as HTMLElement
  for (const btn of clone.querySelectorAll('[data-hb="lang-toggle"]')) btn.remove()
  return textOf(clone)
}

function baseView(over: Partial<BridgeView> = {}): BridgeView {
  return {
    sessionId: 'mod-lock-106-sess',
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
        sessionId: 'mod-lock-106-sess',
        sessionLabel: 'Workspace Main',
        isCurrentSession: true,
        write: true,
        rememberedAt: T0 - 60_000,
      },
      hasCompletedJob: true,
      eligible: true,
      needsRememberedArg: false,
    },
    parallel: { enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0, folders: false },
    host: { bridgeVersion: '0.4.106', flashAvailable: true, capabilities: [] },
    jobs: [],
    ...over,
  }
}

function mountPanel(
  initial: BridgeView,
  impl: (a: PanelAction) => Promise<BridgeView | void> = async () => {},
) {
  let current = initial
  const send = vi.fn(async (a: PanelAction) => (await impl(a)) ?? current)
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

function mockNarrow(isNarrow: boolean) {
  const orig = window.matchMedia
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: isNarrow && (query.includes('400px') || query.includes('600px')),
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }),
  })
  cleanups.push(() => Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: orig }))
}

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const all = [...scope.querySelectorAll('button')]
  const hit = all.find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name)
  if (!hit) throw new Error(`Missing button "${name}", found: ${all.map(b => b.textContent?.trim()).join(' / ')}`)
  return hit
}

async function press(el: HTMLElement) {
  await act(async () => {
    el.click()
    await tick()
  })
}

async function typeNative(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await tick()
  })
}

async function sendEsc(target: Element) {
  let event!: KeyboardEvent
  await act(async () => {
    event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    target.dispatchEvent(event)
    await tick()
  })
  return event
}

const goMeter = (used: number, extra: Record<string, unknown> = {}) => ({
  eligible: true,
  checkedAt: T0 - 5_000,
  windows: [{ key: 'rolling', percent: used, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }],
  ...extra,
})

describe('Lock 1 · 0.4.106 纯 UI 模块化黑盒回归锁', () => {
  it('1. 多层 Esc 退栈与跨子组件焦点回落（查找 → 管理连接 → 记住本机表单 → 停用确认）', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)
    const jobs: BridgeJob[] = Array.from({ length: 6 }, (_, i) => ({
      id: `lock-esc-job-${i}`,
      state: 'completed',
      updatedAt: T0 - i * 1_000,
    }))
    const { host } = mountPanel(baseView({ jobs }))

    // Layer 1: open find
    const findBtn = host.querySelector<HTMLButtonElement>('[data-hb="find-toggle"]')!
    await press(findBtn)
    const findInput = host.querySelector<HTMLInputElement>('[data-hb="find-input"]')!
    expect(document.activeElement).toBe(findInput)

    // Layer 2: open manage connection
    const manageBtn = host.querySelector<HTMLButtonElement>('[data-hb="manage-toggle"]')!
    await press(manageBtn)
    expect(host.querySelector('.hb-manage')).not.toBeNull()

    // Layer 3: open remember permission form, test Esc focus return directly first
    const permBtn = host.querySelector<HTMLButtonElement>('[data-hb-action="change-permission"]')!
    await press(permBtn)
    expect(host.querySelector('[data-hb-remember-form="permission"]')).not.toBeNull()
    expect(host.querySelector('[data-hb-remember-form="permission"]')?.contains(document.activeElement)).toBe(true)

    // Layer 4: stack disable confirmation on top of remember form
    const disableBtn = buttonNamed(host, '停用并撤销全部授权')
    await press(disableBtn)
    expect(host.querySelector('.hb-manage-confirm')).not.toBeNull()
    expect(document.activeElement).toBe(buttonNamed(host.querySelector('.hb-manage-confirm')!, '取消'))

    // Esc #1 -> closes disable confirm, returns focus to 停用桥接
    const e1 = await sendEsc(document.activeElement!)
    expect(e1.defaultPrevented).toBe(true)
    expect(host.querySelector('.hb-manage-confirm')).toBeNull()
    expect(host.querySelector('[data-hb-remember-form="permission"]')).not.toBeNull()
    expect(document.activeElement).toBe(disableBtn)
    expect(document.activeElement).not.toBe(document.body)

    // Focus inside remember form, then Esc #2 -> closes remember form, returns focus to 改权限
    const radio = host.querySelector<HTMLInputElement>('[data-hb-remember-form="permission"] input[type="radio"]')!
    act(() => radio.focus())
    const e2 = await sendEsc(radio)
    expect(e2.defaultPrevented).toBe(true)
    expect(host.querySelector('[data-hb-remember-form="permission"]')).toBeNull()
    expect(host.querySelector('.hb-manage')).not.toBeNull()
    expect(document.activeElement).toBe(host.querySelector('[data-hb-action="change-permission"]'))
    expect(document.activeElement).not.toBe(document.body)

    // Esc #3 -> closes 管理连接, returns focus to 管理连接 toggle
    const e3 = await sendEsc(document.activeElement!)
    expect(e3.defaultPrevented).toBe(true)
    expect(host.querySelector('.hb-manage')).toBeNull()
    expect(host.querySelector('[data-hb="find-input"]')).not.toBeNull()
    expect(document.activeElement).toBe(manageBtn)
    expect(document.activeElement).not.toBe(document.body)

    // Esc #4 -> closes 查找任务, returns focus to 查找任务 toggle
    const e4 = await sendEsc(document.activeElement!)
    expect(e4.defaultPrevented).toBe(true)
    expect(host.querySelector('[data-hb="find-input"]')).toBeNull()
    expect(document.activeElement).toBe(findBtn)
    expect(document.activeElement).not.toBe(document.body)

    // Esc #5 -> nothing inner left, lets outer dialog handle it
    const e5 = await sendEsc(document.activeElement!)
    expect(e5.defaultPrevented).toBe(false)
  })

  it('2. 新配对请求到达时原子清零跨子区全部确认态（单笔取消 + 批量核实 + 停用确认 + 记住表单）', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)
    const initial = baseView({
      reviewBatch: 'batch-106',
      jobs: [
        { id: 'job-run-106', state: 'running', updatedAt: T0 },
        { id: 'job-rev-1', state: 'uncertain', needsReview: true, updatedAt: T0 - 1_000 },
        { id: 'job-rev-2', state: 'uncertain', needsReview: true, updatedAt: T0 - 2_000 },
      ],
    })
    const { host, render } = mountPanel(initial)

    // Open all 4 confirmations across JobsSection, PendingReviewGate, and ManageMenu
    await press(buttonNamed(host, '取消任务'))
    expect(host.querySelector('.hb-confirm')).not.toBeNull()

    await press(buttonNamed(host, '批量核实…'))
    expect(host.querySelector('.hb-batch-confirm')).not.toBeNull()

    await press(host.querySelector<HTMLButtonElement>('[data-hb="manage-toggle"]')!)
    await press(host.querySelector<HTMLButtonElement>('[data-hb-action="change-permission"]')!)
    expect(host.querySelector('[data-hb-remember-form="permission"]')).not.toBeNull()

    await press(buttonNamed(host, '停用并撤销全部授权'))
    expect(host.querySelector('.hb-manage-confirm')).not.toBeNull()

    // New pairing request arrives -> all 4 clear atomically in one render
    render({ ...initial, pending: { id: 'pair-req-106', code: '654321' } })

    expect(host.querySelector('[data-hb="pair"]')).not.toBeNull()
    expect(host.querySelector('.hb-confirm')).toBeNull()
    expect(host.querySelector('.hb-batch-confirm')).toBeNull()
    expect(host.querySelector('.hb-manage-confirm')).toBeNull()
    expect(host.querySelector('[data-hb-remember-form]')).toBeNull()
  })

  it('3. 跨子组件 EnableForm → ConnectionName 别名透传不断链', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const disabled = baseView({
      enabled: false,
      connected: false,
      remembered: false,
      allowSend: false,
      alias: '',
      remember: undefined,
    })
    const enabledAfter: BridgeView = {
      ...disabled,
      enabled: true,
      alias: 'dsh-handoff-106-xyz',
    }
    const { host, send, render } = mountPanel(disabled, async a => {
      if (a.kind === 'enable') return enabledAfter
    })

    const aliasInput = host.querySelector<HTMLInputElement>('[data-hb="alias-input"]')!
    await typeNative(aliasInput, '我的模块调试')
    await press(host.querySelector<HTMLButtonElement>('[data-hb="enable-submit"]')!)
    expect(send).toHaveBeenCalledWith({ kind: 'enable', alias: '我的模块调试' })

    render(enabledAfter)
    expect(textOf(host.querySelector('[data-hb="connection-name"]'))).toBe('dsh-handoff-106-xyz')
    expect(textOf(host.querySelector('.hb-connection-alias'))).toBe('我的模块调试 ·')
  })

  it('4. 0.4.104 词表 + 细进度条 + usable=false 双语 EN/ZH 切换零中文漏字', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)

    const view = baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        subscriptionRoutes: ['go'],
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Primary', usable: true, meter: goMeter(20) },
          { route: 'go', group: 'g2', label: 'BadKey', usable: false, meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'HTTP_401' } },
          { route: 'go', group: 'g3', label: 'ReadFail', usable: true, meter: { eligible: false, readFailed: true, checkedAt: T0 - 5_000, reason: 'TIMEOUT' } },
          { route: 'go', group: 'g4', label: 'Exhausted', usable: false, meter: goMeter(100, { eligible: false }) },
          { route: 'go', group: 'g5', label: 'Paused', usable: false, meter: goMeter(10) },
        ],
      } as BridgeView['route'],
    })

    const { host } = mountPanel(view)

    // Chinese baseline: 0.4.104 vocab + folded usable=false never reports 都可用
    const moreZh = [...host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')]
      .find(b => textOf(b).includes('另 4 个账号'))!
    expect(moreZh).toBeDefined()
    expect(textOf(moreZh)).not.toContain('都可用')
    expect(textOf(moreZh)).toContain('1 个暂不可用')
    await press(moreZh)

    const usageZh = textOf(host.querySelector('.hb-usage'))
    expect(usageZh).toContain('密钥无效')
    expect(usageZh).toContain('额度用完')
    expect(usageZh).toContain('没读到用量，会自动再查')
    expect(usageZh).toContain('暂不可用')
    expect(host.querySelectorAll('.hb-meter-bar--slim').length).toBeGreaterThanOrEqual(2)

    // Switch to English: zero Han chars anywhere outside lang-toggle, slim bars kept on wide screen
    await press(host.querySelector<HTMLButtonElement>('[data-hb="lang-toggle"]')!)
    const enText = textWithoutLangToggle(host)
    expect(enText).not.toMatch(/[\u4e00-\u9fff]/u)
    expect(enText).not.toContain('All available')
    expect(enText).toContain('Unavailable')
    expect(host.querySelectorAll('.hb-meter-bar--slim').length).toBeGreaterThanOrEqual(2)

    // Narrow screen in English: zero Han chars and zero slim bars
    mockNarrow(true)
    const narrowMount = mountPanel(view)
    expect(textWithoutLangToggle(narrowMount.host)).not.toMatch(/[\u4e00-\u9fff]/u)
    expect(narrowMount.host.querySelectorAll('.hb-meter-bar--slim')).toHaveLength(0)

    // Switch back to Chinese: 0.4.104 vocabulary cleanly restored
    await press(host.querySelector<HTMLButtonElement>('[data-hb="lang-toggle"]')!)
    const zhBack = textOf(host.querySelector('.hb-usage'))
    expect(zhBack).toContain('密钥无效')
    expect(zhBack).toContain('额度用完')
    expect(zhBack).toContain('没读到用量，会自动再查')
    expect(zhBack).toContain('暂不可用')
  })

  it('5. 20 任务轮询与查找下展开态与焦点稳定 + 大规模纯模型计算快速完成', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)

    const completedJobs: BridgeJob[] = Array.from({ length: 19 }, (_, i) => {
      const id = `job-done-${String(i + 1).padStart(2, '0')}`
      return {
        id,
        state: 'completed',
        updatedAt: T0 - (i + 1) * 1_000,
        trace: {
          id,
          state: 'completed',
          endpoint: 'go-1',
          steps: [
            { phase: 'queued', at: T0 - 5_000 },
            { phase: 'running', at: T0 - 4_000 },
            { phase: 'completed', at: T0 - 2_000 },
          ],
        },
      }
    })
    const runningJob = (tickIdx: number): BridgeJob => ({
      id: 'job-live-00',
      state: 'running',
      updatedAt: T0 + tickIdx * 2_000,
      trace: {
        id: 'job-live-00',
        state: 'running',
        endpoint: 'go-1',
        steps: [
          { phase: 'queued', at: T0 - 1_000 },
          { phase: 'running', at: T0 },
        ],
      },
    })
    const route = {
      simulation: false,
      protocol: 1 as const,
      mode: 'auto' as const,
      subscriptionRoutes: ['go'],
      meters: { go: goMeter(25) },
      accounts: [
        { route: 'go', group: 'g1', label: 'Acc 1', usable: true, meter: goMeter(60) },
        { route: 'go', group: 'g2', label: 'Acc 2', usable: true, meter: goMeter(20) },
        { route: 'go', group: 'g3', label: 'Acc 3', usable: true, meter: goMeter(10) },
      ],
    } as BridgeView['route']

    const { host, render } = mountPanel(baseView({ route, jobs: [runningJob(0), ...completedJobs] }))

    // Expand folded accounts & job-done-01 trace
    const moreBtn = [...host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')]
      .find(b => textOf(b).includes('另 2 个账号'))!
    await press(moreBtn)
    expect(moreBtn.getAttribute('aria-expanded')).toBe('true')

    const traceBtn = host.querySelector<HTMLButtonElement>('button.hb-trace-toggle[aria-label="任务 job-done-01 详情"]')!
    await press(traceBtn)
    expect(traceBtn.getAttribute('aria-expanded')).toBe('true')

    // Open find & type search text
    await press(host.querySelector<HTMLButtonElement>('[data-hb="find-toggle"]')!)
    const findInput = host.querySelector<HTMLInputElement>('[data-hb="find-input"]')!
    await typeNative(findInput, 'job-done-01')
    expect(document.activeElement).toBe(findInput)

    // Push 5 polling snapshots updating only the running job
    for (let i = 1; i <= 5; i++) {
      render(baseView({ route, jobs: [runningJob(i), ...completedJobs] }))
    }

    expect(document.activeElement).toBe(findInput)
    expect(findInput.value).toBe('job-done-01')
    expect(moreBtn.getAttribute('aria-expanded')).toBe('true')
    const traceAfter = host.querySelector<HTMLButtonElement>('button.hb-trace-toggle[aria-label="任务 job-done-01 详情"]')!
    expect(traceAfter.getAttribute('aria-expanded')).toBe('true')

    // Hot-path pure model sanity: 16 routes + 32 accounts + 200 jobs
    const bigMeters = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`sub-${i}`, goMeter(20 + (i % 70))]))
    const bigAccounts = Array.from({ length: 32 }, (_, i) => ({
      route: `sub-${i % 16}`,
      group: `g-${i}`,
      label: `Acct ${i}`,
      usable: i % 5 !== 0,
      meter: goMeter(10 + (i % 85)),
    }))
    const bigJobs: BridgeJob[] = Array.from({ length: 200 }, (_, i) => ({
      id: `perf-job-${i}`,
      state: i < 20 ? 'running' : i < 120 ? 'queued' : 'failed',
      error: i >= 120 ? 'UPSTREAM_TIMEOUT' : undefined,
      updatedAt: T0 - i * 100,
    }))
    const bigView = baseView({
      route: { simulation: false, protocol: 1, mode: 'auto', meters: bigMeters, accounts: bigAccounts } as BridgeView['route'],
      jobs: bigJobs,
    })

    const start = performance.now()
    for (let iter = 0; iter < 50; iter++) {
      linesDown(bigView, T0)
      for (const [k, v] of Object.entries(bigMeters)) meterModel(k, v, true, T0)
      const proj = projectJobs({
        view: bigView,
        parallel: bigView.parallel,
        find: 'perf-job-1',
        showQueue: false,
        showAll: false,
        focusedJob: undefined,
        confirmingId: undefined,
        openTraces: [],
        traceErrorLabel,
      })
      repeatedReasonIds(proj.shown, id => proj.folded.has(id))
    }
    const elapsedMs = performance.now() - start
    expect(elapsedMs).toBeLessThan(2_000)
  })

  it('6. 目录级静态隔离边界（纯 UI 模块零 @deepseek-ai/* 与不安全 DOM）与拆后行数门禁', () => {
    const clientDir = (() => {
      if (typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')) {
        const candidate = resolve(dirname(fileURLToPath(import.meta.url)), '../src/client')
        if (existsSync(candidate)) return candidate
      }
      const fromCwd = resolve(process.cwd(), 'src/client')
      if (existsSync(fromCwd)) return fromCwd
      return resolve(process.cwd(), 'harness-bridge/src/client')
    })()
    const pureTopFiles = readdirSync(clientDir)
      .filter(name => /\.tsx?$/.test(name) && name !== 'index.tsx' && name !== 'remote.ts')
    for (const name of pureTopFiles) {
      const src = readFileSync(join(clientDir, name), 'utf8')
      expect(src, `${name} must not import @deepseek-ai/*`).not.toMatch(/from\s+['"]@deepseek-ai\//)
      expect(src, `${name} must not inject HTML`).not.toMatch(/dangerouslySetInnerHTML|innerHTML/)
      expect(src, `${name} must not render password input`).not.toMatch(/type=["']password["']/)
    }

    const panelDir = join(clientDir, 'panel')
    expect(existsSync(panelDir)).toBe(true)
    const panelFiles = readdirSync(panelDir).filter(name => /\.tsx?$/.test(name))
    expect(panelFiles.length).toBeGreaterThanOrEqual(8)
    const facadeSrc = readFileSync(join(clientDir, 'BridgePanel.tsx'), 'utf8')
    expect(facadeSrc.split(/\r?\n/).length).toBeLessThanOrEqual(350)
    for (const name of panelFiles) {
      const src = readFileSync(join(panelDir, name), 'utf8')
      expect(src, `panel/${name} must not import @deepseek-ai/*`).not.toMatch(/from\s+['"]@deepseek-ai\//)
      expect(src, `panel/${name} must not import CSS`).not.toMatch(/\.css['"]/)
      expect(src, `panel/${name} must not import index.tsx`).not.toMatch(/index\.tsx['"]/)
      expect(src, `panel/${name} must not runtime-import remote.ts`).not.toMatch(/^(?:import|export)\s(?!type\s)[^'"]*remote\.ts['"]/m)
      expect(src, `panel/${name} must not inject HTML`).not.toMatch(/dangerouslySetInnerHTML|innerHTML/)
      expect(src, `panel/${name} must not use network APIs`).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket/)
      expect(src, `panel/${name} must not render password input`).not.toMatch(/type=["']password["']/)
      expect(src.split(/\r?\n/).length, `panel/${name} exceeds 550 lines`).toBeLessThanOrEqual(550)
    }
  })

  it('7. AUDIT-104 三条 P2 + MeterItem Esc 收起 + O(N) repeatedReasonIds 等价性 + ManageSubPage 无内联冲突', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)

    // P2 #1: PairPrompt 与配对完成提示只有一种费用说法，与 Smart Flash 报没报字段无关
    const pairViewSubOnly = baseView({
      connected: false,
      remembered: false,
      allowSend: false,
      pending: { id: 'pair-subonly', code: '123456' },
      route: { simulation: false, protocol: 1, mode: 'auto', officialBalanceServesT3: false, meters: {} } as BridgeView['route'],
    })
    const { host: h1, render: r1 } = mountPanel(pairViewSubOnly)
    expect(textOf(h1.querySelector('[data-hb="pair"]'))).toContain('任务只用订阅额度，不扣官方余额')
    expect(textOf(h1.querySelector('[data-hb="pair"]'))).not.toContain('扣费')

    r1({
      ...pairViewSubOnly,
      route: { simulation: false, protocol: 1, mode: 'auto', meters: {} } as BridgeView['route'],
    })
    expect(textOf(h1.querySelector('[data-hb="pair"]'))).toContain('任务只用订阅额度，不扣官方余额')
    expect(textOf(h1.querySelector('[data-hb="pair"]'))).not.toContain('扣费')

    // P2 #2: meterPriority 将新鲜读数但 usable === false 账号提升到优先级 1（高于 stale=2 与 healthy=3）
    expect(meterPriority({ name: 'A', rows: [], facts: [], stale: false, usable: false })).toBe(1)
    expect(meterPriority({ name: 'B', rows: [], facts: [], stale: true, usable: true })).toBe(2)
    expect(meterPriority({ name: 'C', rows: [], facts: [], stale: false, usable: true })).toBe(3)

    // P2 #3: connectionChip 在 connected/remembered 下英文模式对 down.label 做 localize，绝不漏译汉字
    setUiLocale('en')
    const chip = connectionChip({
      view: baseView({ connected: true, allowSend: true }),
      expiredNow: false,
      cause: null,
      jobCount: 0,
      needsReview: false,
      reviewCount: 0,
      down: { kind: 'exhausted', label: '额度用完 · 约 12:00 恢复', tone: 'warn', back: '约 12:00 恢复' },
      canParallelDispatch: false,
      flashMissing: false,
      reconnectWhileBusy: false,
      liveModel: true,
      live: true,
      hasLoad: false,
      unfinished: false,
    })
    expect(chip.label).not.toMatch(/[\u4e00-\u9fff]/u)
    resetUiLocaleForTest()
    localStorage.removeItem('harness-bridge:lang')

    // MeterItem Esc 收起并把焦点回落到触发按钮（不关闭面板）
    const { host: hMeter } = mountPanel(baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        subscriptionRoutes: ['go'],
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Go 1', usable: true, meter: goMeter(20) },
          { route: 'go', group: 'g2', label: 'Go 2', usable: true, meter: goMeter(40) },
        ],
      } as BridgeView['route'],
    }))
    const go1Btn = [...hMeter.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')]
      .find(b => textOf(b).includes('Go 1'))!
    await press(go1Btn)
    expect(go1Btn.getAttribute('aria-expanded')).toBe('true')
    act(() => go1Btn.focus())
    const escMeter = await sendEsc(go1Btn)
    expect(escMeter.defaultPrevented).toBe(true)
    expect(go1Btn.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(go1Btn)

    // 上面可见的任务说过同样原因的才算重复；被隐藏的不算，已确认停止的每行照说
    const sampleJobs: BridgeJob[] = [
      { id: 'r1', state: 'failed', error: 'UPSTREAM_TIMEOUT', updatedAt: T0 },
      { id: 'r2', state: 'failed', error: 'UPSTREAM_TIMEOUT', updatedAt: T0 - 1 },
      { id: 'r3', state: 'uncertain', needsReview: true, error: 'LINK_LOST', updatedAt: T0 - 2 },
      { id: 'r4', state: 'uncertain', needsReview: true, error: 'LINK_LOST', updatedAt: T0 - 3 },
      { id: 'r5', state: 'uncertain', reviewed: true, needsReview: false, error: 'LINK_LOST', updatedAt: T0 - 4 },
      { id: 'r6', state: 'completed', updatedAt: T0 - 5 },
    ]
    const hidden = (id: string) => id === 'r1'
    expect([...repeatedReasonIds(sampleJobs, hidden)]).toEqual(['r4'])
    expect([...repeatedReasonIds(sampleJobs, () => false)]).toEqual(['r2', 'r4'])

    // ManageSubPage 不再写死冲突的内联 style
    mockNarrow(true)
    const { host: hNarrow } = mountPanel(baseView({}))
    await press(hNarrow.querySelector<HTMLButtonElement>('[data-hb="manage-toggle"]')!)
    const managePage = hNarrow.querySelector<HTMLElement>('.hb-manage--page')!
    expect(managePage).not.toBeNull()
    expect(managePage.getAttribute('style')).toBeNull()
  })

  it('8. 搜索折叠边界: 搜索隐藏曾展开的历史行时同步清理 openTraces，清空搜索后重新随历史折叠', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    localStorage.removeItem('harness-bridge:lang')
    resetUiLocaleForTest()
    mockNarrow(false)
    const olderJobs: BridgeJob[] = Array.from({ length: 8 }, (_, i) => ({
      id: `find-fold-${i + 1}`,
      state: 'completed',
      updatedAt: T0 - i * 1_000,
      trace: {
        id: `find-fold-${i + 1}`,
        state: 'completed',
        steps: [{ phase: 'queued', at: T0 - 5_000 }, { phase: 'completed', at: T0 - 1_000 }],
      },
    }))
    const { host: hFind } = mountPanel(baseView({ jobs: olderJobs }))
    // 先展开较早的历史并展开第 7 条任务的时间线，再收起历史使其仅靠 openTraces 保持可见
    const showMore = [...hFind.querySelectorAll<HTMLButtonElement>('button')].find(b => textOf(b).includes('显示较早'))!
    expect(showMore).toBeDefined()
    await press(showMore)
    const trace7 = hFind.querySelector<HTMLButtonElement>('button.hb-trace-toggle[aria-label="任务 find-fold-7 详情"]')!
    expect(trace7).toBeDefined()
    await press(trace7)
    expect(trace7.getAttribute('aria-expanded')).toBe('true')
    // 搜索仅命中 find-fold-1：find-fold-7 被隐藏卸载，openTraces 应同步清理
    await press(hFind.querySelector<HTMLButtonElement>('[data-hb="find-toggle"]')!)
    const fInput = hFind.querySelector<HTMLInputElement>('[data-hb="find-input"]')!
    await typeNative(fInput, 'find-fold-1')
    const row7WhileSearch = [...hFind.querySelectorAll<HTMLLIElement>('li.hb-job')].find(li => textOf(li).includes('find-fold-7'))!
    expect(row7WhileSearch.hidden).toBe(true)
    // 结束搜索：find-fold-7 之前在 showAll=true 下被显示，若改为先关 showAll 再搜也能随历史折叠
    await typeNative(fInput, '')
    await press(hFind.querySelector<HTMLButtonElement>('[data-hb="find-toggle"]')!)
    // 再测真实折叠场景：showAll=false 时仅前 4 条可见，搜索 find-fold-7 并展开，再改搜 find-fold-1 隐藏之，最后清空搜索
    const collapseHist = [...hFind.querySelectorAll<HTMLButtonElement>('button')].find(b => textOf(b).includes('收起较早'))!
    expect(collapseHist).toBeDefined()
    await press(collapseHist)
    await press(hFind.querySelector<HTMLButtonElement>('[data-hb="find-toggle"]')!)
    const fInput2 = hFind.querySelector<HTMLInputElement>('[data-hb="find-input"]')!
    await typeNative(fInput2, 'find-fold-7')
    const trace7Matched = hFind.querySelector<HTMLButtonElement>('button.hb-trace-toggle[aria-label="任务 find-fold-7 详情"]')!
    expect(trace7Matched).toBeDefined()
    await press(trace7Matched)
    expect(trace7Matched.getAttribute('aria-expanded')).toBe('true')
    act(() => fInput2.focus())
    await typeNative(fInput2, 'find-fold-1')
    await press(hFind.querySelector<HTMLButtonElement>('[data-hb="find-toggle"]')!)
    const row7After = [...hFind.querySelectorAll<HTMLLIElement>('li.hb-job')].find(li => textOf(li).includes('find-fold-7'))!
    expect(row7After.hidden).toBe(true)
  })
})
