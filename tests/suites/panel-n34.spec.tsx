// @vitest-environment jsdom
// 0.2.20 · N34（第 17–21 条 + 第 43 条）：头部单一总状态、用量去重与窄窗区分、人话与去对话查看、
// 主会话忙时工作会话解除暂停、撤权/停用二次确认与启用灰因、按会话名查找并自动展开排队、
// 工作会话归属与一键回主会话、worker_slot 排队文案与批量解除暂停。
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, waitText, type BridgeView, type PanelAction } from '../../src/client/BridgePanel.tsx'
import { parseView } from '../../src/client/remote.ts'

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
  remembered: true,
  host: { bridgeVersion: '0.2.20', flashAvailable: true, capabilities: [] },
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

function mount(
  initial: BridgeView,
  impl: (a: PanelAction) => Promise<BridgeView | void> = async () => {},
  opts: { openSession?: (id: string) => boolean; close?: () => void } = {},
) {
  let current = initial
  const send = vi.fn(async (a: PanelAction) => (await impl(a)) ?? current)
  const close = vi.fn(opts.close ?? (() => {}))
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

const tick = () => new Promise<void>(r => setTimeout(r, 0))
const textOf = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const all = [...scope.querySelectorAll('button')]
  const hit = all.find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name)
  if (!hit) throw new Error(`找不到按钮「${name}」，现有：${all.map(b => b.textContent?.trim()).join(' / ')}`)
  return hit
}

async function press(el: HTMLElement) {
  await act(async () => { el.click(); await tick() })
}

async function trustedPress(el: HTMLElement) {
  await act(async () => {
    const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))!
    const props = (el as unknown as Record<string, { onClick?: (e: unknown) => void }>)[key]!
    props.onClick?.({ currentTarget: el, target: el, nativeEvent: { isTrusted: true } as Event })
    await tick()
  })
}

async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
  })
}

