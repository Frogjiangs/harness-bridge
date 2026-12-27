// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView } from '../../../src/client/BridgePanel.tsx'
import { TraceView, type JobTrace, type ReadonlyJobTrace, type TraceViewProps } from '../../../src/client/TraceView.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 15, 12, 0, 0)
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
})

function mount(initial: TraceViewProps['trace']) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (next: TraceViewProps['trace']) => {
    act(() => root.render(<TraceView trace={next} />))
  }
  render(initial)
  cleanups.push(() => act(() => root.unmount()))
  return { host, render }
}

const textOf = (el: ParentNode) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()

function toggleButton(scope: ParentNode): HTMLButtonElement {
  const btn = scope.querySelector('button.hb-trace-toggle')
  if (!(btn instanceof HTMLButtonElement)) throw new Error('未找到时间线折叠按钮')
  return btn
}

function click(el: HTMLElement) {
  act(() => { el.click() })
}

function metricValue(scope: ParentNode, label: string): string {
  const items = [...scope.querySelectorAll('.hb-trace-metric')]
  const hit = items.find(el => el.querySelector('.hb-trace-metric-k')?.textContent?.trim() === label)
  if (!hit) throw new Error(`未找到指标「${label}」`)
  return hit.querySelector('.hb-trace-metric-v')?.textContent?.trim() ?? ''
}

