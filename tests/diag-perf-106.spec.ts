/**
 * W5-10 · 诊断脱敏与大文本性能（audit P2 #8）
 * 500 KB+ 混合凭据/路径/数字文本的脱敏耗时与完整性、诊断路由大对象/超长名称的线性处理、
 * doctor 导出 64 KiB 硬上限与合法 JSON，以及诊断报告不回声敏感输入。
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_DIAGNOSTIC_EXPORT_BYTES,
  diagnosticExportJson,
  diagnosticReport,
  isDiagnosticId,
  isShareableRequestId,
  privateNumber,
} from '../src/diagnostics.ts'
import { isLiveRoute, liveRoute } from '../src/live-service.ts'
import { isValidRouteName } from '../src/protocol.ts'
import { redact } from '../src/client/panel-errors.ts'
import { validWaitRoute } from '../src/client/panel-meters.ts'
import { MAX_ANSWER_CHARS, publicAnswer } from '../src/safe-event.ts'

// 运行时拼接，避免源码扫描把测试夹具误认成真实凭据。
const SK = 'sk-' + 'live-' + 'PERF106' + 'CANARY' + '0'.repeat(20)
const GHP = 'ghp_' + 'PERF106' + 'CANARY' + '1'.repeat(24)
const ACCESS = 'access_token=' + 'PERF106ACCESSVALUE' + '2'.repeat(20)
const JSON_ACCESS = '{"access_token":"' + 'PERF106JSONTOKEN' + '3'.repeat(16) + '"}'
const BEARER = 'Bearer ' + 'PERF106BEARER' + '4'.repeat(24)
const PATH_A = 'C:\\Users\\perf106alice\\AppData\\Local\\demo.txt'
const PATH_B = 'C:\\Users\\perf106bob\\projects\\repo\\secret.env'
const CANARY_FRAGMENTS = [
  'PERF106', 'PERF106ACCESSVALUE', 'PERF106JSONTOKEN', 'PERF106BEARER',
  'perf106alice', 'perf106bob', 'perf106charlie',
]

function mixedBlock(): string {
  return [
    `export SK=${SK}`,
    `token ${GHP}`,
    ACCESS,
    JSON_ACCESS,
    `Authorization: ${BEARER}`,
    `log ${PATH_A} and ${PATH_B}`,
    'counts 1234567890 9876543210 555-123-4567 /home/perf106charlie/notes 13800138000',
    '普通中文说明与普通路径 /tmp/plain/data.txt 9876543210',
  ].join('\n') + '\n'
}

const HUGE = mixedBlock().repeat(Math.ceil(520_000 / mixedBlock().length))

describe('W5-10 · 500 KB+ 大文本脱敏与性能', () => {
  it('500 KB+ 混合凭据文本全部脱敏、无 O(N²) 退化且毫秒级完成', () => {
    expect(HUGE.length).toBeGreaterThan(500_000)
    const started = performance.now()
    const out200 = redact(HUGE, 200)
    const out400 = redact(HUGE, 400)
    const out2000 = redact(HUGE, 2000)
    const elapsed = performance.now() - started

    expect(elapsed).toBeLessThan(100)
    for (const [out, limit] of [[out200, 200], [out400, 400], [out2000, 2000]] as const) {
      expect(out.length).toBeLessThanOrEqual(limit)
      for (const fragment of CANARY_FRAGMENTS) expect(out, fragment).not.toContain(fragment)
    }
    expect(out200).toContain('[凭据已隐藏]')
    expect(out200).toContain('[用户目录]')
    expect(out2000).toContain('[用户目录]')
  })

  it('redact 对跨上限边界、超长未闭合引号、长前导空白与跨扫描上限（>16000 字符）都不漏出凭据', () => {
    const boundary = 'e'.repeat(190) + ' ' + SK
    const clipped = redact(boundary, 200)
    expect(clipped.length).toBeLessThanOrEqual(200)
    expect(clipped).toContain('[凭据已隐藏]')
    expect(clipped).not.toContain('PERF106')
    expect(clipped).not.toContain('sk-live')
    expect(clipped).not.toContain(SK)

    const unclosed = '{"access_token":"' + 'B'.repeat(500_000)
    const masked = redact(unclosed, 200)
    expect(masked).not.toContain('B'.repeat(50))
    expect(masked).toContain('[凭据已隐藏]')

    const padded = ' '.repeat(5000) + 'err ' + SK
    expect(redact(padded, 200)).toBe('err [凭据已隐藏]')

    // 明确词边界分隔且位于 2048–4000 区间内（max=4000 时扫描窗口为 16000）
    const longGhp = 'g'.repeat(2040) + ' ' + GHP + ' ' + 't'.repeat(500_000)
    const wide = redact(longGhp, 4000)
    expect(wide).toContain('[凭据已隐藏]')
    expect(wide).not.toContain('PERF106')
    expect(wide).not.toContain(GHP)
    expect(wide.length).toBeLessThanOrEqual(4000)

    // 真正跨越 16000 字符扫描上限边界的凭据（JSON 未闭合值与 Bearer 令牌均从 4000 内延伸过 16000 字符）
    const crossScanJson = 'p'.repeat(3950) + ' {"access_token":"' + 'PERF106' + 'Z'.repeat(20_000) + '"}'
    const wideJson = redact(crossScanJson, 4000)
    expect(wideJson.length).toBeLessThanOrEqual(4000)
    expect(wideJson).toContain('[凭据已隐藏]')
    expect(wideJson).not.toContain('PERF106')
    expect(wideJson).not.toContain('Z'.repeat(16))

    const crossScanBearer = 'p'.repeat(3970) + ' Bearer ' + 'PERF106' + 'Y'.repeat(20_000)
    const wideBearer = redact(crossScanBearer, 4000)
    expect(wideBearer.length).toBeLessThanOrEqual(4000)
    expect(wideBearer).toContain('[凭据已隐藏]')
    expect(wideBearer).not.toContain('PERF106')
    expect(wideBearer).not.toContain('Y'.repeat(16))

    // 位于 16000 扫描上限之后的令牌被前置截断裁掉且不回声
    const pastScan = 'g'.repeat(16_010) + ' ' + GHP
    const pastOut = redact(pastScan, 4000)
    expect(pastOut).toBe('g'.repeat(4000))
    expect(pastOut).not.toContain('PERF106')
  })

  it('privateNumber 500 KB 数字字母混合输入 O(1) 拦截且正常边界不误判', () => {
    const huge = '1234a '.repeat(90_000)
    const started = performance.now()
    expect(privateNumber(huge)).toBe(true)
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(50)
    expect(privateNumber('1234a')).toBe(false)
    expect(privateNumber('pin:1234')).toBe(true)
    expect(privateNumber('order.44.20.7946.0999')).toBe(true)
    expect(privateNumber('req_2026.12.16:a')).toBe(false)
  })

  it('publicAnswer 对 500 KB 混合凭据仍快速且不泄露令牌，输出受上限约束', () => {
    const started = performance.now()
    const out = publicAnswer(HUGE)
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(200)
    expect(out.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(out).not.toContain(SK)
    expect(out).not.toContain(GHP)
    expect(out).not.toContain('PERF106ACCESSVALUE')
    expect(out).not.toContain('PERF106JSONTOKEN')
    expect(out).not.toContain('PERF106BEARER')
  })
})

describe('W5-10 · 诊断大输入与导出上限', () => {
  it('超长 route 名在四处入口前置拒绝，10,000+ 键 meters 只取前 16 条且毫秒级', () => {
    const huge = '0'.repeat(500_000)
    const gates = performance.now()
    expect(isLiveRoute(huge)).toBe(false)
    expect(isValidRouteName(huge)).toBe(false)
    expect(validWaitRoute(huge)).toBeUndefined()
    expect(isShareableRequestId(huge)).toBe(false)
    expect(isDiagnosticId(huge)).toBe(false)
    expect(performance.now() - gates).toBeLessThan(50)

    const meters: Record<string, unknown> = {}
    for (let i = 0; i < 12_000; i++) {
      meters[`route-${i}`] = { eligible: i % 2 === 0, windows: [{ key: '5h', percent: 20, status: 'ok' }] }
    }
    const started = performance.now()
    const report = diagnosticReport({ route: { mode: huge, active: huge, lastUsed: huge, meters } })
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(200)
    expect(report.route?.meters.length).toBe(16)
    expect(report.route?.meters.map(meter => meter.route))
      .toEqual(Array.from({ length: 16 }, (_, i) => `route-${i}`))
    expect(report.route?.pick).toBeNull()
    expect(report.route?.lastEndpoint).toBeNull()
    expect(report.withheld).toContain('route.lastEndpoint')
  })

  it('liveRoute 对 500 KB 未知 meter reason 前置截断且不拖慢', () => {
    const started = performance.now()
    const hugeReason = liveRoute({
      pick: 'auto',
      apiVersion: 1,
      meters: { go: { eligible: false, reason: 'x'.repeat(500_000) } },
    })
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(100)
    expect(hugeReason.meters.go).toEqual({ eligible: false })

    const leading = liveRoute({
      pick: 'auto',
      apiVersion: 1,
      meters: { go: { eligible: false, reason: 'HTTP 429 ' + 'x'.repeat(500_000) } },
    })
    expect(leading.meters.go).toEqual({ eligible: false, reason: 'RATE_LIMITED' })
  })

  it('diagnosticReport 面对 500 KB 凭据/路径字段不回声任何敏感片段且耗时低', () => {
    const huge = HUGE
    const started = performance.now()
    const report = diagnosticReport({
      health: {
        target: 'desktop', mode: 'subscription', simulation: false, paired: true, pending: false, ready: true, write: true,
        alias: huge, code: huge, version: huge, error: huge,
        diagnostics: {
          state: 'ready', version: huge, flashAvailable: true, next: huge,
          capabilities: Array.from({ length: 40 }, (_, i) => ({
            id: i === 0 ? 'smart-flash.subscriptions' : huge,
            available: true,
            version: i === 0 ? '1.0.0' : huge,
          })),
        },
      },
      job: {
        id: huge, requestId: huge, state: 'failed', error: huge, sessionId: huge, result: huge, text: huge,
        startedAt: 1, updatedAt: 2, lastSeq: 3,
        activity: { kind: 'waiting', action: 'report', message: huge },
      },
      trace: {
        id: huge, state: 'failed', endpoint: huge, gap: false, error: huge,
        steps: [{ phase: 'queued', at: 1 }, { phase: huge, at: 2 }, { phase: 'failed', at: 3 }],
      },
      route: {
        simulation: false, mode: huge, active: huge, lastUsed: huge,
        meters: {
          [huge]: { eligible: true },
          go: { eligible: false, reason: huge, windows: [{ key: huge, percent: 20, status: huge }] },
        },
      },
    })
    const elapsed = performance.now() - started
    const text = JSON.stringify(report)
    for (const fragment of CANARY_FRAGMENTS) expect(text, fragment).not.toContain(fragment)
    expect(report.route?.meters.length).toBeLessThanOrEqual(16)
    expect(elapsed).toBeLessThan(200)
    expect(JSON.parse(JSON.stringify(report))).toEqual(report)

    const exported = diagnosticExportJson({
      state: 'failed', stage: 'bridge_status', summary: '原任务已失败。', next: '在 DSH 核对原任务结果，不要重发。',
      diagnostics: report,
    })
    expect(Buffer.byteLength(exported, 'utf8')).toBeLessThanOrEqual(MAX_DIAGNOSTIC_EXPORT_BYTES)
    expect(() => JSON.parse(exported)).not.toThrow()
    for (const fragment of CANARY_FRAGMENTS) expect(exported, fragment).not.toContain(fragment)
  })

  it('diagnosticExportJson 未超限时与 doctor 原格式逐字节一致', () => {
    const small = {
      state: 'completed', stage: 'bridge_status', summary: '原任务已完成。', next: '在 DSH 查看原任务结果。',
      mcp: { loaded: true, toolCount: 11, version: '0.4.108' },
      connection: { paired: true, write: true },
      diagnostics: diagnosticReport({
        job: { id: '3f2b8c1e-9a4d-4c2b-8e1f-0a9b8c7d6e5f', state: 'completed', startedAt: 1, updatedAt: 2 },
        trace: { id: '3f2b8c1e-9a4d-4c2b-8e1f-0a9b8c7d6e5f', state: 'completed', steps: [{ phase: 'completed', at: 2 }] },
      }),
    }
    const text = diagnosticExportJson(small)
    expect(text).toBe(JSON.stringify(small, null, 2) + '\n')
    expect(JSON.parse(text)).toEqual(small)
  })

  it('doctor --report 连接诊断超 64 KiB 时报错，不给出残缺的文件', () => {
    expect(MAX_DIAGNOSTIC_EXPORT_BYTES).toBe(65_536)
    const room = (filler: number) => ({ state: 'completed', filler: 'x'.repeat(filler) })
    const frame = Buffer.byteLength(diagnosticExportJson(room(0)), 'utf8')
    const full = diagnosticExportJson(room(MAX_DIAGNOSTIC_EXPORT_BYTES - frame))
    expect(Buffer.byteLength(full, 'utf8')).toBe(MAX_DIAGNOSTIC_EXPORT_BYTES)
    expect(() => diagnosticExportJson(room(MAX_DIAGNOSTIC_EXPORT_BYTES - frame + 1))).toThrow(RangeError)
    // 按 UTF-8 字节计，不按字符数。
    expect(() => diagnosticExportJson({ text: '汉'.repeat(MAX_DIAGNOSTIC_EXPORT_BYTES / 2) })).toThrow(RangeError)
  })

  it('每一项都撑到各自上限的回执，诊断仍远小于 64 KiB', () => {
    const name = (i: number) => String.fromCharCode(97 + i % 26) + String.fromCharCode(97 + Math.floor(i / 26))
    const segment = (i: number) => (name(i) + 'abcdefghij-abcdefghijkl-abcdefgh').slice(0, 32)
    const id = 'abcdefghijkl-abcdefghijkl-abcdefghijkl-abcdefghijkl-abcdefghijkl'.slice(0, 64)
    const report = diagnosticReport({
      health: {
        target: 'desktop', mode: 'subscription', simulation: false, paired: true, ready: true, write: true,
        diagnostics: {
          state: 'ready', version: 'v1234.1234.123456-canary.123456.123456', flashAvailable: true,
          capabilities: Array.from({ length: 200 }, (_, i) => ({ id: Array(4).fill(segment(i)).join('.'), available: false, version: 'v1234.1234.123456-canary.123456.123456' })),
        },
      },
      job: { id, state: 'uncertain', startedAt: 1.5, updatedAt: 9e15, lastSeq: Number.MAX_SAFE_INTEGER },
      trace: { id, endpoint: id, state: 'cancelling', gap: true, steps: Array.from({ length: 1024 }, (_, i) => ({ phase: i % 2 ? 'first-output' : 'running', at: 1 + i * 8.7e12 + 0.123 })) },
      route: {
        simulation: false, mode: 'auto', lastUsed: id,
        meters: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [(name(i) + '-abcdefghijklm-abcdefghijklmnopq').slice(0, 32), {
          eligible: false, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE',
          windows: Array.from({ length: 40 }, (_, k) => ({ key: `W${k}_abcdefghijklmnopqrstuvwxyz`.slice(0, 24), percent: 99.12345678901234, status: 'abcdefghijklmnopqrstuvwx' })),
        }])),
      },
    })
    expect(report.route?.meters.length).toBe(16)
    expect(report.connection?.capabilities?.length).toBeGreaterThan(20)
    expect(Buffer.byteLength(diagnosticExportJson(report), 'utf8')).toBeLessThan(MAX_DIAGNOSTIC_EXPORT_BYTES * 0.75)
  })
})
