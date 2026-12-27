/**
 * T3 派来的活，DSH 的模型用 subagent 工具派了后台子智能体，自己那一轮就结束了（DSH 的 subagent 工具说明就是这么要求的：
 * 只剩等结果时结束本轮，下一个结果会开新的一轮）。真正的结论在子智能体做完、DSH 叫醒会话的那一轮里。
 * 这一笔必须等到那一轮答完，把它的回答交给 T3，并说明前面各轮；中途撤销、用户接手都要干净收尾。
 *
 * 子智能体用真实的 dsh-subagent 运行时（真实的激活、自然结束、notifySettlement 叫醒父会话），
 * 只有 subagent 工具本身是照 dsh-tool-subagent 写的一层薄壳（startActivation，delivery: 'parent'）。
 */
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { abortable, calls, end, text, uid, withSubagents, works } from './background.ts'
import { openAttackBridge, sleep, tag, userMessage, type AttackBridge, type Behavior } from './kit.ts'

vi.setConfig({ testTimeout: 60_000 })
const open: AttackBridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())) })

/** 主会话这一轮：先派 n 个后台子智能体（各带自己的标签），再说一句“已派出”就结束本轮。 */
function delegates(b: AttackBridge, t: string, children: string[]): Behavior {
  return async function* (options) {
    const n = b.sendsOf(t).length
    if (n === 1) {
      yield* text('我把这件事分给子智能体去做。')
      yield* calls(...children.map((child, i): [string, Record<string, unknown>] => ['subagent', { description: `子任务 ${i}`, prompt: `去做 ${tag(child)}` }]))
      yield* end('tool-calls')
      return
    }
    await abortable(10, options.signal)
    yield* text(`已经派出 ${children.length} 个子智能体，等它们的结果。`)
    yield* end('stop')
  }
}

/** 被叫醒的那一轮：直接给出结论。 */
function answers(t: string, words: string): Behavior {
  return async function* (options) {
    await abortable(10, options.signal)
    yield* text(words)
    yield* end('stop')
  }
}

async function bridgeWithSubagents() {
  const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5 })
  open.push(b)
  const started = await withSubagents(b)
  return { b, started }
}

