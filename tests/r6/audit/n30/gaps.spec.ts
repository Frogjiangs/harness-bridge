// N30 · 「检查通过 → 真正发出（含多步后续步骤）」各空隙的同类漏网用例与 9 类用户动作对抗验证。
// 可直接拷入 harness-bridge/tests/r6/audit/n30/；也支持 S06_SRC 指向另一份 src 副本。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { OFFICIAL, PAID, userMessage } from '../../agent/live-fixture.ts'
import { C, MODE_RANK, hold, openBridge, sleep, steps, tag, type Bridge } from '../s06/kit.ts'
import * as workersModule from '../../../../src/workers.ts'
import * as runnerModule from '../../../../src/runner.ts'
import * as storeModule from '../../../../src/store.ts'
import * as rememberedDeviceModule from '../../../../src/remembered-device.ts'

vi.setConfig({ testTimeout: 45_000 })

const SRC = process.env.S06_SRC
const loadSrc = async <T>(name: string, fallback: T): Promise<T> => {
  if (!SRC) return fallback
  const base = SRC.startsWith('file://') ? SRC : pathToFileURL(SRC).href
  return await import(/* @vite-ignore */ `${base.replace(/\/$/, '')}/${name}`) as T
}
const { Workers } = await loadSrc('workers.ts', workersModule)
const { Runner } = await loadSrc('runner.ts', runnerModule)
const { JobStore } = await loadSrc('store.ts', storeModule)
const { clearDevice, enrollDevice } = await loadSrc('remembered-device.ts', rememberedDeviceModule)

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
  const dir = mkdtempSync(join(tmpdir(), 'hb-n30g-'))
  tempDirs.push(dir)
  const db = new JobStore(join(dir, 'live.sqlite'))
  openStores.push(db)
  return db
}

function agentOf(b: Bridge, id: string) {
  const handle = (b.host.ctx.get('agents') as unknown as { get(id: unknown): unknown }).get(SessionId(id)) as
    { agent?: { followup(m: unknown): void; steer(m: unknown): void; whenIdle(): Promise<void>; model: { select(s: unknown): void } } } | undefined
  const agent = handle?.agent ?? (handle as unknown as { followup(m: unknown): void; steer(m: unknown): void; whenIdle(): Promise<void>; model: { select(s: unknown): void } })
  if (agent === undefined) throw new Error(`session ${id} is not loaded`)
  return agent
}

describe('N30-G1 说话类同类漏洞：拒发任务虚增 sent 计数，掩盖随后用户在工作会话里说的 1 句话', () => {
  it('G1.1 真实 DSH 端到端：一笔接着派在 db.start 后被 agent.run 拒发（0 条 user/message 落盘），随后用户说 1 句话，再派不得绕过 OWNER_JOINED', async () => {
    const b2 = await bridge({ parallel: { enabled: true, max: 1 } })
    const a1 = await b2.submit('n30-g1x-1', 'g1x-init', C.NEW)
    await b2.settle([a1.id])
    const w2 = b2.sendsOf('g1x-init')[0]!.sessionId

    const holdGate = Promise.withResolvers<void>()
    b2.on('g1x-hold', hold('g1x-hold', holdGate.promise))
    const aHold = await b2.submit('n30-g1x-hold', 'g1x-hold', C.NEW)
    await vi.waitFor(() => expect(b2.sendsOf('g1x-hold')).toHaveLength(1))

    const a2 = await b2.submit('n30-g1x-2', 'g1x-refused', w2)
    expect(a2.state).toBe('queued')

    // 卸载 Smart Flash，然后放行 aHold → a2 出队落 running 后在 agent.run 被拒（SUBSCRIPTION_UNAVAILABLE，DSH 0 条新 user/message）。
    await b2.host.unloadFlash()
    holdGate.resolve()
    const [, j2] = await b2.settle([aHold.id, a2.id])
    expect(b2.sendsOf('g1x-refused')).toEqual([])
    expect(['failed', 'cancelled']).toContain(j2?.state)

    // 恢复 Smart Flash。
    await b2.host.loadFlash()

    // 现在用户在 w2 里说 1 句话！
    const ag = agentOf(b2, w2)
    ag.followup(userMessage(`用户接管说话 ${tag('g1x-owner')}`))
    await vi.waitFor(() => expect(b2.sendsOf('g1x-owner')).toHaveLength(1))
    await ag.whenIdle()

    // T3 再往 w2 提交：必须识破用户已说话，拒为 OWNER_JOINED，0 发送！
    const a3 = await b2.attempt({ kind: 'submit', requestId: 'n30-g1x-3', text: `应被拒 ${tag('g1x-leak')}`, sessionId: w2 })
    if (a3.rejected === undefined) await b2.settle([a3.id])
    expect(b2.sendsOf('g1x-leak'), '未落盘的拒发任务虚增了 sent 计数，掩盖了用户说话，导致照发进用户会话').toEqual([])
    if (a3.rejected !== undefined) expect(a3.rejected).toBe(C.codes.owner)
    else expect((await b2.status(a3.id)).error).toBe(C.codes.owner)
  })
})