describe('N34 · 第 17 条：头部单一总状态与用量去重/区分', () => {
  it('额度全用完时头部亮橙「额度用完」，绝不亮绿「可发单」也不用红', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const now = Date.now()
    const { host } = mount(baseView({
      route: {
        mode: 'auto',
        meters: {
          go: { eligible: false, checkedAt: now - 5_000, windows: [{ key: 'rolling', percent: 100, status: 'limited' }] },
          ollama: { eligible: false, checkedAt: now - 5_000, includedUsd: 0, allowanceUsd: 20, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE' },
        },
      },
    }))
    const chip = host.querySelector('.hb-header .hb-chip')!
    expect(chip.className).toContain('hb-tone--warn')
    expect(chip.className).not.toContain('hb-tone--ok')
    expect(chip.className).not.toContain('hb-tone--err')
    expect(textOf(chip)).toContain('额度用完')
    expect(textOf(chip)).not.toContain('可发单')
  })

  it('有待核实任务时头部亮橙「等你处理」，绝不亮绿，并直接给「去对话查看」按钮', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const openSession = vi.fn(() => true)
    const { host, close } = mount(baseView({
      workers: [{ sessionId: 'w-1', title: 'T3 · 登录页核对', state: 'review' }],
      jobs: [{ id: 'job-rev-1', state: 'uncertain', needsReview: true, error: 'PREVIOUS_OWNER_LOST', updatedAt: T0, sessionId: 'w-1', worker: true }],
    }), async () => {}, { openSession })
    const chip = host.querySelector('.hb-header .hb-chip')!
    expect(chip.className).toContain('hb-tone--warn')
    expect(chip.className).not.toContain('hb-tone--ok')
    expect(textOf(chip)).toContain('等你处理')
    expect(textOf(chip)).toContain('1 笔待核实')
    const flash = host.querySelector('.hb-flash')!
    await press(buttonNamed(flash, '去对话查看'))
    expect(openSession).toHaveBeenCalledWith('w-1')
    expect(close).toHaveBeenCalled()
  })

  it('单笔在跑时头部写清「在跑 1」且绿灯可继续派，下方提示条不重复「1 个进行中」', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      parallel: { enabled: true, max: 4, effective: 4, available: true, running: 1, queued: 0 },
      jobs: [{ id: 'job-run-1', state: 'running', updatedAt: T0 }],
    }))
    const chip = host.querySelector('.hb-header .hb-chip')!
    expect(chip.className).toContain('hb-tone--ok')
    expect(textOf(chip)).toContain('可继续派')
    expect(textOf(host.querySelector('.hb-status-load'))).toBe('在跑 1')
    expect(textOf(host.querySelector('.hb-read-note'))).not.toContain('进行中')
  })

  it('读数过期不重复说 5 遍且时间固定在左列；窄窗没读到用量标「没读到用量」而非「已过期」', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const now = Date.now()
    // 1. 过期态（Go + Ollama 均过期，Go 窗口已过重置时间）
    const expiredView = baseView({
      route: {
        mode: 'auto',
        meters: {
          go: {
            eligible: true, stale: true, checkedAt: now - 600_000,
            windows: [{ key: 'rolling', percent: 35, resetsAt: new Date(now - 60_000).toISOString(), status: 'ok' }],
          },
          ollama: { eligible: true, stale: true, checkedAt: now - 600_000, includedUsd: 12, allowanceUsd: 20 },
          'qwen-token-plan': { eligible: true, quotaUnknown: true },
        },
      },
    })
    const { host, render } = mount(expiredView)
    const usage = host.querySelector('.hb-usage')!
    const usageText = textOf(usage)
    // 每条过期线路只出现 1 次「待更新」（灰），共 2 次，不再出现「已过期」或右列「读数来自…」
    expect(usageText.match(/待更新/g)?.length).toBe(2)
    expect(usageText).not.toContain('已过期')
    expect(usageText).not.toContain('读数来自')
    expect(usageText).toContain('已重置')
    expect(usageText).toContain('可用 · 额度查不到')
    expect(host.querySelectorAll('.hb-meter-time').length).toBe(2)

    // 2. 窄窗 + 读取失败（保留旧读数）
    const origMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: () => ({
        matches: true, media: '(max-width: 400px)', onchange: null,
        addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
      }),
    })
    try {
      const narrow = mount(baseView({
        route: {
          mode: 'auto',
          meters: { go: { eligible: true, checkedAt: now - 5_000, windows: [{ key: 'rolling', percent: 40, status: 'ok' }] } },
        },
      }))
      // 紧接着下一次刷新 route=undefined 触发 usageReadFailed（窄窗头部不追加折行文案，正文显示没读到用量）
      narrow.render(baseView({ route: undefined }))
      expect(textOf(narrow.host.querySelector('.hb-status-meta'))).not.toContain('用量未更新')
      const compactText = textOf(narrow.host.querySelector('.hb-meters'))
      expect(compactText).toContain('没读到用量')
      expect(compactText).not.toContain('已过期')
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia })
    }
    // 清理未使用变量提醒
    render(expiredView)
  })
})

describe('N34 · 第 18 条：人话文案、「去对话查看」与一键跳诊断', () => {
  it('PREVIOUS_OWNER_LOST 显示人话并配「去对话查看」，缺能力提供一键「去诊断查看」', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host, close } = mount(baseView({
      available: false,
      reason: 'capability-unavailable',
      host: { bridgeVersion: '0.2.20', flashAvailable: true, capabilities: [{ id: 'dsh.agents', available: false }] },
      jobs: [{ id: 'job-lost-1', state: 'uncertain', needsReview: true, error: 'PREVIOUS_OWNER_LOST', updatedAt: T0 }],
    }))
    const txt = textOf(host)
    expect(txt).toContain('DSH 中途退出过，这笔不知道做完没有')
    expect(txt).not.toContain('原宿主进程中断')

    // 主会话单笔待核实：顶部提示条提供唯一「去对话查看」，点击关闭弹窗直达对话
    await press(buttonNamed(host, '去对话查看'))
    expect(close).toHaveBeenCalled()

    // 一键跳诊断自动展开「诊断」
    const diagDetails = [...host.querySelectorAll('details')].find(d => d.querySelector('summary')?.textContent?.trim() === '诊断')!
    expect(diagDetails.open).toBe(false)
    await press(buttonNamed(host, '去诊断查看 ↓'))
    expect(diagDetails.open).toBe(true)
  })
})

