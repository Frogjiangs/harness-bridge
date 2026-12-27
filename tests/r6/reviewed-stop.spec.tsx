// @vitest-environment jsdom
// 本人已在面板核对「已停止」的任务：写「已确认停止」、结果仍不明、不会自动重发，仍能去对话查看，不再写「待核实」。
// 只认主机明说的 reviewed:true；旧主机不带这个字段，照旧待核实。标题相同的任务，用提交的日期和时间分清。
import type { Context } from '@deepseek-ai/cordis'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../../src/client/BridgePanel.tsx'
import { parseView } from '../../src/client/remote.ts'
import { createDesktopHost, type DesktopPort } from '../../src/desktop.ts'
import { Runner } from '../../src/runner.ts'
import { JobStore } from '../../src/store.ts'

// 面板的网关登记要整套 DSH；这里只看主机算出来的那份状态。
vi.mock('../../src/desktop-remote.ts', () => ({ registerRemote: () => {} }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Job = BridgeView['jobs'][number]
/** 按本地时间写，换时区跑也一样。 */
const at = (day: number, h: number, m: number, s: number) => new Date(2026, 11, day, h, m, s).getTime()
const ENDED = at(25, 14, 3, 22)
const SAME = 'T3 · 登录页核对'

const view = (jobs: Job[], over: Partial<BridgeView> = {}): BridgeView => ({
  sessionId: 'main-sess', simulation: false, available: true, busy: false,
  provider: 'smart-flash-live', model: 'flash-1214', enabled: true, alias: 'dsh-0123456789abcdef01234567',
  connected: true, allowSend: true, remembered: true,
  host: { bridgeVersion: '0.6.2', flashAvailable: true, capabilities: [] },
  workers: [{ sessionId: 'w-1', title: SAME, state: 'idle' }, { sessionId: 'w-2', title: SAME, state: 'idle' }],
  jobs, ...over,
})
/** 结果不明、已不挡会话的一笔；主机有没有说「本人核对过」由各题自己加。 */
const unsure = (over: Partial<Job> = {}): Job => ({
  id: 'aaaa1111-0001', state: 'uncertain', needsReview: false, error: 'PREVIOUS_OWNER_LOST',
  updatedAt: ENDED, startedAt: at(24, 9, 5, 7), sessionId: 'w-1', worker: true, ...over,
})

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  document.body.replaceChildren()
  localStorage.clear()
  vi.restoreAllMocks()
})

function mount(initial: BridgeView) {
  let current = initial
  const send = vi.fn(async (_: PanelAction) => current)
  const close = vi.fn(), openSession = vi.fn((_: string) => true)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (v: BridgeView) => {
    current = v
    act(() => root.render(<BridgePanel view={v} send={send} close={close} openSession={openSession} />))
  }
  render(initial)
  cleanups.push(() => act(() => root.unmount()))
  return { host, send, close, openSession, render }
}

const tick = () => new Promise<void>(r => setTimeout(r, 0))
const textOf = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
const named = (scope: ParentNode, name: string) => [...scope.querySelectorAll('button')]
  .find(b => textOf(b) === name || b.getAttribute('aria-label') === name)
