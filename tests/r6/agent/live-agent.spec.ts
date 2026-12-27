/**
 * R6 · A02 — the live execution adapter (live-agent.ts on desktop-agent.ts)
 * against the real DSH runtime and the real Smart Flash subscription adapter.
 * Every physical route counts its wire sends (after pi-ai's header step), and
 * the official and paid routes count every call: each refusal below is
 * checked against zero sends, and each allowed request against exactly one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DESKTOP_CODES, ROUTE_BLOCKED_CODE, type DesktopAgent } from '../../../src/desktop-agent.ts'
import { LIVE_CODES, liveDesktopAgent } from '../../../src/live-agent.ts'
import { subscriptionsOf } from '../../../src/live-service.ts'
import {
  GO, LIVE, OFFICIAL, OLLAMA, PAID, answer, drain, held, never, openLiveHost, recorder, toolStep, userMessage, type LiveHost,
} from './live-fixture.ts'

vi.setConfig({ testTimeout: 20_000 })

const opened: LiveHost[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map(host => host.close()))
})

async function setup(options: Parameters<typeof openLiveHost>[0] = {}) {
  const host = await openLiveHost(options)
  opened.push(host)
  let bridge: DesktopAgent | undefined
  const fiber: Fiber = host.ctx.plugin({
    name: 'harness-bridge-live(test)',
    inject: ['llm', 'sessions', 'agents'],
    apply(ctx: Context) { bridge = liveDesktopAgent(ctx, () => subscriptionsOf(ctx)) },
  })
  await fiber
  if (bridge === undefined) throw new Error('bridge did not install')
  return { host, bridge, fiber }
}

const physicalSends = (host: LiveHost) => [...host.go.wire, ...host.ollama.wire]

describe('normal live task', () => {
  it('is sent exactly once, through Smart Flash\'s own dispatch, and returns only this turn\'s public text', async () => {
    const { host, bridge } = await setup()
    const agent = await host.open('s-once')
    expect(bridge.inspect('s-once')).toEqual({ available: true, busy: false, ...LIVE })

    host.go.script('s-once', answer('第一次回答', 'HIDDEN-REASONING-1'))
    const first = recorder()
    expect(await bridge.run('s-once', '你好', never(), first.emit)).toEqual({ stopReason: 'end_turn', text: '第一次回答' })
    expect(first.text()).toBe('第一次回答')
    expect(JSON.stringify(first.events)).not.toContain('HIDDEN-REASONING-1')
    expect(host.go.sendsFor('s-once')).toEqual([{ provider: GO.provider, model: GO.model, sessionId: 's-once' }])
    expect(host.knobs.leases).toEqual([{ sessionId: 's-once', provider: GO.provider, state: 'ok' }])

    // The next task neither re-reads nor re-emits the earlier answer.
    host.go.script('s-once', answer('第二次回答'))
    const second = recorder()
    expect(await bridge.run('s-once', '再来一次', never(), second.emit)).toEqual({ stopReason: 'end_turn', text: '第二次回答' })
    expect(JSON.stringify(second.events)).not.toContain('第一次回答')
    expect(host.go.sendsFor('s-once')).toHaveLength(2)
    expect(host.paid.calls).toHaveLength(0)
    expect(host.official.calls).toHaveLength(0)
    // The bridge added exactly its two user messages and nothing else to the session's model input.
    const users = (await agent.session.readEvents()).filter(event => event.type === 'user/message')
    expect(users.map(event => JSON.stringify(event.data))).toHaveLength(2)
    expect(bridge.inspect('s-once')).toMatchObject({ available: true, busy: false })
  })

  it('takes the Low, High and Max of Smart Flash\'s menu and sends the level picked unchanged, also after a switch mid-task', async () => {
    const { host, bridge } = await setup()
    host.go.levels = ['low', 'high', 'max']
    for (const level of ['low', 'high', 'max']) {
      const id = `s-level-${level}`
      const agent = await host.open(id, { ...LIVE, reasoningEffort: level })
      expect(bridge.inspect(id)).toMatchObject({ available: true, busy: false, ...LIVE })
      expect(await bridge.run(id, '你好', never(), () => {})).toEqual({ stopReason: 'end_turn', text: 'Go 订阅回答' })
      expect(agent.model.current()).toEqual({ ...LIVE, reasoningEffort: level })
    }
    expect(host.go.efforts).toEqual(['low', 'high', 'max'])
    // The user picks another level while a task runs: its next step goes out with that level, nothing is refused.
    const agent = await host.open('s-level-switch', { ...LIVE, reasoningEffort: 'max' })
    const gate = Promise.withResolvers<void>()
    host.go.script('s-level-switch', toolStep(gate.promise))
    const pending = bridge.run('s-level-switch', '你好', never(), () => {})
    await vi.waitFor(() => expect(host.go.sendsFor('s-level-switch')).toHaveLength(1))
    agent.model.select({ ...LIVE, reasoningEffort: 'low' } as never)
    gate.resolve()
    expect(await pending).toMatchObject({ stopReason: 'end_turn' })
    expect(host.go.efforts.slice(3)).toEqual(['max', 'low'])
    expect(physicalSends(host)).toHaveLength(5)
    expect(host.paid.calls).toHaveLength(0)
  })

  it('accepts all 7 Smart Flash EFFORT_LEVELS including off, minimal, medium and xhigh', async () => {
    const { host, bridge } = await setup()
    const extra = ['off', 'minimal', 'medium', 'xhigh'] as const
    host.go.levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    for (const level of extra) {
      const id = `s-level-${level}`
      const agent = await host.open(id, { ...LIVE, reasoningEffort: level })
      expect(bridge.inspect(id)).toMatchObject({ available: true, busy: false, ...LIVE })
      expect(await bridge.run(id, '你好', never(), () => {})).toEqual({ stopReason: 'end_turn', text: 'Go 订阅回答' })
      expect(agent.model.current()).toEqual({ ...LIVE, reasoningEffort: level })
    }
    expect(host.go.efforts).toEqual([...extra])
    expect(host.paid.calls).toHaveLength(0)
  })

  it('follows the session\'s pick to the other subscription route, still once', async () => {
    const { host, bridge } = await setup()
    await host.open('s-ollama')
    subscriptionsOf(host.ctx)!.pick('s-ollama', 'ollama')
    expect(await bridge.run('s-ollama', '你好', never(), () => {})).toEqual({ stopReason: 'end_turn', text: 'Ollama 订阅回答' })
    expect(host.ollama.sendsFor('s-ollama')).toHaveLength(1)
    expect(host.go.wire).toHaveLength(0)
  })
})

describe('wrong session, unknown model, unauthorized: zero sends', () => {
  it('refuses sessions that are not live, not root or not ordinary, and never wakes or creates one', async () => {
    const { host, bridge } = await setup()
    expect(bridge.inspect('never-opened')).toMatchObject({ available: false, reason: DESKTOP_CODES.NO_SESSION })
    expect(await bridge.run('never-opened', '你好', never(), () => {})).toMatchObject({ stopReason: 'refusal' })
    expect(host.ctx.agents.get(SessionId('never-opened'))).toBeUndefined()

    await host.open('s-root')
    await host.open('s-child', LIVE, { parentSession: SessionId('s-root'), origin: 'subagent', delegationDepth: 1 })
    expect(bridge.inspect('s-child')).toMatchObject({ available: false, reason: DESKTOP_CODES.NOT_ROOT })
    expect(await bridge.run('s-child', '你好', never(), () => {})).toMatchObject({ stopReason: 'refusal' })
    await host.open('s-side', LIVE, { origin: 'side' })
    expect(bridge.inspect('s-side')).toMatchObject({ available: false, reason: DESKTOP_CODES.NOT_ORDINARY })
    await host.open('s-closed')
    await host.dispose('s-closed')
    expect(await bridge.run('s-closed', '你好', never(), () => {})).toMatchObject({ stopReason: 'refusal' })
    expect(host.sends()).toHaveLength(0)
    expect(host.knobs.leases).toHaveLength(0)
  })

  it('refuses a session on any other model, and the live model with an effort Smart Flash does not offer, before queueing anything', async () => {
    const { host, bridge } = await setup()
    for (const [id, selection] of [['s-paid', PAID], ['s-official', OFFICIAL], ['s-native-go', { provider: GO.provider, model: GO.model }]] as const) {
      const agent = await host.open(id, selection)
      expect(bridge.inspect(id)).toEqual({ available: false, busy: false, ...selection, reason: LIVE_CODES.NOT_LIVE })
      const rec = recorder()
      const result = await bridge.run(id, '你好', never(), rec.emit)
      expect(result.stopReason).toBe('refusal')
      expect(result.text).toContain(LIVE_CODES.NOT_LIVE)
      expect(rec.of('refused')).toEqual([{ reason: LIVE_CODES.NOT_LIVE, busy: false }])
      expect(agent.inbox.nextTurn).toHaveLength(0)
    }
    const effort = await host.open('s-effort', { ...LIVE, reasoningEffort: 'turbo' })
    expect(bridge.inspect('s-effort')).toMatchObject({ available: false, ...LIVE, reason: LIVE_CODES.EFFORT })
    expect(await bridge.run('s-effort', '你好', never(), () => {})).toMatchObject({ stopReason: 'refusal' })
    expect(effort.inbox.nextTurn).toHaveLength(0)
    expect(host.sends()).toHaveLength(0)
    expect(host.knobs.leases).toHaveLength(0)
  })

  it('refuses a session whose file sandbox is bypassed or cannot be read', async () => {
    const { host, bridge } = await setup()
    await host.open('s-bypass')
    host.setSandboxMode('s-bypass', 'danger-full-access')
    expect(bridge.inspect('s-bypass')).toMatchObject({ available: false, reason: LIVE_CODES.BYPASS })
    expect(await bridge.run('s-bypass', '你好', never(), () => {})).toMatchObject({ stopReason: 'refusal' })
    host.setSandboxMode('s-bypass', 'read-only')
    expect(bridge.inspect('s-bypass')).toMatchObject({ available: true })

    const bare = await setup({ sandbox: false })
    await bare.host.open('s-unconfined')
    expect(bare.bridge.inspect('s-unconfined')).toMatchObject({ available: false, reason: LIVE_CODES.PERMISSION_UNVERIFIED })
    expect(await bare.bridge.run('s-unconfined', '你好', never(), () => {})).toMatchObject({ stopReason: 'refusal' })
    expect([...host.sends(), ...bare.host.sends()]).toHaveLength(0)
  })

  it('refuses while Smart Flash is not provided, and serves once it is', async () => {
    const { host, bridge } = await setup({ flash: false })
    const agent = await host.open('s-noflash')
    expect(bridge.inspect('s-noflash')).toEqual({ available: false, busy: false, ...LIVE, reason: LIVE_CODES.UNAVAILABLE })
    const rec = recorder()
    const result = await bridge.run('s-noflash', '你好', never(), rec.emit)
    expect(result).toMatchObject({ stopReason: 'refusal' })
    expect(result.text).toContain(LIVE_CODES.UNAVAILABLE)
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(host.sends()).toHaveLength(0)

    await host.loadFlash()
    expect(bridge.inspect('s-noflash')).toMatchObject({ available: true })
    expect(await bridge.run('s-noflash', '你好', never(), () => {})).toEqual({ stopReason: 'end_turn', text: 'Go 订阅回答' })
    expect(host.go.sendsFor('s-noflash')).toHaveLength(1)
  })

  it('does not take a live route that is unregistered or names itself a simulation', async () => {
    const { host, bridge } = await setup({ flash: false })
    await host.open('s-fake')
    // Something provides the service, but no live route is registered behind it.
    const lone = host.ctx.plugin({
      name: 'service-without-route', apply(ctx: Context) {
        ctx.provide('smartFlashSubscriptions', { apiVersion: 1, view: () => ({ pick: 'auto', meters: {} }), pick() {}, owns: () => true })
      },
    })
    await lone
    expect(bridge.inspect('s-fake')).toMatchObject({ available: false, reason: LIVE_CODES.UNVERIFIED })
    // A live route whose provider names itself a simulation.
    const { LlmAdapter } = await import('@deepseek-ai/dsh-llm')
    class Impostor extends LlmAdapter {
      override providerInfo(provider: string) { return { id: provider, name: '智能订阅（模拟）' } }
      override async *stream() { yield { type: 'finish' as const, reason: { kind: 'stop' as const } } }
    }
    host.ctx.llm.registerAdapter([LIVE.provider], new Impostor())
    expect(bridge.inspect('s-fake')).toMatchObject({ available: false, reason: LIVE_CODES.UNVERIFIED })
    expect(await bridge.run('s-fake', '你好', never(), () => {})).toMatchObject({ stopReason: 'refusal' })
    expect(host.sends()).toHaveLength(0)
    await lone.dispose()
  })
})

describe('model drift and forwarding during a task', () => {
  it('stops a later step switched to a paid or native model, before it is sent', async () => {
    const { host, bridge } = await setup()
    for (const target of [PAID, { provider: GO.provider, model: GO.model }, { ...LIVE, reasoningEffort: 'turbo' }]) {
      const id = `s-drift-${target.provider}-${'reasoningEffort' in target ? 'effort' : 'plain'}`
      const agent = await host.open(id)
      const gate = Promise.withResolvers<void>()
      // The first step ends in a tool call, so the turn takes a second step of its own (no owner input).
      host.go.script(id, toolStep(gate.promise))
      const rec = recorder()
      const pending = bridge.run(id, '你好', never(), rec.emit)
      await vi.waitFor(() => expect(host.go.sendsFor(id)).toHaveLength(1))
      agent.model.select({ ...target } as never)
      gate.resolve()
      const result = await pending
      expect(result.stopReason).toBe('refusal')
      const code = 'reasoningEffort' in target ? LIVE_CODES.EFFORT : DESKTOP_CODES.ROUTE_CHANGED
      expect(result.text).toContain(code)
      // The first step was sent: the refusal says so, never "nothing was sent".
      expect(result.text).toContain('前面的步骤已发出')
      expect(result.text).not.toContain('本次未发送任何请求')
      expect(rec.of('refused')).toEqual([{ reason: code }])
      expect(host.go.sendsFor(id)).toHaveLength(1)
      await agent.whenIdle()
    }
    expect(host.paid.calls).toHaveLength(0)
    expect(host.knobs.leases.every(lease => lease.state === 'ok')).toBe(true)
  })

  it('fails every request attributed to the task that is not the live route\'s own dispatch', async () => {
    const { host, bridge } = await setup()
    await host.open('s-guard')
    await host.open('s-neighbour', PAID)
    const gate = Promise.withResolvers<void>()
    const inside: Promise<unknown>[] = []
    // From inside the live route's own physical stream: a native request with no session, and one for a child session.
    host.go.script('s-guard', held(gate.promise, '进行中', '·完成', () => {
      inside.push(drain(host.ctx.llm.stream({ provider: GO.provider, model: GO.model, messages: [] })))
      inside.push(drain(host.ctx.llm.stream({ provider: GO.provider, model: GO.model, sessionId: SessionId('s-guard-child'), messages: [] })))
    }))
    const rec = recorder()
    const pending = bridge.run('s-guard', '你好', never(), rec.emit)
    await vi.waitFor(() => expect(host.go.sendsFor('s-guard')).toHaveLength(1))
    // Started by the task, in its own turn (0.2.21: one the owner had before is not the task's).
    await host.open('s-guard-child', { provider: GO.provider, model: GO.model }, { parentSession: SessionId('s-guard'), origin: 'subagent', delegationDepth: 1 })
    // The session holds its Go lease right now.
    expect(subscriptionsOf(host.ctx)!.owns(GO.provider, GO.model, 's-guard')).toBe(true)

    const blocked = async (options: Parameters<typeof host.ctx.llm.stream>[0]) =>
      (await drain(host.ctx.llm.stream(options))).at(-1)
    const refusal = { type: 'finish', reason: { kind: 'error', failure: { code: ROUTE_BLOCKED_CODE } } }
    // Paid, official and an unknown model, for the bound session.
    expect(await blocked({ ...PAID, sessionId: SessionId('s-guard'), messages: [] })).toMatchObject(refusal)
    expect(await blocked({ ...OFFICIAL, sessionId: SessionId('s-guard'), messages: [] })).toMatchObject(refusal)
    expect(await blocked({ provider: 'no-such-route', model: 'x', sessionId: SessionId('s-guard'), messages: [] })).toMatchObject(refusal)
    // The very endpoint the session holds, asked natively: not the live route's dispatch.
    expect(await blocked({ provider: GO.provider, model: GO.model, sessionId: SessionId('s-guard'), messages: [] })).toMatchObject(refusal)
    // A child session's own native request does not ride its root's lease.
    expect(await blocked({ provider: GO.provider, model: GO.model, sessionId: SessionId('s-guard-child'), messages: [] })).toMatchObject(refusal)
    // Another session's own route is not the bridge's business.
    await drain(host.ctx.llm.stream({ ...PAID, sessionId: SessionId('s-neighbour'), messages: [] }))
    expect(host.paid.calls).toEqual([{ ...PAID, sessionId: 's-neighbour' }])

    gate.resolve()
    expect(await pending).toEqual({ stopReason: 'end_turn', text: '进行中·完成' })
    for (const chunks of await Promise.all(inside)) expect((chunks as unknown[]).at(-1)).toMatchObject(refusal)
    // Only the turn's own dispatch reached a route; every side request was reported, none ended the task.
    expect(host.go.wire).toEqual([{ provider: GO.provider, model: GO.model, sessionId: 's-guard' }])
    expect(host.official.calls).toHaveLength(0)
    expect(rec.of('refused')).toEqual([])
    expect(rec.of('progress').filter(data => (data as { phase?: string }).phase === 'blocked-request')).toHaveLength(7)

    // After settlement the guard is gone: the owner's own requests are untouched again.
    await drain(host.ctx.llm.stream({ ...PAID, sessionId: SessionId('s-guard'), messages: [] }))
    expect(host.paid.calls).toHaveLength(2)
  })

  it('refuses the step when Smart Flash does not vouch for its own dispatch, before anything reaches the wire', async () => {
    const { host, bridge } = await setup()
    const agent = await host.open('s-disowned')
    host.knobs.disown = true
    const rec = recorder()
    const result = await bridge.run('s-disowned', '你好', never(), rec.emit)
    expect(result.stopReason).toBe('refusal')
    expect(result.text).toContain(DESKTOP_CODES.ROUTE_CHANGED)
    expect(rec.of('refused')).toEqual([{ reason: DESKTOP_CODES.ROUTE_CHANGED }])
    await agent.whenIdle()
    expect(host.sends()).toHaveLength(0)
    expect(host.go.refused).toHaveLength(0)
    expect(host.knobs.leases).toEqual([{ sessionId: 's-disowned', provider: GO.provider, state: 'unsent' }])
  })

  it('lets an auxiliary (titled) request through the live route during a task, each request sent once', async () => {
    const { host, bridge } = await setup()
    await host.open('s-aux')
    const slot = Promise.withResolvers<void>()
    let first = true
    // The task's own request waits for a slot; the auxiliary request is leased at once.
    host.knobs.slot = (_id, signal) => {
      if (!first) return Promise.resolve()
      first = false
      return new Promise<void>((resolve, reject) => {
        void slot.promise.then(resolve)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    const rec = recorder()
    const pending = bridge.run('s-aux', '你好', never(), rec.emit)
    await vi.waitFor(() => expect(first).toBe(false))
    const title = await drain(host.ctx.llm.stream({
      ...LIVE, sessionId: SessionId('s-aux'), purpose: 'title' as never, messages: [{ role: 'user', content: [{ type: 'text', text: '起个标题' }] }],
    }))
    expect(title.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    slot.resolve()
    expect(await pending).toEqual({ stopReason: 'end_turn', text: 'Go 订阅回答' })
    expect(host.go.sendsFor('s-aux')).toEqual([
      { provider: GO.provider, model: GO.model, sessionId: 's-aux', purpose: 'title' },
      { provider: GO.provider, model: GO.model, sessionId: 's-aux' },
    ])
    expect(rec.of('progress').some(data => (data as { phase?: string }).phase === 'blocked-request')).toBe(false)
  })

  it('lets an auxiliary request land on Ollama while the main task runs on Go, keeping owns() lanes strict', async () => {
    const { host, bridge } = await setup()
    await host.open('s-cross')
    const goHold = Promise.withResolvers<void>()
    const ollamaHold = Promise.withResolvers<void>()
    host.go.script('s-cross', held(goHold.promise, 'Go 主回答'))
    host.ollama.script('s-cross', held(ollamaHold.promise, 'Ollama 标题'))
    const svc = subscriptionsOf(host.ctx)!
    const rec = recorder()
    const pending = bridge.run('s-cross', '你好', never(), rec.emit)
    await vi.waitFor(() => expect(host.go.sendsFor('s-cross')).toHaveLength(1))

    svc.pick('s-cross', 'ollama')
    const titlePromise = drain(host.ctx.llm.stream({
      ...LIVE, sessionId: SessionId('s-cross'), purpose: 'title' as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: '起个标题' }] }],
    }))
    await vi.waitFor(() => expect(host.ollama.sendsFor('s-cross')).toHaveLength(1))

    expect(svc.owns(GO.provider, GO.model, 's-cross')).toBe(true)
    expect(svc.owns(OLLAMA.provider, OLLAMA.model, 's-cross')).toBe(false)
    expect(svc.owns(OLLAMA.provider, OLLAMA.model, 's-cross', 'title')).toBe(true)
    expect(svc.owns(GO.provider, GO.model, 's-cross', 'title')).toBe(false)
    expect(svc.owns(OLLAMA.provider, OLLAMA.model, 's-cross', 'other')).toBe(false)

    ollamaHold.resolve()
    const title = await titlePromise
    expect(title.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    goHold.resolve()
    expect(await pending).toEqual({ stopReason: 'end_turn', text: 'Go 主回答·完成' })
    expect(host.go.sendsFor('s-cross')).toEqual([{ provider: GO.provider, model: GO.model, sessionId: 's-cross' }])
    expect(host.ollama.sendsFor('s-cross')).toEqual([{ provider: OLLAMA.provider, model: OLLAMA.model, sessionId: 's-cross', purpose: 'title' }])
    expect(rec.of('progress').some(data => (data as { phase?: string }).phase === 'blocked-request')).toBe(false)
  })

  it('blocks forged purpose without a lease, paid providers with purpose, and legacy Flash cross-route aux without failing the main task', async () => {
    const { host, bridge } = await setup()
    await host.open('s-forge')
    const goHold = Promise.withResolvers<void>()
    host.go.script('s-forge', held(goHold.promise, 'Go 主回答'))
    const svc = subscriptionsOf(host.ctx)!
    const rec = recorder()
    const pending = bridge.run('s-forge', '你好', never(), rec.emit)
    await vi.waitFor(() => expect(host.go.sendsFor('s-forge')).toHaveLength(1))

    // Forged purpose directly on Ollama with no lease -> blocked.
    const forgedOllama = await drain(host.ctx.llm.stream({
      provider: OLLAMA.provider, model: OLLAMA.model, sessionId: SessionId('s-forge'), purpose: 'title' as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: '伪造标题' }] }],
    }))
    expect(forgedOllama.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: ROUTE_BLOCKED_CODE } } })

    // Forged purpose on paid official provider -> blocked.
    const forgedPaid = await drain(host.ctx.llm.stream({
      provider: PAID.provider, model: PAID.model, sessionId: SessionId('s-forge'), purpose: 'title' as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: '按量付费' }] }],
    }))
    expect(forgedPaid.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: ROUTE_BLOCKED_CODE } } })

    // Legacy Flash ignores the 4th purpose arg -> cross-route auxiliary is still refused, never admits more.
    host.knobs.ignoreOwnsPurpose = true
    svc.pick('s-forge', 'ollama')
    const legacyCross = await drain(host.ctx.llm.stream({
      ...LIVE, sessionId: SessionId('s-forge'), purpose: 'title' as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: '旧版跨线标题' }] }],
    }))
    expect(legacyCross.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: ROUTE_BLOCKED_CODE } } })
    expect(host.ollama.sendsFor('s-forge')).toHaveLength(0)
    expect(host.paid.calls).toHaveLength(0)

    // None of the blocked auxiliary calls poison the main task's settlement.
    goHold.resolve()
    expect(await pending).toEqual({ stopReason: 'end_turn', text: 'Go 主回答·完成' })
  })

  it('prevents a main turn inner dispatch from spoofing purpose to borrow an active auxiliary lease', async () => {
    const { host, bridge } = await setup()
    await host.open('s-spoof')
    const ollamaHold = Promise.withResolvers<void>()
    host.ollama.script('s-spoof', held(ollamaHold.promise, 'Ollama 标题'))
    const svc = subscriptionsOf(host.ctx)!
    svc.pick('s-spoof', 'ollama')
    const titlePromise = drain(host.ctx.llm.stream({
      ...LIVE, sessionId: SessionId('s-spoof'), purpose: 'title' as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: '真标题' }] }],
    }))
    await vi.waitFor(() => expect(host.ollama.sendsFor('s-spoof')).toHaveLength(1))

    // Hijack the main LIVE stream (inside Bridge's outermost guard, before Flash's adapter)
    // to try dispatching directly to Ollama with forged purpose='title' from inside the
    // admitted async generator while that auxiliary lease is genuinely pending.
    const disposeSpoof = host.ctx.on('llm/stream', (options, next) => {
      if (options.provider === LIVE.provider && options.purpose === undefined && String(options.sessionId) === 's-spoof') {
        return (async function* () {
          yield* host.ctx.llm.stream({
            ...options, provider: OLLAMA.provider, model: OLLAMA.model, purpose: 'title' as never,
          })
        })()
      }
      return next()
    }, { prepend: true })
    try {
      const rec = recorder()
      const result = await bridge.run('s-spoof', '你好', never(), rec.emit)
      expect(result.stopReason).toBe('refusal')
      expect(result.text).toContain(DESKTOP_CODES.ROUTE_CHANGED)
      expect(host.ollama.sendsFor('s-spoof')).toHaveLength(1)
    } finally {
      disposeSpoof()
      ollamaHold.resolve()
      await titlePromise
    }
  })
})

describe('cancellation and waiting', () => {
  it('cancels a task waiting for a Smart Flash slot: nothing is leased or sent, and the session is free again', async () => {
    const { host, bridge } = await setup()
    const agent = await host.open('s-wait')
    let waiting = false
    host.knobs.slot = (_id, signal) => new Promise<void>((_resolve, reject) => {
      waiting = true
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const controller = new AbortController()
    const rec = recorder()
    const pending = bridge.run('s-wait', '你好', controller.signal, rec.emit)
    await vi.waitFor(() => expect(waiting).toBe(true))
    // Control stays synchronous and accurate while the task waits.
    expect(bridge.inspect('s-wait')).toMatchObject({ available: false, busy: true, reason: DESKTOP_CODES.BUSY })
    controller.abort()
    expect(await pending).toMatchObject({ stopReason: 'cancelled' })
    await agent.whenIdle()
    expect(host.knobs.leases).toHaveLength(0)
    expect(host.sends()).toHaveLength(0)
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(bridge.inspect('s-wait')).toMatchObject({ available: true })
  })

  it('cancels an in-flight task without a second send, and leaves the owner\'s queued turn in place', async () => {
    const { host, bridge } = await setup()
    const agent = await host.open('s-cancel')
    const never_ = Promise.withResolvers<void>()
    host.go.script('s-cancel', held(never_.promise, '只说了一半'))
    const controller = new AbortController()
    const pending = bridge.run('s-cancel', '桥任务', controller.signal, () => {})
    await vi.waitFor(() => expect(host.go.sendsFor('s-cancel')).toHaveLength(1))
    agent.followup(userMessage('用户自己的下一轮'))
    controller.abort()
    expect((await pending).stopReason).toBe('cancelled')
    await agent.whenIdle()
    expect(agent.inbox.nextTurn.map(entry => JSON.stringify(entry.content))).toEqual([JSON.stringify([{ type: 'text', text: '用户自己的下一轮' }])])
    expect(host.go.sendsFor('s-cancel')).toHaveLength(1)
    expect(host.knobs.leases).toEqual([{ sessionId: 's-cancel', provider: GO.provider, state: 'cancelled' }])
  })
})

describe('Smart Flash unloaded or restarted during a task', () => {
  it('ends an in-flight task with subscription-unavailable, sends nothing more, and serves again after a reload', async () => {
    const { host, bridge } = await setup()
    await host.open('s-unload')
    const gate = Promise.withResolvers<void>()
    host.go.script('s-unload', held(gate.promise, '半截'))
    const rec = recorder()
    const pending = bridge.run('s-unload', '你好', never(), rec.emit)
    await vi.waitFor(() => expect(host.go.sendsFor('s-unload')).toHaveLength(1))
    await host.unloadFlash()
    const result = await pending
    expect(result.stopReason).toBe('error')
    expect(result.text).toContain('SUBSCRIPTION_UNAVAILABLE')
    expect(result.text).not.toContain('半截')
    expect(rec.of('error')).toEqual([{ reason: DESKTOP_CODES.FAILED, code: 'SUBSCRIPTION_UNAVAILABLE', replayed: false }])
    expect(bridge.inspect('s-unload')).toMatchObject({ available: false, reason: LIVE_CODES.UNAVAILABLE })
    gate.resolve()
    expect(host.go.sendsFor('s-unload')).toHaveLength(1)

    await host.loadFlash()
    expect(bridge.inspect('s-unload')).toMatchObject({ available: true })
    expect(await bridge.run('s-unload', '再试一次', never(), () => {})).toEqual({ stopReason: 'end_turn', text: 'Go 订阅回答' })
    expect(host.go.sendsFor('s-unload')).toHaveLength(2)
  })

  it('stops a task whose Smart Flash provision was restarted between steps: the next step is refused, not re-routed', async () => {
    const { host, bridge } = await setup()
    const agent = await host.open('s-reload')
    const gate = Promise.withResolvers<void>()
    host.go.script('s-reload', toolStep(gate.promise))
    const rec = recorder()
    const pending = bridge.run('s-reload', '你好', never(), rec.emit)
    await vi.waitFor(() => expect(host.go.sendsFor('s-reload')).toHaveLength(1))
    // Restart Smart Flash between the first step and the second, which the tool call asks for.
    const restart = host.ctx.on('agent/pre-step', async (payload, next) => {
      if (payload.agent === agent && payload.step === 2) {
        await host.unloadFlash()
        await host.loadFlash()
      }
      return next()
    }, { prepend: true })
    gate.resolve()
    const result = await pending
    restart()
    expect(result.stopReason).toBe('refusal')
    expect(result.text).toContain(LIVE_CODES.RELOADED)
    expect(rec.of('refused')).toEqual([{ reason: LIVE_CODES.RELOADED }])
    expect(host.go.sendsFor('s-reload')).toHaveLength(1)
    await agent.whenIdle()
    // A new task is bound to the new provision.
    expect(bridge.inspect('s-reload')).toMatchObject({ available: true })
    expect(await bridge.run('s-reload', '新任务', never(), () => {})).toMatchObject({ stopReason: 'end_turn' })
    expect(host.go.sendsFor('s-reload')).toHaveLength(2)
  })
})

describe('the bridge unloaded during a task', () => {
  it('cancels its own turn, settles the task once, and sends nothing more', async () => {
    const { host, bridge, fiber } = await setup()
    const agent = await host.open('s-bye')
    const gate = Promise.withResolvers<void>()
    host.go.script('s-bye', held(gate.promise, '半截'))
    const rec = recorder()
    const pending = bridge.run('s-bye', '你好', never(), rec.emit)
    await vi.waitFor(() => expect(host.go.sendsFor('s-bye')).toHaveLength(1))
    await fiber.dispose()
    const result = await pending
    expect(result).toMatchObject({ stopReason: 'error' })
    expect(result.text).toContain('BRIDGE_UNLOADED')
    expect(rec.of('progress').filter(data => (data as { phase?: string }).phase === 'finished')).toHaveLength(1)
    await agent.whenIdle()
    expect(host.go.sendsFor('s-bye')).toHaveLength(1)
    expect(host.knobs.leases).toEqual([{ sessionId: 's-bye', provider: GO.provider, state: 'cancelled' }])
    // An unloaded entry takes nothing new.
    expect(await bridge.run('s-bye', '还在吗', never(), () => {})).toMatchObject({ stopReason: 'refusal' })
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(host.go.sendsFor('s-bye')).toHaveLength(1)
    gate.resolve()
  })
})

describe('other routes the owner uses', () => {
  it('leaves the owner\'s own requests and other sessions untouched before, during and after a task', async () => {
    const { host, bridge } = await setup()
    await host.open('s-mine')
    await host.open('s-other')
    await drain(host.ctx.llm.stream({ ...PAID, sessionId: SessionId('s-mine'), messages: [] }))
    const gate = Promise.withResolvers<void>()
    host.go.script('s-mine', held(gate.promise))
    host.ollama.script('s-other', answer('另一会话的订阅回答'))
    subscriptionsOf(host.ctx)!.pick('s-other', 'ollama')
    const pending = bridge.run('s-mine', '你好', never(), () => {})
    await vi.waitFor(() => expect(host.go.sendsFor('s-mine')).toHaveLength(1))
    // Another session's own live request goes through Smart Flash as usual.
    const other = await drain(host.ctx.llm.stream({ ...LIVE, sessionId: SessionId('s-other'), messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] }))
    expect(other.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(host.ollama.sendsFor('s-other')).toHaveLength(1)
    gate.resolve()
    await pending
    await drain(host.ctx.llm.stream({ ...PAID, sessionId: SessionId('s-mine'), messages: [] }))
    expect(host.paid.calls.map(call => call.sessionId)).toEqual(['s-mine', 's-mine'])
    expect(host.ollama.wire.concat(host.go.wire).map(send => send.sessionId).sort()).toEqual(['s-mine', 's-other'])
    expect(physicalSends(host)).toHaveLength(2)
    void OLLAMA
  })
})