describe('N34 · 第 19 条：主会话忙时工作会话的「已停止，继续会话…」仍可点击', () => {
  it('主会话 busy 且 available=false 时，工作会话待核实可点，主会话待核实仍禁用', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      available: false,
      busy: true,
      reason: 'busy',
      workers: [{ sessionId: 'w-rev', title: 'T3 · 独立工作会话', state: 'review' }],
      jobs: [
        { id: 'job-worker-rev', state: 'uncertain', needsReview: true, updatedAt: T0, sessionId: 'w-rev', worker: true },
        { id: 'job-main-rev', state: 'uncertain', needsReview: true, updatedAt: T0 - 1000 },
      ],
    }))
    const rows = [...host.querySelectorAll<HTMLLIElement>('li.hb-job')]
    const workerRow = rows.find(li => li.querySelector('.hb-job-id')?.getAttribute('title') === 'job-worker-rev')!
    const mainRow = rows.find(li => li.querySelector('.hb-job-id')?.getAttribute('title') === 'job-main-rev')!
    expect(buttonNamed(workerRow, '已停止，继续会话…').disabled).toBe(false)
    expect(buttonNamed(mainRow, '已停止，继续会话…').disabled).toBe(true)
  })
})

describe('N34 · 第 20 条：撤权/停用就地二次确认（默认焦点「取消」）与启用灰因', () => {
  it('撤销本机授权与停用桥接均需二次确认、焦点落「取消」、写清影响且不含 --remembered', async () => {
    const { host, send } = mount(
      baseView({ remembered: true, connected: false }),
      async a => a.kind === 'disconnect'
        ? baseView({ remembered: false, connected: false })
        : a.kind === 'disable'
          ? baseView({ enabled: false, remembered: false, connected: false })
          : baseView(),
    )
    await press(buttonNamed(host, '管理连接'))
    await press(buttonNamed(host, '撤销本机授权'))
    expect(send).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(buttonNamed(host, '取消'))
    const revokeText = textOf(host.querySelector('.hb-manage-confirm'))
    expect(revokeText).toContain('立即请求停止')
    expect(revokeText).toContain('没发出的不再发出')
    expect(revokeText).not.toContain('马上停下')
    await press(buttonNamed(host, '确认撤销'))
    expect(send).toHaveBeenCalledWith({ kind: 'disconnect' })
    expect(textOf(host.querySelector('.hb-feedback'))).not.toContain('--remembered')

    // 再测停用桥接
    await press(buttonNamed(host, '管理连接'))
    await press(buttonNamed(host, '停用并撤销全部授权'))
    expect(send).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(buttonNamed(host, '取消'))
    await press(buttonNamed(host, '确认停用'))
    expect(send).toHaveBeenLastCalledWith({ kind: 'disable' })
  })

  it('「启用桥接」灰掉时说明原因且一屏不重复（订阅额度用完 & 未填别名）', () => {
    const a = mount(baseView({ enabled: false, connected: false, remembered: false, available: false, reason: 'subscription-exhausted' }))
    expect(buttonNamed(a.host, '启用桥接').disabled).toBe(true)
    expect(textOf(a.host)).toContain('订阅额度用完')

    const b = mount(baseView({ enabled: false, connected: false, remembered: false, available: true }))
    expect(buttonNamed(b.host, '启用桥接').disabled).toBe(true)
    expect(textOf(b.host.querySelector('.hb-actions'))).toContain('先填上面的会话别名')
  })
})

