// @vitest-environment jsdom
/** N14 / C04 · 0.2.18: the timeline records both pre-start session-busy waits and post-start line waits,
 * and BridgePanel shows wait lines on queued/running jobs plus pick attribution on first screen and details. */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TraceView, type JobTrace } from '../../../src/client/TraceView.tsx'
import { BridgePanel, type BridgeView } from '../../../src/client/BridgePanel.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const T0 = Date.UTC(2026, 11, 16, 16, 20, 0)
const cleanups: (() => void)[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
})

function expanded(trace: JobTrace): string[] {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(<TraceView trace={trace} />))
  cleanups.push(() => act(() => root.unmount()))
  const toggle = host.querySelector('button.hb-trace-toggle')
  if (!(toggle instanceof HTMLButtonElement)) throw new Error('未找到时间线折叠按钮')
  act(() => { toggle.click() })
  return [...host.querySelectorAll('li')].map(li => (li.textContent ?? '').replace(/\s+/g, ' ').trim())
}

it('shows 等线路 between 开始执行 and 首个输出 when the journal recorded a wait', () => {
  const rows = expanded({ id: 'c04-wait', state: 'running', steps: [
    { phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 400 }, { phase: 'waiting', at: T0 + 600 },
    { phase: 'first-output', at: T0 + 900 }] })
  const at = (title: string) => rows.findIndex(row => row.includes(title))
  expect(at('等线路')).toBeGreaterThan(at('开始执行'))
  expect(at('首个输出')).toBeGreaterThan(at('等线路'))
  expect(rows[at('等线路')]).toContain('不算卡住')
})

it('ends at 等线路 while the wait is still on', () => {
  const rows = expanded({ id: 'c04-waiting', state: 'running', steps: [
    { phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 400 }, { phase: 'waiting', at: T0 + 600 }] })
  expect(rows).toHaveLength(3)
  expect(rows[1]).toContain('开始执行')
  expect(rows[2]).toContain('等线路')
  expect(rows[2]).toContain('不算卡住')
})

it('shows 等会话空闲 between 排队 and 开始执行 when waiting for a busy session before start', () => {
  const waiting = [{ phase: 'queued', at: T0 }, { phase: 'waiting', at: T0 + 100 }] as const
  expect(expanded({ id: 'c04-busy-now', state: 'queued', steps: [...waiting] }).at(-1)).toContain('等会话空闲')

  const rows = expanded({ id: 'c04-busy', state: 'running', steps: [...waiting, { phase: 'running', at: T0 + 900 }] })
  const at = (title: string) => rows.findIndex(row => row.includes(title))
  expect(at('等会话空闲')).toBeGreaterThan(at('排队'))
  expect(at('开始执行')).toBeGreaterThan(at('等会话空闲'))
  expect(rows[at('等会话空闲')]).toContain('在等用户当前这一轮结束')
  expect(rows[at('等会话空闲')]).toContain('不算卡住')
  expect(rows.some(row => row.includes('等线路'))).toBe(false)
})

it('shows no such step for a job that never waited (as before)', () => {
  const rows = expanded({ id: 'c04-plain', state: 'completed', steps: [
    { phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 250 }, { phase: 'first-output', at: T0 + 1100 },
    { phase: 'completed', at: T0 + 1806 }] })
  expect(rows.some(row => row.includes('等线路') || row.includes('等会话空闲'))).toBe(false)
})

it('renders both running line-wait and queued session_busy wait lines plus pick attribution in BridgePanel', () => {
  vi.useFakeTimers({ now: T0 + 12_400, toFake: ['Date'] })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const view: BridgeView = {
    simulation: false,
    sessionId: 'sess-c04',
    available: true,
    busy: false,
    provider: 'smart-flash-live',
    model: 'flash-1214',
    enabled: true,
    alias: 'c04-link',
    connected: true,
    allowSend: true,
    host: { bridgeVersion: '0.2.18', flashAvailable: true, capabilities: [] },
    route: {
      simulation: false,
      protocol: 1,
      mode: 'ollama',
      lastUsed: 'ollama-1',
      picked: { by: 't3', at: T0 },
      meters: { ollama: { eligible: true, checkedAt: T0, includedUsd: 10, allowanceUsd: 20 } },
    } as BridgeView['route'],
    jobs: [{
      id: 'job-wait-1',
      state: 'running',
      updatedAt: T0 + 1_000,
      waiting: { reason: 'capacity', route: 'ollama', since: T0, until: T0 + 120_000 },
      trace: { id: 'job-wait-1', state: 'running', steps: [
        { phase: 'queued', at: T0 - 500 }, { phase: 'running', at: T0 }, { phase: 'waiting', at: T0 }] },
    }, {
      id: 'job-busy-2',
      state: 'queued',
      updatedAt: T0,
      waiting: { reason: 'session_busy', since: T0, until: T0 + 600_000 },
      trace: { id: 'job-busy-2', state: 'queued', steps: [
        { phase: 'queued', at: T0 - 100 }, { phase: 'waiting', at: T0 }] },
    }],
  }
  act(() => root.render(<BridgePanel view={view} send={async () => view} close={() => {}} />))
  cleanups.push(() => act(() => root.unmount()))
  const waitEls = [...host.querySelectorAll('[data-hb="job-wait"]')].map(el => el.textContent)
  expect(waitEls).toEqual([
    '等 Ollama 空出名额 · 已等 12 秒',
    '在等用户当前这一轮结束 · 已等 12 秒',
  ])
  const pickedEl = host.querySelector('[data-hb="route-picked"]')
  const hm = new Date(T0).toTimeString().slice(0, 5)
  expect(pickedEl?.textContent).toBe(`T3 在 ${hm} 改为只用 Ollama`)
})
