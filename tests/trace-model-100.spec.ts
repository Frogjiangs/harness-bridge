/**
 * 0.4.100：TraceView 错误码补齐（Smart Flash 0.6.11 + Bridge 0.4.96）+
 * 轻度剪线抽离纯模型 src/client/trace-model.ts（零外部运行时依赖）+ 时间线模型边界直测。
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { traceErrorLabel as traceErrorLabelFromView } from '../src/client/TraceView.tsx'
import {
  ERROR_CATALOG,
  MAX_STEPS,
  buildTraceModel,
  classifyError,
  formatClockShort,
  formatDuration,
  formatWait,
  resolveEndpoint,
  safeEndpoint,
  safeId,
  traceErrorLabel,
  type JobTrace,
} from '../src/client/trace-model.ts'

const T0 = Date.UTC(2026, 11, 27, 1, 0, 0)

const NEW_CODES = [
  // Auth / credentials / login
  'AUTH', 'AUTH_FAILED', 'UNAUTHORIZED', 'INVALID_API_KEY', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL',
  // Permission / region
  'FORBIDDEN', 'PERMISSION_DENIED', 'REGION_UNAVAILABLE',
  // Billing / balance / quota / protection / rate
  'INSUFFICIENT_BALANCE', 'PAYMENT_REQUIRED', 'BILLING', 'PAYG_NOT_APPROVED',
  'QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'PROTECTION_LINE', 'AT_PROTECTION_LINE',
  // Provider / model / route view
  'PROVIDER_NOT_CONFIGURED', 'PROVIDER_REMOVED', 'LIVE_VIEW_INVALID',
  // Line fault / network / connection / empty / tool / upstream
  'ROUTE_FAULT', 'LINE_FAULT', 'NETWORK_ERROR', 'NETWORK', 'CONNECT', 'TRANSPORT',
  'CONNECTION_RESET', 'ECONNRESET', 'EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'SERVER', 'PI_AI_ERROR',
  'ABORTED', 'UND_ERR_CONNECT_TIMEOUT',
  // Smart Flash 0.6.11 live adapter codes
  'SMART_FLASH_LIVE_BUSY', 'SMART_FLASH_LIVE_CLOSED', 'SMART_FLASH_LIVE_BROKEN',
  'SMART_FLASH_LIVE_DIRECT_STREAM', 'SMART_FLASH_LIVE_NO_SESSION', 'SMART_FLASH_LIVE_CAPABILITY',
  'SMART_FLASH_LIVE_HISTORY', 'SMART_FLASH_LIVE_ENDPOINT', 'SMART_FLASH_LIVE_UNLICENSED',
  'SMART_FLASH_LIVE_NOT_ADMITTED', 'SMART_FLASH_LIVE_UNVERIFIED', 'SMART_FLASH_SUBSCRIPTION_UNAVAILABLE',
  // Bridge 0.4.96 connection / host / service HTTP codes
  'E_LINK_DISCONNECTED', 'LINK_LOST', 'LINK_FAILED', 'PAIR_REQUIRED',
  'FLASH_UNAVAILABLE', 'HOST_NOT_LOADED', 'CAPABILITY_UNAVAILABLE',
  'SERVICE_HTTP_401', 'SERVICE_HTTP_402', 'SERVICE_HTTP_403', 'SERVICE_HTTP_404', 'SERVICE_HTTP_408',
  'SERVICE_HTTP_429', 'SERVICE_HTTP_500', 'SERVICE_HTTP_502', 'SERVICE_HTTP_503', 'SERVICE_HTTP_504',
] as const

const REQUIRED_EXISTING_CODES = [
  'FOLDERS_OFF', 'FOLDER_NOT_FOUND', 'FOLDER_NOT_ALLOWED', 'QUEUE_FULL', 'PARALLEL_OFF',
  'WORKER_UNAVAILABLE', 'MODE_NARROWED', 'SUBSCRIPTION_ONLY', 'SUBSCRIPTION_NOT_CONFIGURED',
  'MODEL_NOT_FOUND', 'UPSTREAM_TIMEOUT',
] as const

describe('1. 轻度剪线架构边界：src/client/trace-model.ts 零外部运行时依赖', () => {
  it('trace-model.ts 存在且只导入 ../protocol.ts，不依赖 React / DOM / DSH / CSS / Node；TraceView.tsx 轻量渲染且保留公开导出', () => {
    const modelFile = fileURLToPath(new URL('../src/client/trace-model.ts', import.meta.url))
    expect(existsSync(modelFile)).toBe(true)
    const modelSrc = readFileSync(modelFile, 'utf8')
    expect([...modelSrc.matchAll(/^import\s[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])).toEqual(['../protocol.ts'])
    const protocolSrc = readFileSync(fileURLToPath(new URL('../src/protocol.ts', import.meta.url)), 'utf8')
    expect([...protocolSrc.matchAll(/^import\s/gm)]).toEqual([])
    expect(modelSrc).not.toMatch(/from\s+['"]@deepseek-ai\//)
    expect(modelSrc).not.toMatch(/from\s+['"]react(?:-dom)?['"]/)
    expect(modelSrc).not.toMatch(/from\s+['"]node:/)
    expect(modelSrc).not.toMatch(/\.css['"]/)
    expect(modelSrc).not.toMatch(/\b(?:document|window)\./)

    const viewFile = fileURLToPath(new URL('../src/client/TraceView.tsx', import.meta.url))
    const viewSrc = readFileSync(viewFile, 'utf8')
    const viewImports = [...viewSrc.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    expect(viewImports).toEqual(['react', './trace-model.ts', './i18n.ts'])
    expect(viewSrc.split(/\r?\n/).length).toBeLessThan(350)
    expect(traceErrorLabelFromView).toBe(traceErrorLabel)
  })
})

describe('2. Smart Flash 0.6.11 与 Bridge 0.4.96 公开错误码全量覆盖且不露裸英文', () => {
  it('所有新补错误码与既有核心任务错误码均命中中文文案，不落入未知原因且不露大写英文错误码', () => {
    for (const code of [...NEW_CODES, ...REQUIRED_EXISTING_CODES]) {
      const label = traceErrorLabel(code)
      expect(label, `${code} 缺少中文标签`).toBeDefined()
      expect(label!, `${code} 标签必须含中文`).toMatch(/\p{Script=Han}/u)
      expect(label!, `${code} 不得落入未知原因`).not.toMatch(/原因未知|未公开错误原因|未知错误/)
      expect(label!, `${code} 不得暴露裸英文错误码`).not.toMatch(/[A-Z]{2,}_[A-Z0-9_]+/)
      expect(traceErrorLabel(code.toLowerCase().replaceAll('_', '-')), `${code} 归一化不一致`).toBe(label)
      expect(traceErrorLabelFromView(code), `${code} 经 TraceView 转发一致`).toBe(label)

      const fact = classifyError(code)
      expect(fact, `${code} classifyError 必须命中`).not.toBeNull()
      expect(fact!.known, `${code} known=true`).toBe(true)
      expect(fact!.code, `${code} code`).toBe(code)
      expect(fact!.next, `${code} next 必须含中文`).toMatch(/\p{Script=Han}/u)
      expect(fact!.next, `${code} next 不得暴露裸英文错误码`).not.toMatch(/[A-Z]{2,}_[A-Z0-9_]+/)
    }
  })

  it('精确区分 preExec、timeout 与 SERVICE_HTTP_* 细粒度语义，未在目录中的任意英文仍安全隐藏', () => {
    for (const code of [
      'REGION_UNAVAILABLE', 'PERMISSION_DENIED', 'INVALID_CREDENTIAL', 'AUTH_FAILED',
      'PROVIDER_NOT_CONFIGURED', 'INSUFFICIENT_BALANCE', 'PROTECTION_LINE', 'SMART_FLASH_LIVE_BUSY',
      'SERVICE_HTTP_401', 'SERVICE_HTTP_402', 'SERVICE_HTTP_403', 'SERVICE_HTTP_404',
    ]) {
      expect(classifyError(code)?.preExec, `${code} preExec`).toBe(true)
    }

    expect(classifyError('REGION_UNAVAILABLE')?.label).toContain('地区不可用')
    expect(classifyError('SERVICE_HTTP_402')?.label).toBe('余额不足')
    expect(classifyError('SERVICE_HTTP_404')?.label).toBe('找不到模型')
    expect(classifyError('SERVICE_HTTP_504')).toMatchObject({
      known: true, code: 'SERVICE_HTTP_504', timeout: true, label: '上游网关超时（HTTP 504）',
    })
    expect(classifyError('UND_ERR_CONNECT_TIMEOUT')).toMatchObject({
      known: true, code: 'UND_ERR_CONNECT_TIMEOUT', timeout: true,
    })

    // 目录外 HTTP 状态码仍由兜底规则翻译，不回显任意文本
    expect(classifyError('HTTP_418')).toMatchObject({ known: true, code: 'HTTP_418', label: '上游请求被拒绝（HTTP 418）' })
    expect(classifyError('SERVICE_HTTP_507')).toMatchObject({ known: true, code: 'SERVICE_HTTP_507', label: '上游服务异常（HTTP 507）' })

    // 未知/敏感文本绝不进入 label 或 code
    const raw = classifyError('VENDOR_INTERNAL_SECRET_REASON: prompt body leaked')
    expect(raw).toMatchObject({
      known: false,
      code: null,
      label: '未公开错误原因（原始详情已隐藏）',
      timeout: false,
      preExec: false,
    })
    expect(ERROR_CATALOG.size).toBeGreaterThanOrEqual(180)
  })

  it('在途故障/断线类新错误码配 uncertain 状态时绝不鼓励重发，明确要求先在 DSH 核对', () => {
    for (const code of [
      'ROUTE_FAULT', 'LINE_FAULT', 'NETWORK_ERROR', 'TRANSPORT', 'CONNECTION_RESET', 'ECONNRESET',
      'EMPTY_RESPONSE', 'SMART_FLASH_LIVE_BROKEN', 'SMART_FLASH_LIVE_CLOSED', 'E_LINK_DISCONNECTED', 'LINK_LOST',
    ]) {
      const model = buildTraceModel({
        id: `job-${code.toLowerCase()}`,
        state: 'uncertain',
        error: code,
        steps: [
          { phase: 'queued', at: T0 },
          { phase: 'running', at: T0 + 200 },
          { phase: 'uncertain', at: T0 + 1_200 },
        ],
      }, T0 + 2_000)
      expect(model).not.toBeNull()
      expect(model!.errorFact?.known, code).toBe(true)
      expect(model!.nextStep, code).toMatch(/请勿重发|不要重发|勿盲目重发/)
      expect(model!.nextStep, code).toContain('DSH')
      expect(model!.nextStep, code).not.toMatch(/请重试|请重新发送|立即重发/)
    }
  })
})

describe('3. buildTraceModel 纯模型边界：缺口 / 超时 / 冲突 / 等待 / 脱敏', () => {
  it('缺口（gap）、空步骤、无效时间戳与时钟倒序绝不伪造 0 ms，准确标注未记录与时间有误', () => {
    const gapped = buildTraceModel({
      id: 'job-gap-100',
      state: 'completed',
      gap: true,
      steps: [
        { phase: 'queued', at: 0 },
        { phase: 'running', at: -10 },
        { phase: 'first-output', at: Number.NaN },
        { phase: 'completed', at: Number.POSITIVE_INFINITY },
      ],
    }, T0 + 5_000)
    expect(gapped).not.toBeNull()
    expect(gapped!.gap).toBe(true)
    expect(gapped!.nextTone).toBe('warn')
    expect(gapped!.facts).toEqual(['排队 未记录', '执行 未记录'])
    expect(gapped!.rows.map(r => r.at)).toEqual([null, null, null, null])
    expect(gapped!.rows.find(r => r.key === 'first-output')?.detail).toBe('已收到首个有效输出（首响耗时未知）')

    const skewed = buildTraceModel({
      id: 'job-skew-100',
      state: 'completed',
      steps: [
        { phase: 'queued', at: T0 + 4_000 },
        { phase: 'running', at: T0 + 2_000 },
        { phase: 'first-output', at: T0 + 1_500 },
        { phase: 'completed', at: T0 + 500 },
      ],
    }, T0 + 5_000)
    expect(skewed!.facts).toEqual(['排队 时间有误', '执行 时间有误'])
    expect(skewed!.rows.find(r => r.key === 'running')?.detail).toContain('耗时异常，按未知处理')
    expect(skewed!.rows.find(r => r.key === 'first-output')?.detail).toContain('耗时异常，按未知处理')
  })

  it('超时绝不判为成功（即使 state=completed）；新超时码 UND_ERR_CONNECT_TIMEOUT / SERVICE_HTTP_504 同样拦截', () => {
    for (const error of ['UPSTREAM_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'SERVICE_HTTP_504', 'SERVICE_HTTP_408']) {
      const m = buildTraceModel({
        id: `job-to-${error}`,
        state: 'completed',
        error,
        steps: [
          { phase: 'queued', at: T0 },
          { phase: 'running', at: T0 + 100 },
          { phase: 'completed', at: T0 + 30_000 },
        ],
      }, T0 + 31_000)
      expect(m!.isTimeout, error).toBe(true)
      expect(m!.hasConflict, error).toBe(true)
      expect(m!.effectiveState, error).toBe('timeout')
      expect(m!.tone, error).toBe('warn')
      expect(m!.rows.at(-1)?.title, error).toBe('超时未确认（不计为成功）')
      expect(m!.nextStep, error).toContain('不能视作成功')
    }

    for (const state of ['timeout', 'timed_out', 'timed-out', 'overdue']) {
      const m = buildTraceModel({ id: `job-${state}`, state, steps: [] }, T0)
      expect(m!.isTimeout, state).toBe(true)
      expect(m!.effectiveState, state).toBe('timeout')
      expect(m!.tone, state).not.toBe('ok')
      expect(m!.errorFact?.label, state).toContain('超时')
    }
  })

  it('终态冲突与非超时异常冲突均降级为 uncertain/warn，不显示绿色成功', () => {
    const stepConflict = buildTraceModel({
      id: 'job-step-conflict',
      state: 'completed',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 100 },
        { phase: 'failed', at: T0 + 800 },
      ],
    }, T0 + 1_000)
    expect(stepConflict!.hasConflict).toBe(true)
    expect(stepConflict!.effectiveState).toBe('uncertain')
    expect(stepConflict!.tone).toBe('warn')
    expect(stepConflict!.rows.at(-1)).toMatchObject({ title: '结束（含异常记录）', kind: 'warn' })
    expect(stepConflict!.errorFact?.label).toBe('时间线终态与任务状态不一致')

    const errConflict = buildTraceModel({
      id: 'job-err-conflict',
      state: 'completed',
      error: 'ROUTE_FAULT',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 100 },
        { phase: 'completed', at: T0 + 900 },
      ],
    }, T0 + 1_000)
    expect(errConflict!.hasConflict).toBe(true)
    expect(errConflict!.effectiveState).toBe('uncertain')
    expect(errConflict!.errorFact?.label).toBe('线路暂时故障')
  })

  it('stopConfirmed 仅对 uncertain 生效并保留原始错误原因；同毫秒 waiting 按出现顺序区分等会话空闲与等线路', () => {
    const base: JobTrace = {
      id: 'job-confirm',
      state: 'uncertain',
      error: 'SMART_FLASH_LIVE_BROKEN',
      steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 100 }, { phase: 'uncertain', at: T0 + 900 }],
    }
    const confirmed = buildTraceModel(base, T0 + 1_000, true)!
    expect(confirmed.nextTone).toBe('muted')
    expect(confirmed.nextStep).toBe('已确认停止，结果仍不明，不会自动重发。')
    expect(confirmed.errorFact?.code).toBe('SMART_FLASH_LIVE_BROKEN')
    expect(confirmed.errorFact?.label).toBe('订阅线路输出中途断开')

    const sameMsBefore = buildTraceModel({
      id: 'job-w-before',
      state: 'running',
      steps: [{ phase: 'queued', at: T0 }, { phase: 'waiting', at: T0 + 500 }, { phase: 'running', at: T0 + 500 }],
    }, T0 + 600)!
    expect(sameMsBefore.rows.map(r => r.title)).toEqual(['排队', '等会话空闲', '开始执行'])

    const sameMsAfter = buildTraceModel({
      id: 'job-w-after',
      state: 'running',
      steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 500 }, { phase: 'waiting', at: T0 + 500 }],
    }, T0 + 600)!
    expect(sameMsAfter.rows.map(r => r.title)).toEqual(['排队', '开始执行', '等线路'])
  })

  it('严格脱敏边界：拒绝原型继承、密钥前缀、私密字段、未知阶段，并有界处理超长 steps 与非法入参', () => {
    expect(buildTraceModel(null)).toBeNull()
    expect(buildTraceModel(undefined)).toBeNull()
    expect(buildTraceModel('not-a-record')).toBeNull()
    expect(buildTraceModel([])).toBeNull()

    const fakeSk = ['sk', 'live', 'demo', '123456'].join('-')
    const fakeGh = ['ghp', 'demo123456'].join('_')
    const fakeAws = ['AKIA', 'DEMO1234'].join('')
    const fakeJwt = ['eyJ', 'headerpayload'].join('')
    for (const token of [fakeSk, fakeGh, fakeAws, fakeJwt]) {
      expect(safeId(token)).toBeNull()
      expect(safeEndpoint(token)).toBeNull()
    }
    expect(resolveEndpoint(fakeSk, { endpoint: 'go-1' })).toBe('go-1')
    expect(resolveEndpoint('ollama-1', { endpoint: 'go-1' })).toBe('ollama-1')

    const proto = { id: 'proto-id', error: 'TIMEOUT', gap: true }
    const hostile = Object.assign(Object.create(proto), {
      id: fakeSk,
      state: 'failed',
      error: 'Prompt="私人内容" <think>secret</think> C:\\Users\\bob\\key',
      text: 'LEAK_TEXT',
      reasoning: 'LEAK_REASONING',
      steps: [
        { phase: 'queued', at: T0, prompt: 'LEAK_STEP_PROMPT' },
        { phase: 'agent_thought_chunk', at: T0 + 100, thought: 'LEAK_THOUGHT' },
        { phase: 'failed', at: T0 + 500 },
      ],
    })
    const model = buildTraceModel(hostile, T0 + 1_000)!
    const serialized = JSON.stringify(model)
    expect(model.safeId).toBeNull()
    expect(model.gap).toBe(false)
    expect(model.isTimeout).toBe(false)
    expect(model.errorFact?.known).toBe(false)
    expect(model.errorFact?.code).toBeNull()
    for (const forbidden of ['proto-id', fakeSk, '私人内容', 'secret', 'LEAK_TEXT', 'LEAK_REASONING', 'LEAK_STEP_PROMPT', 'LEAK_THOUGHT', 'agent_thought_chunk']) {
      expect(serialized).not.toContain(forbidden)
    }

    // 超长 steps 有界处理
    const hugeSteps = Array.from({ length: MAX_STEPS + 300 }, (_, i) => ({
      phase: i === 0 ? 'queued' : i === 1 ? 'running' : i === MAX_STEPS + 50 ? 'completed' : 'noise_phase',
      at: T0 + i * 10,
    }))
    const bounded = buildTraceModel({ id: 'job-max', state: 'running', steps: hugeSteps }, T0 + 10_000)!
    expect(bounded.safeId).toBe('job-max')
    expect(bounded.facts[0]).toBe('排队 10 ms')
    expect(JSON.stringify(bounded)).not.toContain('noise_phase')
  })

  it('时间与时长纯函数格式化边界稳定', () => {
    expect(formatDuration(0)).toBe('<1 ms')
    expect(formatDuration(250)).toBe('250 ms')
    expect(formatDuration(1_500)).toBe('1.5 秒')
    expect(formatDuration(60_000)).toBe('1 分')
    expect(formatDuration(65_000)).toBe('1 分 5 秒')
    expect(formatDuration(3_600_000)).toBe('1 小时')
    expect(formatDuration(3_660_000)).toBe('1 小时 1 分')
    expect(formatDuration(3_665_000)).toBe('1 小时 1 分 5 秒')
    expect(formatWait(500)).toBe('已等 <1 秒')
    expect(formatWait(18_000)).toBe('已等 18 秒')
    expect(formatWait(125_000)).toBe('已等 2 分 5 秒')
    expect(formatClockShort(T0)).toMatch(/^\d\d:\d\d:\d\d$/)
  })
})