describe('T3 的活派了后台子智能体：等它们做完、被叫醒的那一轮答完，把最后的结论交给 T3', () => {
  it('主回合超时待核实，桥派出的子任务没有交回结果前不能报告空闲', async () => {
    const { b } = await bridgeWithSubagents()
    const child = Promise.withResolvers<void>()
    b.on('held-main', async function* () {
      if (b.sendsOf('held-main').length === 1) {
        yield* text('交给后台去做')
        yield* calls(['subagent', { description: '后台任务', prompt: tag('held-child') }])
        yield* end('tool-calls')
        return
      }
      yield* text('正在等')
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 504, message: 'timeout' } } } as unknown as StreamChunk
    })
    b.on('held-child', async function* () {
      await child.promise
      yield* text(tag('held-wake'))
      yield* end('stop')
    })
    b.on('held-wake', answers('held-wake', '后台任务已完成'))
    try {
      const {id} = await b.submit('held-request', 'held-main')
      expect((await b.settle([id], 10_000))[0]).toMatchObject({state: 'uncertain', error:'UPSTREAM_TIMEOUT'})
      await b.agentOf(b.main).whenIdle()
      await vi.waitFor(() => expect(b.sendsOf('held-child')).toHaveLength(1))
      const during = await b.call({ kind:'health' })
      expect(during).toMatchObject({ sessionState:'review-required', canSendNow:false })
      expect(during).not.toHaveProperty('sessionBusy', false)
    } finally { child.resolve() }
    await vi.waitFor(() => expect(b.sendsOf('held-wake')).toHaveLength(1), {timeout:10_000})
    await b.agentOf(b.main).whenIdle()
    await vi.waitFor(async () => expect(await b.call({kind:'health'})).toMatchObject({
      sessionBusy:false, sessionState:'review-required', canSendNow:false,
    }), {timeout: 5_000})
  })

  for (const [action, label] of [['forget', '撤销记住本机'], ['disable', '关掉桥']] as const) {
    it(`主请求 504 待核实后${label}：后台不再请求或叫醒主会话，原单仍待核实`, async () => {
      const { b, started } = await bridgeWithSubagents()
      const running = Promise.withResolvers<AbortSignal | undefined>()
      const release = Promise.withResolvers<void>()
      const dispatch = delegates(b, 'timeout-main', ['timeout-child'])
      const work = works(b, 'timeout-child', 2, 5, `完成 ${tag('timeout-wake')}`)
      b.on('timeout-main', async function* (options, sent) {
        if (b.sendsOf('timeout-main').length === 1) {
          yield* dispatch(options, sent)
          return
        }
        await running.promise
        yield* text('正在等')
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 504, message: 'timeout' } } } as unknown as StreamChunk
      })
      b.on('timeout-child', async function* (options, sent) {
        // 第一步已执行工具。卡住第二次请求，放行后本可再调用工具、发第三次请求并交回结果。
        if (b.sendsOf('timeout-child').length === 2) {
          running.resolve(options.signal)
          options.signal?.addEventListener('abort', () => release.resolve(), { once: true })
          await release.promise
          options.signal?.throwIfAborted()
        }
        yield* work(options, sent)
      })
      b.on('timeout-wake', answers('timeout-wake', '不该出现'))

      try {
        const { id } = await b.submit('timeout-request', 'timeout-main')
        const timeout = { state: 'uncertain', error: 'UPSTREAM_TIMEOUT' }
        expect((await b.settle([id], 10_000))[0]).toMatchObject(timeout)
        const main = b.host.ctx.agents.get(b.main as never)!
        await main.whenIdle()
        const signal = await running.promise
        expect(signal?.aborted).toBe(false)
        expect(started).toHaveLength(1)
        expect(b.toolExecs).toMatchObject([{ sessionId: started[0], arg: 'timeout-child#1' }])

        // 先挂上等待，再撤权。子任务收尾并通知主会话后，还要等主会话处理完通知。
        const joined = b.host.ctx.subagents.waitForTreeWork(main)
        const before = b.host.sends().length
        const view = await b.panel[action]()
        release.resolve()
        expect(await joined).toBe(true)
        await main.whenIdle()
        expect(view).toMatchObject({ enabled: action === 'forget' })
        expect(view).not.toHaveProperty('remembered', true)
        expect(b.journal().find(job => job.id === id)).toMatchObject(timeout)
        expect(b.sendsOf('timeout-wake')).toEqual([])
        expect(b.host.sends()).toHaveLength(before)
        expect(b.toolExecs).toHaveLength(1)
        expect(signal?.aborted).toBe(true)
      } finally {
        running.resolve(undefined)
        release.resolve()
      }
    })
  }

  for (const [target, panel] of [
    ['主会话', '主面板'],
    ['工作会话', '主面板'],
    ['工作会话', '工作会话面板'],
  ] as const) {
    it(`${target} 504 待核实：${panel}须等子任务交回结果，其他工作会话照常可用`, async () => {
      const { b } = await bridgeWithSubagents()
      const running = Promise.withResolvers<AbortSignal | undefined>()
      const release = Promise.withResolvers<void>()
      let wakeStarted = false
      const releaseWake = Promise.withResolvers<void>()
      const dispatch = delegates(b, 'review-parent', ['review-child'])
      b.on('review-parent', async function* (options, sent) {
        if (b.sendsOf('review-parent').length === 1) {
          yield* dispatch(options, sent)
          return
        }
        await running.promise
        yield* text('正在等')
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 504, message: 'timeout' } } } as unknown as StreamChunk
      })
      b.on('review-child', async function* (options) {
        running.resolve(options.signal)
        await release.promise
        options.signal?.throwIfAborted()
        yield* text(`已完成 ${tag('review-wake')}`)
        yield* end('stop')
      })
      b.on('review-wake', async function* (options) {
        yield* text('收到后台结果')
        wakeStarted = true
        await releaseWake.promise
        options.signal?.throwIfAborted()
        yield* end('stop')
      })

      try {
        const { id } = await b.submit('review-old', 'review-parent', target === '主会话' ? b.main : 'new')
        const [old] = await b.settle([id], 10_000)
        const timeout = { state: 'uncertain', error: 'UPSTREAM_TIMEOUT' }
        expect(old).toMatchObject({ ...timeout, sessionId: expect.any(String) })
        const sid = old!.sessionId!
        expect(sid === b.main).toBe(target === '主会话')
        const parent = b.agentOf(sid)
        await parent.whenIdle()
        const signal = await running.promise
        expect(signal?.aborted).toBe(false)
        const reconcile = () => b.installed.control(panel === '主面板' ? b.main : sid, { kind: 'reconcile', id })
        const current = async () => (await b.panel.read()).jobs.find(job => job.id === id)
        const expectReviewBlocked = async () => {
          await expect(reconcile()).rejects.toThrow(/^(REVIEW_NOT_READY|SESSION_BUSY)$/)
          expect(await current()).toMatchObject({ needsReview: true, backgroundActive: true })
          if (sid !== b.main) expect((await b.panel.read(sid)).workerOf).toMatchObject({ pendingReviewJobId: id, backgroundActive: true })
          expect(await b.status(id)).not.toHaveProperty('reviewed', true)
          expect(b.journal().find(job => job.id === id)).toEqual(old)
        }
        await expectReviewBlocked()

        const next = { kind: 'submit', requestId: 'review-next', sessionId: sid, text: `接着做 ${tag('review-next')}` }
        expect((await b.attempt(next)).rejected).toBe('SESSION_MUST_RECONCILE')
        const other = await b.submit('review-other', 'review-other', 'new')
        const [done] = await b.settle([other.id], 10_000)
        expect(done).toMatchObject({ state: 'completed', result: '答复 review-other', sessionId: expect.any(String) })
        expect([b.main, sid]).not.toContain(done!.sessionId)
        expect(b.sendsOf('review-next')).toEqual([])
        expect(signal?.aborted).toBe(false)

        release.resolve()
        // 子任务已经交回结果，被叫醒的会话已输出文字，还没结束这一轮。
        await vi.waitFor(() => {
          expect(b.sendsOf('review-wake')).toMatchObject([{ sessionId: sid }])
          expect(wakeStarted).toBe(true)
        }, { timeout: 10_000 })
        await expectReviewBlocked()
        releaseWake.resolve()
        await parent.whenIdle()
        expect(b.journal().find(job => job.id === id)).toEqual(old)
        expect(await b.status(id)).not.toHaveProperty('reviewed', true)
        expect(await current()).not.toHaveProperty('backgroundActive', true)
        if (sid !== b.main) expect((await b.panel.read(sid)).workerOf).not.toHaveProperty('backgroundActive', true)
        await reconcile()
        expect(await b.status(id)).toMatchObject({ ...timeout, sessionId: sid, reviewed: true })
        const resumed = await b.call(next)
        expect((await b.settle([resumed.id], 10_000))[0]).toMatchObject({ state: 'completed', sessionId: sid, result: '答复 review-next' })
        expect(b.sendsOf('review-next')).toMatchObject([{ sessionId: sid }])
      } finally {
        running.resolve(undefined)
        release.resolve()
        releaseWake.resolve()
      }
    })
  }

  it('工作会话第二次请求中收到子任务结束通知，随后 504：空闲后本人可从主面板解除，旧单不重发', async () => {
    const { b, started } = await bridgeWithSubagents()
    const streaming = Promise.withResolvers<void>()
    const fail = Promise.withResolvers<void>()
    const dispatch = delegates(b, 'notice-parent', ['notice-child'])
    b.on('notice-parent', async function* (options, sent) {
      if (b.sendsOf('notice-parent').length === 1) {
        yield* dispatch(options, sent)
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '正在' }
      streaming.resolve()
      await fail.promise
      options.signal?.throwIfAborted()
      yield { type: 'text-delta', index: 0, text: '整理' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '正在整理' } }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 504, message: 'timeout' } } } as unknown as StreamChunk
    })
    b.on('notice-child', async function* (options) {
      await streaming.promise
      options.signal?.throwIfAborted()
      yield* text(`子任务已完成 ${tag('notice-wake')}`)
      yield* end('stop')
    })

    try {
      const { id } = await b.submit('notice-old', 'notice-parent', 'new')
      const { agents, subagents } = b.host.ctx
      // 父请求仍停在两段文字之间。只认运行时投递的、来自本次子任务的结束通知。
      const parent = await vi.waitFor(() => {
        const requests = b.sendsOf('notice-parent')
        expect(requests).toHaveLength(2)
        expect(started).toHaveLength(1)
        const agent = agents.get(requests[1]!.sessionId as never)!
        expect(agent.inbox.nextStep).toMatchObject([{
          source: { kind: 'subagent-settled', senderSessionId: started[0], stopReason: 'completed' },
        }])
        return agent
      }, { timeout: 10_000 })
      const sid = String(parent.session.id)
      expect(sid).not.toBe(b.main)
      expect(parent.status).toBe('running')
      expect(agents.turnBoundaryOf(parent.session).openTurnStartSeq).not.toBeNull()
      const notice = parent.inbox.nextStep[0]!
      const before504 = b.sends.length
      fail.resolve()

      const [old] = await b.settle([id], 10_000)
      await parent.whenIdle()
      const timeout = { state: 'uncertain', error: 'UPSTREAM_TIMEOUT', sessionId: sid }
      const boundary = agents.turnBoundaryOf(parent.session)
      const { nextStep, nextTurn } = parent.inbox
      const extra = b.sends.slice(before504).map(({ tag, sessionId }) => ({ tag, sessionId }))
      const joined = await subagents.waitForTreeWork(parent)
      const facts = JSON.stringify({
        state: old?.state, status: parent.status, turn: boundary.lastTurn, openTurnStartSeq: boundary.openTurnStartSeq,
        nextStep: nextStep.map(m => m.source.kind), nextTurn: nextTurn.map(m => m.source.kind),
        childLoaded: agents.get(started[0]! as never) !== undefined, joinedTreeWork: joined,
        noticeRecorded: parent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data.id === notice.id),
        requestsAfter504: extra,
      })
      console.info('工作会话 504 后、主面板解除前', facts)
      expect(old).toMatchObject(timeout)
      expect(old).not.toHaveProperty('reviewed', true)
      expect(parent.status).toBe('idle')
      expect(boundary.openTurnStartSeq).toBeNull()
      expect(joined).toBe(false)
      const pending = [...nextStep, ...nextTurn]
      if (pending.length) {
        expect(pending).toEqual([notice])
        expect(extra).toEqual([])
      } else if (extra.length) {
        expect(extra).toEqual([{ tag: 'notice-wake', sessionId: sid }])
      }

      const beforeReview = b.host.sends().length
      await expect(b.installed.control(b.main, { kind: 'reconcile', id }), facts).resolves.toBeDefined()
      expect(await b.status(id)).toMatchObject({ ...timeout, reviewed: true })
      expect(b.host.sends()).toHaveLength(beforeReview)
      const next = await b.submit('notice-new', 'notice-next', sid)
      expect(next.id).not.toBe(id)
      expect((await b.settle([next.id], 10_000))[0]).toMatchObject({ state: 'completed', sessionId: sid, result: '答复 notice-next' })
      await parent.whenIdle()
      expect(b.sendsOf('notice-next')).toMatchObject([{ sessionId: sid }])
      expect(b.sendsOf('notice-parent')).toHaveLength(2)
      expect(b.sendsOf('notice-child')).toHaveLength(1)
      expect(b.host.sends()).toHaveLength(beforeReview + 1)
      expect(await b.status(id)).toMatchObject({ ...timeout, reviewed: true })
    } finally {
      streaming.resolve()
      fail.resolve()
    }
  })

  it('工作会话 504 待核实、两个子任务还在跑时撤销记住本机：两者都停、不再派发，本人仍可在工作会话解除', async () => {
    const { b, started } = await bridgeWithSubagents()
    const children = ['two-a', 'two-b']
    const signals = new Map<string, AbortSignal | undefined>()
    const bothRunning = Promise.withResolvers<void>()
    const bothSettled = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const dispatch = delegates(b, 'two-parent', children)
    b.on('two-parent', async function* (options, sent) {
      if (b.sendsOf('two-parent').length === 1) {
        yield* dispatch(options, sent)
        return
      }
      await bothRunning.promise
      yield* text('正在等')
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 504, message: 'timeout' } } } as unknown as StreamChunk
    })
    for (const child of children) {
      const work = works(b, child, 1, 5, `完成 ${tag('two-wake')}`)
      b.on(child, async function* (options, sent) {
        // 卡住第一次请求。没被撤停的话，放行后会调用工具、再发请求，并叫醒工作会话。
        if (b.sendsOf(child).length === 1) {
          const stopped = new Promise<void>(resolve => {
            options.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          signals.set(child, options.signal)
          if (signals.size === children.length) bothRunning.resolve()
          await Promise.race([release.promise, stopped])
          options.signal?.throwIfAborted()
        }
        yield* work(options, sent)
      })
    }

    try {
      const { id } = await b.submit('two-old', 'two-parent', 'new')
      const [old] = await b.settle([id], 10_000)
      const timeout = { state: 'uncertain', error: 'UPSTREAM_TIMEOUT' }
      expect(old).toMatchObject({ ...timeout, sessionId: expect.any(String) })
      const sid = old!.sessionId!
      expect(sid).not.toBe(b.main)
      const agents = b.host.ctx.agents
      const parent = agents.get(sid as never)!
      await parent.whenIdle()
      expect(started).toHaveLength(2)
      expect(started.map(child => agents.get(child as never)?.status)).toEqual(['running', 'running'])
      expect([...signals.values()].map(signal => signal?.aborted)).toEqual([false, false])

      // 固定先后：第一个结束通知唤醒的那一轮停在步骤入口，等 DSH 把第二个通知也送到再往下走。
      const notices: Array<{ from: string; parent: string }> = []
      b.host.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        if (String(agent.session.id) !== sid || message.source.kind !== 'subagent-settled') return
        notices.push({ from: String(message.source.senderSessionId), parent: agent.status })
        if (notices.length === 2) bothSettled.resolve()
      })
      b.host.ctx.on('agent/pre-step', async (payload, next) => {
        if (String(payload.agent.session.id) === sid) await bothSettled.promise
        return next()
      }, { prepend: true })

      const joined = b.host.ctx.subagents.waitForTreeWork(parent)
      const before = { requests: b.host.sends().length, tools: b.toolExecs.length, jobs: b.journal().length }
      const expectNothingNew = () => {
        expect(b.host.sends()).toHaveLength(before.requests)
        expect(b.toolExecs).toHaveLength(before.tools)
        expect(b.journal()).toHaveLength(before.jobs)
        expect(started).toHaveLength(2)
      }
      const view = await b.panel.forget()
      release.resolve()
      expect(view).toMatchObject({ enabled: true })
      expect(view).not.toHaveProperty('remembered', true)
      await vi.waitFor(() => expect(notices).toHaveLength(2), { timeout: 10_000 })
      expect(await joined).toBe(true)
      await parent.whenIdle()

      expect(notices.map(notice => notice.from).sort()).toEqual([...started].sort())
      expect(notices.map(notice => notice.parent)).toEqual(['idle', 'running'])
      expect([...signals.values()].map(signal => signal?.aborted)).toEqual([true, true])
      expect(started.map(child => agents.get(child as never))).toEqual([undefined, undefined])
      expect(parent.status).toBe('idle')
      expect(agents.turnBoundaryOf(parent.session).openTurnStartSeq).toBeNull()
      expectNothingNew()

      // 撤销只断开 T3，桥还开着：工作会话自己的面板仍认得这笔，不用重新授权。
      expect(b.journal().find(job => job.id === id)).toEqual(old)
      expect((await b.panel.read(sid)).workerOf).toMatchObject({ mainSessionId: b.main, pendingReviewJobId: id })

      // 短暂的忙可以等，5 秒后仍解除不了才算失败。
      const lifted = await vi.waitFor(() => b.installed.control(sid, { kind: 'reconcile', id }), { timeout: 5_000, interval: 100 })
        .then(() => '已解除', (error: unknown) => (error as Error).message)
      const after = await b.panel.read(sid)
      const facts = JSON.stringify({
        lifted, busy: after.busy, status: parent.status, notices,
        nextStep: parent.inbox.nextStep.map(m => m.source.kind), nextTurn: parent.inbox.nextTurn.map(m => m.source.kind),
      })
      console.info('撤权且两个子任务都停下后，本人核实的结果', facts)
      expect(lifted, facts).toBe('已解除')
      expect(after.busy, facts).toBe(false)
      expect(after.workerOf).toMatchObject({ mainSessionId: b.main })
      expect(after.workerOf).not.toHaveProperty('pendingReviewJobId')
      expect((await b.panel.read()).jobs.find(job => job.id === id)).toMatchObject({ ...timeout, reviewed: true, needsReview: false })
      expectNothingNew()
    } finally {
      bothRunning.resolve()
      bothSettled.resolve()
      release.resolve()
    }
  })

  it('R1 一个子智能体：T3 拿到的是叫醒后那一轮的结论，并说明前面各轮', async () => {
    const { b, started } = await bridgeWithSubagents()
    b.on('r1-main', delegates(b, 'r1-main', ['r1-child']))
    b.on('r1-child', works(b, 'r1-child', 3, 30, `子智能体查完了：答案是 42。${tag('r1-wake')}`))
    b.on('r1-wake', answers('r1-wake', '最终结论：子智能体查明答案是 42，任务完成。'))
    const r = await b.submit('r1-1', 'r1-main')
    const [job] = await b.settle([r.id], 20_000)
    expect(started.length).toBe(1)
    expect(b.sendsOf('r1-child').length).toBe(4)
    expect(b.sendsOf('r1-wake').length, '子智能体做完后 DSH 叫醒了会话').toBe(1)
    expect(job?.state).toBe('completed')
    expect(job?.result, '交给 T3 的是最后一轮的结论').toContain('最终结论：子智能体查明答案是 42')
    expect(job?.result, '还要说明前面各轮').toContain('已经派出 1 个子智能体')
    expect(job?.result!.indexOf('最终结论')).toBeLessThan(job!.result!.indexOf('已经派出'))
  })

  it('R2 两个子智能体先后做完、会话被叫醒两次：等到最后一轮', async () => {
    const { b } = await bridgeWithSubagents()
    b.on('r2-main', delegates(b, 'r2-main', ['r2-fast', 'r2-slow']))
    b.on('r2-fast', works(b, 'r2-fast', 1, 20, `快的那个做完了。${tag('r2-wake1')}`))
    b.on('r2-slow', works(b, 'r2-slow', 6, 120, `慢的那个也做完了。${tag('r2-wake2')}`))
    b.on('r2-wake1', answers('r2-wake1', '收到第一个结果，还在等另一个子智能体。'))
    b.on('r2-wake2', answers('r2-wake2', '两个子智能体都做完了，总结：全部通过。'))
    const r = await b.submit('r2-1', 'r2-main')
    const [job] = await b.settle([r.id], 25_000)
    expect(b.sendsOf('r2-wake1').length).toBe(1)
    expect(b.sendsOf('r2-wake2').length).toBe(1)
    expect(job?.state).toBe('completed')
    expect(job?.result).toContain('两个子智能体都做完了，总结：全部通过。')
    expect(job?.result).toContain('收到第一个结果，还在等另一个子智能体。')
  })

  it('R3 等子智能体时 T3 撤销：子智能体和叫醒的那一轮都停，这一笔以取消收尾，不再发请求', async () => {
    const { b, started } = await bridgeWithSubagents()
    b.on('r3-main', delegates(b, 'r3-main', ['r3-child']))
    b.on('r3-child', works(b, 'r3-child', 200, 40, `做完了 ${tag('r3-wake')}`))
    b.on('r3-wake', answers('r3-wake', '不该出现'))
    const r = await b.submit('r3-1', 'r3-main')
    await vi.waitFor(() => expect(b.sendsOf('r3-child').length).toBeGreaterThanOrEqual(3), { timeout: 10_000 })
    expect((await b.status(r.id)).state, '子智能体还在跑，这一笔不算完').toBe('running')
    const at = Date.now()
    await b.cancel(r.id)
    const [job] = await b.settle([r.id], 6_000)
    expect(job?.state).toBe('cancelled')
    await sleep(1200)
    expect(b.sends.filter(s => s.at > at + 1000).map(s => s.tag)).toEqual([])
    expect(b.sendsOf('r3-wake')).toEqual([])
    expect(started.length).toBe(1)
  })

  it('R4 等子智能体时用户在会话里说话：这一笔说明用户接手，不把用户那一轮交给 T3，用户的话照常执行', async () => {
    const { b } = await bridgeWithSubagents()
    b.on('r4-main', delegates(b, 'r4-main', ['r4-child']))
    b.on('r4-child', works(b, 'r4-child', 30, 40, `做完了 ${tag('r4-wake')}`))
    b.on('r4-owner', answers('r4-owner', '这是用户自己那一轮的回答'))
    const r = await b.submit('r4-1', 'r4-main')
    await vi.waitFor(() => expect(b.sendsOf('r4-child').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    await b.agentOf(b.main).whenIdle()
    await b.owner.say(b.main, `我自己问一句 ${tag('r4-owner')}`, false)
    const [job] = await b.settle([r.id], 10_000)
    expect(job?.state).toBe('failed')
    expect(job?.error).toBe('OWNER_JOINED')
    expect(job?.result ?? '').not.toContain('这是用户自己那一轮的回答')
    await b.agentOf(b.main).whenIdle()
    expect(b.sendsOf('r4-owner').length).toBe(1)
  })

  it('R5 没派子智能体的普通任务照旧立刻完成', async () => {
    const { b } = await bridgeWithSubagents()
    const r = await b.submit('r5-1', 'r5-plain')
    const at = Date.now()
    const [job] = await b.settle([r.id], 10_000)
    expect(job?.state).toBe('completed')
    expect(job?.result).toBe('答复 r5-plain')
    expect(Date.now() - at).toBeLessThan(3000)
  })

  it('R6 只起了后台命令（比如开发服务器）：不等它，这一笔照常完成', async () => {
    const { b } = await bridgeWithSubagents()
    const store: Array<{ id: string; owner: string; status: string; startedAt: number }> = []
    const ctx = b.host.ctx as unknown as { provide?(name: string): unknown; set(name: string, value: unknown): unknown }
    try { ctx.provide?.('jobs') } catch { /* already there */ }
    ctx.set('jobs', {
      list: (owner: string) => store.filter(job => job.owner === owner),
      kill: (id: string, owner: string) => { const job = store.find(j => j.id === id && j.owner === owner); if (job) job.status = 'stopping' },
    })
    b.on('r6-main', async function* (options) {
      if (b.sendsOf('r6-main').length === 1) {
        yield* text('起开发服务器。')
        yield* calls(['write_probe', { tag: 'r6-server' }])
        yield* end('tool-calls')
        return
      }
      await abortable(10, options.signal)
      yield* text('开发服务器已在后台运行。')
      yield* end('stop')
    })
    b.setOnWriteProbe(rec => { if (rec.sessionId === b.main) store.push({ id: uid('server'), owner: b.main, status: 'running', startedAt: Date.now() }) })
    const r = await b.submit('r6-1', 'r6-main')
    const [job] = await b.settle([r.id], 10_000)
    expect(job?.state).toBe('completed')
    expect(job?.result).toBe('起开发服务器。开发服务器已在后台运行。')
    expect(store[0]?.status, '做完的任务起的命令不强行结束').toBe('running')
  })

  it('R7 子智能体做完前，这个会话算忙，同一会话的新任务被拒（SESSION_BUSY）；做完后接着能用', async () => {
    const { b } = await bridgeWithSubagents()
    b.on('r7-main', delegates(b, 'r7-main', ['r7-child']))
    b.on('r7-child', works(b, 'r7-child', 8, 60, `做完了 ${tag('r7-wake')}`))
    b.on('r7-wake', answers('r7-wake', '第一笔的结论'))
    const r1 = await b.submit('r7-1', 'r7-main')
    await vi.waitFor(() => expect(b.sendsOf('r7-child').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    const busy = await b.attempt({ kind: 'submit', requestId: 'r7-2', text: `做 ${tag('r7-next')}`, sessionId: b.main })
    expect(busy.rejected, '子智能体还在跑：会话被这一笔占着').toBe('SESSION_BUSY')
    const [j1] = await b.settle([r1.id], 15_000)
    expect(j1?.state).toBe('completed')
    expect(j1?.result).toContain('第一笔的结论')
    const r2 = await b.submit('r7-3', 'r7-next', b.main)
    const [j2] = await b.settle([r2.id], 15_000)
    expect(j2?.state).toBe('completed')
    expect(j2?.result).toBe('答复 r7-next')
    expect(b.sendsOf('r7-next')[0]!.at).toBeGreaterThan(b.sendsOf('r7-wake')[0]!.at)
  })


  it('R8 等子智能体时撤销记住本机：这一笔不算完成，子智能体和叫醒的那一轮都停，之后 0 请求', async () => {
    const { b } = await bridgeWithSubagents()
    b.on('r8-main', delegates(b, 'r8-main', ['r8-child']))
    b.on('r8-child', works(b, 'r8-child', 200, 40, `做完了 ${tag('r8-wake')}`))
    b.on('r8-wake', answers('r8-wake', '不该出现'))
    const r = await b.submit('r8-1', 'r8-main')
    await vi.waitFor(() => expect(b.sendsOf('r8-child').length).toBeGreaterThanOrEqual(3), { timeout: 10_000 })
    expect((await b.status(r.id)).state).toBe('running')
    const at = Date.now()
    await b.panel.forget()
    const [job] = await b.settle([r.id], 6_000)
    expect(['cancelled', 'failed', 'uncertain']).toContain(job?.state)
    await sleep(1200)
    expect(b.sends.filter(s => s.at > at + 1000).map(s => s.tag)).toEqual([])
    expect(b.sendsOf('r8-wake')).toEqual([])
  })
})

void userMessage
