import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REMEMBERED_TIPS } from '../src/health-report.ts'
import { jobs, type JobsOptions } from '../src/job-api.ts'
import { createServer } from '../src/mcp.ts'
import type { Command, Handle } from '../src/protocol.ts'
import { Runner, type Backend } from '../src/runner.ts'
import { JobStore } from '../src/store.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length) await cleanups.pop()?.()
})

type Turn = {
  session: string
  emit: (type: string, data: unknown, progress?: boolean) => void
  finish: (out: { stopReason: string; text: string; code?: string; sent?: boolean }) => void
}

function parseReply(reply: CallToolResult) {
  const block = reply.content[0]
  const raw = block?.type === 'text' ? block.text : ''
  return { isError: reply.isError === true, raw, json: JSON.parse(raw) }
}

async function openHarness(opts: {
  fakeTimers?: boolean
  canWrite?: boolean
  slots?: number
  remembered?: boolean
} = {}) {
  if (opts.fakeTimers) {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T22:00:00.000Z'))
  }
  const db = new JobStore(':memory:')
  const turns: Turn[] = []
  let seq = 0
  const backend: Backend = {
    acquire: async sid => sid ?? `ws-${++seq}`,
    run: (session, _text, signal, emit) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ stopReason: 'cancelled', text: '' }), { once: true })
      turns.push({ session, emit, finish: resolve })
    }),
  }
  const runner = new Runner(db, 'live:main-s', backend, {
    maxActive: 8,
    maxQueued: 32,
    timeoutMs: 900_000,
    simulation: false,
    session: 'main-s',
    ...(opts.slots === undefined ? {} : { workers: { slots: () => opts.slots!, maxQueued: 16 } }),
  })
  const jobOpts: JobsOptions = {
    canWrite: opts.canWrite ?? true,
    desktop: true,
    live: true,
    sessionId: 'main-s',
    route: async () => ({}),
    workers: {
      target: sid => (sid === 'new' ? undefined : /^ws-\d+$/.test(sid) ? sid : (() => { throw Error('BOUND_SESSION_ONLY') })()),
      owns: sid => /^ws-\d+$/.test(sid),
    },
  }
  const hostWaits: Array<Command & { kind: 'wait' }> = []
  const [a, b] = InMemoryTransport.createLinkedPair()
  const server = createServer(
    async command => {
      if (command.kind === 'wait') hostWaits.push(structuredClone(command))
      return jobs(runner, command, jobOpts)
    },
    true,
    opts.remembered ? { remembered: REMEMBERED_TIPS } : {},
  )
  const client = new Client({ name: 'wait-default-088', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  await Promise.all([server.connect(b), client.connect(a)])
  cleanups.push(async () => {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
    await runner.stop().catch(() => {})
    db.close()
  })
  const call = async (name: string, args: Record<string, unknown> = {}, timeout = 120_000) =>
    parseReply(await client.callTool({ name, arguments: args }, { timeout }) as CallToolResult)
  return { db, runner, turns, hostWaits, client, call, jobOpts }
}

async function openMock(handle: Handle, remembered = false) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const server = createServer(handle, true, remembered ? { remembered: REMEMBERED_TIPS } : {})
  const client = new Client({ name: 'wait-default-mock', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  await Promise.all([server.connect(b), client.connect(a)])
  cleanups.push(async () => {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
  })
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    parseReply(await client.callTool({ name, arguments: args }, { timeout: 10_000 }) as CallToolResult)
  return { client, call }
}

describe('0.4.88 bridge_wait 默认等结束、统一 55 秒、精简未终态与报错文案', () => {
  it('单笔省略 until 和 after 默认等到结束并等满 55 秒，不因已有事件空转；中途结束立即带全量结果返回', async () => {
    const { turns, hostWaits, call } = await openHarness({ fakeTimers: true })
    const sub = await call('bridge_submit', { requestId: 'wd-1', text: '长任务默认等结束' })
    const id: string = sub.json.id
    await vi.advanceTimersByTimeAsync(10)
    expect(turns).toHaveLength(1)
    // 已有事件落库：以前漏写 until 会 0ms 吐事件空转
    turns[0]!.emit('text', { chars: 12 }, true)
    turns[0]!.emit('progress', { phase: 'step-1' }, true)

    // 1. bridge_wait({id}) 不写 until、不写 after、不写 timeoutMs → 走 terminal，等满 55 秒（4 轮宿主等待）
    hostWaits.length = 0
    const t0 = Date.now()
    let doneAt = 0
    const pending = call('bridge_wait', { id }).then(r => { doneAt = Date.now(); return r })
    await vi.advanceTimersByTimeAsync(56_000)
    const waited = await pending
    expect(waited.isError).toBe(false)
    expect(doneAt - t0).toBe(55_000)
    expect(hostWaits).toHaveLength(4)
    expect(hostWaits.every(w => w.until === 'terminal')).toBe(true)
    expect(hostWaits.slice(1).map(w => w.timeoutMs)).toEqual([15_000, 15_000, 10_000])
    expect(waited.json).toEqual({ job: { id, state: 'running' } })

    // 2. 中途 20 秒结束：第 2 轮立刻醒来并照旧给全
    hostWaits.length = 0
    const t1 = Date.now()
    let finishAt = 0
    const pending2 = call('bridge_wait', { id }).then(r => { finishAt = Date.now(); return r })
    await vi.advanceTimersByTimeAsync(20_000)
    turns[0]!.finish({ stopReason: 'end_turn', text: '最终完整答案', sent: true })
    await vi.advanceTimersByTimeAsync(100)
    const finished = await pending2
    expect(finished.isError).toBe(false)
    expect(finishAt - t1).toBe(20_000)
    expect(hostWaits).toHaveLength(2)
    expect(finished.json).toMatchObject({
      job: {
        id,
        requestId: 'wd-1',
        sessionId: 'main-s',
        state: 'completed',
        result: '最终完整答案',
        simulation: false,
      },
      events: [],
      cursor: expect.any(Number),
    })
    expect(typeof finished.json.job.startedAt).toBe('number')
  })

  it('给了 after 或写了 until:"event" 照旧是看进展，默认保持 15 秒以内行为并保留完整事件结构', async () => {
    const { turns, hostWaits, call } = await openHarness({ fakeTimers: true })
    const sub = await call('bridge_submit', { requestId: 'wd-ev', text: '看进展模式' })
    const id: string = sub.json.id
    await vi.advanceTimersByTimeAsync(10)
    turns[0]!.emit('progress', { phase: 'p1' }, true)

    // 1. 给 after:0 且已有事件 → 0ms 立刻回完整事件
    hostWaits.length = 0
    const t0 = Date.now()
    const rAfter = await call('bridge_wait', { id, after: 0 })
    expect(Date.now() - t0).toBe(0)
    expect(rAfter.json.job).toMatchObject({ id, state: 'running', requestId: 'wd-ev', simulation: false })
    expect(rAfter.json.events.length).toBeGreaterThan(0)
    expect(typeof rAfter.json.cursor).toBe('number')
    expect(hostWaits).toEqual([{ kind: 'wait', id, after: 0 }])

    // 2. 写 until:"event" → 立刻回完整事件
    hostWaits.length = 0
    const rEvent = await call('bridge_wait', { id, until: 'event' })
    expect(rEvent.json.events.length).toBeGreaterThan(0)
    expect(hostWaits).toEqual([{ kind: 'wait', id, until: 'event' }])

    // 3. after 追平后无新事件：默认只等 15 秒（1 轮）
    const cur = rAfter.json.cursor as number
    hostWaits.length = 0
    const t1 = Date.now()
    let end1 = 0
    const p1 = call('bridge_wait', { id, after: cur }).then(r => { end1 = Date.now(); return r })
    await vi.advanceTimersByTimeAsync(20_000)
    const r1 = await p1
    expect(end1 - t1).toBe(15_000)
    expect(hostWaits).toHaveLength(1)
    expect(r1.json).toMatchObject({ job: { id, state: 'running', simulation: false }, events: [], cursor: cur })

    // 4. 明确 until:"event" 且无新事件：同样默认 15 秒
    hostWaits.length = 0
    const t2 = Date.now()
    let end2 = 0
    const p2 = call('bridge_wait', { id, after: cur, until: 'event' }).then(r => { end2 = Date.now(); return r })
    await vi.advanceTimersByTimeAsync(20_000)
    await p2
    expect(end2 - t2).toBe(15_000)
    expect(hostWaits).toHaveLength(1)
  })

  it.each([false, true])('只读连接立即查进展，结束后能按 cursor 补读每一页（remembered=%s）', async remembered => {
    const { db, runner, jobOpts, call, hostWaits } = await openHarness({ remembered, canWrite: false })
    const { id } = db.create(runner.scope, 'private-key', 'fixture').job
    db.transition(runner.scope, id, ['queued'], 'running', { sessionId: 'main-s' })
    const progress = (after: number) => call('bridge_wait', { id, after, timeoutMs: 0 }, 2000)
    const cursor = runner.status(id).lastSeq
    expect((await progress(cursor)).json).toMatchObject({ job: { state: 'running' }, events: [], cursor })
    expect(hostWaits).toEqual([{ kind: 'wait', id, after: cursor, timeoutMs: 0 }])
    for (let i = 0; i < 102; i++) db.append(runner.scope, id, 'progress', { step: i })
    db.transition(runner.scope, id, ['running'], 'completed', { result: 'private answer' })
    const first = await progress(0)
    expect(first.json).toMatchObject({ more: true, job: { state: 'completed', requestId: null } })
    expect(first.json.events).toEqual(await jobs(runner, { kind: 'events', id, after: 0 }, jobOpts))
    const last = await progress(first.json.cursor)
    expect(last.json.events).toEqual(await jobs(runner, { kind: 'events', id, after: first.json.cursor }, jobOpts))
    expect(last.json.events[0].seq).toBe(first.json.cursor + 1)
    expect(last.json.cursor).toBe(runner.status(id).lastSeq)
    expect(last.json.more).toBeUndefined()
    expect(first.raw + last.raw).not.toMatch(/private-key|private answer/)
  })

  it('单笔 terminal 与多笔 any/all 默认等待时长统一为 55 秒', async () => {
    const { hostWaits, call } = await openHarness({ fakeTimers: true })
    const sub = await call('bridge_submit', { requestId: 'wd-55', text: '统一默认 55 秒' })
    const id: string = sub.json.id
    await vi.advanceTimersByTimeAsync(10)

    const cases: Array<[string, Record<string, unknown>]> = [
      ['单笔省略 until', { id }],
      ['单笔显式 terminal', { id, until: 'terminal' }],
      ['多笔 any', { ids: [id], until: 'any' }],
      ['多笔 all', { ids: [id], until: 'all' }],
    ]
    for (const [label, args] of cases) {
      hostWaits.length = 0
      const start = Date.now()
      let doneAt = 0
      const p = call('bridge_wait', args).then(r => { doneAt = Date.now(); return r })
      await vi.advanceTimersByTimeAsync(56_000)
      const res = await p
      expect(res.isError, label).toBe(false)
      expect(doneAt - start, label).toBe(55_000)
      expect(hostWaits, label).toHaveLength(4)
    }
  })

  it('单笔未终态与多笔 running 条目形状一致（含 waiting/position/ahead），插件原回话不变，终态与只读正确', async () => {
    const { runner, turns, call, jobOpts } = await openHarness({ fakeTimers: true, slots: 1 })
    const sub1 = await call('bridge_submit', { requestId: 'wd-s1', text: '先占坑', sessionId: 'new' })
    const sub2 = await call('bridge_submit', { requestId: 'wd-s2', text: '排队任务', sessionId: 'new' })
    const id1: string = sub1.json.id
    const id2: string = sub2.json.id
    await vi.advanceTimersByTimeAsync(10)
    expect(turns).toHaveLength(1)

    // 1. 普通运行中：与多笔 running[0] 一致，不含不变字段
    const pRun = call('bridge_wait', { id: id1, timeoutMs: 1_000 })
    await vi.advanceTimersByTimeAsync(1_000)
    const runSingle = await pRun
    const pRunIds = call('bridge_wait', { ids: [id1], until: 'all', timeoutMs: 1_000 })
    await vi.advanceTimersByTimeAsync(1_000)
    const runIds = await pRunIds
    expect(runSingle.json).toEqual({ job: { id: id1, state: 'running' } })
    expect(runSingle.json.job).toEqual(runIds.json.running[0])
    expect(runSingle.raw.length).toBeLessThanOrEqual(100)
    for (const removed of ['events', 'cursor', 'simulation', 'requestId', 'startedAt', 'sessionId', 'activity']) {
      expect(runSingle.raw).not.toContain(removed)
    }

    // 2. 限流等待中：保留白名单 waiting，与多笔 running[0] 一致
    const since = Date.now()
    const until = since + 60_000
    turns[0]!.emit('wait', { state: 'waiting', reason: 'rate_limited', route: 'go', since, until, account: 'secret-acct' }, false)
    const pWait = call('bridge_wait', { id: id1, timeoutMs: 1_000 })
    await vi.advanceTimersByTimeAsync(1_000)
    const waitSingle = await pWait
    const pWaitIds = call('bridge_wait', { ids: [id1], until: 'all', timeoutMs: 1_000 })
    await vi.advanceTimersByTimeAsync(1_000)
    const waitIds = await pWaitIds
    expect(waitSingle.json).toEqual({ job: { id: id1, state: 'running', waiting: { reason: 'rate_limited', route: 'go', since, until } } })
    expect(waitSingle.json.job).toEqual(waitIds.json.running[0])
    expect(waitSingle.raw).not.toContain('secret-acct')

    // 3. 排队中：保留 state/waiting/position/ahead，与多笔 running[0] 一致
    const pQueued = call('bridge_wait', { id: id2, timeoutMs: 1_000 })
    await vi.advanceTimersByTimeAsync(1_000)
    const queuedSingle = await pQueued
    const pQueuedIds = call('bridge_wait', { ids: [id2], until: 'all', timeoutMs: 1_000 })
    await vi.advanceTimersByTimeAsync(1_000)
    const queuedIds = await pQueuedIds
    expect(queuedSingle.json.job).toEqual(queuedIds.json.running[0])
    expect(queuedSingle.json.job).toMatchObject({ id: id2, state: 'queued', position: 1, ahead: 0 })

    // 4. 插件 jobs() 自身的回话形状保持不变（旧连接器仍用全量 {job, events, cursor}）
    const pPlugin = jobs(runner, { kind: 'wait', id: id1, until: 'terminal', timeoutMs: 10 }, jobOpts)
    await vi.advanceTimersByTimeAsync(10)
    const pluginReply = await pPlugin as Record<string, unknown>
    expect(pluginReply).toMatchObject({
      job: {
        id: id1,
        requestId: 'wd-s1',
        simulation: false,
        startedAt: expect.any(Number),
        state: 'running',
        waiting: { reason: 'rate_limited', route: 'go', since, until },
      },
      events: expect.any(Array),
      cursor: expect.any(Number),
    })

    // 5. 畸形/含密钥前缀的 waiting 字段在连接器侧也被白名单滤掉
    const leaky = await openMock(async () => ({
      job: {
        id: 'j-leak',
        state: 'running',
        waiting: { reason: 'capacity', route: 'sk-secret-route', since, until, extra: 'leak-text' },
        position: 2,
        ahead: 1,
      },
      events: [],
      cursor: 1,
    }))
    const safeReply = await leaky.call('bridge_wait', { id: 'j-leak', timeoutMs: 0 })
    expect(safeReply.json).toEqual({ job: {
      id: 'j-leak',
      state: 'running',
      waiting: { reason: 'capacity', since, until },
      position: 2,
      ahead: 1,
    } })
    expect(safeReply.raw).not.toMatch(/sk-secret-route|leak-text/)

    // 6. 取消完成后进入终态（cancelled）：照旧返回完整 {job, events:[], cursor}
    await call('bridge_cancel', { id: id1 })
    await vi.advanceTimersByTimeAsync(10)
    const cancelled = await call('bridge_wait', { id: id1, timeoutMs: 1_000 })
    expect(cancelled.json).toMatchObject({
      job: { id: id1, requestId: 'wd-s1', state: 'cancelled', simulation: false },
      events: [],
      cursor: expect.any(Number),
    })
  })

  it('取消中（cancelling）未终态精简返回，确认终态后照旧给全；只读连接运行中和终态都不漏正文/原号', async () => {
    // 自定义不自动退出 abort 的后端，稳定验证 cancelling 未终态 → cancelled 终态
    let state: 'running' | 'cancelling' | 'completed' = 'cancelling'
    const mock = await openMock(async () => ({
      job: {
        id: 'j-c',
        requestId: null,
        state,
        simulation: false,
        startedAt: 1000,
        updatedAt: 2000,
        lastSeq: 3,
        ...(state === 'completed' ? { sessionId: 's-1' } : {}),
      },
      events: [],
      cursor: 3,
    }))
    const rCancelling = await mock.call('bridge_wait', { id: 'j-c', timeoutMs: 0 })
    expect(rCancelling.json).toEqual({ job: { id: 'j-c', state: 'cancelling' } })

    state = 'completed'
    const rDone = await mock.call('bridge_wait', { id: 'j-c', timeoutMs: 0 })
    expect(rDone.json).toEqual({
      job: { id: 'j-c', requestId: null, state: 'completed', simulation: false, startedAt: 1000, updatedAt: 2000, lastSeq: 3, sessionId: 's-1' },
      events: [],
      cursor: 3,
    })
  })

  it('单笔写了 until:"any" 或 "all" 给出易懂中文提示，不走笼统的 BAD_COMMAND 通用报错，且不触达宿主', async () => {
    let calls = 0
    const { call } = await openMock(async () => { calls++; return {} })
    for (const until of ['any', 'all'] as const) {
      const res = await call('bridge_wait', { id: 'job-1', until })
      expect(res.isError).toBe(true)
      expect(res.json.error.message).not.toBe('命令格式不正确。请按工具说明的字段调用。')
      expect(res.json.error.message).toContain('ids')
      expect(res.json.error.message).toContain('{id}')
    }
    expect(calls).toBe(0)
  })

  it('bridge_wait 工具说明改准改短、整张工具表总字数不增反减', async () => {
    const plain = await openMock(async () => { throw Error('BAD_COMMAND') }, false)
    const rem = await openMock(async () => { throw Error('BAD_COMMAND') }, true)

    const plainTools = (await plain.client.listTools()).tools
    const remTools = (await rem.client.listTools()).tools
    const waitTool = plainTools.find(t => t.name === 'bridge_wait')!
    const desc = waitTool.description ?? ''
    const props = (waitTool.inputSchema.properties ?? {}) as Record<string, { description?: string }>

    expect(desc).toContain('job.result')
    expect(desc).toContain('done[].result')
    expect(desc).toContain('all')
    expect(desc).toContain('any')
    expect(desc).not.toContain('默认 15000ms')
    expect(props.until?.description ?? '').not.toContain('默认 "event"')
    // The default wait is said once, where it is passed.
    expect(props.timeoutMs?.description ?? '').toContain('默认 55000')
    expect(props.timeoutMs?.description ?? '').not.toContain('单笔 15000')

    // bridge_wait 自身更短，整张工具表总字数严格不超过 0.4.87 基线（plain 6126 / remembered 6144）
    const waitPropLen = Object.entries(props)
      .filter(([k]) => k !== 'id')
      .reduce((s, [, v]) => s + (v.description?.length ?? 0), 0)
    expect(desc.length + waitPropLen).toBeLessThan(358)
    expect(JSON.stringify(plainTools).length).toBeLessThanOrEqual(6119)
    expect(JSON.stringify(remTools).length).toBeLessThanOrEqual(6144)
  })
})
