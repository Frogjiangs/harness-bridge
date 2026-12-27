/**
 * 停得干净 · 独立复核的攻击题（Neon 写，0.4.87 复核时真跑过）：停不够、停多了、记账三个方向的日常路径，
 * 全部走真实 DSH 运行时与真实子智能体运行时。
 */
import { describe, expect, it, vi } from 'vitest'
import { abortable, calls, end, jobsService, text, uid, withSubagents, works } from './r6/audit/a21-send/background.ts'
import { openAttackBridge, sleep, tag, userMessage, writeToolSteps, type AttackBridge } from './r6/audit/a21-send/kit.ts'

vi.setConfig({ testTimeout: 60_000 })

type StatusReceipt = {
  id: string
  state: string
  sessionId?: string
  result?: string
  error?: string
  activity: { kind: string; action: string; message: string }
}

const forever = async function* (options: { signal?: AbortSignal }) {
  await abortable(60_000, options.signal)
  options.signal?.throwIfAborted()
  yield* text('不会走到这里')
  yield* end('stop')
}

async function startOwnBackground(b: AttackBridge, jobs: ReturnType<typeof jobsService>, label = 'own') {
  const mine = jobs.start(b.main)
  const ownId = uid(label)
  b.on(label, writeToolSteps(label, 400, 40, () => b.sendsOf(label).length))
  ;(await b.spawnSubagent(b.main, ownId)).followup(userMessage(`用户自己派的 ${tag(label)}`))
  await vi.waitFor(() => expect(b.sendsOf(label).length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
  await sleep(20)
  return { mine, ownId }
}

describe('停不够', () => {
  it.concurrent('1. 子智能体又派了孙子智能体，各自起后台命令：停主任务后子、孙和命令全停', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5 })
    onTestFinished(() => b.close())
    const started = await withSubagents(b)
    const jobs = jobsService(b)
    const { mine } = await startOwnBackground(b, jobs, 'own1')

    const childCmds: string[] = []
    const grandCmds: string[] = []
    b.setOnWriteProbe(rec => {
      if (rec.arg === 'child-cmd') childCmds.push(jobs.start(rec.sessionId))
      if (rec.arg === 'grand-cmd') grandCmds.push(jobs.start(rec.sessionId))
    })

    b.on('root1', async function* () {
      if (b.sendsOf('root1').length === 1) {
        yield* text('派子智能体去拆活。')
        yield* calls(['subagent', { description: 'child', prompt: `派孙子 ${tag('child1')}` }])
        yield* end('tool-calls')
        return
      }
      yield* text('已派出，等待结果。')
      yield* end('stop')
    })
    b.on('child1', async function* (options) {
      const n = b.sendsOf('child1').length
      if (n === 1) {
        yield* text('子智能体起命令并派孙子。')
        yield* calls(
          ['write_probe', { tag: 'child-cmd' }],
          ['subagent', { description: 'grandchild', prompt: `孙子干活 ${tag('grand1')}` }],
        )
        yield* end('tool-calls')
        return
      }
      await abortable(40, options.signal)
      options.signal?.throwIfAborted()
      yield* text(`子步骤 ${n}`)
      yield* calls(['write_probe', { tag: `child1#${n}` }])
      yield* end('tool-calls')
    })
    b.on('grand1', async function* (options) {
      const n = b.sendsOf('grand1').length
      if (n === 1) {
        yield* text('孙子起命令。')
        yield* calls(['write_probe', { tag: 'grand-cmd' }])
        yield* end('tool-calls')
        return
      }
      await abortable(40, options.signal)
      options.signal?.throwIfAborted()
      yield* text(`孙子步骤 ${n}`)
      yield* calls(['write_probe', { tag: `grand1#${n}` }])
      yield* end('tool-calls')
    })

    const { id } = await b.submit('nest-1', 'root1')
    await vi.waitFor(() => {
      expect(started.length).toBeGreaterThanOrEqual(2)
      expect(childCmds).toHaveLength(1)
      expect(grandCmds).toHaveLength(1)
      expect(b.sendsOf('child1').length).toBeGreaterThanOrEqual(2)
      expect(b.sendsOf('grand1').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 15_000 })
    await b.agentOf(b.main).whenIdle()

    const since = Date.now()
    await b.cancel(id)
    const [job] = await b.settle([id], 5_000)
    expect(job?.state).toBe('cancelled')
    expect(job?.error).toBeUndefined()

    await sleep(1500)
    const later = b.sends.filter(s => s.at > since + 500)
    expect(later.filter(s => s.tag !== 'own1').map(s => `${s.tag} +${s.at - since}ms`), '子或孙停下后还在请求').toEqual([])
    expect(later.filter(s => s.tag === 'own1').length, '用户自己的子智能体应照常运行').toBeGreaterThan(5)
    expect(jobs.statusOf(childCmds[0]!), '子智能体起的后台命令').toBe('stopping')
    expect(jobs.statusOf(grandCmds[0]!), '孙子智能体起的后台命令').toBe('stopping')
    expect(jobs.statusOf(mine), '用户自己的命令').toBe('running')
  })

  it.concurrent('2. 工作会话在被叫醒那一轮新起后台命令后，用户在 DSH 里按停止：新起的命令与剩余子智能体一起停', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5, parallel: { enabled: true, max: 2 } })
    onTestFinished(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b)
    const { mine } = await startOwnBackground(b, jobs, 'own2')

    const wokenCmds: string[] = []
    b.setOnWriteProbe(rec => { if (rec.arg === 'woken-cmd') wokenCmds.push(jobs.start(rec.sessionId)) })

    b.on('w-task', async function* () {
      if (b.sendsOf('w-task').length === 1) {
        yield* text('先派快慢两个子智能体。')
        yield* calls(
          ['subagent', { description: 'quick', prompt: `快的 ${tag('w-quick')}` }],
          ['subagent', { description: 'slow', prompt: `慢的 ${tag('w-slow')}` }],
        )
        yield* end('tool-calls')
        return
      }
      yield* text('等待子智能体结果。')
      yield* end('stop')
    })
    b.on('w-quick', works(b, 'w-quick', 1, 10, `快的做完了 ${tag('w-woken')}`))
    b.on('w-slow', works(b, 'w-slow', 400, 40, `慢的做完了 ${tag('w-late')}`))
    b.on('w-woken', async function* (options) {
      if (b.sendsOf('w-woken').length === 1) {
        yield* text('被叫醒后再起一个后台命令。')
        yield* calls(['write_probe', { tag: 'woken-cmd' }])
        yield* end('tool-calls')
        return
      }
      yield* forever(options)
    })

    const { id } = await b.submit('work-woken-stop', 'w-task', 'new')
    await vi.waitFor(() => {
      expect(wokenCmds).toHaveLength(1)
      expect(b.sendsOf('w-woken')).toHaveLength(2)
      expect(b.sendsOf('w-slow').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 15_000 })
    const session = b.sendsOf('w-task')[0]!.sessionId
    expect(session).not.toBe(b.main)

    const since = Date.now()
    b.owner.cancelKeepInbox(session)
    const [job] = await b.settle([id], 5_000)
    expect(job?.state).toBe('cancelled')
    expect(job?.error).toBeUndefined()

    await sleep(1500)
    const later = b.sends.filter(s => s.at > since + 500)
    expect(later.filter(s => s.tag !== 'own2').map(s => `${s.tag} +${s.at - since}ms`), '工作会话停下后还在请求').toEqual([])
    expect(later.filter(s => s.tag === 'own2').length, '用户自己的子智能体应照常运行').toBeGreaterThan(5)
    expect(jobs.statusOf(wokenCmds[0]!), '被叫醒那一轮新起的后台命令').toBe('stopping')
    expect(jobs.statusOf(mine), '用户自己的命令').toBe('running')

    jobs.finish(wokenCmds[0]!, tag('w-late'))
    await b.agentOf(session).whenIdle()
    await sleep(200)
    expect(b.sendsOf('w-late'), '停下的命令收尾时又叫醒了工作会话').toEqual([])
  })

  it.concurrent('3. T3 取消刚好撞上子智能体做完、正在叫醒会话：取消到了以后一次都不再发', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5 })
    onTestFinished(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b)
    const { mine } = await startOwnBackground(b, jobs, 'own3')

    const releaseChild = Promise.withResolvers<void>()
    const raced = Promise.withResolvers<number>()
    let cancelPromise: Promise<unknown> | undefined
    let cancelledAt = Infinity

    b.on('race-task', async function* () {
      if (b.sendsOf('race-task').length === 1) {
        yield* text('派一个子智能体。')
        yield* calls(['subagent', { description: 'race-child', prompt: `干活 ${tag('race-child')}` }])
        yield* end('tool-calls')
        return
      }
      yield* text('等结果。')
      yield* end('stop')
    })
    b.on('race-child', async function* () {
      await releaseChild.promise
      yield* text(`子智能体收尾 ${tag('race-woken')}`)
      yield* end('stop')
    })
    b.on('race-woken', async function* () {
      yield* text('不该发出叫醒后的请求')
      yield* end('stop')
    })

    const { id } = await b.submit('race-1', 'race-task')
    await vi.waitFor(() => expect(b.sendsOf('race-child')).toHaveLength(1), { timeout: 10_000 })
    await b.agentOf(b.main).whenIdle()

    // 精确撞在 DSH 把 subagent-settled 塞进父会话并准备叫醒那一刻发起 T3 取消。
    const stopWatch = b.host.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (String(agent.session.id) !== b.main || message.source.kind !== 'subagent-settled' || cancelPromise !== undefined) return
      raced.resolve(Date.now())
      cancelPromise = b.cancel(id).then(reply => { cancelledAt = Date.now(); return reply })
    })
    onTestFinished(() => { stopWatch() })

    releaseChild.resolve()
    const since = await raced.promise
    await cancelPromise
    const [job] = await b.settle([id], 5_000)
    expect(job?.state).toBe('cancelled')
    expect(job?.error).toBeUndefined()

    await sleep(1200)
    const later = b.sends.filter(s => s.at > since + 500)
    expect(later.filter(s => s.tag !== 'own3').map(s => `${s.tag} +${s.at - since}ms`)).toEqual([])
    // 取消要先过管道：在它到之前已经发出去的那一次拦不回来，到了以后一次都不许再发。
    expect(b.sendsOf('race-woken').filter(s => s.at > cancelledAt), '取消已经回来，叫醒那轮还在发请求').toEqual([])
    expect(later.filter(s => s.tag === 'own3').length).toBeGreaterThan(5)
    expect(jobs.statusOf(mine)).toBe('running')

    await b.agentOf(b.main).whenIdle()
    await b.owner.say(b.main, `用户接着说 ${tag('race-after')}`)
    expect(b.sendsOf('race-after')).toHaveLength(1)
  })

  it.concurrent('4. 刚派出子智能体的那一刻就停（子智能体 0 次请求）：不继续跑也不叫醒会话', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5 })
    onTestFinished(() => b.close())
    const started = await withSubagents(b)
    const jobs = jobsService(b)
    const { mine } = await startOwnBackground(b, jobs, 'own4')

    const theirs: string[] = []
    b.setOnWriteProbe(rec => { if (rec.arg === 'birth-cmd') theirs.push(jobs.start(rec.sessionId)) })

    const birthStopped = Promise.withResolvers<number>()
    let cancelPromise: Promise<unknown> | undefined
    let jobId = ''

    const stopWatch = b.host.ctx.on('agent/created' as never, ((e: { agent?: { session?: { id?: unknown; header?: { parentSession?: unknown } } } }) => {
      const s = e?.agent?.session
      if (String(s?.header?.parentSession ?? '') !== b.main || !jobId || cancelPromise !== undefined) return
      birthStopped.resolve(Date.now())
      cancelPromise = b.cancel(jobId)
    }) as never)
    onTestFinished(() => { stopWatch() })

    b.on('birth-task', async function* (options) {
      if (b.sendsOf('birth-task').length === 1) {
        yield* text('立刻起命令并派子智能体。')
        yield* calls(
          ['write_probe', { tag: 'birth-cmd' }],
          ['subagent', { description: 'newborn', prompt: `刚出生 ${tag('newborn')}` }],
        )
        yield* end('tool-calls')
        return
      }
      yield* forever(options)
    })
    b.on('newborn', works(b, 'newborn', 400, 40, `不该跑完 ${tag('birth-late')}`))

    const sub = await b.submit('birth-1', 'birth-task')
    jobId = sub.id
    const since = await birthStopped.promise
    await cancelPromise
    const [job] = await b.settle([jobId], 5_000)
    expect(job?.state).toBe('cancelled')
    expect(job?.error).toBeUndefined()

    await sleep(1200)
    const later = b.sends.filter(s => s.at > since + 500)
    expect(later.filter(s => s.tag !== 'own4').map(s => `${s.tag} +${s.at - since}ms`)).toEqual([])
    expect(b.sendsOf('birth-late')).toEqual([])
    expect(later.filter(s => s.tag === 'own4').length).toBeGreaterThan(5)
    expect(started.length).toBeLessThanOrEqual(1)
    expect(theirs).toHaveLength(1)
    expect(jobs.statusOf(theirs[0]!)).toBe('stopping')
    expect(jobs.statusOf(mine)).toBe('running')
  })

  it.concurrent('5. 在 DSH 里连按两下停止：子智能体和后台命令都停，用户排队的话不丢', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5 })
    onTestFinished(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b)
    const { mine } = await startOwnBackground(b, jobs, 'own5')

    const theirs: string[] = []
    b.setOnWriteProbe(rec => { if (rec.arg === 'dbl-cmd') theirs.push(jobs.start(rec.sessionId)) })

    b.on('dbl-task', async function* (options) {
      if (b.sendsOf('dbl-task').length === 1) {
        yield* text('起命令派子智能体。')
        yield* calls(
          ['write_probe', { tag: 'dbl-cmd' }],
          ['subagent', { description: 'dbl-slow', prompt: `干活 ${tag('dbl-slow')}` }],
        )
        yield* end('tool-calls')
        return
      }
      yield* forever(options)
    })
    b.on('dbl-slow', works(b, 'dbl-slow', 400, 40, `做完了 ${tag('dbl-late')}`))

    const { id } = await b.submit('dbl-1', 'dbl-task')
    await vi.waitFor(() => {
      expect(theirs).toHaveLength(1)
      expect(b.sendsOf('dbl-slow').length).toBeGreaterThanOrEqual(2)
      expect(b.sendsOf('dbl-task')).toHaveLength(2)
    }, { timeout: 15_000 })

    // 用户提前排好下一句话，然后连按两下停止（同一拍连续按两次）。
    const main = b.agentOf(b.main)
    await b.owner.say(b.main, `用户排着的话 ${tag('dbl-queued')}`, false)
    const since = Date.now()
    b.owner.cancelKeepInbox(b.main)
    b.owner.cancelKeepInbox(b.main)

    const [job] = await b.settle([id], 5_000)
    expect(job?.state).toBe('cancelled')
    expect(job?.error).toBeUndefined()
    await sleep(1200)
    await main.whenIdle()

    const parked = JSON.stringify(main.inbox.nextTurn).includes(tag('dbl-queued'))
    expect(b.sendsOf('dbl-queued').length + Number(parked), '用户排着的话不能被吃掉').toBe(1)
    await b.owner.say(b.main, `停后再说一句 ${tag('dbl-after')}`)
    expect(b.sendsOf('dbl-after').length).toBeGreaterThanOrEqual(1)
    expect(main.inbox.nextTurn).toEqual([])

    const later = b.sends.filter(s => s.at > since + 500)
    expect(later.filter(s => !['own5', 'dbl-queued', 'dbl-after'].includes(s.tag ?? '')).map(s => `${s.tag} +${s.at - since}ms`)).toEqual([])
    expect(later.filter(s => s.tag === 'own5').length).toBeGreaterThan(5)
    expect(b.sendsOf('dbl-late')).toEqual([])
    expect(jobs.statusOf(theirs[0]!)).toBe('stopping')
    expect(jobs.statusOf(mine)).toBe('running')
  })

  it.concurrent.for(['main', 'worker'] as const)('6. 停了以后 T3 马上在同一会话派下一笔（%s）：新的一笔能正常做完', async (where, { onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5, parallel: { enabled: true, max: 2 } })
    onTestFinished(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b)

    const theirs: string[] = []
    b.setOnWriteProbe(rec => { if (rec.arg === 're-cmd') theirs.push(jobs.start(rec.sessionId)) })

    b.on('re-first', async function* (options) {
      if (b.sendsOf('re-first').length === 1) {
        yield* text('第一笔起命令派子智能体。')
        yield* calls(
          ['write_probe', { tag: 're-cmd' }],
          ['subagent', { description: 're-slow', prompt: `第一笔子任务 ${tag('re-slow')}` }],
        )
        yield* end('tool-calls')
        return
      }
      yield* forever(options)
    })
    b.on('re-slow', works(b, 're-slow', 400, 40, `第一笔不该叫醒 ${tag('re-late')}`))
    b.on('re-second', async function* () {
      await sleep(120)
      yield* text('第二笔完整回答。')
      yield* end('stop')
    })

    const first = await b.submit(`re1-${where}`, 're-first', where === 'worker' ? 'new' : undefined)
    await vi.waitFor(() => {
      expect(theirs).toHaveLength(1)
      expect(b.sendsOf('re-slow').length).toBeGreaterThanOrEqual(2)
      expect(b.sendsOf('re-first')).toHaveLength(2)
    }, { timeout: 15_000 })
    const session = b.sendsOf('re-first')[0]!.sessionId

    const since = Date.now()
    await b.cancel(first.id)
    const [cancelled] = await b.settle([first.id], 5_000)
    expect(cancelled?.state).toBe('cancelled')

    // 停下后马上在同一会话派下一笔（不额外 sleep）。
    const second = await b.submit(`re2-${where}`, 're-second', session)
    await vi.waitFor(() => expect(b.sendsOf('re-second')).toHaveLength(1), { timeout: 10_000 })
    // 旧的一笔起的命令这时才停完：它的收尾通知也不该落进新的一笔里。
    expect(jobs.statusOf(theirs[0]!)).toBe('stopping')
    jobs.finish(theirs[0]!, `旧命令停了 ${tag('re-late')}`)
    const [done] = await b.settle([second.id], 10_000)
    expect(done?.state, '新的一笔应正常完成').toBe('completed')
    expect(done?.sessionId).toBe(session)
    expect(done?.result).toBe('第二笔完整回答。')

    await sleep(600)
    const later = b.sends.filter(s => s.at > since + 500 && s.tag !== 're-second')
    expect(later.map(s => `${s.tag} +${s.at - since}ms`), '第一笔残留或额外步骤不应再请求').toEqual([])
    expect(b.sendsOf('re-second'), '新的一笔只应发 1 次请求，不被旧子智能体收尾通知插成两步').toHaveLength(1)
    expect(b.sendsOf('re-late'), '旧的一笔的收尾通知进了会话').toEqual([])
  })
})

