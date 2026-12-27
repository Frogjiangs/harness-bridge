/**
 * Desktop agent entry against the real AgentLoop and in-process fake adapters.
 * Nothing here opens a socket, reads a profile, settings or credentials, or
 * touches a desktop client: `smart-flash` is a local scripted adapter that
 * names itself the isolated simulation, and `paid-cloud` stands in for a
 * billed model whose every call is recorded so a test can prove it stayed at 0.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, LlmError, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DESKTOP_CODES, ROUTE_BLOCKED_CODE, desktopAgent, type DesktopAgent } from '../src/desktop-agent.ts'

vi.setConfig({ testTimeout: 15_000 })

const SIM = { provider: 'smart-flash', model: 'flash-1214' } as const
const PAID = { provider: 'paid-cloud', model: 'paid-model' } as const
const SIM_NAME = 'Flash 1214 · 自动（隔离模拟）'

type Script = (options: GenerateOptions) => AsyncIterable<StreamChunk>

function answer(text: string, reasoning?: string): Script {
  return async function* () {
    let index = 0
    if (reasoning !== undefined) {
      yield { type: 'block-start', index, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index, text: reasoning }
      yield { type: 'block-end', index, block: { type: 'reasoning', text: reasoning } }
      index += 1
    }
    yield { type: 'block-start', index, blockType: 'text' }
    yield { type: 'text-delta', index, text }
    yield { type: 'block-end', index, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function untilAborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise(resolve => {
    if (signal === undefined) return
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

/** Streams a prefix, then holds the response open until `gate` opens or the request is cancelled. */
function held(gate: Promise<void>, head = '进行中', tail = '·完成'): Script {
  return async function* (options) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: head }
    await Promise.race([gate, untilAborted(options.signal)])
    options.signal?.throwIfAborted()
    yield { type: 'text-delta', index: 0, text: tail }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: head + tail } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * A step that ends in a tool call to a tool the session does not have: DSH
 * answers it with an error result and the same turn goes on to a next step of
 * its own, with no new user message. Holds before the call until `gate` opens.
 */
function toolStep(gate?: Promise<void>, head = '第一步'): Script {
  return async function* (options) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: head }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: head } }
    if (gate !== undefined) await Promise.race([gate, untilAborted(options.signal)])
    options.signal?.throwIfAborted()
    const call = { type: 'tool-call', id: 'call-1', name: 'no_such_tool', arguments: '{}' }
    yield { type: 'block-start', index: 1, blockType: 'tool-call' } as StreamChunk
    yield { type: 'block-end', index: 1, block: call } as unknown as StreamChunk
    yield { type: 'finish', reason: { kind: 'tool-calls' } } as StreamChunk
  }
}

function failing(code: string, message: string): Script {
  return async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
  }
}

class ScriptedAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  readonly scripts = new Map<string, Script[]>()

  constructor(private readonly model: string, private readonly name?: string, private readonly fallback = '默认回答') { super() }

  override providerInfo(provider: string) {
    return { id: provider, name: this.name ?? provider }
  }

  override async listModels(provider: string) {
    return [await this.resolveModel(provider, this.model)]
  }

  override async resolveModel(provider: string, model: string) {
    if (model !== this.model) throw new LlmError(`unexpected test model: ${model}`, 'UNKNOWN_MODEL')
    return { provider, id: model, name: model, inputModalities: ['text'] as const, context: { contextWindow: 16_384 } }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const queue = this.scripts.get(String(options.sessionId)) ?? []
    yield* (queue.shift() ?? answer(this.fallback))(options)
  }

  script(sessionId: string, ...scripts: Script[]): void {
    this.scripts.set(sessionId, [...this.scripts.get(sessionId) ?? [], ...scripts])
  }

  callsFor(sessionId: string): GenerateOptions[] {
    return this.calls.filter(call => String(call.sessionId) === sessionId)
  }
}

type Meta = CreateAgentOptions['meta']

