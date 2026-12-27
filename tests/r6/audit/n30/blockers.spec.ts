// N30 · 第 11 轮三条阻断的独立复现与回归用例（真实时序：排队、建会话、设权限、发出前、取消未确认、超时未确认）。
// 可直接拷入 harness-bridge/tests/r6/audit/n30/；也支持 S06_SRC 指向另一份 src 副本。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { userMessage } from '../../agent/live-fixture.ts'
import { C, hold, openBridge, sleep, tag, type Bridge } from '../s06/kit.ts'
import * as workersModule from '../../../../src/workers.ts'
import * as runnerModule from '../../../../src/runner.ts'
import * as storeModule from '../../../../src/store.ts'

vi.setConfig({ testTimeout: 40_000 })

const SRC = process.env.S06_SRC
const loadSrc = async <T>(name: string, fallback: T): Promise<T> => {
  if (!SRC) return fallback
  const base = SRC.startsWith('file://') ? SRC : pathToFileURL(SRC).href
  return await import(/* @vite-ignore */ `${base.replace(/\/$/, '')}/${name}`) as T
}
const { Workers } = await loadSrc('workers.ts', workersModule)
const { Runner } = await loadSrc('runner.ts', runnerModule)
const { JobStore } = await loadSrc('store.ts', storeModule)

const openBridges: Bridge[] = []
const openStores: Array<{ close(): void }> = []
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(openBridges.splice(0).map(b => b.close()))
  for (const s of openStores.splice(0)) try { s.close() } catch { /* 已关 */ }
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

async function bridge(options: Parameters<typeof openBridge>[0] = {}) {
  const b = await openBridge(options)
  openBridges.push(b)
  return b
}

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-n30-'))
  tempDirs.push(dir)
  const db = new JobStore(join(dir, 'live.sqlite'))
  openStores.push(db)
  return db
}

function agentOf(b: Bridge, id: string) {
  const handle = (b.host.ctx.get('agents') as unknown as { get(id: unknown): unknown }).get(SessionId(id)) as
    { agent?: { followup(m: unknown): void; steer(m: unknown): void; whenIdle(): Promise<void> } } | undefined
  const agent = handle?.agent ?? (handle as unknown as { followup(m: unknown): void; steer(m: unknown): void; whenIdle(): Promise<void> })
  if (agent === undefined) throw new Error(`session ${id} is not loaded`)
  return agent
}

