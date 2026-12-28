/** One paired identity per listener, matching local-link's one device key per listener.
 * Discovery locates the other end. Only the pre-paired key authenticates it. */
import { connectLocal, listenLocal, type LocalConnection, type LocalListener } from './local-link.ts'
import {
  inboundGrantScope, matchesQueryJob, PeerCoordinator, type InboundExecutor, type PeerCoordinatorOptions, type PeerTransport,
} from './peer-coordinator.ts'
import {
  announcePeer, canUsePeerDiscovery, DEFAULT_ANNOUNCE_TTL_MS, discoverPeers, isValidPeerAlias,
  PeerDiscoveryError, type PeerAnnouncementHandle,
} from './peer-discovery.ts'
import { isValidPeerId, PEER_PROTOCOL } from './peer-envelope.ts'
import { TERMINAL } from './protocol.ts'
import type { RuntimeAdapter } from './runtime-adapter.ts'
import { appendMaxTokensNotice, publicAnswer } from './safe-event.ts'

export type PeerNodeOptions = Omit<PeerCoordinatorOptions, 'transport' | 'executor' | 'dbPath'> & {
  readonly alias: string
  readonly peerInstanceId: string
  readonly peerAlias: string
  /** Unique to this pair. Never shared by a group of peers. */
  readonly deviceKey: Uint8Array
  readonly discoveryDir: string
  readonly privateDirVerified?: boolean
  readonly ttlMs?: number
  /** Exclusive on-disk ledger, so a positive revocation ack survives restart. */
  readonly dbPath: string
} & (
  | { readonly adapter: RuntimeAdapter; readonly executor?: never }
  | { readonly executor: InboundExecutor; readonly adapter?: never }
)

export interface PeerNode {
  readonly coordinator: PeerCoordinator
  readonly transport: Required<PeerTransport>
  /** Optional eager connect. After a disconnect, reconnect and reconcile without replaying tasks. */
  connect(): Promise<void>
  /** Withdraw discovery, abort live work and dispose the owned adapter. */
  close(): Promise<void>
}

function runtimeExecutor(adapter: RuntimeAdapter, peerInstanceId: string): InboundExecutor {
  return async ({ localJobId, text, signal, envelope }) => {
    const { grantId, generation, workspaceRef } = envelope
    const session = await adapter.acquire()
    let stop: ReturnType<RuntimeAdapter['stopOwned']> | undefined
    const cancel = () => {
      stop = adapter.stopOwned(localJobId).catch(() => 'unknown' as const)
    }
    try {
      signal.throwIfAborted()
      const refusal = await adapter.preflight(session)
      if (refusal) throw Error(refusal)
      const ready = adapter.inspect(session)
      if (!ready.ok) throw Error(ready.code)
      if (ready.rootId !== workspaceRef) throw Error('WORKSPACE_FORBIDDEN')
      if (ready.busy) throw Error('SESSION_BUSY')
      signal.throwIfAborted()
      signal.addEventListener('abort', cancel, { once: true })
      // Cancelling a single job stops its prompt without revoking the session's permission.
      // No remote session id, directory, command or event stream crosses the binding.
      const allowed = () => signal.reason !== 'GRANT_REVOKED' && signal.reason !== 'COORDINATOR_CLOSED'
      // The local journal indexes the verified trace by local_job_id. Never forward raw trace data.
      const context = Object.freeze({
        jobId: localJobId, grantId, generation, scope: inboundGrantScope(peerInstanceId, grantId),
        edgeId: envelope.edgeId, hop: envelope.hop, deadline: envelope.deadline, traceRef: localJobId,
      })
      const result = await adapter.run(session, text, signal, () => {}, allowed, context).catch(() => undefined)
      if (result?.stopReason === 'cancelled' || result?.stopReason === 'aborted' ||
          (stop && await stop === 'stopped')) return { state: 'cancelled' }
      if (!result || signal.aborted || result.stopReason === 'cancel_unconfirmed' ||
          (result.sent && result.code === 'STREAM_CLOSED')) return { state: 'uncertain' }
      if (result.stopReason === 'error' || result.stopReason === 'refusal') throw Error(result.code || 'TURN_FAILED')
      if (['completed', 'end_turn', 'max_tokens'].includes(result.stopReason)) {
        const answer = publicAnswer(result.text)
        if (answer.trim()) return { text: result.stopReason === 'max_tokens' ? appendMaxTokensNotice(answer) : answer }
      }
      return { state: 'uncertain', errorCode: 'NO_CONFIRMED_ANSWER' }
    } finally {
      signal.removeEventListener('abort', cancel)
      await adapter.release?.(session).catch(() => {})
    }
  }
}

