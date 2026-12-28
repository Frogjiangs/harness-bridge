// @vitest-environment jsdom
/**
 * 0.2.21 · B1 (panel-b) Bridge 面板全项用例：
 * 1. 状态词表（与 Flash 一字不差）、未接入 vs 已用完、一屏只说一次、红只留给需用户动手的失败、权限中文
 * 2. 360 窄窗管理连接限高滚动不遮顶不裁底、待核实刷新稳态无跳动
 * 3. 清理会话确认框安全焦点/Esc 分层/回焦、全确认框「取消、确认」顺序统一
 * 4. WORKER_UNAVAILABLE / PREVIOUS_OWNER_LOST 等详情人话，不让人往主会话补发
 * 5. totalJobs 驱动「另有 N 个更早的任务」、排队显示 position（均可选兼容）
 * 6. DSH 设置插件页：实时状态、并行开关、打开面板、拿不到宿主服务不报错
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, waitText, type BridgeView, type PanelAction } from '../../../src/client/BridgePanel.tsx'
import { TraceView } from '../../../src/client/TraceView.tsx'
import { parseView } from '../../../src/client/remote.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 16, 15, 0, 0)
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
  host: { bridgeVersion: '0.2.21', flashAvailable: true, capabilities: [] },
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

describe('B1-1 · 状态词表、未接入 vs 已用完、一屏只说一次、红只留给需动手失败、权限中文', () => {
  it('没接入订阅时顶栏灰点「未接入」，不混写成已用完，且原因一屏只说一次', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const { host } = mount(baseView({
      enabled: false,
      connected: false,
      remembered: false,
      allowSend: false,
      available: false,
      reason: 'subscription-not-configured',
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        meters: {
          go: { eligible: false, checkedAt: T0 - 2_000, reason: 'PROVIDER_NOT_CONFIGURED' },
          ollama: { eligible: false, checkedAt: T0 - 2_000, reason: 'NOT_CONFIGURED' },
        },
      },
    }))
    const chip = host.querySelector('.hb-header .hb-chip')!
    expect(chip.className).toContain('hb-tone--muted')
    expect(chip.className).not.toContain('hb-tone--err')
    expect(textOf(chip)).toBe('未接入')
    const full = textOf(host)
    expect(full).not.toContain('额度用完')
    expect(full).not.toContain('先点「⚡」')
    expect(full).not.toContain('关闭后点输入栏')
    // 未接入说明只说一次
    expect(full.match(/设置 → 模型/g)?.length).toBe(1)
  })

  it('额度全用完时顶栏橙色「额度用完」带恢复时间，不再挂红色横幅，且不再写已用尽/余额为零/内含额度不足', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const resetIso = new Date(T0 + 45 * 60_000).toISOString()
    const { host } = mount(baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        meters: {
          go: {
            eligible: false, checkedAt: T0 - 5_000, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE',
            windows: [{ key: 'rolling', percent: 100, status: 'limited', resetsAt: resetIso }],
          },
          ollama: {
            eligible: false, checkedAt: T0 - 5_000, includedUsd: 0, allowanceUsd: 20,
            reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE',
          },
        },
      },
    }))
    const chip = host.querySelector('.hb-header .hb-chip')!
    expect(chip.className).toContain('hb-tone--warn')
    expect(chip.className).not.toContain('hb-tone--err')
    expect(textOf(chip)).toContain('额度用完')
    expect(textOf(chip)).toContain('恢复')
    // 不挂红色横幅重复说
    expect(host.querySelector('.hb-banner.hb-tone--err')).toBeNull()
    const full = textOf(host)
    expect(full).not.toContain('已用尽')
    expect(full).not.toContain('余额为零')
    expect(full).not.toContain('内含额度不足')
    expect(full).not.toContain('关闭后点输入栏')
  })

  it('词表全项精准匹配：待更新（灰）、限流中（橙+时间）、没读到用量，会自动再查（灰）、可用 · 额度查不到（绿）、1/2 额度用完（橙）、401/402/403/404（红）', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        meters: {
          go: {
            eligible: true, stale: true, checkedAt: T0 - 600_000,
            windows: [{ key: 'rolling', percent: 35, resetsAt: new Date(T0 + 600_000).toISOString(), status: 'ok' }],
          },
          ollama: {
            eligible: false, checkedAt: T0 - 3_000, reason: 'RATE_LIMITED',
            windows: [{ key: 'rolling', percent: 80, status: 'rate-limited', resetsAt: new Date(T0 + 180_000).toISOString() }],
          },
          'qwen-token-plan': { eligible: true, quotaUnknown: true },
          'qwen-token-plan-cn': { eligible: false, checkedAt: T0 - 3_000, reason: 'METER_UNAVAILABLE' },
          'sub-401': { eligible: false, checkedAt: T0 - 3_000, reason: 'HTTP_401' },
          'sub-402': { eligible: false, checkedAt: T0 - 3_000, reason: 'HTTP_402' },
          'sub-403': { eligible: false, checkedAt: T0 - 3_000, reason: 'HTTP_403' },
          'sub-404': { eligible: false, checkedAt: T0 - 3_000, reason: 'HTTP_404' },
        },
        accounts: [
          { route: 'go', group: 'a', label: 'Go 主号', meter: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 40, status: 'ok' }] } },
          { route: 'go', group: 'b', label: 'Go 备用号', meter: { eligible: false, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 100, status: 'limited' }] } },
        ],
      } as BridgeView['route'],
    }))
    const usage = host.querySelector('.hb-usage')!
    const txt = textOf(usage)
    expect(txt).toContain('1/2 额度用完')
    expect(txt).toContain('限流中')
    expect(txt).toContain('可用 · 额度查不到')
    expect(txt).toContain('没读到用量，会自动再查')
    expect(txt).not.toContain('已过期')
    expect(txt).not.toContain('读数已过期')
    expect(txt).not.toContain('请在「⚡」')
    expect(txt).not.toContain('关闭后在「⚡」')

    // 只有 401/402/403/404 用红
    const redChips = [...usage.querySelectorAll('.hb-chip.hb-tone--err')].map(el => textOf(el))
    expect(redChips).toEqual(expect.arrayContaining(['密钥无效', '余额不足', '没权限', '找不到模型']))
    expect(redChips).toHaveLength(4)

    // 单独检查过期单账号为灰「待更新」
    const staleHost = mount(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: {
          ollama: { eligible: true, stale: true, checkedAt: T0 - 600_000, includedUsd: 10, allowanceUsd: 20 },
        },
      },
    })).host
    const staleChip = staleHost.querySelector('.hb-usage .hb-meter-head .hb-chip')!
    expect(textOf(staleChip)).toBe('待更新')
    expect(staleChip.className).toContain('hb-tone--muted')
  })

  it('待核实不重复说：数量只在顶栏，横幅只放操作，每行统一写「待核实」', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      workers: [
        { sessionId: 'w-1', title: 'T3 · 一', state: 'review' },
        { sessionId: 'w-2', title: 'T3 · 二', state: 'review' },
      ],
      jobs: [
        { id: 'rev-1', state: 'uncertain', needsReview: true, error: 'PREVIOUS_OWNER_LOST', updatedAt: T0, sessionId: 'w-1', worker: true },
        { id: 'rev-2', state: 'uncertain', needsReview: true, error: 'PREVIOUS_OWNER_LOST', updatedAt: T0 - 1000, sessionId: 'w-2', worker: true },
      ],
    }))
    expect(textOf(host.querySelector('.hb-header .hb-chip'))).toContain('等你处理 · 2 笔待核实')
    const strip = textOf(host.querySelector('.hb-read-note'))
    expect(strip).not.toContain('2 个任务等你核实')
    expect(strip).toContain('批量核实…')
    expect(strip).not.toContain('全部已停止')
    const jobChips = [...host.querySelectorAll('.hb-job-head > .hb-chip')].map(el => textOf(el))
    expect(jobChips).toEqual(['待核实', '待核实'])
    expect(textOf(host)).not.toContain('结果不确定')
  })

  it('权限文案使用中文「仅可查看」「工作区内修改」「完全权限」，不出现英文内部词', () => {
    const { host } = mount(baseView({ available: false, reason: 'permission-bypass' }))
    const txt = textOf(host)
    expect(txt).toContain('完全权限')
    expect(txt).toContain('仅可查看')
    expect(txt).toContain('工作区内修改')
    expect(txt).not.toContain('danger-full-access')
    expect(txt).not.toContain('workspace-write')
    expect(txt).not.toContain('read-only')
  })

  it('按量线路不干扰订阅「额度用完」预判（P2-2）', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: {
          go: { eligible: false, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 100, status: 'limited' }] },
          ollama: { eligible: false, checkedAt: T0 - 5_000, includedUsd: 0, allowanceUsd: 20 },
          'deepseek-api': { eligible: true, quotaUnknown: true, billing: 'payg' },
        },
      },
    }))
    const chip = host.querySelector('.hb-header .hb-chip')!
    expect(chip.className).toContain('hb-tone--warn')
    expect(textOf(chip)).toContain('额度用完')
  })
})

describe('B1-2 · 360 窄窗管理连接限高滚动 + 待核实刷新稳态不跳动', () => {
  it('bridge.css 给 .hb-manage 设高度上限与内滚动，且窄窗下 .hb-remember-config pre 限高 8rem', () => {
    const css = readFileSync(join(process.cwd(), 'src/client/bridge.css'), 'utf8')
    expect(css).toMatch(/\.hb-manage\s*\{[^}]*max-block-size:\s*min\([^)]+\)[^}]*overflow-y:\s*auto[^}]*overscroll-behavior:\s*contain/s)
    expect(css).toMatch(/\.hb-remember-config pre\s*\{[^}]*max-block-size:\s*8rem/s)
  })

  it('窄窗下待核实状态点击刷新时，不卸载操作条，且用量失败不在头部追加折行文案', async () => {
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
      let resolveRead!: (v: BridgeView) => void
      const v0 = baseView({
        jobs: [{ id: 'rev-1', state: 'uncertain', needsReview: true, updatedAt: T0 }],
        route: { mode: 'auto', meters: { go: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 40, status: 'ok' }] } } },
      })
      const { host, render } = mount(v0, a => a.kind === 'read' ? new Promise<BridgeView>(r => { resolveRead = r }) : Promise.resolve(v0))
      // 点刷新进入 refreshing 中：操作按钮依然保留，不切走导致条高度塌陷
      await act(async () => { buttonNamed(host, '刷新状态').click() })
      expect(host.querySelector('.hb-flash--attn .hb-attn-act')).not.toBeNull()
      // 刷新返回 route=undefined（用量读取失败）：窄窗头部不追加「（用量未更新）」防折行下推正文
      const failedView = { ...v0, route: undefined }
      await act(async () => { resolveRead(failedView); render(failedView); await tick() })
      expect(textOf(host.querySelector('.hb-status-meta'))).not.toContain('用量未更新')
      expect(textOf(host.querySelector('.hb-usage'))).toContain('没读到用量，会自动再查')
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia })
    }
  })

  it('窄窗下 .hb-flash--attn .hb-readout 不在 auto 与固定高之间来回切换', () => {
    const css = readFileSync(join(process.cwd(), 'src/client/bridge.css'), 'utf8')
    expect(css).not.toMatch(/\.hb-flash--attn\s+\.hb-readout\s*\{\s*block-size:\s*auto/)
  })
})

describe('B1-3 · 清理会话确认框安全焦点/Esc 分层 + 全确认框「取消、确认」顺序统一', () => {
  it('清理确认框默认停在「取消」，Esc 只收起确认框并回焦触发钮，不关面板', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host, close } = mount(baseView({
      workers: [{ sessionId: 'w-done', title: 'T3 · 已完成', state: 'idle' }],
      jobs: [{ id: 'job-done', state: 'completed', updatedAt: T0, sessionId: 'w-done', worker: true }],
    }))
    const toggle = host.querySelector<HTMLButtonElement>('[data-hb="cleanup-toggle"]')!
    await press(toggle)
    const box = host.querySelector('[data-hb="cleanup-confirm"]')!
    const btns = [...box.querySelectorAll('button')]
    expect(btns.map(b => b.textContent?.trim())).toEqual(['取消', '归档 1 个'])
    expect(document.activeElement).toBe(btns[0])

    // Esc 只收起确认框并回到触发按钮
    await act(async () => {
      btns[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await tick()
    })
    expect(host.querySelector('[data-hb="cleanup-confirm"]')).toBeNull()
    expect(close).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(toggle)
  })

  it('所有确认框按钮顺序统一为「取消」在前、「确认」在后', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(baseView({
      workers: [
        { sessionId: 'w-1', title: 'T3 · 甲', state: 'review' },
        { sessionId: 'w-2', title: 'T3 · 乙', state: 'review' },
      ],
      jobs: [
        { id: 'rev-1', state: 'uncertain', needsReview: true, updatedAt: T0, sessionId: 'w-1', worker: true },
        { id: 'rev-2', state: 'uncertain', needsReview: true, updatedAt: T0 - 1000, sessionId: 'w-2', worker: true },
        { id: 'run-1', state: 'running', updatedAt: T0 - 2000 },
      ],
      remember: {
        grant: { sessionId: 'main-sess', isCurrentSession: true, write: true, rememberedAt: T0 - 60_000 },
        hasCompletedJob: true, eligible: true, needsRememberedArg: false,
      },
    }))

    // 1. 批量待核实确认框
    await press(buttonNamed(host, '批量核实…'))
    expect([...host.querySelectorAll('.hb-batch-confirm button')].map(b => b.textContent?.trim())).toEqual(['取消', '解除 2 个会话的暂停'])
    await press(buttonNamed(host.querySelector('.hb-batch-confirm')!, '取消'))

    // 2. 单笔取消确认框
    const runRow = [...host.querySelectorAll('li.hb-job')].find(li => textOf(li).includes('run-1'))!
    await press(buttonNamed(runRow, '取消任务'))
    expect([...runRow.querySelectorAll('.hb-confirm button')].map(b => b.textContent?.trim())).toEqual(['保留任务', '确认取消'])
    await press(buttonNamed(runRow, '保留任务'))

    // 3. 单笔解除暂停确认框
    const revRow = [...host.querySelectorAll('li.hb-job')].find(li => textOf(li).includes('rev-1'))!
    await press(buttonNamed(revRow, '已停止，继续会话…'))
    const revBtns = [...revRow.querySelectorAll('.hb-field .hb-actions button')].map(b => b.textContent?.trim())
    expect(revBtns).toEqual(['暂不解除', '我看过了，已停止'])
    await press(buttonNamed(revRow, '暂不解除'))

    // 4. 管理连接：撤销记住本机 & 停用桥接
    await press(buttonNamed(host, '管理连接'))
    await press(buttonNamed(host, '撤销记住本机'))
    expect([...host.querySelectorAll('[data-hb-remember-form="revoke"] button')].map(b => b.textContent?.trim())).toEqual(['取消', '确认撤销'])
    await press(buttonNamed(host.querySelector('[data-hb-remember-form="revoke"]')!, '取消'))

    await press(buttonNamed(host, '停用并撤销全部授权'))
    expect([...host.querySelectorAll('.hb-manage-confirm button')].map(b => b.textContent?.trim())).toEqual(['取消', '确认停用'])
  })
})

describe('B1-4 · TraceView 详情人话（WORKER_UNAVAILABLE / PREVIOUS_OWNER_LOST 等）', () => {
  it('WORKER_UNAVAILABLE 不再建议发到主会话，PREVIOUS_OWNER_LOST 与 PERMISSION_BYPASS 用人话', async () => {
    const cases = [
      { error: 'WORKER_UNAVAILABLE', state: 'failed', must: ['没能新建工作会话', '不要往主会话补发'], forbid: ['发到主会话', 'sessionId', 'requestId'] },
      { error: 'PREVIOUS_OWNER_LOST', state: 'uncertain', must: ['DSH 中途退出过'], forbid: ['原宿主进程中断'] },
      { error: 'PERMISSION_BYPASS', state: 'failed', must: ['完全权限', '仅可查看', '工作区内修改'], forbid: ['read-only', 'workspace-write', 'danger-full-access'] },
    ]
    for (const c of cases) {
      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      act(() => root.render(<TraceView trace={{ id: 'job-1', state: c.state, error: c.error, steps: [{ phase: 'queued', at: T0 }] }} />))
      const toggle = host.querySelector<HTMLButtonElement>('button')!
      await press(toggle)
      const txt = textOf(host)
      for (const word of c.must) expect(txt).toContain(word)
      for (const bad of c.forbid) expect(txt).not.toContain(bad)
      act(() => root.unmount())
      host.remove()
    }
  })
})

describe('B1-5 · totalJobs 与排队 position（均可选兼容）', () => {
  it('宿主给 totalJobs 时「另有 N 个更早的任务」用 totalJobs；没给时照旧按 jobs 长度算', () => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({ id: `j-${i}`, state: 'completed', updatedAt: T0 - i * 1000 }))
    const withTotal = mount(baseView({ jobs: twenty, totalJobs: 35 }))
    expect(textOf(withTotal.host)).toContain('另有 15 个更早的任务没显示')

    const parsed = parseView({ ...baseView({ jobs: twenty }), totalJobs: 42 }, 'main-sess')
    expect(parsed.totalJobs).toBe(42)
    const badParsed = parseView({ ...baseView({ jobs: twenty }), totalJobs: -3 }, 'main-sess')
    expect(badParsed.totalJobs).toBeUndefined()

    const twentyFive = Array.from({ length: 25 }, (_, i) => ({ id: `old-${i}`, state: 'completed', updatedAt: T0 - i * 1000 }))
    const legacy = mount(baseView({ jobs: twentyFive }))
    expect(textOf(legacy.host)).toContain('另有 5 个更早的任务没显示')
  })

  it('排队任务有 position 时无论等待原因都显示「排第 N 位」，缺 position 照旧显示', () => {
    expect(waitText({ reason: 'capacity', route: 'go', since: T0 - 5_000 }, T0, 2)).toBe('排第 2 位 · 等 OpenCode Go 空出名额 · 已等 5 秒')
    const { host } = mount(baseView({
      jobs: [
        { id: 'q-pos', state: 'queued', updatedAt: T0, position: 3, waiting: { reason: 'capacity', route: 'go', since: T0 - 4_000 } },
        { id: 'q-nopos', state: 'queued', updatedAt: T0 - 1000 },
      ],
    }))
    const rows = [...host.querySelectorAll('li.hb-job')]
    expect(textOf(rows[0]!)).toContain('排第 3 位')
    expect(textOf(rows[1]!)).not.toContain('排第')
  })
})

describe('B1-6 · DSH 设置插件页：状态、并行开关、打开面板、无宿主降级', () => {
  it('设置页展示当前状态、能切换并行并能打开面板；拿不到宿主服务时不报错且显示说明', async () => {
    // A plain string: the client entry belongs to tsconfig.client.json, not to the tests' project.
    const entryPath: string = '../../../src/client/index.tsx'
    const entryMod = await import(entryPath)
    const remoteMod = await import('../../../src/client/remote.ts')
    vi.stubGlobal('__BRIDGE_CSS__', '.hb-dock{}')

    type Reg = { def: { name: string; id: string; inject: (id: string) => Record<string, unknown> }; Component: ComponentType<Record<string, unknown>> }
    const regs: Reg[] = []
    const disposers: (() => void)[] = []
    const ctx = {
      effect(fn: () => () => void) { disposers.push(fn()) },
      slots: {
        inject(_n: string, f: () => () => void) { disposers.push(f()) },
        register(def: Reg['def'], Component: ComponentType<Record<string, unknown>>) {
          regs.push({ def, Component })
          return () => {}
        },
      },
      sessions: { subagentAddress: () => undefined },
      remote: { $host: { isLoopback: true }, $mount: vi.fn(async () => {}) },
      get: vi.fn(),
    }
    entryMod.apply(ctx as never)
    cleanups.push(() => { for (const d of disposers.splice(0).reverse()) d() })

    const settingsReg = regs.find(r => r.def.name === 'settings.section')!
    const dockReg = regs.find(r => r.def.name === 'conversation.input.right')!

    // 场景 A：没有打开会话 / 拿不到宿主服务 -> 不报错且显示一句说明
    const settingsElA = document.createElement('div')
    document.body.append(settingsElA)
    const rootA = createRoot(settingsElA)
    cleanups.push(() => act(() => rootA.unmount()))
    await act(async () => { rootA.render(<settingsReg.Component {...settingsReg.def.inject('')} />); await tick() })
    expect(textOf(settingsElA)).toContain('打开')

    // 场景 B：挂载当前会话 Dock + 模拟宿主 remote 服务
    let state = baseView({
      sessionId: 'sess-live',
      parallel: { enabled: true, max: 4, effective: 4, available: true, running: 1, queued: 0 },
    })
    const calls: PanelAction[] = []
    ctx.get.mockReturnValue({
      request: vi.fn(async (_sid: string, cmd: PanelAction) => {
        calls.push(cmd)
        if (cmd.kind === 'parallel') {
          state = { ...state, parallel: { ...state.parallel!, enabled: cmd.enabled, max: cmd.max } }
        }
        return { ok: true, value: state }
      }),
    })

    const dockEl = document.createElement('div')
    document.body.append(dockEl)
    const dockRoot = createRoot(dockEl)
    cleanups.push(() => act(() => dockRoot.unmount()))
    await act(async () => { dockRoot.render(<dockReg.Component {...dockReg.def.inject('sess-live')} />); await tick() })

    const settingsElB = document.createElement('div')
    document.body.append(settingsElB)
    const rootB = createRoot(settingsElB)
    cleanups.push(() => act(() => rootB.unmount()))
    const closeSettings = vi.fn()
    await act(async () => { rootB.render(<settingsReg.Component {...settingsReg.def.inject('')} close={closeSettings} />); await tick() })

    // 显示当前状态
    expect(textOf(settingsElB)).toContain('已连接 T3')
    // 并行开关可用且发送 parallel 指令
    const sw = settingsElB.querySelector<HTMLInputElement>('input[role="switch"]')!
    expect(sw).not.toBeNull()
    expect(sw.checked).toBe(true)
    await act(async () => { sw.click(); await tick() })
    expect(calls.some(c => c.kind === 'parallel' && c.enabled === false)).toBe(true)

    // 点击「打开桥接面板」：关闭设置并打开当前会话的 Bridge 弹窗
    await press(buttonNamed(settingsElB, '打开桥接面板'))
    expect(closeSettings).toHaveBeenCalled()
    expect(dockEl.querySelector('dialog')?.hasAttribute('open')).toBe(true)

    // 场景 C：拿不到宿主服务（remote 抛错）-> 显示说明，不报错
    ctx.get.mockReturnValue(undefined)
    ctx.remote.$mount.mockRejectedValueOnce(new Error('host unavailable'))
    const settingsElC = document.createElement('div')
    document.body.append(settingsElC)
    const rootC = createRoot(settingsElC)
    cleanups.push(() => act(() => rootC.unmount()))
    await act(async () => { rootC.render(<settingsReg.Component {...settingsReg.def.inject('')} />); await tick() })
    expect(textOf(settingsElC)).toContain('DSH 报错，原因未知（host unavailable）')
    void remoteMod
  })
})

describe('协同留言补充（并行消耗提示、首笔前记住说明、D-5 不写死路径、C1 MODEL_NOT_FOUND）', () => {
  it('并行开关旁显示「同时跑得越多，订阅额度用得越快」；首笔前在管理连接说明记住条件且不误渲染空点按钮；配置提示不写死 connector/current；MODEL_NOT_FOUND 标红', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const { host, render } = mount(baseView({
      parallel: { enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0 },
      remember: { hasCompletedJob: false, eligible: false, ineligibleReason: 'no-completed-job', needsRememberedArg: false },
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: { eligible: false, checkedAt: T0 - 2_000, reason: 'MODEL_NOT_FOUND' } },
      },
    }))
    // C1 MODEL_NOT_FOUND -> 红「找不到模型」
    const errChip = host.querySelector('.hb-usage .hb-chip.hb-tone--err')!
    expect(textOf(errChip)).toBe('找不到模型')

    // 并行开关说明含消耗提示
    expect(textOf(host.querySelector('.hb-parallel')!)).toContain('同时跑得越多，订阅额度用得越快')

    // 管理连接：首笔前说清条件且不放无效按钮
    await press(buttonNamed(host, '管理连接'))
    expect(host.querySelector('[data-hb-action="start-remember"]')).toBeNull()
    expect(textOf(host.querySelector('[data-hb-remember-prereq]')!)).toContain('完成至少 1 笔桥接任务')

    // D-5：配置提示不再写死 connector/current
    render(baseView({
      remembered: true,
      remember: {
        grant: { sessionId: 'main-sess', isCurrentSession: true, write: false, rememberedAt: T0 - 1_000 },
        hasCompletedJob: true, eligible: true, needsRememberedArg: true, t3ConfigSnippet: '{"mcpServers":{}}',
      },
    }))
    expect(textOf(host.querySelector('[data-hb-remember-config]')!)).not.toContain('connector/current')
  })

  it('C2 优先按 subscriptionRoutes 判断订阅用完；remember 拒掉 STALE_REMEMBER_VIEW 时提示「面板已更新，请再点一次」并自动刷新', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const actions: PanelAction[] = []
    const v = baseView({
      rememberVersion: 7,
      remember: { hasCompletedJob: true, eligible: true, needsRememberedArg: false },
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        subscriptionRoutes: ['go'],
        meters: {
          go: { eligible: false, checkedAt: T0 - 2_000, windows: [{ key: 'rolling', percent: 100, status: 'limited' }] },
          'custom-payg': { eligible: true, quotaUnknown: true },
        },
      },
    })
    const { host } = mount(v, async a => {
      actions.push(a)
      if (a.kind === 'remember') throw new Error('STALE_REMEMBER_VIEW')
      return { ...v, rememberVersion: 8 }
    })
    // custom-payg 不在 subscriptionRoutes 中，头部仍准确判定订阅额度用完
    expect(textOf(host.querySelector('.hb-header .hb-chip'))).toContain('额度用完')

    // 点「管理连接」→「记住这台电脑」→「确认记住这台电脑」带 version:7，遭 STALE_REMEMBER_VIEW 后自动刷新并提示
    await press(buttonNamed(host, '管理连接'))
    await press(buttonNamed(host, '记住这台电脑'))
    await press(buttonNamed(host, '确认记住这台电脑'))
    expect(actions[0]).toEqual({ kind: 'remember', allowSend: false, version: 7 })
    expect(actions[1]).toEqual({ kind: 'read' })
    expect(textOf(host.querySelector('.hb-feedback')!)).toContain('面板已更新，请再点一次')
  })
})
