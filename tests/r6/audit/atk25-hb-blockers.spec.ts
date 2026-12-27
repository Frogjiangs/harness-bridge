/**
 * 0.2.25 · 桥接器【挡路】5 项 P0 阻断 + Opus P2-4 离线回归单测：
 * - P0-4 (Bridge 侧): bridge_route 禁止 T3 指定非订阅线路（deepseek-api / 第三方按量 / 动态非订阅）
 * - P0-8: TaskTree follow 轮 [since, endedAt] 区间匹配 + release/overFollow 前先 scan 锁定子智能体
 * - P0-9: Workers.sweep / cleanup / trim 保护含停泊子智能体工作会话 + delegatedRoots 撤权/停机全覆盖
 * - P0-10: skill-invocation 移出白名单；agent-message/subagent-settled 校验 TaskTree 归属；
 *          desktop-agent(preStepGuard/cancelOwnTurn) 与 task-tree(stopTree) 统一真人干预判定；
 *          user-approval / working-directory 在空闲主会话 vs 工作会话 vs 运行中第 2+ 步的一致边界；
 *          Opus P2-4: e.data 存在但缺 source 时绝不回退读顶层 e.source
 * - P0-11: 真人放宽工作会话权限立刻 OWNER_JOINED 且绝不调 setMode 覆盖；
 *          非桥接 agent/inbox/spliced (removedCount>0, outcome:'canceled') 计入真人操作，桥自撤回放行；
 *          prepare() unarchive() 后复查 ownerCheck+pendingInput；runner.ts journalTransient 退避后重跑 preflight
 * - 复验 N1/N2/N3（reverify-opus/REVERIFY.md，先红后绿）：
 *   N1 重启后工作会话自身子智能体的 subagent-settled / agent-message 凭工作会话自己日志里的 subagent/catalog
 *      与会话头链认出，不误报 OWNER_JOINED；外来中继照拦；
 *   N2 外来 agent-message 中继 / 运行中设置提示插入桥任务轮：task-tree stepOf 与 desktop-agent isOwnerMessage 同步交还，
 *      撤销后真人后续步骤不被误拦；
 *   N3 given 落盘（bridge_workers.given_mode）：重启后 narrow()/prepare()/ready() 对同一状态结论一致，
 *      既不静默覆盖真人放宽，也不对主会话收窄/放宽的合法场景误报接手。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { assertCommand } from '../../../src/commands.ts'
import { bridgeMessageKey, bridgeSpliceKey, createDesktopAgent, TASK_CODES } from '../../../src/desktop-agent.ts'
import { createLiveDesktopPort } from '../../../src/live-desktop.ts'
import { liveRoute, SUBSCRIPTIONS_SERVICE } from '../../../src/live-service.ts'
import { isValidPick, isValidRouteName } from '../../../src/protocol.ts'
import { Runner } from '../../../src/runner.ts'
import { JobStore, JobStoreError } from '../../../src/store.ts'
import {
  beginTask, delegatedRoots, endTask, hasDelegated, overFollow, resetTrees,
  stepOf, stopDelegated, stopTree, treeOf, type TreeHeader, type TreeHost,
} from '../../../src/task-tree.ts'
import { WORKER_CACHE_MAX, dshWorkerHost, SYSTEM_SOURCES, Workers, type WorkerHost } from '../../../src/workers.ts'

afterEach(() => {
  vi.useRealTimers()
  resetTrees()
})

describe('P0-4 (Bridge 侧) · bridge_route 禁止 T3 锁定非订阅/官方线路', () => {
  it('protocol.ts 与 commands.ts 拒绝 deepseek-api 与全部内置按量线路，但保留 isValidRouteName 供展示投影', () => {
    for (const nonSub of ['deepseek-api', 'openrouter', 'opencode-zen', 'deepinfra', 'official']) {
      expect(isValidPick(nonSub), nonSub).toBe(false)
      expect(() => assertCommand({ kind: 'route', pick: nonSub }), nonSub).toThrow('BAD_COMMAND')
    }
    expect(isValidRouteName('deepseek-api')).toBe(true)
    for (const sub of ['auto', 'go', 'ollama', 'qwen-token-plan-cn']) {
      expect(isValidPick(sub), sub).toBe(true)
      expect(() => assertCommand({ kind: 'route', pick: sub }), sub).not.toThrow()
    }
    // 用户在 Smart Flash 面板自选 deepseek-api 时，liveRoute 仍可正常投影展示。
    const projected = liveRoute({
      apiVersion: 1,
      pick: 'deepseek-api',
      meters: { 'deepseek-api': { eligible: true, checkedAt: 1000 } },
    })
    expect(projected.mode).toBe('deepseek-api')
  })

  it('live-desktop.ts route() 拒绝 deepseek-api 与动态非订阅线路，绝不调用 service.pick', async () => {
    const pickCalls: Array<{ id: string; value: string; by?: string }> = []
    let mode = 'auto'
    const service = {
      apiVersion: 1,
      project: () => ({
        pick: mode,
        meters: {
          go: { eligible: true, checkedAt: Date.now() },
          'deepseek-api': { eligible: true, checkedAt: Date.now() },
          'custom-payg': { eligible: true, checkedAt: Date.now() },
        },
        subscriptionRoutes: ['go'],
      }),
      pick: (id: string, value: string, by?: string) => {
        pickCalls.push({ id, value, by })
        mode = value
      },
      owns: () => false,
    }
    const ctx = {
      get: (k: string) => (k === SUBSCRIPTIONS_SERVICE ? service : undefined),
      on: () => () => {},
      effect: () => {},
    } as unknown as Context

    const port = createLiveDesktopPort(ctx)
    await expect(port.route('main-1', 'deepseek-api', true)).rejects.toThrow('INVALID_ROUTE')
    await expect(port.route('main-1', 'openrouter', true)).rejects.toThrow('INVALID_ROUTE')
    await expect(port.route('main-1', 'custom-payg', true)).rejects.toThrow('ROUTE_REFUSED')
    expect(pickCalls).toEqual([])
    expect(mode).toBe('auto')

    // 正对照：订阅线路 'go' 与 'auto' 正常放行。
    const rGo = await port.route('main-1', 'go', true) as { mode: string }
    expect(rGo.mode).toBe('go')
    const rAuto = await port.route('main-1', 'auto', true) as { mode: string }
    expect(rAuto.mode).toBe('auto')
    expect(pickCalls.map(c => c.value)).toEqual(['go', 'auto'])

    // 旧版 view() (无 subscriptionRoutes 但含 channels) 同样拒绝 billing !== 'subscription' 的动态线路。
    const legacyCalls: string[] = []
    const legacyCtx = {
      get: (k: string) => (k === SUBSCRIPTIONS_SERVICE ? {
        view: () => ({
          pick: 'auto',
          meters: {},
          channels: [
            { id: 'go', billing: 'subscription', enabled: true },
            { id: 'custom-payg', billing: 'payg', enabled: true },
          ],
        }),
        pick: (_id: string, value: string) => { legacyCalls.push(value) },
        owns: () => false,
      } : undefined),
      on: () => () => {},
      effect: () => {},
    } as unknown as Context
    const legacyPort = createLiveDesktopPort(legacyCtx)
    await expect(legacyPort.route('main-1', 'custom-payg', true)).rejects.toThrow('ROUTE_REFUSED')
    await expect(legacyPort.route('main-1', 'deepseek-api', true)).rejects.toThrow('INVALID_ROUTE')
    expect(legacyCalls).toEqual([])
  })
})

describe('P0-8 · TaskTree follow 轮 [since, endedAt] 区间与 scan 防子智能体逃逸', () => {
  it('follow 轮子智能体在超过 BIRTH_MS 后查询或 follow 轮关闭后查询仍归属 TaskTree 并随撤权停掉，真人新轮子智能体不受影响', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)

    const headers = new Map<string, TreeHeader>()
    const cancelled: string[] = []
    const agents: Array<{ session: { id: string }; inbox: { nextStep: unknown[]; nextTurn: unknown[] }; cancel: () => void }> = []
    let rootTurn = { last: 1, open: true }

    const makeAgent = (id: string) => ({
      session: { id },
      inbox: { nextStep: [], nextTurn: [] },
      cancel: () => { cancelled.push(id) },
    })

    agents.push(makeAgent('main-1'))
    headers.set('main-1', { createdAt: Date.now() - 10_000 })

    const host: TreeHost = {
      agents: { list: () => agents as never },
      header: id => headers.get(id),
      turn: id => (id === 'main-1' ? rootTurn : undefined),
    }

    // Turn 1 派出 C1 并结束
    const joined: string[] = []
    const tree = beginTask('main-1', 'device', host, sid => { joined.push(sid) })
    tree.message = 'msg-1'
    tree.turn = 1
    vi.advanceTimersByTime(100)
    headers.set('sub-c1', { parentSession: 'main-1', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() })
    agents.push(makeAgent('sub-c1'))
    expect(treeOf(host, 'sub-c1')).toBe(tree)

    vi.advanceTimersByTime(200)
    endTask(tree)
    rootTurn = { last: 1, open: false }

    // 2 秒后 C1 叫醒 Turn 2 (follow 轮)
    vi.advanceTimersByTime(2_000)
    rootTurn = { last: 2, open: true }
    expect(stepOf(host, 'main-1', 2, 1, [{ session: 'sub-c1' }])).toBe(tree)
    expect(tree.follow.get(2)?.endedAt).toBe(Infinity)

    // Case A: Turn 2 派出 C2，直到 2.5s 后 (> BIRTH_MS) 才首次查 treeOf
    vi.advanceTimersByTime(200)
    headers.set('sub-c2-delayed', { parentSession: 'main-1', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() })
    agents.push(makeAgent('sub-c2-delayed'))
    vi.advanceTimersByTime(2_500)
    expect(treeOf(host, 'sub-c2-delayed')).toBe(tree)
    expect(joined).toContain('sub-c2-delayed')

    // Case B: Turn 2 再派 C3，随后 Turn 2 关闭（open=false）且 overFollow 触发前/后查询
    headers.set('sub-c3-closed', { parentSession: 'main-1', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() })
    agents.push(makeAgent('sub-c3-closed'))
    headers.set('sub-c4-unscanned', { parentSession: 'main-1', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() })
    agents.push(makeAgent('sub-c4-unscanned'))
    vi.advanceTimersByTime(50)
    rootTurn = { last: 2, open: false }
    // 未调 overFollow 前查询 C3
    expect(treeOf(host, 'sub-c3-closed')).toBe(tree)
    // 调 overFollow：先 scan 锁定 C4，再闭合 endedAt
    overFollow('main-1')
    expect(tree.follow.get(2)?.endedAt).toBeLessThan(Infinity)
    expect(treeOf(host, 'sub-c4-unscanned')).toBe(tree)

    // 正对照：随后用户开 Turn 3 派出自己的 sub-owner，不得归入桥 TaskTree
    vi.advanceTimersByTime(500)
    rootTurn = { last: 3, open: true }
    expect(stepOf(host, 'main-1', 3, 1, [{ message: 'owner-msg-3' }])).toBeUndefined()
    headers.set('sub-owner', { parentSession: 'main-1', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() })
    agents.push(makeAgent('sub-owner'))
    expect(treeOf(host, 'sub-owner')).toBeUndefined()

    // 撤权 stopDelegated：C1/C2/C3/C4 全部取消，sub-owner 完好无损
    const stopped = stopDelegated('main-1', 'device')
    expect(stopped).toBe(4)
    expect(cancelled).toContain('sub-c1')
    expect(cancelled).toContain('sub-c2-delayed')
    expect(cancelled).toContain('sub-c3-closed')
    expect(cancelled).toContain('sub-c4-unscanned')
    expect(cancelled).not.toContain('sub-owner')
  })

  it('跨任务交错与 follow 轮中途被真人接管：旧任务唤醒的 follow 轮子智能体仍归旧任务，真人接管后派生的归真人', () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_000_000)

    const headers = new Map<string, TreeHeader>()
    const agents: Array<{ session: { id: string }; inbox: { nextStep: unknown[]; nextTurn: unknown[] }; cancel: () => void }> = []
    let rootTurn = { last: 1, open: true }
    const makeAgent = (id: string) => ({ session: { id }, inbox: { nextStep: [], nextTurn: [] }, cancel: () => {} })
    agents.push(makeAgent('main-x'))
    headers.set('main-x', { createdAt: Date.now() - 5000 })
    const host: TreeHost = {
      agents: { list: () => agents as never },
      header: id => headers.get(id),
      turn: id => (id === 'main-x' ? rootTurn : undefined),
    }

    // T1 跑 Turn 1 派 c1 并结束
    const t1 = beginTask('main-x', 'device', host)
    t1.message = 'm1'; t1.turn = 1
    headers.set('c1', { parentSession: 'main-x', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() })
    agents.push(makeAgent('c1'))
    expect(treeOf(host, 'c1')).toBe(t1)
    vi.advanceTimersByTime(100)
    endTask(t1)
    rootTurn = { last: 1, open: false }

    // T2 跑 Turn 2 并结束
    vi.advanceTimersByTime(500)
    const t2 = beginTask('main-x', 'device', host)
    t2.message = 'm2'; t2.turn = 2
    rootTurn = { last: 2, open: true }
    vi.advanceTimersByTime(100)
    endTask(t2)
    rootTurn = { last: 2, open: false }

    // c1 叫醒 Turn 3 (属于 T1 的 follow 轮！)，步 1 派 c1-child，步 2 真人接管并派 owner-child
    vi.advanceTimersByTime(500)
    rootTurn = { last: 3, open: true }
    expect(stepOf(host, 'main-x', 3, 1, [{ session: 'c1' }])).toBe(t1)
    vi.advanceTimersByTime(100)
    const c1ChildAt = Date.now()
    headers.set('c1-child', { parentSession: 'main-x', origin: 'subagent', delegationDepth: 1, createdAt: c1ChildAt })
    // 故意暂不加入 live agents，测试 closedFollow 兜底区间匹配
    vi.advanceTimersByTime(100)
    // 步 2 真人插话接管 Turn 3
    expect(stepOf(host, 'main-x', 3, 2, [{ message: 'owner-steer' }])).toBeUndefined()
    vi.advanceTimersByTime(100)
    headers.set('owner-child', { parentSession: 'main-x', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() })

    // 2 秒后走时钟兜底分支：c1-child 仍匹配 T1（未被 T2 截断！），owner-child 归真人
    vi.advanceTimersByTime(2_000)
    expect(treeOf(host, 'c1-child')).toBe(t1)
    expect(treeOf(host, 'owner-child')).toBeUndefined()
  })
})

describe('P0-9 · Workers sweep/cleanup/trim 与撤权停机不遗漏停泊子智能体', () => {
  it('sweep、cleanup、trim 均将 hasDelegated 视作在用不退场不淘汰；即便工作会话已归档/淘汰，delegatedRoots 仍覆盖撤权停止', async () => {
    const db = new JobStore(':memory:')
    const archived = new Set<string>()
    let seq = 0
    const host: WorkerHost = {
      create: async () => `t3-p09-${++seq}`,
      modeOf: () => 'workspace-write',
      cwdOf: () => '/repo',
      setMode: () => {},
      live: () => true,
      archived: id => archived.has(id),
      pendingInput: () => false,
      userMessageIds: async () => [],
      archive: async id => { archived.add(id) },
    }
    const fakeAgent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    let clock = 1_000_000
    const workers = new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent, now: () => clock })

    try {
      const ids: string[] = []
      for (let i = 0; i < WORKER_CACHE_MAX + 2; i++) ids.push(await workers.open(`task ${i}`))

      // 给第 1 个工作会话 ids[0] 挂上一个停泊子智能体
      const cancelled: string[] = []
      const liveAgents: Array<{ session: { id: string }; inbox: { nextStep: unknown[]; nextTurn: unknown[] }; cancel: () => void }> = []
      const treeHostObj: TreeHost = {
        agents: { list: () => liveAgents as never },
        header: id => id === 'parked-sub-0'
          ? { parentSession: ids[0], origin: 'subagent', delegationDepth: 1, createdAt: Date.now() }
          : id === 'parked-sub-late'
            ? { parentSession: ids[1], origin: 'subagent', delegationDepth: 1, createdAt: Date.now() }
            : { createdAt: Date.now() - 10_000 },
        turn: () => ({ last: 1, open: true }),
      }
      const t0 = beginTask(ids[0]!, 'device', treeHostObj)
      t0.turn = 1
      liveAgents.push({ session: { id: 'parked-sub-0' }, inbox: { nextStep: [], nextTurn: [] }, cancel: () => cancelled.push('parked-sub-0') })
      expect(treeOf(treeHostObj, 'parked-sub-0')).toBe(t0)
      endTask(t0)
      expect(hasDelegated(ids[0]!)).toBe(true)

      // 1. cleanup() 不得归档含停泊子智能体的 ids[0]（记入 skipped.running），同时可正常归档其他无子智能体会话
      const report = await workers.cleanup(() => undefined, () => 0)
      expect(report.skipped.running).toBeGreaterThanOrEqual(1)
      expect(archived.has(ids[0]!)).toBe(false)
      expect(workers.state(ids[0]!)).toBe('active')

      // 2. sweep() 超 30 分钟后：ids[0] 仍不得退场且留在 workers.list() 中
      clock += 2_000_000
      await workers.sweep(() => false)
      expect(workers.state(ids[0]!)).toBe('active')
      expect(archived.has(ids[0]!)).toBe(false)
      expect(workers.list().some(w => w.sessionId === ids[0]!)).toBe(true)

      // 3. 即使 ids[1] 先被淘汰出内存缓存（已释放会话比上限多 1 个），事后出现 TaskTree 记录，delegatedRoots + workers.known 仍可抓全！
      expect(workers.list().some(w => w.sessionId === ids[1]!)).toBe(false)
      expect(workers.known(ids[1]!)).toBe(true)
      const t1 = beginTask(ids[1]!, 'device', treeHostObj)
      t1.turn = 1
      liveAgents.push({ session: { id: 'parked-sub-late' }, inbox: { nextStep: [], nextTurn: [] }, cancel: () => cancelled.push('parked-sub-late') })
      expect(treeOf(treeHostObj, 'parked-sub-late')).toBe(t1)
      endTask(t1)

      // 模拟 desktop.ts detachDevice / closeBinding / b.guard 遍历逻辑
      const stopIds = new Set<string>(workers.list().map(w => w.sessionId))
      for (const root of delegatedRoots(r => r !== 'main' && workers.known(r))) stopIds.add(root)
      for (const sid of stopIds) stopDelegated(sid)
      expect(cancelled).toEqual(['parked-sub-0', 'parked-sub-late'])
    } finally {
      db.close()
    }
  })
})

describe('P0-10 & Opus P2-4 · 统一真人干预判定、白名单收口与 source fail-closed', () => {
  it('P0-10a/b/d + Opus P2-4: /skill、非本桥 TaskTree 中继、工作会话审批/目录变更与缺 source 的 e.data 均判 OWNER_JOINED；真机系统源与合法桥子智能体放行', async () => {
    const db = new JobStore(':memory:')
    const eventsBySession = new Map<string, unknown[]>()
    const inboxBySession = new Map<string, { nextTurn: unknown[]; nextStep: unknown[] }>()
    const headers = new Map<string, TreeHeader & { cwd?: string }>([['t3-w1', { createdAt: Date.now() - 5000, cwd: '/repo' }]])
    const liveAgents: unknown[] = []

    const sessions = {
      get: (id: unknown) => {
        const sid = String(id)
        const hdr = headers.get(sid)
        if (!hdr && !eventsBySession.has(sid) && sid !== 't3-w1' && sid !== 'main') return undefined
        return {
          id: sid,
          header: hdr ?? { cwd: '/repo' },
          seq: (eventsBySession.get(sid) ?? []).length,
          readEvents: async (from = 0) => (eventsBySession.get(sid) ?? []).slice(from),
          append: async () => {},
        }
      },
    }
    const agents = {
      list: () => liveAgents,
      get: (id: unknown) => {
        const sid = String(id)
        return {
          session: sessions.get(sid),
          inbox: inboxBySession.get(sid) ?? { nextTurn: [], nextStep: [] },
        }
      },
    }
    const ctx = {
      get: (k: string) => {
        if (k === 'sessions') return sessions
        if (k === 'agents') return agents
        if (k === 'sandboxPolicy') return { resolve: () => ({ mode: 'read-only' }) }
        if (k === 'workspaceRegistry') return { archivedSessionIds: [], list: () => [] }
        return undefined
      },
      on: () => {},
      logger: { warn: () => {} },
    } as unknown as Context

    const host = dshWorkerHost(ctx)
    const fakeAgent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    const makeWorkers = () => {
      db.addWorker('live:main', 't3-w1', Date.now(), 'T3 · work')
      return new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent })
    }

    try {
      // P0-10a: skill-invocation 不在 SYSTEM_SOURCES，真人 /skill 必须 OWNER_JOINED
      expect(SYSTEM_SOURCES.has('skill-invocation')).toBe(false)
      expect(SYSTEM_SOURCES.has('agent-message')).toBe(false)
      expect(SYSTEM_SOURCES.has('subagent-settled')).toBe(false)
      for (const keep of ['runtime-context', 'skill-catalog', 'time-context', 'agent-instructions', 'todo-reminder', 'latest-reminder', 'repeat-tool-reminder', 'tmux-context', 'tool-jobs']) {
        expect(SYSTEM_SOURCES.has(keep), keep).toBe(true)
      }

      // 1. /skill (skill-invocation) -> pendingInput=true, userMessageIds=[''], prepare 抛 OWNER_JOINED
      inboxBySession.set('t3-w1', {
        nextTurn: [{ id: 'human-skill-1', source: { kind: 'skill-invocation', name: 'review', form: 'instructions' }, content: [] }],
        nextStep: [],
      })
      eventsBySession.set('t3-w1', [
        { seq: 0, type: 'user/message', data: { id: 'human-skill-1', source: { kind: 'skill-invocation', name: 'review', form: 'instructions' }, content: [] } },
      ])
      expect(host.pendingInput!('t3-w1')).toBe(true)
      expect(await host.userMessageIds!('t3-w1')).toContain('')
      await expect(makeWorkers().prepare('t3-w1', 0)).rejects.toThrow('OWNER_JOINED')

      // 2. P0-10b: 外部会话 agent-message 中继 -> 必须 OWNER_JOINED
      db.setWorkerState('live:main', 't3-w1', 'active')
      inboxBySession.set('t3-w1', {
        nextTurn: [{ id: 'relay-1', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'owner-other-session' }, content: [] }],
        nextStep: [],
      })
      eventsBySession.set('t3-w1', [
        { seq: 0, type: 'user/message', data: { id: 'relay-1', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'owner-other-session' }, content: [] } },
      ])
      expect(host.pendingInput!('t3-w1')).toBe(true)
      expect(await host.userMessageIds!('t3-w1')).toContain('')
      await expect(makeWorkers().prepare('t3-w1', 0)).rejects.toThrow('OWNER_JOINED')

      // 2b. P0-10b 正对照：本工作会话 TaskTree 派出的合法子智能体回报 -> 放行！
      db.setWorkerState('live:main', 't3-w1', 'active')
      const tHost: TreeHost = {
        agents: { list: () => [] },
        header: id => headers.get(id),
        turn: () => ({ last: 1, open: true }),
      }
      const wTree = beginTask('t3-w1', 'device', tHost)
      wTree.turn = 1
      headers.set('bridge-sub-ok', { parentSession: 't3-w1', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() })
      expect(treeOf(tHost, 'bridge-sub-ok')).toBe(wTree)
      inboxBySession.set('t3-w1', {
        nextTurn: [{ id: 'sub-msg-1', source: { kind: 'subagent-settled', senderSessionId: 'bridge-sub-ok' }, content: [] }],
        nextStep: [],
      })
      eventsBySession.set('t3-w1', [
        { seq: 0, type: 'user/message', data: { id: 'sub-msg-1', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'bridge-sub-ok' }, content: [] } },
      ])
      expect(host.pendingInput!('t3-w1')).toBe(false)
      expect(await host.userMessageIds!('t3-w1')).toEqual([])
      await expect(makeWorkers().prepare('t3-w1', 0)).resolves.toBeUndefined()

      // 3. P0-10d: 工作会话里的 user-approval / working-directory（哪怕在 inbox.nextStep）必须 OWNER_JOINED
      for (const kind of ['user-approval', 'working-directory']) {
        db.setWorkerState('live:main', 't3-w1', 'active')
        inboxBySession.set('t3-w1', {
          nextTurn: [],
          nextStep: [{ id: `w-${kind}`, source: { kind }, content: [] }],
        })
        eventsBySession.set('t3-w1', [])
        expect(host.pendingInput!('t3-w1'), kind).toBe(true)
        await expect(makeWorkers().prepare('t3-w1', 0), kind).rejects.toThrow('OWNER_JOINED')
      }

      // 4. Opus P2-4: e.data 存在但缺 source（即便顶层伪造 runtime-context source）必须 fail-closed 判 OWNER_JOINED
      db.setWorkerState('live:main', 't3-w1', 'active')
      inboxBySession.set('t3-w1', { nextTurn: [], nextStep: [] })
      eventsBySession.set('t3-w1', [
        {
          seq: 0,
          type: 'user/message',
          source: { kind: 'runtime-context' }, // 顶层伪造，绝不可回退读取！
          data: { id: 'malformed-no-source', content: [{ type: 'text', text: 'owner line' }] },
        },
      ])
      expect(await host.userMessageIds!('t3-w1')).toContain('')
      await expect(makeWorkers().prepare('t3-w1', 0)).rejects.toThrow('OWNER_JOINED')
    } finally {
      db.close()
    }
  })

  it('P0-10c/d: desktop-agent preStepGuard/cancelOwnTurn 与 task-tree stopTree 统一识别非 user 真人干预且不误杀真人轮次', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const runWaterfall = async (ev: string, args: unknown[], base: () => unknown) => {
      const arr = listeners.get(ev) ?? []
      const invoke = async (i: number): Promise<unknown> =>
        i >= arr.length ? base() : arr[i]!(...args, () => invoke(i + 1))
      return invoke(0)
    }
    const emit = (ev: string, ...args: unknown[]) => { for (const f of listeners.get(ev) ?? []) f(...args) }

    let cancelCalls = 0
    const session = { id: 'main-s1', header: { cwd: '/repo' }, seq: 0 }
    const agent = {
      id: 'main-s1',
      session,
      status: 'idle' as string,
      model: { current: () => ({ provider: 'smart-flash-live', model: 'flash-1214' }) },
      inbox: {
        nextTurn: [] as unknown[],
        nextStep: [
          { id: 'u-appr', source: { kind: 'user-approval' }, content: [] },
          { id: 'u-cwd', source: { kind: 'working-directory' }, content: [] },
        ] as unknown[],
        remove: () => false,
      },
      followup: (_m: unknown) => {},
      cancel: () => { cancelCalls++ },
    }
    const ctx = {
      agents: {
        get: (id: unknown) => (String(id) === 'main-s1' ? agent : undefined),
        list: () => [agent],
        turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: agent.status === 'idle' ? null : 1 }),
        currentInitiator: () => undefined,
      },
      sessions: { get: (id: unknown) => (String(id) === 'main-s1' ? session : undefined) },
      llm: { listProviders: () => [{ id: 'smart-flash-live', name: '智能订阅' }] },
      get: (k: string) => (ctx as unknown as Record<string, unknown>)[k],
      on: (ev: string, fn: (...args: unknown[]) => unknown, prepend = false) => {
        const a = listeners.get(ev) ?? []
        if (prepend) a.unshift(fn); else a.push(fn)
        listeners.set(ev, a)
        return () => { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1) }
      },
      effect: () => {},
    } as unknown as Context

    const desktop = createDesktopAgent(ctx, {
      admits: () => true,
      wrongRoute: 'not-live',
      verify: () => undefined,
      step: () => undefined,
      request: () => true,
      blockedMessage: 'blocked',
    })

    // 1. 空闲主会话上的被动 setting 提示不误报 busy（保留真机合法空态）；但真人 /skill 或 retry 进 nextStep 必报 busy！
    expect(desktop.inspect('main-s1')).toMatchObject({ available: true, busy: false })
    agent.inbox.nextStep.push({ id: 'h-skill', source: { kind: 'skill-invocation', name: 'plan', form: 'instructions' }, content: [] })
    expect(desktop.inspect('main-s1')).toMatchObject({ available: false, busy: true })

    // 2. 第 2 步真人以 retry / plan-mode / user-question-reply / action-cards / goal / skill-invocation / user-approval 介入：
    //    立刻 OWNER_JOINED，且 T3 取消时 cancelOwnTurn() 绝不误杀真人轮次！
    for (const intervention of [
      { id: 'h-retry', source: { kind: 'retry' }, content: [] },
      { id: 'h-plan', source: { kind: 'plan-mode' }, content: [] },
      { id: 'h-q', source: { kind: 'user-question-reply', callId: 'c1', outcome: 'answered' }, content: [] },
      { id: 'h-card', source: { kind: 'action-cards' }, content: [] },
      { id: 'h-goal', source: { kind: 'goal' }, content: [] },
      { id: 'h-skill', source: { kind: 'skill-invocation', name: 'fix', form: 'instructions' }, content: [] },
      { id: 'h-mid-appr', source: { kind: 'user-approval' }, content: [] },
      { id: 'h-mid-cwd', source: { kind: 'working-directory' }, content: [] },
    ]) {
      cancelCalls = 0
      agent.status = 'idle'
      agent.inbox.nextStep = []
      let submittedMsg: unknown
      agent.followup = (m: unknown) => {
        submittedMsg = m
        agent.status = 'running'
        emit('agent/inbox/claimed', { agent, message: m, turn: 1 })
      }
      const ac = new AbortController()
      const runPromise = desktop.run('main-s1', 'bridge task', ac.signal, () => {})
      await runWaterfall('agent/pre-step', [{
        agent, turn: 1, step: 1, messages: [submittedMsg],
        modelSelection: { provider: 'smart-flash-live', model: 'flash-1214' },
      }], () => ({ kind: 'allow' }))
      emit('session/event', session, { type: 'step/start', data: { turn: 1 } })

      // 步 2 真人非 user 来源介入
      await runWaterfall('agent/pre-step', [{
        agent, turn: 1, step: 2, messages: [intervention],
        modelSelection: { provider: 'smart-flash-live', model: 'flash-1214' },
      }], () => ({ kind: 'allow' }))

      ac.abort()
      expect(cancelCalls, `preStepGuard 应已转交并阻止 cancelOwnTurn 误杀 (${intervention.source.kind})`).toBe(0)
      const res = await runPromise
      expect(res.code, intervention.source.kind).toBe(TASK_CODES.OWNER_JOINED)
    }

    // 3. 尚未到步 2、真人刚把 user-question-reply 排进 nextStep 时 T3 取消：cancelOwnTurn() 同样绝不调用 agent.cancel()！
    cancelCalls = 0
    agent.status = 'idle'
    agent.inbox.nextStep = []
    let msg2: unknown
    agent.followup = (m: unknown) => {
      msg2 = m
      agent.status = 'running'
      emit('agent/inbox/claimed', { agent, message: m, turn: 1 })
    }
    const ac2 = new AbortController()
    const runPromise2 = desktop.run('main-s1', 'bridge task 2', ac2.signal, () => {})
    await runWaterfall('agent/pre-step', [{
      agent, turn: 1, step: 1, messages: [msg2],
      modelSelection: { provider: 'smart-flash-live', model: 'flash-1214' },
    }], () => ({ kind: 'allow' }))
    agent.inbox.nextStep = [{ id: 'h-q2', source: { kind: 'user-question-reply', callId: 'c2', outcome: 'answered' }, content: [] }]
    ac2.abort()
    expect(cancelCalls, 'inbox.nextStep 含 user-question-reply 时 cancelOwnTurn 绝不可误杀').toBe(0)
    emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
    await runPromise2

    // 4. task-tree stopTree() 对 follow 轮同样保护非 user 真人 nextStep 排队消息（如 retry / skill-invocation）
    resetTrees()
    let followCancels = 0
    const rootAg = {
      session: { id: 'main-st' },
      inbox: { nextStep: [{ id: 'h-retry-st', source: { kind: 'retry' }, content: [] }], nextTurn: [] },
      cancel: () => { followCancels++ },
    }
    let stTurn = { last: 1, open: true }
    const stHost: TreeHost = {
      agents: { list: () => [rootAg] as never },
      header: id => id === 'sub-st' ? { parentSession: 'main-st', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() } : { createdAt: Date.now() - 5000 },
      turn: () => stTurn,
    }
    const stTree = beginTask('main-st', 'device', stHost)
    stTree.turn = 1
    expect(treeOf(stHost, 'sub-st')).toBe(stTree)
    endTask(stTree)
    stTurn = { last: 2, open: true }
    expect(stepOf(stHost, 'main-st', 2, 1, [{ session: 'sub-st' }])).toBe(stTree)
    stopTree(stTree)
    expect(followCancels, 'stopTree 在 inbox.nextStep 含真人 retry 时绝不可误杀主会话轮次').toBe(0)
  })
})

describe('P0-11 · 权限放宽保护、非桥接 spliced 撤回与 unarchive/journalTransient TOCTOU 闭环', () => {
  it('P0-11a: 真人放宽工作会话权限时 narrow()/prepare()/ready() 立刻判 OWNER_JOINED 且绝不调 setMode 静默覆盖；主会话收窄仍正常降权', async () => {
    const db = new JobStore(':memory:')
    const modes = new Map<string, string>([['main', 'read-only']])
    const setModeCalls: string[] = []
    const host: WorkerHost = {
      create: async () => { modes.set('t3-w1', 'read-only'); return 't3-w1' },
      modeOf: id => modes.get(id),
      cwdOf: () => '/repo',
      setMode: (id, m) => { setModeCalls.push(`${id}->${m}`); modes.set(id, m) },
      live: () => true,
      archived: () => false,
      pendingInput: () => false,
      userMessageIds: async () => [],
    }
    const fakeAgent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    const workers = new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent })

    try {
      const sid = await workers.open('first task')
      expect(sid).toBe('t3-w1')
      setModeCalls.length = 0

      // 1. 真人将工作会话放宽到 workspace-write -> narrow() 判 OWNER_JOINED、返回 stuck、绝不调 setMode！
      modes.set(sid, 'workspace-write')
      const stuck = await workers.narrow()
      expect(stuck).toEqual([sid])
      expect(modes.get(sid)).toBe('workspace-write')
      expect(setModeCalls).toEqual([])
      expect(workers.state(sid)).toBe('owner')

      // 2. 同样测 prepare() / checkMode() 与 ready()：绝不调 setMode，抛/返 OWNER_JOINED
      db.setWorkerState('live:main', sid, 'active')
      const workers2 = new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent })
      modes.set(sid, 'read-only')
      // 先在同权限下 prepare 记录 given='read-only'
      await workers2.prepare(sid, 0)
      modes.set(sid, 'workspace-write')
      setModeCalls.length = 0
      expect(workers2.ready(sid)).toBe('OWNER_JOINED')
      expect(modes.get(sid)).toBe('workspace-write')
      expect(setModeCalls).toEqual([])

      db.setWorkerState('live:main', sid, 'active')
      const workers2b = new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent })
      await expect(workers2b.prepare(sid, 0)).rejects.toThrow('OWNER_JOINED')
      expect(modes.get(sid)).toBe('workspace-write')
      expect(setModeCalls).toEqual([])
      expect(workers2b.state(sid)).toBe('owner')

      // 3. 正对照：主会话从 workspace-write 收窄到 read-only（工作会话本身未被放宽）-> 正常同步降权
      modes.set('main', 'workspace-write')
      const host2: WorkerHost = {
        ...host,
        create: async () => { modes.set('t3-w2', 'workspace-write'); return 't3-w2' },
      }
      const w3 = new Workers({ db, scope: 'live:main2', main: 'main', host: host2, agent: fakeAgent })
      const sid2 = await w3.open('second task')
      modes.set('main', 'read-only')
      expect(await w3.narrow()).toEqual([])
      expect(modes.get(sid2)).toBe('read-only')
      expect(w3.state(sid2)).toBe('active')
    } finally {
      db.close()
    }
  })

  it('P0-11b: 非桥接 agent/inbox/spliced 撤回/取消判 OWNER_JOINED；桥自撤回登记 bridge-splice.<seq> 放行（跨重启亦然）', async () => {
    const db = new JobStore(':memory:')
    const events: unknown[] = []
    const inbox = { nextTurn: [] as unknown[], nextStep: [] as unknown[] }
    const ctx = {
      get: (k: string) => {
        if (k === 'sessions') return { get: () => ({ id: 't3-sp', header: { cwd: '/repo' }, seq: events.length, readEvents: async () => events }) }
        if (k === 'agents') return { get: () => ({ session: { seq: events.length, readEvents: async () => events }, inbox }), list: () => [] }
        if (k === 'sandboxPolicy') return { resolve: () => ({ mode: 'read-only' }) }
        if (k === 'workspaceRegistry') return { archivedSessionIds: [], list: () => [] }
        return undefined
      },
      on: () => {},
      logger: { warn: () => {} },
    } as unknown as Context

    const host = dshWorkerHost(ctx)
    const fakeAgent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never

    try {
      db.addWorker('live:main', 't3-sp', Date.now(), 'T3 · splice')
      const { job } = db.create('live:main', 'req-sp-1', 'fp-sp-1')
      db.start('live:main', job.id, 't3-sp')
      const bridgeMsg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'bridge task' }] })
      db.recordMessage('live:main', job.id, bridgeMessageKey(String(bridgeMsg.id), bridgeMsg.content))

      // 1. 桥入队后，真人通过 UI 撤回（未登记 bridge-splice.<seq>）-> OWNER_JOINED！
      events.push(
        { seq: 0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [bridgeMsg] } },
        { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
      )
      const idsOwnerCancel = await host.userMessageIds!('t3-sp')
      expect(idsOwnerCancel).toContain(bridgeSpliceKey(1))
      await expect(new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent }).prepare('t3-sp', 0)).rejects.toThrow('OWNER_JOINED')

      // 2. 缺 seq 的孤立 canceled splice（如 atk-05 复现事件）-> '' -> OWNER_JOINED！
      db.setWorkerState('live:main', 't3-sp', 'active')
      events.length = 0
      events.push({ type: 'agent/inbox/spliced', data: { target: 'nextTurn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } })
      expect(await host.userMessageIds!('t3-sp')).toContain('')
      await expect(new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent }).prepare('t3-sp', 0)).rejects.toThrow('OWNER_JOINED')

      // 3. 正对照：桥自身 removeOwn() 登记了 bridge-splice.1 后（重启后仍在 SQLite）-> 放行！
      db.setWorkerState('live:main', 't3-sp', 'active')
      events.length = 0
      events.push(
        { seq: 0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [bridgeMsg] } },
        { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
      )
      db.recordMessage('live:main', job.id, bridgeSpliceKey(1))
      await expect(new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent }).prepare('t3-sp', 0)).resolves.toBeUndefined()

      // 4. 正对照：DSH 纯系统 next-step 替换（agent-instructions -> agent-instructions）-> 不误判！
      events.push(
        { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [{ id: 'ai-1', source: { kind: 'agent-instructions' }, content: [] }] } },
        { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [{ id: 'ai-2', source: { kind: 'agent-instructions' }, content: [] }], outcome: 'canceled' } },
      )
      await expect(new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent }).prepare('t3-sp', 0)).resolves.toBeUndefined()
    } finally {
      db.close()
    }
  })

  it('P0-11c: prepare() 在 unarchive() 后复查 ownerCheck+pendingInput；Runner 遇 journalTransient 退避后重跑 preflight 拦下真人发言', async () => {
    const db = new JobStore(':memory:')
    const modes = new Map<string, string>([['main', 'read-only'], ['t3-tct', 'read-only']])
    let archived = true
    const historyIds: string[] = []
    let pending = false

    const host: WorkerHost = {
      create: async () => 't3-tct',
      modeOf: id => modes.get(id),
      cwdOf: () => '/repo',
      setMode: (id, m) => { modes.set(id, m) },
      live: () => true,
      archived: id => id === 't3-tct' && archived,
      load: async () => {},
      unarchive: async () => {
        archived = false
        // 真人在 unarchive 异步等待间隙发言并迅速结束（inbox 为空，历史多 1 条）
        historyIds.push('owner-spoke-during-unarchive')
      },
      pendingInput: () => pending,
      userMessageIds: async () => [...historyIds],
    }
    const fakeAgent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    const workers = new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent })

    try {
      const sid = await workers.open('init')
      await expect(workers.prepare(sid, 0)).rejects.toThrow('OWNER_JOINED')
      expect(workers.state(sid)).toBe('owner')

      // 同步验证 unarchive 后 pendingInput 复查
      db.setWorkerState('live:main', sid, 'active')
      const workers2 = new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent })
      historyIds.length = 0
      archived = true
      host.unarchive = async () => { archived = false; pending = true }
      await expect(workers2.prepare(sid, 0)).rejects.toThrow('OWNER_JOINED')
      pending = false

      // Runner 遇 journalTransient (SQLITE_BUSY) 退避后必须重跑 preflight，绝不派进真人刚发言的会话
      db.setWorkerState('live:main', sid, 'active')
      const workers3 = new Workers({ db, scope: 'live:main', main: 'main', host, agent: fakeAgent })
      archived = false
      historyIds.length = 0
      let preflightCalls = 0
      let startAttempts = 0
      let ran = false
      const origStart = db.start.bind(db)
      ;(db as unknown as { start: (...args: unknown[]) => boolean }).start = (...args: unknown[]) => {
        startAttempts++
        if (startAttempts === 1) {
          historyIds.push('owner-spoke-during-sqlite-busy')
          throw new JobStoreError('unavailable', 'database is locked', {
            cause: Object.assign(new Error('database is locked'), { errcode: 5 }),
          })
        }
        return origStart(...(args as Parameters<typeof origStart>))
      }
      const runner = new Runner(db, 'live:main', {
        acquire: async s => s!,
        busy: () => false,
        preflight: async s => {
          preflightCalls++
          try { await workers3.prepare(s, 0); return undefined }
          catch (e) { return e instanceof Error ? e.message : 'WORKER_UNAVAILABLE' }
        },
        run: async () => { ran = true; return { stopReason: 'end_turn', text: 'leaked' } },
      }, { session: 'main', simulation: false, workers: { slots: () => 2, maxQueued: 4 } })

      const job = runner.submit('req-jbusy', 'hi', sid, () => workers3.ready(sid) ?? true)
      const done = await runner.wait(job.id, 0, 2000, 'terminal')
      await runner.stop()
      expect(startAttempts).toBe(1)
      expect(preflightCalls).toBe(2)
      expect(ran).toBe(false)
      expect(done.job.state).toBe('cancelled')
      expect(done.job.error).toBe('OWNER_JOINED')
    } finally {
      db.close()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// 复验 N1/N2/N3：同根因入口残留，先红后绿
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
type N1Event = { seq: number; type: string; data?: unknown }

/** A DSH work session W after a bridge / DSH restart: TaskTree module memory is empty and only what DSH has loaded right
 * now is readable (`sessions.get` answers for open sessions only). */
