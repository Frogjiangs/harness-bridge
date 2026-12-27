// @vitest-environment jsdom
/** C08 0.2.17 · the panel says nothing where there is nothing to say, draws DSH line icons instead of text
 * glyphs, and before enabling gives the reason as plain text instead of a red alarm. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView } from '../../../src/client/BridgePanel.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const view = (over: Partial<BridgeView> = {}): BridgeView => ({
  sessionId: 'mock-session-a', available: true, busy: false, model: 'flash-1214', provider: 'smart-flash',
  enabled: false, alias: '', connected: false, allowSend: false, jobs: [], ...over,
})
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
})
function mount(v: BridgeView) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(<BridgePanel view={v} send={vi.fn(async () => v)} close={vi.fn()} />))
  cleanups.push(() => act(() => root.unmount()))
  return host
}
const textOf = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ')

describe('C08 · quiet panel', () => {
  it('drops the filler sentence and collapses the strip when nothing needs the owner', () => {
    const host = mount(view())
    expect(textOf(host)).not.toContain('没有要你处理的事')
    expect(host.querySelector('.hb-flash')?.classList.contains('hb-flash--quiet')).toBe(true)
    // The live regions stay for screen readers.
    expect(host.querySelector('.hb-read-error[aria-live="assertive"]')).not.toBeNull()
  })

  it('keeps the strip for something to act on', () => {
    const host = mount(view({ enabled: true, alias: 'dsh-0123456789abcdef01234567', connected: true,
      jobs: [{ id: 'job-1', state: 'uncertain', needsReview: true, updatedAt: Date.now() }] }))
    expect(host.querySelector('.hb-flash')?.classList.contains('hb-flash--quiet')).toBe(false)
    expect(textOf(host.querySelector('.hb-header .hb-chip')!)).toContain('1 笔待核实')
    expect(textOf(host.querySelector('.hb-read-note')!)).toContain('去对话查看')
  })

  it('draws refresh and close as line icons, never as text glyphs', () => {
    const host = mount(view())
    for (const sel of ['.hb-refresh', '.hb-close']) {
      const btn = host.querySelector(sel)!
      expect(btn.querySelector('svg.hb-icon')).not.toBeNull()
      expect(btn.textContent?.trim()).toBe('')
    }
    expect(host.querySelector('.hb-refresh')?.getAttribute('aria-label')).toBe('刷新状态')
    expect(host.querySelector('.hb-close')?.getAttribute('aria-label')).toBe('关闭面板')
  })

  it('says why it cannot be enabled as plain text, and once', () => {
    const host = mount(view({ available: false, reason: 'not-ordinary-session' }))
    const why = [...host.querySelectorAll('p')].find(p => p.textContent?.includes('桥接不可用'))!
    expect(why.className).toContain('hb-unavailable')
    expect(why.className).not.toContain('hb-tone--err')
    expect(textOf(host)).not.toContain('当前会话无法启用桥接')
    const enable = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === '启用桥接')!
    expect(enable.disabled).toBe(true)
  })

  it('keeps the red banner once the bridge is enabled and then becomes unavailable', () => {
    const host = mount(view({ enabled: true, alias: 'dsh-0123456789abcdef01234567', available: false, reason: 'session-closed' }))
    const why = [...host.querySelectorAll('p')].find(p => p.textContent?.includes('桥接不可用'))!
    expect(why.className).toContain('hb-tone--err')
  })

  it('styles disclosures and the manage toggle with a thin chevron and no browser triangle', () => {
    const css = readFileSync(join(process.cwd(), 'src/client/bridge.css'), 'utf8')
    expect(css).toMatch(/\.hb-details-summary::-webkit-details-marker \{ display: none; \}/)
    expect(css).toMatch(/\.hb-details-summary \{[^}]*list-style: none;/)
    expect(css).toMatch(/\.hb-btn--primary:disabled,\s*\.hb-btn--primary\[aria-disabled="true"\] \{[^}]*background: transparent;/)
  })
})
