import { Context } from '@deepseek-ai/cordis'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { apply as installHostConnection, type HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { SessionId, SessionLogOffset, type SessionHeader } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PACKAGE } from '../src/protocol.ts'
import {
  bridgeInvocation, bridgePackage, parseAction, parseView, request, type BridgeView, type PanelAction,
} from '../src/client/remote.ts'
import { registerRemote } from '../src/desktop-remote.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'share-viewer': {
      readonly kind: 'share-viewer'
      readonly shareId: string
      readonly actor: { providerId: string; tenantId: string; subjectId: string }
    }
  }
}

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

class MemoryData extends SessionDataService {
  protected override async createData(header: SessionHeader): Promise<ArraySessionData> {
    return new ArraySessionData({ header, inheritedEventCount: SessionLogOffset(0), events: [] }, this)
  }

  override async open(): Promise<never> {
    throw new Error('this fixture has no persisted sessions')
  }
}

function viewOf(sessionId: string, enabled: boolean, alias: string): BridgeView {
  return {
    sessionId, available: true, busy: false, model: 'flash-1214', provider: 'smart-flash',
    enabled, alias, connected: false, allowSend: false, jobs: [],
  }
}

async function fixture(options: { hostname?: string; bindHost?: string; trustedHosts?: string[] } = {}) {
  const host = new Context()
  contexts.push(host)
  if (options.bindHost !== undefined) {
    // Configuration facts of an HTTP deployment; no network listener is started.
    host.provide('webServer')
    host.set('webServer', {
      host: options.bindHost, protocol: 'http:', register: () => () => {}, registerUpgrade: () => () => {},
    })
  }
  await host.plugin(TypertRegistry)
  await host.plugin((ctx: Context) => installHostConnection(ctx, {
    trustedHosts: options.trustedHosts ?? [],
    maxRequestBodyBytes: 1024 * 1024,
  }))
  await host.plugin(RemoteAccess)
  await host.plugin(TypertGateway)
  await host.plugin(SessionStore)
  await host.plugin(MemoryData)

  const connection: HostConnectionHandle | undefined = host.get('connection')
  if (connection === undefined) throw new Error('host connection did not start')
  let peer = options.bindHost === undefined ? connection.browserPeer : connection.createPeer({ principal: { kind: 'owner' } })
  const bridge = connection.createSharedFetchHandler('/api')
  const send = vi.fn(async (input: URL | string, init: RequestInit) => {
    return bridge.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), peer)
  })

  // A stand-in for the business layer: per-session enable/alias state.
  const states = new Map<string, { enabled: boolean; alias: string }>()
  const handle = vi.fn(async (sessionId: string, command: unknown): Promise<unknown> => {
    const action = command as PanelAction
    const state = states.get(sessionId) ?? { enabled: false, alias: '' }
    if (action.kind === 'enable') states.set(sessionId, { enabled: true, alias: action.alias })
    if (action.kind === 'disable') states.set(sessionId, { enabled: false, alias: '' })
    const next = states.get(sessionId) ?? state
    return viewOf(sessionId, next.enabled, next.alias)
  })
  const plugin = host.plugin({
    inject: ['typert', 'typertGateway', 'connection', 'sessions'],
    apply(ctx: Context) { registerRemote(ctx, handle) },
  })
  await plugin

  const clientRoot = new Context()
  contexts.push(clientRoot)
  await clientRoot.plugin(TypertRegistry)
  await clientRoot.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none',
    location: { hostname: options.hostname ?? '127.0.0.1' },
    transport: { fetch: send, openStream: async function* () {} },
  }))
  await clientRoot.plugin(clientGateway)
  const panel = clientRoot.plugin({ inject: ['remote'], apply() {} })
  await panel
  const client = panel.ctx

  const open = async (key: string) => {
    const data = await host.sessionData.create(SessionId(key))
    const session = host.sessions.prepare(data, { mode: 'create' })
    const close = host.sessions.enter(session)
    host.sessions.announce(session)
    host.effect(() => close, 'fixture session')
    return close
  }
  return {
    host, client, connection, handle, plugin, open, send,
    setPeer: (next: typeof peer) => { peer = next },
  }
}

