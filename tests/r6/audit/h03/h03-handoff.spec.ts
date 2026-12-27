/**
 * R6 · H03 — how the bridge hands a task to a live DSH session, against the
 * real DSH 0.3.0-rc.2 runtime (tests/r6/agent/live-fixture.ts): the owner
 * keeps using DSH (side conversations, steering) while a task runs, and each
 * way a turn can end is reported as what it is.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { PROGRESS_PHASES } from '../../../../src/desktop.ts'
import { TASK_CODES, type DesktopAgent } from '../../../../src/desktop-agent.ts'
import { LIVE_CODES, liveDesktopAgent } from '../../../../src/live-agent.ts'
import { subscriptionsOf } from '../../../../src/live-service.ts'
import { classifyActivity } from '../../../../src/liveness.ts'
import { Runner } from '../../../../src/runner.ts'
import { JobStore } from '../../../../src/store.ts'
import {
  LIVE, PAID, answer, drain, held, never, openLiveHost, recorder, toolStep, userMessage, type LiveHost, type Script,
} from '../../agent/live-fixture.ts'

vi.setConfig({ testTimeout: 20_000 })

const opened: LiveHost[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map(host => host.close()))
})

async function setup() {
  const host = await openLiveHost()
  opened.push(host)
  let bridge: DesktopAgent | undefined
  const fiber: Fiber = host.ctx.plugin({
    name: 'harness-bridge-live(h03)',
    inject: ['llm', 'sessions', 'agents'],
    apply(ctx: Context) { bridge = liveDesktopAgent(ctx, () => subscriptionsOf(ctx)) },
  })
  await fiber
  if (bridge === undefined) throw new Error('bridge did not install')
  return { host, bridge }
}

/** Reasoning only: the model thinks, then stops without a word of answer. */
function reasoningOnly(reasoning: string): Script {
  return async function* (): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 0, text: reasoning }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } }
    yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 3 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** The connection drops mid-answer: half a text block, then the stream just ends. */
function cutOff(head: string): Script {
  return async function* (): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: head }
  }
}

/** Nothing at all until `gate` opens, then the whole answer. */
function silentUntil(gate: Promise<void>, text: string): Script {
  return async function* (options): AsyncIterable<StreamChunk> {
    await gate
    yield* answer(text)(options)
  }
}

const TASK_ANSWER = '桥任务答案'
const OWNER_ANSWER = '这是用户私事的回答'

describe('H03 · the owner keeps using DSH while a bridge task runs', () => {
  it('a side conversation the owner opens from the task session runs on its own model and leaves the task\'s answer alone', async () => {
    const { host, bridge } = await setup()
    await host.open('s-main')
    const side = await host.open('s-side', PAID, { parentSession: SessionId('s-main'), origin: 'side' })
    const gate = Promise.withResolvers<void>()
    host.go.script('s-main', held(gate.promise, '桥', '任务答案'))
    const rec = recorder()
    const pending = bridge.run('s-main', '桥任务', never(), rec.emit)
    await vi.waitFor(() => expect(host.go.sendsFor('s-main')).toHaveLength(1))

    side.followup(userMessage('旁支里的问题'))
    await side.whenIdle()
    gate.resolve()
    const result = await pending
    const actual = JSON.stringify({ result, paid: host.paid.calls, events: rec.events })

    expect(host.go.sendsFor('s-main'), actual).toHaveLength(1)
    expect(result, actual).toEqual({ stopReason: 'end_turn', text: TASK_ANSWER })
    expect(host.paid.calls.map(call => call.sessionId), actual).toEqual(['s-side'])
    expect(rec.of('refused'), actual).toEqual([])
  })

  it('side conversations on a paid and on the live model run beside the task, and all three finish with their own answers', async () => {
    const { host, bridge } = await setup()
    await host.open('s-main')
    const paidSide = await host.open('s-side-paid', PAID, { parentSession: SessionId('s-main'), origin: 'side' })
    const liveSide = await host.open('s-side-live', LIVE, { parentSession: SessionId('s-main'), origin: 'side' })
    const gate = Promise.withResolvers<void>()
    host.go.script('s-main', held(gate.promise, '桥', '任务答案'))
    host.go.script('s-side-live', answer('旁支订阅回答'))
    const rec = recorder()
    const pending = bridge.run('s-main', '桥任务', never(), rec.emit)
    await vi.waitFor(() => expect(host.go.sendsFor('s-main')).toHaveLength(1))

    paidSide.followup(userMessage('付费旁支'))
    liveSide.followup(userMessage('订阅旁支'))
    await Promise.all([paidSide.whenIdle(), liveSide.whenIdle()])
    gate.resolve()
    const result = await pending
    const texts = async (agent: typeof paidSide) => (await agent.session.readEvents())
      .filter(event => event.type === 'assistant/message')
      .flatMap(event => (event.data as unknown as { message: { content: Array<{ type: string; text?: string }> } }).message.content)
      .filter(block => block.type === 'text').map(block => block.text)
    const actual = JSON.stringify({ result, events: rec.events, paid: host.paid.calls })

    expect(result, actual).toEqual({ stopReason: 'end_turn', text: TASK_ANSWER })
    expect(await texts(paidSide), actual).toEqual(['PAID ANSWER'])
    expect(await texts(liveSide), actual).toEqual(['旁支订阅回答'])
    expect(host.go.sendsFor('s-side-live'), actual).toHaveLength(1)
    expect(host.go.sendsFor('s-main'), actual).toHaveLength(1)
    expect(JSON.stringify(rec.events), actual).not.toMatch(/PAID ANSWER|旁支订阅回答|blocked-request/)
  })
})