describe('停多了', () => {
  it.concurrent('8. 用户在同一会话先后有自己的子智能体与后台命令（前后各一批）：停 T3 再撤权都不碰用户的', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5 })
    onTestFinished(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b)

    // T3 之前：用户先有一批自己的后台命令和子智能体。
    const ownCmd1 = jobs.start(b.main)
    const ownSub1 = uid('own-before')
    b.on('own-before', writeToolSteps('own-before', 400, 40, () => b.sendsOf('own-before').length))
    ;(await b.spawnSubagent(b.main, ownSub1)).followup(userMessage(`第一批用户子智能体 ${tag('own-before')}`))
    await vi.waitFor(() => expect(b.sendsOf('own-before').length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
    await sleep(20)

    const t3Cmds: string[] = []
    const ownCmd2s: string[] = []
    b.setOnWriteProbe(rec => {
      if (rec.arg === 't3-cmd8') t3Cmds.push(jobs.start(rec.sessionId))
      if (rec.arg === 'own-cmd2') ownCmd2s.push(jobs.start(rec.sessionId))
    })

    b.on('t3-task8', async function* (options) {
      if (b.sendsOf('t3-task8').length === 1) {
        yield* text('T3 派子智能体和命令。')
        yield* calls(
          ['write_probe', { tag: 't3-cmd8' }],
          ['subagent', { description: 't3-slow8', prompt: `T3 子任务 ${tag('t3-slow8')}` }],
        )
        yield* end('tool-calls')
        return
      }
      yield* forever(options)
    })
    b.on('t3-slow8', works(b, 't3-slow8', 400, 40, `不该完成 ${tag('t3-late8')}`))
    b.on('own-turn2', async function* () {
      if (b.sendsOf('own-turn2').length === 1) {
        yield* text('用户再起第二批命令和子智能体。')
        yield* calls(
          ['write_probe', { tag: 'own-cmd2' }],
          ['subagent', { description: 'own-after', prompt: `第二批用户子智能体 ${tag('own-after')}` }],
        )
        yield* end('tool-calls')
        return
      }
      yield* text('用户第二批已派出。')
      yield* end('stop')
    })
    b.on('own-after', works(b, 'own-after', 400, 40, '用户第二批做完'))

    const { id } = await b.submit('own-both-1', 't3-task8')
    await vi.waitFor(() => {
      expect(t3Cmds).toHaveLength(1)
      expect(b.sendsOf('t3-slow8').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 15_000 })

    // 停掉 T3 任务。
    await b.cancel(id)
    expect((await b.settle([id], 5_000))[0]?.state).toBe('cancelled')
    await b.agentOf(b.main).whenIdle()

    // T3 停下后，用户在同一会话又起了第二批自己的命令和子智能体。
    await b.owner.say(b.main, `我自己再开一批 ${tag('own-turn2')}`)
    await vi.waitFor(() => {
      expect(ownCmd2s).toHaveLength(1)
      expect(b.sendsOf('own-after').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 10_000 })

    // 再从面板撤销记住本机，验证只清 T3、不碰用户前后两批。
    const since = Date.now()
    await b.panel.forget()
    await sleep(1200)

    const later = b.sends.filter(s => s.at > since + 500)
    expect(later.filter(s => !['own-before', 'own-after'].includes(s.tag ?? '')).map(s => s.tag)).toEqual([])
    expect(later.filter(s => s.tag === 'own-before').length, '第一批用户子智能体应照常跑').toBeGreaterThan(5)
    expect(later.filter(s => s.tag === 'own-after').length, '第二批用户子智能体应照常跑').toBeGreaterThan(5)
    expect(jobs.statusOf(t3Cmds[0]!)).toBe('stopping')
    expect(jobs.statusOf(ownCmd1)).toBe('running')
    expect(jobs.statusOf(ownCmd2s[0]!)).toBe('running')
  })

  it.concurrent('9. 用户在 T3 任务中途插话接手后再按停止：原任务保持 OWNER_JOINED，用户接手后起的子智能体和命令不停', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5 })
    onTestFinished(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b)

    const toolGate = Promise.withResolvers<void>()
    const step1InTool = Promise.withResolvers<void>()
    const ownerCmds: string[] = []
    b.setOnWriteProbe(async rec => {
      if (rec.arg === 't3-step1') {
        step1InTool.resolve()
        await toolGate.promise
      }
      if (rec.arg === 'owner-takeover-cmd') ownerCmds.push(jobs.start(rec.sessionId))
    })

    b.on('takeover-t3', async function* () {
      yield* text('T3 正在第一步。')
      yield* calls(['write_probe', { tag: 't3-step1' }])
      yield* end('tool-calls')
    })
    b.on('owner-takeover', async function* (options) {
      if (b.sendsOf('owner-takeover').length === 1) {
        yield* text('用户接手后起自己的后台命令和子智能体。')
        yield* calls(
          ['write_probe', { tag: 'owner-takeover-cmd' }],
          ['subagent', { description: 'owner-sub', prompt: `用户接手后的子智能体 ${tag('owner-sub')}` }],
        )
        yield* end('tool-calls')
        return
      }
      yield* forever(options)
    })
    b.on('owner-sub', works(b, 'owner-sub', 400, 40, '用户子智能体完成'))

    const { id } = await b.submit('takeover-1', 'takeover-t3')
    await step1InTool.promise
    // T3 任务中途，用户插话接手这一轮。
    b.owner.steer(b.main, `我来接手 ${tag('owner-takeover')}`)
    toolGate.resolve()

    const [t3Job] = await b.settle([id], 10_000)
    expect(t3Job?.state).toBe('failed')
    expect(t3Job?.error).toBe('OWNER_JOINED')

    await vi.waitFor(() => {
      expect(ownerCmds).toHaveLength(1)
      expect(b.sendsOf('owner-takeover')).toHaveLength(2)
      expect(b.sendsOf('owner-sub').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 15_000 })

    // 用户接手后在 DSH 按停止：只停这一轮，不能把用户接手后起的子智能体和命令关掉，也不改 T3 原回执。
    const since = Date.now()
    b.owner.cancelKeepInbox(b.main)
    await b.agentOf(b.main).whenIdle()
    await sleep(1200)

    const later = b.sends.filter(s => s.at > since + 500)
    expect(later.filter(s => s.tag === 'owner-sub').length, '用户接手后起的子智能体被误停了').toBeGreaterThan(5)
    expect(jobs.statusOf(ownerCmds[0]!), '用户接手后起的命令被误关了').toBe('running')
    const status = await b.status(id) as StatusReceipt
    expect(status.state).toBe('failed')
    expect(status.error).toBe('OWNER_JOINED')
  })

  it.concurrent('10. 同时有两笔 T3 任务在两个工作会话里，停一笔，另一笔连同子智能体与后台命令照常做完', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5, parallel: { enabled: true, max: 2 } })
    onTestFinished(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b)

    const cmdA: string[] = []
    const cmdB: string[] = []
    b.setOnWriteProbe(rec => {
      if (rec.arg === 'cmd-a') cmdA.push(jobs.start(rec.sessionId))
      if (rec.arg === 'cmd-b') cmdB.push(jobs.start(rec.sessionId))
    })

    b.on('par-a', async function* () {
      if (b.sendsOf('par-a').length === 1) {
        yield* text('A 起命令并派子智能体。')
        yield* calls(
          ['write_probe', { tag: 'cmd-a' }],
          ['subagent', { description: 'sub-a', prompt: `A 的子任务 ${tag('sub-a')}` }],
        )
        yield* end('tool-calls')
        return
      }
      yield* text('A 等子智能体。')
      yield* end('stop')
    })
    b.on('sub-a', works(b, 'sub-a', 400, 40, `A 不该叫醒 ${tag('late-a')}`))

    b.on('par-b', async function* () {
      if (b.sendsOf('par-b').length === 1) {
        yield* text('B 起命令并派子智能体。')
        yield* calls(
          ['write_probe', { tag: 'cmd-b' }],
          ['subagent', { description: 'sub-b', prompt: `B 的子任务 ${tag('sub-b')}` }],
        )
        yield* end('tool-calls')
        return
      }
      yield* text('B 等子智能体。')
      yield* end('stop')
    })
    b.on('sub-b', works(b, 'sub-b', 10, 60, `B 子任务完成 ${tag('woken-b')}`))
    b.on('woken-b', async function* () {
      yield* text('B 全部做完。')
      yield* end('stop')
    })

    const jobA = await b.submit('par-req-a', 'par-a', 'new')
    const jobB = await b.submit('par-req-b', 'par-b', 'new')
    await vi.waitFor(() => {
      expect(cmdA).toHaveLength(1)
      expect(cmdB).toHaveLength(1)
      expect(b.sendsOf('sub-a').length).toBeGreaterThanOrEqual(2)
      expect(b.sendsOf('sub-b').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 15_000 })
    const sessA = b.sendsOf('par-a')[0]!.sessionId
    const sessB = b.sendsOf('par-b')[0]!.sessionId
    expect(sessA).not.toBe(sessB)
    await b.agentOf(sessA).whenIdle()

    // 只停 A（正在等子智能体的工作会话），B 必须照常做完。
    const since = Date.now()
    await b.cancel(jobA.id)
    const [resA] = await b.settle([jobA.id], 5_000)
    expect(resA?.state).toBe('cancelled')
    expect(resA?.error).toBeUndefined()

    const [resB] = await b.settle([jobB.id], 15_000)
    expect(resB?.state).toBe('completed')
    expect(resB?.result).toContain('B 全部做完')
    expect(b.sendsOf('sub-b').filter(s => s.at > since).length, 'B 的子智能体应继续跑完剩余步骤').toBeGreaterThanOrEqual(5)
    expect(b.sendsOf('woken-b')).toHaveLength(1)

    await sleep(600)
    const laterA = b.sends.filter(s => s.at > since + 500 && ['par-a', 'sub-a', 'late-a'].includes(s.tag ?? ''))
    expect(laterA.map(s => `${s.tag} +${s.at - since}ms`)).toEqual([])
    expect(jobs.statusOf(cmdA[0]!)).toBe('stopping')
    expect(jobs.statusOf(cmdB[0]!)).toBe('running')
  })

  it.concurrent('11. 工作会话前一笔答完留了服务命令，后一笔被 T3 取消再撤权：后一笔全停，前一笔的服务命令不能关', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5, parallel: { enabled: true, max: 2 } })
    onTestFinished(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b)

    const srvCmds: string[] = []
    const nextCmds: string[] = []
    b.setOnWriteProbe(rec => {
      if (rec.arg === 'dev-server') srvCmds.push(jobs.start(rec.sessionId))
      if (rec.arg === 'second-cmd') nextCmds.push(jobs.start(rec.sessionId))
    })

    b.on('srv-start', async function* () {
      if (b.sendsOf('srv-start').length === 1) {
        yield* text('启动开发服务。')
        yield* calls(['write_probe', { tag: 'dev-server' }])
        yield* end('tool-calls')
        return
      }
      yield* text('开发服务已启动。')
      yield* end('stop')
    })
    b.on('srv-second', async function* (options) {
      if (b.sendsOf('srv-second').length === 1) {
        yield* text('第二笔起命令和子智能体。')
        yield* calls(
          ['write_probe', { tag: 'second-cmd' }],
          ['subagent', { description: 'srv-sub', prompt: `第二笔子任务 ${tag('srv-sub')}` }],
        )
        yield* end('tool-calls')
        return
      }
      yield* forever(options)
    })
    b.on('srv-sub', works(b, 'srv-sub', 400, 40, `不该完成 ${tag('srv-late')}`))

    const first = await b.submit('srv-1', 'srv-start', 'new')
    const [done1] = await b.settle([first.id], 10_000)
    expect(done1?.state).toBe('completed')
    expect(srvCmds).toHaveLength(1)
    const worker = done1!.sessionId!
    expect(worker).not.toBe(b.main)
    await sleep(20)

    const second = await b.submit('srv-2', 'srv-second', worker)
    await vi.waitFor(() => {
      expect(nextCmds).toHaveLength(1)
      expect(b.sendsOf('srv-sub').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 15_000 })

    const since = Date.now()
    await b.cancel(second.id)
    expect((await b.settle([second.id], 5_000))[0]?.state).toBe('cancelled')
    await b.panel.forget()

    await sleep(1200)
    expect(b.sends.filter(s => s.at > since + 500).map(s => s.tag)).toEqual([])
    expect(jobs.statusOf(nextCmds[0]!), '后一笔被停，它起的命令要停').toBe('stopping')
    expect(jobs.statusOf(srvCmds[0]!), '前一笔已答完留下的服务命令绝不能被关').toBe('running')
  })
})