function restartedWorker(loaded: Record<string, TreeHeader> = {}) {
  const db = new JobStore(':memory:')
  const SCOPE = 'live:n1-main', MAIN = 'n1-main', W = 't3-n1-w'
  const events: N1Event[] = []
  const inbox = { nextTurn: [] as unknown[], nextStep: [] as unknown[] }
  const log = { header: { cwd: '/work' }, get seq() { return events.length }, async readEvents(from = 0) { return events.slice(from) } }
  const sessions = new Map<string, unknown>([[W, log], [MAIN, { header: { cwd: '/work' } }]])
  for (const [id, header] of Object.entries(loaded)) sessions.set(id, { header })
  const agents = new Map<string, unknown>([[W, { id: W, status: 'idle', session: log, inbox }]])
  const ctx = {
    logger: { warn: () => {} },
    get: (name: string) => {
      if (name === 'agents') return { get: (id: unknown) => agents.get(String(id)), list: () => [...agents.values()] }
      if (name === 'sessions') return { get: (id: unknown) => sessions.get(String(id)) }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
      return undefined
    },
  } as unknown as Context
  const host = dshWorkerHost(ctx)
  db.addWorker(SCOPE, W, Date.now())
  const content = [{ type: 'text', text: '首轮任务' }]
  const first = { id: 'msg-n1-0001', role: 'user', source: { kind: 'user' }, content }
  const { job } = db.create(SCOPE, 'n1-req-1', 'n1-fp-1')
  expect(db.start(SCOPE, job.id, W)).toBe(true)
  expect(db.recordMessage(SCOPE, job.id, bridgeMessageKey(first.id, content))).toBe(true)
  const push = (type: string, data?: unknown) => { events.push({ seq: events.length, type, data }) }
  push('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [first] })
  push('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }) // claim: no outcome
  push('user/message', first)
  /** DSH puts a message into W the way dsh-subagent does (queue, claim, history). */
  const deliver = (m: unknown) => {
    push('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [m] })
    push('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    push('user/message', m)
  }
  /** dsh-subagent establishCatalogChild(): the direct child's discovery fact, in W's own log. */
  const catalog = (childId: string) => push('subagent/catalog', { version: 3, childId, childCreatedAt: Date.now(), mode: 'continuable', label: 'helper', name: childId })
  const agent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
  const fresh = () => new Workers({ db, scope: SCOPE, main: MAIN, host, agent })
  const prepare = (w = fresh()) => w.prepare(W, db.countSent(SCOPE, W)).then(() => 'OK', (e: Error) => e.message)
  return { db, SCOPE, W, events, inbox, host, push, deliver, catalog, fresh, prepare }
}
const n1Settled = (S: string) => ({ id: `settled-${S}`, role: 'user', source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent finished', stopReason: 'completed', senderSessionId: S }, content: [{ type: 'text', text: 'done' }] })
const n1Relay = (S: string) => ({ id: `relay-${S}`, role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: S }, content: [{ type: 'text', text: 'report' }] })

describe('N1 · 重启后工作会话自身子智能体的回传通知不误报 OWNER_JOINED，外来中继照拦', () => {
  it('自身子智能体（已卸载、仅工作会话日志 subagent/catalog 可证）的 subagent-settled / agent-message：重启后续派通过', async () => {
    for (const make of [n1Settled, n1Relay]) {
      resetTrees() // bridge / DSH restart: TaskTree known & runs are module memory
      const h = restartedWorker() // the child is gone: DSH disposed it, its header is not readable any more
      h.catalog('n1-child-1')
      h.deliver(make('n1-child-1'))
      const ids = await h.host.userMessageIds!(h.W)
      expect(new Set(ids), make.name).toEqual(new Set([bridgeMessageKey('msg-n1-0001', [{ type: 'text', text: '首轮任务' }])]))
      const w = h.fresh()
      expect(await h.prepare(w), `${make.name}: 续派同一工作会话`).toBe('OK')
      expect(w.state(h.W)).toBe('active')
      expect(w.ready(h.W)).toBeUndefined()
    }
  })

  it('深度 2：孙智能体直接中继给工作会话（会话头链经自身子智能体可证）；通知仍在 inbox 时 checkOwner 冷启动也不误报', async () => {
    resetTrees()
    // G is loaded (its header says parent C), C is gone but named in W's catalog.
    const h = restartedWorker({ 'n1-grand': { parentSession: 'n1-child', origin: 'subagent', delegationDepth: 2, createdAt: Date.now() } })
    h.catalog('n1-child')
    h.deliver(n1Relay('n1-grand'))
    expect(await h.prepare()).toBe('OK')

    // Both loaded, no catalog at all: the header chain alone reaches W.
    resetTrees()
    const h2 = restartedWorker({
      'n1-c2': { parentSession: 't3-n1-w', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() },
      'n1-g2': { parentSession: 'n1-c2', origin: 'subagent', delegationDepth: 2, createdAt: Date.now() },
    })
    h2.deliver(n1Relay('n1-g2'))
    expect(await h2.prepare()).toBe('OK')

    // A settled notice of W's own child still queued in W's inbox right after the restart (nothing read W's log yet):
    // the busy-path takeover check must not call it the owner's.
    resetTrees()
    const h3 = restartedWorker()
    h3.catalog('n1-child-q')
    const queued = n1Settled('n1-child-q')
    h3.push('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [queued] })
    h3.inbox.nextTurn.push(queued)
    const w3 = h3.fresh()
    await expect(w3.checkOwner(h3.W, h3.db.countSent(h3.SCOPE, h3.W))).resolves.toBeUndefined()
    expect(w3.state(h3.W)).toBe('active')
    expect(h3.host.pendingInput!(h3.W)).toBe(false)
  })

  it('外来中继照拦：不在工作会话目录、会话头链不到工作会话（未加载 / 根会话 / 别的根下的子智能体 / 别人目录里的子智能体）一律 OWNER_JOINED', async () => {
    const foreign: Array<[string, Record<string, TreeHeader>]> = [
      ['n1-unknown', {}],
      ['n1-other-root', { 'n1-other-root': { createdAt: 1 } }],
      ['n1-other-sub', { 'n1-other-sub': { parentSession: 'n1-other-root', origin: 'subagent', delegationDepth: 1, createdAt: 1 }, 'n1-other-root': { createdAt: 1 } }],
      ['n1-fork', { 'n1-fork': { parentSession: 't3-n1-w', origin: 'fork', createdAt: 1 } }],
    ]
    for (const make of [n1Relay, n1Settled]) {
      for (const [sender, loaded] of foreign) {
        resetTrees()
        const h = restartedWorker(loaded)
        h.catalog('n1-own-child') // W has a child of its own, but not this sender
        h.deliver(make(sender))
        expect(await h.host.userMessageIds!(h.W), `${make.name} ${sender}`).toContain('')
        const w = h.fresh()
        expect(await h.prepare(w), `${make.name} ${sender}`).toBe('OWNER_JOINED')
        expect(w.state(h.W)).toBe('owner')
        // Still waiting in the inbox: the synchronous gate says the same.
        resetTrees()
        const q = restartedWorker(loaded)
        q.catalog('n1-own-child')
        q.inbox.nextTurn.push(make(sender))
        expect(q.host.pendingInput!(q.W), `${make.name} ${sender} queued`).toBe(true)
      }
    }
  })
})

describe('N2 · 外来中继 / 运行中设置提示插入桥任务轮：task-tree 与 desktop-agent 同步交还', () => {
  function mainTree(M: string, extra: Record<string, TreeHeader> = {}) {
    const headers = new Map<string, TreeHeader>([[M, { createdAt: 0 }], ['owner-other', { createdAt: 0 }], ...Object.entries(extra)])
    const main = { session: { id: M }, inbox: { nextStep: [] as unknown[], nextTurn: [] as unknown[] }, cancel: () => {} }
    let turn = { last: 1, open: true }
    const host: TreeHost = { agents: { list: () => [main] as never }, header: id => headers.get(id), turn: id => (id === M ? turn : undefined) }
    const tree = beginTask(M, 'device', host)
    tree.message = `bridge-${M}`
    expect(stepOf(host, M, 1, 1, [{ message: `bridge-${M}` }])).toBe(tree)
    return { host, tree, headers, setTurn: (t: { last: number; open: boolean }) => { turn = t } }
  }

  it('stepOf：外来中继 / 运行中 user-approval、working-directory 让出本轮；撤销后真人后续步骤不再归已停的任务', () => {
    for (const writer of [{ session: 'owner-other' }, { setting: 'user-approval' }, { setting: 'working-directory' }]) {
      resetTrees()
      const M = 'n2-main'
      const { host, tree } = mainTree(M)
      expect(stepOf(host, M, 1, 2, [writer as never]), JSON.stringify(writer)).toBeUndefined()
      endTask(tree) // desktop-agent settled OWNER_JOINED at the same step
      stopTree(tree) // T3 revoked / disabled afterwards
      expect(stepOf(host, M, 1, 3, []), `${JSON.stringify(writer)}: owner's next step`).toBeUndefined()
      expect(stepOf(host, M, 1, 4, [{ message: 'owner-line' }])).toBeUndefined()
    }
  })

  it('stepOf 不变量：自身子智能体中继、任何子智能体结束通知、第 1 步随本任务消息认领的空闲设置提示、follow 轮里的设置提示都不让出', () => {
    resetTrees()
    const M = 'n2-keep'
    const { host, tree, headers } = mainTree(M)
    headers.set('n2-own-sub', { parentSession: M, origin: 'subagent', delegationDepth: 1, createdAt: Date.now() })
    expect(treeOf(host, 'n2-own-sub')).toBe(tree)
    expect(stepOf(host, M, 1, 2, [{ session: 'n2-own-sub' }]), 'own subagent relay').toBe(tree)
    expect(stepOf(host, M, 1, 3, [{ session: 'owner-other', settled: true } as never]), 'a settled notice is nobody\'s words').toBe(tree)
    expect(stepOf(host, M, 1, 4, [{ job: 'unknown-job' }]), 'an ended command').toBe(tree)
    expect(tree.turn).toBe(1)

    // The task's own message claimed at step 1 together with an idle setting notice: the task's.
    resetTrees()
    let turn2 = { last: 1, open: true }
    const headers2 = new Map<string, TreeHeader>([['n2-idle', { createdAt: 0 }]])
    const host2: TreeHost = { agents: { list: () => [] }, header: id => headers2.get(id), turn: () => turn2 }
    const t2 = beginTask('n2-idle', 'device', host2)
    t2.message = 'bridge-idle'
    expect(stepOf(host2, 'n2-idle', 1, 1, [{ message: 'bridge-idle' }, { setting: 'user-approval' } as never])).toBe(t2)
    expect(stepOf(host2, 'n2-idle', 1, 2, [])).toBe(t2)

    // A follow turn its subagent woke: a setting notice there does not hand it over (stopTree treats it as passive too).
    headers2.set('n2-bg', { parentSession: 'n2-idle', origin: 'subagent', delegationDepth: 1, createdAt: Date.now() })
    expect(treeOf(host2, 'n2-bg')).toBe(t2)
    endTask(t2)
    turn2 = { last: 2, open: true }
    expect(stepOf(host2, 'n2-idle', 2, 1, [{ session: 'n2-bg', settled: true } as never])).toBe(t2)
    expect(stepOf(host2, 'n2-idle', 2, 2, [{ setting: 'working-directory' } as never]), 'follow turn keeps').toBe(t2)
  })

  it('真实 desktop-agent 链路（writersOf → stepOf）：外来中继 / 运行中审批变更 -> OWNER_JOINED；撤销记住本机后真人下一步放行', async () => {
    for (const intervention of [
      { id: 'n2-relay', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'owner-other' }, content: [] },
      { id: 'n2-appr', source: { kind: 'user-approval' }, content: [] },
    ]) {
      resetTrees()
      const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
      const runWaterfall = async (ev: string, args: unknown[], base: () => unknown) => {
        const arr = listeners.get(ev) ?? []
        const invoke = async (i: number): Promise<unknown> => i >= arr.length ? base() : arr[i]!(...args, () => invoke(i + 1))
        return invoke(0)
      }
      const emit = (ev: string, ...args: unknown[]) => { for (const f of listeners.get(ev) ?? []) f(...args) }
      const session = { id: 'n2-s', header: { cwd: '/repo' }, seq: 0 }
      let submitted: unknown
      const agent = {
        id: 'n2-s', session, status: 'idle' as string,
        model: { current: () => ({ provider: 'smart-flash-live', model: 'flash-1214' }) },
        inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[], remove: () => false },
        followup: (m: unknown) => { submitted = m; agent.status = 'running'; emit('agent/inbox/claimed', { agent, message: m, turn: 1 }) },
        cancel: () => {},
      }
      const ctx = {
        agents: {
          get: (id: unknown) => (String(id) === 'n2-s' ? agent : undefined), list: () => [agent],
          turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: agent.status === 'idle' ? null : 1 }), currentInitiator: () => undefined,
        },
        sessions: { get: (id: unknown) => (String(id) === 'n2-s' ? session : String(id) === 'owner-other' ? { id: 'owner-other', header: { createdAt: 0 } } : undefined) },
        llm: { listProviders: () => [{ id: 'smart-flash-live', name: '智能订阅' }] },
        get: (k: string) => (ctx as unknown as Record<string, unknown>)[k],
        on: (ev: string, fn: (...args: unknown[]) => unknown, prepend = false) => {
          const a = listeners.get(ev) ?? []
          if (prepend) a.unshift(fn); else a.push(fn)
          listeners.set(ev, a)
          return () => { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1) }
        },
        effect: () => {},
      } as unknown as Context
      const desktop = createDesktopAgent(ctx, { admits: () => true, wrongRoute: 'not-live', verify: () => undefined, step: () => undefined, request: () => true, blockedMessage: 'blocked' })
      const sel = { provider: 'smart-flash-live', model: 'flash-1214' }
      const run = desktop.run('n2-s', 'bridge task', new AbortController().signal, () => {})
      expect(await runWaterfall('agent/pre-step', [{ agent, turn: 1, step: 1, messages: [submitted], modelSelection: sel }], () => ({ kind: 'allow' }))).toEqual({ kind: 'allow' })
      emit('session/event', session, { type: 'step/start', data: { turn: 1 } })
      await runWaterfall('agent/pre-step', [{ agent, turn: 1, step: 2, messages: [intervention], modelSelection: sel }], () => ({ kind: 'allow' }))
      expect((await run).code, intervention.source.kind).toBe(TASK_CODES.OWNER_JOINED)
      stopDelegated('n2-s') // revoke the remembered device / turn the bridge off
      const next = await runWaterfall('agent/pre-step', [{ agent, turn: 1, step: 3, messages: [], modelSelection: sel }], () => ({ kind: 'allow' }))
      expect(next, `${intervention.source.kind}: the owner's turn goes on after the revoke`).toEqual({ kind: 'allow' })
    }
  })
})

describe('N3 · given 落盘：重启后 narrow()/prepare()/ready() 对同一状态结论一致', () => {
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }) } catch { /* busy */ } } })

  /** A journal on disk (closed and reopened across a restart) and a DSH stand-in for modes. */
  function n3(mainMode: string) {
    const dir = mkdtempSync(join(tmpdir(), 'atk25-n3-'))
    dirs.push(dir)
    const file = join(dir, 'bridge.sqlite')
    let db = new JobStore(file)
    const SCOPE = 'live:n3', MAIN = 'n3-main'
    const modes = new Map<string, string>([[MAIN, mainMode]])
    const setCalls: Array<[string, string]> = []
    let n = 0
    const host: WorkerHost = {
      async create() { const id = `t3-n3-${++n}`; modes.set(id, 'read-only'); return id },
      modeOf: id => modes.get(id), cwdOf: () => '/w',
      setMode: async (id, m) => { setCalls.push([id, m]); modes.set(id, m) },
      userMessageIds: async () => [], pendingInput: () => false, live: () => true, archived: () => false, load: async () => {},
    }
    const agent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    const fresh = () => new Workers({ db, scope: SCOPE, main: MAIN, host, agent })
    const restart = () => { db.close(); db = new JobStore(file); setCalls.length = 0 }
    const reset = (id: string) => db.setWorkerState(SCOPE, id, 'active')
    const prepare = (w: Workers, id: string) => w.prepare(id, 0).then(() => 'OK', (e: Error) => e.message)
    return { get db() { return db }, SCOPE, MAIN, modes, setCalls, fresh, restart, reset, prepare, close: () => db.close() }
  }

  it('合法：桥给的权限、主会话在重启期间收窄 -> narrow() 降权、prepare() 降权后续派、ready() 只说暂不可用，均不记接手', async () => {
    for (const via of ['narrow', 'prepare', 'ready'] as const) {
      const t = n3('workspace-write') // the same post-restart state, met by each entry on its own
      try {
        const id = await t.fresh().open('任务')
        expect(t.modes.get(id)).toBe('workspace-write')
        t.restart()
        t.modes.set(t.MAIN, 'read-only')
        const w = t.fresh()
        if (via === 'narrow') {
          expect(await w.narrow()).toEqual([])
          expect(t.setCalls).toEqual([[id, 'read-only']])
        } else if (via === 'prepare') {
          expect(await t.prepare(w, id)).toBe('OK')
          expect(t.modes.get(id)).toBe('read-only')
        } else {
          expect(w.ready(id)).toBe('WORKER_UNAVAILABLE') // narrow() lowers it within 500ms; nothing is the owner's
        }
        expect(w.state(id), via).toBe('active')
      } finally { t.close() }
    }
  })

  it('合法：桥给的只读、主会话之后放宽，重启后 -> WORKER_UNAVAILABLE，不记接手、不调 setMode', async () => {
    const t = n3('read-only')
    try {
      const id = await t.fresh().open('任务')
      t.modes.set(t.MAIN, 'workspace-write')
      t.restart()
      const w = t.fresh()
      expect(w.ready(id)).toBe('WORKER_UNAVAILABLE')
      expect(await t.prepare(w, id)).toBe('WORKER_UNAVAILABLE')
      expect(w.state(id)).toBe('active')
      expect(t.setCalls).toEqual([])
    } finally { t.close() }
  })

  it('真人放宽（重启前后、以及无落盘记录的旧账本行）：narrow()/prepare()/ready() 一律 OWNER_JOINED，绝不调 setMode 覆盖', async () => {
    const t = n3('read-only')
    try {
      const id = await t.fresh().open('任务')
      t.modes.set(id, 'workspace-write') // the owner widened the work session
      t.restart()
      const a = t.fresh()
      expect(await a.narrow()).toEqual([id])
      expect(a.state(id)).toBe('owner')
      t.reset(id)
      expect(await t.prepare(t.fresh(), id)).toBe('OWNER_JOINED')
      t.reset(id)
      expect(t.fresh().ready(id)).toBe('OWNER_JOINED')
      expect(t.setCalls).toEqual([])
      expect(t.modes.get(id)).toBe('workspace-write')

      // A row from an older journal (no given mode recorded): unknown is never taken as the bridge's to overwrite.
      t.db.addWorker(t.SCOPE, 't3-legacy', Date.now())
      t.modes.set('t3-legacy', 'workspace-write')
      const b = t.fresh()
      expect(await b.narrow()).toEqual(expect.arrayContaining(['t3-legacy']))
      expect(b.state('t3-legacy')).toBe('owner')
      t.reset('t3-legacy')
      expect(await t.prepare(t.fresh(), 't3-legacy')).toBe('OWNER_JOINED')
      t.reset('t3-legacy')
      expect(t.fresh().ready('t3-legacy')).toBe('OWNER_JOINED')
      expect(t.setCalls).toEqual([])
      expect(t.modes.get('t3-legacy')).toBe('workspace-write')
    } finally { t.close() }
  })

  it('同一次运行：真人先放宽工作会话、再把主会话放宽到相同，随后主会话收窄 -> 仍认得是真人放宽，OWNER_JOINED 不覆盖', async () => {
    const t = n3('read-only')
    try {
      const w = t.fresh()
      const id = await w.open('任务')
      t.setCalls.length = 0
      t.modes.set(id, 'workspace-write')
      t.modes.set(t.MAIN, 'workspace-write')
      expect(await t.prepare(w, id)).toBe('OK') // equal: fine to send, but it is still not the mode the bridge gave
      t.modes.set(t.MAIN, 'read-only')
      expect(await w.narrow()).toEqual([id])
      expect(w.state(id)).toBe('owner')
      expect(t.setCalls).toEqual([])
    } finally { t.close() }
  })

  it('账本：given_mode 是可空追加列，旧账本打开时补列；旧版本按列名读写照常', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atk25-n3-ledger-'))
    dirs.push(dir)
    const file = join(dir, 'bridge.sqlite')
    const db = new JobStore(file)
    db.addWorker('live:L', 'w1', 5)
    db.setWorkerGiven('live:L', 'w1', 'workspace-write')
    expect(db.workerGiven('live:L', 'w1')).toBe('workspace-write')
    expect(db.workers('live:L')).toEqual([{ sessionId: 'w1', createdAt: 5, state: 'active' }])
    db.close()
    const raw = new DatabaseSync(file)
    raw.exec('ALTER TABLE bridge_workers DROP COLUMN given_mode')
    raw.close()
    const reopened = new JobStore(file)
    expect(reopened.workerGiven('live:L', 'w1')).toBeUndefined()
    reopened.setWorkerGiven('live:L', 'w1', 'read-only')
    expect(reopened.workerGiven('live:L', 'w1')).toBe('read-only')
    reopened.close()
    const old = new DatabaseSync(file)
    old.prepare('INSERT OR IGNORE INTO bridge_workers (scope, session_id, created_at, state) VALUES (?, ?, ?, ?)').run('live:L', 'w2', 6, 'active')
    expect(old.prepare('SELECT session_id, state FROM bridge_workers WHERE scope = ? ORDER BY session_id').all('live:L')).toEqual([{ session_id: 'w1', state: 'active' }, { session_id: 'w2', state: 'active' }])
    old.close()
  })
})
