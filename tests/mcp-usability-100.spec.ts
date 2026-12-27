/**
 * 1.0.0 · T3 视角 MCP 工具易用性与报错指引打磨：
 * 1. 后端公开错误码（含 remoteCode 与 SESSION_NOT_READY 封装、批处理 annotate、--remembered 覆盖、route 报错）全覆盖且不落入泛化失败；
 * 2. job-api 对未发出即取消（SESSION_BUSY / FOLDERS_OFF / WORKER_UNAVAILABLE / PARALLEL_OFF / OWNER_JOINED）与特定失败码给准确指引；
 * 3. bridge_wait（单任务与 ids 的 any/all）在限流、排队、等额度、取消、部分失败时的返回值与 progress 通知清晰无误导、绝不诱导重发。
 */
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { diagnosticNextForCode, diagnosticReport } from '../src/diagnostics.ts'
import { REMEMBERED_TIPS } from '../src/health-report.ts'
import { jobs, type JobsOptions } from '../src/job-api.ts'
import { LocalLinkError } from '../src/local-link.ts'
import { createServer } from '../src/mcp.ts'
import type { Handle, WaitAnyReply } from '../src/protocol.ts'
import { Runner, type Backend } from '../src/runner.ts'
import { JobStore } from '../src/store.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length) await cleanups.pop()?.()
})

const GENERIC_FAILED = '调用失败。先调用 bridge_health，按 diagnostics.next 处理；不要重发任务。'
const GENERIC_UNCONFIRMED = '提交没有得到确认（原因码见 reason）。'

function parseReply(reply: CallToolResult) {
  const block = reply.content[0]
  const raw = block?.type === 'text' ? block.text : ''
  return { isError: reply.isError === true, raw, json: JSON.parse(raw) }
}