describe('折叠交互、键盘与可访问性', () => {
  const sample: JobTrace = {
    id: 'SF-ccf4d5aa',
    state: 'completed',
    steps: [
      { phase: 'queued', at: T0 },
      { phase: 'running', at: T0 + 250 },
      { phase: 'first-output', at: T0 + 1100 },
      { phase: 'completed', at: T0 + 1806 },
    ],
  }

  it('默认折叠小巧，点击展开和收起并维护正确的 ARIA 属性', () => {
    const { host } = mount(sample)
    const btn = toggleButton(host)
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(btn.hasAttribute('aria-controls')).toBe(false)
    expect(host.querySelector('[role="region"]')).toBeNull()
    expect(textOf(btn)).toContain('时间线')
    expect(textOf(btn)).toContain('已完成')
    expect(textOf(btn)).toContain('展开')

    click(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    const region = host.querySelector('[role="region"]')
    expect(region).not.toBeNull()
    expect(btn.getAttribute('aria-controls')).toBe(region?.id)
    expect(region?.getAttribute('aria-label')).toContain('SF-ccf4d5aa')
    expect(textOf(btn)).toContain('收起')

    click(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(btn.hasAttribute('aria-controls')).toBe(false)
    expect(host.querySelector('[role="region"]')).toBeNull()
  })

  it('展开时按 Esc 仅收起时间线、归还焦点并不冒泡到外层对话框；收起后按 Esc 正常冒泡', () => {
    const parentKeyDown = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))

    act(() => {
      root.render(
        <div role="dialog" onKeyDown={parentKeyDown}>
          <ul className="hb-jobs">
            <li className="hb-job">
              <TraceView trace={sample} />
            </li>
          </ul>
        </div>,
      )
    })

    const btn = toggleButton(host)
    click(btn)
    const region = host.querySelector('[role="region"]') as HTMLElement
    expect(region).not.toBeNull()

    // IME 组合输入中的 Esc 不应误折叠，也不应冒泡关闭外层对话框
    act(() => {
      const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      Object.defineProperty(imeEsc, 'isComposing', { value: true })
      region.dispatchEvent(imeEsc)
    })
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    expect(parentKeyDown).not.toHaveBeenCalled()

    // 正常 Esc：收起时间线，焦点回到折叠按钮，且不触发外层 dialog 的 keydown
    act(() => {
      region.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(btn)
    expect(parentKeyDown).not.toHaveBeenCalled()

    // 已收起状态下按 Esc：正常冒泡到外层对话框
    act(() => {
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(parentKeyDown).toHaveBeenCalledTimes(1)
  })

  it('挂载在 BridgePanel 任务行内时可正常展开、收起且不污染类名与面板关闭', () => {
    const close = vi.fn()
    const send = vi.fn(async () => view)
    const view: BridgeView = {
      sessionId: 'mock-session-panel',
      available: true,
      busy: false,
      model: 'flash-1214',
      provider: 'smart-flash',
      enabled: true,
      alias: 'dsh-0123456789abcdef01234567',
      connected: true,
      allowSend: true,
      jobs: [
        {
          id: 'SF-ccf4d5aa',
          state: 'completed',
          updatedAt: T0 + 1806,
          trace: sample,
        },
      ],
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))

    act(() => root.render(<BridgePanel view={view} send={send} close={close} />))
    const btn = toggleButton(host)
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    click(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    // 0.2.16 起任务行用 compact：一行端点与关键耗时，展开后每步一行
    expect([...host.querySelectorAll('.hb-trace-fact')].map(el => el.textContent)).toEqual(['排队 250 ms', '执行 1.56 秒'])
    expect([...host.querySelectorAll('.hb-trace-detail .hb-trace-row-title')].map(el => el.textContent)).toEqual(['排队', '开始执行', '首个输出', '已完成'])
    expect(close).not.toHaveBeenCalled()

    const classes = [...host.querySelectorAll('[class]')].flatMap(el => [...el.classList])
    expect(classes.filter(name => !name.startsWith('hb-'))).toEqual([])
  })

  it('同一任务增量更新保持展开；切换不同任务号时自动收起', () => {
    const { host, render } = mount({
      id: 'job-a',
      state: 'running',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 100 },
      ],
    })
    click(toggleButton(host))
    expect(toggleButton(host).getAttribute('aria-expanded')).toBe('true')

    // 同一任务进展到首个输出：保持展开
    render({
      id: 'job-a',
      state: 'running',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 100 },
        { phase: 'first-output', at: T0 + 600 },
      ],
    })
    expect(toggleButton(host).getAttribute('aria-expanded')).toBe('true')
    expect(metricValue(host, '首个输出')).toBe('500 ms')

    // 切换到另一个任务：自动收起
    render({
      id: 'job-b',
      state: 'completed',
      steps: [{ phase: 'completed', at: T0 + 900 }],
    })
    expect(toggleButton(host).getAttribute('aria-expanded')).toBe('false')
  })

  it('缺少 trace（undefined/null）安全不渲染；渲染类名全部带 hb- 前缀且不修改入参', () => {
    const empty = mount(undefined)
    expect(empty.host.innerHTML).toBe('')
    empty.render(null)
    expect(empty.host.innerHTML).toBe('')

    const frozen: ReadonlyJobTrace = Object.freeze({
      id: 'SF-freeze-1',
      state: 'failed',
      error: 'TURN_FAILED',
      gap: true,
      steps: Object.freeze([
        Object.freeze({ phase: 'queued', at: T0 }),
        Object.freeze({ phase: 'running', at: T0 + 120 }),
        Object.freeze({ phase: 'cancelling', at: T0 + 400 }),
        Object.freeze({ phase: 'failed', at: T0 + 900 }),
      ]),
    })
    const { host } = mount(frozen)
    click(toggleButton(host))

    const classes = [...host.querySelectorAll('[class]')].flatMap(el => [...el.classList])
    expect(classes.length).toBeGreaterThan(15)
    expect(classes.filter(name => !name.startsWith('hb-'))).toEqual([])
    expect(host.querySelector('input')).toBeNull()
    expect(host.querySelectorAll('button')).toHaveLength(1)
  })
})

