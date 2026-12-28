// @vitest-environment jsdom
/**
 * 0.4.96：面板报错彻底清零英文代号、批量核实 STALE_REVIEW 不误锁为「结果未确认」、
 * 历史/过期用量补齐权限/鉴权/故障中文名。
 */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView, PanelAction } from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, enabledLiveView, mountRealDock, openManage, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

const ID = 'panel-errors-096'
beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

const refused = (message: string, code = 'gateway/internal') => Object.assign(new Error(message), { code })

async function trustedPress(el: HTMLElement) {
  await act(async () => {
    const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))!
    const props = (el as unknown as Record<string, { onClick?: (e: unknown) => void }>)[key]!
    props.onClick?.({ currentTarget: el, target: el, nativeEvent: { isTrusted: true } as Event })
    await settleMicrotasks()
  })
}

const remembered = (over: Partial<BridgeView> = {}) => enabledLiveView({
  sessionId: ID, connected: true, allowSend: true, remembered: true,
  rememberVersion: 5,
  remember: {
    grant: { sessionId: ID, isCurrentSession: true, write: true, rememberedAt: T0 - 60_000 },
    hasCompletedJob: true, eligible: true, needsRememberedArg: false,
  },
  parallel: { enabled: true, max: 2, running: 0, queued: 0, folders: false },
  ...over,
})