type Routes = {
  'peer.dispatch': PeerTransport['sendDispatch']
  'peer.result': PeerTransport['sendEdgeResult']
  'peer.cancel': PeerTransport['sendStopEdge']
  'peer.revoke': PeerTransport['sendRevokeGrant']
  'peer.remote_revoked': PeerTransport['sendRemoteRevoked']
  'peer.query': Required<PeerTransport>['sendQueryEdge']
}
type Method = keyof Routes
type Payload<M extends Method> = Parameters<Routes[M]>[1]
type Reply<M extends Method> = Awaited<ReturnType<Routes[M]>>
type Frame = { [M in Method]: { protocol: typeof PEER_PROTOCOL; method: M; payload: Payload<M> } }[Method]

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function taskState(value: unknown): boolean {
  return typeof value === 'string' && (TERMINAL.has(value) || ['queued', 'running', 'cancelling'].includes(value))
}

function stopReply(value: unknown): boolean {
  return object(value) && isValidPeerId(value.edgeId) && typeof value.confirmed === 'boolean' &&
    taskState(value.state) && (value.code === undefined || typeof value.code === 'string')
}

function stopMap(value: unknown): boolean {
  return object(value) && Object.entries(value).every(([key, entry]) =>
    object(entry) && key === entry.edgeId && stopReply(entry))
}

function checkReply(method: Method, reply: unknown): boolean {
  if (!object(reply)) return false
  switch (method) {
    case 'peer.dispatch':
      if (reply.ok === false) return typeof reply.code === 'string' && typeof reply.message === 'string'
      return reply.ok === true && typeof reply.deduplicated === 'boolean' && object(reply.receipt) &&
        taskState(reply.receipt.state) && Number.isSafeInteger(reply.receipt.acceptedAt) &&
        (reply.receipt.resultText === undefined || typeof reply.receipt.resultText === 'string') &&
        (reply.receipt.errorCode === undefined || typeof reply.receipt.errorCode === 'string')
    case 'peer.result': return typeof reply.accepted === 'boolean'
    case 'peer.cancel': return stopReply(reply)
    case 'peer.revoke': return typeof reply.persisted === 'boolean' && stopMap(reply.edgeResults)
    case 'peer.remote_revoked': return typeof reply.acknowledged === 'boolean' && typeof reply.persisted === 'boolean'
    case 'peer.query': return typeof reply.found === 'boolean' && stopReply(reply) &&
      (reply.resultText === undefined || typeof reply.resultText === 'string') &&
      (reply.errorCode === undefined || typeof reply.errorCode === 'string')
  }
}

function lane(_id: string, body: unknown) {
  // Only urgent operations may consume a control slot. Dispatch, result and query share the wait lane.
  return object(body) && body.protocol === PEER_PROTOCOL &&
    (body.method === 'peer.cancel' || body.method === 'peer.revoke' || body.method === 'peer.remote_revoked')
    ? 'control' as const : 'wait' as const
}

async function route(coordinator: PeerCoordinator, authenticatedSenderId: string, body: unknown) {
  if (!object(body) || body.protocol !== PEER_PROTOCOL || !object(body.payload)) throw Error('INVALID_PEER_FRAME')
  // The coordinator validates the envelope, grant, generation and job ids against its own ledger.
  const frame = body as Frame
  switch (frame.method) {
    case 'peer.dispatch': return coordinator.handleIncomingDispatch(authenticatedSenderId, frame.payload)
    case 'peer.result': return coordinator.handleIncomingEdgeResult(authenticatedSenderId, frame.payload)
    case 'peer.cancel':
      if (!['cancelled', 'revoked'].includes(frame.payload.reason)) throw Error('INVALID_STOP_REQUEST')
      return coordinator.handleIncomingStopEdge(authenticatedSenderId, frame.payload)
    case 'peer.revoke': return coordinator.handleIncomingRevokeGrant(authenticatedSenderId, frame.payload)
    case 'peer.remote_revoked':
      if (!stopMap(frame.payload.edgeResults)) throw Error('INVALID_REVOKE_NOTICE')
      return coordinator.handleIncomingRemoteRevoked(authenticatedSenderId, frame.payload)
    case 'peer.query': return coordinator.handleIncomingQueryEdge(authenticatedSenderId, frame.payload)
    default: throw Error('INVALID_PEER_METHOD')
  }
}

