// @vitest-environment jsdom
/** C08 0.2.20 · 清理已完成的 T3 会话: a secondary action beside the task title, only when something can go; it says
 * how many and where DSH keeps them before it asks, and reports the result in one line. */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../../../src/client/BridgePanel.tsx'
import type { WorkerView } from '../../../src/client/remote.ts'
import { T0, enabledLiveView, textOf } from '../first-run/harness.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})
const tick = () => new Promise<void>(r => setTimeout(r, 0))
function mount(v: BridgeView, reply: (a: PanelAction) => BridgeView) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const send = vi.fn(async (a: PanelAction) => reply(a))
  act(() => root.render(<BridgePanel view={v} send={send} close={vi.fn()} />))
  cleanups.push(() => act(() => root.unmount()))
  return { host, send }
}
const button = (host: HTMLElement, name: string) => [...host.querySelectorAll('button')].find(b => textOf(b) === name)
// The states desktop.ts sends (WorkerPanelState); a typo here or there fails the build.
const view = (jobs: BridgeView['jobs'], states: [WorkerView['state'], WorkerView['state']] = ['idle', 'running']) => enabledLiveView({
  connected: true, allowSend: true,
  workers: [{ sessionId: 'w1', title: 'T3 · 整理日志', state: states[0] }, { sessionId: 'w2', title: 'T3 · 跑测试', state: states[1] }],
  jobs } as Partial<BridgeView>)

it('offers cleanup only for finished work sessions, explains, confirms and reports in one line', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  const v = view([
    { id: 'job-a', state: 'completed', updatedAt: T0 - 60_000, sessionId: 'w1', worker: true },
    { id: 'job-b', state: 'running', updatedAt: T0 - 5_000, sessionId: 'w2', worker: true },
  ])
  const { host, send } = mount(v, () => ({ ...v, cleanup: { archived: 1, skipped: { running: 1, queued: 0, review: 0, owner: 0, already: 0, failed: 0 } } }) as BridgeView)
  const open = button(host, '清理已完成的会话')!
  expect(open).toBeTruthy()
  await act(async () => { open.click(); await tick() })
  const ask = host.querySelector('.hb-cleanup')!
  expect(textOf(ask)).toContain('把 1 个已完成的 T3 会话归档收起，不会删除')
  expect(textOf(ask)).toContain('「视图选项」→「仅显示已归档」')
  await act(async () => { button(host, '归档 1 个')!.click(); await tick(); await tick() })
  expect(send).toHaveBeenCalledWith({ kind: 'workers-cleanup' })
  expect(textOf(host)).toContain('已归档 1 个 T3 会话；跳过 1 个：1 个在跑。')
})

it('is not there when nothing can be cleaned', () => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  const v = view([
    { id: 'job-a', state: 'running', updatedAt: T0 - 5_000, sessionId: 'w1', worker: true },
    { id: 'job-b', state: 'uncertain', needsReview: true, updatedAt: T0 - 5_000, sessionId: 'w2', worker: true },
  ], ['running', 'review'])
  const { host } = mount(v, () => v)
  expect(button(host, '清理已完成的会话')).toBeUndefined()
})