describe('H03 · the owner steers into the bridge\'s turn', () => {
  const timings: Array<[string, (gate: Promise<void>) => Script, 'gate' | 'after-text']> = [
    ['before the first character', gate => silentUntil(gate, TASK_ANSWER), 'gate'],
    ['in the middle of the answer', gate => held(gate, '桥', '任务答案'), 'gate'],
    ['right after the answer ended', () => answer(TASK_ANSWER), 'after-text'],
  ]
  for (const [when, script, mode] of timings) {
    it(`steering ${when}: the finished answer is the task's, the owner's reply never reaches it, and the session goes on`, async () => {
      const { host, bridge } = await setup()
      const id = 's-steer'
      const agent = await host.open(id)
      const gate = Promise.withResolvers<void>()
      host.go.script(id, script(gate.promise), answer(OWNER_ANSWER))
      const rec = recorder()
      let steered = false
      const steer = () => {
        if (steered) return
        steered = true
        agent.steer(userMessage('用户自己的私事'))
      }
      const off = host.ctx.on('session/event', (session, event) => {
        if (mode === 'after-text' && String(session.id) === id && event.type === 'assistant/message') queueMicrotask(steer)
      })
      const pending = bridge.run(id, '桥任务', never(), rec.emit)
      if (mode === 'gate') {
        await vi.waitFor(() => expect(host.go.sendsFor(id)).toHaveLength(1))
        steer()
        gate.resolve()
      }
      const result = await pending
      await agent.whenIdle()
      off()
      const actual = JSON.stringify({ result, events: rec.events, sends: host.go.sendsFor(id).length })

      expect(steered, actual).toBe(true)
      expect(result, actual).toEqual({ stopReason: 'end_turn', text: TASK_ANSWER })
      expect(rec.text(), actual).toBe(TASK_ANSWER)
      expect(JSON.stringify(rec.events), actual).not.toContain(OWNER_ANSWER)
      // The owner's message was answered in DSH, and the session is free for the next task.
      expect(host.go.sendsFor(id), actual).toHaveLength(2)
      expect(bridge.inspect(id), actual).toMatchObject({ available: true, busy: false })
    })
  }

  it('steering before the answer ended (a tool call still open): failed OWNER_JOINED, nothing after the interjection, the session goes on', async () => {
    const { host, bridge } = await setup()
    const id = 's-joined'
    const agent = await host.open(id)
    const gate = Promise.withResolvers<void>()
    host.go.script(id, toolStep(gate.promise, '先查一下'), answer(OWNER_ANSWER))
    const rec = recorder()
    const pending = bridge.run(id, '桥任务', never(), rec.emit)
    await vi.waitFor(() => expect(host.go.sendsFor(id)).toHaveLength(1))
    agent.steer(userMessage('用户自己的私事'))
    gate.resolve()
    const result = await pending
    await agent.whenIdle()
    const actual = JSON.stringify({ result, events: rec.events, sends: host.go.sendsFor(id).length })

    expect(result.stopReason, actual).toBe('error')
    expect(result.code, actual).toBe(TASK_CODES.OWNER_JOINED)
    expect(result.text, actual).toContain('用户在中途加了话')
    expect(result.text, actual).toContain('不要自动重发')
    expect(rec.text(), actual).toBe('先查一下')
    expect(JSON.stringify(rec.events), actual).not.toContain(OWNER_ANSWER)
    expect(rec.of('error'), actual).toEqual([{ reason: 'turn-failed', code: TASK_CODES.OWNER_JOINED, replayed: false }])
    expect(host.go.sendsFor(id), actual).toHaveLength(2)
    expect(bridge.inspect(id), actual).toMatchObject({ available: true, busy: false })
  })
})