describe('Harness Bridge session panel over DSH Typert', () => {
  it('uses its own package and namespace, apart from the Smart Flash simulation', () => {
    expect(bridgePackage).toBe(PACKAGE)
    expect(bridgePackage).toBe('@personal/harness-bridge')
    expect(bridgeInvocation).toMatchObject({
      id: '@personal/harness-bridge#harnessBridge/request', service: 'harnessBridge', namespace: 'harnessBridge',
    })
  })

  it('reads two live sessions, enables one, and reads it back from the host', async () => {
    const f = await fixture({ bindHost: '127.0.0.1' })
    await f.open('alpha')
    await f.open('beta')
    const read = { kind: 'read' }
    await expect(Promise.all([request(f.client, 'alpha', read), request(f.client, 'beta', read)])).resolves.toEqual([
      viewOf('alpha', false, ''), viewOf('beta', false, ''),
    ])
    const enable = { kind: 'enable', alias: 'desk' }
    await expect(request(f.client, 'alpha', enable)).resolves.toEqual(viewOf('alpha', true, 'desk'))
    await expect(request(f.client, 'alpha', read)).resolves.toEqual(viewOf('alpha', true, 'desk'))
    await expect(request(f.client, 'beta', read)).resolves.toEqual(viewOf('beta', false, ''))
    expect(f.handle).toHaveBeenCalledWith('alpha', enable)
    await expect(request(f.client, 'alpha', { kind: 'disable' })).resolves.toEqual(viewOf('alpha', false, ''))
  })

  it('hands the host handler exactly one PanelAction, rebuilt from known fields', async () => {
    const f = await fixture()
    await f.open('alpha')
    await request(f.client, 'alpha', { kind: 'pair', id: 'p1', accept: true, allowSend: false, profile: 'x' })
    await request(f.client, 'alpha', { kind: 'cancel', id: 'job-1', url: 'http://evil.invalid' })
    expect(f.handle.mock.calls).toEqual([
      ['alpha', { kind: 'pair', id: 'p1', accept: true, allowSend: false }],
      ['alpha', { kind: 'cancel', id: 'job-1' }],
    ])
    // A caller bypassing the client helper is held to the same vocabulary at the Host.
    await expect(f.host.typertGateway.invoke({
      namespace: 'harnessBridge', method: 'request',
      args: { sessionId: 'alpha', command: { kind: 'pair', id: 'p1', accept: 'yes', allowSend: false } },
      peer: f.connection.browserPeer,
    })).rejects.toMatchObject({ code: 'gateway/input-invalid' })
    await expect(f.host.typertGateway.invoke({
      namespace: 'harnessBridge', method: 'request',
      args: { sessionId: 'alpha', command: { kind: 'submit', text: 'rm -rf' } },
      peer: f.connection.browserPeer,
    })).rejects.toMatchObject({ code: 'gateway/input-invalid' })
    expect(f.handle).toHaveBeenCalledTimes(2)
  })

  it('refuses absent and detached sessions without waking or mutating them', async () => {
    const f = await fixture()
    const close = await f.open('alpha')
    close()
    await expect(request(f.client, 'alpha', { kind: 'enable', alias: 'desk' }))
      .rejects.toMatchObject({ code: 'harness-bridge/session-unavailable' })
    await expect(request(f.client, 'unknown', { kind: 'read' }))
      .rejects.toMatchObject({ code: 'harness-bridge/session-unavailable' })
    expect(f.handle).not.toHaveBeenCalled()
  })

  it('refuses anonymous admission and LiveShare even if a policy allows its action', async () => {
    const f = await fixture()
    await f.open('alpha')
    expect(f.connection.admit({ url: 'http://127.0.0.1/api/', headers: new Headers({ host: '127.0.0.1' }) }))
      .toEqual({ rejection: 401 })
    f.host.remoteAccess.registerPolicy('share-viewer', {
      bindings: () => [{
        resource: { kind: 'global' },
        role: { name: 'fixture', resource: 'global', actions: ['harnessBridge/request'] },
      }],
    })
    f.setPeer(f.connection.createPeer({ principal: {
      kind: 'share-viewer', shareId: 'fixture', actor: { providerId: 'test', tenantId: 'test', subjectId: 'test' },
    } }))
    await expect(request(f.client, 'alpha', { kind: 'enable', alias: 'desk' }))
      .rejects.toMatchObject({ code: 'harness-bridge/local-owner-required' })
    expect(f.handle).not.toHaveBeenCalled()
  })

  it.each([
    { bindHost: '192.168.7.10' },
    { bindHost: '0.0.0.0' },
    { bindHost: '127.0.0.1', trustedHosts: ['fixture.invalid'] },
  ])('refuses owner requests when the host accepts remote connections (%j)', async (options) => {
    const f = await fixture(options)
    await f.open('alpha')
    await expect(request(f.client, 'alpha', { kind: 'read' }))
      .rejects.toMatchObject({ code: 'harness-bridge/local-owner-required' })
    expect(f.handle).not.toHaveBeenCalled()
  })

  it('does not send actions from a remote browser authority', async () => {
    const f = await fixture({ hostname: 'fixture.invalid' })
    await expect(request(f.client, 'alpha', { kind: 'read' })).rejects.toThrow('local DSH connection')
    expect(f.send).not.toHaveBeenCalled()
  })

  it('validates wire arguments and views and withdraws its endpoint on unload', async () => {
    const f = await fixture()
    await f.open('alpha')
    await f.open('beta')
    await expect(request(f.client, ' alpha ', { kind: 'read' })).rejects.toThrow('valid sessionId')
    await expect(request(f.client, 'alpha', {})).rejects.toThrow('known panel action')
    await expect(request(f.client, 'alpha', { kind: 'enable' })).rejects.toThrow('alias')
    await expect(request(f.client, 'alpha', { kind: 'cancel', id: '' })).rejects.toThrow('pairing id')
    await expect(f.host.typertGateway.invoke({
      namespace: 'harnessBridge', method: 'request', args: { sessionId: 'alpha', command: [] },
      peer: f.connection.browserPeer,
    })).rejects.toMatchObject({ code: 'gateway/input-invalid' })
    expect(f.handle).not.toHaveBeenCalled()

    f.handle.mockResolvedValueOnce({ ...viewOf('alpha', false, ''), meters: 1n })
    await expect(request(f.client, 'alpha', { kind: 'read' }))
      .rejects.toMatchObject({ code: 'harness-bridge/invalid-view' })
    // A handler that answers with another session's view never crosses over.
    f.handle.mockResolvedValueOnce(viewOf('beta', true, 'other'))
    await expect(request(f.client, 'alpha', { kind: 'read' }))
      .rejects.toMatchObject({ code: 'harness-bridge/invalid-view' })
    f.handle.mockResolvedValueOnce([viewOf('alpha', false, '')])
    await expect(request(f.client, 'alpha', { kind: 'read' }))
      .rejects.toMatchObject({ code: 'harness-bridge/invalid-view' })

    await f.plugin.dispose()
    expect(f.host.typert.local.get('harnessBridge/request')).toBeUndefined()
    await expect(request(f.client, 'alpha', { kind: 'read' })).rejects.toThrow()
    expect(f.handle).toHaveBeenCalledTimes(3)
  })
})

