// C06 · H03（用户插话即结束任务）× Runner 单会话排队 × 连续第二个任务。
// H03 让桥任务在用户插话时提前结束，但 DSH 的这一轮还在跑（现在是用户的）。Runner 随即放开会话锁，
// 排在后面的第二个 T3 任务马上派发，撞上忙会话，被 desktop-agent 以 busy 拒绝，账本记成
// failed/TURN_REFUSED。诊断说「执行端拒绝…请核对模型与线路设置」；同号重试只会拿回这条失败。
// 真实 Runner + 真实 SQLite 账本文件 + 真实 desktop-agent（live-fixture 假主机），不碰 DSH、不联网。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { TASK_CODES, type DesktopAgent } from '../../../../src/desktop-agent.ts'
import { liveDesktopAgent } from '../../../../src/live-agent.ts'
import { subscriptionsOf } from '../../../../src/live-service.ts'
import { Runner } from '../../../../src/runner.ts'
import { JobStore } from '../../../../src/store.ts'
import { answer, openLiveHost, toolStep, userMessage, type LiveHost } from '../../agent/live-fixture.ts'

vi.setConfig({ testTimeout: 20_000 })
const opened: LiveHost[] = []
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map(host => host.close()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('C06-H1 插话结束任务后，排队的下一个任务被派进还在忙的会话', () => {
  it('第二个任务不应以 TURN_REFUSED 失败（应等会话空闲后再发，或以可重试的 SESSION_BUSY 未发出结束）', async () => {
    const host = await openLiveHost()
    opened.push(host)
    let bridge: DesktopAgent | undefined
    const fiber: Fiber = host.ctx.plugin({
      name: 'harness-bridge-live(c06)',
      inject: ['llm', 'sessions', 'agents'],
      apply(ctx: Context) { bridge = liveDesktopAgent(ctx, () => subscriptionsOf(ctx)) },
    })
    await fiber
    const id = 's-c06-next'
    const agent = await host.open(id)
    const gate = Promise.withResolvers<void>()
    const ownerGate = Promise.withResolvers<void>()
    // 第 1 步：桥任务调工具（答案未结束）；第 2 步：用户插话后的回答，故意拖住，让这一轮保持忙；第 3 步：第二个任务。
    host.go.script(id, toolStep(gate.promise, '先查一下'), async function* (options) {
      await ownerGate.promise
      yield* answer('用户私事的回答')(options)
    }, answer('第二个任务的答案'))

    const dir = mkdtempSync(join(tmpdir(), 'hb-c06-'))
    dirs.push(dir)
    const db = new JobStore(join(dir, 'jobs.sqlite'))
    const runner = new Runner(db, `live:${id}`, {
      acquire: async () => id,
      run: (s, text, signal, emit) => bridge!.run(s, text, signal, (type, data) => emit(type, data)),
    }, { maxActive: 1, maxQueued: 1, simulation: false, session: id })

    const first = runner.submit('c06-r1', '桥任务一', id)
    await vi.waitFor(() => expect(host.go.sendsFor(id)).toHaveLength(1))
    // 第一个已在跑：第二个按 desktop.ts 的路径先过 inspect（桥任务在跑时 busy，T3 会被回 SESSION_BUSY 并按说明重试），
    // 这里直接进 Runner 排队，等价于第一个仍在派发前时提交的情形（两次提交相隔几毫秒）。
    const second = runner.submit('c06-r2', '桥任务二', id)
    expect(runner.status(second.id).state).toBe('queued')
    agent.steer(userMessage('用户自己的私事'))
    gate.resolve()

    await vi.waitFor(() => expect(runner.status(first.id).state).toBe('failed'))
    expect(runner.status(first.id).error).toBe(TASK_CODES.OWNER_JOINED)
    // 第二个任务此刻已被派发；记录它在用户那一轮结束前的结局。
    await vi.waitFor(() => expect(['queued', 'running']).not.toContain(runner.status(second.id).state), { timeout: 2000 }).catch(() => undefined)
    const early = runner.status(second.id)
    ownerGate.resolve()
    await agent.whenIdle()
    await vi.waitFor(() => expect(['queued', 'running']).not.toContain(runner.status(second.id).state), { timeout: 5000 }).catch(() => undefined)
    const late = runner.status(second.id)
    await runner.stop()
    db.close()
    const actual = JSON.stringify({ early: { state: early.state, error: early.error }, late: { state: late.state, error: late.error }, sends: host.go.sendsFor(id).length })
    expect(late.error, actual).not.toBe('TURN_REFUSED')
    expect(late.state === 'completed' || (late.state === 'cancelled' && late.error === 'SESSION_BUSY'), actual).toBe(true)
  })
})
