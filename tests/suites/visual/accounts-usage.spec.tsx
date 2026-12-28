// @vitest-environment jsdom
/** C08 0.2.20 · 订阅剩余 with several accounts on one subscription (route.accounts from 0.2.20 Hosts): one line
 * per account by the owner's names; three or more show the least one and how many more; one account as before. */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView } from '../../../src/client/BridgePanel.tsx'
import { T0, enabledLiveView, textOf } from '../first-run/harness.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})
function mount(v: BridgeView) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(<BridgePanel view={v} send={vi.fn(async () => v)} close={vi.fn()} />))
  cleanups.push(() => act(() => root.unmount()))
  return host
}
const go = (used: number) => ({ eligible: true, checkedAt: T0 - 5_000, windows: [
  { key: 'rolling', percent: used, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }] })
const ollama = { eligible: true, checkedAt: T0 - 5_000, includedUsd: 19.8, allowanceUsd: 20 }
const withAccounts = (accounts: unknown[]) => enabledLiveView({ connected: true, allowSend: true,
  route: { simulation: false, protocol: 1, mode: 'auto', lastUsed: 'go-1', meters: { go: go(37), ollama }, accounts } as BridgeView['route'] })
// Account rows use the one-line form (tightest window), so their names sit in the compact line.
const names = (host: HTMLElement) => [...host.querySelectorAll('.hb-usage .hb-meter-name, .hb-usage .hb-meter-compact-name')].map(n => textOf(n))

describe('订阅剩余 · 多个账号', () => {
  it('a used-up account says 额度用完 in its one line, not 0% · 已过期, and shows 1/2 额度用完', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const host = mount(withAccounts([
      { route: 'go', group: 'a', label: 'Go 主号', meter: go(37) },
      { route: 'go', group: 'c', label: 'Go 公司号', meter: go(100) }]))
    const line = [...host.querySelectorAll('.hb-usage .hb-meter-compact')].find(el => textOf(el).includes('Go 公司号'))!
    expect(textOf(line)).toContain('额度用完')
    expect(textOf(line)).not.toMatch(/0%|已过期/)
    expect(textOf(host.querySelector('.hb-usage')!)).toContain('1/2 额度用完')
  })
  it('one line per account, by the owner\'s names, least left first', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const host = mount(withAccounts([
      { route: 'go', group: 'a', label: 'Go 主号', meter: go(37) },
      { route: 'go', group: 'b', label: 'Go 备用号', meter: go(2) },
      { route: 'ollama', group: 'o', label: 'Ollama Cloud', meter: ollama }]))
    expect(names(host).slice(0, 2)).toEqual(['Go 主号', 'Go 备用号'])
  })
  it('three or more: the least one and how many more', () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const host = mount(withAccounts([
      { route: 'go', group: 'a', label: 'Go 主号', meter: go(37) },
      { route: 'go', group: 'b', label: 'Go 备用号', meter: go(2) },
      { route: 'go', group: 'c', label: 'Go 公司号', meter: go(91) }]))
    expect(names(host).slice(0, 2)).toEqual(['Go 公司号', '另 2 个账号'])
  })
})
