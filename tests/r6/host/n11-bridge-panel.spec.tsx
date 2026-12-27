// @vitest-environment jsdom
/** N11 · BridgePanel renders >2 routes clearly and displays quota-unknown text with ZERO fake progress bars. */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../../../src/client/BridgePanel.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function mount(view: BridgeView) {
  const send = vi.fn(async (_a: PanelAction) => view)
  const close = vi.fn()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(<BridgePanel view={view} send={send} close={close} />))
  cleanups.push(() => act(() => root.unmount()))
  return { host, send, close }
}

describe('N11 · BridgePanel multi-route & quotaUnknown rendering', () => {
  it('renders 3rd & 4th routes clearly and shows 「额度查不到，按实际返回判断」 with no fake bar', () => {
    const now = Date.UTC(2026, 11, 16, 12, 0, 0)
    const { host } = mount({
      sessionId: 'sess-n11-panel',
      simulation: false,
      available: true,
      busy: false,
      provider: 'smart-flash-live',
      model: 'flash-1214',
      enabled: true,
      alias: 'dsh-0123456789abcdef01234567',
      connected: true,
      allowSend: true,
      jobs: [],
      route: {
        simulation: false,
        mode: 'auto',
        active: 'qwen-1',
        meters: {
          go: {
            eligible: true, checkedAt: now - 5_000,
            windows: [{ key: 'rolling', percent: 25, resetsAt: new Date(now + 3_600_000).toISOString(), status: 'ok' }],
          },
          ollama: { eligible: true, checkedAt: now - 5_000, includedUsd: 16, allowanceUsd: 20 },
          'qwen-token-plan-cn': { eligible: true, checkedAt: now - 5_000, quotaUnknown: true },
          'acme-sub': { eligible: true, checkedAt: now - 5_000, quotaUnknown: true },
        },
      },
    })

    const text = (host.textContent ?? '').replace(/\s+/g, ' ')
    expect(text).toContain('OpenCode Go')
    expect(text).toContain('Ollama Cloud')
    expect(text).toContain('Qwen Token Plan CN')
    expect(text).toContain('acme-sub')
    expect(text).toContain('可用 · 额度查不到')
    expect(text).not.toContain('未返回额度明细')

    // Go (1 window bar) + Ollama (1 bar) = 2 bars total; Qwen & Acme MUST draw ZERO fake bars!
    const bars = host.querySelectorAll('.hb-bar')
    expect(bars.length).toBe(2)
  })
})