describe('Harness Bridge wire vocabulary', () => {
  it.each([
    [{ kind: 'read' }],
    [{ kind: 'disable' }],
    [{ kind: 'disconnect' }],
    [{ kind: 'enable', alias: '' }],
    [{ kind: 'enable', alias: 'desk' }],
    [{ kind: 'pair', id: 'p1', accept: false, allowSend: false }],
    [{ kind: 'pair', id: 'p1', accept: true, allowSend: true }],
    [{ kind: 'cancel', id: 'job-1' }],
  ] satisfies [PanelAction][])('accepts %j', (action) => {
    expect(parseAction(action)).toEqual(action)
  })

  it.each([
    null, [], 'read', {}, { kind: '' }, { kind: 'submit', text: 'x' }, { kind: 'enable', alias: 1 },
    { kind: 'enable', alias: 'x'.repeat(129) }, { kind: 'pair', id: 'p1', accept: true },
    { kind: 'pair', id: ' p1', accept: true, allowSend: false }, { kind: 'cancel' },
    Object.create({ kind: 'read' }),
  ])('rejects %j', (value) => {
    expect(() => parseAction(value)).toThrow(TypeError)
  })

  it('accepts views of the asking session only', () => {
    const view = { ...viewOf('alpha', true, 'desk'), pending: { id: 'p1', code: '123-456' }, expiresAt: 1 }
    expect(parseView(view, 'alpha')).toBe(view)
    expect(() => parseView(view, 'beta')).toThrow('another session')
    expect(() => parseView({ ...view, jobs: undefined }, 'alpha')).toThrow('job list')
    expect(() => parseView({ ...view, enabled: 'yes' }, 'alpha')).toThrow('enabled')
    expect(() => parseView({ ...view, pending: { id: 'p1' } }, 'alpha')).toThrow('pairing request')
    expect(() => parseView(null, 'alpha')).toThrow('no session view')
  })
})
