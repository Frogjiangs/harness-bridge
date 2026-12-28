// @vitest-environment jsdom
// 0.2.19 · T3 一次派多笔（P05）：头部负载、按会话标注、排队收成一行、开关与上限、升级提示、待核实。
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, parallelUpTo, type BridgeView, type PanelAction } from '../../../src/client/BridgePanel.tsx'
import { parseAction, parseView } from '../../../src/client/remote.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 16, 17, 0, 0)
const MAIN = 'main-session'
const INTRO_KEY = 'harness-bridge:parallel-intro-0219'

type Job = BridgeView['jobs'][number]

const view = (over: Partial<BridgeView> = {}): BridgeView => ({
  sessionId: MAIN, simulation: false, available: true, busy: false,
  provider: 'smart-flash-live', model: 'flash-1214',
  enabled: true, alias: 'dsh-0123456789abcdef01234567', connected: true, allowSend: true, remembered: true,
  jobs: [],
  ...over,
})

const parallel = (over: Partial<NonNullable<BridgeView['parallel']>> = {}) =>
  ({ enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0, ...over })

/** Four tasks running side by side in work sessions and eight waiting for one. */
function busyView(over: Partial<BridgeView> = {}): BridgeView {
  const running: Job[] = [1, 2, 3, 4].map(n => ({
    id: `t3-par-run-0${n}`, state: 'running', updatedAt: T0 + n * 1000, sessionId: `w-${n}`, worker: true,
  }))
  const queued: Job[] = Array.from({ length: 8 }, (_, i) => ({ id: `t3-par-wait-0${i + 1}`, state: 'queued', updatedAt: T0 + 10_000 + i }))
  return view({
    parallel: parallel({ running: 4, queued: 8 }),
    workers: [1, 2, 3, 4].map(n => ({ sessionId: `w-${n}`, title: `T3 · 第 ${n} 笔：整理登录页样式`, state: 'running' })),
    jobs: [...running, ...queued, { id: 't3-par-done-01', state: 'completed', updatedAt: T0 - 60_000 }],
    ...over,
  })
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  localStorage.clear()
  vi.restoreAllMocks()
})

function mount(initial: BridgeView, impl: (a: PanelAction) => Promise<BridgeView | void> = async () => {},
  openSession?: (id: string) => boolean) {
  let current = initial
  const send = vi.fn(async (action: PanelAction) => (await impl(action)) ?? current)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (v: BridgeView) => {
    current = v
    act(() => root.render(<BridgePanel view={v} send={send} close={() => {}} openSession={openSession} />))
  }
  render(initial)
  cleanups.push(() => act(() => root.unmount()))
  return { host, send, render }
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
const textOf = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
const visibleJobs = (host: HTMLElement) => [...host.querySelectorAll<HTMLLIElement>('li.hb-job')].filter(li => !li.hidden)

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const all = [...scope.querySelectorAll('button')]
  const hit = all.find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name)
  if (!hit) throw new Error(`没有按钮「${name}」，现有：${all.map(b => b.textContent?.trim()).join(' / ')}`)
  return hit
}

async function press(el: HTMLElement) {
  await act(async () => { el.click(); await tick() })
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await tick()
  })
}