describe('N34 · 第 21 条：按会话名查找并自动展开排队 + 工作会话归属与一键回主会话', () => {
  it('查找支持工作会话名，且命中折叠的排队任务时自动展开', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      parallel: { enabled: true, max: 4, effective: 4, available: true, running: 2, queued: 3 },
      workers: [
        { sessionId: 'w-1', title: 'T3 · 整理登录页样式', state: 'running' },
        { sessionId: 'w-2', title: 'T3 · 核对接口日志', state: 'running' },
      ],
      jobs: [
        { id: 'run-a', state: 'running', updatedAt: T0, sessionId: 'w-1', worker: true },
        { id: 'run-b', state: 'running', updatedAt: T0 - 1000, sessionId: 'w-2', worker: true },
        { id: 'wait-01', state: 'queued', updatedAt: T0 - 2000, position: 1, waiting: { reason: 'worker_slot', since: T0 - 5000 } },
        { id: 'wait-02', state: 'queued', updatedAt: T0 - 3000, position: 2, waiting: { reason: 'worker_slot', since: T0 - 4000 } },
        { id: 'wait-03', state: 'queued', updatedAt: T0 - 4000, position: 3, waiting: { reason: 'worker_slot', since: T0 - 3000 } },
      ],
    }))
    // 初始 3 笔排队默认折叠
    expect([...host.querySelectorAll<HTMLLIElement>('li.hb-job')].filter(li => !li.hidden)).toHaveLength(2)

    await press(buttonNamed(host, '查找任务'))
    const input = host.querySelector<HTMLInputElement>('.hb-find input')!
    // 按会话名找
    await typeInto(input, '整理登录页')
    expect(textOf(host.querySelector('.hb-find'))).toContain('匹配 1 条')

    // 按任务编号命中排队任务 -> 自动展开可见
    await typeInto(input, 'wait-02')
    expect(textOf(host.querySelector('.hb-find'))).toContain('匹配 1 条')
    const visibleIds = [...host.querySelectorAll<HTMLLIElement>('li.hb-job')]
      .filter(li => !li.hidden)
      .map(li => li.querySelector('.hb-job-id')?.getAttribute('title'))
    expect(visibleIds).toContain('wait-02')
  })

  it('在工作会话里打开面板显示所属主会话并可一键回去，且 parseView 校验 workerOf', async () => {
    const openSession = vi.fn(() => true)
    const workerView = baseView({
      sessionId: 't3-worker-9',
      enabled: false,
      connected: false,
      remembered: false,
      workerOf: { mainSessionId: 'main-root-1', mainTitle: '项目主会话', state: 'active', pendingReviewJobId: 'job-w9' },
    })
    const { host, close } = mount(workerView, async () => workerView, { openSession })
    expect(textOf(host)).toContain('项目主会话')
    expect(textOf(host)).not.toContain('启用桥接')
    await press(buttonNamed(host, '回到主会话'))
    expect(openSession).toHaveBeenCalledWith('main-root-1')
    expect(close).toHaveBeenCalled()

    const parsed = parseView(workerView, 't3-worker-9')
    expect(parsed.workerOf?.mainSessionId).toBe('main-root-1')
    const malformed = parseView({ ...workerView, workerOf: { mainSessionId: '', state: 123 } }, 't3-worker-9')
    expect(malformed.workerOf).toBeUndefined()
  })
})

