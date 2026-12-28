// @vitest-environment jsdom
import { act, Profiler } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { LOCALE_STORAGE_KEY, resetUiLocaleForTest } from '../src/client/i18n.ts'
import * as jobs from '../src/client/panel-jobs.ts'
import * as traces from '../src/client/trace-model.ts'
import {
  T0, completedTrace, dispatchKey, enabledLiveView, liveView, mountRealDock, openManage, press, settleMicrotasks,
} from './suites/first-run/harness.tsx'

beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => {
  resetUiLocaleForTest()
  localStorage.removeItem(LOCALE_STORAGE_KEY)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    await settleMicrotasks()
  })
}

async function mount(view: jobs.BridgeView) {
  // Simulate independent host replies, including fresh task and trace objects on every poll.
  const host = await mountRealDock({ respond: async () => ({ ok: true, value: structuredClone(view) }) })
  onTestFinished(() => host.dispose())
  const dock = host.registrations.find(r => r.def.name === 'conversation.input.right')!
  const listeners = new Set<() => void>()
  const subscribe = (fn: () => void) => {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }
  const catalog = { title: 'Main A', total: 1 }
  const titleId = view.workerOf?.mainSessionId ?? view.remember?.grant?.sessionId
  const commits = vi.fn()
  const subagentsOf = vi.fn(() => ({ total: catalog.total, running: 0 }))
  await act(async () => {
    host.root.render(<Profiler id="dock" onRender={commits}>
      <dock.Component {...dock.def.inject(view.sessionId)} subscribeSessions={subscribe}
        sessionTitle={(id: string) => id === titleId ? catalog.title : undefined} subagentsOf={subagentsOf} />
    </Profiler>)
  })
  await host.openModal()
  const dialog = host.dialog()
  const button = (selector: string) => dialog.querySelector<HTMLButtonElement>(selector)!
  const notify = () => act(() => { for (const fn of listeners) fn() })
  commits.mockClear()
  return { host, dialog, button, listeners, notify, catalog, commits, subagentsOf }
}