describe('0.2.19 面板 · 同时派多笔', () => {
  it('旧宿主没有并行字段：单笔在跑头部写清在跑 1，任务行和「连接与授权」不出现会话名和并行开关', () => {
    const { host } = mount(view({ jobs: [{ id: 'old-run-01', state: 'running', updatedAt: T0 }] }))
    expect(textOf(host.querySelector('.hb-status-load'))).toBe('在跑 1')
    expect(host.querySelector('.hb-job-place')).toBeNull()
    expect(host.querySelector('.hb-parallel')).toBeNull()
    expect(host.querySelector('.hb-intro')).toBeNull()
    expect(textOf(host.querySelector('.hb-status'))).toContain('已连接 T3 · 忙碌中')
    expect(textOf(host.querySelector('.hb-read-note'))).not.toContain('进行中')
  })

  it('开着但只有单笔在跑：头部写清在跑 1，不出现工作会话名', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(view({ parallel: parallel(), jobs: [{ id: 'one-run-01', state: 'running', updatedAt: T0 }] }))
    expect(textOf(host.querySelector('.hb-status-load'))).toBe('在跑 1')
    expect(host.querySelector('.hb-job-place')).toBeNull()
    expect(textOf(host.querySelector('.hb-status'))).toContain('已连接 T3 · 可继续派')
  })

  it('4 笔同时跑、8 笔排队：头部一行说清，首屏只列在跑的，排队收成一行；展开、收起都不跳位', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host, render } = mount(busyView(), async () => {}, () => true)
    const status = textOf(host.querySelector('.hb-status'))
    expect(status).toContain('已连接 T3')
    expect(textOf(host.querySelector('.hb-status-load'))).toBe('在跑 4 · 排队 8')
    // 一个状态只说一次：提示带不再重复「12 个进行中」。
    expect(textOf(host.querySelector('.hb-read-note'))).not.toContain('进行中')
    const rows = visibleJobs(host)
    // 0.2.20：同一状态按 Host 给的登记先后排，不按更新时间。
    expect(rows.map(li => li.querySelector('.hb-job-id')?.getAttribute('title'))).toEqual(
      ['t3-par-run-01', 't3-par-run-02', 't3-par-run-03', 't3-par-run-04'])
    for (const li of rows) {
      expect(textOf(li.querySelector('.hb-job-place-name'))).toMatch(/^会话：T3 · 第 \d 笔/)
      expect(li.querySelector('.hb-job-open')).not.toBeNull()
    }
    const queue = host.querySelector('.hb-queue')!
    expect(textOf(queue)).toContain('排队 8 笔')
    expect(queue.previousElementSibling?.querySelector('.hb-job-id')?.getAttribute('title')).toBe('t3-par-run-04')
    // 收起的排队不算「较早的任务」：只有那 1 条已完成被收起。
    expect(textOf(host.querySelector('.hb-more'))).toBe('显示较早的 1 个')

    // 刷新（同样的任务、新的更新时间）不改变顺序，也不把排队展开。
    const again = busyView()
    // 各笔流式输出在不同时刻刷新更新时间（最早那笔反而最新）：行不换位。
    again.jobs = again.jobs.map((job, i) => ({ ...job, updatedAt: job.updatedAt + 2000 + (job.state === 'running' ? (4 - i) * 5000 : 0) }))
    render(again)
    expect(visibleJobs(host).map(li => li.querySelector('.hb-job-id')?.getAttribute('title'))).toEqual(
      ['t3-par-run-01', 't3-par-run-02', 't3-par-run-03', 't3-par-run-04'])
    expect(host.querySelectorAll('.hb-queue')).toHaveLength(1)

    await press(buttonNamed(queue, '展开'))
    expect(visibleJobs(host).filter(li => textOf(li).includes('排队中'))).toHaveLength(8)
    const fold = host.querySelector('.hb-queue--open')!
    expect(textOf(fold)).toContain('以上 8 笔在排队')
    await press(buttonNamed(fold, '收起'))
    expect(visibleJobs(host).filter(li => textOf(li).includes('排队中'))).toHaveLength(0)
  })

  it('点「打开」用 DSH 的切换会话接口跳到那个工作会话；打不开就说清去哪找', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const open = vi.fn<(id: string) => boolean>(() => true)
    const { host } = mount(busyView(), async () => {}, open)
    await press(buttonNamed(host, '打开会话 T3 · 第 2 笔：整理登录页样式'))
    expect(open).toHaveBeenCalledWith('w-2')
    open.mockReturnValue(false)
    await press(buttonNamed(host, '打开会话 T3 · 第 3 笔：整理登录页样式'))
    expect(textOf(host.querySelector('.hb-feedback'))).toContain('没能打开这个会话。可在 DSH 左侧会话列表里找到它。')
  })

  it('没有切换接口时不给「打开」，会话名照样标出', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(busyView())
    expect(host.querySelector('.hb-job-open')).toBeNull()
    expect(host.querySelectorAll('.hb-job-place-name').length).toBeGreaterThanOrEqual(4)
  })

  it('「连接与授权」里的开关默认开、上限 4；改了立刻发给宿主，成功后说结果', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    let current = view({ parallel: parallel() })
    const { host, send, render } = mount(current, async action => {
      if (action.kind !== 'parallel') return
      current = view({ parallel: parallel({ enabled: action.enabled, max: action.max }) })
      return current
    })
    const box = host.querySelector('.hb-parallel')!
    expect(textOf(box)).toContain('T3 可以同时派多笔最多')
    expect(textOf(box)).toContain('个工作会话')
    expect(textOf(box)).toContain('会自动新建会话，权限和当前会话一样，随时可关。')
    const sw = box.querySelector<HTMLInputElement>('input.hb-parallel-switch')!
    expect(sw.getAttribute('role')).toBe('switch')
    expect(sw.checked).toBe(true)
    const max = box.querySelector<HTMLSelectElement>('select.hb-parallel-max')!
    expect(max.value).toBe('4')
    expect(max.getAttribute('aria-label')).toBe('最多几个工作会话')

    await choose(max, '6')
    expect(send).toHaveBeenLastCalledWith({ kind: 'parallel', enabled: true, max: 6 })
    render(current)
    expect(host.querySelector<HTMLSelectElement>('select.hb-parallel-max')!.value).toBe('6')
    expect(textOf(host.querySelector('.hb-feedback'))).toContain('上限改成 6 个工作会话。')

    await choose(host.querySelector<HTMLSelectElement>('select.hb-parallel-max')!, '9999')
    render(current)
    expect(textOf(host.querySelector('.hb-feedback'))).toContain('上限改成不限，自动跟订阅名额。')
    expect(parallelUpTo(9999)).toBe('同时派几笔不限，自动跟订阅名额')
    expect(parallelUpTo(6)).toBe('最多同时用 6 个工作会话')
    await choose(host.querySelector<HTMLSelectElement>('select.hb-parallel-max')!, '6')
    render(current)

    await press(host.querySelector<HTMLInputElement>('input.hb-parallel-switch')!)
    expect(send).toHaveBeenLastCalledWith({ kind: 'parallel', enabled: false, max: 6 })
    render(current)
    expect(host.querySelector<HTMLInputElement>('input.hb-parallel-switch')!.checked).toBe(false)
    expect(host.querySelector<HTMLSelectElement>('select.hb-parallel-max')!.disabled).toBe(true)
    expect(textOf(host.querySelector('.hb-feedback'))).toContain('已关闭同时派多笔')
  })

  it('改开关失败：说明原因，并恢复原样', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(view({ parallel: parallel() }), async () => { throw new Error('当前权限不允许此操作') })
    await press(host.querySelector<HTMLInputElement>('input.hb-parallel-switch')!)
    expect(host.querySelector<HTMLInputElement>('input.hb-parallel-switch')!.checked).toBe(true)
    expect(textOf(host.querySelector('.hb-parallel [role="alert"]'))).toBe('没改成：当前权限不允许此操作。')
  })

  it('宿主回的状态和改的不一样，也算没改成并恢复原样', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host } = mount(view({ parallel: parallel() }), async () => view({ parallel: parallel() }))
    await choose(host.querySelector<HTMLSelectElement>('select.hb-parallel-max')!, '2')
    expect(host.querySelector<HTMLSelectElement>('select.hb-parallel-max')!.value).toBe('4')
    expect(textOf(host.querySelector('.hb-parallel [role="alert"]'))).toBe('没改成：DSH 没有确认这次改动。')
  })

  it('订阅名额小于上限时，排队那一行直接说清为什么只跑这么多', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const v = busyView({ parallel: parallel({ effective: 1, running: 1, queued: 3 }) })
    v.jobs = [v.jobs[0]!, ...v.jobs.filter(job => job.state === 'queued').slice(0, 3), v.jobs[v.jobs.length - 1]!]
    const { host } = mount(v)
    expect(textOf(host.querySelector('.hb-queue'))).toContain('订阅名额现在只够同时跑 1 个')
    // 真窗 13:20：1 跑 3 排 1 完成，没有可收起的，不出现空的「收起较早的任务」。
    expect(host.querySelector('.hb-more')).toBeNull()
  })

  it('没发出就停下的任务不标「本会话」（真窗 13:23：关掉开关后撤下的排队任务）', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const v = busyView({ parallel: parallel({ running: 4, queued: 0 }) })
    v.jobs = [...v.jobs.filter(job => job.state === 'running'),
      { id: 'never-sent-01', state: 'cancelled', updatedAt: T0 + 20_000, error: 'NOT_SENT' },
      { id: 'main-done-01', state: 'completed', updatedAt: T0 + 19_000 }]
    const { host } = mount(v)
    const row = (id: string) => [...host.querySelectorAll('li.hb-job')].find(li => li.querySelector('.hb-job-id')?.getAttribute('title') === id)!
    expect(row('never-sent-01').querySelector('.hb-job-place')).toBeNull()
    expect(textOf(row('main-done-01').querySelector('.hb-job-place-name'))).toBe('会话：本会话')
  })

  it('临时配对：开关照样显示，说明不生效；订阅名额小于上限时说清现在最多几个', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host, render } = mount(view({ remembered: false, parallel: parallel({ available: false }) }))
    expect(textOf(host.querySelector('.hb-parallel'))).toContain('只对记住本机、可发单的连接生效。')
    render(view({ parallel: parallel({ effective: 2 }) }))
    expect(textOf(host.querySelector('.hb-parallel'))).toContain('订阅名额有限，现在最多同时 2 个。')
  })

  it('上限选「不限」：菜单和说明都写明跟着订阅名额走；存过的数字不在菜单里也照样显示', () => {
    localStorage.setItem(INTRO_KEY, '1')
    const { host, render } = mount(view({ parallel: parallel({ max: 9999, effective: 11 }) }))
    const menu = () => host.querySelector<HTMLSelectElement>('select.hb-parallel-max')!
    expect(menu().value).toBe('9999')
    expect(menu().selectedOptions[0]!.textContent).toBe('不限（自动跟订阅）')
    expect(textOf(host.querySelector('.hb-parallel'))).toContain('当前不限上限，按订阅名额自动并发（最多 11 个）。')
    render(view({ parallel: parallel({ max: 5, effective: 5 }) }))
    expect(menu().value).toBe('5')
    expect(menu().selectedOptions[0]!.textContent).toBe('5')
  })

  it('升级后第一次打开有一行提示；点「知道了」就收起，下次不再出现', async () => {
    const first = mount(view({ parallel: parallel() }))
    const intro = first.host.querySelector('.hb-intro')!
    expect(textOf(intro)).toContain('T3 可以同时派多笔，会自动新建工作会话。')
    await press(buttonNamed(intro, '知道了'))
    expect(first.host.querySelector('.hb-intro')).toBeNull()
    const second = mount(view({ parallel: parallel() }))
    expect(second.host.querySelector('.hb-intro')).toBeNull()
  })

  it('提示里的「去设置」打开「连接与授权」并把焦点放到开关上', async () => {
    const { host } = mount(view({ parallel: parallel() }))
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { cb(0); return 0 })
    await press(buttonNamed(host.querySelector('.hb-intro')!, '去设置'))
    expect(host.querySelector<HTMLDetailsElement>('details.hb-details')!.open).toBe(true)
    expect(document.activeElement?.classList.contains('hb-parallel-switch')).toBe(true)
  })

  it('工作会话里的任务待核实：标出是哪个会话，主会话忙也能处理，不影响其他在跑的', async () => {
    localStorage.setItem(INTRO_KEY, '1')
    const v = busyView({ busy: true, parallel: parallel({ running: 3, queued: 0 }) })
    v.jobs = v.jobs.filter(job => job.state !== 'queued')
    v.jobs[1] = { ...v.jobs[1]!, state: 'uncertain', needsReview: true }
    const { host } = mount(v, async () => {}, () => true)
    expect(textOf(host.querySelector('.hb-header .hb-chip'))).toContain('1 笔待核实')
    expect(textOf(host.querySelector('.hb-read-note'))).toContain('在 T3 · 第 2 笔')
    const review = visibleJobs(host)[0]!
    expect(textOf(review)).toContain('待核实')
    expect(textOf(review.querySelector('.hb-job-place-name'))).toContain('T3 · 第 2 笔')
    expect(buttonNamed(review, '已停止，继续会话…').disabled).toBe(false)
    const others = visibleJobs(host).slice(1).filter(li => textOf(li).includes('运行中'))
    expect(others).toHaveLength(3)
    for (const li of others) expect(buttonNamed(li, '取消任务').disabled).toBe(false)
  })
})

