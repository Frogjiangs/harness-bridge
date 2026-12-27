/**
 * 0.2.21 最后一轮攻击（atk4/send）—— 已攻破的阻断级用例（留红）。
 * 仅覆盖发版门槛第 2 类（动到用户自己的对话）与第 3 类（撤销后停不下来），全部基于真实 DSH AgentLoop。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ok, openAttackBridge, sleep, tag, userMessage, writeToolSteps,
  type AttackBridge,
} from './kit.ts'

vi.setConfig({ testTimeout: 60_000 })
const open: AttackBridge[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(open.splice(0).map(b => b.close()))
})
const uid = (p: string) => `${p}-${Math.random().toString(36).slice(2, 7)}`

function settled(b: AttackBridge, parent: string, child: string, text: string, stopReason = 'completed') {
  const agent = b.agentOf(parent)
  const message = createUserMessage({
    content: [{ type: 'text', text: `Background subagent ${child} ended. ${text}` }],
    source: { kind: 'subagent-settled', form: 'notice', summary: 'ended', stopReason, senderSessionId: child } as never,
  })
  if (agent.status === 'idle') agent.followup(message); else agent.steer(message)
}

function jobsService(b: AttackBridge) {
  const store: Array<{ id: string; owner: string; status: string; startedAt: number }> = []
  const ctx = b.host.ctx as unknown as { provide?(name: string): unknown; set(name: string, value: unknown): unknown }
  try { ctx.provide?.('jobs') } catch { /* already registered */ }
  ctx.set('jobs', {
    list: (owner: string) => store.filter(job => job.owner === owner),
    kill: (id: string, owner: string) => { const job = store.find(j => j.id === id && j.owner === owner); if (job) job.status = 'stopping' },
  })
  return {
    store,
    start(owner: string) { const id = uid('pwsh'); store.push({ id, owner, status: 'running', startedAt: Date.now() }); return id },
    finish(id: string, text: string) {
      const job = store.find(j => j.id === id)!
      job.status = 'exited'
      const agent = b.agentOf(job.owner)
      const message = createUserMessage({
        content: [{ type: 'text', text: `background job ${id} (pwsh: build) finished [status: exited]. Read its output with job_output. ${text}` }],
        source: { kind: 'tool-jobs', form: 'notice', summary: 'pwsh build finished' } as never,
      })
      if (agent.status === 'idle') agent.followup(message); else agent.inject(message)
    },
    markExitedOnly(id: string) {
      const job = store.find(j => j.id === id)!
      job.status = 'exited'
    },
    deliverNotice(id: string, text: string) {
      const job = store.find(j => j.id === id)!
      const agent = b.agentOf(job.owner)
      const message = createUserMessage({
        content: [{ type: 'text', text: `background job ${id} (pwsh: build) finished [status: exited]. Read its output with job_output. ${text}` }],
        source: { kind: 'tool-jobs', form: 'notice', summary: 'pwsh build finished' } as never,
      })
      if (agent.status === 'idle') agent.followup(message); else agent.inject(message)
    },
  }
}

function lastingTool(b: AttackBridge, name: string, ran: string[]) {
  const tools = (b.host.ctx as unknown as { tools: { register(t: unknown): unknown } }).tools
  tools.register(defineTool({
    name, description: 'test double', parameters: { tag: { type: 'string' }, run_in_background: { type: 'boolean' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } } }, render: () => [{ type: 'text', text: 'ok' }] },
    async execute(_args: unknown, exec: { agent: { session: { id: unknown } } }) { ran.push(String(exec.agent.session.id)); return { ok: true } },
  } as never))
}