describe('阶段展示与等待/执行分离', () => {
  it('完整成功任务：清晰区分排队等待、首个输出、执行耗时与全程总计', () => {
    const { host } = mount({
      id: 'SF-ccf4d5aa',
      state: 'completed',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 250 },
        { phase: 'first-output', at: T0 + 1100 },
        { phase: 'completed', at: T0 + 1806 },
      ],
    })
    const btn = toggleButton(host)
    expect(textOf(btn)).toContain('排队 250 ms')
    expect(textOf(btn)).toContain('首响 850 ms')
    expect(textOf(btn)).toContain('执行 1.56 秒')

    click(btn)
    expect(metricValue(host, '排队等待')).toBe('250 ms')
    // 首个输出必须从 running 开始算（850 ms），绝不混入排队耗时（1.1 秒）
    expect(metricValue(host, '首个输出')).toBe('850 ms')
    expect(metricValue(host, '执行耗时')).toBe('1.56 秒')
    expect(metricValue(host, '全程总计')).toBe('1.81 秒')

    const text = textOf(host)
    expect(text).toContain('排队')
    expect(text).toContain('等待')
    expect(text).toContain('开始执行')
    expect(text).toContain('首个输出')
    expect(text).toContain('已完成')
    expect(text).toContain('收尾生成 706 ms')
    expect(text).toContain('下一步')
    expect(text).toContain('当前 DSH 会话中查看最终回复')
    expect(host.querySelectorAll('time')).toHaveLength(4)
  })

  it('排队阶段失败不与执行混淆，明确定位在排队/受理阶段', () => {
    const { host } = mount({
      id: 'job-queue-full',
      state: 'failed',
      error: 'QUEUE_FULL',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'failed', at: T0 + 120 },
      ],
    })
    click(toggleButton(host))
    expect(metricValue(host, '排队等待')).toBe('120 ms')
    expect(metricValue(host, '首个输出')).toBe('未进入')
    expect(metricValue(host, '执行耗时')).toBe('未进入')
    expect(metricValue(host, '全程总计')).toBe('120 ms')

    const text = textOf(host)
    expect(text).toContain('任务队列已满')
    expect(text).toContain('排队/受理阶段（未进入执行）')
    expect(text).toContain('等待现有任务完成后再试')
  })

  it('覆盖 queued / running / first-output / cancelling / cancelled 各活动与终止阶段', () => {
    // 1. queued
    const { host, render } = mount({
      id: 'job-life',
      state: 'queued',
      steps: [{ phase: 'queued', at: T0 }],
    })
    click(toggleButton(host))
    expect(metricValue(host, '排队等待')).toBe('排队中')
    expect(metricValue(host, '首个输出')).toBe('未开始')
    expect(metricValue(host, '执行耗时')).toBe('未开始')
    expect(textOf(host)).toContain('请勿重复提交')

    // 2. running (before first output)
    render({
      id: 'job-life',
      state: 'running',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 400 },
      ],
    })
    expect(metricValue(host, '排队等待')).toBe('400 ms')
    expect(metricValue(host, '首个输出')).toBe('尚未输出')
    expect(metricValue(host, '执行耗时')).toBe('执行中')
    expect(textOf(host)).toContain('心跳不计为输出')

    // 3. first-output
    render({
      id: 'job-life',
      state: 'first-output',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 400 },
        { phase: 'first-output', at: T0 + 1900 },
      ],
    })
    expect(metricValue(host, '首个输出')).toBe('1.5 秒')
    expect(metricValue(host, '执行耗时')).toBe('执行中')
    expect(textOf(host)).toContain('正在继续生成')

    // 4. cancelling
    render({
      id: 'job-life',
      state: 'cancelling',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 400 },
        { phase: 'first-output', at: T0 + 1900 },
        { phase: 'cancelling', at: T0 + 3400 },
      ],
    })
    expect(textOf(host)).toContain('请求取消')
    expect(textOf(host)).toContain('确认前请勿重发')

    // 5. cancelled
    render({
      id: 'job-life',
      state: 'cancelled',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 400 },
        { phase: 'first-output', at: T0 + 1900 },
        { phase: 'cancelling', at: T0 + 3400 },
        { phase: 'cancelled', at: T0 + 4200 },
      ],
    })
    expect(textOf(host)).toContain('已取消')
    expect(textOf(host)).toContain('等待取消确认 800 ms 后停止')
    expect(metricValue(host, '执行耗时')).toBe('3.8 秒')
    expect(metricValue(host, '全程总计')).toBe('4.2 秒')
  })

  it('格式化亚毫秒、分钟与小时级时长清晰准确', () => {
    const { host } = mount({
      id: 'job-long',
      state: 'completed',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 }, // 合法同毫秒时间戳 -> <1 ms，而非缺省 0
        { phase: 'first-output', at: T0 + 65_000 }, // 1 分 5 秒
        { phase: 'completed', at: T0 + 3_665_000 }, // 1 小时 1 分 5 秒
      ],
    })
    click(toggleButton(host))
    expect(metricValue(host, '排队等待')).toBe('<1 ms')
    expect(metricValue(host, '首个输出')).toBe('1 分 5 秒')
    expect(metricValue(host, '执行耗时')).toBe('1 小时 1 分 5 秒')
  })
})