it('builds only four visible histories on open and each poll, and mounts the latest details on demand', async () => {
  const build = vi.spyOn(traces, 'buildTraceModel')
  const view = enabledLiveView({ jobs: Array.from({ length: 20 }, (_, i) => ({
    id: `SF-${i}`, state: 'completed', updatedAt: T0 - i, trace: completedTrace(`SF-${i}`, T0 - 5000),
  })) })
  const { host, dialog, button } = await mount(view)
  const initial = build.mock.calls.length
  build.mockClear()
  view.jobs[19]!.trace!.endpoint = 'latest'
  await advance(2000)
  expect(host.calls).toHaveLength(2)
  expect([initial, build.mock.calls.length]).toEqual([4, 4])
  expect(dialog.querySelectorAll('li.hb-job[hidden]')).toHaveLength(16)
  await press(button('[data-hb="lang-toggle"]'))
  build.mockClear()
  await press(button('.hb-more'))
  expect(build).toHaveBeenCalledTimes(16)
  const toggle = button('[aria-label="Task SF-19 details"]')
  expect(toggle.closest('.hb-trace')?.textContent).toContain('latest')
  await press(toggle)
  await press(button('[data-hb="lang-toggle"]'))
  expect(toggle.getAttribute('aria-label')).toBe('任务 SF-19 详情')
  await advance(2000)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(document.getElementById(toggle.getAttribute('aria-controls')!)?.getAttribute('role')).toBe('region')
  await dispatchKey(toggle, 'Escape')
  expect(document.activeElement).toBe(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
})

it('skips folded queue timelines and badge lookups until the queue is opened', async () => {
  const build = vi.spyOn(traces, 'buildTraceModel')
  const { dialog, button, subagentsOf } = await mount(enabledLiveView({
    parallel: { enabled: true, max: 2, running: 2, queued: 2 },
    jobs: ['q1', 'q2'].map(id => ({
      id, state: 'queued', updatedAt: T0, trace: { id, state: 'queued', steps: [{ phase: 'queued', at: T0 }] },
    })),
  }))
  await advance(2000)
  expect(dialog.querySelectorAll('li.hb-job[hidden]')).toHaveLength(2)
  expect(build).toHaveBeenCalledTimes(0)
  expect(subagentsOf).not.toHaveBeenCalled()
  await press(button('.hb-queue-toggle'))
  expect(build).toHaveBeenCalledTimes(2)
  expect(dialog.querySelectorAll('[data-hb="job-subagents"]')).toHaveLength(2)
})

it('ignores idle catalog events and subscribes only while jobs are active', async () => {
  const view = enabledLiveView()
  const { listeners, commits, notify } = await mount(view)
  notify()
  notify()
  await advance(250)
  expect(commits).toHaveBeenCalledTimes(0)
  expect(listeners.size).toBe(0)
  view.jobs = [{ id: 'active', state: 'running', updatedAt: T0 }]
  await advance(1750)
  expect(listeners.size).toBe(1)
  view.jobs[0]!.state = 'completed'
  await advance(2000)
  expect(listeners.size).toBe(0)
})

it('skips unchanged active rows, preserving the 250 ms trailing badge and live wait seconds', async () => {
  const row = vi.spyOn(jobs, 'jobMeta')
  const { notify, catalog, dialog, host } = await mount(enabledLiveView({
    jobs: [{ id: 'active', state: 'running', updatedAt: T0, waiting: { reason: 'capacity', since: T0 - 2000 } }],
  }))
  const count = () => dialog.querySelector('[data-hb="job-subagents"]')?.textContent
  expect(count()).toBe('子智能体 1')
  row.mockClear()
  notify()
  expect(row).toHaveBeenCalledTimes(0)
  catalog.total = 2
  notify()
  await advance(249)
  expect(count()).toBe('子智能体 1')
  await advance(1)
  expect(count()).toBe('子智能体 2')
  expect(row).toHaveBeenCalledTimes(1)
  await advance(750)
  notify()
  expect(dialog.querySelector('[data-hb="job-wait"]')?.textContent).toContain('已等 3 秒')
  expect(host.calls).toHaveLength(1)
})

it.each(['worker', 'other grant', 'current grant'])('keeps the %s fallback title live without unrelated commits', async kind => {
  const current = kind === 'current grant'
  const view = current ? enabledLiveView() : liveView()
  if (kind === 'worker') view.workerOf = { mainSessionId: 'main', state: 'idle' }
  else view.remember = {
    hasCompletedJob: true, eligible: true, needsRememberedArg: false,
    grant: { sessionId: current ? view.sessionId : 'main', isCurrentSession: current, write: true },
  }
  const { dialog, catalog, commits, notify, listeners } = await mount(view)
  if (current) await openManage(dialog)
  expect(dialog.textContent).toContain('Main A')
  commits.mockClear()
  notify()
  expect(commits).toHaveBeenCalledTimes(0)
  catalog.title = 'Main B'
  notify()
  expect(dialog.textContent).toContain('Main B')
  await dispatchKey(dialog, 'Escape')
  expect(listeners.size).toBe(0)
})

it.each(['other grant', 'current grant'])('updates an active %s fallback title via leading and trailing ticks', async kind => {
  const current = kind === 'current grant'
  const view = enabledLiveView({ jobs: [{ id: 'active', state: 'running', updatedAt: T0 }] })
  view.remember = {
    hasCompletedJob: true, eligible: true, needsRememberedArg: false,
    grant: { sessionId: current ? view.sessionId : 'main', isCurrentSession: current, write: true },
  }
  const { dialog, catalog, notify, listeners } = await mount(view)
  expect(listeners.size).toBe(1)
  await openManage(dialog)
  expect(dialog.textContent).toContain('Main A')
  catalog.title = 'Main B'
  notify()
  expect(dialog.textContent).toContain('Main B')
  catalog.title = 'Main C'
  notify()
  await advance(249)
  expect(dialog.textContent).toContain('Main B')
  await advance(1)
  expect(dialog.textContent).toContain('Main C')
  await dispatchKey(dialog, 'Escape')
  expect(listeners.size).toBe(0)
})