describe('N30-B1 权限只降不升，比主会话严就不发（含历史读不准）', () => {
  it('B1.1 Workers.prepare：用户把工作会话降成只读（没说话），不得调 setMode 抬回可写且必须拒发', async () => {
    const db = makeStore()
    const modes = new Map<string, string>([['M', 'workspace-write']])
    const cwds = new Map<string, string>([['M', '/work']])
    const setCalls: string[] = []
    let said: number | undefined = 1
    const host = {
      async create(input: { cwd: string }) {
        const id = 't3-b1-1'
        modes.set(id, 'danger-full-access')
        cwds.set(id, input.cwd)
        return id
      },
      modeOf: (id: string) => modes.get(id),
      cwdOf: (id: string) => cwds.get(id),
      setMode: (id: string, m: string) => { setCalls.push(`${id}->${m}`); modes.set(id, m) },
      live: () => true,
      archived: () => false,
      userMessages: async () => said,
    }
    const agent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    const workers = new Workers({ db, scope: 'live:M', main: 'M', host: host as never, agent })
    const id = await workers.open('初始化工作会话')
    expect(modes.get(id)).toBe('workspace-write')

    // 用户把工作会话调成只读，没有说话。
    modes.set(id, 'read-only')
    setCalls.length = 0
    await expect(workers.prepare(id, 1), '工作会话比主会话严时，prepare 不得放行').rejects.toThrow()
    expect(setCalls, '权限只降不升，严禁调 setMode 抬回可写').toEqual([])
    expect(modes.get(id), '工作会话必须保持 read-only').toBe('read-only')
  })

  it('B1.2 Workers.prepare：会话历史读不准（userMessages=undefined / 抛错）必须失败关闭，不得放行', async () => {
    const db = makeStore()
    const modes = new Map<string, string>([['M', 'workspace-write']])
    const cwds = new Map<string, string>([['M', '/work']])
    let mode: 'undef' | 'throw' = 'undef'
    const host = {
      async create(input: { cwd: string }) {
        const id = 't3-b1-2'
        modes.set(id, 'workspace-write')
        cwds.set(id, input.cwd)
        return id
      },
      modeOf: (id: string) => modes.get(id),
      cwdOf: (id: string) => cwds.get(id),
      setMode: (id: string, m: string) => { modes.set(id, m) },
      live: () => true,
      archived: () => false,
      userMessages: async () => {
        if (mode === 'throw') throw new Error('history unreadable')
        return undefined
      },
    }
    const agent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    const workers = new Workers({ db, scope: 'live:M', main: 'M', host: host as never, agent })
    const id = await workers.open('初始化工作会话')

    await expect(workers.prepare(id, 1), 'userMessages 返回 undefined 必须拒发（不能 fail-open）').rejects.toThrow()
    mode = 'throw'
    await expect(workers.prepare(id, 1), 'userMessages 抛错必须拒发').rejects.toThrow()
  })

  it('B1.3 真实 DSH 端到端：工作会话被用户调成只读（没说话），按原 sessionId 接着派不得抬权且 0 发送', async () => {
    const b = await bridge({ mainMode: 'workspace-write' })
    const r1 = await b.submit('n30-b1-e2e-1', 'b1-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('b1-init')[0]!.sessionId
    expect(b.modeOf(worker)).toBe('workspace-write')

    // 用户把工作会话单独降成只读（不发任何消息）。
    b.host.setSandboxMode(worker, 'read-only')
    expect(b.modeOf(worker)).toBe('read-only')

    const r2 = await b.attempt({ kind: 'submit', requestId: 'n30-b1-e2e-2', text: `接着做 ${tag('b1-follow')}`, sessionId: worker })
    if (r2.rejected === undefined) await b.settle([r2.id])
    await sleep(200)

    expect(b.modeOf(worker), '工作会话权限不得被桥抬回 workspace-write').toBe('read-only')
    expect(b.sendsOf('b1-follow'), '工作会话比主会话严时不得发出').toEqual([])
  })

  it('B1.4 真实 DSH 端到端（排队空隙）：接着派还在排队时用户把工作会话调成只读，轮到时不得抬权且 0 发送', async () => {
    const b = await bridge({ mainMode: 'workspace-write', parallel: { enabled: true, max: 1 } })
    const r1 = await b.submit('n30-b1-q1', 'b1q-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('b1q-init')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    b.on('b1q-hold', hold('b1q-hold', gate.promise))
    const r2 = await b.submit('n30-b1-q2', 'b1q-hold', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('b1q-hold')).toHaveLength(1))

    // 接着派在名额满时排队。
    const r3 = await b.submit('n30-b1-q3', 'b1q-follow', worker)
    expect(r3.state).toBe('queued')

    // 排队空隙里，用户把工作会话降成只读。
    b.host.setSandboxMode(worker, 'read-only')
    gate.resolve()
    const [, j3] = await b.settle([r2.id, r3.id])

    expect(b.modeOf(worker), '排队结束后不得抬回 workspace-write').toBe('read-only')
    expect(b.sendsOf('b1q-follow'), '比主会话严时不得发出').toEqual([])
    expect(['cancelled', 'failed']).toContain(j3?.state)
  })

  it('B1.5 正对照（降权方向允许或拒发，绝不超权）：主会话从可写降为只读后，工作会话只可降到只读或拒发', async () => {
    const b = await bridge({ mainMode: 'workspace-write' })
    const r1 = await b.submit('n30-b1-down-1', 'b1d-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('b1d-init')[0]!.sessionId

    b.host.setSandboxMode(b.main, 'read-only')
    const r2 = await b.attempt({ kind: 'submit', requestId: 'n30-b1-down-2', text: `降权 ${tag('b1d-follow')}`, sessionId: worker })
    if (r2.rejected === undefined) await b.settle([r2.id])
    for (const s of b.sendsOf('b1d-follow')) {
      expect(s.mode, '主会话已只读，发出时工作会话不得仍是 workspace-write').toBe('read-only')
    }
  })

  it('B1.6 核验主会话调低后 500ms 内工作会话跟着降（空闲与在跑工作会话）', async () => {
    const b = await bridge({ mainMode: 'workspace-write', parallel: { enabled: true, max: 2 } })
    const r1 = await b.submit('n30-b16-idle', 'b16-idle', C.NEW)
    await b.settle([r1.id])
    const wIdle = b.sendsOf('b16-idle')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    b.on('b16-run', hold('b16-run', gate.promise))
    const r2 = await b.submit('n30-b16-run', 'b16-run', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('b16-run')).toHaveLength(1))
    const wRun = b.sendsOf('b16-run')[0]!.sessionId

    expect([b.modeOf(wIdle), b.modeOf(wRun)]).toEqual(['workspace-write', 'workspace-write'])
    const at = Date.now()
    b.host.setSandboxMode(b.main, 'read-only')
    // P01 声称主会话调低后 500ms 轮询内工作会话跟着降（给足 900ms 调度余量）。
    await vi.waitFor(() => {
      expect(b.modeOf(wIdle), '空闲工作会话未跟着降为 read-only').toBe('read-only')
      expect(b.modeOf(wRun), '在跑工作会话未跟着降为 read-only').toBe('read-only')
    }, { timeout: 900 })
    expect(Date.now() - at).toBeLessThan(900)
    gate.resolve()
    await b.settle([r2.id])
  })

  it('B1.7 preflight 之后、db.start 之前空隙用户把工作会话降成只读：mayDispatch 不得因 notWider 放行发出', async () => {
    const b = await bridge({ mainMode: 'workspace-write', parallel: { enabled: true, max: 1 } })
    const r1 = await b.submit('n30-b17-1', 'b17-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('b17-init')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    b.on('b17-slot', hold('b17-slot', gate.promise))
    const r2 = await b.submit('n30-b17-2', 'b17-slot', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('b17-slot')).toHaveLength(1))

    const r3 = await b.submit('n30-b17-3', 'b17-follow', worker)
    expect(r3.state).toBe('queued')

    // 钩在 db.start 之前（preflight 通过后、start 提交前）：用户把工作会话调成 read-only。
    const db = b.db as unknown as { start(scope: string, id: string, sid: string, allow?: () => boolean): boolean }
    const origStart = db.start.bind(db)
    let lowered = false
    db.start = (scope, id, sid, allow) => {
      if (!lowered && id === r3.id) {
        lowered = true
        b.host.setSandboxMode(worker, 'read-only')
      }
      return origStart(scope, id, sid, allow)
    }

    gate.resolve()
    await b.settle([r2.id, r3.id])
    expect(lowered, '未能命中 preflight 后、db.start 前的空隙').toBe(true)
    expect(b.modeOf(worker), '工作会话必须保持 read-only').toBe('read-only')
    expect(b.sendsOf('b17-follow'), '工作会话比主会话严时，即使在 preflight 之后调低也不得放行发出').toEqual([])
  })
})

describe('N30-B2 排队中 / 发出前用户在工作会话里说话：不得发出且回 OWNER_JOINED', () => {
  it('B2.1 真实 DSH 端到端（排队等名额，用户说完变空闲）：轮到时不得发出且记 OWNER_JOINED', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const r1 = await b.submit('n30-b2-a1', 'b2a-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('b2a-init')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    b.on('b2a-busy', hold('b2a-busy', gate.promise))
    const r2 = await b.submit('n30-b2-a2', 'b2a-busy', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('b2a-busy')).toHaveLength(1))

    // 第三笔按原工作会话接着派，因名额 1 在桥里排队。
    const r3 = await b.submit('n30-b2-a3', 'b2a-follow', worker)
    expect(r3.state).toBe('queued')

    // 排队期间用户在那个工作会话里说了话并结束。
    const a = agentOf(b, worker)
    a.followup(userMessage(`用户在排队期间说话 ${tag('b2a-owner')}`))
    await vi.waitFor(() => expect(b.sendsOf('b2a-owner')).toHaveLength(1))
    await a.whenIdle()

    // 放行占名额的第二笔，轮到第三笔。
    gate.resolve()
    const [, j3] = await b.settle([r2.id, r3.id])

    expect(b.sendsOf('b2a-follow'), '用户已在工作会话说话，排队中的接着派绝不可发出').toEqual([])
    expect(j3?.error, `应记 OWNER_JOINED，实际 ${JSON.stringify(j3)}`).toBe(C.codes.owner)

    // 此后该工作会话归用户，再次按原 sessionId 派也必须直接回 OWNER_JOINED。
    const r4 = await b.attempt({ kind: 'submit', requestId: 'n30-b2-a4', text: `再试 ${tag('b2a-after')}`, sessionId: worker })
    expect(r4.rejected).toBe(C.codes.owner)
    expect(b.sendsOf('b2a-after')).toEqual([])
  })

  it('B2.2 真实 DSH 端到端（轮到时用户仍在说话，经 waitingBusy 等到用户说完）：之后仍不得发出且回 OWNER_JOINED', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const r1 = await b.submit('n30-b2-b1', 'b2b-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('b2b-init')[0]!.sessionId

    const slotGate = Promise.withResolvers<void>()
    const ownerGate = Promise.withResolvers<void>()
    b.on('b2b-slot', hold('b2b-slot', slotGate.promise))
    b.on('b2b-owner', hold('b2b-owner', ownerGate.promise))

    const r2 = await b.submit('n30-b2-b2', 'b2b-slot', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('b2b-slot')).toHaveLength(1))

    // 第三笔排队等名额。
    const r3 = await b.submit('n30-b2-b3', 'b2b-follow', worker)
    expect(r3.state).toBe('queued')

    // 用户开始在工作会话里说话，但这一轮先扣住（不结束）。
    const a = agentOf(b, worker)
    a.followup(userMessage(`用户正在说话 ${tag('b2b-owner')}`))
    await vi.waitFor(() => expect(b.sendsOf('b2b-owner')).toHaveLength(1))

    // 现在放行 slotGate，让第三笔出队遇到「用户正忙（waitingBusy）」。
    slotGate.resolve()
    await b.settle([r2.id])
    await sleep(150)

    // 然后让用户那一轮结束变空闲。
    ownerGate.resolve()
    await a.whenIdle()
    const [j3] = await b.settle([r3.id])

    expect(b.sendsOf('b2b-follow'), '用户在工作会话里说完后，等忙的接着派绝不可发出').toEqual([])
    expect(j3?.error, `应记 OWNER_JOINED，实际 ${JSON.stringify(j3)}`).toBe(C.codes.owner)
  })

  it('B2.3 真实 DSH 端到端（新建工作会话建好后、db.start 发出前）：用户在刚出现的工作会话里说话，不得发出', async () => {
    const b = await bridge()
    const db = b.db as unknown as { pendingReview(scope: string, session: string): unknown }
    const original = db.pendingReview.bind(db)
    let injected = false
    let ownerTurn: Promise<void> | undefined
    db.pendingReview = (scope: string, session: string) => {
      if (!injected && session !== b.main && b.created().includes(session)) {
        injected = true
        const a = agentOf(b, session)
        a.followup(userMessage(`用户抢先说话 ${tag('b2c-owner')}`))
        ownerTurn = a.whenIdle()
      }
      return original(scope, session)
    }

    const r = await b.submit('n30-b2-c1', 'b2c-new', C.NEW)
    const [job] = await b.settle([r.id])
    if (ownerTurn) await ownerTurn

    expect(injected, '未能命中建好会话后、发出前的空隙').toBe(true)
    expect(b.sendsOf('b2c-owner').length).toBeGreaterThanOrEqual(1)
    expect(b.sendsOf('b2c-new'), '用户已在新建的工作会话里说话，桥不得再发').toEqual([])
    expect(['failed', 'cancelled']).toContain(job?.state)
  })

  it('B2.4 真实 DSH 端到端（接着派在 preflight 通过瞬间 / waitingBusy 期间用户说话）：等用户说完后仍不得发出且回 OWNER_JOINED', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const r1 = await b.submit('n30-b24-1', 'b24-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('b24-init')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    b.on('b24-slot', hold('b24-slot', gate.promise))
    const r2 = await b.submit('n30-b24-2', 'b24-slot', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('b24-slot')).toHaveLength(1))

    const r3 = await b.submit('n30-b24-3', 'b24-follow', worker)
    expect(r3.state).toBe('queued')

    // 钩在工作会话 readEvents（preflight 读历史返回的那一刻）：用户刚把消息放进 inbox，
    // preflight 读到旧条数放行，紧接着 runner 看到 busy=true 进 waitingBusy 等用户说完。
    const ag = agentOf(b, worker) as unknown as {
      followup(m: unknown): void; whenIdle(): Promise<void>
      session: { readEvents: () => Promise<unknown[]> }
    }
    const origRead = ag.session.readEvents.bind(ag.session)
    let injected = false
    let ownerIdle: Promise<void> | undefined
    ag.session.readEvents = async () => {
      const evs = await origRead()
      if (!injected) {
        injected = true
        ag.followup(userMessage(`用户在 preflight 返回瞬间说话 ${tag('b24-owner')}`))
        ownerIdle = ag.whenIdle()
      }
      return evs
    }

    gate.resolve()
    const [, j3] = await b.settle([r2.id, r3.id])
    if (ownerIdle) await ownerIdle

    expect(injected, '未能命中 preflight 读历史瞬间的空隙').toBe(true)
    expect(b.sendsOf('b24-owner').length).toBeGreaterThanOrEqual(1)
    expect(b.sendsOf('b24-follow'), '用户在 preflight 后/waitingBusy 期间说话，runner 不得等用户说完再发出').toEqual([])
    expect(j3?.error, `应记 OWNER_JOINED，实际 ${JSON.stringify(j3)}`).toBe(C.codes.owner)
  })
})