describe('缺数据不当 0 与记录空缺', () => {
  it('空步骤与无效时间戳（0/负数/NaN/Infinity）均标为未知，绝不显示 0 ms 或 1970 时间', () => {
    const { host, render } = mount({
      id: 'job-empty-steps',
      state: 'completed',
      steps: [],
    })
    click(toggleButton(host))
    expect(metricValue(host, '排队等待')).toBe('未知')
    expect(metricValue(host, '首个输出')).toBe('未知')
    expect(metricValue(host, '执行耗时')).toBe('未知')
    expect(metricValue(host, '全程总计')).toBe('未知')
    expect(textOf(host)).not.toMatch(/\b0\s*(?:ms|毫秒|s|秒)\b/)

    render({
      id: 'job-bad-ts',
      state: 'completed',
      steps: [
        { phase: 'queued', at: 0 },
        { phase: 'running', at: -50 },
        { phase: 'first-output', at: Number.NaN },
        { phase: 'completed', at: Number.POSITIVE_INFINITY },
      ],
    })
    click(toggleButton(host))
    expect(metricValue(host, '排队等待')).toBe('未知')
    expect(metricValue(host, '首个输出')).toBe('已到达（耗时未知）')
    expect(metricValue(host, '执行耗时')).toBe('未知')
    expect(metricValue(host, '全程总计')).toBe('未知')
    expect(host.querySelectorAll('time')).toHaveLength(0)
    expect(textOf(host)).toContain('时间未知')
    expect(textOf(host)).not.toMatch(/\b0\s*(?:ms|毫秒|s|秒)\b/)
    expect(textOf(host)).not.toContain('08:00:00')
    expect(textOf(host)).not.toContain('00:00:00')
  })

  it('缺少排队或首响阶段时，对应耗时标未知且总耗时不拿执行耗时冒充', () => {
    const { host } = mount({
      id: 'job-partial',
      state: 'completed',
      steps: [
        { phase: 'running', at: T0 + 300 },
        { phase: 'completed', at: T0 + 1800 },
      ],
    })
    click(toggleButton(host))
    expect(metricValue(host, '排队等待')).toBe('未知')
    expect(metricValue(host, '首个输出')).toBe('未知')
    expect(metricValue(host, '执行耗时')).toBe('1.5 秒')
    expect(metricValue(host, '全程总计')).toBe('未知')
    expect(textOf(host)).toContain('缺少排队时间戳，不按 0 计')
    expect(textOf(host)).toContain('缺少首个有效输出记录，不按 0 计')
  })

  it('时钟倒序不产生负时长，也不截断为 0', () => {
    const { host } = mount({
      id: 'job-skew',
      state: 'completed',
      steps: [
        { phase: 'queued', at: T0 + 2000 },
        { phase: 'running', at: T0 + 1000 },
        { phase: 'first-output', at: T0 + 500 },
        { phase: 'completed', at: T0 + 100 },
      ],
    })
    click(toggleButton(host))
    expect(metricValue(host, '排队等待')).toBe('未知（时间异常）')
    expect(metricValue(host, '首个输出')).toBe('未知（时间异常）')
    expect(metricValue(host, '执行耗时')).toBe('未知（时间异常）')
    expect(metricValue(host, '全程总计')).toBe('未知（时间异常）')
    expect(textOf(host)).not.toMatch(/-\d+\s*(?:ms|秒)/)
  })

  it('gap=true 时折叠态和展开态均醒目标注记录空缺', () => {
    const { host } = mount({
      id: 'job-gap',
      state: 'completed',
      gap: true,
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'completed', at: T0 + 5000 },
      ],
    })
    expect(textOf(toggleButton(host))).toContain('记录有空缺')
    click(toggleButton(host))
    const text = textOf(host)
    expect(text).toContain('时间线存在记录空缺')
    expect(text).toContain('未知（记录空缺）')
    expect(metricValue(host, '排队等待')).toBe('未知')
    expect(metricValue(host, '首个输出')).toBe('未知（有空缺）')
    expect(metricValue(host, '执行耗时')).toBe('未知')
    expect(metricValue(host, '全程总计')).toBe('5 秒')
  })
})

