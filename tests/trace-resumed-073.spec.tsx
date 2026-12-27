// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { TraceView } from '../src/client/TraceView.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('已收到输出并完成的任务展开后保留等待原因，不再把未发出说成现状', () => {
  const start = Date.UTC(2026, 11, 25, 12)
  for (const { phases, reason } of [
    { phases: ['waiting', 'running'], reason: /会话|用户.*轮/ },
    { phases: ['running', 'waiting'], reason: /线路|额度|限流/ },
  ]) {
    const steps = ['queued', ...phases, 'first-output', 'completed']
      .map((phase, i) => ({ phase, at: start + i * 1_000 }))
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      act(() => root.render(<TraceView compact trace={{ id: 'resumed-073', state: 'completed', steps }} />))
      const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')
      expect(toggle).not.toBeNull()
      act(() => { toggle!.click() })

      const items = [...host.querySelectorAll('[role="region"] li')]
      const rows = items.map(row => row.textContent ?? '')
      const titles = items.map(row => row.querySelector('.hb-trace-row-title')?.textContent ?? '')
      const wait = rows.findIndex(row => reason.test(row) && /等|排队/.test(row))
      const output = titles.findIndex(row => /首个输出|首字|首响/.test(row))
      expect(wait).toBeGreaterThanOrEqual(0)
      expect(output).toBeGreaterThan(wait)
      expect(titles.indexOf('已完成')).toBeGreaterThan(output)

      // 可以说明等待时还没发出，也可以只记录等过什么。
      if (/(?:未|没(?:有)?)发(?:出|送)/.test(rows[wait])) {
        expect.soft(rows[wait], '未发出只能描述过去的等待阶段')
          .toMatch(/当时|那时|此前|曾|等待期间|等[^，。；]*时|这一阶段|后来|随后/)
      }
    } finally {
      act(() => root.unmount())
    }
  }
})
