// @vitest-environment jsdom
/**
 * 0.4.104 · 独立复核第 2 节第 2 条（P1）：
 * 折叠多账号（3+ 账号）中暂停/限流休息/实时不可用（usable: false）但上次读数仍新鲜的账号，
 * 绝不能误报「都可用」，须准确提示「N 个暂不可用」并兼顾与过期「待更新」/硬错误/没读到用量的复合展示；
 * 展开后每个账号仍按 W1 统一状态词表展示具体原因，不破坏 2 账号与全部可用场景及只读脱敏边界。
 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { summarizeFolded, summarizeMoreAccounts, type MeterModel } from '../src/client/panel-meters.ts'
import { parseView } from '../src/client/remote.ts'
import { liveRoute } from '../src/live-service.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 27, 6, 30, 0)
const INTRO_KEY = 'harness-bridge:parallel-intro-0219'

const baseView = (over: Partial<BridgeView> = {}): BridgeView => ({
  sessionId: 'collapsed-usable-104-sess',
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

const foldedButton = (host: ParentNode, count: number) => {
  const btn = [...host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')]
    .find(b => textOf(b).includes(`另 ${count} 个账号`))
  expect(btn, `应存在「另 ${count} 个账号」折叠行`).toBeDefined()
  return btn!
}

describe('1. 全链路 usable 透传（liveRoute → parseView → BridgePanel）且只读脱敏边界不动', () => {
  it('liveRoute 在面板投影和只读投影都透传 usable，只读仍剥离 label/endpointIds 并匿名化 group；面板端到端不误报「都可用」', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)

    const rawProjection = {
      apiVersion: 1 as const,
      pick: 'auto' as const,
      subscriptionRoutes: ['go'],
      meters: { go: goMeter(30) },
      accounts: [
        {
          route: 'go', group: 'go-main', label: '主力号', limit: 2, limitSource: 'learned', inFlight: 0,
          usable: true, endpointIds: ['go-1'], meter: goMeter(60),
        },
        {
          route: 'go', group: 'go-bak', label: '备用号', limit: 2, limitSource: 'learned', inFlight: 0,
          usable: true, endpointIds: ['go-2'], meter: goMeter(20),
        },
        {
          route: 'go', group: 'go-paused', label: '限流休息号', limit: 2, limitSource: 'learned', inFlight: 0,
          usable: false, endpointIds: ['go-3'], meter: goMeter(10),
        },
      ],
    }

    // 1) 面板投影（readOnly: false）：完整保留 usable + label + endpointIds
    const panelRoute = liveRoute(rawProjection, { readOnly: false })
    expect(panelRoute.accounts?.map(a => a.usable)).toEqual([true, true, false])
    expect(panelRoute.accounts?.map(a => a.label)).toEqual(['主力号', '备用号', '限流休息号'])
    expect(panelRoute.accounts?.map(a => a.endpointIds)).toEqual([['go-1'], ['go-2'], ['go-3']])

    // 2) 只读投影（readOnly: true）：透传 usable，但严格剥离 label/endpointIds 并匿名化 group
    const readOnlyRoute = liveRoute(rawProjection, { readOnly: true })
    expect(readOnlyRoute.accounts?.map(a => a.usable)).toEqual([true, true, false])
    expect(readOnlyRoute.accounts?.map(a => a.group)).toEqual(['account-1', 'account-2', 'account-3'])
    for (const acc of readOnlyRoute.accounts ?? []) {
      expect(acc).not.toHaveProperty('label')
      expect(acc).not.toHaveProperty('endpointIds')
    }
    expect(JSON.stringify(readOnlyRoute)).not.toContain('主力号')
    expect(JSON.stringify(readOnlyRoute)).not.toContain('go-3')

    // 3) 经 parseView 传入 BridgePanel：AUDIT-104 P2 #2 优先把 usable: false 置顶展示，组头同样标橙「1 个暂不可用」
    const parsed = parseView(baseView({ route: panelRoute as BridgeView['route'] }), 'collapsed-usable-104-sess')
    expect(parsed.route?.accounts?.map(a => a.usable)).toEqual([true, true, false])

    const { host } = mountPanel(parsed)
    const topBtn = host.querySelector<HTMLButtonElement>('.hb-usage button.hb-meter-compact')!
    expect(textOf(topBtn)).toContain('限流休息号')
    expect(textOf(topBtn)).toContain('暂不可用')
    expect(topBtn.querySelector('.hb-tone--warn')).not.toBeNull()

    const groupChip = host.querySelector('.hb-meter--group .hb-chip')
    expect(groupChip).not.toBeNull()
    expect(textOf(groupChip)).toBe('1 个暂不可用')
    expect(groupChip?.className).toContain('hb-tone--warn')
  })
})

describe('2. 3+ 账号折叠摘要：全可用 / 1~2 个 usable:false 新鲜读数 / 与过期待更新及硬错复合', () => {
  it('3+ 账号折叠且全部 usable: true + 读数新鲜 → 显示「都可用 · 最少剩 XX%」（无百分比读数显示「都可用」）', () => {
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
          { route: 'go', group: 'g1', label: 'Go 1', usable: true, meter: goMeter(70) }, // 剩 30%（置顶）
          { route: 'go', group: 'g2', label: 'Go 2', usable: true, meter: goMeter(18) }, // 剩 82%
          { route: 'go', group: 'g3', label: 'Go 3', usable: true, meter: goMeter(5) },  // 剩 95%
          { route: 'qwen-token-plan', group: 'q1', label: 'Qwen 1', usable: true, meter: { eligible: true, quotaUnknown: true } },
          { route: 'qwen-token-plan', group: 'q2', label: 'Qwen 2', usable: true, meter: { eligible: true, quotaUnknown: true } },
          { route: 'qwen-token-plan', group: 'q3', label: 'Qwen 3', usable: true, meter: { eligible: true, quotaUnknown: true } },
        ],
      } as BridgeView['route'],
    }))

    const headers = [...host.querySelectorAll('.hb-usage .hb-meter--group')]
    expect(headers).toHaveLength(2)
    for (const h of headers) expect(h.querySelector('.hb-chip')).toBeNull()

    const moreBtns = [...host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')]
      .filter(b => textOf(b).includes('另 2 个账号'))
    expect(moreBtns).toHaveLength(2)
    expect(textOf(moreBtns[0])).toContain('都可用 · 最少剩 82%')
    expect(textOf(moreBtns[1])).toContain('都可用')
    expect(textOf(moreBtns[1])).not.toContain('最少剩')
  })

  it('3+ 账号含 usable: false 新鲜读数 → 优先置顶可见，且留在折叠中的其余不可用账号绝不误报「都可用」', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)

    // 场景 A：3 账号含 1 个 usable: false（读数仍新鲜）→ 置顶可见「暂不可用」，不藏进折叠区
    const { host, render } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(25) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Go 1', usable: true, meter: goMeter(60) },
          { route: 'go', group: 'g2', label: 'Go 2', usable: true, meter: goMeter(25) },
          { route: 'go', group: 'g3', label: 'Go 3', usable: false, meter: goMeter(10) },
        ],
      } as BridgeView['route'],
    }))

    const topA = host.querySelector<HTMLButtonElement>('.hb-usage button.hb-meter-compact')!
    expect(textOf(topA)).toContain('Go 3')
    expect(textOf(topA)).toContain('暂不可用')
    expect(textOf(host.querySelector('.hb-meter--group .hb-chip'))).toBe('1 个暂不可用')

    // 场景 B：3 账号含 2 个 usable: false → 1 个置顶可见，折叠里另 1 个报「1 个暂不可用」绝不报「都可用」
    render(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(25) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Go 1', usable: true, meter: goMeter(60) },
          { route: 'go', group: 'g2', label: 'Go 2', usable: false, meter: goMeter(25) },
          { route: 'go', group: 'g3', label: 'Go 3', usable: false, meter: goMeter(10) },
        ],
      } as BridgeView['route'],
    }))

    let more = foldedButton(host, 2)
    expect(textOf(more)).toContain('1 个暂不可用')
    expect(textOf(more)).not.toContain('都可用')
    expect(more.querySelector('.hb-tone--warn')).not.toBeNull()
    expect(textOf(host.querySelector('.hb-meter--group .hb-chip'))).toBe('2 个暂不可用')

    // 场景 C：无百分比读数（quotaUnknown）含 2 个 usable: false → 1 个置顶可见 + 折叠中 1 个报「1 个暂不可用」，绝不报「都可用」
    render(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { 'qwen-token-plan': { eligible: true, quotaUnknown: true } },
        accounts: [
          { route: 'qwen-token-plan', group: 'q1', label: 'Qwen 1', usable: true, meter: { eligible: true, quotaUnknown: true } },
          { route: 'qwen-token-plan', group: 'q2', label: 'Qwen 2', usable: false, meter: { eligible: true, quotaUnknown: true } },
          { route: 'qwen-token-plan', group: 'q3', label: 'Qwen 3', usable: false, meter: { eligible: true, quotaUnknown: true } },
        ],
      } as BridgeView['route'],
    }))

    more = foldedButton(host, 2)
    expect(textOf(more)).toContain('1 个暂不可用')
    expect(textOf(more)).not.toContain('都可用')
  })

  it('3+ 账号折叠既有过期未更新（stale）又有 usable: false → 优先置顶暂不可用，4 账号折叠同时准确提示两类且单账号不重复计数', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)

    // 场景 A：3 账号时 Go 2（usable: false，priority 1）高于 Go 3（待更新，priority 2）而置顶可见；折叠里剩 Go 1 + Go 3 → 1 个待更新
    const { host, render } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Go 1', usable: true, meter: goMeter(65) },
          { route: 'go', group: 'g2', label: 'Go 2', usable: false, meter: goMeter(10) }, // 新鲜但暂停/限流（priority 1 置顶）
          { route: 'go', group: 'g3', label: 'Go 3', usable: true, meter: goMeter(20, { stale: true, checkedAt: T0 - 600_000 }) },
        ],
      } as BridgeView['route'],
    }))

    const topMixed = host.querySelector<HTMLButtonElement>('.hb-usage button.hb-meter-compact')!
    expect(textOf(topMixed)).toContain('Go 2')
    expect(textOf(topMixed)).toContain('暂不可用')
    let more = foldedButton(host, 2)
    expect(textOf(more)).toContain('1 个待更新')
    expect(textOf(more)).not.toContain('都可用')

    // 4 账号：Go 0 已用完置顶（priority 1），折叠 3 个账号中既有 1 个 usable: false 又有 1 个 stale: true + 1 个正常
    render(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', group: 'g0', label: 'Go 0', usable: false, meter: goMeter(100, { eligible: false }) },
          { route: 'go', group: 'g1', label: 'Go 1', usable: true, meter: goMeter(20) },
          { route: 'go', group: 'g2', label: 'Go 2', usable: false, meter: goMeter(10) },
          { route: 'go', group: 'g3', label: 'Go 3', usable: true, meter: goMeter(25, { stale: true, checkedAt: T0 - 600_000 }) },
        ],
      } as BridgeView['route'],
    }))

    more = foldedButton(host, 3)
    expect(textOf(more)).toContain('1 个暂不可用、1 个待更新')
    expect(textOf(more)).not.toContain('都可用')
    expect(more.querySelector('.hb-tone--warn')).not.toBeNull()
    expect(textOf(host.querySelector('.hb-meter--group .hb-chip'))).toBe('1/4 额度用完 · 1 个暂不可用')

    // 同一个账号同时 usable: false + stale: true：只计入 1 个暂不可用，不把 1 个账号算成 2 个
    render(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', group: 'g0', label: 'Go 0', usable: false, meter: goMeter(100, { eligible: false }) },
          { route: 'go', group: 'g1', label: 'Go 1', usable: true, meter: goMeter(20) },
          { route: 'go', group: 'g2', label: 'Go 2', usable: false, meter: goMeter(10, { stale: true, checkedAt: T0 - 600_000 }) },
        ],
      } as BridgeView['route'],
    }))

    more = foldedButton(host, 2)
    expect(textOf(more)).toContain('1 个暂不可用')
    expect(textOf(more)).not.toContain('1 个待更新')
    expect(textOf(more)).not.toContain('都可用')

    // 折叠里同时含「没读到用量」与「usable: false」：不能被 muted 吞掉，应标橙并同时列出两类
    render(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', group: 'g0', label: 'Go 0', usable: false, meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'HTTP_401' } },
          { route: 'go', group: 'g1', label: 'Go 1', usable: false, meter: goMeter(10) },
          { route: 'go', group: 'g2', label: 'Go 2', usable: true, meter: { eligible: false, readFailed: true, checkedAt: T0 - 5_000, reason: 'TIMEOUT' } },
          { route: 'go', group: 'g3', label: 'Go 3', usable: true, meter: goMeter(20) },
        ],
      } as BridgeView['route'],
    }))

    more = foldedButton(host, 3)
    expect(textOf(more)).toContain('1 个暂不可用、1 个没读到用量')
    expect(textOf(more)).not.toContain('都可用')
    expect(more.querySelector('.hb-tone--warn')).not.toBeNull()
  })

  it('2 账号正常场景保持原样：不折叠、组头无异常标签、保持原顺序', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    mockNarrow(false)

    const { host } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Go 主号', usable: true, meter: goMeter(20) },
          { route: 'go', group: 'g2', label: 'Go 备用号', usable: true, meter: goMeter(70) },
        ],
      } as BridgeView['route'],
    }))

    expect(host.querySelector('.hb-meter--group .hb-chip')).toBeNull()
    const names = [...host.querySelectorAll('.hb-usage .hb-meter-compact-name')].map(el => textOf(el))
    expect(names).toEqual(['Go 主号', 'Go 备用号'])
  })
})

describe('3. 展开折叠行后逐账号展示与 W1 统一词表无回归', () => {
  it('展开后每个账号准确显示 W1 具体原因（密钥无效 / 限流中 / 暂不可用 / 暂不可用 · 待更新 / 待更新 / 没读到用量）', async () => {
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
          { route: 'go', group: 'g1', label: 'Go 密钥错', usable: false, meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'HTTP_401' } },
          { route: 'go', group: 'g2', label: 'Go 限流号', usable: false, meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'RATE_LIMITED', retryAtMs: T0 + 180_000, windows: [{ key: 'rolling', percent: 30, status: 'rate-limited', resetsAt: new Date(T0 + 180_000).toISOString() }] } },
          { route: 'go', group: 'g3', label: 'Go 暂停号', usable: false, meter: goMeter(15) },
          { route: 'go', group: 'g4', label: 'Go 过期且不可用', usable: false, meter: goMeter(25, { stale: true, checkedAt: T0 - 600_000 }) },
          { route: 'go', group: 'g5', label: 'Go 过期号', usable: true, meter: goMeter(30, { stale: true, checkedAt: T0 - 600_000 }) },
          { route: 'go', group: 'g6', label: 'Go 读失败号', usable: true, meter: { eligible: false, readFailed: true, checkedAt: T0 - 5_000, reason: 'TIMEOUT' } },
          { route: 'qwen-token-plan', group: 'q1', label: 'Qwen 1', usable: true, meter: { eligible: true, quotaUnknown: true } },
          { route: 'qwen-token-plan', group: 'q2', label: 'Qwen 2', usable: true, meter: { eligible: true, quotaUnknown: true } },
          { route: 'qwen-token-plan', group: 'q3', label: 'Qwen 暂停号', usable: false, meter: { eligible: true, quotaUnknown: true } },
        ],
      } as BridgeView['route'],
    }))

    // Go 组折叠行摘要：覆盖 1 限流中 + 2 暂不可用（g3 新鲜暂停 + g4 过期且不可用）+ 1 没读到用量 + 1 待更新（g5）
    const goMore = foldedButton(host, 5)
    expect(textOf(goMore)).toContain('1 个限流中、2 个暂不可用、1 个没读到用量、1 个待更新')
    expect(textOf(goMore)).not.toContain('都可用')
    expect(goMore.querySelector('.hb-tone--warn')).not.toBeNull()

    // 展开 Go 折叠行与 Qwen 折叠行
    await press(goMore)
    const qwenMore = foldedButton(host, 2)
    await press(qwenMore)

    const rowOf = (name: string) => {
      const hit = [...host.querySelectorAll<HTMLElement>('.hb-meter-compact')].find(el => textOf(el).includes(name))
      expect(hit, `应渲染账号行「${name}」`).toBeDefined()
      return hit!
    }

    // 1. Go 密钥错（置顶，红标密钥无效，不画进度条）
    const r1 = rowOf('Go 密钥错')
    expect(textOf(r1)).toContain('密钥无效')
    expect(r1.querySelector('.hb-tone--err')).not.toBeNull()
    expect(r1.querySelector('.hb-bar')).toBeNull()

    // 2. Go 限流号（橙标限流中 + 恢复时间）
    const r2 = rowOf('Go 限流号')
    expect(textOf(r2)).toMatch(/限流中 · 约 \d\d:\d\d 恢复/)
    expect(r2.querySelector('.hb-tone--warn')).not.toBeNull()

    // 3. Go 暂停号（读数新鲜但 usable: false → 明确标橙「暂不可用」+ 橙色细进度条，点开详情同样显示「暂不可用」标签）
    const r3 = rowOf('Go 暂停号')
    expect(textOf(r3)).toContain('85%')
    expect(textOf(r3)).toContain('暂不可用')
    expect(r3.querySelector('.hb-tone--warn')).not.toBeNull()
    expect(r3.querySelector('.hb-bar--warn')).not.toBeNull()
    await press(r3)
    const r3Detail = document.getElementById(r3.getAttribute('aria-controls')!)!
    expect(textOf(r3Detail.querySelector('.hb-chip.hb-tone--warn'))).toBe('暂不可用')
    expect(textOf(r3Detail)).toContain('5 小时')
    expect(textOf(r3Detail)).toContain('85%')

    // 4. Go 过期且不可用（标橙「暂不可用 · 待更新」，进度条保持灰色表旧读数）
    const r4 = rowOf('Go 过期且不可用')
    expect(textOf(r4)).toContain('暂不可用 · 待更新')
    expect(r4.querySelector('.hb-tone--warn')).not.toBeNull()
    expect(r4.querySelector('.hb-bar--muted')).not.toBeNull()

    // 5. Go 过期号（纯过期 → 灰标「待更新」+ 灰色细进度条）
    const r5 = rowOf('Go 过期号')
    expect(textOf(r5)).toContain('待更新')
    expect(textOf(r5)).not.toContain('暂不可用')
    expect(r5.querySelector('.hb-bar--muted')).not.toBeNull()

    // 6. Go 读失败号（W1 统一词表「没读到用量，会自动再查」，不画空进度条）
    const r6 = rowOf('Go 读失败号')
    expect(textOf(r6)).toContain('没读到用量，会自动再查')
    expect(r6.querySelector('.hb-bar')).toBeNull()

    // 7. Qwen 暂停号（无百分比读数且 usable: false → 标橙「暂不可用」，不误显「可用 · 额度查不到」）
    const q3 = rowOf('Qwen 暂停号')
    expect(textOf(q3)).toContain('暂不可用')
    expect(textOf(q3)).not.toContain('可用 · 额度查不到')
    expect(q3.querySelector('.hb-tone--warn')).not.toBeNull()

    // 整段订阅区无旧词回归
    const usageText = textOf(host.querySelector('.hb-usage'))
    for (const oldWord of ['密钥失效', '模型名不对', '待刷新', '读取失败', '已用完']) {
      expect(usageText, `不应残留旧词 ${oldWord}`).not.toContain(oldWord)
    }
  })

  it('纯函数 summarizeFolded / summarizeMoreAccounts 正确汇总 usable: false、硬错、限流与可选 stale（不重复计数）', () => {
    const mk = (over: Partial<MeterModel> & { name: string }): MeterModel => ({
      rows: [], facts: [], stale: false, ...over,
    })

    // 读数新鲜但 usable: false -> 暂不可用（warn）
    expect(summarizeFolded([
      mk({ name: 'A', usable: false }),
      mk({ name: 'B', usable: true }),
    ])).toEqual({ text: '1 个暂不可用', tone: 'warn' })

    // 已有明确硬错或限流的账号不再重复计入暂不可用
    expect(summarizeFolded([
      mk({ name: 'A', usable: false, status: { text: '密钥无效', tone: 'err' } }),
      mk({ name: 'B', usable: false, status: { text: '限流中 · 约 12:00 恢复', tone: 'warn' } }),
      mk({ name: 'C', usable: false }),
    ])).toEqual({ text: '1 个密钥无效、1 个限流中、1 个暂不可用', tone: 'err' })

    // includeStale 时兼顾暂不可用 + 待更新，且同一账号双态不重复计入待更新
    expect(summarizeFolded([
      mk({ name: 'A', usable: false }),
      mk({ name: 'B', usable: true, stale: true, status: { text: '待更新', tone: 'muted' } }),
    ], { includeStale: true })).toEqual({ text: '1 个暂不可用、1 个待更新', tone: 'warn' })

    expect(summarizeFolded([
      mk({ name: 'A', usable: false, stale: true, status: { text: '待更新', tone: 'muted' } }),
      mk({ name: 'B', usable: true }),
    ], { includeStale: true })).toEqual({ text: '1 个暂不可用', tone: 'warn' })

    // summarizeMoreAccounts：全可用才报「都可用」；有 usable: false / stale 则准确汇报
    expect(summarizeMoreAccounts([
      mk({ name: 'A', usable: true, rows: [{ key: 'w:0:rolling', label: '5 小时', remaining: 82, value: '82%' }] }),
      mk({ name: 'B', usable: true, rows: [{ key: 'w:0:rolling', label: '5 小时', remaining: 95, value: '95%' }] }),
    ])).toEqual({ text: '都可用 · 最少剩 82%', tone: 'muted' })
    expect(summarizeMoreAccounts([
      mk({ name: 'A', usable: false, rows: [{ key: 'w:0:rolling', label: '5 小时', remaining: 90, value: '90%' }] }),
      mk({ name: 'B', usable: true, stale: true, status: { text: '待更新', tone: 'muted' } }),
    ])).toEqual({ text: '1 个暂不可用、1 个待更新', tone: 'warn' })
  })
})