describe('超时不误算成功与未知状态不鼓励重发', () => {
  it('即使 state=completed 且包含 completed 步骤，只要错误为超时就绝不判为成功', () => {
    const { host } = mount({
      id: 'job-timeout-completed',
      state: 'completed',
      error: 'TIMEOUT',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 100 },
        { phase: 'completed', at: T0 + 60_000 },
      ],
    })
    const root = host.querySelector('.hb-trace')
    expect(root?.getAttribute('data-hb-state')).toBe('timeout')
    expect(root?.getAttribute('data-hb-tone')).toBe('warn')
    expect(textOf(toggleButton(host))).toContain('已超时（不计为成功）')
    expect(textOf(toggleButton(host))).not.toContain('已完成')

    click(toggleButton(host))
    const text = textOf(host)
    expect(text).toContain('执行超时')
    expect(text).toContain('不计为成功')
    expect(text).toContain('请勿自动重发')
    expect(text).toContain('DSH')
  })

  it.each([
    { state: 'cancelled', error: 'TIMEOUT', expectStatus: '超时已停止' },
    { state: 'uncertain', error: 'TIMEOUT_UNCONFIRMED', expectStatus: '超时 · 结果不确定' },
    { state: 'failed', error: 'E_LINK_TIMEOUT', expectStatus: '超时失败' },
    { state: 'failed', error: 'SERVICE_HTTP_504', expectStatus: '超时失败' },
    { state: 'timeout', error: undefined, expectStatus: '已超时（待核实）' },
  ])('各类超时组合（state=$state, error=$error）均不计为成功且引导核对', ({ state, error, expectStatus }) => {
    const { host } = mount({
      id: `job-${state}-${error ?? 'none'}`,
      state,
      error,
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 200 },
      ],
    })
    const root = host.querySelector('.hb-trace')
    expect(root?.getAttribute('data-hb-state')).toBe('timeout')
    expect(root?.getAttribute('data-hb-tone')).not.toBe('ok')
    expect(textOf(toggleButton(host))).toContain(expectStatus)

    click(toggleButton(host))
    const text = textOf(host)
    expect(text).toContain('不计为成功')
    expect(text).toContain('DSH')
  })

  it('state=completed 但带其他错误或终态冲突时，降级待核实而非绿色成功', () => {
    const { host } = mount({
      id: 'job-conflict',
      state: 'completed',
      error: 'BACKEND_ERROR',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 100 },
        { phase: 'failed', at: T0 + 500 },
      ],
    })
    const root = host.querySelector('.hb-trace')
    expect(root?.getAttribute('data-hb-tone')).toBe('warn')
    expect(textOf(toggleButton(host))).toContain('含异常')
    click(toggleButton(host))
    expect(textOf(host)).toContain('请勿重发')
  })

  it.each([
    { state: 'uncertain', error: 'PREVIOUS_OWNER_LOST', reason: 'DSH 中途退出过' },
    { state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED', reason: '取消没有得到确认' },
    { state: 'uncertain', error: 'PAIR_REVOKED', reason: '配对授权已撤销' },
    { state: 'uncertain', error: 'DISCONNECTED', reason: '本地连接中断' },
    { state: 'uncertain', error: undefined, reason: '结果不确定' },
    { state: 'mystery_raw_state', error: undefined, reason: '状态未知' },
    { state: '', error: undefined, reason: '状态未知' },
  ])('不确定或未知状态（state=$state, error=$error）绝不鼓励重发，明确要求先在 DSH 核对', ({ state, error, reason }) => {
    const { host } = mount({
      id: 'job-unsure',
      state,
      error,
      steps: [{ phase: 'queued', at: T0 }],
    })
    click(toggleButton(host))
    const nextBox = host.querySelector('.hb-trace-next')?.textContent ?? ''
    expect(textOf(host)).toContain(reason)
    expect(nextBox).toMatch(/请勿重发|勿重发|切勿盲目重发|不要重发/)
    expect(nextBox).toContain('DSH')
    expect(nextBox).not.toMatch(/请重试|请重新发送|立即重发|自动重发并/)
    if (state === 'mystery_raw_state') {
      expect(textOf(host)).not.toContain('mystery_raw_state')
    }
  })
})

