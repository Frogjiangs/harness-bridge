/**
 * 0.4.87 停得干净：T3 派的活一停下，它派出去的子智能体和它起的后台命令一起停，之后也不再叫醒会话。
 * 停法有四种（T3 取消、面板撤销、用户在 DSH 里直接按停止、停用插件），停的时候这一笔可能在首轮、在等子智能体、
 * 或在被叫醒的那一轮。用户自己起的命令和子智能体、用户排着队的话，哪一种都不能碰。
 */
import { describe, expect, it, vi } from 'vitest'
import { abortable, calls, end, jobsService, text, uid, withSubagents, works } from './r6/audit/a21-send/background.ts'
import { openAttackBridge, sleep, tag, userMessage, writeToolSteps } from './r6/audit/a21-send/kit.ts'

vi.setConfig({ testTimeout: 60_000 })

type At = 'first' | 'waiting' | 'woken'
const STATES: Record<At, string> = { first: '首轮还在跑', waiting: '首轮结束、正等子智能体', woken: '被叫醒的那一轮' }

/** 一题收尾时要做的事：并发跑的题，只有从题目自己手里拿的这个函数才认得出是哪一题。 */
type Finished = (close: () => Promise<void>) => void

/** 主会话（或工作会话）里同时有：用户早先自己起的命令和子智能体，T3 这一笔起的后台命令和子智能体（被叫醒的那一轮又起一个命令）。 */
async function scene(onTestFinished: Finished, at: At, where: 'main' | 'new' = 'main') {
  const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5, parallel: { enabled: true, max: 2 } })
  onTestFinished(() => b.close())
  await withSubagents(b)
  const jobs = jobsService(b)
  const mine = jobs.start(b.main), own = uid('own')
  b.on('own', writeToolSteps('own', 400, 40, () => b.sendsOf('own').length))
  ;(await b.spawnSubagent(b.main, own)).followup(userMessage(`用户自己派的 ${tag('own')}`))
  await vi.waitFor(() => expect(b.sendsOf('own').length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
  await sleep(20)

  const theirs: string[] = []
  b.setOnWriteProbe(rec => { if (rec.arg === 'task-command') theirs.push(jobs.start(rec.sessionId)) })
  const forever = async function* (options: { signal?: AbortSignal }) {
    await abortable(60_000, options.signal)
    options.signal?.throwIfAborted()
    yield* text('不会走到这里')
    yield* end('stop')
  }
  b.on('task', async function* (options) {
    if (b.sendsOf('task').length === 1) {
      yield* text('起一个后台命令，再派子智能体。')
      yield* calls(['write_probe', { tag: 'task-command' }],
        ...(at === 'woken' ? ['quick', 'slow'] : ['slow']).map(t => ['subagent', { description: t, prompt: `去做 ${tag(t)}` }] as [string, Record<string, unknown>]))
      yield* end('tool-calls')
      return
    }
    if (at === 'first') { yield* forever(options); return }
    yield* text('已经派出，等结果。')
    yield* end('stop')
  })
  b.on('quick', works(b, 'quick', 1, 10, `快的做完了 ${tag('woken')}`))
  b.on('slow', works(b, 'slow', 400, 40, `慢的做完了 ${tag('late')}`))
  b.on('woken', async function* (options) {
    if (b.sendsOf('woken').length > 1) { yield* forever(options); return }
    yield* text('有一份结果了，再起一个后台命令。')
    yield* calls(['write_probe', { tag: 'task-command' }])
    yield* end('tool-calls')
  })

  const { id } = await b.submit('stop-all', 'task', where === 'new' ? 'new' : undefined)
  await vi.waitFor(() => {
    expect(theirs).toHaveLength(at === 'woken' ? 2 : 1)
    expect(b.sendsOf('slow').length).toBeGreaterThanOrEqual(2)
    if (at === 'first') expect(b.sendsOf('task')).toHaveLength(2)
    if (at === 'woken') expect(b.sendsOf('woken')).toHaveLength(2)
  }, { timeout: 15_000 })
  const session = b.sendsOf('task')[0]!.sessionId
  if (at === 'waiting') await b.agentOf(session).whenIdle()
  return { b, jobs, id, session, mine, theirs, own }
}
type Scene = Awaited<ReturnType<typeof scene>>

/** 停下以后：T3 这一笔的都停了、不再开口；用户的都还在。 */
async function stoppedClean({ b, jobs, session, mine, theirs }: Scene, since: number) {
  await sleep(1500)
  const later = b.sends.filter(s => s.at > since + 500)
  expect(later.filter(s => s.tag !== 'own').map(s => `${s.tag} +${s.at - since}ms`), 'T3 这一笔停下后还在请求').toEqual([])
  expect(later.filter(s => s.tag === 'own').length, '用户自己的子智能体被一起停了').toBeGreaterThan(5)
  expect(theirs.map(id => jobs.statusOf(id)), 'T3 这一笔起的后台命令').toEqual(theirs.map(() => 'stopping'))
  expect(jobs.statusOf(mine), '用户自己起的命令').toBe('running')
  return async () => {
    for (const id of theirs) jobs.finish(id, tag('late'))
    await b.agentOf(session).whenIdle()
    await sleep(200)
    expect(b.sendsOf('late'), '停下的命令收尾时又叫醒了会话').toEqual([])
  }
}

describe('停一笔，它留在后台的一起停', () => {
  // 在面板撤销＝收回授权：同样停干净，但 T3 那边的结果照规矩记「不明」，不记成 T3 自己取消的。
  const ways: Array<[string, At, (s: Scene) => unknown, { state: string; error?: string }?]> = [
    ...(['first', 'waiting', 'woken'] as const).flatMap((at): typeof ways => [
      ['T3 取消', at, s => s.b.cancel(s.id)],
      ['在面板撤销', at, s => s.b.panel.forget(), { state: 'uncertain', error: 'PAIR_REVOKED' }],
    ]),
    ['用户在 DSH 里按停止', 'first', s => s.b.owner.cancelKeepInbox(s.session)],
    ['用户在 DSH 里按停止', 'woken', s => s.b.owner.cancelKeepInbox(s.session)],
  ]
  it.concurrent.for(ways)('%s · %s', async ([, at, stop, end = { state: 'cancelled' }], { onTestFinished }) => {
    const s = await scene(onTestFinished, at), since = Date.now()
    await stop(s)
    const [job] = await s.b.settle([s.id], 5_000)
    expect({ state: job?.state, error: job?.error }).toEqual({ error: undefined, ...end })
    const quiet = await stoppedClean(s, since)
    await quiet()
    // 会话还能照常用。
    await s.b.owner.say(s.b.main, `我接着说 ${tag('after')}`)
    expect(s.b.sendsOf('after')).toHaveLength(1)
  })

  it.concurrent('工作会话里也一样：用户打开那个会话按停止', async ({ onTestFinished }) => {
    const s = await scene(onTestFinished, 'first', 'new'), since = Date.now()
    expect(s.session).not.toBe(s.b.main)
    s.b.owner.cancelKeepInbox(s.session)
    expect((await s.b.settle([s.id], 5_000))[0]).toMatchObject({ state: 'cancelled', sessionId: s.session })
    const quiet = await stoppedClean(s, since)
    await quiet()
  })

  it.concurrent.for(['first', 'waiting'] as const)('停用插件时一起停（%s）', async (at, { onTestFinished }) => {
    const s = await scene(onTestFinished, at), since = Date.now()
    await s.b.installed.close()
    await stoppedClean(s, since)
  })

  it.concurrent.for(['first', 'waiting', 'woken'] as const)('会话在 DSH 里被关掉时一起停，结果仍记不明（%s）', async (at, { onTestFinished }) => {
    const s = await scene(onTestFinished, at, 'new'), since = Date.now()
    await s.b.unloadSessionPreservingLog(s.session)
    expect((await s.b.settle([s.id], 5_000))[0]).toMatchObject({ state: 'uncertain', sessionId: s.session })
    await stoppedClean(s, since)
  })
})

describe('不该停的不停', () => {
  it.concurrent.for(['first', 'woken'] as const)('按停止时用户的下一句已经排着：这一句不丢（%s）', async (at, { onTestFinished }) => {
    const s = await scene(onTestFinished, at), since = Date.now(), main = s.b.agentOf(s.b.main)
    await s.b.owner.say(s.b.main, `排着的话 ${tag('queued')}`, false)
    expect(s.b.sendsOf('queued')).toEqual([])
    s.b.owner.cancelKeepInbox(s.b.main)
    expect((await s.b.settle([s.id], 5_000))[0]?.state).toBe('cancelled')
    await sleep(800)
    await main.whenIdle()
    // DSH's stop keeps what is queued. It goes out with whatever wakes the session next.
    const parked = JSON.stringify(main.inbox.nextTurn).includes(tag('queued'))
    expect(s.b.sendsOf('queued').length + Number(parked)).toBe(1)
    await s.b.owner.say(s.b.main, `再说一句 ${tag('after')}`)
    expect(s.b.sendsOf('after').length).toBeGreaterThanOrEqual(1)
    expect(main.inbox.nextTurn).toEqual([])
    const later = s.b.sends.filter(x => x.at > since + 500 && !['own', 'queued', 'after'].includes(String(x.tag)))
    expect(later.map(x => x.tag)).toEqual([])
  })

  it.concurrent('等到子智能体、已经答完的一笔：它起的命令留着，之后撤销、再按停止都不结束它', async ({ onTestFinished }) => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5 })
    onTestFinished(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b), theirs: string[] = []
    b.setOnWriteProbe(rec => { if (rec.arg === 'server') theirs.push(jobs.start(rec.sessionId)) })
    b.on('done', async function* () {
      if (b.sendsOf('done').length === 1) {
        yield* text('把服务开起来，再派一个子智能体。')
        yield* calls(['write_probe', { tag: 'server' }], ['subagent', { description: 'quick', prompt: tag('quick') }])
        yield* end('tool-calls')
        return
      }
      yield* text('等结果。')
      yield* end('stop')
    })
    b.on('quick', works(b, 'quick', 1, 10, `做完了 ${tag('answer')}`))
    b.on('answer', async function* () { yield* text('服务开着，都做完了。'); yield* end('stop') })
    const { id } = await b.submit('stop-done', 'done')
    expect((await b.settle([id], 15_000))[0]).toMatchObject({ state: 'completed', result: expect.stringContaining('服务开着') })
    b.on('next', async function* (options) { await abortable(60_000, options.signal); options.signal?.throwIfAborted(); yield* end('stop') })
    const next = await b.submit('stop-next', 'next')
    await vi.waitFor(() => expect(b.sendsOf('next')).toHaveLength(1), { timeout: 10_000 })
    b.owner.cancelKeepInbox(b.main)
    expect((await b.settle([next.id], 5_000))[0]?.state).toBe('cancelled')
    await b.panel.forget()
    expect(theirs).toHaveLength(1)
    expect(jobs.statusOf(theirs[0]!)).toBe('running')
  })
})

