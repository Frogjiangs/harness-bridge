// @vitest-environment jsdom
/** 0.2.21 真窗抓到：多账号的一行式里，限流、密钥失效这类状态被「几点重置」盖掉，看着像正常。 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView } from '../../../src/client/BridgePanel.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const T0 = Date.UTC(2026, 11, 16, 15, 0, 0)
const cleanups: (() => void)[] = []
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); document.body.replaceChildren(); vi.restoreAllMocks() })

const windows = (status: string, percent = 35) => [{ key: 'rolling', percent, status, resetsAt: new Date(T0 + 15 * 60_000).toISOString() }]
const account = (label: string, meter: Record<string, unknown>) =>
  ({ route: 'go', group: label, label, limit: 2, limitSource: 'default', inFlight: 0, usable: true, meter: { checkedAt: T0 - 1_000, ...meter } })

function rows(accounts: unknown[]) {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  const view = {
    sessionId: 'main', simulation: false, available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214',
    enabled: true, alias: 'dsh-0123456789abcdef01234567', connected: true, allowSend: true, remembered: true, jobs: [],
    host: { bridgeVersion: '0.2.21', flashAvailable: true, capabilities: [] },
    route: { simulation: false, protocol: 1, mode: 'auto', accounts,
      meters: { go: { eligible: true, checkedAt: T0 - 1_000, windows: windows('ok') }, ollama: { eligible: true, checkedAt: T0 - 1_000, includedUsd: 40, allowanceUsd: 50 } } },
  } as unknown as BridgeView
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(<BridgePanel view={view} send={async () => view} close={() => {}} />))
  cleanups.push(() => act(() => root.unmount()))
  return [...host.querySelectorAll<HTMLElement>('.hb-meter-compact-text')]
}
const text = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()

it('账号限流：那一行写「限流中」和还要多久，橙色；正常的账号照旧写几点重置', () => {
  const [a, b] = rows([account('主号', { eligible: false, windows: windows('rate-limited') }), account('备用号', { eligible: true, windows: windows('ok', 10) })])
  expect(text(a!)).toContain('限流中')
  expect(a!.querySelector('.hb-tone--warn')?.textContent).toContain('限流中')
  expect(text(b!)).toContain('重置')
  expect(text(b!)).not.toContain('限流中')
})

it('账号密钥无效但还留着旧读数：那一行写「密钥无效」，红色，不写成正常', () => {
  const [a] = rows([account('主号', { eligible: false, reason: 'HTTP_401', windows: windows('ok') }), account('备用号', { eligible: true, windows: windows('ok', 10) })])
  expect(text(a!)).toContain('密钥无效')
  expect(a!.querySelector('.hb-tone--err')?.textContent).toContain('密钥无效')
})
