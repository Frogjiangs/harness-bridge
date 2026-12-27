// @vitest-environment jsdom
/**
 * 0.4.100：吸收 Opus 5.6 / Opus 5.5 独立二审的实操修补：
 * - Command Code 的 INSUFFICIENT_CREDITS / QUOTA_LOW 转中文不露英文；
 * - 任务行 HTTP_429 / HTTP_502 / SERVICE_HTTP_503 / HTTP_408 词表统一；
 * - 脱敏补齐 api_key= / access_token=；
 * - 内部账号名「默认额度组」改显「OpenCode Go 默认账号」；
 * - 设置页不再出现矛盾的「勾选不代表授权付费」，明确说明官方余额开启时可能按量扣费。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView } from '../src/client/BridgePanel.tsx'
import { jobError, meterReason, redact } from '../src/client/panel-errors.ts'
import { meterIsExhausted } from '../src/client/panel-meters.ts'
import { traceErrorLabel } from '../src/client/trace-model.ts'
import { T0, enabledLiveView, mountRealDock, textOf } from './r6/first-run/harness.tsx'

const ID = 'opus-audit-100'
beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('Opus 5.6 / 5.5 二审高价值修补', () => {
  it('INSUFFICIENT_CREDITS 与 QUOTA_LOW 在用量、任务行和时间线全转中文「已用完」', () => {
    for (const code of ['INSUFFICIENT_CREDITS', 'QUOTA_LOW'] as const) {
      expect(meterReason(code)).toBe('已用完')
      expect(meterIsExhausted({ eligible: false, reason: code })).toBe(true)
      expect(jobError(code)).toContain('额度已用完')
      expect(traceErrorLabel(code)).toContain('额度已用完')
    }
  })

  it('任务行 HTTP_429 / HTTP_500..504 / SERVICE_HTTP_* / HTTP_408 与订阅区词表统一', () => {
    expect(jobError('HTTP_429')).toContain('限流中')
    expect(jobError('SERVICE_HTTP_429')).toContain('限流中')
    expect(jobError('HTTP_502')).toContain('线路故障')
    expect(jobError('SERVICE_HTTP_503')).toContain('线路故障')
    expect(jobError('HTTP_408')).toContain('线路故障')
  })

  it('api_key= 与 access_token= 凭据参数自动脱敏', () => {
    const out = redact('request failed api_key=mysecretvalue123 access_token=tok_xyz987')
    expect(out).not.toContain('mysecretvalue123')
    expect(out).not.toContain('tok_xyz987')
    expect(out).toContain('[凭据已隐藏]')
  })

  it('面板多账号列表中不再暴露内部名「默认额度组」', async () => {
    const view = enabledLiveView({
      sessionId: ID, connected: true, allowSend: true, remembered: true,
      route: {
        simulation: false, mode: 'auto',
        meters: { go: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: '5h', percent: 20 }] } },
        accounts: [
          { route: 'go', label: '默认额度组', meter: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: '5h', percent: 20 }] } },
          { route: 'go', label: '备用号', meter: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: '5h', percent: 40 }] } },
        ],
      } as unknown as NonNullable<BridgeView['route']>,
    })
    const dock = await mountRealDock({
      sessionId: ID,
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const text = textOf(dock.dialog())
    expect(text).toContain('OpenCode Go 默认账号')
    expect(text).not.toContain('默认额度组')
  })

  it('设置页文案不再与官方余额扣费提醒矛盾', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/client/index.tsx'), 'utf8')
    expect(src).not.toContain('勾选不代表授权付费')
    expect(src).toContain('Smart Flash 开启官方余额时，T3 任务也可能按量扣费')
  })
})