describe('H03 · what a finished turn is reported as', () => {
  it('a turn that produced only reasoning and no answer text fails as EMPTY_ANSWER, and the session stays usable', async () => {
    const { host, bridge } = await setup()
    await host.open('s-think')
    host.go.script('s-think', reasoningOnly('只想不说'))
    const rec = recorder()
    const result = await bridge.run('s-think', '你好', never(), rec.emit)
    const actual = JSON.stringify({ result, events: rec.events })
    expect(host.go.sendsFor('s-think'), actual).toHaveLength(1)
    expect(result, actual).toMatchObject({ stopReason: 'error', code: TASK_CODES.EMPTY_ANSWER })
    expect(result.text, actual).toContain('没有给出正文')
    expect(actual).not.toContain('只想不说')
    expect(bridge.inspect('s-think'), actual).toMatchObject({ available: true })
  })

  it('a long think before the answer says "thinking" at most once per 10 s, without a word of the reasoning', async () => {
    const { host, bridge } = await setup()
    await host.open('s-long')
    const gate = Promise.withResolvers<void>()
    const thinking = Promise.withResolvers<void>()
    host.go.script('s-long', async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      for (let i = 0; i < 5; i++) yield { type: 'reasoning-delta', index: 0, text: `思考${i}` }
      thinking.resolve()
      await gate.promise
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '思考' } }
      yield { type: 'block-start', index: 1, blockType: 'text' }
      yield { type: 'text-delta', index: 1, text: '想好了' }
      yield { type: 'block-end', index: 1, block: { type: 'text', text: '想好了' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const rec = recorder()
    const pending = bridge.run('s-long', '难题', never(), rec.emit)
    await thinking.promise
    await new Promise(resolve => setTimeout(resolve, 20))
    const stepAt = rec.events.findIndex(event => (event.data as { phase?: string }).phase === 'step')
    const whileThinking = rec.events.slice(stepAt + 1)
    gate.resolve()
    expect(await pending).toEqual({ stopReason: 'end_turn', text: '想好了' })
    const actual = JSON.stringify({ whileThinking, all: rec.events })
    expect(stepAt, actual).toBeGreaterThanOrEqual(0)
    expect(whileThinking, actual).toEqual([{ type: 'progress', data: { phase: 'thinking' } }])
    expect(PROGRESS_PHASES.has('thinking')).toBe(true)
    expect(JSON.stringify(rec.events), actual).not.toMatch(/思考/)
    // What runner.ts feeds liveness.ts: the note refreshed lastProgressAt, so 121 s after the step began it is not "stalled" yet.
    const t0 = 1_700_000_000_000
    const thoughtAt = t0 + 60_000
    expect(classifyActivity({ state: 'running', startedAt: t0, updatedAt: t0, lastProgressAt: thoughtAt, lastHeartbeatAt: 0 }, t0 + 121_000).kind).toBe('running')
  })

  it('the session deleted mid-answer ends uncertain/SESSION_CLOSED with review hold, while owner stop stays cancelled', async () => {
    const { host, bridge } = await setup()
    for (const how of ['dispose', 'stop'] as const) {
      const id = `s-${how}`
      const scope = `live:${id}`
      const agent = await host.open(id)
      host.go.script(id, held(new Promise<void>(() => {}), '半句'))
      const store = new JobStore(':memory:')
      let rawResult: { stopReason: string; code?: string; sent?: boolean } | undefined
      const runner = new Runner(store, scope, {
        acquire: async () => id,
        run: async (s, text, signal, emit) => {
          const out = await bridge.run(s, text, signal, (type, data) => emit(type, data))
          rawResult = out
          return out
        },
      }, { maxActive: 1, maxQueued: 1, simulation: false, session: id })
      try {
        const job = runner.submit(`req-${how}`, '你好', id)
        await vi.waitFor(() => expect(host.go.sendsFor(id)).toHaveLength(1))
        if (how === 'dispose') await host.dispose(id)
        else agent.cancel({ kind: 'user' })
        await vi.waitFor(() => expect(['queued', 'running', 'cancelling']).not.toContain(runner.status(job.id).state))
        const final = runner.status(job.id)
        const heldReview = store.pendingReview(scope, id)
        const actual = JSON.stringify({ how, rawResult, final: { state: final.state, error: final.error }, heldReview })
        expect(host.go.sendsFor(id), actual).toHaveLength(1)
        if (how === 'dispose') {
          expect(rawResult, actual).toMatchObject({ stopReason: 'error', code: 'SESSION_CLOSED', sent: true })
          expect(final, actual).toMatchObject({ state: 'uncertain', error: 'SESSION_CLOSED' })
          expect(heldReview, actual).toBe(job.id)
        } else {
          expect(rawResult, actual).toMatchObject({ stopReason: 'cancelled' })
          expect(final.state, actual).toBe('cancelled')
          expect(heldReview, actual).toBeUndefined()
        }
      } finally {
        await runner.stop()
        store.close()
      }
    }
  })

  it('a stream cut off mid-answer is not reported as a completed answer', async () => {
    const { host, bridge } = await setup()
    await host.open('s-cut')
    host.go.script('s-cut', cutOff('答案的前半'))
    const result = await bridge.run('s-cut', '你好', never(), () => {})
    const actual = JSON.stringify({ result, sends: host.go.sendsFor('s-cut').length })
    expect(result.stopReason, actual).not.toBe('end_turn')
  })
})

describe('H03 · health that looks ready but cannot send', () => {
  type Meter = { eligible: boolean; reason?: string; checkedAt: number }
  function quotaReading(host: LiveHost, meters: () => Partial<Record<'go' | 'ollama', Meter>>) {
    const service = host.ctx.get('smartFlashSubscriptions' as never) as unknown as Record<string, (id: string) => object>
    // An apiVersion 1 service is read through `project`; a legacy one through `view`.
    const view = service.view!
    const project = service.project!
    service.view = id => ({ ...view(id), meters: meters() })
    service.project = id => ({ ...project(id), meters: meters() })
    return service
  }
  const short = (checkedAt: number): Meter => ({ eligible: false, reason: '订阅额度不足', checkedAt })

  it('a fresh reading of every subscription route short of quota: refused as subscription-exhausted before anything is queued', async () => {
    const { host, bridge } = await setup()
    await host.open('s-quota')
    quotaReading(host, () => ({ go: short(Date.now()), ollama: short(Date.now()) }))
    const before = bridge.inspect('s-quota')
    const result = await bridge.run('s-quota', '你好', never(), () => {})
    const actual = JSON.stringify({ before, result, sends: host.sends().length, leases: host.knobs.leases })
    expect(before, actual).toMatchObject({ available: false, busy: false, reason: LIVE_CODES.EXHAUSTED })
    expect(result, actual).toMatchObject({ stopReason: 'refusal', code: LIVE_CODES.EXHAUSTED })
    expect(host.sends(), actual).toHaveLength(0)
    expect(host.knobs.leases, actual).toHaveLength(0)
  })

  it('a stale, partial or still-eligible reading does not block: Smart Flash checks those itself when it dispatches', async () => {
    const { host, bridge } = await setup()
    await host.open('s-stale')
    let meters: Partial<Record<'go' | 'ollama', Meter>> = {}
    quotaReading(host, () => meters)
    for (const reading of [
      { go: short(Date.now() - 60_000), ollama: short(Date.now() - 60_000) },
      { go: short(Date.now()) },
      { go: short(Date.now()), ollama: { eligible: true, checkedAt: Date.now() } },
      { go: short(Date.now() + 60_000), ollama: short(Date.now() + 60_000) },
    ]) {
      meters = reading
      expect(bridge.inspect('s-stale'), JSON.stringify(reading)).toMatchObject({ available: true })
    }
    expect(await bridge.run('s-stale', '你好', never(), () => {})).toMatchObject({ stopReason: 'end_turn' })
    expect(host.go.sendsFor('s-stale')).toHaveLength(1)
  })
})

describe('H03 · what counts as progress', () => {
  it('a DSH title request on another model during a task is not counted as the task\'s progress', async () => {
    const { host, bridge } = await setup()
    await host.open('s-title')
    const gate = Promise.withResolvers<void>()
    host.go.script('s-title', held(gate.promise))
    const rec = recorder()
    const pending = bridge.run('s-title', '你好', never(), rec.emit)
    await vi.waitFor(() => expect(host.go.sendsFor('s-title')).toHaveLength(1))
    const mark = rec.events.length
    const title = await drain(host.ctx.llm.stream({
      ...PAID, sessionId: SessionId('s-title'), purpose: 'title' as never, messages: [{ role: 'user', content: [{ type: 'text', text: '起个标题' }] }],
    }))
    const after = rec.events.slice(mark)
    gate.resolve()
    await pending
    const actual = JSON.stringify({ after, title: title.at(-1), paid: host.paid.calls })
    // desktop.ts journals a progress phase as progress (lastProgressAt) only when PROGRESS_PHASES has it.
    const counted = after.filter(event => event.type === 'text' ||
      (event.type === 'progress' && PROGRESS_PHASES.has(String((event.data as { phase?: unknown }).phase))))
    expect(counted, actual).toEqual([])
    for (const phase of ['queued', 'blocked-request', 'retracted', 'cancelling', 'finished']) expect(PROGRESS_PHASES.has(phase)).toBe(false)
    for (const phase of ['started', 'step', 'thinking']) expect(PROGRESS_PHASES.has(phase)).toBe(true)
  })
})
