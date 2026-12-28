// @vitest-environment jsdom
/**
 * 0.2.20 · BridgePanel 「记住这台电脑」 UI tests:
 * two-step confirmation, permission choice, remembered status, change permission,
 * switch session, revoke + re-remember in place, permission-mode refusal reason,
 * and T3 `--remembered` connector/current config snippet.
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

const SNIPPET = JSON.stringify({
  mcpServers: {
    'dsh-bridge': {
      command: 'C:\\DSH\\node.exe',
      args: ['C:\\Users\\test\\AppData\\Local\\DSH-Bridge\\connector\\current\\dsh-bridge.mjs', '--remembered'],
      env: { DSH_HOME: 'C:\\Users\\test\\.dsh' },
    },
  },
}, null, 2)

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

describe('0.2.20 · BridgePanel 「记住这台电脑」交互', () => {
  it('hides remember button before first completed job, then runs two-step confirmation with read-only default', async () => {
    const sent: PanelAction[] = []
    const send = vi.fn(async (a: PanelAction) => {
      sent.push(a)
      return baseView({
        remembered: true,
        remember: {
          grant: { sessionId: 'sess-A', sessionLabel: '开发会话', isCurrentSession: true, write: true, rememberedAt: Date.UTC(2026, 11, 16, 13, 10, 0) },
          hasCompletedJob: true, eligible: true, needsRememberedArg: true, t3ConfigSnippet: SNIPPET,
        },
      })
    })

    // No completed job -> button does not appear.
    renderPanel(baseView({
      jobs: [],
      remember: { hasCompletedJob: false, eligible: false, ineligibleReason: 'no-completed-job', needsRememberedArg: false },
    }), send)
    openManage()
    expect(host.querySelector('[data-hb-action="start-remember"]')).toBeNull()

    // Completed job + manual pairing -> button appears; click opens two-step form with read-only default.
    renderPanel(baseView({
      remember: { hasCompletedJob: true, eligible: true, needsRememberedArg: false },
    }), send)
    const startBtn = host.querySelector<HTMLButtonElement>('[data-hb-action="start-remember"]')!
    expect(startBtn).not.toBeNull()
    expect(startBtn.textContent).toContain('记住这台电脑')
    await click(startBtn)

    const radios = [...host.querySelectorAll<HTMLInputElement>('[data-hb-remember-form="remember"] input[type="radio"]')]
    expect(radios).toHaveLength(2)
    expect(radios[0]!.checked).toBe(true) // read-only default
    expect(radios[1]!.checked).toBe(false)
    // Choose 「可以派任务」 and confirm!
    await click(radios[1]!)
    expect(sent).toHaveLength(0) // not sent before second confirmation!
    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="confirm-remember"]')!)
    expect(sent).toEqual([{ kind: 'remember', allowSend: true }])
  })

  it('shows blocked reason when session permission mode is non-compliant (danger-full-access)', () => {
    const send = vi.fn(async () => baseView())
    renderPanel(baseView({
      available: false,
      reason: 'permission-bypass',
      remember: { hasCompletedJob: true, eligible: false, ineligibleReason: 'permission-bypass', needsRememberedArg: false },
    }), send)
    openManage()
    const startBtn = host.querySelector<HTMLButtonElement>('[data-hb-action="start-remember"]')!
    expect(startBtn.disabled).toBe(true)
    const blocked = host.querySelector('[data-hb-remember-blocked]')!
    expect(blocked.textContent).toContain('完全权限')
    expect(blocked.textContent).toContain('仅可查看')
    expect(blocked.textContent).toContain('工作区内修改')
    expect(blocked.textContent).not.toContain('danger-full-access')
  })

  it('displays remembered status, T3 connector/current config snippet, supports change permission, switch session, revoke and re-remember in place', async () => {
    const sent: PanelAction[] = []
    let current = baseView({
      remembered: true,
      remember: {
        grant: { sessionId: 'sess-A', sessionLabel: '主会话', isCurrentSession: true, write: true, rememberedAt: new Date(2026, 11, 16, 13, 12, 0).getTime() },
        hasCompletedJob: true, eligible: true, needsRememberedArg: true, t3ConfigSnippet: SNIPPET,
      },
    })
    const send = vi.fn(async (a: PanelAction) => {
      sent.push(a)
      if (a.kind === 'remember') {
        current = baseView({
          sessionId: current.sessionId,
          remembered: true,
          remember: {
            grant: { sessionId: current.sessionId, isCurrentSession: true, write: a.allowSend, rememberedAt: Date.UTC(2026, 11, 16, 13, 15, 0) },
            hasCompletedJob: true, eligible: true, needsRememberedArg: true, t3ConfigSnippet: SNIPPET,
          },
        })
      } else if (a.kind === 'forgetDevice') {
        current = baseView({
          sessionId: current.sessionId,
          connected: false,
          remembered: undefined,
          remember: { hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false },
        })
      }
      renderPanel(current, send)
      return current
    })

    renderPanel(current, send)
    openManage()
    const summary = host.querySelector('[data-hb-remember-summary]')!.textContent!
    expect(summary).toContain('当前会话（主会话）')
    expect(summary).toContain('可发单')
    expect(summary).toContain('13:12')

    // T3 --remembered config snippet pointing to connector/current is displayed.
    const snippetEl = host.querySelector('[data-hb-t3-snippet]')!
    expect(snippetEl.textContent).toContain('connector\\\\current\\\\dsh-bridge.mjs')
    expect(snippetEl.textContent).toContain('--remembered')

    // Change permission -> two-step confirm -> sends { kind: 'remember', allowSend: false }.
    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="change-permission"]')!)
    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="confirm-remember"]')!)
    expect(sent.at(-1)).toEqual({ kind: 'remember', allowSend: false })

    // Revoke -> two-step confirm -> sends { kind: 'forgetDevice' } -> re-remember button appears right in the same place!
    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="revoke-remember"]')!)
    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="confirm-revoke"]')!)
    expect(sent.at(-1)).toEqual({ kind: 'forgetDevice' })
    expect(host.querySelector('[data-hb-action="start-remember"]')).not.toBeNull()

    // Another session (sess-B) sees sess-A as remembered and offers 「换到当前会话」 + 「撤销记住本机」.
    current = baseView({
      sessionId: 'sess-B',
      remembered: undefined,
      remember: {
        grant: { sessionId: 'sess-A', sessionLabel: '主会话', isCurrentSession: false, write: true, rememberedAt: Date.UTC(2026, 11, 16, 13, 12, 0) },
        hasCompletedJob: true, eligible: true, needsRememberedArg: true, t3ConfigSnippet: SNIPPET,
      },
    })
    renderPanel(current, send)
    openManage()
    expect(host.querySelector('[data-hb-remember-summary]')!.textContent).toContain('主会话（sess-A）')
    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="switch-session"]')!)
    await click(host.querySelector<HTMLButtonElement>('[data-hb-action="confirm-remember"]')!)
    expect(sent.at(-1)).toEqual({ kind: 'remember', allowSend: false })
  })
})
