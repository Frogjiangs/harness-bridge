// C06 · H03 × 会话关闭/删除（agent/disposed）× 取消 × 插话与取消竞态。
// 1. 请求已真实发出，未取消时会话被关闭/删除（host.dispose）：DSH abort 回合触发 turn/end(aborted)，
//    desktop-agent 走 settle('cancelled')，Runner 记成 state=cancelled（无错误、无待核实暂停、诊断说「无需操作」），
//    而不是 uncertain；记住本机重开会话后立刻放行下一任务。
// 2. 请求已真实发出，取消尚未确认时若 agent/disposed 先到：desktop-agent:788 也走 settle('cancelled')，
//    同样被记成已确认取消、不暂停会话。
// 3. 用户插话在步骤边界待声明时恰逢桥任务取消/撤权：desktop-agent:721 先判 cancelRequested 返回 reject，
//    把已进入该步的用户插话一起拒掉并丢弃。
// 真实 DSH 0.3.0-rc.2 运行时（live-fixture）+ 真实 Runner + 真实 SQLite，不碰日用 DSH、不联网。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { type DesktopAgent } from '../../../../src/desktop-agent.ts'
import { liveDesktopAgent } from '../../../../src/live-agent.ts'
import { subscriptionsOf } from '../../../../src/live-service.ts'
import { Runner } from '../../../../src/runner.ts'
import { JobStore } from '../../../../src/store.ts'
import { answer, held, openLiveHost, toolStep, userMessage, type LiveHost } from '../../agent/live-fixture.ts'

