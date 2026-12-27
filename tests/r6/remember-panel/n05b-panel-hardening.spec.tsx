// @vitest-environment jsdom
/**
 * 0.2.20 · N05b BridgePanel UI tests:
 * - Unreadable old record displays 「这台电脑上有一份读不懂的旧授权」 + 「清除旧记录」 with 2-step confirm defaulting focus to 「取消」.
 * - Remember action sends `version: view.rememberVersion` and explains `STALE_REMEMBER_VIEW` by telling the user to refresh first.
 */
import {act} from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {BridgePanel, type BridgeView, type PanelAction} from '../../../src/client/BridgePanel.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function baseView(over: Partial<BridgeView> = {}): BridgeView {
  return {
    simulation: false,
    sessionId: 'sess-A',
    available: true,
    busy: false,
    model: 'flash-1214',
    provider: 'smart-flash-live',
    enabled: true,
    alias: 'dev-a-1234',
    connected: true,
    allowSend: true,
    host: { bridgeVersion: '0.2.20', flashAvailable: true, capabilities: [] },
    jobs: [{ id: 'job-1', state: 'completed', updatedAt: Date.UTC(2026, 11, 16, 13, 0, 0) }],
    ...over,
  }
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function renderPanel(view: BridgeView, send: (a: PanelAction) => Promise<BridgeView>) {
  act(() => { root.render(<BridgePanel view={view} send={send} close={() => {}} />) })
}

async function click(el: HTMLElement) {
  await act(async () => { el.click(); await Promise.resolve() })
}

function openManage() {
  const btn = host.querySelector<HTMLButtonElement>('.hb-manage-toggle')!
  expect(btn).not.toBeNull()
  act(() => btn.click())
}

describe('0.2.20 · N05b BridgePanel 读不懂旧记录与过期视图防护', () => {
  it('shows unreadable-record banner, 清除旧记录 button, and 2-step confirm defaulting focus to 取消', async () => {
    const sent: PanelAction[] = []
    const send = vi.fn(async (a: PanelAction) => {
      sent.push(a)
      return baseView({
        rememberVersion: 2,
        remember: { hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false },
      })
    })

    renderPanel(baseView({
      jobs: [],
      connected: false,
      rememberVersion: 1,
      remember: {
        unreadableRecord: true,
        hasCompletedJob: false,
        eligible: false,
        ineligibleReason: 'device-record-unreadable',
        needsRememberedArg: false,
      },
    }), send)
    openManage()

    const banner = host.querySelector('[data-hb-remember-unreadable]')!
    expect(banner).not.toBeNull()
    expect(banner.textContent).toContain('这台电脑上有一份读不懂的旧授权')

    const clearBtn = host.querySelector<HTMLButtonElement>('[data-hb-action="clear-unreadable"]')!
    expect(clearBtn).not.toBeNull()
    expect(clearBtn.textContent).toContain('清除旧记录')
    await click(clearBtn)

    // Two-step confirmation opens with focus defaulting to 「取消」!
    const form = host.querySelector('[data-hb-remember-form="clear-unreadable"]')!
    expect(form).not.toBeNull()
    const cancelBtn = form.querySelector<HTMLButtonElement>('[data-hb-action="cancel-remember"]')!
    expect(cancelBtn.textContent).toContain('取消')
    expect(document.activeElement).toBe(cancelBtn)

    // Clicking 「取消」 cancels without sending anything.
    await click(cancelBtn)
    expect(sent).toHaveLength(0)

    // Opening again and confirming sends forgetDevice.
    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="clear-unreadable"]')!)
    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="confirm-clear-unreadable"]')!)
    expect(sent).toEqual([{ kind: 'forgetDevice' }])
  })

  it('sends rememberVersion on remember requests and tells user to refresh on STALE_REMEMBER_VIEW', async () => {
    const sent: PanelAction[] = []
    const send = vi.fn(async (a: PanelAction) => {
      sent.push(a)
      throw Object.assign(new Error('STALE_REMEMBER_VIEW'), { code: 'STALE_REMEMBER_VIEW' })
    })

    renderPanel(baseView({
      rememberVersion: 7,
      remember: { hasCompletedJob: true, eligible: true, needsRememberedArg: false },
    }), send)
    openManage()

    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="start-remember"]')!)
    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="confirm-remember"]')!)

    // 0.2.21: once refused, the panel re-reads by itself; it never repeats the remember request on its own.
    expect(sent[0]).toEqual({ kind: 'remember', allowSend: false, version: 7 })
    expect(sent.slice(1).every(x => x.kind === 'read')).toBe(true)
    const alert = host.querySelector('[role="alert"]')!
    expect(alert).not.toBeNull()
    expect(alert.textContent).toContain('刷新')
  })
})