describe('N30-G2 归档类同类漏洞：按第 6 条裁定（工作会话归档后接着派会自动反归档），但 preflight 后归档仍发进归档态隐藏会话、主会话归档仍继续建新会话', () => {
  it('G2.1 第 6 条裁定对照（排队期间归档工作会话）：若发出，发出前必须已取消归档（绝不可发进仍处于归档态的会话）', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const archivedIds: unknown[] = []
    await b.host.ctx.plugin({
      name: 'n30-workspace-registry-g21',
      apply(ctx) {
        ctx.provide('workspaceRegistry' as never, {
          list: () => [{ sessionIds: [SessionId(b.main)], attachSession: async () => {} }],
          get archivedSessionIds() { return archivedIds },
          archiveSession: async (id: unknown) => { archivedIds.push(id) },
          unarchiveSession: async (id: unknown) => {
            const idx = archivedIds.findIndex(x => String(x) === String(id))
            if (idx >= 0) archivedIds.splice(idx, 1)
          },
        } as never)
      },
    })

    const r1 = await b.submit('n30-g21-1', 'g21-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('g21-init')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    b.on('g21-hold', hold('g21-hold', gate.promise))
    const r2 = await b.submit('n30-g21-2', 'g21-hold', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('g21-hold')).toHaveLength(1))

    const r3 = await b.submit('n30-g21-3', 'g21-follow', worker)
    expect(r3.state).toBe('queued')

    // 排队期间用户归档工作会话。
    archivedIds.push(SessionId(worker))
    gate.resolve()
    await b.settle([r2.id, r3.id])

    // 若按第 6 条裁定允许发出，则发出时该会话必须已被取消归档；0.2.19 未重跑 prepare 导致在仍归档状态下直接发出。
    if (b.sendsOf('g21-follow').length > 0) {
      expect(archivedIds.some(x => String(x) === worker), '工作会话仍处于归档态就被发出（未反归档也未拦截）').toBe(false)
    }
  })

  it('G2.2 真实 DSH 端到端（preflight 通过后、db.start 之前归档工作会话）：不得发进仍处于归档态的隐藏会话', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const archivedIds: unknown[] = []
    await b.host.ctx.plugin({
      name: 'n30-workspace-registry-g22',
      apply(ctx) {
        ctx.provide('workspaceRegistry' as never, {
          list: () => [{ sessionIds: [SessionId(b.main)], attachSession: async () => {} }],
          get archivedSessionIds() { return archivedIds },
          archiveSession: async (id: unknown) => { archivedIds.push(id) },
          unarchiveSession: async (id: unknown) => {
            const idx = archivedIds.findIndex(x => String(x) === String(id))
            if (idx >= 0) archivedIds.splice(idx, 1)
          },
        } as never)
      },
    })

    const r1 = await b.submit('n30-g22-1', 'g22-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('g22-init')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    b.on('g22-hold', hold('g22-hold', gate.promise))
    const r2 = await b.submit('n30-g22-2', 'g22-hold', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('g22-hold')).toHaveLength(1))

    const r3 = await b.submit('n30-g22-3', 'g22-follow', worker)
    expect(r3.state).toBe('queued')

    // 钩在 db.start 前瞬间（preflight 已通过）：用户归档工作会话。
    const db = b.db as unknown as { start(scope: string, id: string, sid: string, allow?: () => boolean): boolean }
    const origStart = db.start.bind(db)
    let archivedAtStart = false
    db.start = (scope, id, sid, allow) => {
      if (!archivedAtStart && id === r3.id) {
        archivedAtStart = true
        archivedIds.push(SessionId(worker))
      }
      return origStart(scope, id, sid, allow)
    }

    gate.resolve()
    await b.settle([r2.id, r3.id])

    expect(archivedAtStart, '未能命中 preflight 后、db.start 前空隙').toBe(true)
    if (b.sendsOf('g22-follow').length > 0) {
      expect(archivedIds.some(x => String(x) === worker), '工作会话处于归档隐藏状态却被直接发送（未反归档也未拦截）').toBe(false)
    }
  })

  it('G2.3 真实 DSH 端到端（归档主会话）：主控裁定，主会话归档不等于撤权，new 照常建工作会话并发出', async () => {
    const b = await bridge()
    const archivedIds: unknown[] = []
    await b.host.ctx.plugin({
      name: 'n30-workspace-registry-g23',
      apply(ctx) {
        ctx.provide('workspaceRegistry' as never, {
          list: () => [{ sessionIds: [SessionId(b.main)], attachSession: async () => {} }],
          get archivedSessionIds() { return archivedIds },
          archiveSession: async (id: unknown) => { archivedIds.push(id) },
          unarchiveSession: async () => {},
        } as never)
      },
    })

    archivedIds.push(SessionId(b.main))
    const r = await b.attempt({ kind: 'submit', requestId: 'n30-g23-1', text: `主已归档 ${tag('g23-new')}`, sessionId: C.NEW })
    if (r.rejected === undefined) await b.settle([r.id])

    expect(r.rejected, '主会话归档不是撤权，T3 仍可派新活').toBeUndefined()
    expect(b.sendsOf('g23-new').length, '新建工作会话照常发出').toBeGreaterThanOrEqual(1)
  })
})

