import { Context } from '@deepseek-ai/cordis'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import type { ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { apply as installHostConnection, type HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { SessionId, SessionLogOffset, type SessionHeader } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import type { InvocationDescriptor, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  bridgeNamespace, bridgePackage, parseAction, parseView, request, type BridgeView, type PanelAction,
} from '../src/client/remote.ts'
import { registerRemote } from '../src/desktop-remote.ts'

// Type-safe wrapper for the optional 5th `signal?: AbortSignal` parameter so this
// test file passes strict TypeScript checking both before and after 0.4.83 lands.
type RequestWithSignal = (
  ctx: Context,
  sessionId: string,
  command: unknown,
  stillWanted?: () => boolean,
  signal?: AbortSignal,
) => Promise<unknown>

const requestWithSignal: RequestWithSignal = request

const CORDIS_ORIGINAL = Symbol.for('cordis.original')

function unwrapRemote(remote: ClientRemote): ClientRemote {
  const original = (remote as unknown as Record<symbol, unknown>)[CORDIS_ORIGINAL]
  return (original ?? remote) as ClientRemote
}

const contexts: Context[] = []
afterEach(async () => {
  vi.restoreAllMocks()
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

function makeLegacyDescriptor(): InvocationDescriptor {
  return {
    id: `${bridgePackage}#${bridgeNamespace}/request`,
    service: bridgeNamespace,
    namespace: bridgeNamespace,
    method: 'request',
    invocation: { kind: 'direct' },
    parameters: [
      {
        name: 'sessionId',
        wire: 'sessionId',
        source: 'json',
        codec: {
          mode: 'strict',
          typeSymbol: 'string',
          create: () => ({
            parse: (value: unknown) => {
              if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
                throw new TypeError('Harness Bridge requires a valid sessionId')
              }
              return value
            },
          }),
        },
      },
      {
        name: 'command',
        wire: 'command',
        source: 'json',
        codec: {
          mode: 'strict',
          typeSymbol: `${bridgePackage}#PanelAction`,
          create: () => ({ parse: parseAction }),
        },
      },
    ],
    result: {
      mode: 'strict',
      typeSymbol: `${bridgePackage}#BridgeView`,
      create: () => ({ parse: (value: unknown) => value }),
    },
  }
}

async function fixture() {
  const host = new Context()
  contexts.push(host)
  await host.plugin(TypertRegistry)
  await host.plugin((ctx: Context) => installHostConnection(ctx, {
    trustedHosts: [],
    maxRequestBodyBytes: 1024 * 1024,
  }))
  await host.plugin(RemoteAccess)
  await host.plugin(TypertGateway)
  await host.plugin(SessionStore)
  await host.plugin(MemoryData)

  const connection: HostConnectionHandle | undefined = host.get('connection')
  if (connection === undefined) throw new Error('host connection did not start')
  const peer = connection.browserPeer
  const bridge = connection.createSharedFetchHandler('/api')

  const fetchSignals: (AbortSignal | null | undefined)[] = []
  const send = vi.fn(async (input: URL | string, init: RequestInit): Promise<Response> => {
    const signal = init.signal
    fetchSignals.push(signal)
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    }
    const req = new Request(new URL(input, 'http://127.0.0.1/'), init)
    if (signal == null) return bridge.fetch(req, peer)
    return await new Promise<Response>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      bridge.fetch(req, peer).then(
        res => {
          signal.removeEventListener('abort', onAbort)
          resolve(res)
        },
        err => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
  })

  const states = new Map<string, { enabled: boolean; alias: string }>()
  const handle = vi.fn(async (sessionId: string, command: unknown): Promise<unknown> => {
    const action = command as PanelAction
    const state = states.get(sessionId) ?? { enabled: false, alias: '' }
    if (action.kind === 'enable') states.set(sessionId, { enabled: true, alias: action.alias })
    if (action.kind === 'disable') states.set(sessionId, { enabled: false, alias: '' })
    const next = states.get(sessionId) ?? state
    return viewOf(sessionId, next.enabled, next.alias)
  })
  const hostPlugin = host.plugin({
    inject: ['typert', 'typertGateway', 'connection', 'sessions'],
    apply(ctx: Context) { registerRemote(ctx, handle) },
  })
  await hostPlugin

  const clientRoot = new Context()
  contexts.push(clientRoot)
  await clientRoot.plugin(TypertRegistry)
  await clientRoot.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none',
    location: { hostname: '127.0.0.1' },
    transport: { fetch: send, openStream: async function* () {} },
  }))
  await clientRoot.plugin(clientGateway)

  const createPanel = async () => {
    const panel = clientRoot.plugin({ inject: ['remote'], apply() {} })
    await panel
    return panel
  }

  const open = async (key: string) => {
    const data = await host.sessionData.create(SessionId(key))
    const session = host.sessions.prepare(data, { mode: 'create' })
    const close = host.sessions.enter(session)
    host.sessions.announce(session)
    host.effect(() => close, 'fixture session')
    return close
  }

  return { host, clientRoot, handle, send, fetchSignals, createPanel, open }
}