describe('取消的回执说清楚做没做', () => {
  it('还排着就取消：写明没有发出；已经在跑的取消：提醒做过的部分不撤回', async ({ onTestFinished }) => {
    // 同时只许开一个工作会话：第二笔排着等名额，一步都没走。
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5, parallel: { enabled: true, max: 1 } })
    onTestFinished(() => b.close())
    b.on('ahead', async function* (options) { await abortable(60_000, options.signal); options.signal?.throwIfAborted(); yield* end('stop') })
    const ahead = await b.submit('say-1', 'ahead', 'new')
    await vi.waitFor(() => expect(b.sendsOf('ahead')).toHaveLength(1), { timeout: 10_000 })
    const behind = await b.submit('say-2', 'behind', 'new')
    expect(behind.state).toBe('queued')
    const unsent = await b.cancel(behind.id) as unknown as { state: string; error?: string; activity: { message: string } }
    expect(unsent).toMatchObject({ state: 'cancelled', error: 'NOT_SENT', activity: { message: expect.stringContaining('没有执行') } })
    expect(unsent.activity.message).not.toContain('不会撤回')
    await b.cancel(ahead.id)
    await b.settle([ahead.id], 5_000)
    const sent = await b.status(ahead.id) as unknown as { state: string; error?: string; activity: { message: string } }
    expect(sent.state).toBe('cancelled')
    expect(sent.error).toBeUndefined()
    expect(sent.activity.message).toContain('不会撤回')
    expect(b.sendsOf('behind')).toEqual([])
  })
})
