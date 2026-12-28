// @vitest-environment jsdom
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { TraceView } from '../src/client/TraceView.tsx'
import { getUiLocale, setUiLocale, toggleUiLocale, resetUiLocaleForTest, LOCALE_STORAGE_KEY } from '../src/client/i18n.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 27, 5, 20, 6)
const TOGGLE = '[data-hb="lang-toggle"]'
const cleanups: (() => void)[] = []

beforeEach(() => {
  resetUiLocaleForTest()
  localStorage.clear()
  document.documentElement.lang = ''
  vi.spyOn(Date, 'now').mockReturnValue(T0)
})

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  resetUiLocaleForTest()
  localStorage.clear()
  document.documentElement.removeAttribute('lang')
  vi.restoreAllMocks()
})

function mount(element: ReactElement) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => act(() => root.unmount()))
  act(() => root.render(element))
  return host
}

const goMeter = (percent: number, eligible = true) => ({
  eligible, checkedAt: T0 - 5_000,
  windows: [{ key: 'rolling', percent, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }],
})

function mountPanel(over: Partial<BridgeView> = {}) {
  const view: BridgeView = {
    sessionId: 'i18n-panel', simulation: false, available: true, busy: false,
    provider: 'smart-flash-live', model: 'flash-1214', enabled: true,
    alias: 'dsh-0123456789abcdef01234567', connected: true, allowSend: true, remembered: true,
    host: { bridgeVersion: '0.4.102', flashAvailable: true, capabilities: [] },
    route: { simulation: false, protocol: 1, mode: 'auto', subscriptionRoutes: ['go'], meters: { go: goMeter(18) } },
    jobs: [],
    ...over,
  }
  const send = vi.fn(async (_action: PanelAction) => view)
  return mount(<BridgePanel view={view} send={send} close={vi.fn()} />)
}

function find<T extends HTMLElement = HTMLElement>(scope: ParentNode, selector: string) {
  const el = scope.querySelector<T>(selector)
  if (!el) throw new Error('Missing UI element ' + selector)
  return el
}

const textOf = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()
const buttons = (scope: ParentNode) => [...scope.querySelectorAll('button')].map(textOf)

async function press(button: HTMLElement) {
  await act(async () => {
    button.click()
    await new Promise<void>(resolve => setTimeout(resolve, 0))
  })
}

function expectEnglish(host: HTMLElement) {
  expect(getUiLocale()).toBe('en')
  // Leave the live React tree intact for subsequent clicks. Only the language switch is exempt.
  const copy = host.cloneNode(true) as HTMLElement
  copy.querySelector(TOGGLE)?.remove()
  const text = textOf(copy)
  expect(text).toMatch(/[A-Za-z]/)
  expect(text).not.toMatch(/[\u4e00-\u9fff]/u)
  return text
}

function headings(host: HTMLElement) {
  return ['[data-hb="title"]', '.hb-usage h3', '.hb-jobs-section h3'].map(s => textOf(find(host, s)))
}

const zhHeadings = ['任务桥接', '订阅剩余', '任务']

describe('Bridge UI locale selection', () => {
  it('defaults to Chinese without an explicit language or saved preference', () => {
    expect(getUiLocale()).toBe('zh')
    expect(headings(mountPanel())).toEqual(zhHeadings)
  })

  it('detects en-US on the document when there is no saved preference', () => {
    document.documentElement.lang = 'en-US'
    expect(getUiLocale()).toBe('en')
    expectEnglish(mountPanel())
  })

  it('honors an explicit choice over the document language', () => {
    document.documentElement.lang = 'en-US'
    setUiLocale('zh')
    expect(getUiLocale()).toBe('zh')
    toggleUiLocale()
    expect(getUiLocale()).toBe('en')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en')
  })

  it('updates the mounted panel and saves each choice with one click', async () => {
    const host = mountPanel()
    expect(headings(host)).toEqual(zhHeadings)
    expect(textOf(find(host, TOGGLE))).toContain('EN')
    await press(find(host, TOGGLE))
    expect(getUiLocale()).toBe('en')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en')
    expect(textOf(find(host, TOGGLE))).toContain('中文')
    expectEnglish(host)
    const translated = headings(host)
    expect(translated[0]).toMatch(/^task bridge$/i)
    expect(translated[1]).toMatch(/[A-Za-z]/)
    expect(translated[2]).toMatch(/tasks|jobs/i)
    await press(find(host, TOGGLE))
    expect(getUiLocale()).toBe('zh')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh')
    expect(textOf(find(host, TOGGLE))).toContain('EN')
    expect(headings(host)).toEqual(zhHeadings)
  })
})