const press = (el: HTMLElement | undefined) => act(async () => { el!.click(); await tick() })
function rowOf(scope: ParentNode, id: string): HTMLElement {
  const row = [...scope.querySelectorAll<HTMLElement>('li.hb-job')].find(li => li.querySelector(`[title="${id}"]`))
  if (!row) throw new Error(`没有任务 ${id}`)
  return row
}
const chipOf = (row: HTMLElement) => row.querySelector('.hb-job-head > .hb-chip')!
/** 「批量核实…」打开的「核实会话」区，和其中「本次解除」名单逐行的文字（一行一个会话，按显示顺序）。 */
function releaseList(host: ParentNode) {
  const group = host.querySelector<HTMLElement>('[role="group"][aria-label="核实会话"]')
  expect(group, '没有「核实会话」区').not.toBeNull()
  const list = group!.querySelector('ul[role="list"][aria-label="本次解除"]')
  expect(list, '「核实会话」里没有「本次解除」名单').not.toBeNull()
  const lines = [...list!.children].map(li => {
    expect(li.tagName, '名单里每个会话一个 li').toBe('LI')
    return textOf(li)
  })
  return { group: group!, lines }
}
/** 一行只写这几样、按这个顺序；它们前后和中间只许有空白和标点，多出任何字都不行。 */
const GAP = /^[\s()（），,、·:：–—-]*$/u
function expectLine(line: string, parts: readonly string[]) {
  let rest = line
  for (const part of parts) {
    const at = rest.indexOf(part)
    expect(at, `「${line}」缺「${part}」或顺序不对`).toBeGreaterThanOrEqual(0)
    expect(rest.slice(0, at), `「${line}」在「${part}」前多了内容`).toMatch(GAP)
    rest = rest.slice(at + part.length)
  }
  expect(rest, `「${line}」末尾多了内容`).toMatch(GAP)
}
async function openBatch(host: ParentNode) {
  const entry = named(host, '批量核实…')
  expect(entry, '没有「批量核实…」入口').toBeDefined()
  await press(entry)
}

describe('已核对停止的任务', () => {
  it.each(['PREVIOUS_OWNER_LOST', 'UPSTREAM_TIMEOUT', 'CANCEL_NOT_CONFIRMED', undefined])(
    '原因 %s：写已确认停止、结果仍不明、不会自动重发，能去对话查看，没有「待核实」', async error => {
      const { host, close, openSession } = mount(view([unsure({ reviewed: true, error })]))
      const row = rowOf(host, 'aaaa1111-0001')
      expect(textOf(chipOf(row))).toBe('已确认停止')
      expect(chipOf(row).className).toContain('hb-tone--muted')
      expect(textOf(row)).toContain('结果仍不明，不会自动重发')
      expect(textOf(row)).not.toMatch(/待核实|没有得到确认|看它停了没有/)
      expect(textOf(host.querySelector('.hb-header'))).not.toContain('等你处理')
      expect(named(row, '已停止，继续会话…')).toBeUndefined()
      await press(named(row, '去对话查看'))
      expect(openSession).toHaveBeenCalledWith('w-1')
      expect(close).toHaveBeenCalled()
    })

  it('几笔都核对过：每一行都说明结果仍不明，不只第一行', () => {
    const { host } = mount(view([unsure({ reviewed: true }), unsure({ id: 'bbbb2222-0002', reviewed: true, sessionId: 'w-2' })]))
    for (const id of ['aaaa1111-0001', 'bbbb2222-0002']) expect(textOf(rowOf(host, id))).toContain('结果仍不明')
  })

  it('上一行核对过，不会让下面没核对的同因任务少说原因', () => {
    const { host } = mount(view([unsure({ reviewed: true }), unsure({ id: 'bbbb2222-0002', sessionId: 'w-2' })]))
    const row = rowOf(host, 'bbbb2222-0002')
    expect(textOf(chipOf(row))).toBe('待核实')
    expect(textOf(row)).toContain('DSH 中途退出过')
  })

  it('在面板点过取消、后来核对了停止：不再留着「待核实：无法确认取消」', async () => {
    const running = unsure({ state: 'running', error: undefined })
    const { host, render, send } = mount(view([running]))
    await press(named(rowOf(host, running.id), '取消任务'))
    await press(named(rowOf(host, running.id), '确认取消'))
    expect(send).toHaveBeenCalledWith({ kind: 'cancel', id: running.id })
    render(view([unsure({ error: 'CANCEL_NOT_CONFIRMED' })]))
    expect(textOf(rowOf(host, running.id))).toContain('无法确认取消是否生效')
    render(view([unsure({ error: 'CANCEL_NOT_CONFIRMED', reviewed: true })]))
    expect(textOf(rowOf(host, running.id))).not.toMatch(/待核实|无法确认取消/)
  })

  it('查找按行上写的字：「已确认停止」找得到，「待核实」不会找出它', async () => {
    const done = [1, 2, 3, 4].map(n => ({ id: `done-${n}`, state: 'completed', updatedAt: ENDED - n }))
    const { host } = mount(view([unsure({ reviewed: true, error: 'UPSTREAM_TIMEOUT' }), ...done]))
    await press(named(host, '查找任务'))
    const input = host.querySelector<HTMLInputElement>('.hb-find input')!
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    type('已确认停止')
    expect(textOf(host.querySelector('.hb-find'))).toContain('匹配 1 条')
    type('待核实')
    expect(textOf(host.querySelector('.hb-find'))).toContain('里没有')
  })
})