async function openMock(handle: Handle, remembered = false) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const server = createServer(handle, true, remembered ? { remembered: REMEMBERED_TIPS } : {})
  const client = new Client({ name: 'mcp-usability-100', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  await Promise.all([server.connect(b), client.connect(a)])
  cleanups.push(async () => {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
  })
  const call = async (
    name: string,
    args: Record<string, unknown> = {},
    opts: { timeout?: number; onprogress?: (event: unknown) => void } = {},
  ) => parseReply(
    await client.callTool(
      { name, arguments: args },
      { timeout: opts.timeout ?? 20_000, ...(opts.onprogress ? { onprogress: opts.onprogress } : {}) },
    ) as CallToolResult,
  )
  return { client, call }
}

describe('1. 后端公开错误码与行动指引全覆盖', () => {
  const PUBLIC_CODES: ReadonlyArray<readonly [string, RegExp]> = [
    ['STALE_REVIEW', /连接.*变化|刷新列表/],
    ['FOLDER_NOT_FOUND', /完整路径|不存在/],
    ['FOLDER_NOT_ALLOWED', /具体的项目文件夹/],
    ['FOLDERS_OFF', /自己选文件夹/],
    ['QUEUE_FULL', /队列已满/],
    ['PARALLEL_OFF', /同时派多笔|另开会话/],
    ['WORKER_UNAVAILABLE', /工作会话/],
    ['REQUEST_USED_ELSEWHERE', /另一个会话/],
    ['SESSION_MUST_RECONCILE', /旧任务.*结果不明|解除暂停/],
    ['REGION_UNAVAILABLE', /地区.*无法使用|切换其他可用订阅线路/],
    ['HTTP_401', /HTTP 401|密钥/],
    ['HTTP_402', /HTTP 402|余额不足|付款/],
    ['HTTP_403', /HTTP 403|权限/],
    ['HTTP_404', /HTTP 404|模型/],
    ['HTTP_429', /HTTP 429|限流/],
    ['UPSTREAM_UNAVAILABLE', /上游服务暂时不可用/],
    ['SUBSCRIPTION_NOT_CONFIGURED', /订阅账号/],
    ['SUBSCRIPTION_EXHAUSTED', /订阅额度已用完/],
    ['NOT_SIMULATION_ROUTE', /模型/],
    ['SIMULATION_UNVERIFIED', /模型线路|插件/],
    ['SESSION_NOT_LIVE', /未在运行|打开该会话/],
    ['NOT_ROOT_SESSION', /根会话/],
    ['NOT_ORDINARY_SESSION', /普通根会话|会话类型/],
    ['SECURITY_DISABLED', /安全接口/],
  ]

  it('所有公开错误码在 bridge_submit 和 bridge_status 下都保留准确 reason 并给出可执行的中文指引，不落入泛化失败', async () => {
    for (const [code, pattern] of PUBLIC_CODES) {
      // 模拟宿主通过 local-link 传回 E_LINK_REMOTE（含 ensureAvailable 的 message=SESSION_NOT_READY 封装形态）
      const wrapped = new LocalLinkError('E_LINK_REMOTE', 'SESSION_NOT_READY', { remoteCode: code })
      const { call } = await openMock(async () => { throw wrapped })

      const sub = await call('bridge_submit', { requestId: `r-${code}`, text: '测试任务' })
      expect(sub.isError, `submit ${code}`).toBe(true)
      expect(sub.json.error.reason, `submit ${code} reason`).toBe(code)
      expect(sub.json.error.message, `submit ${code} msg`).toMatch(pattern)
      expect(sub.json.error.message, `submit ${code} not generic`).not.toBe(GENERIC_FAILED)
      expect(sub.json.error.message, `submit ${code} not unconfirmed`).not.toContain(GENERIC_UNCONFIRMED)

      const st = await call('bridge_status', { id: 'job-1' })
      expect(st.isError, `status ${code}`).toBe(true)
      expect(st.json.error.reason, `status ${code} reason`).toBe(code)
      expect(st.json.error.message, `status ${code} msg`).toMatch(pattern)
      expect(st.json.error.message, `status ${code} not generic`).not.toBe(GENERIC_FAILED)
    }
  })

  it('bridge_route 报 ROUTE_REFUSED 和 INVALID_ROUTE 时引导查 subscriptionRoutes，不再误导看含付费线路的 meters', async () => {
    for (const code of ['ROUTE_REFUSED', 'INVALID_ROUTE'] as const) {
      const { call } = await openMock(async () => { throw Error(code) })
      const res = await call('bridge_route', { pick: 'go' })
      expect(res.isError).toBe(true)
      expect(res.json.error.reason).toBe(code)
      expect(res.json.error.message).toContain('subscriptionRoutes')
      expect(res.json.error.message).not.toContain('meters')
    }
  })

  it('--remembered 模式下 UNPAIRED / device-key / E_LINK_DISCONNECTED / LINK_LOST 绝不诱导手工 bridge_pair 或重新配对', async () => {
    const cases: Array<[string, Error, 'required' | 'unreachable', boolean]> = [
      ['UNPAIRED', new LocalLinkError('E_LINK_REMOTE', 'UNPAIRED', { remoteCode: 'UNPAIRED' }), 'required', false],
      ['device-key', new LocalLinkError('E_LINK_PROTOCOL', 'key mismatch', { reason: 'device-key' }), 'required', false],
      ['E_LINK_DISCONNECTED', new LocalLinkError('E_LINK_CLOSED', 'disconnected', { reason: 'link-lost' }), 'unreachable', true],
      ['LINK_LOST', Error('LINK_LOST'), 'unreachable', true],
    ]
    for (const [label, err, kind, lookupOnSubmit] of cases) {
      const { call } = await openMock(async () => { throw err }, true)
      const st = await call('bridge_status', { id: 'job-1' })
      expect(st.isError, label).toBe(true)
      expect(st.json.error.message, label).toBe(kind === 'required' ? REMEMBERED_TIPS.required : REMEMBERED_TIPS.unreachable)
      expect(st.json.error.message, label).not.toContain('重新发起配对')
      expect(st.json.error.message, label).not.toContain('请重新配对')

      const sub = await call('bridge_submit', { requestId: `rem-${label}`, text: '任务' })
      expect(sub.isError, `submit ${label}`).toBe(true)
      if (lookupOnSubmit) {
        expect(sub.json.error.message, `submit ${label}`).toContain('bridge_list({requestId})')
        expect(sub.json.error.message, `submit ${label}`).toContain('不要换新 requestId')
      }
      expect(sub.json.error.message, `submit ${label}`).not.toContain('重新发起配对')
    }
  })

  it('批处理 annotate 为 status/cancel/wait 的单项错误补齐准确中文指引（含 STALE_REVIEW / REGION_UNAVAILABLE / WAIT_UNCONFIRMED 与 cancel 的 JOURNAL_BUSY）', async () => {
    const statusMock = await openMock(async () => ({
      items: [
        { id: 'a', ok: false, error: 'STALE_REVIEW' },
        { id: 'b', ok: false, error: 'REGION_UNAVAILABLE' },
        { id: 'c', ok: false, error: 'HTTP_429' },
        { id: 'd', ok: false, error: 'UPSTREAM_UNAVAILABLE' },
      ],
    }))
    const st = await statusMock.call('bridge_status', { ids: ['a', 'b', 'c', 'd'] })
    expect(st.isError).toBe(false)
    expect(st.json.items.map((x: { message?: string }) => x.message)).toEqual([
      diagnosticNextForCode('STALE_REVIEW'),
      diagnosticNextForCode('REGION_UNAVAILABLE'),
      diagnosticNextForCode('HTTP_429'),
      diagnosticNextForCode('UPSTREAM_UNAVAILABLE'),
    ])

    const cancelMock = await openMock(async () => ({
      items: [{ id: 'a', ok: false, error: 'JOURNAL_BUSY' }],
    }))
    const ca = await cancelMock.call('bridge_cancel', { ids: ['a'] })
    expect(ca.isError).toBe(false)
    expect(ca.json.items[0].message).toContain('未受理取消')

    const waitMock = await openMock(async () => ({
      done: [],
      running: [],
      errors: [
        { id: 'a', error: 'WAIT_UNCONFIRMED' },
        { id: 'b', error: 'UNKNOWN_JOB' },
      ],
    }))
    const wa = await waitMock.call('bridge_wait', { ids: ['a', 'b'], until: 'any', timeoutMs: 0 })
    expect(wa.isError).toBe(false)
    expect(wa.json.errors[0].message).toMatch(/原任务号.*bridge_wait.*查询.*不要重发/)
    expect(wa.json.errors[1].message).toContain('bridge_list')
  })

  it('diagnosticReport 识别 REGION_UNAVAILABLE 与 HTTP/SERVICE_HTTP/PROVIDER/PROTECTION_LINE 全部线路 meter 原因', () => {
    for (const reason of [
      'REGION_UNAVAILABLE', 'HTTP_401', 'HTTP_402', 'HTTP_403', 'HTTP_404', 'HTTP_429',
      'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'UPSTREAM_UNAVAILABLE',
      'SERVICE_HTTP_401', 'SERVICE_HTTP_402', 'SERVICE_HTTP_403', 'SERVICE_HTTP_404', 'SERVICE_HTTP_429',
      'SERVICE_HTTP_500', 'SERVICE_HTTP_502', 'SERVICE_HTTP_503', 'SERVICE_HTTP_504',
      'PROVIDER_NOT_CONFIGURED', 'PROVIDER_REMOVED', 'PROTECTION_LINE',
    ]) {
      const report = diagnosticReport({
        route: { simulation: false, mode: 'go', meters: { go: { eligible: false, reason } } },
      })
      expect(report.unrecognizedErrors, reason).toBe(0)
      expect(report.route?.meters[0]?.reason, reason).toBe(reason)
      expect(report.next.code, reason).toBe(reason)
      expect(report.next.text, reason).toMatch(/\p{Script=Han}/u)
    }
  })
})

describe('2. job-api 对未发出即取消与特定失败任务给出准确 activity.message', () => {
  it('预检/派发前取消（SESSION_BUSY / FOLDERS_OFF / WORKER_UNAVAILABLE / PARALLEL_OFF / OWNER_JOINED）不再误写「停下之前做过的部分不会撤回」', async () => {
    const db = new JobStore(':memory:')
    let refusal: string | undefined
    const backend: Backend = {
      acquire: async sid => sid ?? 'ws-1',
      preflight: async () => refusal,
      run: async () => ({ stopReason: 'end_turn', text: 'ok' }),
    }
    const runner = new Runner(db, 'live:main-s', backend, {
      maxActive: 4, maxQueued: 16, timeoutMs: 60_000, simulation: false, session: 'main-s',
      workers: { slots: () => 4, maxQueued: 16 },
    })
    cleanups.push(async () => { await runner.stop(); db.close() })
    const opts: JobsOptions = {
      canWrite: true, desktop: true, live: true, sessionId: 'main-s', route: async () => ({}),
      workers: { target: sid => (sid === 'new' ? undefined : sid), owns: sid => sid === 'ws-1' },
    }

    for (const [code, expectMatch] of [
      ['FOLDERS_OFF', /自己选文件夹/],
      ['WORKER_UNAVAILABLE', /工作会话.*没有发出/],
      ['PARALLEL_OFF', /另开会话.*没有发出/],
      ['OWNER_JOINED', /用户已接手.*未发出.*sessionId:"new"/],
    ] as const) {
      refusal = code
      const sub = await jobs(runner, { kind: 'submit', requestId: `pre-${code}`, text: '任务', sessionId: 'new' }, opts) as { id: string }
      const waited = await jobs(runner, { kind: 'wait', id: sub.id, until: 'terminal', timeoutMs: 2_000 }, opts) as {
        job: { state: string; error?: string; activity: { message: string } }
      }
      expect(waited.job.state, code).toBe('cancelled')
      expect(waited.job.error, code).toBe(code)
      expect(waited.job.activity.message, code).toMatch(expectMatch)
      expect(waited.job.activity.message, code).not.toContain('不会撤回')
      expect(waited.job.activity.message, code).not.toContain('已执行')
    }

    // SESSION_BUSY 未发出拒绝同样给出明确未发出指引
    refusal = undefined
    const db2 = new JobStore(':memory:')
    const runner2 = new Runner(db2, 'live:main-s', {
      acquire: async () => 'main-s',
      run: async () => ({ stopReason: 'refusal', text: '', code: 'BUSY', sent: false }),
    }, { maxActive: 1, maxQueued: 4, timeoutMs: 60_000, simulation: false, session: 'main-s' })
    cleanups.push(async () => { await runner2.stop(); db2.close() })
    const subBusy = await jobs(runner2, { kind: 'submit', requestId: 'pre-busy', text: '任务' }, {
      canWrite: true, desktop: true, live: true, sessionId: 'main-s', route: async () => ({}),
    }) as { id: string }
    const waitedBusy = await jobs(runner2, { kind: 'wait', id: subBusy.id, until: 'terminal', timeoutMs: 2_000 }, {
      canWrite: true, desktop: true, live: true, sessionId: 'main-s', route: async () => ({}),
    }) as { job: { state: string; error?: string; activity: { message: string } } }
    expect(waitedBusy.job.state).toBe('cancelled')
    expect(waitedBusy.job.error).toBe('SESSION_BUSY')
    expect(waitedBusy.job.activity.message).toBe(diagnosticNextForCode('SESSION_BUSY'))
    expect(waitedBusy.job.activity.message).not.toContain('不会撤回')
  })

  it('QUEUE_FULL 与 TURN_REFUSED 失败回执给出明确原因指引而非泛化「任务已失败（终态）」', async () => {
    const db = new JobStore(':memory:')
    const runner = new Runner(db, 'live:main-s', {
      acquire: async () => 'main-s',
      run: async () => ({ stopReason: 'refusal', text: '', sent: false }),
    }, { maxActive: 1, maxQueued: 4, timeoutMs: 60_000, simulation: false, session: 'main-s' })
    cleanups.push(async () => { await runner.stop(); db.close() })
    const opts: JobsOptions = { canWrite: true, desktop: true, live: true, sessionId: 'main-s', route: async () => ({}) }
    const sub = await jobs(runner, { kind: 'submit', requestId: 'ref-1', text: '任务' }, opts) as { id: string }
    const waited = await jobs(runner, { kind: 'wait', id: sub.id, until: 'terminal', timeoutMs: 2_000 }, opts) as {
      job: { state: string; error?: string; activity: { message: string } }
    }
    expect(waited.job.state).toBe('failed')
    expect(waited.job.error).toBe('TURN_REFUSED')
    expect(waited.job.activity.message).toBe(diagnosticNextForCode('TURN_REFUSED'))
    expect(waited.job.activity.message).not.toContain('任务已失败（终态）')

    const q = db.create('live:main-s', 'qf-1', 'fp-qf', Date.now(), true).job
    const qStatus = await jobs(runner, { kind: 'status', id: q.id }, opts) as {
      state: string; error?: string; activity: { message: string }
    }
    expect(qStatus.state).toBe('failed')
    expect(qStatus.error).toBe('QUEUE_FULL')
    expect(qStatus.activity.message).toBe(diagnosticNextForCode('QUEUE_FULL'))
    expect(qStatus.activity.message).not.toContain('任务已失败（终态）')
  })
})

describe('3. bridge_wait 进度汇报与多任务等待体验', () => {
  it('单任务 bridge_wait({id}) 的 progress 通知如实汇报限流、等额度、排队、排位与正在取消，绝不诱导重发', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-27T05:00:00.000Z'))
    const now = Date.now()
    const snapshots = [
      { job: { id: 'j-1', state: 'running', waiting: { reason: 'rate_limited', route: 'go', since: now } }, events: [], cursor: 1 },
      { job: { id: 'j-1', state: 'running', waiting: { reason: 'quota_reset', route: 'go', since: now } }, events: [], cursor: 1 },
      { job: { id: 'j-1', state: 'queued', waiting: { reason: 'worker_slot', since: now }, position: 3, ahead: 2 }, events: [], cursor: 1 },
      { job: { id: 'j-1', state: 'cancelling' }, events: [], cursor: 1 },
      { job: { id: 'j-1', state: 'completed', result: '完成' }, events: [], cursor: 2 },
    ]
    let idx = 0
    const { call } = await openMock(async cmd => {
      const wait = cmd.kind === 'wait' ? (cmd.timeoutMs ?? 15_000) : 0
      const snap = snapshots[Math.min(idx++, snapshots.length - 1)]!
      if (snap.job.state !== 'completed') await new Promise(r => setTimeout(r, wait))
      return structuredClone(snap)
    })

    const progress: Array<{ progress: number; message?: string }> = []
    const pending = call('bridge_wait', { id: 'j-1', timeoutMs: 90_000 }, {
      timeout: 120_000,
      onprogress: ev => { progress.push(ev as { progress: number; message?: string }) },
    })
    await vi.advanceTimersByTimeAsync(70_000)
    const res = await pending
    expect(res.isError).toBe(false)
    expect(res.json.job).toMatchObject({ id: 'j-1', state: 'completed', result: '完成' })
    expect(progress.map(p => p.message)).toEqual([
      expect.stringMatching(/^任务还没结束，已等 15 秒（限流中）$/),
      expect.stringMatching(/^任务还没结束，已等 30 秒（等额度恢复）$/),
      expect.stringMatching(/^任务还没结束，已等 45 秒（排队等名额、排第 3）$/),
      expect.stringMatching(/^任务还没结束，已等 60 秒（正在取消）$/),
    ])
    for (const p of progress) {
      expect(p.message).not.toMatch(/重发|重试|重新提交/)
    }
  })

  it('多任务 bridge_wait({ids, until:"any"|"all"}) 在限流、等额度、排队、取消中与部分失败时汇报清晰且不误导', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-27T05:10:00.000Z'))
    const now = Date.now()

    // 1. until:"any"：展示限流、等额度、正在取消
    const anyRounds: WaitAnyReply[] = [
      {
        done: [],
        running: [
          { id: 'a', state: 'running', waiting: { reason: 'rate_limited', route: 'go', since: now } },
          { id: 'b', state: 'cancelling' },
        ],
      },
      {
        done: [],
        running: [
          { id: 'a', state: 'running', waiting: { reason: 'quota_reset', route: 'go', since: now } },
          { id: 'b', state: 'queued' },
        ],
      },
      {
        done: [{ id: 'b', state: 'cancelled', error: 'NOT_SENT' }],
        running: [{ id: 'a', state: 'running', waiting: { reason: 'quota_reset', route: 'go', since: now } }],
      },
    ]
    let anyIdx = 0
    const anyMock = await openMock(async cmd => {
      const wait = cmd.kind === 'wait' ? (cmd.timeoutMs ?? 15_000) : 0
      const r = anyRounds[Math.min(anyIdx++, anyRounds.length - 1)]!
      if (!r.done.length) await new Promise(res => setTimeout(res, wait))
      return structuredClone(r)
    })
    const anyProgress: Array<{ message?: string }> = []
    const anyReq = anyMock.call('bridge_wait', { ids: ['a', 'b'], until: 'any', timeoutMs: 55_000 }, {
      timeout: 120_000,
      onprogress: ev => { anyProgress.push(ev as { message?: string }) },
    })
    await vi.advanceTimersByTimeAsync(40_000)
    const anyRes = await anyReq
    expect(anyRes.isError).toBe(false)
    expect(anyRes.json.done).toEqual([{ id: 'b', state: 'cancelled', error: 'NOT_SENT' }])
    expect(anyProgress.map(p => p.message)).toEqual([
      expect.stringMatching(/^还没有任务结束，已等 15 秒（限流中、正在取消）$/),
      expect.stringMatching(/^还没有任务结束，已等 30 秒（等额度恢复、排队中）$/),
    ])

    // 2. until:"all"：第 1 笔失败 HTTP_429 后 progress 切换为「已结束」而非误报「已完成」，同时带出剩余任务的取消/限流状态；最后全部按原顺序收齐
    const allRounds: WaitAnyReply[] = [
      {
        done: [{ id: 'c', state: 'failed', error: 'HTTP_429', activity: { kind: 'terminal', action: 'none', message: diagnosticNextForCode('HTTP_429') } }],
        running: [
          { id: 'a', state: 'running', waiting: { reason: 'rate_limited', route: 'go', since: now } },
          { id: 'b', state: 'cancelling' },
        ],
      },
      {
        done: [{ id: 'b', state: 'cancelled' }],
        running: [{ id: 'a', state: 'running', waiting: { reason: 'capacity', route: 'ollama', since: now } }],
      },
      {
        done: [{ id: 'a', state: 'completed', result: 'A 的答案' }],
        running: [],
      },
    ]
    let allIdx = 0
    const allMock = await openMock(async () => {
      await new Promise(res => setTimeout(res, 1_000))
      return structuredClone(allRounds[Math.min(allIdx++, allRounds.length - 1)]!)
    })
    const allProgress: Array<{ message?: string }> = []
    const allReq = allMock.call('bridge_wait', { ids: ['a', 'b', 'c'], until: 'all', timeoutMs: 55_000 }, {
      timeout: 120_000,
      onprogress: ev => { allProgress.push(ev as { message?: string }) },
    })
    await vi.advanceTimersByTimeAsync(10_000)
    const allRes = await allReq
    expect(allRes.isError).toBe(false)
    expect(allRes.json.running).toEqual([])
    expect(allRes.json.done.map((j: { id: string }) => j.id)).toEqual(['a', 'b', 'c'])
    expect(allProgress.map(p => p.message)).toEqual([
      expect.stringMatching(/^已结束 1\/3 笔，已等 \d+ 秒（限流中、正在取消）$/),
      expect.stringMatching(/^已结束 2\/3 笔，已等 \d+ 秒（等订阅空闲）$/),
    ])
    for (const p of [...anyProgress, ...allProgress]) {
      expect(p.message).not.toMatch(/重发|重试|重新提交/)
    }
  })
})
