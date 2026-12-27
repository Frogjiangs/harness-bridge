import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SMART_ROUTE_VALUE, startAcpRuntime, type AcpRuntimeOptions } from '../src/acp-runtime.ts'
import { memoryTransport, RpcPeer } from './acp-host-rpc.ts'

type Json = Record<string, any>
const INIT = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }
const say = (text: string) => [{ type: 'text' as const, text }]

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined)
})

async function dirs(): Promise<{ workspace: string; stateDir: string }> {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'hb-acp-ws-')))
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'hb-acp-state-')))
  cleanups.push(() => rm(workspace, { recursive: true, force: true }), () => rm(stateDir, { recursive: true, force: true }))
  return { workspace, stateDir }
}

async function boot(workspace: string, stateDir: string, extra: Partial<AcpRuntimeOptions> = {}) {
  const { client, agent } = memoryTransport()
  const runtime = await startAcpRuntime({ workspace, stateDir, transport: agent, ...extra })
  const peer = new RpcPeer(client)
  const stop = async (): Promise<void> => {
    await peer.close()
    await runtime.ended
    await runtime.close()
  }
  cleanups.push(stop)
  return { runtime, peer, stop }
}

describe('acp-host runtime over the published dsh-acp server', () => {
  it('opens a session and answers a prompt with simulated smart-flash text', async () => {
    const { workspace, stateDir } = await dirs()
    const { peer, runtime } = await boot(workspace, stateDir)
    const init = await peer.request<Json>('initialize', INIT)
    expect(init.protocolVersion).toBe(1)
    expect(init.agentInfo.name).toBe('deepseek-harness-acp')
    expect(init.agentCapabilities.sessionCapabilities).toMatchObject({ close: {}, list: {}, resume: {} })
    expect(init.agentCapabilities.mcpCapabilities).toEqual({ http: false, sse: false })
    expect(init._meta['harness-bridge']).toMatchObject({ simulated: true, route: 'smart-flash/flash-1214' })

    const created = await peer.request<Json>('session/new', { cwd: workspace, mcpServers: [] })
    expect(typeof created.sessionId).toBe('string')
    const model = (created.configOptions as Json[]).find(option => option.id === 'model')
    expect(model?.currentValue).toBe(SMART_ROUTE_VALUE)

    const result = await peer.request<Json>('session/prompt', { sessionId: created.sessionId, prompt: say('hello bridge') })
    expect(result.stopReason).toBe('end_turn')
    expect(peer.text(created.sessionId)).toContain('隔离模拟')
    expect(peer.text(created.sessionId)).toContain('未向外部服务发送消息')
    // The simulation's session key is the ACP sessionId itself (what the route sidecar addresses).
    const router = runtime.studio.lookup(created.sessionId)
    expect(router).toBeDefined()
    expect(router!.view().log.map(attempt => [attempt.route, attempt.state])).toEqual([['go', 'ok']])
  })

  it('pins the workspace, the route and the MCP surface before the official server sees a request', async () => {
    const { workspace, stateDir } = await dirs()
    const { peer } = await boot(workspace, stateDir)
    await peer.request('initialize', INIT)

    await expect(peer.request('session/new', { cwd: stateDir, mcpServers: [] }))
      .rejects.toMatchObject({ error: { code: -32602 } })
    await expect(peer.request('session/new', { cwd: 'relative/dir', mcpServers: [] }))
      .rejects.toMatchObject({ error: { code: -32602 } })
    await expect(peer.request('session/new', { cwd: workspace, mcpServers: [], additionalDirectories: [stateDir] }))
      .rejects.toMatchObject({ error: { code: -32602 } })
    await expect(peer.request('session/list', { cwd: stateDir }))
      .rejects.toMatchObject({ error: { code: -32602 } })
    for (const method of ['session/load', 'session/fork', 'providers/set', 'logout', '_custom/exec']) {
      await expect(peer.request(method, { cwd: workspace, sessionId: 'x' }))
        .rejects.toMatchObject({ error: { code: -32601 } })
    }

    // Client MCP declarations are never mounted or spawned: the server receives an empty list.
    const stripped = await peer.request<Json>('session/new', {
      cwd: workspace,
      mcpServers: [{ name: 'probe', command: process.execPath, args: ['-e', 'process.exit(3)'], env: [] }],
    })
    expect(stripped._meta['harness-bridge/ignoredMcpServers']).toBe(1)

    await expect(peer.request('session/set_config_option', {
      sessionId: stripped.sessionId, configId: 'model', value: JSON.stringify(['sf-mock-official', 'deepseek-flash']),
    })).rejects.toMatchObject({ error: { code: -32602 } })
    const kept = await peer.request<Json>('session/set_config_option', {
      sessionId: stripped.sessionId, configId: 'model', value: SMART_ROUTE_VALUE,
    })
    expect((kept.configOptions as Json[]).find(option => option.id === 'model')?.currentValue).toBe(SMART_ROUTE_VALUE)

    const answered = await peer.request<Json>('session/prompt', { sessionId: stripped.sessionId, prompt: say('still simulated') })
    expect(answered.stopReason).toBe('end_turn')
  })

  it('rejects client MCP servers outright under the reject policy', async () => {
    const { workspace, stateDir } = await dirs()
    const { peer } = await boot(workspace, stateDir, { mcp: 'reject' })
    await peer.request('initialize', INIT)
    await expect(peer.request('session/new', {
      cwd: workspace, mcpServers: [{ type: 'http', name: 'remote', url: 'https://example.invalid/mcp', headers: [] }],
    })).rejects.toMatchObject({ error: { code: -32602 } })
  })

  it('persists sessions in HB_STATE_DIR: list after close, resume after restart, prompt again', async () => {
    const { workspace, stateDir } = await dirs()
    const first = await boot(workspace, stateDir)
    await first.peer.request('initialize', INIT)
    const { sessionId } = await first.peer.request<Json>('session/new', { cwd: workspace, mcpServers: [] })
    expect((await first.peer.request<Json>('session/prompt', { sessionId, prompt: say('first') })).stopReason).toBe('end_turn')
    await first.peer.request('session/close', { sessionId })
    const listed = await first.peer.request<Json>('session/list', {})
    expect(listed.sessions).toEqual([{ sessionId, cwd: workspace }])
    await first.stop()

    const files = await readdir(join(stateDir, 'sessions'), { recursive: true })
    expect(files.some(file => String(file).endsWith('.jsonl'))).toBe(true)
    expect(await readdir(workspace)).toEqual([])

    const second = await boot(workspace, stateDir)
    await second.peer.request('initialize', INIT)
    const relisted = await second.peer.request<Json>('session/list', { cwd: workspace })
    expect((relisted.sessions as Json[]).map(entry => entry.sessionId)).toEqual([sessionId])
    const resumed = await second.peer.request<Json>('session/resume', { sessionId, cwd: workspace, mcpServers: [] })
    expect((resumed.configOptions as Json[]).find(option => option.id === 'model')?.currentValue).toBe(SMART_ROUTE_VALUE)
    expect((await second.peer.request<Json>('session/prompt', { sessionId, prompt: say('second') })).stopReason).toBe('end_turn')
    expect(second.peer.text(sessionId)).toContain('隔离模拟')
    // Active sessions are not offered for resume twice.
    await expect(second.peer.request('session/resume', { sessionId, cwd: workspace, mcpServers: [] }))
      .rejects.toMatchObject({ error: { code: -32602 } })
  })

  it('cancels a running turn with stopReason cancelled and keeps the session usable', async () => {
    const { workspace, stateDir } = await dirs()
    let hold = true
    const entered = Promise.withResolvers<void>()
    const { peer } = await boot(workspace, stateDir, {
      install: (ctx: Context) => {
        // Test-only latch: park the first model step until the client cancels it.
        ctx.on('agent/pre-step', async ({ signal }, next) => {
          if (!hold) return next()
          entered.resolve()
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve()
            else signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return { kind: 'reject' }
        })
      },
    })
    await peer.request('initialize', INIT)
    const { sessionId } = await peer.request<Json>('session/new', { cwd: workspace, mcpServers: [] })
    const pending = peer.request<Json>('session/prompt', { sessionId, prompt: say('long task') })
    await entered.promise
    await peer.notify('session/cancel', { sessionId })
    expect((await pending).stopReason).toBe('cancelled')

    hold = false
    const after = await peer.request<Json>('session/prompt', { sessionId, prompt: say('after cancel') })
    expect(after.stopReason).toBe('end_turn')
    expect(peer.text(sessionId)).toContain('隔离模拟')
  })

  it.each([['blocked', 'refusal'], ['aborted', 'cancelled']] as const)(
    'returns the actual %s ending after partial text, without affecting other prompts', async (kind, stopReason) => {
      const { workspace, stateDir } = await dirs()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let interrupted: string | undefined
      let steered = false
      let terminal: string | undefined
      const { peer, runtime } = await boot(workspace, stateDir, {
        install(ctx) {
          ctx.on('agent/turn-stopping', ({ agent }) => {
            if (agent.id !== interrupted || steered) return
            steered = true
            agent.steer(createUserMessage({ content: say('continue the same turn'), source: { kind: 'user' } }))
          })
          ctx.on('agent/pre-step', async ({ agent, step }, next) => {
            if (agent.id !== interrupted || step !== 2) return next()
            entered.resolve()
            await release.promise
            if (kind === 'aborted') agent.cancel({ kind: 'hook', reason: 'test interrupted step two' })
            return { kind: 'reject' }
          })
          ctx.on('session/event', (session, event) => {
            if (session.id === interrupted && event.type === 'turn/end') terminal = event.data.reason.kind
          })
        },
      })
      cleanups.push(async () => { release.resolve() })
      await peer.request('initialize', INIT)
      const a = await peer.request<{ sessionId: string }>('session/new', { cwd: workspace, mcpServers: [] })
      const b = await peer.request<{ sessionId: string }>('session/new', { cwd: workspace, mcpServers: [] })
      interrupted = a.sessionId
      const prompt = (id: string, text: string) => peer.request('session/prompt', { sessionId: id, prompt: say(text) })
      const first = prompt(a.sessionId, 'show text before step two')
      try {
        await entered.promise
        await expect(prompt(a.sessionId, 'never admitted')).rejects.toMatchObject({ error: { code: -32602 } })
        await expect(prompt(b.sessionId, 'another session')).resolves.toMatchObject({ stopReason: 'end_turn' })
      } finally {
        release.resolve()
      }
      const result = await first
      expect(terminal).toBe(kind)
      expect(result).toMatchObject({ stopReason })
      expect(peer.text(a.sessionId)).toContain('隔离模拟')
      expect(runtime.studio.lookup(a.sessionId)?.view().log.map(attempt => attempt.state)).toEqual(['ok'])

      interrupted = undefined
      await expect(prompt(a.sessionId, 'next request in the same session')).resolves.toMatchObject({ stopReason: 'end_turn' })
    },
  )

  it('does not attribute an earlier non-ACP turn ending to a queued ACP prompt', async () => {
    const { workspace, stateDir } = await dirs()
    const prior = createUserMessage({ content: say('older work'), source: { kind: 'user' } })
    const entered = Promise.withResolvers<void>()
    const admitted = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const endings: string[] = []
    const { peer, runtime } = await boot(workspace, stateDir, {
      install(ctx) {
        ctx.on('agent/turn-stopping', async ({ turn }) => {
          if (turn !== 1) return
          entered.resolve()
          await release.promise
        })
        ctx.on('agent/inbox/inserted', ({ message }) => {
          if (message.id !== prior.id) admitted.resolve()
        })
        ctx.on('session/event', (_, event) => {
          if (event.type === 'turn/end') endings.push(event.data.reason.kind)
        })
      },
    })
    cleanups.push(async () => { release.resolve() })
    await peer.request('initialize', INIT)
    const { sessionId } = await peer.request<{ sessionId: SessionId }>('session/new', { cwd: workspace, mcpServers: [] })
    const agent = runtime.ctx.agents.get(sessionId)!
    agent.followup(prior)
    await entered.promise
    // Queue the wire request while the older aborted turn still owns the driver.
    agent.cancel({ kind: 'hook', reason: 'retire the older turn' }, { keepInbox: true })
    const pending = peer.request('session/prompt', { sessionId, prompt: say('queued ACP work') })
    try { await admitted.promise } finally { release.resolve() }
    await expect(pending).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(endings).toEqual(['aborted', 'completed'])
    expect(peer.text(sessionId)).toContain('隔离模拟')
  })
})
