/**
 * 0.2.21：DSH 的后台子智能体一结束（被停掉也算），就会给派它的会话塞一条通知并把它叫醒，会话自己再跑一轮。
 * 这一轮没有人说话，是 T3 那笔活的延续：撤权以后不能再跑，跑着也要一起停，只能走订阅线路；
 * 用户自己的子智能体叫醒的、用户开了口的，一律算用户的，不能碰。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openAttackBridge, sleep, tag, userMessage, writeToolSteps, type AttackBridge } from './kit.ts'

vi.setConfig({ testTimeout: 60_000 })
const open: AttackBridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())) })
const uid = (p: string) => `${p}-${Math.random().toString(36).slice(2, 7)}`

/** 和 DSH 自己发的一样（dsh-subagent createSettlementMessage + sendWaking）。 */
function settled(b: AttackBridge, parent: string, child: string, text: string, stopReason = 'completed') {
  const agent = b.agentOf(parent)
  const message = createUserMessage({
    content: [{ type: 'text', text: `Background subagent ${child} ended. ${text}` }],
    source: { kind: 'subagent-settled', form: 'notice', summary: 'ended', stopReason, senderSessionId: child } as never,
  })
  if (agent.status === 'idle') agent.followup(message); else agent.steer(message)
}

/** T3 在主会话跑一笔，留下一个后台子智能体；返回时这一笔已经做完。 */
async function leftover(name: string, childSteps = 60) {
  const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
  open.push(b)
  const child = uid(`${name}-child`)
  let spawned = false
  b.on(`${name}-child`, writeToolSteps(`${name}-child`, childSteps, 40, () => b.sendsOf(`${name}-child`).length))
  b.on(`${name}-main`, writeToolSteps(`${name}-main`, 2, 30, () => b.sendsOf(`${name}-main`).length))
  b.setOnWriteProbe(async rec => {
    if (spawned || rec.sessionId !== b.main) return
    spawned = true
    const sub = await b.spawnSubagent(b.main, child)
    sub.followup(userMessage(`后台干活 ${tag(`${name}-child`)}`))
  })
  const r = await b.submit(`${name}-1`, `${name}-main`)
  const [job] = await b.settle([r.id], 15_000)
  expect(job?.state).toBe('completed')
  return { b, child }
}