describe('没有主机明说，就不算核对过', () => {
  it('旧主机只说不挡会话了（没有 reviewed）：照旧待核实', () => {
    const { host } = mount(view([unsure({ error: undefined })]))
    const row = rowOf(host, 'aaaa1111-0001')
    expect(textOf(chipOf(row))).toBe('待核实')
    expect(chipOf(row).className).toContain('hb-tone--warn')
    expect(textOf(row)).toContain('先到对话里看它停了没有，不要重发')
    expect(textOf(row)).not.toContain('已确认停止')
  })

  it('还挡着会话的一笔：即使带了 reviewed，也照旧待核实并能确认', () => {
    const { host } = mount(view([unsure({ needsReview: true, reviewed: true })]))
    const row = rowOf(host, 'aaaa1111-0001')
    expect(textOf(chipOf(row))).toBe('待核实')
    expect(named(row, '已停止，继续会话…')).toBeDefined()
    expect(textOf(host.querySelector('.hb-header .hb-chip'))).toContain('1 笔待核实')
  })

  it('解析：好的原样收下；reviewed 只认结果不明任务上的 true，坏的提交时间丢掉，任务都保留', () => {
    const good = view([unsure({ reviewed: true })])
    expect(parseView(good, 'main-sess')).toBe(good)
    const parsed = (over: Record<string, unknown>) =>
      parseView({ ...good, jobs: [{ ...unsure(), ...over }] }, 'main-sess').jobs[0]!
    for (const reviewed of ['yes', 1, false, null]) expect(parsed({ reviewed }), String(reviewed)).toEqual(unsure())
    expect(parsed({ reviewed: true, state: 'completed' })).toEqual(unsure({ state: 'completed' }))
    const { startedAt: _, ...rest } = unsure()
    for (const startedAt of ['12/24', Number.NaN, 0, -1, 1e300, null]) expect(parsed({ startedAt }), String(startedAt)).toEqual(rest)
  })
})