describe('0.2.19 线上格式 · 面板动作与快照', () => {
  it('parallel 动作只认布尔开关和 0–9999 的整数上限', () => {
    expect(parseAction({ kind: 'parallel', enabled: true, max: 4 })).toEqual({ kind: 'parallel', enabled: true, max: 4 })
    expect(parseAction({ kind: 'parallel', enabled: false, max: 0, extra: 1 })).toEqual({ kind: 'parallel', enabled: false, max: 0 })
    for (const bad of [{ enabled: true, max: 10_000 }, { enabled: true, max: -1 }, { enabled: true, max: 2.5 }, { enabled: 'yes', max: 4 }, { enabled: true }]) {
      expect(() => parseAction({ kind: 'parallel', ...bad })).toThrow(TypeError)
    }
  })

  it('格式不对的并行字段、工作会话和任务落点被丢掉，任务本身保留', () => {
    const parsed = parseView({
      ...view(),
      parallel: { enabled: 'yes', max: 4, running: 0, queued: 0 },
      workers: [{ sessionId: '', title: 'x', state: 'running' }],
      jobs: [{ id: 'a', state: 'running', updatedAt: T0, sessionId: 42, worker: true }],
    }, MAIN)
    expect(parsed.parallel).toBeUndefined()
    expect(parsed.workers).toBeUndefined()
    expect(parsed.jobs).toEqual([{ id: 'a', state: 'running', updatedAt: T0 }])
    const ok = parseView({ ...busyView() }, MAIN)
    expect(ok.parallel).toEqual(parallel({ running: 4, queued: 8 }))
    expect(ok.jobs[0]).toMatchObject({ sessionId: 'w-1', worker: true })
  })
})