describe('本人已确认停止、结果仍不明的任务：详情与任务行说法一致', () => {
  const NAG = /待核实|解除暂停|勿重发|不要重发|请先|先到|先在|先按/
  const unsure = (error?: string): JobTrace => ({
    id: 'job-reviewed',
    state: 'uncertain',
    error,
    steps: [
      { phase: 'queued', at: T0 },
      { phase: 'running', at: T0 + 1_000 },
      { phase: 'uncertain', at: T0 + 9_000 },
    ],
  })

  function openInPanel(trace: JobTrace, marks: Partial<BridgeView['jobs'][number]>): HTMLElement {
    const view: BridgeView = {
      sessionId: 'mock-session-panel', available: true, busy: false, model: 'flash-1214', provider: 'smart-flash',
      enabled: true, alias: 'dsh-0123456789abcdef01234567', connected: true, allowSend: true,
      jobs: [{ id: trace.id, state: trace.state, error: trace.error, updatedAt: T0 + 9_000, trace, ...marks }],
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    act(() => root.render(<BridgePanel view={view} send={async () => view} close={() => {}} />))
    click(toggleButton(host))
    return host.querySelector<HTMLElement>('.hb-trace-detail')!
  }
  const next = (scope: ParentNode) => textOf(scope.querySelector('.hb-trace-next')!)

  it.each([
    { error: 'PREVIOUS_OWNER_LOST', reason: 'DSH 中途退出过' },
    { error: 'CANCEL_NOT_CONFIRMED', reason: '取消没有得到确认' },
    { error: 'ACP_DISCONNECTED', reason: '执行进程中断，结果待核实' },
    { error: 'UPSTREAM_TIMEOUT', reason: '超时' },
    { error: undefined, reason: undefined },
  ])('原因 $error：不再催人核对或解除暂停，当时的原因照留', ({ error, reason }) => {
    const detail = openInPanel(unsure(error), { needsReview: false, reviewed: true })
    expect(next(detail)).toBe('已确认停止，结果仍不明，不会自动重发。')
    expect(textOf(detail.querySelector('.hb-trace-rows')!)).not.toMatch(NAG)
    if (reason !== undefined) expect(textOf(detail.querySelector('.hb-trace-cause')!)).toContain(reason)
    expect(textOf(detail)).not.toMatch(/已完成|已取消|状态未知/)
  })

  it.each([
    { name: '旧版主机没有标记', marks: { needsReview: false } },
    { name: '还挡着会话', marks: { needsReview: true, reviewed: true as const } },
  ])('$name：照旧提醒先核对', ({ marks }) => {
    const detail = openInPanel(unsure('PREVIOUS_OWNER_LOST'), marks)
    expect(next(detail)).toContain('确认停了再解除暂停，不要重发')
    expect(textOf(detail.querySelector('.hb-trace-rows')!)).toContain('请先在 DSH 核对，勿重发')
  })

  it.each([false, true])('只作用于结果不明：其他状态带了标记也一字不变（compact=%s）', compact => {
    const shown = (trace: JobTrace, stopConfirmed: boolean) => {
      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      cleanups.push(() => act(() => root.unmount()))
      act(() => root.render(<TraceView trace={trace} compact={compact} stopConfirmed={stopConfirmed} />))
      click(toggleButton(host))
      return textOf(host)
    }
    for (const state of ['completed', 'cancelled', 'failed', 'running', 'timeout', 'mystery_raw_state']) {
      const trace = { ...unsure(), state, steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 1_000 }] }
      expect(shown(trace, true), state).toBe(shown(trace, false))
    }
    expect(shown(unsure(), true)).toContain('已确认停止')
    expect(shown({ ...unsure(), steps: [] }, true)).not.toMatch(NAG)
    expect(shown({ ...unsure('UPSTREAM_TIMEOUT'), steps: [] }, true)).not.toMatch(NAG)
  })
})