async function openHost(options: { simulationName?: string } = {}) {
  const ctx = new Context()
  const handles = new Map<string, AgentHandle>()
  const sim = new ScriptedAdapter(SIM.model, options.simulationName ?? SIM_NAME)
  const paid = new ScriptedAdapter(PAID.model, 'Paid Cloud', 'PAID ANSWER')
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' },
  })
  ctx.llm.registerAdapter([SIM.provider], sim)
  ctx.llm.registerAdapter([PAID.provider], paid)
  await mountAgentLoopTestHarness(ctx)
  const bridge: DesktopAgent = desktopAgent(ctx)
  const host = {
    ctx, sim, paid, bridge,
    async open(id: string, agentOptions: { provider: string; model: string } = SIM, meta?: Meta): Promise<Agent> {
      const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions, ...meta === undefined ? {} : { meta } })
      handles.set(id, handle)
      return handle.agent
    },
    async dispose(id: string): Promise<void> {
      await handles.get(id)?.dispose()
      handles.delete(id)
    },
    async close(): Promise<void> {
      try {
        await Promise.all([...handles.values()].map(handle => handle.dispose()))
      } finally {
        await ctx.fiber.dispose()
      }
    },
  }
  opened.push(host)
  return host
}

const opened: Array<{ close(): Promise<void> }> = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map(host => host.close()))
})

function recorder() {
  const events: Array<{ type: string; data: unknown }> = []
  return {
    events,
    emit: (type: string, data: unknown) => { events.push({ type, data }) },
    text: () => events.filter(event => event.type === 'text').map(event => (event.data as { delta: string }).delta).join(''),
    of: (type: string) => events.filter(event => event.type === type).map(event => event.data),
  }
}

