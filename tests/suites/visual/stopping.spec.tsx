// @vitest-environment jsdom
/** C08 0.2.20 · a cancelled task the runtime has not confirmed stopped reads 「正在停」, in its row and in the
 * header's load line, never as still running or stuck. */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView } from '../../../src/client/BridgePanel.tsx'
import { T0, enabledLiveView, textOf } from '../first-run/harness.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); document.body.replaceChildren(); vi.restoreAllMocks() })

it('says 正在停 for a task asked to stop, and counts it in the header', () => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  const v = enabledLiveView({ connected: true, allowSend: true,
    parallel: { enabled: true, max: 4, running: 2, queued: 0, stopping: 1 },
    jobs: [
      { id: 'job-stop-0001', state: 'running', updatedAt: T0 - 3_000, stopping: true },
      { id: 'job-run-0002', state: 'running', updatedAt: T0 - 5_000 },
    ] } as Partial<BridgeView>)
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(<BridgePanel view={v} send={vi.fn(async () => v)} close={vi.fn()} />))
  cleanups.push(() => act(() => root.unmount()))
  const rows = [...host.querySelectorAll('.hb-job')]
  expect(textOf(rows.find(r => textOf(r).includes('job-stop'))!)).toContain('正在停')
  expect(textOf(rows.find(r => textOf(r).includes('job-run-'))!)).toContain('运行中')
  expect(textOf(host.querySelector('.hb-header')!)).toContain('正在停 1')
})