describe('公开白名单隐私边界：不暴露正文、思维与敏感字段', () => {
  it('绝不渲染正文、思维链、密钥、用户路径、配对码、未白名单阶段或原始异常文案', () => {
    const proto = {
      error: 'TIMEOUT',
      gap: true,
      secretProto: 'INHERITED_SECRET_DO_NOT_READ',
    }
    const hostileStep = Object.assign(Object.create({ hiddenProto: 'STEP_PROTO_SECRET' }), {
      phase: 'queued',
      at: T0,
      text: 'SECRET_USER_PROMPT_BODY',
      prompt: 'SECRET_PROMPT_TEXT',
      answer: 'SECRET_MODEL_ANSWER',
      thought: '<think>INTERNAL_CHAIN_OF_THOUGHT</think>',
      reasoning: 'PRIVATE_REASONING_TRACE',
      token: 'sk-ant-api03-secretvalue123456',
      path: 'C:\\Users\\alice\\Documents\\private.key',
      pairingCode: '482913',
    })
    const thoughtStep = {
      phase: 'agent_thought_chunk',
      at: T0 + 300,
      text: 'LEAKED_THOUGHT_CHUNK',
    }
    const rawPhaseStep = {
      phase: 'sk-live-phaseleak99999',
      at: T0 + 400,
    }
    const hostileTrace = Object.assign(Object.create(proto), {
      id: 'sk-live-secret-job-id-999999',
      state: 'failed',
      steps: [hostileStep, thoughtStep, rawPhaseStep, { phase: 'failed', at: T0 + 800 }],
      error: 'Error on prompt "我的私人日记" <think>secret thought</think> Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig at C:\\Users\\alice\\secret.txt',
      text: 'TOP_LEVEL_PROMPT_BODY',
      result: 'TOP_LEVEL_ANSWER_BODY',
      thinking: 'TOP_LEVEL_THINKING',
      apiKey: 'ghp_1234567890abcdefghijklmnop',
      cookie: 'session=super-secret-cookie',
    }) as unknown as JobTrace

    const { host } = mount(hostileTrace)
    // 折叠态检查
    const collapsed = host.innerHTML
    click(toggleButton(host))
    const expanded = host.innerHTML

    const forbidden = [
      'INHERITED_SECRET_DO_NOT_READ',
      'STEP_PROTO_SECRET',
      'SECRET_USER_PROMPT_BODY',
      'SECRET_PROMPT_TEXT',
      'SECRET_MODEL_ANSWER',
      'INTERNAL_CHAIN_OF_THOUGHT',
      'PRIVATE_REASONING_TRACE',
      'sk-ant-api03',
      'C:\\Users\\alice',
      '482913',
      'agent_thought_chunk',
      'LEAKED_THOUGHT_CHUNK',
      'sk-live-phaseleak',
      'sk-live-secret-job-id',
      '我的私人日记',
      'secret thought',
      'eyJhbGciOiJIUzI1NiJ9',
      'TOP_LEVEL_PROMPT_BODY',
      'TOP_LEVEL_ANSWER_BODY',
      'TOP_LEVEL_THINKING',
      'ghp_1234567890',
      'super-secret-cookie',
    ]

    for (const token of forbidden) {
      expect(collapsed, `折叠态泄漏 ${token}`).not.toContain(token)
      expect(expanded, `展开态泄漏 ${token}`).not.toContain(token)
    }

    // 确认未白名单错误被安全翻译，未白名单任务号标未知，且继承属性未被当作 gap/error
    expect(textOf(host)).toContain('未公开错误原因（原始详情已隐藏）')
    expect(textOf(host)).toContain('任务编号：未知')
    expect(textOf(host)).not.toContain('记录有空缺')
    // thoughtStep 不得被算作 running 或 first-output
    expect(metricValue(host, '首个输出')).toBe('未进入')
  })

  it('超大 steps 列表有界处理，不阻塞也不崩溃', () => {
    const steps = Array.from({ length: 2000 }, (_, i) => ({
      phase: i === 0 ? 'queued' : i === 1 ? 'running' : i === 2 ? 'first-output' : 'unknown_noise',
      at: T0 + i * 10,
    }))
    const { host } = mount({ id: 'job-bounded', state: 'running', steps })
    click(toggleButton(host))
    expect(metricValue(host, '排队等待')).toBe('10 ms')
    expect(metricValue(host, '首个输出')).toBe('10 ms')
    expect(textOf(host)).not.toContain('unknown_noise')
  })

  it('JOURNAL_UNAVAILABLE 与 REQUEST_USED_ELSEWHERE 按执行前拒绝展示中文原因与下一步', () => {
    const j = mount({
      id: 'job-journal',
      state: 'failed',
      error: 'JOURNAL_UNAVAILABLE',
      steps: [{ phase: 'failed', at: T0 + 100 }],
    })
    click(toggleButton(j.host))
    expect(textOf(j.host)).toContain('任务记录写不进去，这个任务没有发出。请检查磁盘空间和权限，再作为新任务提交。')
    expect(textOf(j.host)).not.toContain('未公开错误原因')
    expect(metricValue(j.host, '首个输出')).toBe('未进入')
    expect(metricValue(j.host, '执行耗时')).toBe('未进入')

    const r = mount({
      id: 'job-elsewhere',
      state: 'failed',
      error: 'REQUEST_USED_ELSEWHERE',
      steps: [{ phase: 'failed', at: T0 + 200 }],
    })
    click(toggleButton(r.host))
    expect(textOf(r.host)).toContain('这个请求号在另一个会话里用过，这次没有提交。')
    expect(textOf(r.host)).not.toContain('未公开错误原因')
    expect(metricValue(r.host, '首个输出')).toBe('未进入')
    expect(metricValue(r.host, '执行耗时')).toBe('未进入')
  })
})
