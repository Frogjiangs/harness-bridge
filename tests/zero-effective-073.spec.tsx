// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { BridgePanel } from '../src/client/BridgePanel.tsx'
import { enabledLiveView, FULL_HOST_NO_FLASH, T0, textOf } from './suites/first-run/harness.tsx'

it.each([9999, 5])('Smart Flash 未加载时保留已存上限 %i，并发提示和排队行都不宣称能跑 1 个', max => {
  const view = enabledLiveView({
    host: FULL_HOST_NO_FLASH, available: false, reason: 'flash-unavailable',
    connected: true, remembered: true, allowSend: true,
    parallel: { enabled: true, available: true, max, effective: 0, running: 0, queued: 2 },
    jobs: [
      { id: 'queued-01', state: 'queued', updatedAt: T0 },
      { id: 'queued-02', state: 'queued', updatedAt: T0 + 1 },
    ],
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    act(() => root.render(<BridgePanel view={view} send={async () => view} close={vi.fn()} />))
    expect(textOf(host)).toContain('Smart Flash 未加载')
    const menu = host.querySelector<HTMLSelectElement>('select[aria-label="最多几个工作会话"]')!
    expect(menu.value).toBe(String(max))
    expect(menu.selectedOptions[0]!.textContent).toContain(max === 9999 ? '不限' : String(max))

    const hint = textOf(host.querySelector('.hb-parallel .hb-hint')!)
    const queue = textOf(host.querySelector('.hb-queue')!)
    expect(queue).toMatch(/排队\s*2\s*笔/)
    expect.soft(hint).not.toMatch(/最多\s*(?:同时)?\s*1\s*个/)
    expect.soft(queue).not.toMatch(/(?:只够同时跑|最多\s*(?:同时)?)\s*1\s*个/)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
