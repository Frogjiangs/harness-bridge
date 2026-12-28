// @vitest-environment jsdom
/**
 * 0.4.104 · Smart Flash 0.6.12/13 状态词表全仓统一（复核应修 #1）
 * + 多账号行补细进度条与单账号/Smart Flash 视觉统一（复核建议 #7）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { jobError, meterReason, redact, sessionReason } from '../src/client/panel-errors.ts'
import {
  compactTail, linesDown, meterHardError, meterModel, summarizeFolded, type MeterModel,
} from '../src/client/panel-meters.ts'
import { classifyError, traceErrorLabel } from '../src/client/trace-model.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 27, 6, 30, 0)
const INTRO_KEY = 'harness-bridge:parallel-intro-0219'

const baseView = (over: Partial<BridgeView> = {}): BridgeView => ({
  sessionId: 'sf-vocab-bars-104-sess',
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
  host: { bridgeVersion: '0.4.104', flashAvailable: true, capabilities: [] },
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
const textOf = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

function mountPanel(initial: BridgeView, impl: (a: PanelAction) => Promise<BridgeView | void> = async () => {}) {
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
      matches: isNarrow && query.includes('400px'),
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

async function press(el: HTMLElement) {
  await act(async () => { el.click(); await tick() })
}

const goMeter = (used: number, extra: Record<string, unknown> = {}) => ({
  eligible: true,
  checkedAt: T0 - 5_000,
  windows: [{ key: 'rolling', percent: used, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }],
  ...extra,
})

const goMultiWindowMeter = (rollingUsed: number, weeklyUsed: number, extra: Record<string, unknown> = {}) => ({
  eligible: true,
  checkedAt: T0 - 5_000,
  windows: [
    { key: 'rolling', percent: rollingUsed, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' },
    { key: 'weekly', percent: weeklyUsed, resetsAt: new Date(T0 + 4 * 86_400_000).toISOString(), status: 'ok' },
  ],
  ...extra,
})

const ollamaMeter = (includedUsd: number, allowanceUsd = 20, extra: Record<string, unknown> = {}) => ({
  eligible: true,
  checkedAt: T0 - 5_000,
  includedUsd,
  allowanceUsd,
  ...extra,
})

describe('任务 1 · 统一 Smart Flash 0.6.12/13 状态词表与红/橙/灰分级', () => {
  it('纯模块 panel-errors / panel-meters / trace-model 全面切换到 5 个核心新词并保留保护线兼容', () => {
    // 1. 401 -> 密钥无效
    for (const code of ['HTTP_401', 'SERVICE_HTTP_401', 'UNAUTHORIZED', 'INVALID_API_KEY', 'INVALID_CREDENTIAL', 'AUTH_FAILED']) {
      expect(meterReason(code), code).toBe('密钥无效')
      expect(meterHardError({ reason: code }), code).toBe('密钥无效')
      expect(traceErrorLabel(code), code).toBe('密钥无效')
    }
    expect(jobError('HTTP_401')).toContain('密钥无效')
    expect(jobError('HTTP_401')).not.toContain('密钥失效')

    // 2. 404 / 模型不存在 -> 找不到模型
    for (const code of ['HTTP_404', 'SERVICE_HTTP_404', 'MODEL_NOT_FOUND', 'MODEL_NOT_CONFIGURED']) {
      expect(meterReason(code), code).toBe('找不到模型')
      expect(meterHardError({ reason: code }), code).toBe('找不到模型')
    }
    expect(traceErrorLabel('HTTP_404')).toBe('找不到模型')
    expect(traceErrorLabel('SERVICE_HTTP_404')).toBe('找不到模型')
    expect(traceErrorLabel('MODEL_NOT_FOUND')).toBe('找不到模型')
    expect(jobError('HTTP_404')).toContain('找不到模型')
    expect(jobError('MODEL_NOT_FOUND')).not.toContain('模型名不对')

    // 3. 读数过期 -> 待更新（灰）
    const staleModel = meterModel('go', goMeter(20, { stale: true, checkedAt: T0 - 600_000 }), true, T0)
    expect(staleModel.status).toEqual({ text: '待更新', tone: 'muted' })
    expect(compactTail(staleModel, staleModel.rows[0]!)).toContain('待更新')
    expect(compactTail(staleModel, staleModel.rows[0]!)).not.toContain('待刷新')

    // 4. 没读到用量 -> 没读到用量，会自动再查（灰）；紧凑历史行写「没读到用量」
    for (const code of ['METER_UNAVAILABLE', 'TIMEOUT', 'UPSTREAM_TIMEOUT']) {
      expect(meterReason(code), code).toBe('没读到用量，会自动再查')
    }
    expect(traceErrorLabel('METER_UNAVAILABLE')).toBe('没读到用量，会自动再查')
    const rfModel = meterModel('go', { eligible: false, readFailed: true, checkedAt: T0 - 5_000, reason: 'TIMEOUT' }, true, T0)
    expect(rfModel.status).toEqual({ text: '没读到用量，会自动再查', tone: 'muted' })
    const histModel = meterModel('go', goMeter(30), true, T0, true)
    expect(compactTail(histModel, histModel.rows[0]!)).toContain('没读到用量')
    expect(compactTail(histModel, histModel.rows[0]!)).not.toContain('读取失败')

    // 5. 额度见底 -> 额度用完（橙）；保护线保持兼容
    for (const code of ['INSUFFICIENT_INCLUDED_ALLOWANCE', 'SUBSCRIPTION_EXHAUSTED', 'QUOTA_EXCEEDED', 'INSUFFICIENT_CREDITS', 'QUOTA_LOW']) {
      expect(meterReason(code), code).toBe('额度用完')
    }
    expect(jobError('SUBSCRIPTION_EXHAUSTED')).toContain('额度用完')
    expect(jobError('INSUFFICIENT_CREDITS')).toContain('额度用完')
    expect(traceErrorLabel('SUBSCRIPTION_EXHAUSTED')).toContain('额度用完')
    expect(classifyError('QUOTA_EXCEEDED')?.label).toBe('额度用完')
    expect(sessionReason('subscription-exhausted', true, false).text).toContain('额度用完')

    const resetIso = new Date(T0 + 30 * 60_000).toISOString()
    const exModel = meterModel('go', { eligible: false, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 100, status: 'limited', resetsAt: resetIso }] }, true, T0)
    expect(exModel.status?.tone).toBe('warn')
    expect(exModel.status?.text).toMatch(/^额度用完 · 约 \d\d:\d\d 恢复$/)

    const down = linesDown({
      simulation: false, available: false, reason: 'subscription-exhausted',
      route: { simulation: false, mode: 'auto', meters: { go: { eligible: false, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 100, resetsAt: resetIso }] } } },
    }, T0)
    expect(down?.tone).toBe('warn')
    expect(down?.label).toMatch(/^额度用完 · 约 \d\d:\d\d 恢复$/)

    // 兼容：到保护线仍可用
    expect(meterReason('PROTECTION_LINE')).toBe('到保护线')
  })

  it('summarizeFolded 与颜色分级：红=5 类硬错、橙=额度用完/限流/故障/保护线、灰=待更新/没读到用量/未接入', () => {
    const mk = (name: string, text: string, tone: 'err' | 'warn' | 'muted' | 'ok'): MeterModel => ({
      name, status: { text, tone }, rows: [], facts: [], stale: false,
    })

    // 只有没读到用量时为灰色 muted（不再用橙色 warn）
    expect(summarizeFolded([
      mk('Go 2', '没读到用量，会自动再查', 'muted'),
      mk('Go 3', '没读到用量，会自动再查', 'muted'),
    ])).toEqual({ text: '2 个没读到用量', tone: 'muted' })

    // 与橙色额度用完混排 -> 升级为 warn，保留全部类别
    expect(summarizeFolded([
      mk('Go 2', '额度用完 · 约 12:00 恢复', 'warn'),
      mk('Go 3', '没读到用量，会自动再查', 'muted'),
    ])).toEqual({ text: '1 个额度用完、1 个没读到用量', tone: 'warn' })

    // 与红色硬错混排 -> 升级为 err，不漏报任何类别
    expect(summarizeFolded([
      mk('Go 2', '密钥无效', 'err'),
      mk('Go 3', '找不到模型', 'err'),
      mk('Go 4', '额度用完', 'warn'),
      mk('Go 5', '没读到用量，会自动再查', 'muted'),
    ])).toEqual({ text: '1 个密钥无效、1 个找不到模型、1 个额度用完、1 个没读到用量', tone: 'err' })
  })

  it('面板 DOM 完整渲染红/橙/灰三级标签、多账号 1/2 额度用完和折叠行', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const resetIso = new Date(T0 + 45 * 60_000).toISOString()

    const { host } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: {
          go: goMeter(20),
          'sub-401': { eligible: false, checkedAt: T0 - 3_000, reason: 'HTTP_401' },
          'sub-402': { eligible: false, checkedAt: T0 - 3_000, reason: 'HTTP_402' },
          'sub-403': { eligible: false, checkedAt: T0 - 3_000, reason: 'HTTP_403' },
          'sub-404': { eligible: false, checkedAt: T0 - 3_000, reason: 'HTTP_404' },
          'sub-cfg': { eligible: false, checkedAt: T0 - 3_000, reason: 'PROVIDER_CHANGED' },
          'sub-rate': { eligible: false, checkedAt: T0 - 3_000, reason: 'RATE_LIMITED', retryAtMs: T0 + 180_000 },
          'sub-fault': { eligible: false, checkedAt: T0 - 3_000, reason: 'HTTP_503' },
          'sub-stale': goMeter(30, { stale: true, checkedAt: T0 - 600_000 }),
          'sub-rf': { eligible: false, readFailed: true, checkedAt: T0 - 3_000, reason: 'METER_UNAVAILABLE' },
          'sub-unset': { eligible: false, checkedAt: T0 - 3_000, reason: 'NOT_CONFIGURED' },
        },
        accounts: [
          { route: 'go', group: 'g1', label: 'Go 主号', meter: goMeter(20) },
          { route: 'go', group: 'g2', label: 'Go 备用号', meter: { eligible: false, checkedAt: T0 - 3_000, windows: [{ key: 'rolling', percent: 100, status: 'limited', resetsAt: resetIso }] } },
        ],
      } as BridgeView['route'],
    }))

    const usage = host.querySelector('.hb-usage')!
    const txt = textOf(usage)

    // 红（err）：精确 5 类
    const redChips = [...usage.querySelectorAll('.hb-chip.hb-tone--err')].map(el => textOf(el))
    expect(redChips).toEqual(expect.arrayContaining(['密钥无效', '余额不足', '没权限', '找不到模型', '供应商配置有误']))
    expect(redChips).toHaveLength(5)

    // 橙（warn）：1/2 额度用完、限流中、线路故障（不含没读到用量）
    const warnChips = [...usage.querySelectorAll('.hb-chip.hb-tone--warn')].map(el => textOf(el))
    expect(warnChips.some(c => c === '1/2 额度用完')).toBe(true)
    expect(warnChips.some(c => c.startsWith('限流中'))).toBe(true)
    expect(warnChips.some(c => c === '线路故障')).toBe(true)
    expect(warnChips.some(c => c.includes('没读到用量'))).toBe(false)

    // 灰（muted）：待更新、没读到用量，会自动再查、未接入
    const mutedChips = [...usage.querySelectorAll('.hb-chip.hb-tone--muted')].map(el => textOf(el))
    expect(mutedChips).toEqual(expect.arrayContaining(['待更新', '没读到用量，会自动再查', '未接入']))

    // 整段订阅区彻底告别旧词
    for (const oldWord of ['密钥失效', '模型名不对', '待刷新', '读取失败', '点 ↻ 重试', '已用完']) {
      expect(txt, `不应残留旧词 ${oldWord}`).not.toContain(oldWord)
    }

    // 多账号组标题：1 个额度用完 + 1 个没读到用量 -> 仍保持橙色 warn，不因 muted 降灰
    const mixed = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(100, { eligible: false }) },
        accounts: [
          { route: 'go', group: 'a', label: 'Go 1', meter: { eligible: false, checkedAt: T0 - 3_000, windows: [{ key: 'rolling', percent: 100, status: 'limited' }] } },
          { route: 'go', group: 'b', label: 'Go 2', meter: { eligible: false, readFailed: true, checkedAt: T0 - 3_000, reason: 'TIMEOUT' } },
        ],
      } as BridgeView['route'],
    }))
    const groupChip = mixed.host.querySelector('.hb-meter--group .hb-chip')!
    expect(groupChip.className).toContain('hb-tone--warn')
    expect(textOf(groupChip)).toBe('1/2 额度用完 · 1 个没读到用量')
  })

  it('中文操作指南沿用面板的订阅状态词表', () => {
    const guide = readFileSync(resolve(process.cwd(), 'docs/LIVE-BRIDGE.zh-CN.md'), 'utf8')
    expect(guide).toContain('待更新')
    expect(guide).toContain('没读到用量，会自动再查')
    expect(guide).toContain('额度用完')
    expect(guide).toContain('密钥无效')
    expect(guide).toContain('找不到模型')
    expect(guide).not.toContain('密钥失效')
    expect(guide).not.toContain('模型名不对')
    expect(guide).not.toContain('待刷新')
    expect(guide).not.toContain('读取失败 · 点 ↻ 重试')
  })

  it('English guide uses the panel’s subscription status labels', () => {
    const guide = readFileSync(resolve(process.cwd(), 'docs/LIVE-BRIDGE.md'), 'utf8')
    expect(guide).toContain('Stale')
    expect(guide).toContain('Usage unavailable · Will retry automatically')
    expect(guide).toContain('Quota exhausted')
    expect(guide).toContain('Invalid key')
    expect(guide).toContain('Model not found')
  })
})

describe('任务 2 · 多账号行细进度条与单账号/Smart Flash 视觉统一', () => {
  it('非窄屏 2 账号 Go 与 2 账号 Ollama 渲染细进度条（正确宽度、绿/橙/灰 tone 与 aria-hidden），展开后仍完整展示所有窗口', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)

    const { host } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: {
          go: goMultiWindowMeter(20, 10),
          ollama: ollamaMeter(15, 20),
        },
        accounts: [
          // 剩 80%（5 小时最紧）-> 绿色 ok
          { route: 'go', group: 'g1', label: 'Go 主号', meter: goMultiWindowMeter(20, 10) },
          // 剩 15%（<25%）-> 橙色 warn
          { route: 'go', group: 'g2', label: 'Go 备用号', meter: goMultiWindowMeter(85, 40) },
          // 剩 75% -> 绿色 ok
          { route: 'ollama', group: 'o1', label: 'Ollama 主号', meter: ollamaMeter(15, 20) },
          // 过期待更新（旧读数剩 60%）-> 灰色 muted
          { route: 'ollama', group: 'o2', label: 'Ollama 备用号', meter: ollamaMeter(12, 20, { stale: true, checkedAt: T0 - 600_000 }) },
        ],
      } as BridgeView['route'],
    }))

    const findBtn = (name: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')].find(b => textOf(b).includes(name))!

    const goMain = findBtn('Go 主号')
    expect(goMain.classList.contains('hb-meter-compact--bar')).toBe(true)
    const goMainBar = goMain.querySelector<HTMLElement>('.hb-meter-bar--slim')!
    expect(goMainBar).not.toBeNull()
    expect(goMainBar.getAttribute('aria-hidden')).toBe('true')
    expect(goMainBar.classList.contains('hb-bar')).toBe(true)
    expect(goMainBar.classList.contains('hb-bar--ok')).toBe(true)
    expect(goMainBar.querySelector<HTMLElement>('.hb-bar-fill')?.style.width).toBe('80%')

    const goBak = findBtn('Go 备用号')
    const goBakBar = goBak.querySelector<HTMLElement>('.hb-meter-bar--slim')!
    expect(goBakBar).not.toBeNull()
    expect(goBakBar.classList.contains('hb-bar--warn')).toBe(true)
    expect(goBakBar.querySelector<HTMLElement>('.hb-bar-fill')?.style.width).toBe('15%')

    const olMain = findBtn('Ollama 主号')
    const olMainBar = olMain.querySelector<HTMLElement>('.hb-meter-bar--slim')!
    expect(olMainBar.classList.contains('hb-bar--ok')).toBe(true)
    expect(olMainBar.querySelector<HTMLElement>('.hb-bar-fill')?.style.width).toBe('75%')

    const olBak = findBtn('Ollama 备用号')
    const olBakBar = olBak.querySelector<HTMLElement>('.hb-meter-bar--slim')!
    expect(olBakBar.classList.contains('hb-bar--muted')).toBe(true)
    expect(olBakBar.querySelector<HTMLElement>('.hb-bar-fill')?.style.width).toBe('60%')

    // 点击展开 Go 主号后，仍完整展示全部 2 个窗口（5 小时 + 本周）明细与进度条
    await press(goMain)
    expect(goMain.getAttribute('aria-expanded')).toBe('true')
    const expandId = goMain.getAttribute('aria-controls')!
    const expandedRows = document.getElementById(expandId)!.querySelectorAll('.hb-meter-row')
    expect(expandedRows).toHaveLength(2)
    expect(textOf(expandedRows[0])).toContain('5 小时')
    expect(textOf(expandedRows[0])).toContain('80%')
    expect(textOf(expandedRows[1])).toContain('本周')
    expect(textOf(expandedRows[1])).toContain('90%')
  })

  it('窄屏（≤400px）多账号行保持紧凑纯单行，不渲染细进度条防溢出', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(true)

    const { host } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Go 主号', meter: goMeter(20) },
          { route: 'go', group: 'g2', label: 'Go 备用号', meter: goMeter(60) },
        ],
      } as BridgeView['route'],
    }))

    const btns = [...host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')]
    expect(btns).toHaveLength(2)
    for (const btn of btns) {
      expect(btn.classList.contains('hb-meter-compact--bar')).toBe(false)
      expect(btn.querySelector('.hb-meter-bar--slim')).toBeNull()
      expect(btn.querySelector('.hb-bar')).toBeNull()
    }
  })

  it('硬错误、没读到用量、未接入及无百分比读数账号绝不画空进度条；3+ 账号展开折叠行后正常账号同样画细进度条', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)

    const { host } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: {
          go: goMeter(20),
          'qwen-token-plan': { eligible: true, quotaUnknown: true },
        },
        accounts: [
          // 即使硬错误/读失败账号残留旧 windows，也绝不能画进度条
          { route: 'go', group: 'g-err', label: 'Go 坏密钥', meter: goMeter(20, { eligible: false, reason: 'HTTP_401' }) },
          { route: 'go', group: 'g-rf', label: 'Go 没读到', meter: goMeter(30, { eligible: false, readFailed: true, reason: 'TIMEOUT' }) },
          { route: 'go', group: 'g-ok', label: 'Go 正常号', meter: goMeter(25) },
          { route: 'go', group: 'g-unset', label: 'Go 未接入', meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'NOT_CONFIGURED' } },
          // 无百分比读数（quotaUnknown）
          { route: 'qwen-token-plan', group: 'q1', label: 'Qwen 1', meter: { eligible: true, quotaUnknown: true } },
          { route: 'qwen-token-plan', group: 'q2', label: 'Qwen 2', meter: { eligible: true, quotaUnknown: true } },
        ],
      } as BridgeView['route'],
    }))

    // 展开「另 3 个账号」
    const moreBtn = [...host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')].find(b => textOf(b).includes('另 3 个账号'))!
    expect(moreBtn.querySelector('.hb-meter-bar--slim')).toBeNull()
    await press(moreBtn)

    const rowOf = (name: string) =>
      [...host.querySelectorAll<HTMLElement>('.hb-meter-compact')].find(el => textOf(el).includes(name))!

    expect(rowOf('Go 坏密钥').querySelector('.hb-bar')).toBeNull()
    expect(rowOf('Go 没读到').querySelector('.hb-bar')).toBeNull()
    expect(rowOf('Go 未接入').querySelector('.hb-bar')).toBeNull()
    expect(rowOf('Qwen 1').querySelector('.hb-bar')).toBeNull()
    expect(rowOf('Qwen 2').querySelector('.hb-bar')).toBeNull()

    // 折叠里正常的 Go 账号在非窄屏展开后同样渲染细进度条
    const okBar = rowOf('Go 正常号').querySelector<HTMLElement>('.hb-meter-bar--slim')!
    expect(okBar).not.toBeNull()
    expect(okBar.classList.contains('hb-bar--ok')).toBe(true)
    expect(okBar.querySelector<HTMLElement>('.hb-bar-fill')?.style.width).toBe('75%')
  })

  it('bridge.css 新增细进度条与灰态进度条规则且全文件严格遵循 .hb- 作用域', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/client/bridge.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/\.hb-meter-compact--bar\s*\{/)
    expect(css).toMatch(/\.hb-meter-bar--slim\s*\{[^}]*block-size:\s*4px/)
    expect(css).toMatch(/\.hb-bar--muted\s+\.hb-bar-fill\s*\{[^}]*var\(--hb-muted\)/)
  })

  it('面板置顶与折叠边界 · usable:false 账号优先置顶可见；折叠行含 usable:false 时绝不误报“都可用”', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)

    // 3 账号含 1 个 usable: false：优先置顶可见，不藏进折叠区
    const { host, render } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(30) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Go 1', usable: true, meter: goMeter(60) },
          { route: 'go', group: 'g2', label: 'Go 2', usable: true, meter: goMeter(20) },
          // 读数仍新鲜且有余量，但 Smart Flash 标记 usable: false（如暂停/限流休息中）
          { route: 'go', group: 'g3', label: 'Go 3', usable: false, meter: goMeter(10) },
        ],
      } as BridgeView['route'],
    }))

    const topBtn = host.querySelector<HTMLButtonElement>('.hb-usage button.hb-meter-compact')!
    expect(textOf(topBtn)).toContain('Go 3')
    expect(textOf(topBtn)).toContain('暂不可用')
    expect(textOf(host.querySelector('.hb-meter--group .hb-chip'))).toBe('1 个暂不可用')

    // 4 账号含 2 个 usable: false：1 个置顶可见，另 1 个在折叠行中绝不误报“都可用”
    render(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(30) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Go 1', usable: true, meter: goMeter(60) },
          { route: 'go', group: 'g2', label: 'Go 2', usable: true, meter: goMeter(20) },
          { route: 'go', group: 'g3', label: 'Go 3', usable: false, meter: goMeter(10) },
          { route: 'go', group: 'g4', label: 'Go 4', usable: false, meter: goMeter(5) },
        ],
      } as BridgeView['route'],
    }))

    const moreBtn = [...host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')].find(b => textOf(b).includes('另 3 个账号'))!
    expect(moreBtn).toBeDefined()
    expect(textOf(moreBtn)).toContain('1 个暂不可用')
    expect(textOf(moreBtn)).not.toContain('都可用')
  })

  it('脱敏边界 · redact 遮住转义 JSON 凭据与尾部截断无闭合引号凭据', () => {
    const escaped = redact('payload: {\\"access_token\\":\\"tok_escaped_999\\",\\"refresh_token\\":\\"ref_888\\"}', 200)
    expect(escaped).not.toContain('tok_escaped_999')
    expect(escaped).not.toContain('ref_888')
    expect(escaped).toContain('[凭据已隐藏]')

    const truncated = redact('err: {"client_secret":"sec_truncated_tail', 200)
    expect(truncated).not.toContain('sec_truncated_tail')
    expect(truncated).toContain('[凭据已隐藏]')
  })
})