describe('Harness Bridge remote concurrent mount deduplication', () => {
  it('deduplicates concurrent first mounts across two sibling plugin fibers under one clientRoot', async () => {
    const f = await fixture()
    await f.open('alpha')
    await f.open('beta')
    const panelA = await f.createPanel()
    const panelB = await f.createPanel()

    expect(panelA.ctx.fiber).not.toBe(panelB.ctx.fiber)
    expect(unwrapRemote(panelA.ctx.remote)).toBe(unwrapRemote(panelB.ctx.remote))
    expect(panelA.ctx.get('remote.harnessBridge')).toBeUndefined()
    expect(panelB.ctx.get('remote.harnessBridge')).toBeUndefined()

    const mountSpy = vi.spyOn(unwrapRemote(f.clientRoot.remote), '$mount')
    const [viewA, viewB] = await Promise.all([
      request(panelA.ctx, 'alpha', { kind: 'read' }),
      request(panelB.ctx, 'beta', { kind: 'read' }),
    ])

    expect(parseView(viewA, 'alpha')).toEqual(viewOf('alpha', false, ''))
    expect(parseView(viewB, 'beta')).toEqual(viewOf('beta', false, ''))
    expect(mountSpy).toHaveBeenCalledTimes(1)
  })

  it('remounts through waiting panelB when panelA disposes right as the first mount completes', async () => {
    const f = await fixture()
    await f.open('alpha')
    await f.open('beta')
    const panelA = await f.createPanel()
    const panelB = await f.createPanel()

    const rawRemote = unwrapRemote(f.clientRoot.remote)
    const originalMount = rawRemote.$mount
    let disposeOnFirstMount = true
    const mountSpy = vi.spyOn(rawRemote, '$mount').mockImplementation(
      async function (this: unknown, contribution) {
        const disposer = await originalMount.call(this, contribution)
        if (disposeOnFirstMount) {
          disposeOnFirstMount = false
          await panelA.dispose()
        }
        return disposer
      },
    )

    try {
      const reqA = request(panelA.ctx, 'alpha', { kind: 'read' })
      const reqB = request(panelB.ctx, 'beta', { kind: 'read' })
      const [, resB] = await Promise.allSettled([reqA, reqB])

      expect(resB.status).toBe('fulfilled')
      if (resB.status === 'fulfilled') {
        expect(parseView(resB.value, 'beta')).toEqual(viewOf('beta', false, ''))
      }
      expect(mountSpy.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(panelB.ctx.get('remote.harnessBridge')).toBeDefined()

      const followUp = await request(panelB.ctx, 'beta', { kind: 'read' })
      expect(parseView(followUp, 'beta')).toEqual(viewOf('beta', false, ''))
    } finally {
      mountSpy.mockRestore()
    }
  })

  it('lets waiting panelB remount when panelA disposes mid-mount before registration settles', async () => {
    const f = await fixture()
    await f.open('alpha')
    await f.open('beta')
    const panelA = await f.createPanel()
    const panelB = await f.createPanel()

    const reqA = request(panelA.ctx, 'alpha', { kind: 'read' })
    const reqB = request(panelB.ctx, 'beta', { kind: 'read' })
    const disposed = panelA.dispose()

    const [, resB] = await Promise.allSettled([reqA, reqB])
    await disposed

    expect(resB.status).toBe('fulfilled')
    if (resB.status === 'fulfilled') {
      expect(parseView(resB.value, 'beta')).toEqual(viewOf('beta', false, ''))
    }
    expect(panelB.ctx.get('remote.harnessBridge')).toBeDefined()
    const followUp = await request(panelB.ctx, 'beta', { kind: 'read' })
    expect(parseView(followUp, 'beta')).toEqual(viewOf('beta', false, ''))
  })

  it('deduplicates concurrent first mounts on fiberless mock contexts sharing one remote', async () => {
    let mounted = false
    let mountingInFlight = false
    const mountGate = Promise.withResolvers<void>()
    let mountedService: { request: (sessionId: string, command: unknown) => Promise<RemoteResult<unknown>> } | undefined

    const serviceRequest = vi.fn(async (sessionId: string): Promise<RemoteResult<unknown>> => ({
      ok: true,
      value: viewOf(sessionId, false, ''),
    }))
    const mountFn = vi.fn(async () => {
      if (mounted || mountingInFlight) {
        throw new Error('client api: direct method harnessBridge/request is already mounted')
      }
      mountingInFlight = true
      await mountGate.promise
      mountingInFlight = false
      mounted = true
      mountedService = { request: serviceRequest }
      return async () => {
        mounted = false
        mountedService = undefined
      }
    })

    const sharedRemote = {
      $host: { home: undefined, isLoopback: true },
      $mount: mountFn,
    }
    const makeFiberlessCtx = () => ({
      fiber: undefined,
      remote: sharedRemote,
      get: (name: string) => (name === `remote.${bridgeNamespace}` ? mountedService : undefined),
    }) as unknown as Context

    const ctx1 = makeFiberlessCtx()
    const ctx2 = makeFiberlessCtx()

    const both = Promise.all([
      request(ctx1, 'alpha', { kind: 'read' }),
      request(ctx2, 'beta', { kind: 'read' }),
    ])
    mountGate.resolve()

    const [view1, view2] = await both
    expect(parseView(view1, 'alpha')).toEqual(viewOf('alpha', false, ''))
    expect(parseView(view2, 'beta')).toEqual(viewOf('beta', false, ''))
    expect(mountFn).toHaveBeenCalledTimes(1)
    expect(serviceRequest).toHaveBeenCalledTimes(2)
  })
})

describe('Harness Bridge remote read cancellation and legacy compatibility', () => {
  it('propagates AbortSignal to gateway/fetch on read, rejects promptly on abort, and triggers no writes', async () => {
    const f = await fixture()
    await f.open('alpha')
    const panel = await f.createPanel()

    const entered = Promise.withResolvers<void>()
    const releaseHost = Promise.withResolvers<BridgeView>()
    f.handle.mockImplementationOnce(async (_sessionId, command) => {
      if ((command as PanelAction).kind === 'read') {
        entered.resolve()
        return await releaseHost.promise
      }
      return viewOf('alpha', false, '')
    })

    const controller = new AbortController()
    const pending = requestWithSignal(panel.ctx, 'alpha', { kind: 'read' }, undefined, controller.signal)
    try {
      await entered.promise
      expect(f.fetchSignals).toHaveLength(1)
      const wireSignal = f.fetchSignals[0]
      expect(wireSignal).toBeDefined()
      expect(wireSignal?.aborted).toBe(false)

      controller.abort(new DOMException('panel closed', 'AbortError'))

      // Underlying gateway/fetch signal aborts synchronously; fails fast before fix instead of hanging.
      expect(wireSignal?.aborted).toBe(true)
      await expect(pending).rejects.toThrow()
      expect(f.handle).toHaveBeenCalledTimes(1)
      expect(f.handle).toHaveBeenCalledWith('alpha', { kind: 'read' })
    } finally {
      releaseHost.resolve(viewOf('alpha', false, ''))
      await pending.catch(() => undefined)
    }
  })

  it('never aborts write operations (disable / forgetDevice) on pre-aborted or mid-flight aborted signals', async () => {
    const f = await fixture()
    await f.open('alpha')
    const panel = await f.createPanel()

    await expect(request(panel.ctx, 'alpha', { kind: 'enable', alias: 'desk' }))
      .resolves.toEqual(viewOf('alpha', true, 'desk'))

    const preAborted = new AbortController()
    preAborted.abort(new DOMException('stale signal', 'AbortError'))
    const disabled = await requestWithSignal(panel.ctx, 'alpha', { kind: 'disable' }, undefined, preAborted.signal)
    expect(parseView(disabled, 'alpha')).toEqual(viewOf('alpha', false, ''))
    expect(f.fetchSignals.at(-1)?.aborted).toBe(false)
    expect(f.handle).toHaveBeenLastCalledWith('alpha', { kind: 'disable' })

    const entered = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<BridgeView>()
    f.handle.mockImplementationOnce(async (_sessionId, command) => {
      expect(command).toEqual({ kind: 'forgetDevice' })
      entered.resolve()
      return await releaseWrite.promise
    })

    const midAbort = new AbortController()
    const pendingWrite = requestWithSignal(panel.ctx, 'alpha', { kind: 'forgetDevice' }, undefined, midAbort.signal)
    try {
      await entered.promise
      const writeSignal = f.fetchSignals.at(-1)
      expect(writeSignal).toBeDefined()
      expect(writeSignal?.aborted).toBe(false)

      midAbort.abort(new DOMException('dialog closed during write', 'AbortError'))

      expect(writeSignal?.aborted).toBe(false)
      releaseWrite.resolve(viewOf('alpha', false, ''))
      const forgotten = await pendingWrite
      expect(parseView(forgotten, 'alpha')).toEqual(viewOf('alpha', false, ''))
    } finally {
      releaseWrite.resolve(viewOf('alpha', false, ''))
      await pendingWrite.catch(() => undefined)
    }
  })

  it('never passes a 3rd argument for write operations even when mounted descriptor declares cancellation', async () => {
    const recordedCalls: unknown[][] = []
    const serviceRequest = vi.fn((...args: unknown[]): Promise<RemoteResult<unknown>> => {
      recordedCalls.push(args)
      const sessionId = args[0] as string
      return Promise.resolve({ ok: true, value: viewOf(sessionId, false, '') })
    })
    const descriptorWithCancellation: InvocationDescriptor = {
      ...makeLegacyDescriptor(),
      cancellation: { parameter: 'signal' },
    }
    const typert = {
      remotes: {
        get: (endpoint: string) => (endpoint === `${bridgeNamespace}/request` ? descriptorWithCancellation : undefined),
      },
    }
    const ctx = {
      fiber: undefined,
      remote: {
        $host: { home: undefined, isLoopback: true },
        $mount: vi.fn(async () => async () => {}),
      },
      typert,
      get: (name: string) => {
        if (name === `remote.${bridgeNamespace}`) return { request: serviceRequest }
        if (name === 'typert') return typert
        return undefined
      },
    } as unknown as Context

    const preAborted = new AbortController()
    preAborted.abort(new DOMException('already aborted', 'AbortError'))
    const live = new AbortController()

    const actions: readonly [PanelAction, AbortSignal][] = [
      [{ kind: 'disable' }, preAborted.signal],
      [{ kind: 'forgetDevice' }, live.signal],
      [{ kind: 'cancel', id: 'job-1' }, preAborted.signal],
      [{ kind: 'reconcile', id: 'job-1' }, live.signal],
      [{ kind: 'remember', allowSend: false }, preAborted.signal],
    ]

    for (const [action, signal] of actions) {
      const result = await requestWithSignal(ctx, 'alpha', action, undefined, signal)
      expect(parseView(result, 'alpha')).toEqual(viewOf('alpha', false, ''))
    }

    expect(recordedCalls).toHaveLength(actions.length)
    for (let i = 0; i < actions.length; i++) {
      expect(recordedCalls[i]).toHaveLength(2)
      expect(recordedCalls[i]).toEqual(['alpha', actions[i][0]])
    }
  })

  it('degrades to strictly 2 arguments when a legacy descriptor without cancellation is already mounted', async () => {
    const f = await fixture()
    await f.open('alpha')
    const legacyPanel = await f.createPanel()
    const modernPanel = await f.createPanel()

    await legacyPanel.ctx.remote.$mount({
      package: bridgePackage,
      descriptors: [makeLegacyDescriptor()],
    })

    expect(modernPanel.ctx.get('remote.harnessBridge')).toBeDefined()
    expect(f.clientRoot.typert.remotes.get(`${bridgeNamespace}/request`)?.cancellation).toBeUndefined()

    const controller = new AbortController()
    const mounted = modernPanel.ctx.get('remote.harnessBridge') as unknown as {
      request(...args: unknown[]): Promise<RemoteResult<unknown>>
    }
    await expect(mounted.request('alpha', { kind: 'read' }, controller.signal))
      .rejects.toThrow('expected 2 argument(s), got 3')

    const view = await requestWithSignal(modernPanel.ctx, 'alpha', { kind: 'read' }, undefined, controller.signal)
    expect(parseView(view, 'alpha')).toEqual(viewOf('alpha', false, ''))
    expect(f.handle).toHaveBeenCalledTimes(1)
    expect(f.handle).toHaveBeenCalledWith('alpha', { kind: 'read' })
  })
})