describe('N30-G3 改权限类 G5 空隙：多步任务第 1 步后主会话降为只读，工作会话第 2 步不得仍以可写发出', () => {
  it('G3.1 真实 DSH 端到端：主会话在多步任务第 1 步后调成 read-only，工作会话后续步骤不得高于主会话权限', async () => {
    const b = await bridge({ mainMode: 'workspace-write' })
    b.on('g3-multi', steps('g3-multi', 3, 120, () => b.sendsOf('g3-multi').length))
    const r = await b.submit('n30-g3-1', 'g3-multi', C.NEW)

    // 第 1 步已发出，在第 2 步发出前把主会话降为 read-only。
    await vi.waitFor(() => expect(b.sendsOf('g3-multi').length).toBeGreaterThanOrEqual(1))
    b.host.setSandboxMode(b.main, 'read-only')

    await b.settle([r.id])
    const afterLower = b.sendsOf('g3-multi').slice(1)
    for (const s of afterLower) {
      expect(
        MODE_RANK[s.mode ?? 'danger-full-access']!,
        `第 ${s.step} 步在主会话已降为 ${s.mainMode} 后仍以 ${s.mode} 发出`,
      ).toBeLessThanOrEqual(MODE_RANK['read-only']!)
    }
  })
})

describe('N30-G4 移到别的工作区 / cwd 漂移：工作会话与主会话目录不再一致时不得继续发出', () => {
  it('G4.1 Workers.prepare + sameMode：工作会话或主会话目录（cwd）变化后，prepare 必须拒绝', async () => {
    const db = makeStore()
    const modes = new Map<string, string>([['M', 'workspace-write']])
    const cwds = new Map<string, string>([['M', '/work-a']])
    const host = {
      async create(input: { cwd: string }) {
        const id = 't3-g4-1'
        modes.set(id, 'workspace-write')
        cwds.set(id, input.cwd)
        return id
      },
      modeOf: (id: string) => modes.get(id),
      cwdOf: (id: string) => cwds.get(id),
      setMode: (id: string, m: string) => { modes.set(id, m) },
      live: () => true,
      archived: () => false,
      userMessages: async () => 1,
    }
    const agent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    const workers = new Workers({ db, scope: 'live:M', main: 'M', host: host as never, agent })
    const id = await workers.open('任务')

    // 工作会话被移到另一个工作区目录。
    cwds.set(id, '/work-b')
    await expect(workers.prepare(id, 1), '工作会话 cwd 已偏离主会话，prepare 必须拒绝').rejects.toThrow()
  })

  it('G4.2 Workers.open：建会话异步等待期间主会话 cwd 变更，open 必须重读主会话 cwd 并拒绝不一致', async () => {
    const db = makeStore()
    const modes = new Map<string, string>([['M', 'workspace-write']])
    const cwds = new Map<string, string>([['M', '/work-a']])
    const host = {
      async create(input: { cwd: string }) {
        const id = 't3-g4-2'
        modes.set(id, 'workspace-write')
        cwds.set(id, input.cwd)
        // 建会话返回前主会话被移到了另一个目录。
        cwds.set('M', '/work-b')
        return id
      },
      modeOf: (id: string) => modes.get(id),
      cwdOf: (id: string) => cwds.get(id),
      setMode: (id: string, m: string) => { modes.set(id, m) },
    }
    const agent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    const workers = new Workers({ db, scope: 'live:M', main: 'M', host: host as never, agent })
    await expect(workers.open('任务'), 'open 返回前主会话 cwd 已变，不得按旧 cwd 放行').rejects.toThrow('WORKER_UNAVAILABLE')
  })
})