// The panel derives queue and run times from trace steps, including on completed worker jobs.
function completed(id: string, queueMs: number, runMs: number) {
  const startedAt = T0 - 10_000
  const runningAt = startedAt + queueMs
  const updatedAt = runningAt + runMs
  return {
    id, state: 'completed', worker: true, sessionId: 'worker-' + id, title: id,
    startedAt, updatedAt,
    trace: {
      id, state: 'completed',
      steps: [
        { phase: 'queued', at: startedAt }, { phase: 'running', at: runningAt },
        { phase: 'first-output', at: runningAt + 100 }, { phase: 'completed', at: updatedAt },
      ],
    },
  }
}

describe('English panel text', () => {
  beforeEach(() => {
    setUiLocale('en')
    localStorage.setItem('harness-bridge:parallel-intro-0219', '1')
  })

  it('A · renders both Go accounts, the Ollama balance and both parallel task durations', () => {
    const host = mountPanel({
      route: {
        simulation: false, protocol: 1, mode: 'auto', subscriptionRoutes: ['go', 'ollama'],
        meters: {
          go: goMeter(18),
          ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 16, allowanceUsd: 20 },
        },
        accounts: [
          { route: 'go', group: 'g1', label: 'Primary', meter: goMeter(18) },
          { route: 'go', group: 'g2', label: 'Backup', meter: goMeter(5) },
        ],
      },
      parallel: { enabled: true, max: 2, running: 0, queued: 0 },
      jobs: [completed('alpha', 250, 3_000), completed('beta', 750, 5_000)],
    })
    const usage = find(host, '.hb-usage')
    expect(textOf(find(usage, '.hb-meter-group-name'))).toContain('OpenCode Go')
    expect([...usage.querySelectorAll('.hb-meter-compact-name')].map(textOf)).toEqual(['Primary', 'Backup'])
    expect([...usage.querySelectorAll<HTMLElement>('.hb-meter-bar--slim .hb-bar-fill')].map(el => el.style.width)).toEqual(['82%', '95%'])
    const ollama = find(usage, '.hb-meter-name').closest('.hb-meter')!
    expect(textOf(ollama)).toContain('Ollama Cloud')
    expect(find(ollama, '.hb-bar-fill').style.width).toBe('80%')
    const traces = [...host.querySelectorAll('.hb-job .hb-trace[data-hb-state="completed"] .hb-trace-facts')]
    expect(traces.map(textOf)).toEqual(expect.arrayContaining([
      expect.stringMatching(/250\s*ms.*3\s*s/i), expect.stringMatching(/750\s*ms.*5\s*s/i),
    ]))
    expectEnglish(host)
  })

  it.each([false, true])('B · localizes folded and expanded accounts (unavailable = %s)', async unavailable => {
    const host = mountPanel({
      route: {
        simulation: false, protocol: 1, mode: 'auto', subscriptionRoutes: ['go'], meters: { go: goMeter(18) },
        accounts: [
          { route: 'go', group: 'g1', label: 'Primary', meter: goMeter(18) },
          { route: 'go', group: 'g2', label: 'Backup', meter: goMeter(5, !unavailable) },
          { route: 'go', group: 'g3', label: 'Work', meter: unavailable ? goMeter(100, false) : goMeter(70) },
        ],
      },
    })
    const folded = [...host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')]
      .find(b => textOf(b).includes('2 more accounts'))
    if (!folded) throw new Error('Missing "2 more accounts" in ' + textOf(find(host, '.hb-usage')))
    expect(textOf(folded)).toContain(unavailable ? '1 unavailable' : 'All available · min 82% left')
    expectEnglish(host)
    await press(folded)
    expect(folded.getAttribute('aria-expanded')).toBe('true')
    expect([...host.querySelectorAll('.hb-meter-expand .hb-meter-compact-name')].map(textOf)).toEqual(['Primary', 'Backup'])
    expectEnglish(host)
  })

  it('keeps the new meter labels and warning counts in English when accounts expand', async () => {
    const host = mountPanel({
      route: {
        simulation: false, protocol: 1, mode: 'auto', subscriptionRoutes: ['go'], meters: { go: goMeter(18) },
        accounts: [
          { route: 'go', group: 'a', label: 'Key', meter: { eligible: false, reason: 'HTTP_401' } },
          { route: 'go', group: 'b', label: 'Model', meter: { eligible: false, reason: 'HTTP_404' } },
          { route: 'go', group: 'c', label: 'Empty', meter: goMeter(100, false) },
          { route: 'go', group: 'd', label: 'Read', meter: { eligible: false, readFailed: true } },
          { route: 'go', group: 'e', label: 'Old', meter: { ...goMeter(20), stale: true } },
        ],
      },
    })
    const usage = find(host, '.hb-usage')
    expect(textOf(usage)).toContain('1/5 exhausted')
    const more = find(usage, 'button.hb-meter-compact')
    expect(textOf(more)).toContain('1 exhausted')
    expect(textOf(more)).toContain('1 unread')
    expectEnglish(host)
    await press(more)
    for (const label of ['Invalid key', 'Model not found', 'Quota exhausted', 'Usage unavailable · Will retry automatically', 'Stale']) {
      expect(textOf(usage)).toContain(label)
    }
    expectEnglish(host)
  })

  it('C · shows the review warning and both choices without releasing the pause', async () => {
    const host = mountPanel({
      jobs: [{
        id: 'review-task-001', state: 'uncertain', error: 'PREVIOUS_OWNER_LOST',
        needsReview: true, startedAt: T0 - 12_000, updatedAt: T0,
      }],
    })
    expect(textOf(find(host, '[data-hb="needs-review"]'))).toMatch(/[A-Za-z]/)
    expectEnglish(host)
    await press(find(host, '.hb-job-acts button.hb-job-act[aria-describedby]'))
    const confirmation = find(host, '.hb-job .hb-field[role="group"]')
    expect(textOf(confirmation)).toContain('review-task-001')
    expect(buttons(confirmation)).toEqual(['Not yet', 'Verified, it stopped'])
    expectEnglish(host)
  })

  it('D · offers reauthorization and disabling after a remembered device was revoked', async () => {
    const host = mountPanel({
      alias: '', connected: false, remembered: false, allowSend: false,
      remember: { hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false },
    })
    expect(textOf(find(host, '.hb-connection-section'))).toMatch(/remember/i)
    const manage = find(host, '[data-hb="manage-toggle"]')
    expect(textOf(manage)).toBe('Manage connection')
    expectEnglish(host)
    await press(manage)
    const drawer = find(host, '.hb-manage')
    expect(textOf(find(drawer, '[data-hb-action="start-remember"]'))).toBe('Remember this device')
    expect(buttons(drawer)).toContain('Disable bridge')
    expectEnglish(host)
  })

  it('E · requests six digits and defaults to read-only access', () => {
    const host = mountPanel({
      connected: false, remembered: false, allowSend: false, pending: { id: 'pair-1', code: '482913' },
    })
    const prompt = find(host, '[data-hb="pair"]')
    expect(textOf(prompt)).toMatch(/6[- ]digits?/i)
    expect(find<HTMLInputElement>(prompt, '[data-hb="pair-code-input"]').inputMode).toBe('numeric')
    expect(find<HTMLInputElement>(prompt, '[data-hb="pair-allow-send"]').checked).toBe(false)
    expect(find<HTMLButtonElement>(prompt, '[data-hb="pair-confirm"]').disabled).toBe(true)
    expectEnglish(host)
  })

  it('E · explains a connected read-only session', () => {
    const host = mountPanel({ remembered: false, allowSend: false, expiresAt: T0 + 120_000 })
    expect(textOf(find(host, '.hb-details-body .hb-text'))).toMatch(/read[- ]only/i)
    expectEnglish(host)
  })

  it.each(['HTTP_429', 'UPSTREAM_TIMEOUT', 'OWNER_JOINED'])('F · expands the timeline and explains %s', async error => {
    const host = mount(<TraceView trace={{
      id: 'trace-example', state: 'failed', error,
      steps: [
        { phase: 'queued', at: T0 - 5_000 }, { phase: 'running', at: T0 - 4_000 },
        { phase: 'failed', at: T0 },
      ],
    }} />)
    const toggle = find(host, 'button.hb-trace-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expectEnglish(host)
    await press(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const detail = find(host, '.hb-trace-detail')
    expect(detail.querySelectorAll('.hb-trace-rows .hb-trace-row').length).toBeGreaterThanOrEqual(3)
    expect(textOf(find(detail, '.hb-trace-cause code'))).toBe(error)
    expect(textOf(find(detail, '.hb-trace-next'))).toMatch(/[A-Za-z]/)
    expectEnglish(host)
  })
})