async function openPanel(view: BridgeView, fail: (action: PanelAction, reads: number) => Error | undefined) {
  let reads = 0
  const dock = await mountRealDock({
    sessionId: ID,
    async respond(_id, action) {
      const error = fail(action, action.kind === 'read' ? ++reads : reads)
      if (error) throw error
      return { ok: true, value: view }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  return dock
}

const alertOf = (scope: ParentNode) => {
  const found = [...scope.querySelectorAll('[role="alert"]')].map(textOf).filter(Boolean)
  expect(found).toHaveLength(1)
  return found[0]!
}

const noticeOf = (scope: ParentNode) => {
  const found = [...scope.querySelectorAll('.hb-notice')].map(textOf).filter(Boolean)
  expect(found).toHaveLength(1)
  return found[0]!
}

const reviewView = () => remembered({
  reviewBatch: 'grant:device:v5',
  jobs: [
    { id: 'job-r1', requestId: 'r1', state: 'uncertain', needsReview: true, startedAt: T0 - 120_000, updatedAt: T0 - 60_000, sessionId: ID },
    { id: 'job-r2', requestId: 'r2', state: 'uncertain', needsReview: true, startedAt: T0 - 110_000, updatedAt: T0 - 50_000, sessionId: 'worker-1', title: '子活二' },
  ] as unknown as BridgeView['jobs'],
})

describe('1. 批量核实 STALE_REVIEW 与真正丢回执分开处理', () => {
  it('宿主明确拒为 STALE_REVIEW 时，直说连接有变、一笔未动，不锁成「解除结果未确认」', async () => {
    const dock = await openPanel(reviewView(), a => a.kind === 'reconcile-batch' ? refused('STALE_REVIEW') : undefined)
    await press(buttonNamed(dock.dialog(), '批量核实…'))
    await trustedPress(buttonNamed(dock.dialog(), '解除 2 个会话的暂停'))
    const msg = noticeOf(dock.dialog())
    expect(msg).toContain('没有解除任何暂停')
    expect(msg).not.toContain('解除结果未确认')
    expect(msg).not.toContain('STALE_REVIEW')
    expect(buttonNamed(dock.dialog(), '批量核实…').disabled).toBe(false)
  })

  it('批量核实通信中途断线（答复丢失）时，仍然保守提示「解除结果未确认」并锁住防重', async () => {
    const lost = refused('client api: harnessBridge/request failed: Failed to fetch')
    const dock = await openPanel(reviewView(), a => a.kind === 'reconcile-batch' ? lost : undefined)
    await press(buttonNamed(dock.dialog(), '批量核实…'))
    await trustedPress(buttonNamed(dock.dialog(), '解除 2 个会话的暂停'))
    expect(noticeOf(dock.dialog())).toContain('解除结果未确认')
    expect(buttonNamed(dock.dialog(), '批量核实…').disabled).toBe(true)
  })
})

describe('2. 面板遗漏代号与网关错误全转中文，不露英文', () => {
  it.each([
    ['STALE_REMEMBER_VIEW', '本机授权状态已经变了'],
    ['DEVICE_RECORD_UNREADABLE', '读不懂的旧授权'],
    ['DEVICE_DIR_LINK', '符号链接'],
  ])('撤销记住本机收到 %s 不露大写代号', async (code, expected) => {
    const dock = await openPanel(remembered(), a => a.kind === 'forgetDevice' ? refused(code) : undefined)
    await openManage(dock.dialog())
    await press(buttonNamed(dock.dialog(), '撤销记住本机'))
    await press(buttonNamed(dock.dialog(), '确认撤销'))
    const msg = alertOf(dock.dialog())
    expect(msg).toContain(expected)
    expect(msg).not.toContain(code)
  })

  it('文件夹开关收到 INVALID_FOLDERS 不露大写代号', async () => {
    const dock = await openPanel(remembered(), a => a.kind === 'folders' ? refused('INVALID_FOLDERS') : undefined)
    await openManage(dock.dialog())
    const row = [...dock.dialog().querySelectorAll('label')].find(l => /自己选文件夹/.test(textOf(l)))
    const input = row?.querySelector<HTMLInputElement>('input[role="switch"]')
    expect(input).toBeTruthy()
    await press(input!)
    const msg = alertOf(dock.dialog())
    expect(msg).toContain('文件夹开关')
    expect(msg).not.toContain('INVALID_FOLDERS')
  })

  it('网关 gateway/input-invalid 和 remote-access/denied 不露英文原文', async () => {
    const mismatch = refused('typert gateway: harnessBridge/request: wire field "command" failed boundary validation', 'gateway/input-invalid')
    const d1 = await openPanel(remembered(), a => a.kind === 'disable' ? mismatch : undefined)
    await openManage(d1.dialog())
    await press(buttonNamed(d1.dialog(), '停用并撤销全部授权'))
    await press(buttonNamed(d1.dialog(), '确认停用'))
    const m1 = alertOf(d1.dialog())
    expect(m1).toContain('版本对不上')
    expect(m1).not.toMatch(/typert|wire field|gateway/i)

    const denied = refused('remote access: harnessBridge/request: access denied (policy-denied)', 'remote-access/denied')
    const d2 = await openPanel(remembered(), () => denied)
    const m2 = alertOf(d2.dialog())
    expect(m2).toContain('仅本机 DSH 所有者')
    expect(m2).not.toMatch(/remote access|policy-denied/i)
  })
})

describe('3. 历史/过期用量原因补齐中文名', () => {
  it.each([
    ['ROUTE_FAULT', '线路故障'],
    ['NETWORK_ERROR', '线路故障'],
    ['CONNECTION_RESET', '线路故障'],
    ['EMPTY_RESPONSE', '线路故障'],
    ['UPSTREAM_TIMEOUT', '没读到用量'],
    ['AT_PROTECTION_LINE', '到保护线'],
    ['SERVICE_HTTP_503', '线路故障'],
  ])('过期用量重查失败 reason=%s 显示中文「%s」而非英文代号', async (code, expected) => {
    const view = remembered({
      connected: false,
      route: {
        simulation: false, mode: 'auto',
        meters: {
          go: { eligible: false, stale: true, checkedAt: T0 - 300_000, lastAttemptAt: T0 - 10_000, reason: code },
        },
      },
    })
    const dock = await openPanel(view, () => undefined)
    const text = textOf(dock.dialog())
    expect(text).toContain(expected)
    expect(text).not.toContain(code)
  })
})