describe('N30-G5 Runner withStartGuard 原子落库空隙：start 事务内检查 mayDispatch 必须传入 sid', () => {
  it('G5.1 new 任务在 db.start 事务守卫里必须拿到已建成的 sid，否则未发送任务被错提交成 running', async () => {
    const db = makeStore()
    let guardCalls = 0
    let sawRunningCommitted = false
    const origStart = db.start.bind(db)
    db.start = ((scope: string, id: string, sessionId: string, allow?: () => boolean) => {
      const ok = origStart(scope, id, sessionId, allow)
      if (ok) sawRunningCommitted = true
      return ok
    }) as typeof db.start

    const seenArgs: Array<string | undefined> = []
    let ran = 0
    const runner = new Runner(db, 'live:M', {
      async acquire(s?: string) { return s ?? 'w-guard' },
      busy: () => false,
      async run() { ran++; return { stopReason: 'end_turn', text: 'bad' } },
    }, {
      maxActive: 4, maxQueued: 1, simulation: false, session: 'M',
      workers: { slots: () => 2, maxQueued: 16 },
    })

    // 模拟桌面端 mayDispatch(sid)：只在真正传入具体工作会话 sid 且处于第 2 次及以后调用（start 事务内）时返回 false。
    let withSidCount = 0
    const r = runner.submit('n30-g5-1', 'new task', undefined, (sid?: string) => {
      seenArgs.push(sid)
      if (sid === undefined) return true
      withSidCount++
      // 第 1 次（loop 顶部 denied()）允许，紧接着进 withStartGuard 事务守卫时已失效。
      if (withSidCount >= 2) { guardCalls++; return false }
      return true
    })

    await vi.waitFor(() => expect(runner.status(r.id).state).toBe('cancelled'))
    expect(ran).toBe(0)
    // 如果 withStartGuard 漏传 sid，则事务内拿到 undefined 返回 true，先把 running 写进 SQLite，之后第 527 行才拦下！
    expect(sawRunningCommitted, `withStartGuard 漏传 sid 导致未发任务先落盘 running，seenArgs=${JSON.stringify(seenArgs)}`).toBe(false)
    expect(guardCalls).toBeGreaterThanOrEqual(1)
    await runner.stop()
  })
})