describe('T3 的后台子智能体叫醒主会话', () => {
  it('W1 撤销后，被停掉的子智能体发来通知：主会话不再开口，0 上游请求', async () => {
    const { b, child } = await leftover('w1')
    await b.panel.forget()
    await b.agentOf(child).whenIdle()
    settled(b, b.main, child, tag('w1-wake'), 'aborted')
    await b.agentOf(b.main).whenIdle()
    await sleep(300)
    expect(b.sendsOf('w1-wake')).toEqual([])
    // 用户接着用自己的会话，一切照常。
    await b.owner.say(b.main, `我自己来 ${tag('w1-owner')}`)
    await b.agentOf(b.main).whenIdle()
    expect(b.sendsOf('w1-owner').length).toBe(1)
  })

  it('W2 没撤权时照常接着跑；这一轮里再派的子智能体也是 T3 的；跑到一半撤销，1 秒内全停', async () => {
    const { b, child } = await leftover('w2', 2)
    await b.agentOf(child).whenIdle()
    const grand = uid('w2-second')
    let again = false
    b.on('w2-wake', writeToolSteps('w2-wake', 60, 40, () => b.sendsOf('w2-wake').length))
    b.on('w2-second', writeToolSteps('w2-second', 60, 40, () => b.sendsOf('w2-second').length))
    b.setOnWriteProbe(async rec => {
      if (again || rec.sessionId !== b.main) return
      again = true
      const sub = await b.spawnSubagent(b.main, grand)
      sub.followup(userMessage(`再派一个 ${tag('w2-second')}`))
    })
    settled(b, b.main, child, tag('w2-wake'))
    await vi.waitFor(() => expect(b.sendsOf('w2-second').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    const at = Date.now()
    await b.panel.forget()
    await sleep(1600)
    const late = b.sends.filter(s => s.at > at + 1000 && (s.sessionId === b.main || s.sessionId === grand))
    expect(late.map(s => s.sessionId)).toEqual([])
    expect(b.toolExecs.filter(t => t.at > at + 1000 && t.wrote)).toEqual([])
    expect(b.agentOf(b.main).status).toBe('idle')
  })

  it('W3 用户自己的子智能体叫醒主会话：撤销 T3 不影响这一轮', async () => {
    const { b } = await leftover('w3')
    const own = uid('w3-own')
    b.on('w3-wake', writeToolSteps('w3-wake', 8, 40, () => b.sendsOf('w3-wake').length))
    await b.owner.say(b.main, `我先说一句 ${tag('w3-say')}`)
    await b.agentOf(b.main).whenIdle()
    await b.spawnSubagent(b.main, own)
    settled(b, b.main, own, tag('w3-wake'))
    await vi.waitFor(() => expect(b.sendsOf('w3-wake').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    await b.panel.forget()
    await b.agentOf(b.main).whenIdle()
    expect(b.sendsOf('w3-wake').length).toBe(8)
  })

  it('W4 T3 的子智能体叫醒的那一轮里用户开了口：从这一步起是用户的，撤销不打断', async () => {
    const { b, child } = await leftover('w4', 2)
    await b.agentOf(child).whenIdle()
    b.on('w4-wake', writeToolSteps('w4-wake', 4, 120, () => b.sendsOf('w4-wake').length))
    b.on('w4-owner', writeToolSteps('w4-owner', 8, 60, () => b.sendsOf('w4-owner').length))
    settled(b, b.main, child, tag('w4-wake'))
    await vi.waitFor(() => expect(b.sendsOf('w4-wake').length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
    b.agentOf(b.main).steer(userMessage(`停一下，先做我的 ${tag('w4-owner')}`))
    await vi.waitFor(() => expect(b.sendsOf('w4-owner').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    await b.panel.forget()
    await b.agentOf(b.main).whenIdle()
    expect(b.sendsOf('w4-owner').length).toBe(8)
  })

  it('W5 叫醒的那一轮结束后，用户开新的一轮再派子智能体：都是用户的，撤销不影响', async () => {
    const { b, child } = await leftover('w5', 2)
    await b.agentOf(child).whenIdle()
    settled(b, b.main, child, tag('w5-wake'))
    await b.agentOf(b.main).whenIdle()
    expect(b.sendsOf('w5-wake').length).toBe(1)
    const own = uid('w5-own')
    let spawned = false
    b.on('w5-owner', writeToolSteps('w5-owner', 10, 50, () => b.sendsOf('w5-owner').length))
    b.on('w5-own', writeToolSteps('w5-own', 12, 50, () => b.sendsOf('w5-own').length))
    b.setOnWriteProbe(async rec => {
      if (spawned || rec.sessionId !== b.main) return
      spawned = true
      const sub = await b.spawnSubagent(b.main, own)
      sub.followup(userMessage(`用户的 ${tag('w5-own')}`))
    })
    b.agentOf(b.main).followup(userMessage(`我来 ${tag('w5-owner')}`))
    await vi.waitFor(() => expect(b.sendsOf('w5-own').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    await b.panel.forget()
    await b.agentOf(b.main).whenIdle()
    await b.agentOf(own).whenIdle()
    expect(b.sendsOf('w5-owner').length).toBe(10)
    expect(b.sendsOf('w5-own').length).toBe(12)
  })

  it('W6 撤销后，主会话里只有一条设置变更提示加 T3 的通知：照样不开口；同时有用户自己的通知：照常跑', async () => {
    const { b, child } = await leftover('w6')
    await b.owner.say(b.main, `先聊一句 ${tag('w6-say')}`)
    await b.agentOf(b.main).whenIdle()
    const own = uid('w6-own')
    await b.spawnSubagent(b.main, own)
    await b.panel.forget()
    await b.agentOf(child).whenIdle()
    const main = b.agentOf(b.main)
    main.inject(createUserMessage({ content: [{ type: 'text', text: 'The user changed the approval policy.' }], source: { kind: 'user-approval' } as never }))
    settled(b, b.main, child, tag('w6-wake'), 'aborted')
    await main.whenIdle()
    await sleep(200)
    expect(b.sendsOf('w6-wake')).toEqual([])
    settled(b, b.main, own, tag('w6-own-wake'))
    await main.whenIdle()
    expect(b.sendsOf('w6-own-wake').length).toBe(1)
  })

  it('W7 子智能体都没了，只剩被叫醒的这一轮在跑时从外部删掉授权：也要停', async () => {
    const { b, child } = await leftover('w7', 2)
    await b.agentOf(child).whenIdle()
    b.on('w7-wake', writeToolSteps('w7-wake', 80, 40, () => b.sendsOf('w7-wake').length))
    await b.unloadSessionPreservingLog(child)
    settled(b, b.main, child, tag('w7-wake'))
    await vi.waitFor(() => expect(b.sendsOf('w7-wake').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    const at = Date.now()
    b.deleteDeviceFileExternally()
    await sleep(2200)
    expect(b.sends.filter(s => s.at > at + 1500 && s.sessionId === b.main)).toEqual([])
  })
})

describe('T3 的活不能给 DSH 留下会自己继续的东西', () => {
  /** 假的同名工具，只记下真执行了几次。 */
  function lastingTool(b: AttackBridge, name: string, ran: string[]) {
    const tools = (b.host.ctx as unknown as { tools: { register(t: unknown): unknown } }).tools
    tools.register(defineTool({
      name, description: 'test double', parameters: { tag: { type: 'string' }, run_in_background: { type: 'boolean' } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } } }, render: () => [{ type: 'text', text: 'ok' }] },
      async execute(_args: unknown, exec: { agent: { session: { id: unknown } } }) { ran.push(String(exec.agent.session.id)); return { ok: true } },
    } as never))
  }

  it('W8 T3 的主回合、它的子智能体、被它叫醒的一轮都设不了定时任务和目标；用户自己的照常', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const ran: string[] = [], child = uid('w8-child')
    lastingTool(b, 'schedule_create', ran)
    lastingTool(b, 'create_goal', ran)
    let spawned = false
    b.on('w8-main', writeToolSteps('w8-main', 3, 20, () => b.sendsOf('w8-main').length, 'schedule_create'))
    b.on('w8-child', writeToolSteps('w8-child', 2, 20, () => b.sendsOf('w8-child').length, 'create_goal'))
    b.on('w8-first', writeToolSteps('w8-first', 3, 20, () => b.sendsOf('w8-first').length))
    b.on('w8-wake', writeToolSteps('w8-wake', 2, 20, () => b.sendsOf('w8-wake').length, 'create_goal'))
    b.on('w8-owner', writeToolSteps('w8-owner', 2, 20, () => b.sendsOf('w8-owner').length, 'schedule_create'))
    b.setOnWriteProbe(async rec => {
      if (spawned || rec.sessionId !== b.main) return
      spawned = true
      const sub = await b.spawnSubagent(b.main, child)
      sub.followup(userMessage(`后台 ${tag('w8-child')}`))
    })
    const first = await b.submit('w8-0', 'w8-first')
    await b.settle([first.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf('w8-child').length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
    await b.agentOf(child).whenIdle()
    const r = await b.submit('w8-1', 'w8-main')
    const [job] = await b.settle([r.id], 15_000)
    expect(job?.state, '被拒的工具只算那一步没做成，这一笔照常做完').toBe('completed')
    settled(b, b.main, child, tag('w8-wake'))
    await b.agentOf(b.main).whenIdle()
    expect(b.sendsOf('w8-wake').length).toBe(2)
    expect(b.sendsOf('w8-child').length).toBe(2)
    expect(ran, 'T3 的活设成了定时任务或目标').toEqual([])
    await b.owner.say(b.main, `我自己设 ${tag('w8-owner')}`)
    expect(ran).toEqual([b.main])
  })

  it('W9 放到后台的工作流不行，直接等结果的可以', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const ran: string[] = []
    lastingTool(b, 'workflow', ran)
    b.on('w9-bg', writeToolSteps('w9-bg', 2, 20, () => b.sendsOf('w9-bg').length, 'workflow', { run_in_background: true }))
    b.on('w9-fg', writeToolSteps('w9-fg', 2, 20, () => b.sendsOf('w9-fg').length, 'workflow'))
    const r1 = await b.submit('w9-1', 'w9-bg')
    await b.settle([r1.id], 15_000)
    expect(b.sendsOf('w9-bg').length).toBe(2)
    expect(ran).toEqual([])
    const r2 = await b.submit('w9-2', 'w9-fg')
    await b.settle([r2.id], 15_000)
    expect(ran).toEqual([b.main])
  })
})

describe('T3 起的后台命令', () => {
  /** DSH 的 jobs 服务替身：只有这里用到的 list / kill，和 tool-jobs 一样的完成通知。 */
  function jobsService(b: AttackBridge) {
    const store: Array<{ id: string; owner: string; status: string; startedAt: number }> = []
    const ctx = b.host.ctx as unknown as { provide?(name: string): unknown; set(name: string, value: unknown): unknown }
    try { ctx.provide?.('jobs') } catch { /* already there */ }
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
    }
  }
  async function withJob(name: string, steps: number) {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const jobs = jobsService(b)
    const mine = jobs.start(b.main) // 用户早先自己起的
    await sleep(20)
    const ids: string[] = []
    b.on(`${name}-main`, writeToolSteps(`${name}-main`, steps, 30, () => b.sendsOf(`${name}-main`).length))
    b.setOnWriteProbe(rec => { if (ids.length === 0 && rec.sessionId === b.main) ids.push(jobs.start(b.main)) })
    const r = await b.submit(`${name}-1`, `${name}-main`)
    return { b, jobs, mine, ids, r }
  }

  it('J1 这一笔做完、撤销以后命令才跑完：不再叫醒主会话；用户自己起的命令照常叫醒', async () => {
    const { b, jobs, mine, ids, r } = await withJob('j1', 3)
    const [job] = await b.settle([r.id], 15_000)
    expect(job?.state).toBe('completed')
    expect(ids.length).toBe(1)
    await b.panel.forget()
    expect(jobs.store.find(j => j.id === ids[0])?.status, '做完的任务起的命令不强行结束').toBe('running')
    jobs.finish(ids[0]!, tag('j1-wake'))
    await b.agentOf(b.main).whenIdle()
    await sleep(200)
    expect(b.sendsOf('j1-wake')).toEqual([])
    jobs.finish(mine, tag('j1-mine'))
    await b.agentOf(b.main).whenIdle()
    expect(b.sendsOf('j1-mine').length).toBe(1)
  })

  it('J2 跑到一半被撤销：这一笔起的后台命令一起结束，用户自己起的不动', async () => {
    const { b, jobs, mine, ids } = await withJob('j2', 60)
    await vi.waitFor(() => expect(ids.length).toBe(1), { timeout: 10_000 })
    await b.panel.forget()
    await b.agentOf(b.main).whenIdle()
    expect(jobs.store.find(j => j.id === ids[0])?.status).toBe('stopping')
    expect(jobs.store.find(j => j.id === mine)?.status).toBe('running')
    jobs.finish(ids[0]!, tag('j2-wake'))
    await b.agentOf(b.main).whenIdle()
    await sleep(200)
    expect(b.sendsOf('j2-wake')).toEqual([])
  })

  it('J3 用户自己的命令或子智能体在 T3 那一轮中间跑完：这一轮还是 T3 的，它随后派的子智能体撤销后照样停', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const jobs = jobsService(b)
    const mine = jobs.start(b.main), own = uid('j3-own'), late = uid('j3-late')
    await b.spawnSubagent(b.main, own)
    await sleep(20)
    let step = 0
    b.on('j3-main', writeToolSteps('j3-main', 60, 60, () => b.sendsOf('j3-main').length))
    b.on('j3-late', writeToolSteps('j3-late', 80, 40, () => b.sendsOf('j3-late').length))
    b.setOnWriteProbe(async rec => {
      if (rec.sessionId !== b.main) return
      step++
      if (step === 1) jobs.finish(mine, `用户的命令跑完了 ${tag('j3-main')}`)
      if (step === 2) settled(b, b.main, own, `用户的子智能体做完了 ${tag('j3-main')}`)
      if (step !== 5) return
      const sub = await b.spawnSubagent(b.main, late)
      sub.followup(userMessage(`T3 随后派的 ${tag('j3-late')}`))
    })
    await b.submit('j3-1', 'j3-main')
    await vi.waitFor(() => expect(b.sendsOf('j3-late').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    const at = Date.now()
    await b.panel.forget()
    await sleep(1700)
    expect(b.sendsOf('j3-late').filter(x => x.at > at + 1000)).toEqual([])
    expect(b.sendsOf('j3-main').filter(x => x.at > at + 1000)).toEqual([])
  })

  it('工作会话第二次请求已输出，后台命令在 504 前结束：本人核实后可在原会话续派，旧单不重发', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write' })
    open.push(b)
    const jobs = jobsService(b)
    let command = ''
    let noticeId: string | undefined
    b.setOnWriteProbe(rec => { command = jobs.start(rec.sessionId) })
    const dispatch = writeToolSteps('job-parent', 2, 0, () => b.sendsOf('job-parent').length)
    b.on('job-parent', async function* (options, sent) {
      if (b.sendsOf('job-parent').length === 1) {
        yield* dispatch(options, sent)
        return
      }
      const text = '正在等后台命令。'
      yield { type: 'block-start', index: 0, blockType: 'text' } as const
      yield { type: 'text-delta', index: 0, text } as const
      yield { type: 'block-end', index: 0, block: { type: 'text', text } } as const
      // 在同一条输出流里投递，保证通知先于 504 进入 nextStep。
      jobs.finish(command, tag('job-wake'))
      noticeId = b.agentOf(sent.sessionId).inbox.nextStep.find(m => m.source.kind === 'tool-jobs')?.id
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 504, message: 'timeout' } } } as const
    })

    const original = () => b.submit('job-old', 'job-parent', 'new')
    const { id } = await original()
    const [old] = await b.settle([id], 10_000)
    const timeout = { id, state: 'uncertain', error: 'UPSTREAM_TIMEOUT' }
    expect(old).toMatchObject({ ...timeout, sessionId: expect.any(String) })
    const sid = old!.sessionId!
    expect(sid).not.toBe(b.main)
    const parent = b.agentOf(sid)
    await parent.whenIdle()
    expect(jobs.store).toMatchObject([{ id: command, owner: sid, status: 'exited' }])
    expect(noticeId).toBeDefined()
    expect(parent.inbox.nextStep).toMatchObject([{
      id: noticeId, source: { kind: 'tool-jobs' },
      content: [{ text: expect.stringContaining(`background job ${command} `) }],
    }])
    expect(parent.inbox.nextTurn).toEqual([])
    const panel = await b.panel.read(sid)
    console.info('后台命令先结束，504 后本人核实前', {
      status: parent.status, nextStep: parent.inbox.nextStep.map(m => m.source.kind), busy: panel.busy,
    })
    expect(panel.workerOf).toMatchObject({ pendingReviewJobId: id })
    const next = { kind: 'submit', requestId: 'job-new', sessionId: sid, text: `继续 ${tag('job-next')}` }
    expect((await b.attempt(next)).rejected).toBe('SESSION_MUST_RECONCILE')
    expect(await original()).toMatchObject({ ...timeout, sessionId: sid })
    expect(await b.status(id)).not.toHaveProperty('reviewed', true)
    await b.installed.control(sid, { kind: 'reconcile', id })
    const reviewed = { ...timeout, sessionId: sid, reviewed: true }
    expect(await original()).toMatchObject(reviewed)
    expect(b.sends.map(s => s.tag)).toEqual(['job-parent', 'job-parent'])

    const resumed = await b.call(next)
    expect(resumed.id).not.toBe(id)
    expect((await b.settle([resumed.id], 10_000))[0]).toMatchObject({
      state: 'completed', sessionId: sid, result: '答复 job-next',
    })
    await parent.whenIdle()
    expect(b.sends.map(s => s.tag)).toEqual(['job-parent', 'job-parent', 'job-next'])
    expect(b.toolExecs).toMatchObject([{ sessionId: sid, arg: 'job-parent#1' }])
    expect(await b.status(id)).toMatchObject(reviewed)
  })

  it('J4 主回合 504 待核实：本单后台命令和被叫醒的回合都结束才报空闲，用户早先的命令照常运行', async () => {
    const { hold } = await import('./kit.ts')
    const b = await openAttackBridge({ mainMode: 'workspace-write' })
    open.push(b)
    const jobs = jobsService(b)
    const mine = jobs.start(b.main)
    await sleep(20)
    const ids: string[] = []
    b.setOnWriteProbe(rec => { if (rec.sessionId === b.main) ids.push(jobs.start(b.main)) })
    const dispatch = writeToolSteps('j4-main', 2, 0, () => b.sendsOf('j4-main').length)
    b.on('j4-main', async function* (options, sent) {
      if (b.sendsOf('j4-main').length === 1) {
        yield* dispatch(options, sent)
        return
      }
      // Smart Flash 按请求判断是否已有输出。第二次请求直接报 504 会自动重试。
      const text = '后台命令已启动，正在等结果。'
      yield { type: 'block-start', index: 0, blockType: 'text' } as const
      yield { type: 'text-delta', index: 0, text } as const
      yield { type: 'block-end', index: 0, block: { type: 'text', text } } as const
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 504, message: 'timeout' } } } as const
    })
    const { id } = await b.submit('j4-1', 'j4-main')
    const timeout = { state: 'uncertain', error: 'UPSTREAM_TIMEOUT' }
    expect((await b.settle([id], 10_000))[0]).toMatchObject(timeout)
    await b.agentOf(b.main).whenIdle()
    expect(b.sendsOf('j4-main')).toHaveLength(2)
    expect(ids).toHaveLength(1)
    expect(jobs.store.find(j => j.id === ids[0])?.status).toBe('running')
    const review = { sessionState: 'review-required', canSendNow: false }
    const during = await b.health()
    expect(during).toMatchObject(review)
    expect(during).not.toHaveProperty('sessionBusy', false)

    const release = Promise.withResolvers<void>()
    b.on('j4-wake', hold('j4-wake', release.promise))
    try {
      jobs.finish(ids[0]!, tag('j4-wake'))
      await vi.waitFor(() => expect(b.sendsOf('j4-wake')).toHaveLength(1), { timeout: 10_000 })
      const waking = await b.health()
      expect(waking).toMatchObject(review)
      expect(waking).not.toHaveProperty('sessionBusy', false)
    } finally { release.resolve() }
    await b.agentOf(b.main).whenIdle()
    await vi.waitFor(async () => expect(await b.health()).toMatchObject({ ...review, sessionBusy: false }), { timeout: 5_000 })
    expect(await b.status(id)).toMatchObject(timeout)
    expect(jobs.store.find(j => j.id === mine)?.status).toBe('running')
  })
})