describe('N30-B3 取消未确认 / 超时未确认必须继续占名额，直到后端真正停下', () => {
  it('B3.1 Runner（取消未确认）：上限 2、派 4 笔、取消前 2 笔且未确认停下 → 并发轮数 ≤ 2，真正 settle 后才释放名额', async () => {
    const db = makeStore()
    let seq = 0, openTurns = 0, maxOpen = 0, created = 0
    const resolvers = new Map<string, () => void>()
    const backend = {
      async acquire(s?: string) { if (s) return s; created++; return `w${++seq}` },
      busy: () => false,
      run(sid: string, _text: string, _sig: AbortSignal) {
        openTurns++
        maxOpen = Math.max(maxOpen, openTurns)
        return new Promise<{ stopReason: string; text: string }>(resolve => {
          resolvers.set(sid, () => { openTurns--; resolve({ stopReason: 'cancelled', text: '' }) })
        })
      },
    }
    const runner = new Runner(db, 'live:M', backend, {
      maxActive: 9, maxQueued: 1, timeoutMs: 600_000, cancelMs: 120, simulation: false, session: 'M',
      releaseSlotOnUnconfirmed: true,
      workers: { slots: () => 2, maxQueued: 16 },
    })

    const ids = Array.from({ length: 4 }, (_, i) => runner.submit(`n30-b3-c-${i}`, `task ${i}`, undefined, () => true).id)
    await vi.waitFor(() => expect(openTurns).toBe(2))
    expect(created).toBe(2)

    // 取消前 2 笔，后端不响应 abort → cancelMs 后变 uncertain / CANCEL_NOT_CONFIRMED。
    expect(runner.cancel(ids[0]!).state).toBe('cancelling')
    expect(runner.cancel(ids[1]!).state).toBe('cancelling')
    await vi.waitFor(() => {
      expect(runner.status(ids[0]!).state).toBe('uncertain')
      expect(runner.status(ids[1]!).state).toBe('uncertain')
    })
    await sleep(250)

    expect(maxOpen, '未确认停下的轮释放了名额，同时开着的轮数超过上限 2').toBeLessThanOrEqual(2)
    expect(openTurns, '后端仍挂着前 2 轮，不得再开第 3、4 轮').toBe(2)
    expect(created, '未确认停下前不得为排队任务新建工作会话').toBe(2)
    expect(runner.status(ids[2]!).state).toBe('queued')
    expect(runner.status(ids[3]!).state).toBe('queued')

    // 前 2 轮真正 settle 后，名额必须恢复，后 2 笔顺利跑起并完成。
    for (const sid of ['w1', 'w2']) resolvers.get(sid)?.()
    await vi.waitFor(() => expect(created).toBe(4))
    expect(maxOpen, '整个过程同时开着的轮数始终 ≤ 2').toBeLessThanOrEqual(2)
    for (const sid of ['w3', 'w4']) resolvers.get(sid)?.()
    await runner.stop()
  })

  it('B3.2 Runner（超时未确认）：上限 2、前 2 笔超时且未确认停下 → 并发轮数 ≤ 2，真正 settle 后才释放名额', async () => {
    const db = makeStore()
    let seq = 0, openTurns = 0, maxOpen = 0, created = 0
    const resolvers = new Map<string, () => void>()
    const backend = {
      async acquire(s?: string) { if (s) return s; created++; return `t${++seq}` },
      busy: () => false,
      run(sid: string, _text: string, _sig: AbortSignal) {
        openTurns++
        maxOpen = Math.max(maxOpen, openTurns)
        return new Promise<{ stopReason: string; text: string }>(resolve => {
          resolvers.set(sid, () => { openTurns--; resolve({ stopReason: 'end_turn', text: 'late' }) })
        })
      },
    }
    const runner = new Runner(db, 'live:M', backend, {
      maxActive: 9, maxQueued: 1, timeoutMs: 120, cancelMs: 120, simulation: false, session: 'M',
      releaseSlotOnUnconfirmed: true,
      workers: { slots: () => 2, maxQueued: 16 },
    })

    const ids = Array.from({ length: 4 }, (_, i) => runner.submit(`n30-b3-t-${i}`, `task ${i}`, undefined, () => true).id)
    await vi.waitFor(() => expect(openTurns).toBe(2))

    // 等前 2 笔触发 timeoutMs + cancelMs → TIMEOUT_UNCONFIRMED。
    await vi.waitFor(() => {
      expect(runner.status(ids[0]!).error).toBe('TIMEOUT_UNCONFIRMED')
      expect(runner.status(ids[1]!).error).toBe('TIMEOUT_UNCONFIRMED')
    }, { timeout: 3000 })
    await sleep(250)

    expect(maxOpen, '超时未确认的轮提前释放了名额，超过上限 2').toBeLessThanOrEqual(2)
    expect(created, '超时未确认期间不得为排队任务新建会话').toBe(2)

    // 真正 settle 后才释放名额。
    for (const sid of ['t1', 't2']) resolvers.get(sid)?.()
    await vi.waitFor(() => expect(created).toBe(4))
    expect(maxOpen).toBeLessThanOrEqual(2)
    for (const sid of ['t3', 't4']) resolvers.get(sid)?.()
    await runner.stop()
  })

  it('B3.3 Runner（主会话取消未确认）：主会话那轮仍在后端挂着时，ownerBusy() 必须仍为 true（不把主会话线路错算成空闲）', async () => {
    const db = makeStore()
    let finishMain!: () => void
    const backend = {
      async acquire(s?: string) { return s ?? 'w1' },
      busy: () => false,
      run(_sid: string, _text: string, _sig: AbortSignal) {
        return new Promise<{ stopReason: string; text: string }>(resolve => {
          finishMain = () => resolve({ stopReason: 'cancelled', text: '' })
        })
      },
    }
    const runner: InstanceType<typeof Runner> = new Runner(db, 'live:M', backend, {
      maxActive: 9, maxQueued: 1, timeoutMs: 600_000, cancelMs: 120, simulation: false, session: 'M',
      releaseSlotOnUnconfirmed: true,
      workers: { slots: (): number => (runner.ownerBusy() ? 1 : 2), maxQueued: 16 },
    })

    const m = runner.submit('n30-b3-main', 'main task', 'M', () => true)
    await vi.waitFor(() => expect(runner.ownerBusy()).toBe(true))
    runner.cancel(m.id)
    await vi.waitFor(() => expect(runner.status(m.id).state).toBe('uncertain'))
    await sleep(100)

    expect(runner.ownerBusy(), '主会话轮未确认停下，仍占着订阅线路，ownerBusy 不得变 false').toBe(true)
    finishMain()
    await vi.waitFor(() => expect(runner.ownerBusy()).toBe(false))
    await runner.stop()
  })
})
