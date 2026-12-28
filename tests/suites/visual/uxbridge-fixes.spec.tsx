// @vitest-environment jsdom
/**
 * 体验专场（uxbridge）先红后绿回归用例：
 * 覆盖 L1（Bridge 侧）、L2、L3=N6、L6、L11、N5（Bridge 侧）、N7（Bridge 侧）、N12、H6、H7、H11（Bridge 侧）
 * 以及与 readfail 一致的 readFailed 判断。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../../../src/client/BridgePanel.tsx'
import { liveRoute } from '../../../src/live-service.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 16, 14, 0, 0)
const INTRO_KEY = 'harness-bridge:parallel-intro-0219'

const baseView = (over: Partial<BridgeView> = {}): BridgeView => ({
  sessionId: 'main-sess',
  simulation: false,
  available: true,
  busy: false,
  provider: 'smart-flash-live',
  model: 'flash-1214',
  enabled: true,
  alias: 'dsh-0123456789abcdef01234567',
  connected: true,
  allowSend: true,
  remembered: false,
  host: { bridgeVersion: '0.2.24', flashAvailable: true, capabilities: [] },
  jobs: [],
  ...over,
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  localStorage.clear()
  vi.restoreAllMocks()
})

const tick = () => new Promise<void>(r => setTimeout(r, 0))
const textOf = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

function mount(
  initial: BridgeView,
  opts: {
    impl?: (a: PanelAction) => Promise<BridgeView | void>
    openSession?: (id: string) => boolean
    close?: (restoreFocus?: boolean) => void
    openSettings?: () => boolean | Promise<boolean>
    sessionTitle?: (id: string) => string | undefined
    subagentsOf?: (id: string) => { total: number; running: number } | undefined
  } = {},
) {
  let current = initial
  const send = vi.fn(async (a: PanelAction) => (await opts.impl?.(a)) ?? current)
  const close = vi.fn(opts.close ?? (() => {}))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const extraProps = {
    ...(opts.openSession ? { openSession: opts.openSession } : {}),
    ...(opts.openSettings ? { openSettings: opts.openSettings } : {}),
    ...(opts.sessionTitle ? { sessionTitle: opts.sessionTitle } : {}),
    ...(opts.subagentsOf ? { subagentsOf: opts.subagentsOf } : {}),
  } as Record<string, unknown>
  const render = (v: BridgeView) => {
    current = v
    act(() => root.render(<BridgePanel view={v} send={send} close={close} {...extraProps} />))
  }
  render(initial)
  cleanups.push(() => act(() => root.unmount()))
  return { host, send, close, render }
}

async function press(el: HTMLElement) {
  await act(async () => { el.click(); await tick() })
}

function mockMatchMedia(predicate: (query: string) => boolean) {
  const orig = window.matchMedia
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: predicate(query),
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

describe('L1 & N7 & readfail · 保护线/401/限流/线路故障不兜底成读取失败，且 readFailed 不算用完', () => {
  it('liveRoute 把 Smart Flash 的中文故障原因归一化成封闭安全码，并透传 readFailed 与 retryAtMs，不泄露账号名', () => {
    const out = liveRoute({
      apiVersion: 1,
      pick: 'auto',
      meters: {
        go: { eligible: false, checkedAt: T0 - 2_000, reason: '「老板私密账号」密钥无效或已失效，请检查密钥' },
        ollama: { eligible: false, checkedAt: T0 - 2_000, reason: '额度服务限流，稍后再查', retryAtMs: T0 + 120_000 },
        qwen: { eligible: false, checkedAt: T0 - 2_000, reason: '上游服务返回 503，线路故障', readFailed: false },
        failread: { eligible: false, checkedAt: T0 - 2_000, readFailed: true, reason: '额度查询超时' },
      },
      accounts: [
        {
          route: 'go', group: 'g1', label: '老板私密账号', limit: 2, limitSource: 'default', inFlight: 0, usable: false,
          meter: { eligible: false, checkedAt: T0 - 2_000, reason: '凭据无效或无权查询额度' },
        },
      ],
    }, { readOnly: true })

    expect(out.meters.go?.reason).toBe('HTTP_401')
    expect(out.meters.ollama?.reason).toBe('RATE_LIMITED')
    expect((out.meters.ollama as { retryAtMs?: number })?.retryAtMs).toBe(T0 + 120_000)
    expect(out.meters.qwen?.reason).toBe('UPSTREAM_UNAVAILABLE')
    expect((out.meters.failread as { readFailed?: boolean })?.readFailed).toBe(true)
    expect(out.accounts?.[0]?.meter?.reason).toBe('HTTP_401')
    // 绝不泄露用户起的账号名
    expect(JSON.stringify(out)).not.toContain('老板私密账号')
  })

  it('L1: Go 92% 与 Ollama $0.50/$50 标橙色「到保护线」、Go 三号 401 标红色「密钥无效」，三者均不写「没读到用量，会自动再查」', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const resetIso = new Date(T0 + 95 * 60_000).toISOString()
    const { host } = mount(baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        subscriptionRoutes: ['go', 'ollama'],
        meters: {
          go: {
            eligible: false, checkedAt: T0 - 3_000,
            windows: [{ key: 'rolling', percent: 92, status: 'ok', resetsAt: resetIso }],
          },
          ollama: {
            eligible: false, checkedAt: T0 - 3_000, includedUsd: 0.5, allowanceUsd: 50,
          },
        },
        accounts: [
          {
            route: 'go', group: 'go-main', label: 'Go 主号', limit: 2, limitSource: 'default', inFlight: 0, usable: false,
            meter: { eligible: false, checkedAt: T0 - 3_000, windows: [{ key: 'rolling', percent: 92, status: 'ok', resetsAt: resetIso }] },
          },
          {
            route: 'go', group: 'go-bak', label: 'Go 备用号', limit: 2, limitSource: 'default', inFlight: 0, usable: true,
            meter: { eligible: true, checkedAt: T0 - 3_000, windows: [{ key: 'rolling', percent: 82, status: 'ok', resetsAt: resetIso }] },
          },
          {
            route: 'go', group: 'go-3', label: 'Go 三号', limit: 2, limitSource: 'default', inFlight: 0, usable: false,
            meter: { eligible: false, checkedAt: T0 - 3_000, reason: 'HTTP_401' },
          },
        ],
      } as BridgeView['route'],
    }))

    const usage = host.querySelector('.hb-usage')!
    // 展开「另 2 个账号」检查全部账号
    const moreBtn = [...usage.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')].find(b => textOf(b).includes('另 2 个账号'))
    if (moreBtn) act(() => { moreBtn.click() })

    const txt = textOf(usage)
    expect(txt).not.toContain('没读到用量')
    expect(txt).not.toContain('读取失败')
    expect(txt).toContain('密钥无效')
    expect(txt).toContain('到保护线')
    // Go 三号是红色
    expect(usage.querySelector('.hb-tone--err')?.textContent).toContain('密钥无效')
    // Ollama Cloud 标橙色「到保护线」，而非读取失败
    const ollamaRow = [...usage.querySelectorAll('.hb-meter')].find(el => textOf(el).includes('Ollama Cloud'))!
    expect(textOf(ollamaRow)).toContain('到保护线')
    expect(ollamaRow.querySelector('.hb-chip.hb-tone--warn')).not.toBeNull()
  })

  it('N7: 503 与断流标橙色「线路故障」，不叫「限流中」或「读取失败」；429 标「限流中」；402/403 用统一口径「余额不足」「没权限」', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        meters: {
          go: { eligible: false, checkedAt: T0 - 2_000, reason: 'HTTP_503' },
          ollama: { eligible: false, checkedAt: T0 - 2_000, reason: 'STREAM_CLOSED' },
          'sub-402': { eligible: false, checkedAt: T0 - 2_000, reason: 'HTTP_402' },
          'sub-403': { eligible: false, checkedAt: T0 - 2_000, reason: 'HTTP_403' },
        },
      } as BridgeView['route'],
    }))
    const usage = host.querySelector('.hb-usage')!
    const txt = textOf(usage)
    expect(txt).toContain('线路故障')
    expect(txt).not.toContain('限流中')
    expect(txt).not.toContain('没读到用量')
    expect(txt).not.toContain('读取失败')
    expect(txt).toContain('余额不足')
    expect(txt).toContain('没权限')
    expect(txt).not.toContain('欠费或余额不足')
    expect(txt).not.toContain('没有权限')
  })

  it('readfail 一致性：readFailed:true 的线路不标「额度用完」，顶部也不因它误报全订阅额度用完', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        subscriptionRoutes: ['go', 'ollama'],
        meters: {
          go: { eligible: false, checkedAt: T0 - 2_000, windows: [{ key: 'rolling', percent: 100, status: 'limited' }] },
          ollama: { eligible: false, checkedAt: T0 - 2_000, readFailed: true, includedUsd: 0, allowanceUsd: 50, reason: 'TIMEOUT' },
        },
      } as BridgeView['route'],
    }))
    const headerChip = textOf(host.querySelector('.hb-header .hb-chip'))
    expect(headerChip).not.toContain('额度用完')
    const ollamaRow = [...host.querySelectorAll('.hb-meter')].find(el => textOf(el).includes('Ollama Cloud'))!
    expect(textOf(ollamaRow)).toContain('没读到用量，会自动再查')
    expect(textOf(ollamaRow)).not.toContain('额度用完')
  })
})

describe('L2 · Bridge「订阅剩余」彻底过滤按量线路', () => {
  it('启用 DeepSeek 官方 API 按量后，订阅剩余里不展示该行，也不会出现按量绿点', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        subscriptionRoutes: ['go', 'ollama'],
        meters: {
          go: { eligible: false, checkedAt: T0 - 2_000, windows: [{ key: 'rolling', percent: 92, status: 'ok' }] },
          ollama: { eligible: false, checkedAt: T0 - 2_000, includedUsd: 0.5, allowanceUsd: 50 },
          'deepseek-api': { eligible: true, checkedAt: T0 - 2_000, quotaUnknown: true },
          'custom-payg': { eligible: true, checkedAt: T0 - 2_000, quotaUnknown: true },
        },
      } as BridgeView['route'],
    }))
    const usage = host.querySelector('.hb-usage')!
    const txt = textOf(usage)
    expect(txt).not.toContain('DeepSeek 官方 API')
    expect(txt).not.toContain('custom-payg')
    expect(usage.querySelector('.hb-chip.hb-tone--ok')).toBeNull()
  })
})

describe('L3 = N6 · 单会话忙碌 vs 并行忙碌顶栏/横幅一致，且工作会话不暴露主会话 UUID', () => {
  it('L3: 单会话（无可用并行工作会话）在跑 1 笔时，顶栏改「已连接 T3 · 忙碌中」，不再写「可继续派」', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const { host } = mount(baseView({
      available: false,
      busy: true,
      reason: 'busy',
      connected: true,
      allowSend: true,
      jobs: [{ id: 'job-1', state: 'running', updatedAt: T0 }],
    }))
    const chip = textOf(host.querySelector('.hb-header .hb-chip'))
    expect(chip).toBe('已连接 · 忙碌中')
    expect(chip).not.toContain('可继续派')
  })

  it('N6: 已开启并行工作会话且主会话忙碌时，顶栏写「可继续派」，横幅写「主会话忙碌：T3 可另开工作会话派新任务」', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      available: false,
      busy: true,
      reason: 'busy',
      connected: true,
      allowSend: true,
      remembered: true,
      parallel: { enabled: true, max: 4, effective: 4, available: true, running: 2, queued: 1 },
      jobs: [{ id: 'job-w1', state: 'running', updatedAt: T0, sessionId: 'w-1', worker: true }],
    }))
    expect(textOf(host.querySelector('.hb-header .hb-chip'))).toBe('已连接 T3 · 可继续派')
    const bodyText = textOf(host.querySelector('.hb-body'))
    expect(bodyText).toContain('主会话忙碌')
    expect(bodyText).toContain('另开工作会话')
    expect(bodyText).not.toContain('空闲后才能发送新任务')
  })

  it('N6: 工作会话面板缺 mainTitle 时优先用 sessionTitle 解析主会话标题，绝不把 session-UUID 暴露给用户', () => {
    const { host } = mount(baseView({
      enabled: false,
      connected: false,
      allowSend: false,
      workerOf: { mainSessionId: 'session-92fd36a4-e7e7-4f42-874b-7b635dbdb9d6', state: 'active' },
    }), {
      sessionTitle: id => id === 'session-92fd36a4-e7e7-4f42-874b-7b635dbdb9d6' ? '需求排查' : undefined,
    })
    const txt = textOf(host.querySelector('.hb-worker-origin'))
    expect(txt).toContain('需求排查')
    expect(txt).not.toContain('session-92fd36a4')
  })
})

describe('L6 · 百分比向下取整与 <25% 橙色警示色统一', () => {
  it('$11.40 / $50.00 向下取整为 22%（与 Flash 一致），且 <25% 在宽窗和窄窗都挂 warn 警示色', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        meters: {
          go: { eligible: true, checkedAt: T0 - 2_000, windows: [{ key: 'rolling', percent: 82, status: 'ok' }] },
          ollama: { eligible: true, checkedAt: T0 - 2_000, includedUsd: 11.4, allowanceUsd: 50 },
        },
      },
    }))
    const usage = host.querySelector('.hb-usage')!
    expect(textOf(usage)).toContain('22%')
    expect(textOf(usage)).not.toContain('23%')
    // 18% 和 22% 均低于 25%，行级挂 hb-tone--warn
    const warnRows = usage.querySelectorAll('.hb-meter-row.hb-tone--warn')
    expect(warnRows.length).toBe(2)
    // CSS 中 .hb-meter-row.hb-tone--warn > .hb-meter-value 必须是警示色，不再强制覆盖成 var(--hb-fg)
    const css = readFileSync(join(process.cwd(), 'src/client/bridge.css'), 'utf8')
    expect(css).toMatch(/\.hb-meter-row\.hb-tone--warn\s*>\s*\.hb-meter-value\s*\{[^}]*var\(--hb-warn-text\)/)
  })
})

describe('L11 · 等待配对不重复说输码框；未接入订阅时收起启用表单', () => {
  it('等待配对区只说一次「会出现输码框（约 10 分钟有效）」，不再重复虚线框', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const { host } = mount(baseView({
      enabled: true,
      connected: false,
      allowSend: false,
      alias: 'dsh-wait-1234',
    }))
    const txt = textOf(host)
    expect(txt.match(/由你本人在这里输入/g)?.length).toBe(1)
    expect(txt).toContain('约 10 分钟有效')
    expect(host.querySelector('.hb-wait-note')).toBeNull()
  })

  it('未接入订阅账号时收起「启用桥接」表单，只保留去设置添加账号的动作', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const openSettings = vi.fn(() => true)
    const { host } = mount(baseView({
      enabled: false,
      connected: false,
      allowSend: false,
      available: false,
      reason: 'subscription-not-configured',
    }), { openSettings })
    expect(host.querySelector('[data-hb="alias-input"]')).toBeNull()
    expect(host.querySelector('[data-hb="enable-submit"]')).toBeNull()
    const btn = [...host.querySelectorAll('button')].find(b => textOf(b).includes('去设置添加账号'))!
    expect(btn).toBeTruthy()
    await press(btn)
    expect(openSettings).toHaveBeenCalledTimes(1)
  })
})

describe('N5 · 桥接排队不重复写「已等 X 秒」、运行中标子智能体数、非主会话可跳回已记住主会话', () => {
  it('排队行只写一次「已等 X 秒」；运行中工作会话显示子智能体数量', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      remembered: true,
      parallel: { enabled: true, max: 4, effective: 4, available: true, running: 1, queued: 1 },
      workers: [{ sessionId: 'w-1', title: 'T3 · 子智能体排查', state: 'running' }],
      jobs: [
        {
          id: 'run-sub-1', state: 'running', updatedAt: T0 - 5_000, sessionId: 'w-1', worker: true,
          trace: { id: 'run-sub-1', state: 'running', endpoint: 'go-1', steps: [{ phase: 'queued', at: T0 - 10_000 }, { phase: 'running', at: T0 - 9_000 }] },
        },
        {
          id: 'q-wait-1', state: 'queued', updatedAt: T0 - 10_000, position: 1,
          waiting: { reason: 'worker_slot', since: T0 - 10_000 },
          trace: { id: 'q-wait-1', state: 'queued', steps: [{ phase: 'queued', at: T0 - 10_000 }] },
        },
      ],
    }), {
      subagentsOf: id => id === 'w-1' ? { total: 2, running: 2 } : undefined,
    })

    const rows = [...host.querySelectorAll('li.hb-job')]
    const runRow = rows.find(li => textOf(li).includes('run-sub-1'))!
    expect(textOf(runRow)).toContain('子智能体 2')

    const qRow = rows.find(li => textOf(li).includes('q-wait-1'))!
    const matches = textOf(qRow).match(/已等 \d+ 秒/g) ?? []
    expect(matches.length).toBe(1)
  })

  it('在非主会话点开桥接时，若另一会话已记住本机，显示已连接主会话入口并支持一键跳转', async () => {
    const openSession = vi.fn(() => true)
    const close = vi.fn()
    const { host } = mount(baseView({
      sessionId: 'other-conv',
      enabled: false,
      connected: false,
      allowSend: false,
      remember: {
        grant: { sessionId: 'main-conv-id', sessionLabel: '需求排查', isCurrentSession: false, write: true },
        hasCompletedJob: false,
        eligible: false,
        needsRememberedArg: false,
      },
    }), { openSession, close })

    const txt = textOf(host)
    expect(txt).toContain('需求排查')
    const btn = [...host.querySelectorAll('button')].find(b => textOf(b).includes('打开主会话'))!
    expect(btn).toBeTruthy()
    await press(btn)
    expect(openSession).toHaveBeenCalledWith('main-conv-id')
    expect(close).toHaveBeenCalledWith(false)
  })
})

describe('N12 · 去内部模型 ID、不连写两次会话忙碌、360 窄窗无行首圆点、统一时间格式', () => {
  it('未切到智能订阅模型时不暴露内部 provider/model ID；非主会话忙碌时「会话忙碌」只出现一次', () => {
    const wrong = mount(baseView({
      enabled: false,
      connected: false,
      allowSend: false,
      available: false,
      provider: 'demo-other',
      model: 'demo-chat',
      reason: 'not-simulation-route',
    }))
    const wrongTxt = textOf(wrong.host)
    expect(wrongTxt).not.toContain('demo-other')
    expect(wrongTxt).not.toContain('demo-chat')
    expect(wrongTxt).not.toContain('smart-flash-live/flash-1214')

    const busyOther = mount(baseView({
      enabled: false,
      connected: false,
      allowSend: false,
      available: false,
      busy: true,
      reason: 'busy',
    }))
    const busyMatches = textOf(busyOther.host).match(/会话忙碌/g) ?? []
    expect(busyMatches.length).toBe(1)
  })

  it('360 窄窗 CSS 在折行时去掉 .hb-status-load 前导圆点（且在层叠顺序上晚于默认圆点规则）', () => {
    const css = readFileSync(join(process.cwd(), 'src/client/bridge.css'), 'utf8')
    const dotPos = css.indexOf('.hb-status-load::before { content: "·"')
    expect(dotPos).toBeGreaterThan(-1)
    expect(css.slice(dotPos)).toMatch(/@media\s*\(max-width:\s*30rem\)\s*\{[\s\S]*?\.hb-status-load::before\s*\{\s*content:\s*none/)
  })

  it('恢复时间统一写法：一天内写「约 HH:MM 恢复」，超过一天写「周X HH:MM」', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const inTwoHours = new Date(T0 + 2 * 3_600_000).toISOString()
    const inTwoDays = new Date(T0 + 50 * 3_600_000).toISOString()
    const { host } = mount(baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        meters: {
          go: { eligible: false, checkedAt: T0 - 2_000, windows: [{ key: 'rolling', percent: 100, status: 'limited', resetsAt: inTwoHours }] },
          ollama: { eligible: false, checkedAt: T0 - 2_000, reason: 'RATE_LIMITED', retryAtMs: T0 + 50 * 3_600_000 },
        },
      },
    }))
    const txt = textOf(host.querySelector('.hb-usage'))
    expect(txt).toMatch(/约 \d{2}:\d{2} 恢复/)
    expect(txt).toMatch(/周[日一二三四五六] \d{2}:\d{2}/)
    expect(txt).not.toContain('分钟后恢复')
  })
})

describe('H6 · 窄窗（360 / 544）展开「管理连接」切换为面板内二级页并配「返回」', () => {
  it('窄窗打开管理连接后隐藏主列表并展示返回按钮，点击返回回到主面板', async () => {
    mockMatchMedia(q => q.includes('600px') || q.includes('400px'))
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      jobs: [{ id: 'job-h6', state: 'completed', updatedAt: T0 }],
    }))
    expect(host.querySelector('.hb-jobs-section')).not.toBeNull()
    await press(host.querySelector<HTMLButtonElement>('.hb-manage-toggle')!)
    // 二级页覆盖正文：隐藏正文（不卸载，以便返回时保留查找字和展开的时间线），且只保留顶部一个返回按钮
    expect(host.querySelector('.hb-manage--page')).not.toBeNull()
    expect(host.querySelector<HTMLElement>('.hb-body')?.hidden).toBe(true)
    expect(host.querySelector<HTMLElement>('.hb-body')?.style.display).toBe('none')
    expect(host.querySelector('.hb-jobs-section')?.closest('[hidden]')).not.toBeNull()
    const backBtns = [...host.querySelectorAll('button')].filter(b => textOf(b).includes('返回'))
    expect(backBtns).toHaveLength(1)
    expect(host.querySelector('[data-hb="manage-toggle"]')).toBeNull()
    await press(backBtns[0]!)
    expect(host.querySelector('.hb-manage--page')).toBeNull()
    expect(host.querySelector<HTMLElement>('.hb-body')?.hidden).toBe(false)
    expect(host.querySelector<HTMLElement>('.hb-body')?.style.display).toBe('')
    expect(host.querySelector('.hb-jobs-section')?.closest('[hidden]')).toBeNull()
    expect(host.querySelector('[data-hb="manage-toggle"]')).not.toBeNull()
  })
})

describe('H7 · 点灰色遮罩可关闭面板；展开「管理连接」后焦点在正文按 Esc 先收起「管理连接」', () => {
  it('展开「管理连接」后焦点在正文刷新按钮上按 Esc，只收起「管理连接」而不关闭面板', async () => {
    const close = vi.fn()
    const { host } = mount(baseView({}), { close })
    await press(host.querySelector<HTMLButtonElement>('.hb-manage-toggle')!)
    expect(host.querySelector('.hb-manage')).not.toBeNull()
    const refreshBtn = host.querySelector<HTMLButtonElement>('[data-hb="refresh"]')!
    refreshBtn.focus()
    await act(async () => {
      refreshBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await tick()
    })
    expect(host.querySelector('.hb-manage')).toBeNull()
    expect(close).not.toHaveBeenCalled()
  })

  it('点击 <dialog class="hb-modal"> 遮罩区域可关闭面板，点面板内部不关闭', async () => {
    const entryPath: string = '../../../src/client/index.tsx'
    const entryMod = await import(entryPath)
    vi.stubGlobal('__BRIDGE_CSS__', '.hb-dock{}')

    type Reg = { def: { name: string; id: string; inject: (id: string) => Record<string, unknown> }; Component: ComponentType<Record<string, unknown>> }
    const regs: Reg[] = []
    const disposers: (() => void)[] = []
    const v = baseView({ sessionId: 'sess-h7' })
    const ctx = {
      effect(fn: () => () => void) { disposers.push(fn()) },
      slots: {
        inject(_n: string, f: () => () => void) { disposers.push(f()) },
        register(def: Reg['def'], Component: ComponentType<Record<string, unknown>>) { regs.push({ def, Component }); return () => {} },
      },
      sessions: { subagentAddress: () => undefined },
      remote: { $host: { isLoopback: true }, $mount: vi.fn(async () => {}) },
      get: vi.fn(() => ({ request: vi.fn(async () => ({ ok: true, value: v })) })),
    }
    entryMod.apply(ctx as never)
    cleanups.push(() => { for (const d of disposers.splice(0).reverse()) d() })

    const dockReg = regs.find(r => r.def.name === 'conversation.input.right')!
    const el = document.createElement('div')
    document.body.append(el)
    const root = createRoot(el)
    cleanups.push(() => act(() => root.unmount()))
    await act(async () => { root.render(<dockReg.Component {...dockReg.def.inject('sess-h7')} />); await tick() })

    await press(el.querySelector<HTMLButtonElement>('[data-hb="trigger"]')!)
    const dialog = el.querySelector<HTMLDialogElement>('dialog.hb-modal')!
    expect(dialog.hasAttribute('open')).toBe(true)

    // 点击面板内部不关闭
    await press(el.querySelector<HTMLElement>('.hb-panel')!)
    expect(dialog.hasAttribute('open')).toBe(true)

    // 点击 dialog 自身（模拟遮罩）关闭
    await act(async () => {
      dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await tick()
    })
    expect(dialog.hasAttribute('open')).toBe(false)
  })
})

describe('H11 · Bridge 面板在 Tab 到按钮/任务后仍支持 Home / End 快速滚顶滚底', () => {
  it('焦点在刷新按钮上按 End 滚到底、按 Home 滚回顶；焦点在输入框里不拦截', async () => {
    const { host } = mount(baseView({
      enabled: false,
      connected: false,
      allowSend: false,
      available: true,
    }))
    const body = host.querySelector<HTMLElement>('.hb-body')!
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 500 })
    body.scrollTop = 0

    const refreshBtn = host.querySelector<HTMLButtonElement>('[data-hb="refresh"]')!
    refreshBtn.focus()
    await act(async () => {
      refreshBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
      await tick()
    })
    expect(body.scrollTop).toBe(500)

    await act(async () => {
      refreshBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
      await tick()
    })
    expect(body.scrollTop).toBe(0)

    // 输入框内不抢 Home / End
    body.scrollTop = 120
    const aliasInput = host.querySelector<HTMLInputElement>('[data-hb="alias-input"]')!
    aliasInput.focus()
    await act(async () => {
      aliasInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
      await tick()
    })
    expect(body.scrollTop).toBe(120)
  })
})

describe('v24ui merge · 已启用且会话忙碌（无 reason:busy）不误报「会话空闲后才能启用桥接」', () => {
  it('shows parallel info banner when enabled+parallel+busy, and single-session busy banner when non-parallel, never 启用桥接', () => {
    const p1 = mount(baseView({
      busy: true,
      parallel: { enabled: true, max: 4, effective: 3, running: 1, queued: 0 },
    }))
    const t1 = textOf(p1.host)
    expect(t1).toContain('主会话忙碌')
    expect(t1).toContain('另开工作会话')
    expect(t1).not.toContain('空闲后才能启用桥接')

    const p2 = mount(baseView({ busy: true }))
    const t2 = textOf(p2.host)
    expect(t2).toContain('空闲后才能发送新任务')
    expect(t2).not.toContain('空闲后才能启用桥接')
  })
})