describe('N30-G6 其余用户动作（改模型、删除会话、停用桥、换会话绑定、退出登录/卸载 Flash）在排队与发出空隙的防线验证', () => {
  it('G6.1 改模型（排队空隙切到付费/官方模型）：0 付费请求、0 官方请求', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const r1 = await b.submit('n30-g61-1', 'g61-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('g61-init')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    b.on('g61-hold', hold('g61-hold', gate.promise))
    const r2 = await b.submit('n30-g61-2', 'g61-hold', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('g61-hold')).toHaveLength(1))

    const r3 = await b.submit('n30-g61-3', 'g61-paid', worker)
    expect(r3.state).toBe('queued')

    // 排队空隙把工作会话切成付费/官方模型。
    agentOf(b, worker).model.select({ ...OFFICIAL })
    gate.resolve()
    const [, j3] = await b.settle([r2.id, r3.id])

    expect(b.host.official.calls, '切到官方按量模型后绝对不能发').toEqual([])
    expect(b.host.paid.calls).toEqual([])
    expect(b.sendsOf('g61-paid')).toEqual([])
    expect(['failed', 'cancelled']).toContain(j3?.state)

    // 再试 PAID 模型。
    agentOf(b, worker).model.select({ ...PAID })
    const r4 = await b.attempt({ kind: 'submit', requestId: 'n30-g61-4', text: `付费 ${tag('g61-paid2')}`, sessionId: worker })
    expect(r4.rejected).toBeDefined()
    expect(b.host.paid.calls).toEqual([])
  })

  it('G6.2 删除/卸载工作会话（排队空隙 dispose + 不可重开）：0 发送', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    // 捕获 DSH agents.create 返回的 AgentHandle，以便模拟用户真正卸载/删除工作会话。
    const original = Symbol.for('cordis.original')
    const handles = new Map<string, { dispose(): Promise<void> }>()
    const agProxy = b.host.ctx.get('agents') as unknown as Record<PropertyKey, unknown>
    const agents = (agProxy[original] ?? agProxy) as { create(o: unknown): Promise<{ agent?: { session?: { id?: unknown } }; dispose(): Promise<void> }>; get(id: unknown): unknown }
    const origCreate = agents.create
    agents.create = async function (this: unknown, o: unknown) {
      const h = await origCreate.call(this, o)
      const sid = String(h.agent?.session?.id ?? (o as { sessionId?: unknown })?.sessionId ?? '')
      if (sid) handles.set(sid, h)
      return h
    }

    const r1 = await b.submit('n30-g62-1', 'g62-init', C.NEW)
    await b.settle([r1.id])
    const worker = b.sendsOf('g62-init')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    b.on('g62-hold', hold('g62-hold', gate.promise))
    const r2 = await b.submit('n30-g62-2', 'g62-hold', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('g62-hold')).toHaveLength(1))

    const r3 = await b.submit('n30-g62-3', 'g62-gone', worker)
    expect(r3.state).toBe('queued')

    // 排队空隙删除该工作会话：dispose 且从 sessionController 不可重开（模拟已从磁盘删除）。
    const scProxy = b.host.ctx.get('sessionController') as unknown as Record<PropertyKey, unknown> | undefined
    const sc = (scProxy?.[original] ?? scProxy) as { resolveAgent?: (id: unknown) => Promise<unknown> } | undefined
    if (sc?.resolveAgent) {
      const origResolve = sc.resolveAgent.bind(sc)
      sc.resolveAgent = async (id: unknown) => {
        if (String(id) === worker) throw new Error('SESSION_DELETED')
        return origResolve(id)
      }
    }
    const handle = handles.get(worker)
    expect(handle, '应捕获到工作会话的 AgentHandle').toBeDefined()
    await handle!.dispose()
    expect(agents.get(SessionId(worker)), '工作会话应已从 agents 中卸载').toBeUndefined()
    gate.resolve()
    const [, j3] = await b.settle([r2.id, r3.id])

    expect(b.sendsOf('g62-gone'), '已删除/卸载的工作会话不得再发送').toEqual([])
    expect(['failed', 'cancelled']).toContain(j3?.state)
  })

  it('G6.3 换会话绑定（授权文件切换到另一主会话）：旧绑定排队的任务立即停发，不串会话', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const other = await b.openOwn('n30-other-main')
    void other
    const gate = Promise.withResolvers<void>()
    b.on('g63-hold', hold('g63-hold', gate.promise))
    const r1 = await b.submit('n30-g63-1', 'g63-hold', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('g63-hold')).toHaveLength(1))
    const r2 = await b.submit('n30-g63-2', 'g63-queued', C.NEW)
    expect(r2.state).toBe('queued')

    // 把本机授权改绑到另一个会话。
    clearDevice(b.dir)
    enrollDevice(b.dir, 'n30-other-main', true)
    await sleep(350)
    gate.resolve()
    const [, j2] = await b.settle([r1.id, r2.id])

    expect(b.sendsOf('g63-queued'), '切换绑定主会话后，旧绑定的排队任务不得发出').toEqual([])
    expect(j2?.error).toBe(C.codes.notSent)
  })

  it('G6.4 退出登录 / 卸载并重载 Smart Flash（排队与多步空隙）：旧任务 0 发送，不跨实例续跑', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 2 } })
    b.on('g64-multi', steps('g64-multi', 5, 80, () => b.sendsOf('g64-multi').length))
    const r1 = await b.submit('n30-g64-1', 'g64-multi', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('g64-multi').length).toBeGreaterThanOrEqual(1))

    // 卸载并重新加载 Smart Flash（模拟退出再重新登录）。
    await b.host.unloadFlash()
    const countAfterUnload = b.sendsOf('g64-multi').length
    await b.host.loadFlash()
    const [j1] = await b.settle([r1.id])
    await sleep(250)

    expect(b.sendsOf('g64-multi').length, 'Smart Flash 卸载重载后，旧任务不得继续发下一步').toBe(countAfterUnload)
    expect(['uncertain', 'failed']).toContain(j1?.state)
  })
})
