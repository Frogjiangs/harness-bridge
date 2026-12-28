// @vitest-environment jsdom
/**
 * 0.4.98：多账号折叠行（另 N 个账号）不再把不同错误全算成第一个、不再漏报「读取失败」，
 * 地区不可用原文识别为「没权限」。
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView } from '../src/client/BridgePanel.tsx'
import { T0, enabledLiveView, mountRealDock, textOf } from './suites/first-run/harness.tsx'

const ID = 'panel-meters-098'
beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

async function openWithRoute(route: NonNullable<BridgeView['route']>) {
  const view = enabledLiveView({
    sessionId: ID, connected: true, allowSend: true, remembered: true,
    route,
  })
  const dock = await mountRealDock({
    sessionId: ID,
    async respond() { return { ok: true, value: view } },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  return dock
}

const foldedButtonText = (root: ParentNode) => {
  const btn = [...root.querySelectorAll('button.hb-meter-compact')].find(b => /另\s*\d+\s*个账号/.test(textOf(b)))
  expect(btn).toBeTruthy()
  return textOf(btn!)
}

describe('多账号折叠行汇总准确性（3+ 账号）', () => {
  it('折叠里的两个账号报不同硬错误（密钥无效 + 没权限）时，分别列出，不谎报成「2 个密钥无效」', async () => {
    const dock = await openWithRoute({
      simulation: false, mode: 'auto',
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: 'HTTP_401' },
      },
      accounts: [
        { route: 'go', label: 'Go 1', meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'HTTP_401' } },
        { route: 'go', label: 'Go 2', meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'HTTP_401' } },
        { route: 'go', label: 'Go 3', meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'REGION_UNAVAILABLE' } },
      ],
    } as unknown as NonNullable<BridgeView['route']>)

    const folded = foldedButtonText(dock.dialog())
    expect(folded).toContain('1 个密钥无效')
    expect(folded).toContain('1 个没权限')
    expect(folded).not.toContain('2 个密钥无效')
  })

  it('折叠里的两个账号都是同类硬错误（密钥无效）时，仍保持简洁的「2 个密钥无效」', async () => {
    const dock = await openWithRoute({
      simulation: false, mode: 'auto',
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: 'HTTP_401' },
      },
      accounts: [
        { route: 'go', label: 'Go 1', meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'HTTP_401' } },
        { route: 'go', label: 'Go 2', meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'HTTP_401' } },
        { route: 'go', label: 'Go 3', meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'AUTH_FAILED' } },
      ],
    } as unknown as NonNullable<BridgeView['route']>)

    expect(foldedButtonText(dock.dialog())).toContain('2 个密钥无效')
  })

  it('折叠里的账号处于「没读到用量」时，折叠行明确报「N 个没读到用量」，不再一片空白', async () => {
    const dock = await openWithRoute({
      simulation: false, mode: 'auto',
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: 'RATE_LIMITED' },
      },
      accounts: [
        { route: 'go', label: 'Go 1', meter: { eligible: false, checkedAt: T0 - 5_000, reason: 'RATE_LIMITED' } },
        { route: 'go', label: 'Go 2', meter: { eligible: false, readFailed: true, checkedAt: T0 - 5_000, reason: 'TIMEOUT' } },
        { route: 'go', label: 'Go 3', meter: { eligible: false, readFailed: true, checkedAt: T0 - 5_000, reason: 'METER_UNAVAILABLE' } },
      ],
    } as unknown as NonNullable<BridgeView['route']>)

    expect(foldedButtonText(dock.dialog())).toContain('2 个没读到用量')
  })

  it('首行额度用完、折叠行里 1 个没读到用量 + 1 个正常时，折叠行报「1 个没读到用量」', async () => {
    const dock = await openWithRoute({
      simulation: false, mode: 'auto',
      meters: {
        go: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: '5h', percent: 20 }] },
      },
      accounts: [
        { route: 'go', label: 'Go 1', meter: { eligible: false, checkedAt: T0 - 5_000, windows: [{ key: '5h', percent: 100 }] } },
        { route: 'go', label: 'Go 2', meter: { eligible: false, readFailed: true, checkedAt: T0 - 5_000 } },
        { route: 'go', label: 'Go 3', meter: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: '5h', percent: 20 }] } },
      ],
    } as unknown as NonNullable<BridgeView['route']>)

    expect(foldedButtonText(dock.dialog())).toContain('1 个没读到用量')
  })

  it('原始地区限制文案（Account.RegionUnavailable / 地区不可用）也能判为红标「没权限」', async () => {
    const dock = await openWithRoute({
      simulation: false, mode: 'auto',
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: 'Account.RegionUnavailable: please switch region to Global' },
      },
    } as unknown as NonNullable<BridgeView['route']>)

    const text = textOf(dock.dialog())
    expect(text).toContain('没权限')
    expect(text).not.toContain('RegionUnavailable')
  })
})