function userMessage(text: string) {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

async function drain(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const never = () => new AbortController().signal

describe('desktop agent entry · real AgentLoop, local fake adapters', () => {
  it('runs one plain-text task on a live root simulation session and returns only this turn\'s public text', async () => {
    const host = await openHost()
    await host.open('s-happy')
    expect(host.bridge.inspect('s-happy')).toEqual({ available: true, busy: false, ...SIM })

    host.sim.script('s-happy', answer('第一次回答', 'HIDDEN-REASONING-1'))
    const first = recorder()
    const one = await host.bridge.run('s-happy', '你好', never(), first.emit)
    expect(one).toEqual({ stopReason: 'end_turn', text: '第一次回答' })
    expect(first.text()).toBe('第一次回答')
    expect(JSON.stringify(first.events)).not.toContain('HIDDEN-REASONING-1')
    expect(first.of('progress')).toContainEqual({ phase: 'finished', stopReason: 'end_turn' })

    // Same session, next task: the earlier answer is neither re-read nor re-emitted.
    host.sim.script('s-happy', answer('第二次回答'))
    const second = recorder()
    const two = await host.bridge.run('s-happy', '再来一次', never(), second.emit)
    expect(two).toEqual({ stopReason: 'end_turn', text: '第二次回答' })
    expect(second.text()).toBe('第二次回答')
    expect(JSON.stringify(second.events)).not.toContain('第一次回答')

    const calls = host.sim.callsFor('s-happy')
    expect(calls).toHaveLength(2)
    expect(calls.every(call => call.provider === SIM.provider && call.model === SIM.model)).toBe(true)
    expect(host.paid.calls).toHaveLength(0)
    expect(host.bridge.inspect('s-happy')).toMatchObject({ available: true, busy: false })
  })

  it('refuses sessions that are not live, not root or not ordinary, and never wakes or creates one', async () => {
    const host = await openHost()
    const quiet = recorder()

    expect(host.bridge.inspect('never-opened')).toMatchObject({ available: false, reason: DESKTOP_CODES.NO_SESSION })
    expect(await host.bridge.run('never-opened', '你好', never(), quiet.emit))
      .toMatchObject({ stopReason: 'refusal' })
    expect(host.ctx.agents.get(SessionId('never-opened'))).toBeUndefined()

    await host.open('s-root')
    await host.open('s-child', SIM, { parentSession: SessionId('s-root'), origin: 'subagent', delegationDepth: 1 })
    expect(host.bridge.inspect('s-child')).toMatchObject({ available: false, reason: DESKTOP_CODES.NOT_ROOT })
    expect(await host.bridge.run('s-child', '你好', never(), quiet.emit)).toMatchObject({ stopReason: 'refusal' })

    await host.open('s-side', SIM, { origin: 'side' })
    expect(host.bridge.inspect('s-side')).toMatchObject({ available: false, reason: DESKTOP_CODES.NOT_ORDINARY })

    await host.open('s-closed')
    await host.dispose('s-closed')
    expect(host.bridge.inspect('s-closed')).toMatchObject({ available: false, reason: DESKTOP_CODES.NO_SESSION })
    expect(await host.bridge.run('s-closed', '你好', never(), quiet.emit)).toMatchObject({ stopReason: 'refusal' })
    expect(host.ctx.agents.get(SessionId('s-closed'))).toBeUndefined()

    expect(host.sim.calls).toHaveLength(0)
    expect(host.paid.calls).toHaveLength(0)
  })

  it('refuses a non-simulation selection or an unverified smart-flash provider without sending', async () => {
    const host = await openHost()
    const agent = await host.open('s-paid', PAID)
    expect(host.bridge.inspect('s-paid')).toEqual({ available: false, busy: false, ...PAID, reason: DESKTOP_CODES.NOT_SIMULATION })
    const rec = recorder()
    const result = await host.bridge.run('s-paid', '你好', never(), rec.emit)
    expect(result.stopReason).toBe('refusal')
    expect(result.text).toContain(DESKTOP_CODES.NOT_SIMULATION)
    expect(rec.of('refused')).toContainEqual({ reason: DESKTOP_CODES.NOT_SIMULATION, busy: false })
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(host.paid.calls).toHaveLength(0)

    // A provider registered as `smart-flash` that does not identify as the isolated simulation.
    const impostor = await openHost({ simulationName: 'smart-flash' })
    await impostor.open('s-impostor')
    expect(impostor.bridge.inspect('s-impostor')).toMatchObject({ available: false, reason: DESKTOP_CODES.UNVERIFIED })
    expect(await impostor.bridge.run('s-impostor', '你好', never(), rec.emit)).toMatchObject({ stopReason: 'refusal' })
    expect(impostor.sim.calls).toHaveLength(0)
  })

  it('keeps a step captured at submission on the simulation when the route changes right after the check', async () => {
    const host = await openHost()
    const agent = await host.open('s-race')
    const pending = host.bridge.run('s-race', '你好', never(), () => {})
    // Submission claimed the message and captured this step's selection synchronously.
    agent.model.select({ ...PAID })
    expect(await pending).toEqual({ stopReason: 'end_turn', text: '默认回答' })
    expect(host.sim.callsFor('s-race')).toHaveLength(1)
    expect(host.paid.calls).toHaveLength(0)
    // The switched session is no longer eligible.
    expect(host.bridge.inspect('s-race')).toMatchObject({ available: false, ...PAID, reason: DESKTOP_CODES.NOT_SIMULATION })
  })

  it('stops a later step of the bridge turn switched to a paid model, before anything is sent', async () => {
    const host = await openHost()
    const agent = await host.open('s-switch')
    const gate = Promise.withResolvers<void>()
    // The first step ends in a tool call, so the turn takes a second step of its own (no user steering).
    host.sim.script('s-switch', toolStep(gate.promise, '第一步'))
    const rec = recorder()
    const pending = host.bridge.run('s-switch', '你好', never(), rec.emit)
    await vi.waitFor(() => expect(host.sim.callsFor('s-switch')).toHaveLength(1))
    // After the check, the session is switched to a billed model before the next step enters.
    agent.model.select({ ...PAID })
    gate.resolve()
    const result = await pending
    expect(result.stopReason).toBe('refusal')
    expect(result.text).toContain(DESKTOP_CODES.ROUTE_CHANGED)
    expect(rec.of('refused')).toContainEqual({ reason: DESKTOP_CODES.ROUTE_CHANGED })
    expect(host.paid.calls).toHaveLength(0)
    expect(host.sim.callsFor('s-switch')).toHaveLength(1)
    await agent.whenIdle()
  })

  it('fails any non-simulated request attributed to the bridge task, only for that session and only while it runs', async () => {
    const host = await openHost()
    await host.open('s-scope')
    await host.open('s-neighbour', PAID)
    const gate = Promise.withResolvers<void>()
    host.sim.script('s-scope', held(gate.promise))
    const rec = recorder()
    const pending = host.bridge.run('s-scope', '你好', never(), rec.emit)
    await vi.waitFor(() => expect(host.sim.callsFor('s-scope')).toHaveLength(1))

    const blocked = await drain(host.ctx.llm.stream({ ...PAID, sessionId: SessionId('s-scope'), messages: [] }))
    expect(blocked.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: ROUTE_BLOCKED_CODE } } })
    expect(host.paid.calls).toHaveLength(0)

    // Another session's own route is not the bridge's business.
    await drain(host.ctx.llm.stream({ ...PAID, sessionId: SessionId('s-neighbour'), messages: [] }))
    expect(host.paid.callsFor('s-neighbour')).toHaveLength(1)

    gate.resolve()
    // The blocked side request is reported; the bridge turn itself stayed on the simulation.
    expect(await pending).toEqual({ stopReason: 'end_turn', text: '进行中·完成' })
    expect(rec.of('progress')).toContainEqual({ phase: 'blocked-request', reason: DESKTOP_CODES.ROUTE_CHANGED })

    // After settlement the guard is gone.
    await drain(host.ctx.llm.stream({ ...PAID, sessionId: SessionId('s-scope'), messages: [] }))
    expect(host.paid.callsFor('s-scope')).toHaveLength(1)
  })

  it('refuses while busy and neither queues behind nor jumps ahead of other work', async () => {
    const host = await openHost()
    const agent = await host.open('s-busy')
    const gate = Promise.withResolvers<void>()
    host.sim.script('s-busy', held(gate.promise))
    const first = host.bridge.run('s-busy', '第一个任务', never(), () => {})
    await vi.waitFor(() => expect(host.sim.callsFor('s-busy')).toHaveLength(1))

    expect(host.bridge.inspect('s-busy')).toEqual({ available: false, busy: true, ...SIM, reason: DESKTOP_CODES.BUSY })
    const rec = recorder()
    expect(await host.bridge.run('s-busy', '插队任务', never(), rec.emit)).toMatchObject({ stopReason: 'refusal' })
    expect(rec.of('refused')).toContainEqual({ reason: DESKTOP_CODES.BUSY, busy: true })
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(agent.inbox.nextStep).toHaveLength(0)

    gate.resolve()
    expect(await first).toEqual({ stopReason: 'end_turn', text: '进行中·完成' })

    // A turn the user started outside the bridge also makes the session busy.
    const userGate = Promise.withResolvers<void>()
    host.sim.script('s-busy', held(userGate.promise))
    agent.followup(userMessage('用户在客户端发起'))
    expect(host.bridge.inspect('s-busy')).toMatchObject({ available: false, busy: true })
    expect(await host.bridge.run('s-busy', '插队任务', never(), () => {})).toMatchObject({ stopReason: 'refusal' })
    userGate.resolve()
    await agent.whenIdle()
    expect(host.sim.callsFor('s-busy')).toHaveLength(2)
  })

  it('cancels only the bridge-owned turn: queued user work and other sessions keep running', async () => {
    const host = await openHost()
    const agent = await host.open('s-cancel')
    await host.open('s-other')
    const neverOpens = Promise.withResolvers<void>()
    const otherGate = Promise.withResolvers<void>()
    host.sim.script('s-cancel', held(neverOpens.promise, '只说了一半'), answer('用户回合回答'), answer('第三轮回答'))
    host.sim.script('s-other', held(otherGate.promise, '另一会话', '继续'))

    const controller = new AbortController()
    const rec = recorder()
    const mine = host.bridge.run('s-cancel', '桥任务', controller.signal, rec.emit)
    await vi.waitFor(() => expect(host.sim.callsFor('s-cancel')).toHaveLength(1))
    // The user queues their own next turn in the client while the bridge turn runs.
    agent.followup(userMessage('用户自己的下一轮'))
    const other = host.bridge.run('s-other', '另一个任务', never(), () => {})
    await vi.waitFor(() => expect(host.sim.callsFor('s-other')).toHaveLength(1))

    controller.abort()
    const result = await mine
    expect(result.stopReason).toBe('cancelled')
    expect(result.text).not.toContain('用户回合回答')
    expect(rec.of('progress')).toContainEqual({ phase: 'cancelling' })

    // keepInbox: the user's queued turn is neither discarded nor run by the bridge;
    // AgentLoop parks it until the user's next wake, which then runs it in order.
    await agent.whenIdle()
    expect(agent.inbox.nextTurn.map(entry => JSON.stringify(entry.content))).toEqual([JSON.stringify([{ type: 'text', text: '用户自己的下一轮' }])])
    expect(host.bridge.inspect('s-cancel')).toMatchObject({ available: false, busy: true, reason: DESKTOP_CODES.BUSY })
    agent.followup(userMessage('用户再说一句'))
    await agent.whenIdle()
    expect(host.sim.callsFor('s-cancel')).toHaveLength(3)
    const answers = (await agent.session.readEvents())
      .filter(event => event.type === 'assistant/message')
      .map(event => JSON.stringify(event.data))
    expect(answers.filter(entry => entry.includes('用户回合回答') || entry.includes('第三轮回答'))).toHaveLength(2)
    expect(JSON.stringify(rec.events)).not.toContain('用户回合回答')

    // The other session's bridge task was not touched.
    expect(host.bridge.inspect('s-other')).toMatchObject({ busy: true })
    otherGate.resolve()
    expect(await other).toEqual({ stopReason: 'end_turn', text: '另一会话继续' })
    expect(host.paid.calls).toHaveLength(0)
  })

  it('withdraws a bridge message cancelled before it starts, and sends nothing', async () => {
    const host = await openHost()
    const agent = await host.open('s-early')

    const aborted = new AbortController()
    aborted.abort()
    expect(await host.bridge.run('s-early', '你好', aborted.signal, () => {})).toEqual({ stopReason: 'cancelled', text: '' })

    const controller = new AbortController()
    const pending = host.bridge.run('s-early', '你好', controller.signal, () => {})
    controller.abort()
    expect(await pending).toEqual({ stopReason: 'cancelled', text: '' })
    await agent.whenIdle()
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(agent.inbox.nextStep).toHaveLength(0)
    expect(host.sim.calls).toHaveLength(0)
    expect(host.bridge.inspect('s-early')).toMatchObject({ available: true })

    // The cancelled prompt is not replayed when the user next wakes the session.
    agent.followup(userMessage('用户的新消息'))
    await agent.whenIdle()
    const sent = host.sim.callsFor('s-early')
    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent[0]!.messages)).toContain('用户的新消息')
    expect(JSON.stringify(sent[0]!.messages)).not.toContain('你好')
  })

  it('reports a failed turn once, without its provider message, and never replays it', async () => {
    const host = await openHost()
    await host.open('s-fail')
    host.sim.script('s-fail', failing('INVALID_REQUEST', 'upstream said sk-not-a-real-key'))
    const rec = recorder()
    const result = await host.bridge.run('s-fail', '你好', never(), rec.emit)
    expect(result.stopReason).toBe('error')
    expect(result.text).toContain('未自动重放')
    expect(result.text).toContain('INVALID_REQUEST')
    expect(rec.of('error')).toEqual([{ reason: DESKTOP_CODES.FAILED, code: 'INVALID_REQUEST', replayed: false }])
    expect(JSON.stringify(rec.events) + result.text).not.toContain('sk-not-a-real-key')
    expect(host.sim.callsFor('s-fail')).toHaveLength(1)
  })

  it('accepts plain text only: no slash controls, control characters or oversize input', async () => {
    const host = await openHost()
    const agent = await host.open('s-text')
    // 0.2.16 raised the task text limit from 8 000 to 32 000 characters.
    for (const text of ['/model paid-cloud', '  /fast', '', '   ', 'a\u0000b', 'x'.repeat(32_001)]) {
      const result = await host.bridge.run('s-text', text, never(), () => {})
      expect(result.stopReason).toBe('refusal')
    }
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(host.sim.calls).toHaveLength(0)
  })

  it('stays security-disabled when the host surface cannot be proven', async () => {
    const bare = new Context()
    try {
      const bridge = desktopAgent(bare)
      const inspection = bridge.inspect('s-any')
      expect(inspection.available).toBe(false)
      expect(inspection.reason).toMatch(/^security-disabled: /)
      const result = await bridge.run('s-any', '你好', never(), () => {})
      expect(result.stopReason).toBe('refusal')
    } finally {
      await bare.fiber.dispose()
    }
  })

  const settlement = { kind: 'subagent-settled', form: 'notice', summary: 'ended', stopReason: 'completed' } as const
  it.each([
    ['user text matching a settlement', 'next-step', { kind: 'user' }],
    ['a relay from a direct child', 'next-step', { kind: 'agent-message', form: 'relay', senderSessionId: 'notice-child' }],
    ['a settlement from an unknown sender', 'next-step', { ...settlement, senderSessionId: 'notice-unknown' }],
    ['a settlement without a sender', 'next-step', settlement],
    ['a command the bridge did not start', 'next-step', { kind: 'tool-jobs', form: 'notice', summary: 'finished' }],
    ['a settlement from another root’s child', 'next-step', { ...settlement, senderSessionId: 'notice-foreign' }],
    ['a direct child’s settlement queued for the next turn', 'next-turn', { ...settlement, senderSessionId: 'notice-child' }],
  ] as const)('keeps an idle root busy for %s without consuming or dispatching', async (_label, target, source) => {
    const host = await openHost()
    const root = 'notice-main'
    const agent = await host.open(root)
    await host.open('notice-child', SIM, { parentSession: SessionId(root), origin: 'subagent', delegationDepth: 1 })
    if ('senderSessionId' in source && source.senderSessionId === 'notice-foreign') {
      await host.open('notice-other')
      await host.open('notice-foreign', SIM, { parentSession: SessionId('notice-other'), origin: 'subagent', delegationDepth: 1 })
    }
    expect(host.bridge.inspect(root)).toEqual({ available: true, busy: false, ...SIM })

    const text = source.kind === 'tool-jobs' ? 'background job previous-1 (build) finished' : 'Background subagent notice-child ended.'
    const message = source.kind === 'user' ? userMessage(text) : createUserMessage({
      source: source as never, content: [{ type: 'text', text }],
    })
    agent.inbox.append(target, message)
    expect(agent.status).toBe('idle')
    const seq = agent.session.seq
    expect(host.bridge.inspect(root)).toEqual({ available: false, busy: true, ...SIM, reason: DESKTOP_CODES.BUSY })
    expect(agent.inbox.nextStep).toEqual(target === 'next-step' ? [message] : [])
    expect(agent.inbox.nextTurn).toEqual(target === 'next-turn' ? [message] : [])
    expect(agent.session.seq).toBe(seq)
    expect(agent.status).toBe('idle')
    expect(host.sim.calls).toHaveLength(0)
    expect(host.paid.calls).toHaveLength(0)
  })

  it('does not treat idle passive next-step notices (approval/cwd/model) as busy, while still blocking real user steering', async () => {
    const host = await openHost()
    const agent = await host.open('s-passive-notice')

    // DSH injects passive notices into inbox.nextStep without waking the driver when the user
    // changes approval policy, working directory, or model while idle (persisted across DSH restarts).
    agent.inject(createUserMessage({
      source: { kind: 'user-approval' } as never,
      content: [{ type: 'text', text: 'The user changed the approval policy.' }],
    }))
    agent.inject(createUserMessage({
      source: { kind: 'working-directory' } as never,
      content: [{ type: 'text', text: 'Working directory changed.' }],
    }))
    agent.inject(createUserMessage({
      source: { kind: 'model-selection' } as never,
      content: [{ type: 'text', text: 'Model switched.' }],
    }))
    expect(agent.status).toBe('idle')
    expect(agent.inbox.nextStep.length).toBe(3)

    // Session is idle and has no running turn: inspect must NOT report busy!
    expect(host.bridge.inspect('s-passive-notice')).toEqual({ available: true, busy: false, ...SIM })

    // Running a bridge task consumes the passive notices without misclassifying them as owner steering.
    host.sim.script('s-passive-notice', answer('正常完成'))
    const result = await host.bridge.run('s-passive-notice', '继续执行', never(), () => {})
    expect(result).toEqual({ stopReason: 'end_turn', text: '正常完成' })
    expect(agent.inbox.nextStep).toHaveLength(0)

    // Fail closed: an actual user steering entry in nextStep (or unknown non-passive entry) still counts as busy.
    agent.inject(createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: '用户插话' }],
    }))
    expect(host.bridge.inspect('s-passive-notice')).toEqual({
      available: false, busy: true, ...SIM, reason: DESKTOP_CODES.BUSY,
    })
  })
})
