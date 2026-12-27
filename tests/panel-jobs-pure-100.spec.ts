/**
 * 0.4.100：轻度剪线 Block 3 — src/client/panel-jobs.ts 架构边界守护 + 纯任务/状态/核实逻辑直测。
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ACTIVE_STATES, BATCH_UNCONFIRMED, CAPABILITY_NAMES, CLEANUP_SKIPS, FOLDERS_SCOPE, JOB_LIMIT, JOB_PREVIEW,
  JOB_STATES, LIVE_MODEL, LIVE_PROVIDER, LIVE_SCOPE, NEVER_SENT, PARALLEL_CHOICES, PARALLEL_LIMIT,
  QUICK_ALIASES, RAW_SESSION_UUID, SECRET_PREFIX, STOP_CONFIRMED, acceptBlockReason, aliasProblem, anyOf,
  batchOutcome, batchOutcomeNotice, bridgeStatusSummary, canInterruptRead, cancelFeedback,
  cleanableWorkerCount, cleanupText, connectionChip, disconnectGuidanceModel, enableBlockReason, endedLink,
  formatGrantSession, formatRememberedTime, hasNextReview, heldUsage, humanSessionName, inWorker,
  isHostDiagnostics, isLiveModel, isSessionName, isSimulated, jobMeta, jobReason, jobWaitLine, linkKey,
  maySend, normalizeCode, parallelChoices, parallelLabel, parallelNow, parallelOf, parallelUpTo, placeOf,
  projectJobs, pruneBatchReview, rememberGrantKey, rememberIneligibleText, reviewBlocked, reviewLifted,
  sameReasonAbove, startedHere, startedText, stillAllowedActions, stopConfirmed, taskEndpoint, taskLoad,
  urgency, waiting, waitingForRoute, workerAccess,
  type BatchReview, type BatchReviewTarget, type BridgeJob, type BridgeView, type HostDiagnostics,
} from '../src/client/panel-jobs.ts'

const T0 = Date.UTC(2026, 11, 27, 10, 0, 0)
const UUID = '12345678-1234-4123-8123-123456789abc'

function makeHost(over: Partial<HostDiagnostics> = {}): HostDiagnostics {
  return {
    bridgeVersion: '0.4.100',
    flashAvailable: true,
    capabilities: [{ id: 'smart-flash.subscriptions', available: true, version: '0.3.1' }],
    ...over,
  }
}

function makeView(over: Partial<BridgeView> = {}): BridgeView {
  return {
    simulation: false,
    sessionId: 'sess-main',
    available: true,
    busy: false,
    model: LIVE_MODEL,
    provider: LIVE_PROVIDER,
    enabled: true,
    alias: 'alpha-1',
    connected: true,
    allowSend: true,
    host: makeHost(),
    jobs: [],
    ...over,
  }
}

function makeJob(over: Partial<BridgeJob> = {}): BridgeJob {
  return {
    id: 'job-1',
    state: 'running',
    updatedAt: T0 - 5_000,
    startedAt: T0 - 15_000,
    sessionId: 'sess-main',
    ...over,
  }
}

describe('轻度剪线架构边界：src/client/panel-jobs.ts 独立无 DSH/React/DOM/样式依赖', () => {
  it('panel-jobs.ts 存在且运行时导入只包含 ./panel-errors.ts 与 ./panel-meters.ts', () => {
    const file = fileURLToPath(new URL('../src/client/panel-jobs.ts', import.meta.url))
    expect(existsSync(file)).toBe(true)
    const src = readFileSync(file, 'utf8')
    const runtimeImports = [...src.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    expect(runtimeImports).toEqual(['./panel-errors.ts', './panel-meters.ts'])
    expect(src).not.toMatch(/from\s+['"]@deepseek-ai\//)
    expect(src).not.toMatch(/from\s+['"]react(?:-dom)?['"]/)
    expect(src).not.toMatch(/\.css['"]/)
    expect(src).not.toMatch(/^(?:import|export)\s(?!type\s)[^'"]*['"]\.\/remote\.ts['"]/m)
    expect(src).not.toMatch(/\b(?:document|window)\./)
  })

  it('关键常量导出完整且语义稳定', () => {
    expect(LIVE_PROVIDER).toBe('smart-flash-live')
    expect(LIVE_MODEL).toBe('flash-1214')
    expect(LIVE_SCOPE).toContain('真实订阅')
    expect(FOLDERS_SCOPE).toContain('当前会话')
    expect(QUICK_ALIASES.length).toBeGreaterThanOrEqual(2)
    expect(JOB_STATES.get('running')?.cancellable).toBe(true)
    expect(STOP_CONFIRMED).toEqual({ label: '已确认停止', tone: 'muted' })
    expect([...ACTIVE_STATES]).toEqual(['queued', 'running', 'cancelling'])
    expect(CAPABILITY_NAMES.get('smart-flash.subscriptions')).toContain('Smart Flash')
    expect(JOB_LIMIT).toBe(20)
    expect(JOB_PREVIEW).toBe(4)
    expect(PARALLEL_LIMIT).toBe(9999)
    expect(PARALLEL_CHOICES).toContain(PARALLEL_LIMIT)
    expect(NEVER_SENT.has('WORKER_UNAVAILABLE')).toBe(true)
    expect(RAW_SESSION_UUID.test(UUID)).toBe(true)
    expect(RAW_SESSION_UUID.test(`session-${UUID}`)).toBe(true)
    expect(CLEANUP_SKIPS.length).toBeGreaterThanOrEqual(6)
    expect(SECRET_PREFIX.test('sk-123456')).toBe(true)
    expect(BATCH_UNCONFIRMED.tone).toBe('warn')
  })
})

describe('canInterruptRead 与并行选择文案', () => {
  it('停止与撤权操作可以打断正在进行的读取，启用/放行操作不能打断', () => {
    expect(canInterruptRead({ kind: 'cancel', id: 'j1' })).toBe(true)
    expect(canInterruptRead({ kind: 'disconnect' })).toBe(true)
    expect(canInterruptRead({ kind: 'disconnect-manual' })).toBe(true)
    expect(canInterruptRead({ kind: 'disable' })).toBe(true)
    expect(canInterruptRead({ kind: 'forgetDevice' })).toBe(true)
    expect(canInterruptRead({ kind: 'clear-revoked', version: 1 })).toBe(true)
    expect(canInterruptRead({ kind: 'pair', id: 'p1', accept: false, allowSend: false })).toBe(true)
    expect(canInterruptRead({ kind: 'parallel', enabled: false, max: 4 })).toBe(true)
    expect(canInterruptRead({ kind: 'folders', enabled: false })).toBe(true)

    expect(canInterruptRead({ kind: 'read' })).toBe(false)
    expect(canInterruptRead({ kind: 'enable', alias: 'demo' })).toBe(false)
    expect(canInterruptRead({ kind: 'remember', allowSend: true })).toBe(false)
    expect(canInterruptRead({ kind: 'reconcile', id: 'j1' })).toBe(false)
    expect(canInterruptRead({ kind: 'reconcile-batch', binding: 'b1', ids: ['j1'] })).toBe(false)
    expect(canInterruptRead({ kind: 'workers-cleanup' })).toBe(false)
    expect(canInterruptRead({ kind: 'pair', id: 'p1', accept: true, allowSend: false })).toBe(false)
    expect(canInterruptRead({ kind: 'parallel', enabled: true, max: 4 })).toBe(false)
    expect(canInterruptRead({ kind: 'folders', enabled: true })).toBe(false)
  })

  it('parallelChoices / parallelLabel / parallelUpTo / parallelNow 覆盖自定义值与不限上限', () => {
    expect(parallelChoices(4)).toBe(PARALLEL_CHOICES)
    expect(parallelChoices(5)[0]).toBe(5)
    expect(parallelChoices(0)).toBe(PARALLEL_CHOICES)
    expect(parallelLabel(8)).toBe('8')
    expect(parallelLabel(PARALLEL_LIMIT)).toBe('不限（自动跟订阅）')
    expect(parallelUpTo(4)).toBe('最多同时用 4 个工作会话')
    expect(parallelUpTo(PARALLEL_LIMIT)).toContain('不限')
    expect(parallelNow(8, 0)).toContain('暂无可用名额')
    expect(parallelNow(PARALLEL_LIMIT, 3)).toContain('最多 3 个')
    expect(parallelNow(8, 2)).toContain('现在最多同时 2 个')
  })
})

describe('humanSessionName / formatGrantSession / aliasProblem / normalizeCode', () => {
  it('humanSessionName 隐藏 UUID 与“主会话”占位词，并按宿主→目录→非 UUID 会话号回退', () => {
    expect(isSessionName(undefined)).toBe(false)
    expect(isSessionName('主会话')).toBe(false)
    expect(isSessionName(UUID)).toBe(false)
    expect(isSessionName(`session-${UUID}`)).toBe(false)
    expect(isSessionName('代码重构')).toBe(true)

    expect(humanSessionName('  后端调试  ', UUID)).toBe('后端调试')
    expect(humanSessionName('主会话', UUID, () => '前端排查')).toBe('前端排查')
    expect(humanSessionName(UUID, UUID, () => `session-${UUID}`)).toBeUndefined()
    expect(humanSessionName(undefined, 'dev-main')).toBe('dev-main')
  })

  it('formatGrantSession 与 formatRememberedTime 隐藏裸 UUID 但保留真实命名为“主会话”的标题', () => {
    expect(formatGrantSession({ sessionId: UUID, isCurrentSession: true, write: true })).toBe('当前会话')
    expect(formatGrantSession({ sessionId: UUID, sessionLabel: '日常', isCurrentSession: true, write: true })).toBe('当前会话（日常）')
    expect(formatGrantSession({ sessionId: UUID, isCurrentSession: false, write: false }, () => '主会话')).toBe('主会话')
    expect(formatGrantSession({ sessionId: 'sess-1', sessionLabel: '主活', isCurrentSession: false, write: true })).toBe('主活（sess-1）')
    expect(formatGrantSession({ sessionId: UUID, isCurrentSession: false, write: false })).toBe('主会话（未命名）')

    expect(formatRememberedTime(undefined)).toBe('早期版本记录')
    expect(formatRememberedTime(Number.NaN)).toBe('早期版本记录')
    expect(formatRememberedTime(T0)).not.toBe('早期版本记录')
  })

  it('aliasProblem 拦截空白、密钥前缀、超长与控制字符，normalizeCode 规范全角与分隔符', () => {
    expect(aliasProblem('   ')).toBe('请填写会话别名。')
    expect(aliasProblem('sk-live-secret')).toContain('密钥或令牌')
    expect(aliasProblem('ghp_abcdef123456')).toContain('密钥或令牌')
    expect(aliasProblem('Bearer token123')).toContain('密钥或令牌')
    expect(aliasProblem('AKIAIOSFODNN7EXAMPLE')).toContain('密钥或令牌')
    expect(aliasProblem('eyJhbGciOiJIUzI1NiJ9')).toContain('密钥或令牌')
    expect(aliasProblem('a'.repeat(33))).toBe('别名最多 32 个字符。')
    expect(aliasProblem('😀'.repeat(32))).toBeNull()
    expect(aliasProblem('abc\ndef')).toBe('别名只能使用可见字符。')
    expect(aliasProblem('abc\u200bdef')).toBe('别名只能使用可见字符。')
    expect(aliasProblem('日常调试')).toBeNull()

    expect(normalizeCode(' １２３-４５６ · ')).toBe('123456')
    expect(normalizeCode('ab_cd.ef')).toBe('ABCDEF')
  })

  it('rememberGrantKey 忽略 pendingReviewCount 波动，rememberIneligibleText 转写原因', () => {
    const base = {
      hasCompletedJob: true, eligible: true, needsRememberedArg: false,
      grant: { sessionId: 's1', isCurrentSession: true, write: true, rememberedAt: T0, pendingReviewCount: 1 },
    }
    const updated = { ...base, grant: { ...base.grant, pendingReviewCount: 3 } }
    expect(rememberGrantKey(base)).toBe(rememberGrantKey(updated))
    expect(rememberGrantKey({ ...base, cleanupPending: true })).not.toBe(rememberGrantKey(base))
    expect(rememberGrantKey({ hasCompletedJob: false, eligible: false, needsRememberedArg: false, unreadableRecord: true })).toBe('unreadable')
    expect(rememberGrantKey(undefined)).toBe('none')
    expect(rememberIneligibleText('device-record-unreadable')).toContain('读不懂的旧授权')
    expect(rememberIneligibleText('permission-bypass')).toContain('完全权限')
  })
})

describe('bridgeStatusSummary / connectionChip / maySend / workerAccess', () => {
  it('区分手动写权限与记住本机并发权限', () => {
    const manualWrite = makeView({
      remembered: true,
      sessionLinks: { manual: 'write', remembered: 'read' },
      remember: {
        hasCompletedJob: true, eligible: true, needsRememberedArg: false,
        grant: { sessionId: 'sess-main', isCurrentSession: true, write: false },
      },
    })
    expect(maySend(manualWrite)).toBe(true)
    expect(workerAccess(manualWrite)).toBe(false)

    const grantWrite = makeView({
      remembered: true, connected: false,
      sessionLinks: { manual: 'off', remembered: 'off' },
      remember: {
        hasCompletedJob: true, eligible: true, needsRememberedArg: false,
        grant: { sessionId: 'sess-main', isCurrentSession: true, write: true },
      },
    })
    expect(workerAccess(grantWrite)).toBe(true)
    expect(maySend(grantWrite)).toBe(true)
  })

  it('bridgeStatusSummary 覆盖不可用、待核实、配对、到期、并发忙碌、记住本机待命与断开原因', () => {
    expect(bridgeStatusSummary(makeView({
      available: false, host: makeHost({ flashAvailable: false }),
    }), T0)).toEqual({ label: 'Smart Flash 未加载', tone: 'err' })

    expect(bridgeStatusSummary(makeView({
      available: false, provider: 'other', model: 'm1',
    }), T0)).toEqual({ label: '需切到 Flash 1214', tone: 'warn' })

    expect(bridgeStatusSummary(makeView({
      available: false, reason: 'permission-bypass',
    }), T0)).toEqual({ label: '权限过高 · 已拒绝', tone: 'err' })

    expect(bridgeStatusSummary(makeView({
      pending: { id: 'p1', code: '123456' },
    }), T0)).toEqual({ label: '等你处理 · 待确认配对', tone: 'warn' })

    expect(bridgeStatusSummary(makeView({
      expiresAt: T0 - 1_000,
    }), T0)).toEqual({ label: '等你处理 · 授权已到期', tone: 'err' })

    expect(bridgeStatusSummary(makeView({
      jobs: [
        makeJob({ id: 'j1', state: 'uncertain', needsReview: true }),
        makeJob({ id: 'j2', state: 'uncertain', needsReview: true }),
      ],
    }), T0)).toEqual({ label: '等你处理 · 2 笔待核实', tone: 'warn' })

    expect(bridgeStatusSummary(makeView({
      jobs: [makeJob({ id: 'j1', state: 'running' })],
      parallel: { enabled: true, max: 4, running: 1, queued: 0, available: true, effective: 4 },
    }), T0)).toEqual({ label: '已连接 T3 · 可继续派', tone: 'ok' })

    expect(bridgeStatusSummary(makeView({
      jobs: [makeJob({ id: 'j1', state: 'running' })],
      parallel: { enabled: false, max: 4, running: 0, queued: 0 },
    }), T0)).toEqual({ label: '已连接 T3 · 忙碌中', tone: 'warn' })

    expect(bridgeStatusSummary(makeView({
      connected: false, remembered: true, allowSend: true,
    }), T0)).toEqual({ label: '随时可用 · T3 发单时自动连上', tone: 'ok' })

    expect(bridgeStatusSummary(makeView({
      connected: false, remembered: true, allowSend: true, busy: true,
    }), T0)).toEqual({ label: '已记住本机 · 忙碌中', tone: 'warn' })

    expect(bridgeStatusSummary(makeView({
      connected: false, lastLink: { reason: 'link-lost', endedAt: T0 - 10_000 },
    }), T0)).toEqual({ label: '当前已断开 · 连接意外中断', tone: 'warn' })

    expect(bridgeStatusSummary(makeView({
      enabled: false, connected: false,
    }), T0)).toEqual({ label: '未连接', tone: 'muted' })

    const rememberedDetail = connectionChip({
      view: makeView({ connected: false, remembered: true, allowSend: false }),
      expiredNow: false, cause: null, jobCount: 0, needsReview: false, reviewCount: 0,
      down: undefined, canParallelDispatch: false, flashMissing: false, reconnectWhileBusy: false,
      liveModel: true, live: true, hasLoad: false, unfinished: false,
    })
    expect(rememberedDetail).toEqual({ label: '已记住本机 · 只能查看', tone: 'ok', detail: '现在没有 T3 连着' })
  })
})

describe('taskLoad / jobMeta / jobReason / placeOf / projectJobs', () => {
  it('taskLoad 精确合并主会话与并行工作会话的在跑、等线路、正在停和排队计数', () => {
    const view = makeView({
      parallel: { enabled: true, max: 6, running: 3, queued: 2, waiting: 1, stopping: 1 },
      jobs: [
        makeJob({ id: 'own-run', state: 'running', sessionId: 'sess-main' }),
        makeJob({ id: 'own-q', state: 'queued', sessionId: 'sess-main' }),
        makeJob({ id: 'w-wait', state: 'running', worker: true, sessionId: 'w1', waiting: { reason: 'capacity', route: 'go', since: T0 - 4_000 } }),
        makeJob({ id: 'w-stop', state: 'running', worker: true, sessionId: 'w2', stopping: true }),
      ],
    })
    expect(taskLoad(view)).toEqual(['在跑 2', '等线路 1', '正在停 1', '排队 3'])
    expect(taskLoad(makeView({ jobs: [] }))).toEqual([])
  })

  it('jobMeta / waitingForRoute / stopConfirmed / jobReason 与 traceErrorLabel 回调解耦工作', () => {
    const waitingJob = makeJob({ state: 'running', waiting: { reason: 'rate_limited', route: 'ollama', since: T0 - 3_000 } })
    expect(waitingForRoute(waitingJob)).toBe(true)
    expect(jobMeta(waitingJob)).toEqual({ label: '等线路', tone: 'muted', cancellable: true })

    const stoppingJob = makeJob({ state: 'running', stopping: true })
    expect(jobMeta(stoppingJob)).toEqual({ label: '正在停', tone: 'warn' })

    const confirmed = makeJob({ state: 'uncertain', reviewed: true, needsReview: false, error: 'PREVIOUS_OWNER_LOST' })
    expect(stopConfirmed(confirmed)).toBe(true)
    expect(jobMeta(confirmed)).toEqual(STOP_CONFIRMED)
    expect(jobReason(confirmed)).toBe('结果仍不明，不会自动重发')

    const customErr = makeJob({ state: 'failed', error: 'CUSTOM_TRACE_CODE' })
    expect(jobReason(customErr, code => code === 'CUSTOM_TRACE_CODE' ? '来自外部映射的中文原因' : undefined))
      .toBe('来自外部映射的中文原因')
    expect(jobReason(makeJob({ state: 'failed', error: 'WORKER_UNAVAILABLE' }))).toContain('工作会话')
    expect(jobMeta(makeJob({ state: 'weird' }))).toBeUndefined()
  })

  it('placeOf / startedHere / taskEndpoint / sameReasonAbove / jobWaitLine 边界准确', () => {
    const view = makeView({
      workers: [{ sessionId: 'w-1', title: '子会话一', state: 'running' }],
    })
    const workerJob = makeJob({ id: 'jw', worker: true, sessionId: 'w-1', trace: { id: 'jw', state: 'running', steps: [], endpoint: 'go/flash' } })
    const mismatchedTrace = makeJob({ id: 'jm', trace: { id: 'other', state: 'running', steps: [], endpoint: 'go/flash' } })
    const neverSent = makeJob({ id: 'jns', state: 'failed', error: 'QUEUE_FULL' })
    const ownerDone = makeJob({ id: 'jo', state: 'completed' })

    expect(inWorker(workerJob)).toBe(true)
    expect(placeOf(workerJob, view, true)).toBe('子会话一')
    expect(placeOf(makeJob({ worker: true, sessionId: 'w-gone', title: '旧标题' }), view, true)).toBe('旧标题')
    expect(placeOf(makeJob({ worker: true, sessionId: 'w-gone' }), view, true)).toBe('工作会话')
    expect(placeOf(ownerDone, view, true)).toBe('本会话')
    expect(placeOf(ownerDone, view, false)).toBeUndefined()
    expect(startedHere(neverSent)).toBe(false)
    expect(placeOf(neverSent, view, true)).toBeUndefined()
    expect(taskEndpoint(workerJob)).toBe('go/flash')
    expect(taskEndpoint(mismatchedTrace)).toBe('')
    expect(startedText(workerJob)).toMatch(/提交$/)
    expect(startedText(makeJob({ startedAt: undefined }))).toBe('')

    const dup1 = makeJob({ id: 'd1', state: 'failed', error: 'QUEUE_FULL' })
    const dup2 = makeJob({ id: 'd2', state: 'failed', error: 'QUEUE_FULL' })
    expect(sameReasonAbove([dup1, dup2], dup2, () => false)).toBe(true)
    expect(sameReasonAbove([dup1, dup2], dup2, id => id === 'd1')).toBe(false)

    expect(jobWaitLine(makeJob({ state: 'queued', position: 2 }), T0)).toBe('排第 2 位 · 并发已满，等空出工作会话')
    expect(urgency(makeJob({ state: 'uncertain', needsReview: true }))).toBe(0)
    expect(urgency(makeJob({ state: 'running' }))).toBe(1)
    expect(urgency(makeJob({ state: 'completed' }))).toBe(2)
    expect(waiting(makeJob({ state: 'queued' }))).toBe(1)
    expect(waiting(makeJob({ state: 'running' }))).toBe(0)
  })

  it('projectJobs 按紧急度排序、折叠多笔排队并保留搜索命中和聚焦行', () => {
    const view = makeView({
      parallel: { enabled: true, max: 4, running: 1, queued: 2 },
      jobs: [
        makeJob({ id: 'done-1', state: 'completed', updatedAt: T0 - 100 }),
        makeJob({ id: 'q-1', state: 'queued', updatedAt: T0 - 200 }),
        makeJob({ id: 'q-2', state: 'queued', updatedAt: T0 - 300 }),
        makeJob({ id: 'rev-1', state: 'uncertain', needsReview: true, updatedAt: T0 - 400 }),
        makeJob({ id: 'run-1', state: 'running', updatedAt: T0 - 500 }),
      ],
    })
    const p = parallelOf(view)
    const proj = projectJobs({
      view, parallel: p, find: null, showQueue: false, showAll: false,
      focusedJob: 'q-2', confirmingId: undefined, openTraces: [],
    })
    expect(proj.ordered.map(j => j.id)).toEqual(['rev-1', 'run-1', 'q-1', 'q-2', 'done-1'])
    expect(proj.queueFolded.has('q-1')).toBe(true)
    expect(proj.queueFolded.has('q-2')).toBe(false)

    const searched = projectJobs({
      view, parallel: p, find: 'q-1', showQueue: false, showAll: false,
      focusedJob: undefined, confirmingId: undefined, openTraces: [],
    })
    expect(searched.matches?.has('q-1')).toBe(true)
    expect(searched.queueFolded.size).toBe(0)
  })
})

describe('reviewLifted / hasNextReview / batchOutcome / reviewBlocked / pruneBatchReview', () => {
  it('reviewLifted 同时覆盖主会话解除、历史滑出窗口和工作会话解除', () => {
    const prev = makeView({
      jobs: [makeJob({ id: 'r1', state: 'uncertain', needsReview: true })],
    })
    expect(reviewLifted(makeView({ jobs: [makeJob({ id: 'r1', state: 'uncertain', needsReview: false })] }), prev, 'r1')).toBe(true)
    expect(reviewLifted(makeView({ jobs: [] }), prev, 'r1')).toBe(true)
    expect(reviewLifted(makeView({ jobs: [makeJob({ id: 'r1', state: 'uncertain', needsReview: true })] }), prev, 'r1')).toBe(false)
    expect(reviewLifted(makeView({ sessionId: 'other', jobs: [] }), prev, 'r1')).toBe(false)

    const workerPrev = makeView({
      enabled: false,
      workerOf: { mainSessionId: 'sess-main', state: 'review', pendingReviewJobId: 'r1' },
    })
    expect(reviewLifted(makeView({
      enabled: false,
      workerOf: { mainSessionId: 'sess-main', state: 'idle' },
    }), workerPrev, 'r1')).toBe(true)
    expect(reviewLifted(makeView({
      enabled: false,
      workerOf: { mainSessionId: 'sess-other', state: 'idle' },
    }), workerPrev, 'r1')).toBe(false)
  })

  it('batchOutcome 严格校验回执一致性、顺序、绑定标记与同会话后续待核实', () => {
    const targets: BatchReviewTarget[] = [
      { id: 'r1', place: '本会话', started: '10:00' },
      { id: 'r2', place: '子活二', started: '10:01' },
      { id: 'r3', place: '子活三', started: '10:02' },
    ]
    const prev = makeView({
      reviewBatch: 'b-1',
      jobs: [
        makeJob({ id: 'r1', state: 'uncertain', needsReview: true, sessionId: 'sess-main' }),
        makeJob({ id: 'r2', state: 'uncertain', needsReview: true, worker: true, sessionId: 'w-2' }),
        makeJob({ id: 'r3', state: 'uncertain', needsReview: true, worker: true, sessionId: 'w-3' }),
      ],
    })
    const next = makeView({
      reviewBatch: 'b-1',
      reviewResults: [
        { id: 'r1', state: 'released' },
        { id: 'r2', state: 'held' },
        { id: 'r3', state: 'released' },
      ],
      jobs: [
        makeJob({ id: 'r1', state: 'uncertain', needsReview: false, sessionId: 'sess-main' }),
        makeJob({ id: 'r1-next', state: 'uncertain', needsReview: true, sessionId: 'sess-main' }),
        makeJob({ id: 'r2', state: 'uncertain', needsReview: true, worker: true, sessionId: 'w-2' }),
        // r3 aged out of window -> still accepted as ok because its session has no pending review
      ],
    })
    expect(hasNextReview(next, prev, 'r1')).toBe(true)
    expect(hasNextReview(next, prev, 'r2')).toBe(false)
    expect(batchOutcome(next, prev, targets)).toEqual({ ok: 1, held: 1, more: 1, lastError: '' })

    // Contradiction: host claims released, yet row still says needsReview: true -> undefined (unconfirmed)
    const contradicted = makeView({
      reviewBatch: 'b-1',
      reviewResults: [
        { id: 'r1', state: 'released' },
        { id: 'r2', state: 'held' },
        { id: 'r3', state: 'failed' },
      ],
      jobs: [makeJob({ id: 'r1', state: 'uncertain', needsReview: true, sessionId: 'sess-main' })],
    })
    expect(batchOutcome(contradicted, prev, targets)).toBeUndefined()
    // Mismatched binding -> undefined
    expect(batchOutcome({ ...next, reviewBatch: 'b-2' }, prev, targets)).toBeUndefined()

    expect(batchOutcomeNotice({ ok: 3, held: 0, more: 0, lastError: '' }, 3, true))
      .toEqual({ tone: 'ok', text: '已放开 3 个会话。原任务不会自动重发。' })
    expect(batchOutcomeNotice({ ok: 1, held: 1, more: 1, lastError: '' }, 3, true).text)
      .toContain('状态有变，跳过 1 个，1 个另有任务待核实')
    expect(batchOutcomeNotice({ ok: 0, held: 0, more: 0, lastError: '超时' }, 2, false))
      .toEqual({ tone: 'err', text: '已放开 0/2 个会话，另有 2 笔未解除：超时。' })
  })

  it('reviewBlocked 与 pruneBatchReview：主会话忙碌不阻挡独立工作会话核实', () => {
    const busyView = makeView({ busy: true })
    const ownerJob = makeJob({ id: 'o1', state: 'uncertain', needsReview: true })
    const workerJob = makeJob({ id: 'w1', state: 'uncertain', needsReview: true, worker: true, sessionId: 'ws-1' })
    const bgWorkerJob = makeJob({ id: 'w2', state: 'uncertain', needsReview: true, worker: true, sessionId: 'ws-2', backgroundActive: true })

    expect(reviewBlocked(busyView, ownerJob)).toBe(true)
    expect(reviewBlocked(busyView, workerJob)).toBe(false)
    expect(reviewBlocked(busyView, bgWorkerJob)).toBe(true)

    const openList: BatchReview = {
      binding: 'b-1',
      items: [
        { id: 'o1', place: '本会话', started: '10:00' },
        { id: 'w1', place: '子活一', started: '10:01' },
        { id: 'gone', place: '已消失', started: '10:02' },
      ],
    }
    const pruned = pruneBatchReview(openList, busyView, [ownerJob, workerJob])
    expect(pruned).toEqual({
      binding: 'b-1',
      items: [
        { id: 'o1', place: '本会话', started: '10:00', held: true },
        { id: 'w1', place: '子活一', started: '10:01' },
      ],
    })
    expect(pruneBatchReview(pruned!, busyView, [ownerJob, workerJob])).toBeUndefined()
    expect(pruneBatchReview(pruned!, busyView, [])).toBeNull()
  })
})

describe('heldUsage / cleanupText / 其余辅助函数', () => {
  it('heldUsage 保留同授权订阅读数、过滤按量线路，在授权变化或过期时清空', () => {
    const host = makeHost()
    const viewWithRoute = makeView({
      expiresAt: T0 + 60_000,
      route: {
        simulation: false, mode: 'auto', protocol: 1,
        subscriptionRoutes: ['go', 'ollama'],
        meters: {
          go: { eligible: true, checkedAt: T0 - 2_000, windows: [{ key: '5h', percent: 30 }] },
          ollama: { eligible: true, checkedAt: T0 - 2_000, includedUsd: 0 },
          official: { eligible: true, balanceCny: 99 },
          fakePayg: { billing: 'payg', includedUsd: 10 },
        },
      },
    })
    const snap = heldUsage(viewWithRoute, host, undefined, T0)
    expect(snap).toBeDefined()
    expect(Object.keys(snap!.meters).sort()).toEqual(['go', 'ollama'])

    // Route read failed on next poll with same grant -> keep previous snapshot
    expect(heldUsage(makeView({ expiresAt: T0 + 60_000, route: undefined }), host, snap, T0)).toBe(snap)
    // Grant changed (allowSend toggled) -> drop previous snapshot
    expect(heldUsage(makeView({ allowSend: false, expiresAt: T0 + 60_000, route: undefined }), host, snap, T0)).toBeUndefined()
    // Expired -> undefined
    expect(heldUsage(viewWithRoute, host, snap, T0 + 60_000)).toBeUndefined()
    // Simulated route -> undefined
    expect(heldUsage(makeView({ route: { simulation: true, mode: 'auto', meters: { go: { windows: [{ key: '5h', used: 0.2 }] } } } }), host, snap, T0)).toBeUndefined()
  })

  it('cleanupText 准确汇总归档与非零跳过原因，并对异常值安全降级', () => {
    expect(cleanupText(undefined)).toBe('没有可以收起的 T3 会话。')
    expect(cleanupText({ archived: 0, skipped: {} })).toBe('没有可以收起的 T3 会话。')
    expect(cleanupText({ archived: Number.NaN, skipped: { running: -2 } })).toBe('没有可以收起的 T3 会话。')
    expect(cleanupText({ archived: 2, skipped: {} })).toBe('已归档 2 个 T3 会话。')
    expect(cleanupText({ archived: 3, skipped: { running: 1, review: 2, owner: 0 } }))
      .toBe('已归档 3 个 T3 会话；跳过 3 个：1 个在跑、2 个等你核实。')
    expect(cleanupText({ archived: 0, skipped: { failed: 1 } }))
      .toBe('没有归档；跳过 1 个：1 个DSH 没能归档，稍后再试。')
  })

  it('cleanableWorkerCount / enableBlockReason / acceptBlockReason / stillAllowedActions / disconnectGuidanceModel / 杂项工具稳定', () => {
    const view = makeView({
      workers: [
        { sessionId: 'w-idle-clean', title: '闲1', state: 'idle' },
        { sessionId: 'w-idle-rev', title: '闲2', state: 'idle' },
        { sessionId: 'w-run', title: '跑1', state: 'running' },
      ],
      jobs: [makeJob({ id: 'jr', state: 'uncertain', needsReview: true, worker: true, sessionId: 'w-idle-rev' })],
    })
    expect(cleanableWorkerCount(view, view.jobs)).toBe(1)
    expect(enableBlockReason({ view: makeView({ busy: true }), flashMissing: false, down: undefined, live: true, liveModel: true }))
      .toBe('会话空闲后才能启用。')
    expect(acceptBlockReason(makeView({ enabled: false }), false)).toBe('桥接已停用，只能拒绝。')
    expect(acceptBlockReason(makeView({ busy: true, reason: 'busy' }), true)).toBeNull()
    expect(stillAllowedActions({
      view: makeView({ pending: { id: 'p1', code: '123456' } }),
      remembered: false, manualActive: false, manualWithGrant: false,
      jobs: [makeJob({ state: 'running' })],
    })).toEqual(['停用', '断开', '拒绝配对', '取消任务'])

    expect(anyOf(['停用'])).toBe('停用')
    expect(anyOf(['停用', '断开', '取消任务'])).toBe('停用、断开或取消任务')
    expect(isHostDiagnostics(makeHost())).toBe(true)
    expect(isHostDiagnostics({ bridgeVersion: 1 })).toBe(false)
    expect(isLiveModel(makeView())).toBe(true)
    expect(isLiveModel(makeView({ model: 'other' }))).toBe(false)
    expect(isSimulated(makeView({ simulation: true }))).toBe(true)
    expect(isSimulated(makeView({ provider: 'mock-provider' }))).toBe(true)
    expect(isSimulated(makeView())).toBe(false)

    const link = endedLink(makeView({ connected: false, lastLink: { reason: 'expired', endedAt: T0 } }))
    expect(link).toEqual({ reason: 'expired', endedAt: T0 })
    expect(linkKey(link)).toBe(`expired@${T0}`)
    expect(endedLink(makeView({ connected: true, lastLink: { reason: 'expired', endedAt: T0 } }))).toBeUndefined()
    expect(cancelFeedback('cancelled', 'sent')).toEqual({ tone: 'ok', text: '已取消（运行时已确认）。' })
    expect(cancelFeedback('running', { error: '宿主忙碌' })).toEqual({ tone: 'err', text: '取消请求：宿主忙碌。' })

    expect(disconnectGuidanceModel({
      live: true, cause: 'expired', endedAt: T0, now: T0, unfinished: false, needsReview: true,
    }).lead).toBe('授权已失效')
    expect(disconnectGuidanceModel({
      live: true, cause: null, now: T0, unfinished: false, needsReview: false,
      latestJob: makeJob({ state: 'completed' }),
    }).lead).toBe('上次任务已完成，当前连接已结束')
  })
})