vi.setConfig({ testTimeout: 20_000 })
const opened: LiveHost[] = []
const dirs: string[] = []
const gates: Array<() => void> = []
afterEach(async () => {
  for (const g of gates.splice(0)) g()
  await Promise.all(opened.splice(0).map(host => host.close()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

async function setup() {
  const host = await openLiveHost()
  opened.push(host)
  let bridge: DesktopAgent | undefined
  const fiber: Fiber = host.ctx.plugin({
    name: 'harness-bridge-live(c06-h03)',
    inject: ['llm', 'sessions', 'agents'],
    apply(ctx: Context) { bridge = liveDesktopAgent(ctx, () => subscriptionsOf(ctx)) },
  })
  await fiber
  const dir = mkdtempSync(join(tmpdir(), 'hb-c06-h03-'))
  dirs.push(dir)
  const db = new JobStore(join(dir, 'jobs.sqlite'))
  return { host, bridge: bridge!, db }
}

describe('C06-H2 已发出任务的会话中途被关闭/删除（含取消中）', () => {
  it('未取消时已发出任务的会话被关闭/删除：结果未知，应记 uncertain 并暂停会话（实际被记成 cancelled 且无暂停）', async () => {
    const { host, bridge, db } = await setup()
    const id = 's-c06-dispose'
    await host.open(id)
    const hold = Promise.withResolvers<void>()
    gates.push(() => hold.resolve())
    host.go.script(id, held(hold.promise, '半句'))
    const runner = new Runner(db, `live:${id}`, {
      acquire: async () => id,
      run: (s, text, signal, emit) => bridge.run(s, text, signal, (type, data) => emit(type, data)),
    }, { maxActive: 1, maxQueued: 1, simulation: false, session: id })

    try {
      const job = runner.submit('c06-d-1', '已发出后删会话', id)
      await vi.waitFor(() => expect(host.go.sendsFor(id)).toHaveLength(1))
      await host.dispose(id)
      await vi.waitFor(() => expect(['queued', 'running']).not.toContain(runner.status(job.id).state))
      const final = runner.status(job.id)
      const heldReview = db.pendingReview(`live:${id}`, id)
      const actual = JSON.stringify({ final: { state: final.state, error: final.error }, heldReview, sends: host.go.sendsFor(id).length })

      expect(final.state, actual).toBe('uncertain')
      expect(heldReview, actual).toBe(job.id)
    } finally {
      await runner.stop()
      db.close()
    }
  })

  it('取消尚未确认且 agent/disposed 先到达时：不应记为已确认 cancelled，应记 uncertain 并暂停会话', async () => {
    const { host, bridge, db } = await setup()
    const id = 's-c06-cancel-disposed'
    const agent = await host.open(id)
    const hold = Promise.withResolvers<void>()
    gates.push(() => hold.resolve())
    host.go.script(id, async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '半句' }
      await hold.promise
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '半句' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const runner = new Runner(db, `live:${id}`, {
      acquire: async () => id,
      run: (s, text, signal, emit) => bridge.run(s, text, signal, (type, data) => emit(type, data)),
    }, { maxActive: 1, maxQueued: 1, simulation: false, session: id, cancelMs: 5000 })

    try {
      const job = runner.submit('c06-cd-1', '已发出后取消且 agent 销毁', id)
      await vi.waitFor(() => expect(host.go.sendsFor(id)).toHaveLength(1))
      runner.cancel(job.id)
      await vi.waitFor(() => expect(runner.status(job.id).state).toBe('cancelling'))
      // 上游流仍未结束，agent/disposed 先到达
      host.ctx.emit('agent/disposed', { agent } as never)
      await vi.waitFor(() => expect(['queued', 'running', 'cancelling']).not.toContain(runner.status(job.id).state))
      const final = runner.status(job.id)
      const heldReview = db.pendingReview(`live:${id}`, id)
      const actual = JSON.stringify({ final: { state: final.state, error: final.error }, heldReview, sends: host.go.sendsFor(id).length })

      expect(final.state, actual).toBe('uncertain')
      expect(heldReview, actual).toBe(job.id)
    } finally {
      hold.resolve()
      await runner.stop()
      db.close()
    }
  })
})

describe('C06-H3 用户插话与桥任务取消/撤权撞在步骤边界', () => {
  it('用户插话在步骤边界被声明时桥任务恰好取消：不应拒掉用户自己的这一步', async () => {
    const { host, bridge, db } = await setup()
    const id = 's-c06-steer-cancel'
    const agent = await host.open(id)
    const gate = Promise.withResolvers<void>()
    gates.push(() => gate.resolve())
    host.go.script(id, toolStep(gate.promise, '先查一下'), answer('用户私事的回答'))

    const ac = new AbortController()
    let cancelledAtBoundary = false
    const off = host.ctx.on('session/event', (session, event) => {
      if (String(session.id) === id && event.type === 'tool/result' && !cancelledAtBoundary) {
        cancelledAtBoundary = true
        ac.abort()
      }
    })
    try {
      const pending = bridge.run(id, '桥任务', ac.signal, () => {})
      await vi.waitFor(() => expect(host.go.sendsFor(id)).toHaveLength(1))
      agent.steer(userMessage('用户自己的私事'))
      gate.resolve()
      const res = await pending
      await agent.whenIdle()
      const events = await agent.session.readEvents()
      const ownerAnswers = events
        .filter(e => e.type === 'assistant/message')
        .flatMap(e => (e.data as unknown as { message: { content: Array<{ type: string; text?: string }> } }).message.content)
        .filter(b => b.type === 'text')
        .map(b => b.text)
      const pendingInbox = agent.inbox.nextStep.length + agent.inbox.nextTurn.length
      const actual = JSON.stringify({ res, sends: host.go.sendsFor(id).length, ownerAnswers, pendingInbox })

      expect(ownerAnswers, actual).toContain('用户私事的回答')
    } finally {
      off()
      db.close()
    }
  })

  it('用户已插话在 inbox.nextStep 时发生取消/撤权/停用插件：用户的话不丢；无插话时三者均阻止桥继续执行新步骤', async () => {
    for (const how of ['cancel', 'revoke', 'unload'] as const) {
      const host = await openLiveHost()
      opened.push(host)
      let bridge: DesktopAgent | undefined
      const fiber: Fiber = host.ctx.plugin({
        name: `harness-bridge-live(c06-steer-${how})`,
        inject: ['llm', 'sessions', 'agents'],
        apply(ctx: Context) { bridge = liveDesktopAgent(ctx, () => subscriptionsOf(ctx)) },
      })
      await fiber

      // 1. 有用户插话时（steer 在 nextStep）：取消 / 撤权 / 停用插件都不调用 agent.cancel，用户插话正常得到回答。
      const idSteer = `s-steer-${how}`
      const agentSteer = await host.open(idSteer)
      const gate1 = Promise.withResolvers<void>()
      gates.push(() => gate1.resolve())
      host.go.script(idSteer, toolStep(gate1.promise, '工具步'), answer('用户插话回答'))
      const dir = mkdtempSync(join(tmpdir(), `hb-c06-own-${how}-`))
      dirs.push(dir)
      const db = new JobStore(join(dir, 'jobs.sqlite'))
      const runner = new Runner(db, `live:${idSteer}`, {
        acquire: async () => idSteer,
        run: (s, text, signal, emit) => bridge!.run(s, text, signal, (type, data) => emit(type, data)),
      }, { maxActive: 1, maxQueued: 1, simulation: false, session: idSteer, cancelMs: 5000 })

      try {
        const job = runner.submit(`steer-${how}`, '桥任务', idSteer)
        await vi.waitFor(() => expect(host.go.sendsFor(idSteer)).toHaveLength(1))
        agentSteer.steer(userMessage('用户的插话'))
        if (how === 'cancel') runner.cancel(job.id)
        else if (how === 'revoke') runner.interrupt('PAIR_REVOKED')
        else { await runner.stop(); await fiber.dispose() }
        gate1.resolve()
        await agentSteer.whenIdle()
        const answers = (await agentSteer.session.readEvents())
          .filter(e => e.type === 'assistant/message')
          .flatMap(e => (e.data as unknown as { message: { content: Array<{ type: string; text?: string }> } }).message.content)
          .filter(b => b.type === 'text').map(b => b.text)
        const pendingInbox = agentSteer.inbox.nextStep.length + agentSteer.inbox.nextTurn.length
        expect(answers, `${how} with steer`).toContain('用户插话回答')
        expect(pendingInbox, `${how} with steer`).toBe(0)
      } finally {
        await runner.stop()
        db.close()
      }

      // 2. 无用户插话时：取消 / 撤权 / 停用插件均会阻止桥继续进入第 2 步。
      const host2 = await openLiveHost()
      opened.push(host2)
      let bridge2: DesktopAgent | undefined
      const fiber2: Fiber = host2.ctx.plugin({
        name: `harness-bridge-live(c06-nosteer-${how})`,
        inject: ['llm', 'sessions', 'agents'],
        apply(ctx: Context) { bridge2 = liveDesktopAgent(ctx, () => subscriptionsOf(ctx)) },
      })
      await fiber2
      const idPlain = `s-plain-${how}`
      const agentPlain = await host2.open(idPlain)
      const gate2 = Promise.withResolvers<void>()
      gates.push(() => gate2.resolve())
      host2.go.script(idPlain, toolStep(gate2.promise, '工具步'), answer('不应执行的桥第二步'))
      const dir2 = mkdtempSync(join(tmpdir(), `hb-c06-plain-${how}-`))
      dirs.push(dir2)
      const db2 = new JobStore(join(dir2, 'jobs.sqlite'))
      const runner2 = new Runner(db2, `live:${idPlain}`, {
        acquire: async () => idPlain,
        run: (s, text, signal, emit) => bridge2!.run(s, text, signal, (type, data) => emit(type, data)),
      }, { maxActive: 1, maxQueued: 1, simulation: false, session: idPlain, cancelMs: 5000 })

      try {
        const job2 = runner2.submit(`plain-${how}`, '桥任务无插话', idPlain)
        await vi.waitFor(() => expect(host2.go.sendsFor(idPlain)).toHaveLength(1))
        if (how === 'cancel') runner2.cancel(job2.id)
        else if (how === 'revoke') runner2.interrupt('PAIR_REVOKED')
        else { await runner2.stop(); await fiber2.dispose() }
        gate2.resolve()
        await agentPlain.whenIdle()
        expect(host2.go.sendsFor(idPlain), `${how} without steer must not run step 2`).toHaveLength(1)
      } finally {
        await runner2.stop()
        db2.close()
      }
    }
  })
})