export async function createPeerNode(options: PeerNodeOptions): Promise<PeerNode> {
  const { alias, peerAlias, peerInstanceId, discoveryDir: dir, privateDirVerified, adapter, dbPath } = options
  const ttlMs = options.ttlMs ?? DEFAULT_ANNOUNCE_TTL_MS
  const timeoutMs = options.stopTimeoutMs ?? 5_000
  if (!isValidPeerAlias(alias) || !isValidPeerAlias(peerAlias) || alias === peerAlias ||
      !isValidPeerId(peerInstanceId) || options.instanceId === peerInstanceId) throw Error('INVALID_PEER_BINDING')
  // local-link also supports keyless interactive pairing. This transport must never select it.
  if (!(options.deviceKey instanceof Uint8Array) || options.deviceKey.length !== 32 ||
      !options.deviceKey.some(byte => byte !== 0)) throw Error('DEVICE_KEY_REQUIRED')
  if (!dbPath || dbPath === ':memory:') throw Error('PERSISTENT_LEDGER_REQUIRED')
  if (!adapter && typeof options.executor !== 'function') throw Error('EXECUTOR_REQUIRED')
  if (!canUsePeerDiscovery(privateDirVerified)) {
    throw new PeerDiscoveryError('UNSAFE_DIR', 'private discovery directory isolation is not verified')
  }
  const deviceKey = Buffer.from(options.deviceKey)
  const lifetime = new AbortController()
  let listener: LocalListener | undefined
  let announcement: PeerAnnouncementHandle | undefined
  let refresh: NodeJS.Timeout | undefined
  let coordinator: PeerCoordinator
  let inboundId: string | undefined
  let connection: LocalConnection | undefined
  let opening: Promise<LocalConnection> | undefined
  let closing: Promise<void> | undefined

  function lost() {
    if (lifetime.signal.aborted || inboundId || connection || coordinator.peerLinkState(peerInstanceId) === 'disconnected') return
    // No live path remains. Never implicitly reconnect to manufacture a stop confirmation.
    void coordinator.handlePeerDisconnected(peerInstanceId).catch(() => {})
  }

  async function open(): Promise<LocalConnection> {
    if (lifetime.signal.aborted) throw Error('PEER_CLOSED')
    if (connection) return connection
    if (opening) return opening
    const target = discoverPeers(dir, Date.now(), { privateDirVerified }).find(p => p.alias === peerAlias)
    if (!target) throw Error('PEER_NOT_DISCOVERED')
    opening = connectLocal({
      name: target.alias, deviceKey, timeoutMs, signal: lifetime.signal, onCode: () => {},
    }).then(link => {
      if (lifetime.signal.aborted) {
        link.close()
        throw Error('PEER_CLOSED')
      }
      connection = link
      void link.closed.then(() => {
        if (connection === link) {
          connection = undefined
          lost()
        }
      })
      return link
    }).finally(() => { opening = undefined })
    return opening
  }

  async function request<M extends Method>(
    peer: string,
    method: M,
    payload: Payload<M>,
    signal?: AbortSignal,
  ): Promise<Reply<M>> {
    if (peer !== peerInstanceId) throw Error('UNPAIRED_PEER')
    if (signal?.aborted) throw Error('RESULT_RETRY_CANCELLED')
    const checkLink = () => {
      const state = coordinator.peerLinkState(peer)
      if (state === 'disconnected' || (state === 'reconciling' && method === 'peer.dispatch')) {
        throw Error('PEER_DISCONNECTED')
      }
    }
    checkLink()
    const link = await open()
    if (signal?.aborted) throw Error('RESULT_RETRY_CANCELLED')
    checkLink()
    const reply = await link.request({ protocol: PEER_PROTOCOL, method, payload },
      method === 'peer.dispatch' ? options.dispatchTimeoutMs ?? timeoutMs : timeoutMs)
    if (!checkReply(method, reply)) throw Error('INVALID_PEER_REPLY')
    if (method === 'peer.query') {
      const { grantId, edgeId } = payload as Payload<'peer.query'>
      const query = reply as Reply<'peer.query'>
      const edge = coordinator.getOutboundEdge(peer, grantId, edgeId)
      if (query.edgeId !== edgeId || (query.resultText !== undefined && !edge) ||
          !matchesQueryJob(query, edge?.remoteJobId)) throw Error('INVALID_PEER_REPLY')
    }
    return reply as Reply<M>
  }

  const transport: Required<PeerTransport> = {
    sendDispatch: (p, body) => request(p, 'peer.dispatch', body),
    sendEdgeResult: (p, body, signal) => request(p, 'peer.result', body, signal),
    sendStopEdge: (p, body) => request(p, 'peer.cancel', body),
    sendRevokeGrant: (p, body) => request(p, 'peer.revoke', body),
    sendRemoteRevoked: (p, body) => request(p, 'peer.remote_revoked', body),
    sendQueryEdge: (p, body) => request(p, 'peer.query', body),
  }

  async function connect() {
    await coordinator.handlePeerReconnected(peerInstanceId, { establishLink: open })
  }

  function onExit() {
    try { announcement?.unannounce() } catch { /* Discovery TTL covers failed exit cleanup. */ }
  }

  async function shutdown() {
    lifetime.abort()
    clearInterval(refresh)
    try {
      announcement?.unannounce()
    } finally {
      connection?.close()
      coordinator?.close()
      deviceKey.fill(0)
      const settled = await Promise.allSettled([
        listener?.close(), opening?.catch(() => {}), Promise.resolve().then(() => adapter?.dispose()),
      ])
      const failure = settled.find(result => result.status === 'rejected')
      if (failure) throw failure.reason
    }
  }
  function close() {
    process.off('exit', onExit)
    return closing ??= shutdown()
  }

  try {
    // Claim the listener first. PeerCoordinator separately locks the canonical ledger
    // before schema/recovery, even if the competing listener used a different alias.
    listener = await listenLocal({
      name: alias, deviceKey, lane,
      onPair: async ({ id }) => {
        // local-link calls this only after the device-key handshake authenticated E{ready}.
        if (!announcement || lifetime.signal.aborted) return false
        if (inboundId) return 'already-paired'
        inboundId = id
        return true
      },
      handle: async (id, body) => {
        if (id !== inboundId || lifetime.signal.aborted) throw Error('UNPAIRED_PEER')
        if (coordinator.peerLinkState(peerInstanceId) === 'disconnected') {
          const reconnect = coordinator.handlePeerReconnected(peerInstanceId)
          // A fresh CLI process may dispatch as its first frame. Finish recovery before
          // admitting it, while leaving query, result and urgent control frames unblocked.
          if (object(body) && body.method === 'peer.dispatch') await reconnect
          else void reconnect.catch(() => {})
        }
        // The configured owner of this listener's key is the only possible sender.
        return route(coordinator, peerInstanceId, body).catch(() => { throw Error('INVALID_PEER_REQUEST') })
      },
      onDisconnect(id) {
        if (id !== inboundId) return
        inboundId = undefined
        lost()
      },
    })
    coordinator = new PeerCoordinator({
      ...options, transport, executor: adapter ? runtimeExecutor(adapter, peerInstanceId) : options.executor!,
    })
    announcement = announcePeer({ dir, alias, ttlMs, privateDirVerified })
    process.once('exit', onExit)
    refresh = setInterval(() => {
      try { announcement?.refresh() } catch { void close().catch(() => {}) }
    }, Math.floor(ttlMs / 2))
    refresh.unref()
    return { coordinator, transport, connect, close }
  } catch (error) {
    await close()
    throw error
  }
}