describe('记账', () => {
  it('12. 每种停法的 bridge_status（state、error、activity.message）和事实一致，发出过的绝不写成 NOT_SENT', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5, parallel: { enabled: true, max: 1 } })
    onTestFinished(() => b.close())
    await withSubagents(b)

    // 先在主会话完成 1 笔，保证撤销记住本机后还能重新记住、经真实 bridge_status 查回执。
    const seed = await b.submit('acct-seed', 'acct-seed')
    expect((await b.settle([seed.id], 10_000))[0]?.state).toBe('completed')

    b.on('acct-dsh', forever)
    b.on('acct-w1', forever)
    b.on('acct-rev', forever)
    b.on('acct-dis', forever)

    // (a) 工作会话名额满排队未发 -> T3 取消：必须写 NOT_SENT 且提示未执行。
    const w1 = await b.submit('acct-w1', 'acct-w1', 'new')
    await vi.waitFor(() => expect(b.sendsOf('acct-w1')).toHaveLength(1), { timeout: 10_000 })
    const wQueued = await b.submit('acct-w2', 'acct-w2-never', 'new')
    const wQueuedCancel = await b.cancel(wQueued.id) as StatusReceipt
    expect(wQueuedCancel).toMatchObject({
      state: 'cancelled',
      error: 'NOT_SENT',
      activity: { kind: 'terminal', message: expect.stringContaining('没有执行') },
    })
    expect(wQueuedCancel.activity.message).not.toContain('不会撤回')
    expect(b.sendsOf('acct-w2-never')).toEqual([])

    // (b) 工作会话已发出 -> T3 取消：绝不能写 NOT_SENT，提示已做部分不撤回。
    await b.cancel(w1.id)
    await b.settle([w1.id], 5_000)
    const w1Status = await b.status(w1.id) as StatusReceipt
    expect(w1Status.state).toBe('cancelled')
    expect(w1Status.error).toBeUndefined()
    expect(w1Status.error).not.toBe('NOT_SENT')
    expect(w1Status.activity.message).toContain('不会撤回')
    expect(w1Status.activity.message).not.toContain('没有执行')
    expect(b.sendsOf('acct-w1')).toHaveLength(1)

    // (c) 主会话已发出 -> DSH 按停止：绝不能写 NOT_SENT，提示不撤回。
    const dshJob = await b.submit('acct-dsh', 'acct-dsh')
    await vi.waitFor(() => expect(b.sendsOf('acct-dsh')).toHaveLength(1), { timeout: 10_000 })
    b.owner.cancelKeepInbox(b.main)
    await b.settle([dshJob.id], 5_000)
    const dshStatus = await b.status(dshJob.id) as StatusReceipt
    expect(dshStatus.state).toBe('cancelled')
    expect(dshStatus.error).toBeUndefined()
    expect(dshStatus.activity.message).toContain('不会撤回')
    expect(dshStatus.activity.message).not.toContain('没有执行')

    // (d) 面板撤权（forget）：已发出的与排队未发的一起停，重新记住后经真实 bridge_status 核对两笔回执。
    const revSent = await b.submit('acct-rev-1', 'acct-rev', 'new')
    await vi.waitFor(() => expect(b.sendsOf('acct-rev')).toHaveLength(1), { timeout: 10_000 })
    const revQueued = await b.submit('acct-rev-2', 'acct-rev-queued', 'new')
    await b.panel.forget()
    await b.settle([revSent.id, revQueued.id], 5_000)
    await b.agentOf(b.sendsOf('acct-rev')[0]!.sessionId).whenIdle()

    await b.panel.remember({ allowSend: true })
    const rem2 = b.newRememberedClient()
    const revSentStatus = await rem2.handle({ kind: 'status', id: revSent.id }) as StatusReceipt
    expect(b.sendsOf('acct-rev')).toHaveLength(1)
    expect(revSentStatus.error, '撤权时已发出的一笔绝不能写成 NOT_SENT').not.toBe('NOT_SENT')
    expect(revSentStatus.state).toBe('uncertain')
    expect(revSentStatus.error).toBe('PAIR_REVOKED')
    expect(revSentStatus.activity.message).toContain('结果不确定')
    expect(revSentStatus.activity.message).not.toContain('没有执行')

    const revQueuedStatus = await rem2.handle({ kind: 'status', id: revQueued.id }) as StatusReceipt
    expect(b.sendsOf('acct-rev-queued')).toEqual([])
    expect(revQueuedStatus).toMatchObject({
      state: 'cancelled',
      error: 'NOT_SENT',
      activity: { kind: 'terminal', message: expect.stringContaining('没有执行') },
    })

    // (e) 插件整个停下（installed.close）：重启后经真实 bridge_status 核对停用前已发与排队两笔回执。
    const disSent = await rem2.handle({ kind: 'submit', requestId: 'acct-dis-1', text: `停用 ${tag('acct-dis')}`, sessionId: 'new' }) as { id: string }
    await vi.waitFor(() => expect(b.sendsOf('acct-dis')).toHaveLength(1), { timeout: 10_000 })
    const disQueued = await rem2.handle({ kind: 'submit', requestId: 'acct-dis-2', text: `停用排队 ${tag('acct-dis-q')}`, sessionId: 'new' }) as { id: string }
    await b.installed.close()
    await b.settle([disSent.id, disQueued.id], 5_000)

    await b.restart()
    const disSentStatus = await b.status(disSent.id) as StatusReceipt
    expect(disSentStatus.error, '停用时已发出的一笔绝不能写成 NOT_SENT').not.toBe('NOT_SENT')
    expect(disSentStatus.state).toBe('uncertain')
    // 插件整个停下分不出是退出 DSH 还是停用插件，一律记「中途退出过」；只有面板上自己停用才记 BRIDGE_CLOSED。
    expect(disSentStatus.error).toBe('PREVIOUS_OWNER_LOST')
    expect(disSentStatus.activity.message).toContain('结果不确定')
    expect(disSentStatus.activity.message).not.toContain('没有执行')

    const disQueuedStatus = await b.status(disQueued.id) as StatusReceipt
    expect(b.sendsOf('acct-dis-q')).toEqual([])
    expect(disQueuedStatus).toMatchObject({
      state: 'cancelled',
      error: 'NOT_SENT',
      activity: { kind: 'terminal', message: expect.stringContaining('没有执行') },
    })
  })
})
