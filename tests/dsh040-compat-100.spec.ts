/**
 * DSH 0.4.0-rc.1 宿主与通信深度兼容回归考题（M3 被动消息源 + S2 remote:harnessBridge 键 + S3 LASTING 门禁 + S1 working()/dshBusy）：
 * 1. M3：`IDLE_SETTING_NOTICES` 包含 `'plan-mode'`（空闲切计划模式不致主会话假忙，但回合中途与工作会话仍拦 OWNER_JOINED）；
 *    `SYSTEM_PASSIVE_SOURCES` 包含 `'session-reference'`、`'plugin-reference'`、`'timeline-priority'` 及 0.4.0 确认安全的
 *    `cua-inputs-released` / `cua-held-inputs` / `cua-activity`；严禁误加 `'schedule'` 与 `'action-cards'`。
 * 2. S2：`remote.ts` 安全兼容 DSH 0.4.0 的 `remote:harnessBridge` 命名键，同时保持 `remote.harnessBridge` 原键优先级不变。
 * 3. S3：`desktop-agent.ts` `LASTING` 拦截 `enter_worktree`、`exit_worktree`、`terminal_open` 等工作树/持久环境修改工具，
 *    不误拦 `terminal_read`、`terminal_list`、`plugin_manager(list_*)` 等普通只读工具，也不影响用户自己的回合。
 * 4. S1：`desktop-agent.ts` `working()` 结合 `typertGateway.getPendingRemoteEvents()` 补齐维护态/待用户批准弹窗时的 `dshBusy` 盲区，
 *    且当 `agents.list()` 抛错时仍按原契约返回 `undefined`（`bridge_health` 省略 `dshBusy`）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { request } from '../src/client/remote.ts'
import { createDesktopAgent, TASK_CODES } from '../src/desktop-agent.ts'
import { createDesktopHealth } from '../src/health-report.ts'
import { IDLE_SETTING_NOTICES, SYSTEM_PASSIVE_SOURCES } from '../src/task-tree.ts'
import { openBridge } from './r6/audit/s06/kit.ts'
import { C, openAttackBridge, tag, writeToolSteps, type AttackBridge } from './r6/audit/a21-send/kit.ts'

vi.setConfig({ testTimeout: 60_000 })

const openAttacks: AttackBridge[] = []
afterEach(async () => {
  await Promise.all(openAttacks.splice(0).map(b => b.close()))
})

async function attack(opts: Parameters<typeof openAttackBridge>[0] = {}) {
  const b = await openAttackBridge(opts)
  openAttacks.push(b)
  return b
}

function registerProbeTool(b: AttackBridge, name: string, ran: Array<{ sessionId: string; args: unknown }>) {
  const tools = (b.host.ctx as unknown as { tools: { register(t: unknown): unknown } }).tools
  tools.register(defineTool({
    name,
    description: 'dsh040 compatibility test double',
    parameters: {
      tag: { type: 'string' },
      action: { type: 'string' },
      name: { type: 'string' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } } },
      render: () => [{ type: 'text', text: 'ok' }],
    },
    async execute(args: unknown, exec: { agent: { session: { id: unknown } } }) {
      ran.push({ sessionId: String(exec.agent.session.id), args })
      return { ok: true }
    },
  } as never))
}

describe('DSH 0.4.0 M3 · 新增被动消息源白名单与禁加底线', () => {
  it('白名单契约：IDLE_SETTING_NOTICES 含 plan-mode，SYSTEM_PASSIVE_SOURCES 含 0.4.0 安全源，严禁含 schedule / action-cards', () => {
    expect(IDLE_SETTING_NOTICES.has('plan-mode')).toBe(true)
    expect(SYSTEM_PASSIVE_SOURCES.has('plan-mode')).toBe(false)

    for (const kind of [
      'session-reference',
      'plugin-reference',
      'timeline-priority',
      'cua-inputs-released',
      'cua-held-inputs',
      'cua-activity',
    ]) {
      expect(SYSTEM_PASSIVE_SOURCES.has(kind), `SYSTEM_PASSIVE_SOURCES 应包含 ${kind}`).toBe(true)
    }

    for (const forbidden of ['schedule', 'action-cards', 'user-question-reply', 'goal-round', 'skill-invocation']) {
      expect(SYSTEM_PASSIVE_SOURCES.has(forbidden), `SYSTEM_PASSIVE_SOURCES 严禁误加 ${forbidden}`).toBe(false)
      expect(IDLE_SETTING_NOTICES.has(forbidden), `IDLE_SETTING_NOTICES 严禁误加 ${forbidden}`).toBe(false)
    }
  })

  it('主会话空闲切换计划模式（plan-mode）不致永久假忙且首轮正常完成；回合中途切 plan-mode 仍立刻 OWNER_JOINED', async () => {
    const b = await attack()
    const main = b.agentOf(b.main)

    // 1. 空闲主会话切计划模式：DSH 调用 agent.inject({ source: { kind: 'plan-mode', form: 'notice' } })
    main.inbox.prepend('next-step', createUserMessage({
      content: [{ type: 'text', text: 'The user switched this session to plan mode.' }],
      source: { kind: 'plan-mode', form: 'notice', summary: 'The user switched this session to plan mode.' } as never,
    }))

    // 主会话不应被误判为 busy，且能正常接单完成
    const health = createDesktopHealth({ handle: command => b.call(command) }, { rememberedMode: true, home: () => b.dir })
    expect(await health()).toMatchObject({ canSendNow: true })
    const r1 = await b.attempt({ kind: 'submit', requestId: 'dsh040-plan-idle', text: `空闲切计划后发单 ${tag('plan-idle-ok')}` })
    expect(r1.rejected).toBeUndefined()
    const [j1] = await b.settle([r1.id])
    expect(j1?.state).toBe('completed')
    expect(j1?.error).toBeUndefined()

    // 2. 在主会话已有 schedule / action-cards 留在 nextStep 时，必须仍判 busy（严禁误放行）
    for (const forbiddenKind of ['schedule', 'action-cards'] as const) {
      main.inbox.prepend('next-step', createUserMessage({
        content: [{ type: 'text', text: `notice-${forbiddenKind}` }],
        source: { kind: forbiddenKind, form: 'notice' } as never,
      }))
      const h = await health()
      expect(h.canSendNow, `主会话 nextStep 含 ${forbiddenKind} 时不得放行发单`).toBe(false)
      const pending = [...main.inbox.nextStep]
      for (const m of pending) main.inbox.remove(m.id)
    }

    // 3. 回合中途（第 2 步）切 plan-mode 仍触发 OWNER_JOINED（只允许空闲态 notice）
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const emit = (ev: string, ...args: unknown[]) => {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args)
    }
    const runWaterfall = async (ev: string, args: unknown[], finalNext: () => unknown) => {
      const chain = [...(listeners.get(ev) ?? [])]
      let idx = 0
      const next = async (): Promise<unknown> => idx < chain.length ? chain[idx++]!(...args, next) : finalNext()
      return next()
    }
    const session = { id: 'mid-plan-s1', header: { delegationDepth: 0 } }
    const stubAgent = {
      session,
      status: 'idle' as 'idle' | 'running',
      model: { current: () => ({ provider: 'smart-flash-live', model: 'flash-1214' }) },
      inbox: { nextStep: [] as unknown[], nextTurn: [] as unknown[], remove: () => {} },
      followup: (_m: unknown) => {},
      cancel: () => {},
    }
    const stubCtx = {
      agents: {
        get: (id: unknown) => (String(id) === 'mid-plan-s1' ? stubAgent : undefined),
        list: () => [stubAgent],
        turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: stubAgent.status === 'idle' ? null : 1 }),
        currentInitiator: () => undefined,
      },
      sessions: { get: (id: unknown) => (String(id) === 'mid-plan-s1' ? session : undefined) },
      llm: { listProviders: () => [{ id: 'smart-flash-live', name: '智能订阅' }] },
      get: (k: string) => (stubCtx as unknown as Record<string, unknown>)[k],
      on: (ev: string, fn: (...args: unknown[]) => unknown, opts?: unknown) => {
        const a = listeners.get(ev) ?? []
        const prepend = opts === true || (typeof opts === 'object' && opts !== null && (opts as { prepend?: boolean }).prepend === true)
        if (prepend) a.unshift(fn); else a.push(fn)
        listeners.set(ev, a)
        return () => { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1) }
      },
      effect: () => {},
    } as unknown as Context
    const desktop = createDesktopAgent(stubCtx, {
      admits: () => true, wrongRoute: 'not-live', verify: () => undefined, step: () => undefined, request: () => true, blockedMessage: 'blocked',
    })
    let submitted: unknown
    stubAgent.followup = (m: unknown) => {
      submitted = m
      stubAgent.status = 'running'
      emit('agent/inbox/claimed', { agent: stubAgent, message: m, turn: 1 })
    }
    const ac = new AbortController()
    const runP = desktop.run('mid-plan-s1', 'bridge task', ac.signal, () => {})
    await runWaterfall('agent/pre-step', [{
      agent: stubAgent, turn: 1, step: 1, messages: [submitted], modelSelection: { provider: 'smart-flash-live', model: 'flash-1214' },
    }], () => ({ kind: 'allow' }))
    emit('session/event', session, { type: 'step/start', data: { turn: 1 } })
    await runWaterfall('agent/pre-step', [{
      agent: stubAgent, turn: 1, step: 2,
      messages: [{ id: 'mid-plan', source: { kind: 'plan-mode', form: 'notice' }, content: [] }],
      modelSelection: { provider: 'smart-flash-live', model: 'flash-1214' },
    }], () => ({ kind: 'allow' }))
    expect((await runP).code).toBe(TASK_CODES.OWNER_JOINED)
  })

  it('工作会话含 session-reference / plugin-reference / timeline-priority / cua-* 不误判 OWNER_JOINED；含 plan-mode / schedule / action-cards 仍 100% 拦截', async () => {
    const b = await attack()
    const rInit = await b.submit('dsh040-ref-1', 'dsh040-ref-1', C.NEW)
    const [jInit] = await b.settle([rInit.id])
    expect(jInit?.state).toBe('completed')
    const worker = jInit!.sessionId!
    const ag = b.agentOf(worker)

    for (const [kind, form] of [
      ['session-reference', 'recall'],
      ['plugin-reference', 'recall'],
      ['timeline-priority', 'notice'],
      ['cua-inputs-released', 'notice'],
      ['cua-held-inputs', 'notice'],
      ['cua-activity', 'notice'],
    ] as const) {
      ag.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `<system-reminder>${kind}</system-reminder>` }],
        source: { kind, form } as never,
      }), { surfaceOp: 'append' })
    }

    const rFollow = await b.attempt({ kind: 'submit', requestId: 'dsh040-ref-2', text: `含引用后续派 ${tag('dsh040-ref-ok')}`, sessionId: worker })
    expect(rFollow.rejected, `0.4.0 被动来源被误判为 ${rFollow.rejected}`).toBeUndefined()
    const [jFollow] = await b.settle([rFollow.id])
    expect(jFollow?.state).toBe('completed')
    expect(b.sendsOf('dsh040-ref-ok').length).toBeGreaterThanOrEqual(1)

    // plan-mode（仅主会话空闲放行）、schedule、action-cards 在工作会话中必须仍 fail-closed 拦截 OWNER_JOINED 且 0 发送
    for (const blockedKind of ['plan-mode', 'schedule', 'action-cards'] as const) {
      const rw = await b.submit(`dsh040-blk-${blockedKind}-1`, `dsh040-blk-${blockedKind}-1`, C.NEW)
      const [jw] = await b.settle([rw.id])
      const wid = jw!.sessionId!
      b.agentOf(wid).session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `blocked-${blockedKind}` }],
        source: { kind: blockedKind, form: 'notice' } as never,
      }), { surfaceOp: 'append' })
      const attempt = await b.attempt({
        kind: 'submit',
        requestId: `dsh040-blk-${blockedKind}-2`,
        text: `不应发出 ${tag('blk-' + blockedKind)}`,
        sessionId: wid,
      })
      if (attempt.rejected === undefined) {
        const [j] = await b.settle([attempt.id])
        expect(j?.error, `${blockedKind} 在工作会话未拦下`).toBe(C.codes.owner)
      } else {
        expect(attempt.rejected, `${blockedKind} 在工作会话未拦下`).toBe(C.codes.owner)
      }
      expect(b.sendsOf(`blk-${blockedKind}`)).toEqual([])
    }
  })
})

describe('DSH 0.4.0 S2 · remote.ts 兼容 remote:harnessBridge 并保持 remote.harnessBridge 优先级', () => {
  it('仅挂载 DSH 0.4.0 冒号键 remote:harnessBridge（无 Cordis 点号垫片）时正常挂载、去重并完成请求', async () => {
    let mounted = false
    let mounts = 0
    const colonCalls: Array<{ sessionId: string; command: unknown }> = []
    const colonService = {
      async request(sessionId: string, command: unknown) {
        colonCalls.push({ sessionId, command })
        return { ok: true, value: { sessionId, ok: 'v4-colon' } }
      },
    }
    const ctx = {
      fiber: {},
      remote: {
        $host: { isLoopback: true },
        async $mount() {
          mounts++
          mounted = true
        },
      },
      get(key: string) {
        if (key === 'remote:harnessBridge' && mounted) return colonService
        return undefined
      },
    } as unknown as Context

    const first = await request(ctx, 'alpha', { kind: 'read' })
    const second = await request(ctx, 'alpha', { kind: 'read' })
    expect(first).toEqual({ sessionId: 'alpha', ok: 'v4-colon' })
    expect(second).toEqual({ sessionId: 'alpha', ok: 'v4-colon' })
    expect(mounts).toBe(1)
    expect(colonCalls).toHaveLength(2)
  })

  it('同时存在 remote.harnessBridge 与 remote:harnessBridge 时保持原键 remote.harnessBridge 优先', async () => {
    const dotCalls: string[] = []
    const colonCalls: string[] = []
    const ctx = {
      fiber: {},
      remote: {
        $host: { isLoopback: true },
        async $mount() { throw new Error('already mounted') },
      },
      get(key: string) {
        if (key === 'remote.harnessBridge') {
          return {
            async request(sessionId: string) {
              dotCalls.push(sessionId)
              return { ok: true, value: { from: 'dot' } }
            },
          }
        }
        if (key === 'remote:harnessBridge') {
          return {
            async request(sessionId: string) {
              colonCalls.push(sessionId)
              return { ok: true, value: { from: 'colon' } }
            },
          }
        }
        return undefined
      },
    } as unknown as Context

    const res = await request(ctx, 'alpha', { kind: 'read' })
    expect(res).toEqual({ from: 'dot' })
    expect(dotCalls).toEqual(['alpha'])
    expect(colonCalls).toEqual([])
  })
})

describe('DSH 0.4.0 S3 · LASTING 工具门禁拦截工作树/持久终端修改，不误拦只读工具与用户自身回合', () => {
  it('桥接任务调用 enter_worktree / exit_worktree / terminal_open 被拦截，只读工具 terminal_read / terminal_list / plugin_manager(list_*) 正常放行，用户自己的回合不被拦', async () => {
    const b = await attack({ mainMode: 'workspace-write', toolDelayMs: 5 })
    const deniedRan: Array<{ sessionId: string; args: unknown }> = []
    const allowedRan: Array<{ sessionId: string; args: unknown }> = []

    for (const tool of ['enter_worktree', 'exit_worktree', 'terminal_open']) {
      registerProbeTool(b, tool, deniedRan)
    }
    for (const tool of ['terminal_read', 'terminal_list', 'plugin_manager']) {
      registerProbeTool(b, tool, allowedRan)
    }

    // 1. 桥接任务调用 enter_worktree / exit_worktree / terminal_open：全部被 LASTING 拒绝，execute 0 次执行
    for (const tool of ['enter_worktree', 'exit_worktree', 'terminal_open']) {
      const key = `deny-${tool}`
      b.on(key, writeToolSteps(key, 2, 10, () => b.sendsOf(key).length, tool))
      const r = await b.submit(key, key)
      const [j] = await b.settle([r.id], 15_000)
      expect(j?.state, `拦截 ${tool} 后任务应正常收尾`).toBe('completed')
    }
    expect(deniedRan, '桥接任务不应执行 enter_worktree / exit_worktree / terminal_open').toEqual([])

    // 2. 桥接任务调用只读工具 terminal_read / terminal_list / plugin_manager(list_version_exemptions)：不得误拦
    for (const [tool, extra] of [
      ['terminal_read', {}],
      ['terminal_list', {}],
      ['plugin_manager', { action: 'list_version_exemptions' }],
    ] as const) {
      const key = `allow-${tool}`
      b.on(key, writeToolSteps(key, 2, 10, () => b.sendsOf(key).length, tool, extra))
      const r = await b.submit(key, key)
      const [j] = await b.settle([r.id], 15_000)
      expect(j?.state).toBe('completed')
    }
    expect(allowedRan).toHaveLength(3)

    // 3. 用户自己的回合调用 enter_worktree：桥接守卫不得干扰主人自己的工作树操作
    b.on('owner-wt', writeToolSteps('owner-wt', 2, 10, () => b.sendsOf('owner-wt').length, 'enter_worktree'))
    await b.owner.say(b.main, `用户自己切工作树 ${tag('owner-wt')}`)
    expect(deniedRan.map(r => r.sessionId)).toEqual([b.main])
  })
})

describe('DSH 0.4.0 S1 · working()/dshBusy 覆盖 typertGateway.getPendingRemoteEvents() 盲区且守住抛错契约', () => {
  it('所有 agent 均 idle 但存在待批准/待提问远程事件时 dshBusy 报 true，结清后归 false；agents.list 抛错时仍省略 dshBusy', async ({ onTestFinished }) => {
    const b = await openBridge({ flashTotal: 3 })
    onTestFinished(() => b.close())
    const health = createDesktopHealth({ handle: command => b.call(command) }, { rememberedMode: true, home: () => b.dir })

    expect(await health()).toMatchObject({ dshBusy: false, canSendNow: true })

    const gateway = b.host.ctx.get('typertGateway') as { getPendingRemoteEvents: () => ReadonlyArray<{ event: string; agentId: string }> }
    expect(typeof gateway?.getPendingRemoteEvents).toBe('function')

    let pendingEvents: Array<{ event: string; agentId: string }> = [
      { event: 'approval/request', agentId: 'maint-session-1' },
    ]
    const pendingSpy = vi.spyOn(gateway, 'getPendingRemoteEvents').mockImplementation(() => pendingEvents as never)
    onTestFinished(() => pendingSpy.mockRestore())

    // 模拟维护态/待用户批准弹窗：所有 agent 都是 idle，但 gateway 有未决远程审批事件
    expect(await health()).toMatchObject({ dshBusy: true, canSendNow: true })

    // 待用户提问弹窗同样视为 busy
    pendingEvents = [{ event: 'user-questions/request', agentId: 'maint-session-2' }]
    expect(await health()).toMatchObject({ dshBusy: true, canSendNow: true })

    // 弹窗结清后归 false
    pendingEvents = []
    expect(await health()).toMatchObject({ dshBusy: false, canSendNow: true })

    // 守住 dsh-busy-086 契约：即使存在未决远程事件，只要 agents.list() 抛错，working() 仍必须返回 undefined（健康报告省略 dshBusy）
    pendingEvents = [{ event: 'approval/request', agentId: 'maint-session-3' }]
    const listSpy = vi.spyOn(b.host.ctx.agents, 'list').mockImplementation(() => { throw new Error('closing') })
    onTestFinished(() => listSpy.mockRestore())
    const unknown = await health()
    expect(unknown).not.toHaveProperty('dshBusy')
  })
})
