// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TraceView, type JobTrace, type TraceViewProps } from '../../../src/client/TraceView.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 16, 15, 3, 1)
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
})

type Extra = Omit<TraceViewProps, 'trace'>

function mount(initial: TraceViewProps['trace'], extra: Extra = {}) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (next: TraceViewProps['trace'], more: Extra = extra) => {
    act(() => root.render(<TraceView trace={next} {...more} />))
  }
  render(initial)
  cleanups.push(() => act(() => root.unmount()))
  return { host, render }
}

const textOf = (el: ParentNode | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

function toggle(scope: ParentNode): HTMLButtonElement {
  const btn = scope.querySelector('button.hb-trace-toggle')
  if (!(btn instanceof HTMLButtonElement)) throw new Error('未找到「详情」按钮')
  return btn
}

function click(el: HTMLElement) {
  act(() => { el.click() })
}

function facts(scope: ParentNode): string[] {
  return [...scope.querySelectorAll('.hb-trace-fact')].map(el => textOf(el))
}

function rowTexts(scope: ParentNode): { title: string; time: string; current: string | null }[] {
  return [...scope.querySelectorAll('.hb-trace-row')].map(row => ({
    title: textOf(row.querySelector('.hb-trace-row-title')),
    time: textOf(row.querySelector('.hb-trace-row-time')),
    current: row.getAttribute('aria-current'),
  }))
}

const done: JobTrace & { endpoint: string } = {
  id: 'r6-audit-job-05',
  state: 'completed',
  endpoint: 'go-1',
  steps: [
    { phase: 'queued', at: T0 },
    { phase: 'running', at: T0 + 3_000 },
    { phase: 'first-output', at: T0 + 5_200 },
    { phase: 'completed', at: T0 + 14_000 },
  ],
}

describe('收起态：一行端点、关键耗时与「详情」', () => {
  it('只渲染端点、排队、执行和「详情」按钮，不画框、不重复任务状态', () => {
    const { host } = mount(done)
    expect(facts(host)).toEqual(['go-1', '排队 3 秒', '执行 11 秒'])
    expect(host.querySelector('.hb-trace-endpoint')?.textContent).toBe('go-1')

    const btn = toggle(host)
    expect(textOf(btn)).toBe('详情')
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(btn.hasAttribute('aria-controls')).toBe(false)
    expect(btn.getAttribute('aria-label')).toBe('任务 r6-audit-job-05 详情')

    // 状态由任务行负责：收起态不出现状态字和展开区
    expect(textOf(host)).not.toMatch(/已完成|时间线|展开|收起/)
    expect(host.querySelector('.hb-trace-detail')).toBeNull()
  })

  it('传入的 endpoint 优先；不安全或缺失的端点不显示，也不留空位', () => {
    const viaProp = mount(done, { endpoint: 'ollama-1' })
    expect(facts(viaProp.host)[0]).toBe('ollama-1')

    const secret = mount({ ...done, endpoint: 'sk-live-abcdef0123456789' })
    expect(textOf(secret.host)).not.toContain('sk-live')
    expect(secret.host.querySelector('.hb-trace-endpoint')).toBeNull()
    expect(facts(secret.host)).toEqual(['排队 3 秒', '执行 11 秒'])

    const none = mount({ id: 'r6-audit-job-06', state: 'completed', steps: done.steps })
    expect(none.host.querySelector('.hb-trace-endpoint')).toBeNull()
    expect(facts(none.host)[0]).toBe('排队 3 秒')
  })

  it.each(['http://10.10.0.8:8000/v1', '172.16.0.9:8000', 'C:/Users/demo/private.txt', 'corp-test.internal', '\\\\nas\\share', 'demo@corp'])(
    '旧插件记下的地址或路径 %s 不显示', address => {
      expect(textOf(mount({ ...done, endpoint: address }).host)).not.toContain(address)
      // 面板先给出隐藏后的文字，也不能再退回原文。
      const { host } = mount({ ...done, endpoint: address }, { endpoint: '〔已隐藏链接〕' })
      expect(host.querySelector('.hb-trace-endpoint')).toBeNull()
      expect(host.outerHTML).not.toContain(address)
    })

  it('任务号像地址时不进读屏名称', () => {
    const { host } = mount({ ...done, id: '10.10.0.1:8123' })
    click(toggle(host))
    expect(host.outerHTML).not.toContain('10.10.0.1')
  })

  it('时间超出日期能表示的范围时按未记录处理，展开不出错', () => {
    const { host } = mount({ id: 'r6-audit-job-07', state: 'running', steps: [{ phase: 'queued', at: 1e18 }] })
    expect(() => click(toggle(host))).not.toThrow()
    expect(host.querySelector('.hb-trace-detail')).not.toBeNull()
  })

  it('长端点名完整显示，不截断', () => {
    const long = 'ollama-us-east-flash-1214-spare1' // 32 个字符，插件允许的最长名
    const { host } = mount({ ...done, endpoint: long })
    expect(host.querySelector('.hb-trace-endpoint')?.textContent).toBe(long)
    expect(textOf(host)).not.toContain('…')
  })

  it('运行中显示首字耗时，排队中显示已等秒数而非重复排队中，都不编造执行耗时', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(T0 + 18_000)
    try {
      const running = mount({
        id: 'r6-audit-job-01',
        state: 'running',
        steps: [
          { phase: 'queued', at: T0 },
          { phase: 'running', at: T0 + 3_000 },
          { phase: 'first-output', at: T0 + 8_000 },
        ],
      })
      expect(facts(running.host)).toEqual(['排队 3 秒', '首字 5 秒'])

      const waiting = mount({
        id: 'r6-audit-job-07',
        state: 'running',
        steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 1_000 }],
      })
      expect(facts(waiting.host)).toEqual(['排队 1 秒', '等待首字'])

      const queued = mount({ id: 'r6-audit-job-08', state: 'queued', steps: [{ phase: 'queued', at: T0 }] })
      expect(facts(queued.host)).toEqual(['已等 18 秒'])
      expect(textOf(queued.host)).not.toContain('排队中')

      const missingQueued = mount({ id: 'r6-audit-job-09', state: 'queued', steps: [{ phase: 'queued', at: 0 }] })
      expect(facts(missingQueued.host)).toEqual(['排队 未记录'])
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('缺数据写「未记录」，绝不写 0', () => {
    const { host } = mount({
      id: 'r6-audit-job-02',
      state: 'completed',
      gap: true,
      steps: [
        { phase: 'queued', at: 0 },
        { phase: 'first-output', at: T0 + 4_000 },
        { phase: 'completed', at: Number.NaN },
      ],
    })
    expect(facts(host)).toEqual(['排队 未记录', '执行 未记录'])
    expect(textOf(host)).not.toMatch(/(^|\D)0 (ms|秒)|<1 ms|1970/)

    click(toggle(host))
    const rows = rowTexts(host)
    expect(rows.map(r => r.time)).toEqual(['未记录', '未记录', expect.stringMatching(/^\d\d:\d\d:\d\d$/), '未记录'])
    expect(textOf(host.querySelector('.hb-trace-note'))).toContain('不按 0 计')
    expect(textOf(host)).not.toMatch(/(^|\D)0 (ms|秒)|<1 ms|1970/)
  })
})

describe('展开态：每步一行、看得出卡在哪一步', () => {
  it('按时间顺序每步一行，时间在行尾', () => {
    const { host } = mount(done)
    click(toggle(host))
    const region = host.querySelector('[role="region"]')
    expect(region?.classList.contains('hb-trace-detail')).toBe(true)
    expect(region?.getAttribute('aria-label')).toBe('任务 r6-audit-job-05 时间线详情')
    expect(toggle(host).getAttribute('aria-controls')).toBe(region?.id)

    const rows = rowTexts(host)
    expect(rows.map(r => r.title)).toEqual(['排队', '开始执行', '首个输出', '已完成'])
    const times = rows.map(r => r.time)
    expect(times).toEqual([...times].sort())
    for (const row of host.querySelectorAll('.hb-trace-row')) {
      expect(row.lastElementChild?.classList.contains('hb-trace-row-time')).toBe(true)
    }
    expect(host.querySelector('.hb-trace-stuck, .hb-trace-cause')).toBeNull()
    expect(textOf(host.querySelector('.hb-trace-next'))).toContain('任务已完成')
  })

  it('失败：先说停在哪一步，该步标为当前步，原因先人话后错误码', () => {
    const { host } = mount({
      id: 'r6-audit-job-04',
      state: 'failed',
      error: 'UPSTREAM_TIMEOUT',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 2_000 },
        { phase: 'failed', at: T0 + 11_000 },
      ],
    })
    click(toggle(host))
    const detail = host.querySelector('.hb-trace-detail')
    expect(detail?.firstElementChild?.classList.contains('hb-trace-stuck')).toBe(true)
    expect(textOf(host.querySelector('.hb-trace-stuck'))).toBe('停在开始执行之后，出首字之前')
    expect(detail?.classList.contains('hb-trace-tone--err')).toBe(true)

    const current = rowTexts(host).filter(r => r.current === 'step')
    expect(current).toEqual([expect.objectContaining({ title: '开始执行' })])

    const cause = host.querySelector('.hb-trace-cause')
    const causeText = textOf(cause)
    expect(causeText.indexOf('上游响应超时')).toBeGreaterThan(-1)
    expect(causeText.indexOf('上游响应超时')).toBeLessThan(causeText.indexOf('UPSTREAM_TIMEOUT'))
    expect(cause?.lastElementChild?.tagName).toBe('CODE')
    expect(textOf(host.querySelector('.hb-trace-next'))).toMatch(/不计为成功/)
  })

  it('结果不确定：停在请求取消之后，提示不要重发；未归类原始错误不回显、不给错误码', () => {
    const { host } = mount({
      id: 'r6-audit-job-03',
      state: 'uncertain',
      error: 'boom at C:\\Users\\someone\\secret.txt',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 3_000 },
        { phase: 'first-output', at: T0 + 6_000 },
        { phase: 'cancelling', at: T0 + 12_000 },
        { phase: 'uncertain', at: T0 + 14_000 },
      ],
    })
    click(toggle(host))
    expect(textOf(host.querySelector('.hb-trace-stuck'))).toBe('停在请求取消之后')
    expect(host.querySelector('.hb-trace-detail')?.classList.contains('hb-trace-tone--warn')).toBe(true)
    expect(rowTexts(host).find(r => r.current === 'step')?.title).toBe('请求取消')
    expect(textOf(host.querySelector('.hb-trace-cause'))).not.toContain('取消未确认')
    expect(textOf(host)).toMatch(/勿重发|不要重发/)
    expect(textOf(host)).not.toMatch(/boom|secret|Users/)
    expect(host.querySelector('.hb-trace-cause code')).toBeNull()
  })

  it('取消未确认：原因用对照表的短说法，错误码放在后面', () => {
    const { host } = mount({
      id: 'r6-audit-job-10',
      state: 'uncertain',
      error: 'CANCEL_NOT_CONFIRMED',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 1_000 },
        { phase: 'cancelling', at: T0 + 2_000 },
        { phase: 'uncertain', at: T0 + 3_000 },
      ],
    })
    click(toggle(host))
    expect(textOf(host.querySelector('.hb-trace-cause'))).toBe('原因取消没有得到确认代码CANCEL_NOT_CONFIRMED')
  })

  it('运行中不列尚未发生的「结束」行，也不标卡住', () => {
    const { host } = mount({
      id: 'r6-audit-job-01',
      state: 'running',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 3_000 },
        { phase: 'first-output', at: T0 + 8_000 },
      ],
    })
    click(toggle(host))
    expect(rowTexts(host).map(r => r.title)).toEqual(['排队', '开始执行', '首个输出'])
    expect(host.querySelector('.hb-trace-stuck, [aria-current]')).toBeNull()
  })
})