describe('N34 · 第 43 条（P2-6）：worker_slot 中文排队位置 + 批量入口「批量核实…」', () => {
  it('waitText 输出「并发已满，等空出工作会话」并带上排第几位', () => {
    expect(waitText({ reason: 'worker_slot', since: T0 - 12_000 }, T0)).toBe('并发已满，等空出工作会话 · 已等 12 秒')
    expect(waitText({ reason: 'worker_slot', since: T0 - 12_000 }, T0, 3)).toBe('排第 3 位 · 并发已满，等空出工作会话 · 已等 12 秒')
  })

  it('待核实 >= 2 笔时横幅提供「批量核实…」，默认焦点「取消」，只放开列出的几笔（新增不算，确认钮数字不变）', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const reconciled: string[] = []
    const initial = baseView({
      workers: [
        { sessionId: 'w-1', title: 'T3 · 甲任务', state: 'review' },
        { sessionId: 'w-2', title: 'T3 · 乙任务', state: 'review' },
        { sessionId: 'w-3', title: 'T3 · 新增丙任务', state: 'review' },
      ],
      jobs: [
        { id: 'rev-aaaa1111', state: 'uncertain', needsReview: true, updatedAt: T0, sessionId: 'w-1', worker: true },
        { id: 'rev-bbbb2222', state: 'uncertain', needsReview: true, updatedAt: T0 - 1000, sessionId: 'w-2', worker: true },
      ],
    })
    const { host, render } = mount(initial, async a => {
      if (a.kind === 'reconcile') {
        reconciled.push(a.id)
        return baseView({
          jobs: [
            { id: a.id, state: 'uncertain', needsReview: false, updatedAt: T0 },
          ],
        })
      }
      return initial
    })

    await press(buttonNamed(host, '批量核实…'))
    const box = host.querySelector('.hb-batch-confirm')!
    expect(box.getAttribute('role')).toBe('group')
    expect(box.getAttribute('aria-label')).toBe('核实会话')
    expect(textOf(box)).toContain('T3 · 甲任务')
    expect(textOf(box)).toContain('T3 · 乙任务')
    expect(document.activeElement).toBe(buttonNamed(box, '取消'))
    // 列出的 2 笔都能解除：确认钮写 2
    expect(buttonNamed(box, '解除 2 个会话的暂停').disabled).toBe(false)

    // 确认框打开期间新增第 3 笔待核实
    render({
      ...initial,
      jobs: [
        ...initial.jobs,
        { id: 'rev-cccc3333', state: 'uncertain', needsReview: true, updatedAt: T0 + 1000, sessionId: 'w-3', worker: true },
      ],
    })

    // 新来的不加入：确认钮仍是 2，不跟着变 3
    expect(buttonNamed(box, '解除 2 个会话的暂停').disabled).toBe(false)
    expect(textOf(box)).not.toContain('解除 3 个会话的暂停')
    await trustedPress(buttonNamed(box, '解除 2 个会话的暂停'))
    expect(reconciled).toEqual(['rev-aaaa1111', 'rev-bbbb2222'])
    expect(reconciled).not.toContain('rev-cccc3333')
  })

  it('重开 DSH 后主会话空闲 + 工作会话有待核实与在跑任务：不出现虚假「会话忙碌」，头部呈橙色「等你处理」，按钮可点', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const actions: PanelAction[] = []
    const view = baseView({
      busy: false,
      available: true,
      connected: true,
      remembered: true,
      allowSend: true,
      workers: [
        { sessionId: 'w-review', title: 'T3 · 清理待核实保护', state: 'review' },
        { sessionId: 'w-run', title: 'T3 · 清理在跑保护', state: 'running' },
      ],
      jobs: [
        {
          id: '10d9b117-593f-4744-9dd9-436260e96cb8',
          state: 'uncertain',
          needsReview: true,
          error: 'PREVIOUS_OWNER_LOST',
          updatedAt: T0 - 10_000,
          sessionId: 'w-review',
          worker: true,
        },
        {
          id: '76c7d3df-32ec-45a0-ae79-0464e08e8c96',
          state: 'running',
          updatedAt: T0 - 2_000,
          sessionId: 'w-run',
          worker: true,
        },
      ],
    })
    const { host } = mount(view, async a => { actions.push(a); return view })
    const txt = textOf(host)
    // 宿主空闲：绝对不能出现虚假「会话忙碌」提示
    expect(txt).not.toContain('会话忙碌')
    // 头部按橙色「等你处理」走
    const chip = host.querySelector('.hb-header .hb-chip')!
    expect(chip.className).toContain('hb-tone--warn')
    expect(textOf(chip)).toContain('等你处理 · 1 笔待核实')
    // 工作会话的「已停止，继续会话…」必须可点
    const btn = buttonNamed(host, '已停止，继续会话…')
    expect(btn.disabled).toBe(false)
    await press(btn)
    await trustedPress(buttonNamed(host, '我看过了，已停止'))
    expect(actions.some(a => a.kind === 'reconcile' && a.id === '10d9b117-593f-4744-9dd9-436260e96cb8')).toBe(true)
  })
})