describe('标题相同也分得清', () => {
  const pair = () => [
    unsure({ needsReview: true }),
    unsure({ id: 'bbbb2222-0002', needsReview: true, sessionId: 'w-2', startedAt: at(25, 13, 40, 2) }),
  ]

  it('待核实的每一行都写提交的日期和时间，放在会换行的说明里，不挤行首', () => {
    const { host } = mount(view(pair()))
    for (const [id, when] of [['aaaa1111-0001', '12/24 09:05:07 提交'], ['bbbb2222-0002', '12/25 13:40:02 提交']] as const) {
      const row = rowOf(host, id)
      expect(textOf(row.querySelector('.hb-job-place-name'))).toContain(SAME)
      expect(textOf(row.querySelector('.hb-job-next'))).toContain(when)
      expect(textOf(row.querySelector('.hb-job-head'))).not.toContain('提交')
    }
  })

  it('批量核实里同名的两笔各占一行，各带自己的提交时间和任务号', async () => {
    const { host } = mount(view(pair()))
    await openBatch(host)
    const { group, lines } = releaseList(host)
    expect(lines).toHaveLength(2)
    expectLine(lines[0]!, [SAME, '12/24 09:05:07 提交', 'aaaa1111'])
    expectLine(lines[1]!, [SAME, '12/25 13:40:02 提交', 'bbbb2222'])
    expect(named(group, '解除 2 个会话的暂停')).toBeDefined()
  })

  it('旧主机没给提交时间：不写，批量核实照旧用任务号', async () => {
    const { host } = mount(view(pair().map(({ startedAt: _, ...job }) => job)))
    expect(textOf(rowOf(host, 'aaaa1111-0001'))).not.toContain('提交')
    await openBatch(host)
    const { group, lines } = releaseList(host)
    expect(lines).toHaveLength(2)
    expectLine(lines[0]!, [SAME, 'aaaa1111'])
    expectLine(lines[1]!, [SAME, 'bbbb2222'])
    for (const line of lines) expect(line, '缺时间不许补一个').not.toMatch(/提交|\d{1,2}\/\d{1,2}|\d{1,2}:\d{2}/)
    expect(named(group, '解除 2 个会话的暂停')).toBeDefined()
  })
})

it('主机 → 面板：runner 说核对过才带 reviewed，提交时间取登记时刻，画面随之改口', async () => {
  // Exercise the actual receipt on the first job. Only the second gets a malformed flag.
  const told = new Map<string, unknown>()
  for (const name of ['list', 'listOpen'] as const) {
    const real = Runner.prototype[name] as (this: Runner, ...args: unknown[]) => { id: string }[]
    vi.spyOn(Runner.prototype, name).mockImplementation(function (this: Runner, ...args: unknown[]) {
      return real.apply(this, args).map(job => told.has(job.id) ? { ...job, reviewed: told.get(job.id) } : job)
    } as never)
  }
  const store = new JobStore(':memory:'), scope = 'desktop:main-sess'
  const lost = (key: string) => {
    const { id } = store.create(scope, key, 'fp').job
    store.transition(scope, id, ['queued'], 'running', { sessionId: 'main-sess' })
    store.transition(scope, id, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' })
    return id
  }
  const first = lost('first'), second = lost('second')
  const port: DesktopPort = {
    live: false, scope: 'desktop:', route: async () => ({}), snapshot: async () => undefined,
    agent: {
      inspect: () => ({ available: true, busy: false, provider: 'smart-flash', model: 'flash-1214' }),
      run: async () => { throw Error('NO_SEND_EXPECTED') },
    },
  }
  const ctx = {
    on: () => () => {}, effect: () => {}, get: () => undefined, sessions: { get: () => undefined }, logger: { warn: () => {} },
  } as unknown as Context
  const desktop = createDesktopHost(ctx, port, store)
  cleanups.push(() => store.close(), () => desktop.close())
  const panel = async (action: PanelAction) => parseView(await desktop.control('main-sess', action), 'main-sess')
  const jobOf = (v: BridgeView, id: string) => v.jobs.find(job => job.id === id)!

  const before = await panel({ kind: 'enable', alias: 'qa' })
  expect(jobOf(before, first)).toMatchObject({ state: 'uncertain', needsReview: true, startedAt: store.get(scope, first)!.startedAt })
  for (const id of [first, second]) expect(jobOf(before, id)).not.toHaveProperty('reviewed')

  told.set(second, 'yes')
  const after = await panel({ kind: 'reconcile', id: first })
  expect(jobOf(after, first)).toMatchObject({ state: 'uncertain', needsReview: false, reviewed: true })
  expect(jobOf(after, second)).toMatchObject({ state: 'uncertain', needsReview: true })
  expect(jobOf(after, second)).not.toHaveProperty('reviewed')

  const { host } = mount(after)
  expect(textOf(chipOf(rowOf(host, first)))).toBe('已确认停止')
  expect(textOf(chipOf(rowOf(host, second)))).toBe('待核实')
})