describe('交互', () => {
  it('Shift+R 提示、onExpandedChange 回调与 Esc 收起后焦点回到「详情」', () => {
    const onExpandedChange = vi.fn()
    const outer = vi.fn()
    const { host } = mount(done, { refreshShortcut: true, onExpandedChange })
    document.body.addEventListener('keydown', outer)
    cleanups.push(() => document.body.removeEventListener('keydown', outer))
    const btn = toggle(host)
    expect(btn.getAttribute('aria-keyshortcuts')).toBe('Shift+R')
    expect(btn.title).toContain('Shift+R')

    btn.focus()
    click(btn)
    expect(onExpandedChange).toHaveBeenLastCalledWith(true)
    expect(btn.getAttribute('aria-expanded')).toBe('true')

    const row = host.querySelector('.hb-trace-row') as HTMLElement
    act(() => { row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onExpandedChange).toHaveBeenLastCalledWith(false)
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(btn)
    expect(outer).not.toHaveBeenCalled()

    act(() => { btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(outer).toHaveBeenCalledTimes(1)
  })

  it('同一任务刷新时保持展开、焦点和按钮节点不变；换任务号才收起', () => {
    const { host, render } = mount({ ...done, state: 'running', steps: done.steps.slice(0, 2) })
    const btn = toggle(host)
    btn.focus()
    click(btn)
    expect(rowTexts(host).map(r => r.title)).toEqual(['排队', '开始执行'])

    render(done)
    expect(toggle(host)).toBe(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(btn)
    expect(rowTexts(host).map(r => r.title)).toEqual(['排队', '开始执行', '首个输出', '已完成'])

    render({ ...done, id: 'r6-audit-job-09' })
    expect(toggle(host).getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.hb-trace-detail')).toBeNull()
  })
})