describe('核实停止后的结果：单笔、批量、工作会话面板同一口径', () => {
  const ID_A = 'rev-old-aaaa', ID_B = 'rev-old-bbbb'
  const reviewRow = (id: string, over: Partial<BridgeView['jobs'][number]> = {}): BridgeView['jobs'][number] => (
    { id, state: 'uncertain', needsReview: true, updatedAt: T0, sessionId: `w-${id}`, worker: true, ...over })
  // 主机只发未核实的任务和最近 20 笔：旧任务核实后，它那一行可以直接不见。
  const recent = { id: 'recent-done', state: 'completed', needsReview: false, updatedAt: T0 + 9_000 }
  const mainView = (ids: string[]) => baseView({ jobs: [recent, ...ids.map(id => reviewRow(id))] })
  const workerPanel = (pendingReviewJobId?: string, over: Partial<BridgeView> = {}) => baseView({
    sessionId: 't3-worker-9', enabled: false, connected: false, remembered: false,
    workerOf: { mainSessionId: 'main-root-1', mainTitle: '项目主会话', state: 'active', ...(pendingReviewJobId ? { pendingReviewJobId } : {}) },
    ...over,
  })

  type Entry = {
    ids: string[]; start: () => BridgeView; open: string; keep: string; confirm: string; ok: string; bad: string
  }
  const single: Entry = {
    ids: [ID_A], start: () => mainView([ID_A]), open: '已停止，继续会话…', keep: '暂不解除', confirm: '我看过了，已停止',
    ok: '已解除会话暂停', bad: '解除会话暂停：',
  }
  const batch: Entry = {
    ids: [ID_A, ID_B], start: () => mainView([ID_A, ID_B]), open: '批量核实…', keep: '取消', confirm: '解除 2 个会话的暂停',
    ok: '已放开 2 个会话', bad: '已放开 0/2 个会话',
  }
  const worker: Entry = {
    ids: [ID_A], start: () => workerPanel(ID_A), open: '已停止，继续会话…', keep: '取消', confirm: '我看过了，已停止',
    ok: '已解除这个工作会话的暂停', bad: '解除会话暂停：',
  }

  /** 亲手确认一遍；像真面板一样，每次操作的返回就是下一份画面。 */
  async function confirmStopped(entry: Entry, reply: (id: string, left: string[]) => unknown, expected = entry.ids) {
    localStorage.setItem(INTRO_KEY, '1')
    const left = [...entry.ids]
    const sent: string[] = []
    const { host } = mount(entry.start(), async a => {
      if (a.kind !== 'reconcile') return
      sent.push(a.id)
      left.splice(left.indexOf(a.id), 1)
      return reply(a.id, [...left]) as BridgeView
    })
    await press(buttonNamed(host, entry.open))
    expect(document.activeElement).toBe(buttonNamed(host, entry.keep))
    await trustedPress(buttonNamed(host, entry.confirm))
    expect(sent).toEqual(expected)
    const notice = host.querySelector('.hb-feedback .hb-notice')!
    return { text: textOf(notice), tone: notice.className }
  }
  function expectOk(entry: Entry, got: { text: string; tone: string }) {
    expect(got.text).toContain(entry.ok)
    expect(got.tone).toContain('hb-tone--ok')
  }
  function expectBad(entry: Entry, got: { text: string; tone: string }) {
    expect(got.text).toContain(entry.bad)
    expect(got.text).toMatch(/结果未确认|DSH 未返回预期状态/)
    expect(got.tone).toContain('hb-tone--err')
  }

  const mainEntries: [string, Entry][] = [['单笔', single], ['批量', batch]]
  const allEntries: [string, Entry][] = [...mainEntries, ['工作会话', worker]]

  describe.each(mainEntries)('%s', (_name, entry) => {
    it('旧任务核实后从快照消失：报成功', async () => {
      expectOk(entry, await confirmStopped(entry, (_id, left) => mainView(left)))
    })

    it('原行仍在且已不需核实：报成功；T3 没连着也一样', async () => {
      expectOk(entry, await confirmStopped(entry, (id, left) => baseView({
        connected: false, allowSend: false, jobs: [reviewRow(id, { needsReview: false }), ...left.map(other => reviewRow(other))],
      })))
    })

    it.each<[string, (id: string) => unknown, boolean?]>([
      ['仍需核实', () => mainView(entry.ids)],
      ['是别的会话的状态', () => baseView({ sessionId: 'other-sess' }), true],
      ['桥接已停用、列表为空', () => baseView({ enabled: false, connected: false, allowSend: false }), true],
      ['没有任务列表', () => baseView({ jobs: undefined }), true],
      ['空对象', () => ({}), true],
      ['原行变成别的状态', id => baseView({ jobs: [reviewRow(id, { state: 'running', needsReview: false })] })],
      ['原行没说还要不要核实', id => baseView({ jobs: [reviewRow(id, { needsReview: undefined })] })],
    ])('返回%s：不报成功', async (_what, reply, invalidHost) => {
      if (entry === batch && invalidHost) {
        // Once the first reply can no longer establish this session, stop
        // before issuing the second legacy command, even after confirmation.
        const got = await confirmStopped(entry, reply, [ID_A])
        expect(got.text).toContain('核对')
        expect(got.text).not.toMatch(/已放开|已解除/)
        expect(got.tone).toContain('hb-tone--warn')
        return
      }
      expectBad(entry, await confirmStopped(entry, reply))
    })
  })

  it('批量里一笔消失、一笔仍需核实：如实报 1/2', async () => {
    const got = await confirmStopped(batch, () => mainView([ID_B]))
    expect(got.text).toContain('已放开 1/2 个会话，另有 1 笔未解除')
    expect(got.tone).toContain('hb-tone--warn')
  })

  it('主面板逐笔核实也要识别同一会话的下一笔暂停', async () => {
    const next = reviewRow(ID_B, { sessionId: 'w-' + ID_A })
    const got = await confirmStopped(single, () => baseView({ jobs: [next] }))
    expect(got.tone).not.toContain('hb-tone--ok')
    expect(got.text).toContain('另有任务待核实')
    expect(got.text).not.toContain('已解除会话暂停')
  })

  it('工作会话面板：待核实标记没了才报成功', async () => {
    expectOk(worker, await confirmStopped(worker, () => workerPanel()))
  })

  it.each<[string, () => unknown]>([
    ['仍需核实', () => workerPanel(ID_A)],
    ['还有另一笔待核实', () => workerPanel(ID_B)],
    ['是别的会话的状态', () => workerPanel(undefined, { sessionId: 'other-sess' })],
    ['已不归任何主会话', () => workerPanel(undefined, { workerOf: undefined })],
    ['换了主会话', () => workerPanel(undefined, { workerOf: { mainSessionId: 'main-root-2', state: 'active' } })],
    ['空对象', () => ({})],
  ])('工作会话面板返回%s：不报成功', async (_what, reply) => {
    expectBad(worker, await confirmStopped(worker, reply))
  })

  it.each(allEntries)('%s：主机拒绝时报失败并带原因', async (_name, entry) => {
    const got = await confirmStopped(entry, () => { throw new Error('ALREADY_REVIEWED') })
    expect(got.text).toContain(entry.bad)
    expect(got.tone).toContain('hb-tone--err')
  })

  it.each(allEntries)('%s：脚本点的确认不发出，仍要本人点', async (_name, entry) => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host, send } = mount(entry.start())
    await press(buttonNamed(host, entry.open))
    await press(buttonNamed(host, entry.confirm))
    expect(send).not.toHaveBeenCalled()
    expect(textOf(host)).toContain('只有你亲手点击才能解除暂停')
  })
})
