import { BlockList, isIP } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { isRemoteJsonValue, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { bridgeInvocation, bridgePackage } from './client/remote.ts'

export type OwnerPeer = HostConnectionHandle['browserPeer']
type Handle = (sessionId: string, command: unknown, peer: OwnerPeer) => Promise<unknown>

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'harness-bridge/local-owner-required': Record<string, never>
    'harness-bridge/session-unavailable': Record<string, never>
    'harness-bridge/invalid-view': Record<string, never>
  }
}

const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8)
loopback.addAddress('::1', 'ipv6')

/** Host connection handle independent of DSH 0.4 client-side Context augmentation ordering. */
function hostConnection(ctx: Context): HostConnectionHandle | undefined {
  const connection = ctx.get('connection') as HostConnectionHandle | undefined
  return connection && typeof connection === 'object' && 'browserPeer' in connection ? connection : undefined
}

export function isLocalOwner(ctx: Context, peer: OwnerPeer | undefined): peer is OwnerPeer {
  if (peer?.principal.kind !== 'owner' || peer.signal.aborted) return false
  const connection = hostConnection(ctx)
  if (connection?.allowsRemoteAuthorities !== false) return false
  // Gateway carries the admitted Peer but not the source address. Restrict
  // HTTP use to loopback-bound deployments; in-process use has its own Peer.
  const server: { readonly host: string } | undefined = ctx.get('webServer')
  if (server === undefined) return peer === connection.browserPeer
  const family = isIP(server.host)
  return family !== 0 && loopback.check(server.host, family === 6 ? 'ipv6' : 'ipv4')
}

class BridgeRemote extends TypertRemoteService {
  constructor(ctx: Context, private readonly handle: Handle) {
    super(ctx, bridgeInvocation.service)
  }

  async request(sessionId: string, command: unknown): Promise<unknown> {
    // Only the local owner: anonymous admission never gets a Peer, and shared
    // principals (LiveShare viewers, delegated policies) are refused here even
    // when a remote-access policy grants them this action.
    const peer = this.ctx.invocation?.peer
    if (!isLocalOwner(this.ctx, peer)) {
      throw new RemoteError('harness-bridge/local-owner-required', 'Harness Bridge requires the local DSH owner', {})
    }
    // Resolve only live sessions, not the Gateway's configurable session lookup
    // (which can resume a cold session before executing the handler).
    if (this.ctx.get('sessions')?.get(sessionId as SessionId) === undefined) {
      throw new RemoteError('harness-bridge/session-unavailable', 'This DSH session is not open in the host', {})
    }
    const view = await this.handle(sessionId, command, peer)
    // A reply is the view of the very session that asked; never another one.
    if (!isRemoteJsonValue(view) || view === null || typeof view !== 'object' || Array.isArray(view)
      || (view as { readonly sessionId?: unknown }).sessionId !== sessionId) {
      throw new RemoteError('harness-bridge/invalid-view', 'Harness Bridge returned no JSON view of this session', {})
    }
    return view
  }
}

/** Register the session panel endpoint; `handle` receives a validated PanelAction. */
export function registerRemote(ctx: Context, handle: ((id: string, command: unknown) => Promise<unknown>) | { withPeer: Handle }): void {
  // Keep the two-argument contract for existing non-peer handlers.
  new BridgeRemote(ctx, typeof handle === 'function' ? (id, command) => handle(id, command) : handle.withPeer)
  ctx.get('typert')!.register({
    package: bridgePackage,
    face: 'host',
    schemas: [],
    model: { services: [], events: [], objects: [] },
    invocations: [bridgeInvocation],
  })
}
