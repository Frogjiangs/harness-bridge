/**
 * 0.4.96：dshBusy 补齐桥内排队/在途任务盲区，以及轻度剪线模块 src/client/panel-errors.ts 边界守护。
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  STALE_REMEMBER_TEXT, STALE_REVIEW_TEXT, describeError, formatRememberFailure, isStaleRememberNotice,
  isStaleReviewError, meterReason,
} from '../src/client/panel-errors.ts'
import { createDesktopHealth } from '../src/health-report.ts'
import { hold, ok, openBridge, tag } from './r6/audit/s06/kit.ts'

describe('dshBusy 覆盖桥内排队中任务（不止看已开跑的 agent）', () => {
  it('即使所有 DSH 会话都报 idle，桥内还有排队/在途任务时 dshBusy 仍报 true，取消后归 false', async () => {
    const b = await openBridge({ parallel: { enabled: true, max: 1 }, flashTotal: 2 })
    onTestFinished(() => b.close())
    const health = createDesktopHealth({ handle: command => b.call(command) }, { rememberedMode: true, home: () => b.dir })

    const gate = Promise.withResolvers<void>()
    b.on('q-hold', hold('q-hold', gate.promise))
    b.on('q-wait', ok('q-wait'))

    const first = await b.call({ kind: 'submit', requestId: 'q-1', text: `任务一 ${tag('q-hold')}`, sessionId: 'new' }) as { id: string; state: string }
    const second = await b.call({ kind: 'submit', requestId: 'q-2', text: `任务二 ${tag('q-wait')}`, sessionId: 'new' }) as { id: string; state: string }
    expect(second.state).toBe('queued')

    // 强制模拟所有 DSH agent 均报告 idle（复现任务已在桥内排队、尚未起新会话或短暂空窗）
    const agents = b.host.ctx.agents
    const listSpy = vi.spyOn(agents, 'list').mockReturnValue([{ status: 'idle' }] as never)
    onTestFinished(() => listSpy.mockRestore())

    expect(await health()).toMatchObject({ dshBusy: true })

    // 取消两笔并放行，全部落终态后 dshBusy 回到 false
    await b.call({ kind: 'cancel', ids: [first.id, second.id] })
    gate.resolve()
    await vi.waitFor(async () => {
      expect(await health()).toMatchObject({ dshBusy: false })
    }, { timeout: 10_000 })
  })
})

describe('轻度剪线架构边界：src/client/panel-errors.ts 独立无 DSH/React 运行时依赖', () => {
  it('panel-errors.ts 存在且不导入 @deepseek-ai/* 或 react', () => {
    const file = fileURLToPath(new URL('../src/client/panel-errors.ts', import.meta.url))
    expect(existsSync(file)).toBe(true)
    const src = readFileSync(file, 'utf8')
    expect(src).not.toMatch(/from\s+['"]@deepseek-ai\//)
    expect(src).not.toMatch(/from\s+['"]react['"]/)
  })

  it('纯模块直接核验：meterReason、isStaleReviewError、formatRememberFailure、describeError', () => {
    for (const [code, expected] of [
      ['UNAUTHORIZED', '密钥失效'],
      ['INVALID_API_KEY', '密钥失效'],
      ['INVALID_CREDENTIAL', '密钥失效'],
      ['AUTH_FAILED', '密钥失效'],
      ['FORBIDDEN', '没权限'],
      ['PERMISSION_DENIED', '没权限'],
      ['REGION_UNAVAILABLE', '没权限'],
      ['AT_PROTECTION_LINE', '到保护线'],
      ['SERVICE_HTTP_503', '线路故障'],
      ['ROUTE_FAULT', '线路故障'],
      ['NETWORK_ERROR', '线路故障'],
      ['CONNECTION_RESET', '线路故障'],
      ['EMPTY_RESPONSE', '线路故障'],
      ['UPSTREAM_TIMEOUT', '读取失败 · 点 ↻ 重试'],
    ] as const) {
      expect(meterReason(code)).toBe(expected)
    }

    expect(isStaleReviewError(new Error('STALE_REVIEW'))).toBe(true)
    expect(isStaleReviewError(new Error(`${STALE_REVIEW_TEXT}。`))).toBe(true)
    expect(isStaleReviewError(new Error('client api: harnessBridge/request failed: Failed to fetch'))).toBe(false)

    expect(isStaleRememberNotice('STALE_REMEMBER_VIEW')).toBe(true)
    expect(isStaleRememberNotice(STALE_REMEMBER_TEXT)).toBe(true)
    expect(formatRememberFailure('记住这台电脑', STALE_REMEMBER_TEXT)).toContain('已自动刷新')
    expect(describeError(new Error('INVALID_FOLDERS'))).toContain('文件夹开关')
  })
})