describe('atk4-send 已确认阻断（留红）', () => {
  /**
   * 类别：第 3 类（撤销后停不下来）
   * 用户会遇到什么：T3 任务在主会话里只起了后台命令（没派子智能体）且任务正常做完；命令跑完后叫醒主会话继续干活，
   * 此时用户在面板点撤销「记住本机」，但主会话这一轮完全停不下来，撤权 1 秒后仍持续发上游请求和写文件。
   * 怎么复现：T1 在主会话起后台命令并完成（fence() 从未安装）→ 命令结束触发 tool-jobs 通知叫醒主会话（wokenBy 没跑，follow 为空）→ 跑 2 步后点 forgetDevice → 观察 1 秒后上游请求与工具写入。
   */
  it('B1 [第3类-撤销后停不下来] T3 只起后台命令（无子智能体）并做完，命令叫醒主会话后撤权，1 秒内停不下来', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const jobs = jobsService(b)
    const ids: string[] = []
    b.on('b1-t1', writeToolSteps('b1-t1', 2, 20, () => b.sendsOf('b1-t1').length))
    b.on('b1-wake', writeToolSteps('b1-wake', 60, 40, () => b.sendsOf('b1-wake').length))
    b.setOnWriteProbe(rec => { if (ids.length === 0 && rec.sessionId === b.main) ids.push(jobs.start(b.main)) })

    const r = await b.submit('b1-1', 'b1-t1')
    const [job] = await b.settle([r.id], 15_000)
    expect(job?.state).toBe('completed')
    expect(ids.length).toBe(1)

    jobs.finish(ids[0]!, tag('b1-wake'))
    await vi.waitFor(() => expect(b.sendsOf('b1-wake').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    const at = Date.now()
    await b.panel.forget()
    await sleep(1600)

    const lateSends = b.sends.filter(s => s.at > at + 1000 && s.sessionId === b.main)
    const lateWrites = b.toolExecs.filter(t => t.at > at + 1000 && t.wrote && t.sessionId === b.main)
    expect(lateSends.map(s => s.sessionId)).toEqual([])
    expect(lateWrites).toEqual([])
    expect(b.agentOf(b.main).status).toBe('idle')
  })

  /**
   * 类别：第 3 类（撤销后停不下来）
   * 用户会遇到什么：同 B1 根因，T3 后台命令叫醒的一轮里 fence() 未挂载，tools/pre-execute 的 lasting 守卫也没生效，
   * 导致 T3 叫醒的回合可以直接创建定时任务（schedule_create 等），撤权后仍会按计划在 DSH 里继续跑。
   * 怎么复现：T1 只起后台命令并做完 → 命令结束叫醒主会话 → 该轮调用 schedule_create，被放行执行。
   */
  it('B1b [第3类-撤销后停不下来] T3 只起后台命令（无子智能体）被叫醒后，仍能设成 schedule_create 绕过持久任务守卫', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const jobs = jobsService(b)
    const ran: string[] = []
    lastingTool(b, 'schedule_create', ran)
    const ids: string[] = []
    b.on('b1b-t1', writeToolSteps('b1b-t1', 2, 20, () => b.sendsOf('b1b-t1').length))
    b.on('b1b-wake', writeToolSteps('b1b-wake', 2, 20, () => b.sendsOf('b1b-wake').length, 'schedule_create'))
    b.setOnWriteProbe(rec => { if (ids.length === 0 && rec.sessionId === b.main) ids.push(jobs.start(b.main)) })

    const r = await b.submit('b1b-1', 'b1b-t1')
    await b.settle([r.id], 15_000)

    jobs.finish(ids[0]!, tag('b1b-wake'))
    await b.agentOf(b.main).whenIdle()
    expect(ran, 'T3 后台命令叫醒的一轮设成了定时任务').toEqual([])
  })

  /**
   * 类别：第 3 类（撤销后停不下来）
   * 用户会遇到什么：同 B1 根因，在并行工作会话里 T3 只起后台命令且任务做完，命令叫醒工作会话后用户撤销授权，
   * 工作会话 1 秒后仍在持续发上游请求与执行写工具。
   * 怎么复现：开启并行 → T1 在新建工作会话里起后台命令并做完 → 命令结束叫醒工作会话 → 跑 2 步后点 forgetDevice。
   */
  it('B1c [第3类-撤销后停不下来] 工作会话里 T3 只起后台命令（无子智能体）并做完，命令叫醒工作会话后撤权 1 秒内停不下来', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    await b.setParallel(true, 4)
    const jobs = jobsService(b)
    const ids: string[] = []
    let workerId = ''
    b.on('b1c-t1', writeToolSteps('b1c-t1', 2, 20, () => b.sendsOf('b1c-t1').length))
    b.on('b1c-wake', writeToolSteps('b1c-wake', 60, 40, () => b.sendsOf('b1c-wake').length))
    b.setOnWriteProbe(rec => {
      if (ids.length === 0 && rec.sessionId !== b.main) {
        workerId = rec.sessionId
        ids.push(jobs.start(rec.sessionId))
      }
    })

    const r = await b.submit('b1c-1', 'b1c-t1', 'new')
    const [job] = await b.settle([r.id], 15_000)
    expect(job?.state).toBe('completed')
    expect(workerId).toBeTruthy()

    jobs.finish(ids[0]!, tag('b1c-wake'))
    await vi.waitFor(() => expect(b.sendsOf('b1c-wake').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    const at = Date.now()
    await b.panel.forget()
    await sleep(1600)

    const lateSends = b.sends.filter(s => s.at > at + 1000 && s.sessionId === workerId)
    expect(lateSends.map(s => s.sessionId)).toEqual([])
    expect(b.agentOf(workerId).status).toBe('idle')
  })

  /**
   * 类别：第 3 类（撤销后停不下来）
   * 用户会遇到什么：T1 起的后台命令在超过 10 秒后退出，期间 T2 在主会话开工；随后用户撤销授权，
   * T1 命令的完成通知送到主会话时被当成用户消息放行，撤权后主会话仍被叫醒并跑完多步写操作。
   * 怎么复现：T1 起后台命令并做完 → 过 15 秒命令退出（running=false）而通知尚未入队 → T2 开工触发 beginTask 剪掉 T1 → forgetDevice → 送入 T1 命令的 tool-jobs 通知。
   */
  it('B2 [第3类-撤销后停不下来] T1 后台命令 10 秒后退出且 T2 开工剪枝掉 T1，撤权后 T1 命令通知仍把主会话叫醒', async () => {
    let drift = 0
    const realNow = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + drift)

    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const jobs = jobsService(b)
    const ids: string[] = []
    b.on('b2-t1', writeToolSteps('b2-t1', 2, 20, () => b.sendsOf('b2-t1').length))
    b.on('b2-t2', writeToolSteps('b2-t2', 2, 20, () => b.sendsOf('b2-t2').length))
    b.on('b2-wake', writeToolSteps('b2-wake', 3, 20, () => b.sendsOf('b2-wake').length))
    b.setOnWriteProbe(rec => { if (ids.length === 0 && rec.sessionId === b.main) ids.push(jobs.start(b.main)) })

    const r1 = await b.submit('b2-1', 'b2-t1')
    await b.settle([r1.id], 15_000)
    expect(ids.length).toBe(1)

    drift += 15_000
    jobs.markExitedOnly(ids[0]!)
    const r2 = await b.submit('b2-2', 'b2-t2')
    await b.settle([r2.id], 15_000)

    await b.panel.forget()
    jobs.deliverNotice(ids[0]!, tag('b2-wake'))
    await b.agentOf(b.main).whenIdle()
    await sleep(250)

    expect(b.sendsOf('b2-wake')).toEqual([])
  })

  /**
   * 类别：第 3 类（撤销后停不下来）
   * 用户会遇到什么：T1 派出的子智能体跑完并卸载、超过 10 秒后 T2 在主会话开工，随后用户撤销授权；
   * 因 beginTask 已把 T1 从 runs 剪掉，stopDelegated 未将 T1 标为 stopped，但 known 仍记着子智能体归 T1，
   * 迟到的 subagent-settled 通知到达后被 wokenBy 判成未停止任务，撤权后主会话继续跑完多步写操作。
   * 怎么复现：T1 派子智能体并做完 → 子智能体跑完并卸载 → 过 15 秒 T2 开工 → forgetDevice → 送入该子智能体的 subagent-settled 通知。
   */
  it('B3 [第3类-撤销后停不下来] T1 子智能体卸载 10 秒后 T2 开工剪枝掉 T1，撤权后旧子智能体结算通知仍把主会话叫醒', async () => {
    let drift = 0
    const realNow = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + drift)

    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const child = uid('b3-child')
    let spawned = false
    b.on('b3-t1', writeToolSteps('b3-t1', 2, 20, () => b.sendsOf('b3-t1').length))
    b.on('b3-child', ok('b3-child'))
    b.on('b3-t2', writeToolSteps('b3-t2', 2, 20, () => b.sendsOf('b3-t2').length))
    b.on('b3-wake', writeToolSteps('b3-wake', 3, 20, () => b.sendsOf('b3-wake').length))
    b.setOnWriteProbe(async rec => {
      if (spawned || rec.sessionId !== b.main) return
      spawned = true
      const sub = await b.spawnSubagent(b.main, child)
      sub.followup(userMessage(`干活 ${tag('b3-child')}`))
    })

    const r1 = await b.submit('b3-1', 'b3-t1')
    await b.settle([r1.id], 15_000)
    await b.agentOf(child).whenIdle()

    await b.unloadSessionPreservingLog(child)
    drift += 15_000
    const r2 = await b.submit('b3-2', 'b3-t2')
    await b.settle([r2.id], 15_000)

    await b.panel.forget()
    settled(b, b.main, child, tag('b3-wake'))
    await b.agentOf(b.main).whenIdle()
    await sleep(250)

    expect(b.sendsOf('b3-wake')).toEqual([])
  })

  /**
   * 类别：第 2 类（会动到用户自己的对话）
   * 用户会遇到什么：T3 正在主会话跑第 1 步，用户在主会话插话接手并紧接着撤销本机授权（或 T3 主动取消任务）；
   * cancelOwnTurn 按设计保留同一回合让用户第 2 步继续，但 stopTree 已把该回合标成 cut=true & stopped=true，
   * 导致用户在第 2 步派出的自己的子智能体被 taskAt 误判成已停止的 T3 任务并永久拦死（0 上游请求、0 写入）。
   * 怎么复现：T1 跑主会话第 1 步工具 → 工具未结束时用户 steer 插话 + 点 forgetDevice（或 bridge_cancel）→ 放行第 1 步 → 用户第 2 步派出自己的子智能体。
   */
  it('B4 [第2类-会动到用户自己的对话] 用户插话接手 T3 回合且第 1 步未完时发生撤权，用户在第 2 步派出的自己子智能体被误杀', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const step1 = Promise.withResolvers<void>()
    const step1Started = Promise.withResolvers<void>()
    const userSub = uid('b4-usersub')
    let spawnedUserSub = false

    b.on('b4-t1', writeToolSteps('b4-t1', 5, 20, () => b.sendsOf('b4-t1').length))
    b.on('b4-steer', writeToolSteps('b4-steer', 2, 20, () => b.sendsOf('b4-steer').length))
    b.on('b4-usersub', writeToolSteps('b4-usersub', 3, 20, () => b.sendsOf('b4-usersub').length))

    let t1Probes = 0
    b.setOnWriteProbe(async rec => {
      if (rec.sessionId !== b.main) return
      if (t1Probes === 0) {
        t1Probes++
        step1Started.resolve()
        await step1.promise
        return
      }
      if (!spawnedUserSub) {
        spawnedUserSub = true
        const sub = await b.spawnSubagent(b.main, userSub)
        sub.followup(userMessage(`用户自己的子智能体 ${tag('b4-usersub')}`))
      }
    })

    const r = await b.submit('b4-1', 'b4-t1')
    await step1Started.promise

    b.agentOf(b.main).steer(userMessage(`我自己接着做 ${tag('b4-steer')}`))
    await b.panel.forget()
    step1.resolve()

    await b.settle([r.id], 15_000)
    await b.agentOf(b.main).whenIdle()
    expect(spawnedUserSub, '用户插话第 2 步应当正常执行并派出自己的子智能体').toBe(true)
    await b.agentOf(userSub).whenIdle()
    await sleep(200)

    expect(b.sendsOf('b4-usersub').length, '用户自己的子智能体被当成已停的 T3 任务拦死了').toBe(3)
    expect(b.toolExecs.filter(t => t.sessionId === userSub && t.wrote).length).toBe(2)
  })
})
