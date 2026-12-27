// @vitest-environment jsdom
/**
 * 0.4.102 · UX 打磨（吸收 Opus 5.5 独立审阅剩余高价值项）：
 * 1. 多账号常显线路标题（如「OpenCode Go · 2 个账号」），异常/用完在右侧附状态标签；
 * 2. 折叠行「另 N 个账号」全正常时展示「都可用 · 最少剩 XX%」（无百分比读数时展示「都可用」），过期不误报可用；
 * 3. 2 账号保持 Smart Flash 原始顺序不跳行，3+ 账号仍挑最紧账号置顶；列表项使用稳定 React key 保留展开态；
 * 4. 撤销记住本机页去重复、「管理连接」停用说明归位到停用按钮旁、核实确认区补清晰问话；
 * 5. trace-model 统一 402「余额不足」/ 403「没权限」、详情英文错误码前加灰色「代码」前缀、去未锁死的「运行时」「空闲槽位」「主控」。
 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { TraceView } from '../src/client/TraceView.tsx'
import { buildTraceModel, classifyError, traceErrorLabel } from '../src/client/trace-model.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 27, 5, 20, 6)
const INTRO_KEY = 'harness-bridge:parallel-intro-0219'

const baseView = (over: Partial<BridgeView> = {}): BridgeView => ({
  sessionId: 'ux-polish-102-sess',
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
  host: { bridgeVersion: '0.4.102', flashAvailable: true, capabilities: [] },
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

function mountPanel(
  initial: BridgeView,
  opts: {
    impl?: (a: PanelAction) => Promise<BridgeView | void>
    refreshError?: string
  } = {},
) {
  let current = initial
  const send = vi.fn(async (a: PanelAction) => (await opts.impl?.(a)) ?? current)
  const close = vi.fn()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (v: BridgeView, refreshError = opts.refreshError) => {
    current = v
    act(() => root.render(<BridgePanel view={v} send={send} close={close} refreshError={refreshError} />))
  }
  render(initial)
  cleanups.push(() => act(() => root.unmount()))
  return { host, send, close, render }
}

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const all = [...scope.querySelectorAll('button')]
  const hit = all.find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name)
  if (!hit) throw new Error(`找不到按钮「${name}」，现有：${all.map(b => b.textContent?.trim()).join(' / ')}`)
  return hit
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

const ollamaMeter = (includedUsd: number, allowanceUsd = 20, extra: Record<string, unknown> = {}) => ({
  eligible: true,
  checkedAt: T0 - 5_000,
  includedUsd,
  allowanceUsd,
  ...extra,
})

describe('1. 多账号常显线路标题（2+ 账号始终显示线路名与数量，异常/用完附右侧标签）', () => {
  it('2 个正常 Go 账号和 2 个正常 Ollama 账号各自常显线路标题，不光秃秃裸露账号名', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20), ollama: ollamaMeter(16) },
        accounts: [
          { route: 'go', group: 'g1', label: '主号', meter: goMeter(20) },
          { route: 'go', group: 'g2', label: '备用号', meter: goMeter(10) },
          { route: 'ollama', group: 'o1', label: '工作号', meter: ollamaMeter(16) },
          { route: 'ollama', group: 'o2', label: '个人号', meter: ollamaMeter(12) },
        ],
      } as BridgeView['route'],
    }))

    const headers = [...host.querySelectorAll('.hb-usage .hb-meter--group')]
    expect(headers.map(h => textOf(h.querySelector('.hb-meter-group-name')))).toEqual([
      'OpenCode Go · 2 个账号',
      'Ollama Cloud · 2 个账号',
    ])
    for (const h of headers) expect(h.querySelector('.hb-chip')).toBeNull()
  })

  it('3 个账号有 1 个用完时标题右侧附「1/3 已用完」；无用完但有硬错误时右侧附红标状态', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20), ollama: ollamaMeter(15) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Go 1', meter: goMeter(20) },
          { route: 'go', group: 'g2', label: 'Go 2', meter: goMeter(100, { eligible: false }) },
          { route: 'go', group: 'g3', label: 'Go 3', meter: goMeter(30) },
          { route: 'ollama', group: 'o1', label: 'O 1', meter: ollamaMeter(15) },
          { route: 'ollama', group: 'o2', label: 'O 2', meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'HTTP_401' } },
        ],
      } as BridgeView['route'],
    }))

    const headers = [...host.querySelectorAll('.hb-usage .hb-meter--group')]
    expect(headers).toHaveLength(2)
    expect(textOf(headers[0]!.querySelector('.hb-meter-group-name'))).toBe('OpenCode Go · 3 个账号')
    expect(textOf(headers[0]!.querySelector('.hb-chip'))).toBe('1/3 已用完')
    expect(textOf(headers[1]!.querySelector('.hb-meter-group-name'))).toBe('Ollama Cloud · 2 个账号')
    expect(textOf(headers[1]!.querySelector('.hb-chip.hb-tone--err'))).toBe('1 个密钥失效')
  })
})

describe('2. 折叠行「另 N 个账号」健康摘要', () => {
  it('被折叠的账号都正常且有百分比读数时，展示「都可用 · 最少剩 XX%」', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(18) },
        accounts: [
          { route: 'go', group: 'a', label: 'Go 主号', meter: goMeter(18) },   // 剩 82%
          { route: 'go', group: 'b', label: 'Go 备用号', meter: goMeter(5) },  // 剩 95%
          { route: 'go', group: 'c', label: 'Go 公司号', meter: goMeter(70) }, // 剩 30%（露在外面）
        ],
      } as BridgeView['route'],
    }))

    const folded = [...host.querySelectorAll('button.hb-meter-compact')].find(b => textOf(b).includes('另 2 个账号'))!
    expect(textOf(folded)).toContain('另 2 个账号')
    expect(textOf(folded)).toContain('都可用 · 最少剩 82%')
  })

  it('被折叠的账号都正常但无百分比读数时，展示「都可用」；含过期账号时不谎报「都可用」', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host, render } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { 'qwen-token-plan': { eligible: true, quotaUnknown: true } },
        accounts: [
          { route: 'qwen-token-plan', group: 'q1', label: 'Qwen 1', meter: { eligible: true, quotaUnknown: true } },
          { route: 'qwen-token-plan', group: 'q2', label: 'Qwen 2', meter: { eligible: true, quotaUnknown: true } },
          { route: 'qwen-token-plan', group: 'q3', label: 'Qwen 3', meter: { eligible: true, quotaUnknown: true } },
        ],
      } as BridgeView['route'],
    }))

    const folded = [...host.querySelectorAll('button.hb-meter-compact')].find(b => textOf(b).includes('另 2 个账号'))!
    expect(textOf(folded)).toContain('都可用')
    expect(textOf(folded)).not.toContain('最少剩')

    // 折叠里有过期账号（stale）：不能报「都可用」
    render(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', group: 'a', label: 'Go 1', meter: goMeter(100, { eligible: false }) }, // 已用完露在外面
          { route: 'go', group: 'b', label: 'Go 2', meter: goMeter(10, { stale: true, checkedAt: T0 - 600_000 }) },
          { route: 'go', group: 'c', label: 'Go 3', meter: goMeter(20) },
        ],
      } as BridgeView['route'],
    }))
    const foldedStale = [...host.querySelectorAll('button.hb-meter-compact')].find(b => textOf(b).includes('另 2 个账号'))!
    expect(textOf(foldedStale)).not.toContain('都可用')
    expect(textOf(foldedStale)).toContain('1 个待刷新')
  })
})

describe('3. 2 账号保持 Smart Flash 原始顺序 + 稳定 React key', () => {
  it('只有 2 个账号时保持原始顺序，用量反超也不互换位置', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const namesOf = (root: HTMLElement) =>
      [...root.querySelectorAll('.hb-usage .hb-meter-compact-name')].map(el => textOf(el))

    const { host, render } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', group: 'main', label: 'Go 主号', meter: goMeter(20) }, // 剩 80%
          { route: 'go', group: 'bak', label: 'Go 备用号', meter: goMeter(70) }, // 剩 30%（更少，但不应跳到主号前面）
        ],
      } as BridgeView['route'],
    }))
    expect(namesOf(host)).toEqual(['Go 主号', 'Go 备用号'])

    // 用量反超后顺序仍保持稳定
    render(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(85) },
        accounts: [
          { route: 'go', group: 'main', label: 'Go 主号', meter: goMeter(85) }, // 剩 15%
          { route: 'go', group: 'bak', label: 'Go 备用号', meter: goMeter(10) }, // 剩 90%
        ],
      } as BridgeView['route'],
    }))
    expect(namesOf(host)).toEqual(['Go 主号', 'Go 备用号'])
  })

  it('列表项使用稳定 React key：上方新增线路或顺序调整时，已展开账号保持展开且不串行', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { host, render } = mountPanel(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', label: 'Go 主号', meter: goMeter(20) },
          { route: 'go', label: 'Go 备用号', meter: goMeter(60) },
        ],
      } as BridgeView['route'],
    }))

    const findAccountBtn = (name: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')].find(b => textOf(b).includes(name))!

    await press(findAccountBtn('Go 主号'))
    expect(findAccountBtn('Go 主号').getAttribute('aria-expanded')).toBe('true')
    expect(findAccountBtn('Go 备用号').getAttribute('aria-expanded')).toBe('false')

    // 上方插入一条线路（所有后续下标后移）+ 互换顺序：Go 主号仍保持展开，Go 备用号仍收起
    render(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { ollama: ollamaMeter(18), go: goMeter(20) },
        accounts: [
          { route: 'go', label: 'Go 备用号', meter: goMeter(60) },
          { route: 'go', label: 'Go 主号', meter: goMeter(20) },
        ],
      } as BridgeView['route'],
    }))
    expect(findAccountBtn('Go 主号').getAttribute('aria-expanded')).toBe('true')
    expect(findAccountBtn('Go 备用号').getAttribute('aria-expanded')).toBe('false')

    // 重名账号自动消歧，不触发 React key 重复告警
    render(baseView({
      route: {
        simulation: false, protocol: 1, mode: 'auto',
        meters: { go: goMeter(20) },
        accounts: [
          { route: 'go', label: 'Go 账号', meter: goMeter(20) },
          { route: 'go', label: 'Go 账号', meter: goMeter(40) },
        ],
      } as BridgeView['route'],
    }))
    const keyErrors = errorSpy.mock.calls.filter(args => String(args[0] ?? '').includes('same key'))
    expect(keyErrors).toEqual([])
  })
})

describe('4. 撤销记住本机去重复 +「管理连接」说明归位 + 核实确认区补清晰问话', () => {
  it('顶部待核实提示条已在场时，重新连接段不再重复「请先核对已有任务，避免重发」；刷新失败顶替提示条时保留兜底', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const view = baseView({
      alias: '',
      connected: false,
      remembered: false,
      allowSend: false,
      remember: { hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false },
      jobs: [{ id: 'rev-dedup-1', state: 'uncertain', needsReview: true, error: 'PREVIOUS_OWNER_LOST', updatedAt: T0 }],
    })
    const { host, render } = mountPanel(view)
    expect(host.querySelector('[data-hb="needs-review"]')).not.toBeNull()
    const conn = host.querySelector('.hb-connection-section')!
    expect(textOf(conn)).not.toContain('请先核对已有任务，避免重发')

    // 刷新失败盖住顶部提示条时，正文兜底保留提醒
    render(view, '没收到 DSH 的答复')
    expect(textOf(host.querySelector('.hb-connection-section'))).toContain('请先核对已有任务，避免重发')
  })

  it('撤销记住本机的绿色提示精简为「已撤销记住本机，已请求停止它派出的任务。」', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const afterRevoke = baseView({
      alias: '', connected: false, remembered: false, allowSend: false,
      remember: { hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false },
    })
    const { host } = mountPanel(baseView({
      alias: '', connected: true, remembered: true, allowSend: true,
      remember: {
        grant: { sessionId: 'ux-polish-102-sess', isCurrentSession: true, write: true, rememberedAt: T0 - 60_000 },
        hasCompletedJob: true, eligible: true, needsRememberedArg: false,
      },
    }), {
      impl: async a => a.kind === 'forgetDevice' ? afterRevoke : undefined,
    })

    await press(buttonNamed(host, '管理连接'))
    await press(buttonNamed(host, '撤销记住本机'))
    await press(buttonNamed(host, '确认撤销'))
    expect(textOf(host.querySelector('.hb-feedback .hb-notice'))).toBe('已撤销记住本机，已请求停止它派出的任务。')
  })

  it('「管理连接」在未连接非记住态下，「停用后…」说明挪到「停用桥接」旁，不再悬在「记住这台电脑」上方', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mountPanel(baseView({
      alias: '',
      connected: false,
      remembered: false,
      allowSend: false,
      remember: { hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false },
    }))

    await press(buttonNamed(host, '管理连接'))
    const manage = host.querySelector('.hb-manage')!
    const rememberBox = manage.querySelector('[data-hb-remember]')!
    const disableBtn = buttonNamed(manage, '停用桥接')
    const disableHint = [...manage.querySelectorAll('.hb-hint')].find(el => textOf(el).includes('停用后，T3 无法再连接或配对本会话'))!
    expect(disableHint).toBeTruthy()
    // 停用说明在记住框之后，与停用按钮同组相邻
    expect(rememberBox.compareDocumentPosition(disableHint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(disableHint.parentElement).toBe(disableBtn.parentElement)
  })

  it('主面板核实确认区补清晰问话，同时保留原完整任务 ID 给 aria-describedby 并与工作会话面板口径统一', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const fullId = 'b54bf292-3ece-4111-9999-abcdef123456'
    const { host } = mountPanel(baseView({
      jobs: [{
        id: fullId,
        state: 'uncertain',
        needsReview: true,
        error: 'PREVIOUS_OWNER_LOST',
        startedAt: T0 - 12_000,
        updatedAt: T0,
      }],
    }))

    await press(buttonNamed(host, '已停止，继续会话…'))
    const confirmBtn = buttonNamed(host, '我看过了，已停止')
    const descId = confirmBtn.getAttribute('aria-describedby')!
    const descEl = document.getElementById(descId)!
    const descText = textOf(descEl)
    expect(descText).toContain('确认')
    expect(descText).toContain('已停止？只解除暂停，不会重发原任务。')
    expect(descText).toContain('提交的这笔')
    // 视觉短号 + DOM/无障碍保留完整编号
    expect(descText).toContain(fullId)
    expect(descEl.querySelector('.hb-job-id-rest')?.textContent).toBe(fullId.slice(8))
    expect(descText).not.toMatch(/^待核实任务：/)
  })
})

describe('5. TraceView / trace-model 细节打磨（402/403 词表、代码前缀、去未锁死内部词）', () => {
  it('trace-model 统一 HTTP_402 为「余额不足」、HTTP_403 为「没权限」、REGION_UNAVAILABLE 为「没权限（地区不可用）」', () => {
    expect(traceErrorLabel('HTTP_402')).toBe('余额不足')
    expect(classifyError('SERVICE_HTTP_402')?.label).toBe('余额不足')
    expect(classifyError('HTTP_402')?.next).not.toContain('欠费或余额不足')
    expect(traceErrorLabel('HTTP_403')).toBe('没权限')
    expect(classifyError('SERVICE_HTTP_403')?.label).toBe('没权限')
    expect(classifyError('HTTP_403')?.next).not.toContain('没有权限')
    expect(traceErrorLabel('REGION_UNAVAILABLE')).toBe('没权限（地区不可用）')
  })

  it('compact 详情里已知错误码前加灰色「代码」前缀且 <code> 仍是最后一个子元素；未归类错误不显示「代码」', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))

    act(() => root.render(
      <TraceView compact trace={{
        id: 'job-code-prefix',
        state: 'failed',
        error: 'HTTP_502',
        steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 100 }, { phase: 'failed', at: T0 + 900 }],
      }} />,
    ))
    await press(host.querySelector<HTMLButtonElement>('button.hb-trace-toggle')!)
    const cause = host.querySelector('.hb-trace-cause')!
    const labels = [...cause.querySelectorAll('.hb-trace-cause-k')].map(el => textOf(el))
    expect(labels).toEqual(['原因', '代码'])
    expect(cause.lastElementChild?.tagName).toBe('CODE')
    expect(textOf(cause.lastElementChild)).toBe('HTTP_502')

    // 未归类原始错误：既不显示 <code>，也不多余显示「代码」
    act(() => root.render(
      <TraceView compact trace={{
        id: 'job-raw-err',
        state: 'failed',
        error: 'internal raw exception message',
        steps: [{ phase: 'queued', at: T0 }, { phase: 'failed', at: T0 + 200 }],
      }} />,
    ))
    await press(host.querySelector<HTMLButtonElement>('button.hb-trace-toggle')!)
    const rawCause = host.querySelector('.hb-trace-cause')!
    expect([...rawCause.querySelectorAll('.hb-trace-cause-k')].map(el => textOf(el))).toEqual(['原因'])
    expect(rawCause.querySelector('code')).toBeNull()
  })

  it('trace-model 排队/取消/已取消/超时未确认去掉「运行时」「空闲槽位」，BridgePanel 授权过期横幅去掉「主控」', () => {
    const queued = buildTraceModel({ id: 'j-q', state: 'queued', steps: [{ phase: 'queued', at: T0 }] }, T0 + 2_000)!
    expect(JSON.stringify(queued)).not.toContain('空闲槽位')
    expect(queued.nextStep).toContain('排队等空位')

    const cancelling = buildTraceModel({
      id: 'j-c', state: 'cancelling',
      steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 100 }, { phase: 'cancelling', at: T0 + 500 }],
    }, T0 + 1_000)!
    expect(JSON.stringify(cancelling)).not.toContain('运行时')
    expect(cancelling.nextStep).toContain('等 DSH 确认停下')

    const cancelled = buildTraceModel({
      id: 'j-d', state: 'cancelled',
      steps: [{ phase: 'running', at: T0 + 100 }, { phase: 'cancelled', at: T0 + 500 }],
    }, T0 + 1_000)!
    expect(JSON.stringify(cancelled)).not.toContain('运行时')
    expect(cancelled.rows.find(r => r.key === 'terminal')?.detail).toBe('DSH 已确认停下')

    expect(classifyError('TIMEOUT_UNCONFIRMED')?.next).not.toContain('运行时')

    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const { host } = mountPanel(baseView({
      connected: true,
      remembered: false,
      expiresAt: T0 - 1_000,
    }))
    const banner = host.querySelector('.hb-connection-section .hb-banner.hb-tone--err')!
    expect(textOf(banner)).toContain('等 T3 断开')
    expect(textOf(banner)).not.toContain('请等待主控断开')
  })
})

describe('6. Smart Flash 0.6.13 面板联动（officialBalanceServesT3 / refresh / endpointIds）', () => {
  it('officialBalanceServesT3=false 时隐藏官方余额扣费提示条，点击刷新发 { kind: "read", refresh: true }，routeLine 优先显示友好账号名', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    localStorage.setItem(INTRO_KEY, '1')
    const sent: unknown[] = []
    const v = baseView({
      route: {
        simulation: false,
        protocol: 1,
        mode: 'auto',
        lastUsed: 'go-2-1',
        officialBalanceEnabled: true,
        officialBalanceServesT3: false,
        subscriptionRoutes: ['go'],
        meters: {
          go: goMeter(20),
        },
        accounts: [
          { route: 'go', group: 'go-1', label: '主号', meter: goMeter(20), usable: true, endpointIds: ['go-1'] },
          { route: 'go', group: 'go-2', label: '备用号', meter: goMeter(35), usable: true, endpointIds: ['go-2-1'] },
        ],
      } as BridgeView['route'],
    })
    const { host } = mountPanel(v, {
      impl: async action => {
        sent.push(action)
        return v
      },
    })
    expect(host.querySelector('[data-hb="official-notice"]')).toBeNull()
    expect(textOf(host.querySelector('.hb-route-line')!)).toContain('OpenCode Go · 备用号')
    await press(buttonNamed(host, '刷新状态'))
    expect(sent).toEqual([{ kind: 'read', refresh: true }])
  })
})
