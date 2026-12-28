import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainThread } from 'node:worker_threads'
import { connectLocal, resolveLocalLinkPath } from '../src/local-link.ts'
import { discoverPeers, PEER_ANNOUNCEMENT_KEYS } from '../src/peer-discovery.ts'
import { createInitialEnvelope } from '../src/peer-envelope.ts'
import { createPeerNode, type PeerNode } from '../src/peer-link-transport.ts'
import { inboundGrantScope } from '../src/peer-coordinator.ts'
import type { RuntimeAdapter } from '../src/runtime-adapter.ts'
import { StandaloneAcpAdapter } from '../src/standalone-acp-adapter.ts'

// Run directly with Node 24 or collect with Vitest in isolated Linux CI. The fork's IPC is only
// the test controller. All peer messages, including results, go through local-link.
const file = fileURLToPath(import.meta.url)
const workspaceRef = 'work'
const generation = 1
const waitMs = 5_000
type Setup = { dir: string; a: string; b: string; key: Uint8Array }

function controlledRuntime(name: string) {
  let started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const pending = new Map<string, (result: { stopReason: string; text: string }) => void>()
  let stops = 0
  let sessions = 0
  const adapter: RuntimeAdapter = {
    acquire: async () => 'private-' + name + '-' + ++sessions,
    inspect: () => ({ ok: true, rootId: workspaceRef, mode: 'read-only', billing: 'local', busy: false }),
    preflight: async () => undefined,
    async run(session, text, signal, _emit, allowed, context) {
      assert.ok(session.startsWith('private-' + name))
      assert.ok(allowed?.() && !signal.aborted)
      assert.ok(context)
      assert.ok(context.jobId.startsWith('pjob-'))
      assert.equal(context.generation, generation)
      assert.equal(context.grantId, name === 'A' ? 'ba' : 'ab')
      assert.ok(Object.isFrozen(context))
      assert.equal(context.scope, name === 'A' ? inboundGrantScope('B', 'ba') : inboundGrantScope('A', 'ab'))
      assert.equal(context.traceRef, context.jobId)
      assert.ok(context.edgeId && context.hop && Number.isSafeInteger(context.deadline))
      if (text === 'hold' || text === 'unconfirmed') {
        return new Promise<{ stopReason: string; text: string }>(resolve => {
          pending.set(context.jobId, result => resolve(text === 'unconfirmed'
            ? { stopReason: 'cancel_unconfirmed', text: 'discard' } : result))
          started()
        })
      }
      if (text === 'fail') return { stopReason: 'error', text: 'discard', code: 'TEST_FAILURE' }
      if (text === 'cancel') return { stopReason: 'cancelled', text: 'discard' }
      if (text === 'unknown') return { stopReason: 'cancel_unconfirmed', text: 'discard' }
      return { stopReason: 'end_turn', text: name + ' received ' + text }
    },
    async stopOwned(jobId) {
      const finish = pending.get(jobId)
      if (!finish) return 'unknown'
      pending.delete(jobId)
      stops++
      finish({ stopReason: 'cancelled', text: 'discard' })
      // The prompt itself must confirm the stop.
      return 'unknown'
    },
    dispose: async () => {},
  }
  return { adapter, running, stops: () => stops }
}

async function start(id: 'A' | 'B', setup: Setup, { adapter }: { adapter: RuntimeAdapter }) {
  const peerInstanceId = id === 'A' ? 'B' : 'A'
  const node = await createPeerNode({
    instanceId: id, peerInstanceId, alias: id === 'A' ? setup.a : setup.b, peerAlias: id === 'A' ? setup.b : setup.a,
    deviceKey: setup.key, discoveryDir: join(setup.dir, 'discovery'), privateDirVerified: true,
    dbPath: join(setup.dir, id + '.sqlite'), maxSlots: 1, adapter,
  })
  for (const grantId of ['ab', 'ba']) {
    const direction = grantId.startsWith(id.toLowerCase()) ? 'outbound' : 'inbound'
    if (!node.coordinator.getGrant(grantId, direction)) {
      node.coordinator.registerGrant({ direction, grantId, generation, peerInstanceId, workspaceRefs: [workspaceRef] })
    }
  }
  return node
}

function task(edgeId: string, text = edgeId) {
  return { peerInstanceId: 'B', grantId: 'ab', edgeId, text, rootJobId: 'root-' + edgeId, workspaceRef }
}

function dispatch(edgeId: string, trace = ['A']) {
  const envelope = createInitialEnvelope({
    ...task(edgeId), originId: trace[0], generation, deadline: Date.now() + 60_000,
  })
  return { envelope: { ...envelope, trace, hop: trace.length }, text: edgeId }
}

type QueryMode = 'missing-job' | 'empty-job' | 'wrong-job' | 'normal-query' | 'hold-query'
type Command = 'connect' | 'reverse' | 'running' | 'stats' | 'revoke' | 'late' | 'close'
  | QueryMode | 'query-started' | 'release-query' | 'exit'
function worker() {
  const runtime = controlledRuntime('B')
  let node: PeerNode
  let queryMode: QueryMode = 'normal-query'
  const queryStarted = Promise.withResolvers<void>()
  const queryRelease = Promise.withResolvers<void>()
  async function perform(command: Command | Setup) {
    if (typeof command !== 'string') {
      node = await start('B', command, runtime)
      const query = node.coordinator.handleIncomingQueryEdge.bind(node.coordinator)
      node.coordinator.handleIncomingQueryEdge = async (sender, request) => {
        const response = await query(sender, request)
        if (queryMode === 'hold-query') {
          queryStarted.resolve()
          await queryRelease.promise
        }
        if (queryMode === 'missing-job' || queryMode === 'empty-job' || queryMode === 'wrong-job') {
          return { ...response, state: 'completed', confirmed: true, resultText: 'wrong task',
            remoteJobId: queryMode === 'wrong-job' ? 'pjob-other' : queryMode === 'empty-job' ? '' : undefined }
        }
        return response
      }
      return { pid: process.pid, linkPath: resolveLocalLinkPath(command.b) }
    }
    const c = node.coordinator
    switch (command) {
      case 'missing-job': case 'empty-job': case 'wrong-job': case 'normal-query': case 'hold-query': queryMode = command; return
      case 'query-started': return queryStarted.promise
      case 'release-query': queryRelease.resolve(); return
      case 'connect': return node.connect()
      case 'reverse': {
        const sent = await c.dispatchToPeer({
          peerInstanceId: 'A', grantId: 'ba', rootJobId: 'parent-b', edgeId: 'reverse',
          text: 'from B', workspaceRef,
        })
        assert.ok(sent.ok)
        const result = await c.waitForOutboundEdge('A', 'ba', 'reverse', waitMs)
        assert.equal(result.state, 'completed')
        return result.resultText
      }
      case 'running': return runtime.running
      case 'stats': return [c.getStats().executorInvocations, c.getStats().peakActiveSlots, runtime.stops()]
      case 'revoke': return (await c.revokeGrant('ab', 'inbound')).peerNotified
      case 'late': {
        const edge = c.getInboundEdge('A', 'ab', 'live')!
        assert.equal(edge.state, 'cancelled')
        assert.equal(edge.resultText, undefined)
        return node.transport.sendEdgeResult('A', {
          grantId: 'ab', generation, edgeId: 'live', remoteJobId: edge.localJobId,
          state: 'completed', resultText: 'forbidden late body',
        })
      }
      case 'close': return node.close()
      case 'exit': process.exit(0)
    }
  }
  process.on('message', (command: Command | Setup) => {
    void perform(command).then(
      value => process.send!({ value }, () => { if (command === 'close') process.disconnect() }),
      error => process.send!({ error: String(error?.stack ?? error) }),
    )
  })
  process.once('disconnect', () => { void node?.close() })
}

function launch() {
  const child = fork(file, ['--peer-b'], { serialization: 'advanced', execArgv: [] })
  const exited = once(child, 'exit')
  // Commands are serialized, with a bounded wait so a deadlocked peer fails the test.
  async function command(command: Command | Setup) {
    const response = once(child, 'message', { signal: AbortSignal.timeout(waitMs * 2) })
    child.send(command)
    const [reply] = await response
    if (reply.error) throw Error(reply.error)
    return reply.value as unknown
  }
  async function kill() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  }
  return { command, kill, exited, exit: () => child.send('exit') }
}

type Fixture = {
  a: PeerNode
  setup: Setup
  b: (cmd: Command) => Promise<unknown>
  crash: () => Promise<void>
  restart: () => Promise<void>
}
async function withSetup(run: (setup: Setup) => Promise<void>) {
  // Isolated Linux CI may check out the suite under /dev/shm, outside its allowed temp subtree.
  const dir = mkdtempSync(join(tmpdir(), 'hb-peer-ipc-'))
  const prefix = 'hb-' + randomBytes(6).toString('hex')
  const setup = { dir, a: prefix + '-a', b: prefix + '-b', key: randomBytes(32) }
  const home = process.env.HOME
  // A Vitest thread's env changes reach fork(), but not native homedir() in that
  // thread. Give the child the same socket root. Plain Node can isolate both ends.
  if (platform() !== 'win32') process.env.HOME = isMainThread ? dir : homedir()
  try {
    await run(setup)
  } finally {
    if (home === undefined) delete process.env.HOME
    else process.env.HOME = home
    rmSync(dir, { recursive: true, force: true })
  }
}

async function withPeers(setup: Setup, run: (fixture: Fixture) => Promise<void>) {
  const discovery = join(setup.dir, 'discovery')
  let remote: ReturnType<typeof launch> | undefined
  let local: PeerNode | undefined
  try {
    const a = await start('A', setup, controlledRuntime('A'))
    local = a
    await assert.rejects(a.connect(), /PEER_NOT_DISCOVERED/)
    async function restart() {
      if (remote) {
        await remote.command('close')
        assert.deepEqual(await remote.exited, [0, null])
      }
      remote = launch()
      const ready = await remote.command(setup)
      assert.ok(ready && typeof ready === 'object' && 'pid' in ready && 'linkPath' in ready)
      assert.ok(typeof ready.pid === 'number' && ready.pid !== process.pid)
      assert.equal(ready.linkPath, resolveLocalLinkPath(setup.b))
      await Promise.all([a.connect(), remote.command('connect')])
    }
    async function crash() {
      await remote!.kill()
      remote = undefined
    }
    await restart()
    await run({ a, setup, b: command => remote!.command(command), crash, restart })
    await remote!.command('close')
    assert.deepEqual(await remote!.exited, [0, null])
    await Promise.all([a.close(), a.close()])
    assert.deepEqual(readdirSync(discovery), [])
    for (const name of [setup.a, setup.b]) {
      if (platform() !== 'win32') assert.equal(existsSync(resolveLocalLinkPath(name)), false)
      await assert.rejects(connectLocal({ name, deviceKey: setup.key, timeoutMs: 500, onCode() {} }))
    }
  } finally {
    await remote?.kill()
    await local?.close()
  }
}

async function startHeld({ a, b }: Fixture, text = 'hold') {
  const sent = await a.coordinator.dispatchToPeer(task('live', text))
  assert.ok(sent.ok)
  await b('running')
  assert.equal((await a.transport.sendQueryEdge('B', { grantId: 'ab', generation, edgeId: 'live' })).state, 'running')
}

const cases: Record<string, (fixture: Fixture) => Promise<void>> = {
  async 'discovery, keyed authentication and sender binding'({ a, setup, b }) {
    const dir = join(setup.dir, 'discovery')
    assert.deepEqual(discoverPeers(dir, Date.now(), { privateDirVerified: true }).map(p => p.alias), [setup.a, setup.b])
    if (platform() === 'win32') {
      assert.deepEqual(discoverPeers(dir), [])
      const dbPath = join(setup.dir, 'unverified.sqlite')
      await assert.rejects(createPeerNode({
        instanceId: 'unverified', peerInstanceId: 'B', alias: setup.a + '-unverified', peerAlias: setup.b,
        deviceKey: setup.key, discoveryDir: dir, dbPath, executor: async () => ({ text: 'unused' }),
      }), { code: 'UNSAFE_DIR' })
      assert.equal(existsSync(dbPath), false)
    }
    for (const file of readdirSync(dir)) {
      const path = join(dir, file)
      const record = JSON.parse(readFileSync(path, 'utf8'))
      assert.deepEqual(Object.keys(record), PEER_ANNOUNCEMENT_KEYS)
      assert.ok(record.expiresAt > Date.now() && record.expiresAt <= Date.now() + 60_000)
      if (platform() !== 'win32') {
        assert.equal(statSync(path).mode & 0o777, 0o600)
        assert.equal(statSync(resolveLocalLinkPath(record.alias)).mode & 0o777, 0o600)
      }
    }
    for (const name of [setup.a, setup.b]) {
      for (const deviceKey of [undefined, randomBytes(32)]) {
        await assert.rejects(connectLocal({ name, deviceKey, timeoutMs: waitMs, onCode() {} }),
          { code: 'E_LINK_PROTOCOL', reason: 'device-key' })
      }
    }
    await assert.rejects(a.transport.sendDispatch('C', dispatch('foreign')), /UNPAIRED_PEER/)
    const forged = await a.transport.sendDispatch('B', dispatch('spoof', ['C']))
    assert.ok(!forged.ok && forged.code === 'ENVELOPE_SENDER_MISMATCH')
    assert.deepEqual(await b('stats'), [0, 0, 0])
    const source = readFileSync(new URL('../src/peer-link-transport.ts', import.meta.url), 'utf8')
    assert.doesNotMatch(source, /@deepseek-ai\/|node:(?:net|dgram|http|https|tls)['"]/)
  },

  async 'different aliases cannot recover the live ledger owned by another process'(peers) {
    const { a, setup, b } = peers
    await startHeld(peers)
    await assert.rejects(createPeerNode({
      instanceId: 'other', peerInstanceId: 'A', alias: setup.b + '-other', peerAlias: setup.a,
      deviceKey: setup.key, discoveryDir: join(setup.dir, 'discovery'), privateDirVerified: true,
      dbPath: join(setup.dir, 'B.sqlite'), executor: async () => ({ text: 'unused' }),
    }).then(other => other.close()), { code: 'LEDGER_IN_USE' })
    assert.equal((await a.transport.sendQueryEdge('B', { grantId: 'ab', generation, edgeId: 'live' })).state, 'running')
    assert.equal((await a.coordinator.cancelOutboundEdge('B', 'ab', 'live')).status, 'stopped')
    assert.deepEqual(await b('stats'), [1, 1, 1])
  },

  async 'same-edge callers share one receipt and malformed job bindings are rejected on the wire'({ a, b }) {
    const [first, second] = await Promise.all([1, 2].map(() => a.coordinator.dispatchToPeer(task('live', 'hold'))))
    assert.ok(first.ok && second.ok && second.deduplicated && first.remoteJobId === second.remoteJobId)
    await b('running')
    for (const mode of ['missing-job', 'empty-job', 'wrong-job'] as const) {
      await b(mode)
      await assert.rejects(a.transport.sendQueryEdge('B', { grantId: 'ab', generation, edgeId: 'live' }), /INVALID_PEER_REPLY/)
      const edge = await a.coordinator.reconcileOutboundEdge('B', 'ab', 'live')
      assert.equal(edge.resultText, undefined)
      assert.equal(edge.remoteJobId, first.remoteJobId)
    }
    await b('normal-query')
    assert.equal((await a.coordinator.cancelOutboundEdge('B', 'ab', 'live')).status, 'stopped')
    assert.deepEqual(await b('stats'), [1, 1, 1])
    await a.transport.sendStopEdge('B', { grantId: 'ab', generation, edgeId: 'early', reason: 'cancelled' })
    const tombstone = await a.transport.sendQueryEdge('B', { grantId: 'ab', generation, edgeId: 'early' })
    assert.ok(tombstone.confirmed && tombstone.state === 'cancelled' && tombstone.remoteJobId === undefined)
    await b('wrong-job')
    await assert.rejects(a.transport.sendQueryEdge('B', { grantId: 'ab', generation, edgeId: 'early' }), /INVALID_PEER_REPLY/)
  },

  async 'reconnect recovers a completed job after losing both receipt and result'({ a, b }) {
    // Drop both messages after authentication but before A can record either one.
    const send = a.transport.sendDispatch
    a.transport.sendDispatch = async (...args) => {
      const reply = await send(...args)
      if (!reply.ok) return reply
      throw Error('RECEIPT_LOST_AFTER_ACCEPT')
    }
    const dropped = new EventEmitter()
    const result = once(dropped, 'result', { signal: AbortSignal.timeout(waitMs) })
    a.coordinator.handleIncomingEdgeResult = async (_sender, notice) => {
      dropped.emit('result', notice)
      throw Error('EDGE_RESULT_LOST')
    }
    const sent = await a.coordinator.dispatchToPeer(task('lost'))
    assert.ok(!sent.ok && sent.receiptLost)
    const [notice] = await result
    assert.equal(notice.state, 'completed')
    assert.match(notice.remoteJobId, /^pjob-/)
    const before = a.coordinator.getOutboundEdge('B', 'ab', 'lost')
    assert.ok(before && before.state === 'dispatched' && before.remoteJobId === undefined)
    for (const mode of ['missing-job', 'empty-job'] as const) {
      await b(mode)
      await assert.rejects(a.transport.sendQueryEdge('B', { grantId: 'ab', generation, edgeId: 'lost' }), /INVALID_PEER_REPLY/)
    }
    await b('normal-query')
    await a.connect()
    const recovered = a.coordinator.getOutboundEdge('B', 'ab', 'lost')
    assert.ok(recovered)
    assert.equal(recovered.state, 'completed')
    assert.equal(recovered.remoteJobId, notice.remoteJobId)
    assert.equal(recovered.resultText, 'B received lost')
    assert.deepEqual(await b('stats'), [1, 1, 0])
  },

  async 'reconnection gates raw and coordinated dispatch but leaves stop available'(peers) {
    const { a, b } = peers
    await startHeld(peers)
    await b('hold-query')
    const reconnect = a.connect()
    const immediate = await a.coordinator.dispatchToPeer(task('immediate'))
    await b('query-started')
    try {
      assert.ok(!immediate.ok && immediate.code === 'PEER_DISCONNECTED')
      assert.equal(a.coordinator.getOutboundEdge('B', 'ab', 'immediate'), undefined)
      const blocked = await a.coordinator.dispatchToPeer(task('later'))
      assert.ok(!blocked.ok && blocked.code === 'PEER_DISCONNECTED')
      await assert.rejects(a.transport.sendDispatch('B', dispatch('raw')), /PEER_DISCONNECTED/)
      assert.equal((await a.coordinator.cancelOutboundEdge('B', 'ab', 'live')).status, 'stopped')
    } finally {
      await b('release-query')
      await reconnect
    }
    assert.equal(a.coordinator.getOutboundEdge('B', 'ab', 'live')?.state, 'cancelled')
    assert.ok((await a.coordinator.dispatchToPeer(task('later'))).ok)
    assert.equal((await a.coordinator.waitForOutboundEdge('B', 'ab', 'later', waitMs)).state, 'completed')
    assert.deepEqual(await b('stats'), [2, 1, 1])
  },

  async 'one slot each, simultaneous dispatch and bidirectional result delivery'({ a, b }) {
    const [reverse, sent] = await Promise.all([
      b('reverse'), a.coordinator.dispatchToPeer(task('forward', 'from A')),
    ])
    assert.ok(sent.ok)
    const forward = await a.coordinator.waitForOutboundEdge('B', 'ab', 'forward', waitMs)
    assert.equal(forward.state, 'completed')
    assert.equal(forward.resultText, 'B received from A')
    assert.equal(reverse, 'A received from B')
    assert.equal(a.coordinator.getStats().peakActiveSlots, 1)
    assert.equal(a.coordinator.getStats().executorInvocations, 1)
    assert.deepEqual(await b('stats'), [1, 1, 0])
  },

  async 'self loop and two-hop return both fail before the hop check, zero executions'({ a, b }) {
    for (const trace of [['A', 'A'], ['B', 'A']]) {
      const result = await a.transport.sendDispatch('B', dispatch('loop-' + trace[0], trace))
      assert.ok(!result.ok && result.code === 'BRIDGE_LOOP')
    }
    assert.deepEqual(await b('stats'), [0, 0, 0])
  },

  async 'early cancel blocks late dispatch before and after restart'({ a, b, restart }) {
    const stop = await a.transport.sendStopEdge('B', { grantId: 'ab', generation, edgeId: 'early', reason: 'cancelled' })
    assert.ok(stop.confirmed && stop.state === 'cancelled')
    const late = dispatch('early')
    for (const reboot of [false, true]) {
      if (reboot) await restart()
      const result = await a.transport.sendDispatch('B', late)
      assert.ok(!result.ok && result.code === 'EDGE_CANCELLED')
      assert.deepEqual(await b('stats'), [0, 0, 0])
    }
  },

  async 'runtime failures, cancellation and unconfirmed results retain distinct terminal states'({ a }) {
    for (const [edge, state, code] of [
      ['fail', 'failed', 'TEST_FAILURE'], ['cancel', 'cancelled', 'CANCELLED'], ['unknown', 'uncertain', 'STOP_UNCONFIRMED'],
    ]) {
      const sent = await a.coordinator.dispatchToPeer(task(edge))
      assert.ok(sent.ok)
      const done = await a.coordinator.waitForOutboundEdge('B', 'ab', edge, waitMs)
      assert.equal(done.state, state)
      assert.equal(done.errorCode, code)
      assert.equal(done.resultText, undefined)
    }
  },

  async 'parent revoke stops the running job, rejects late bodies and persists across restart'(peers) {
    const { a, b, restart } = peers
    await startHeld(peers)
    const revoked = await a.coordinator.revokeGrant('ab', 'outbound')
    assert.ok(revoked.localPersisted && revoked.peerNotified)
    assert.deepEqual(revoked.uncertainEdgeIds, [])
    assert.equal(revoked.edgeOutcomes[0].status, 'stopped')
    assert.deepEqual(await b('stats'), [1, 1, 1])
    assert.deepEqual(await b('late'), { accepted: false, code: 'GRANT_REVOKED' })
    const done = await a.coordinator.waitForOutboundEdge('B', 'ab', 'live', waitMs)
    assert.equal(done.state, 'cancelled')
    assert.equal(done.resultText, undefined)
    for (const reboot of [false, true]) {
      if (reboot) await restart()
      const retry = await a.transport.sendDispatch('B', dispatch('retry'))
      assert.ok(!retry.ok && retry.code === 'GRANT_REVOKED')
    }
    assert.deepEqual(await b('stats'), [0, 0, 0])
  },

  async 'child revoke wakes the waiting parent and forbids redispatch'(peers) {
    const { a, b } = peers
    await startHeld(peers)
    const waiting = a.coordinator.waitForOutboundEdge('B', 'ab', 'live', waitMs)
    assert.equal(await b('revoke'), true)
    const done = await waiting
    assert.equal(done.state, 'cancelled')
    assert.equal(done.redispatchAllowed, false)
    assert.equal(done.errorCode, 'PEER_GRANT_REVOKED')
    assert.deepEqual(await b('stats'), [1, 1, 1])
  },

  async 'a persisted revoke without runtime stop evidence remains uncertain'(peers) {
    await startHeld(peers, 'unconfirmed')
    const outcome = await peers.a.coordinator.revokeGrant('ab', 'outbound')
    assert.equal(outcome.peerNotified, true)
    assert.deepEqual(outcome.uncertainEdgeIds, ['live'])
    assert.equal(outcome.edgeOutcomes[0].confirmed, false)
    assert.equal(outcome.edgeOutcomes[0].status, 'uncertain')
  },

  async 'hard process loss never confirms stop, then recovery withdraws the replacement beacon'(peers) {
    const { a, setup, crash, restart } = peers
    await startHeld(peers)
    const dir = join(setup.dir, 'discovery')
    const before = discoverPeers(dir, Date.now(), { privateDirVerified: true }).find(p => p.alias === setup.b)!.bootGen
    const waiting = a.coordinator.waitForOutboundEdge('B', 'ab', 'live', waitMs)
    await crash()
    const revoked = await a.coordinator.revokeGrant('ab', 'outbound')
    assert.ok(revoked.localPersisted && !revoked.peerNotified)
    assert.deepEqual(revoked.uncertainEdgeIds, ['live'])
    assert.equal(revoked.edgeOutcomes.length, 1)
    assert.equal(revoked.edgeOutcomes[0].status, 'uncertain')
    assert.equal(revoked.edgeOutcomes[0].confirmed, false)
    const done = await waiting
    assert.equal(done.state, 'uncertain')
    assert.equal(done.resultText, undefined)
    assert.equal(a.coordinator.getOutboundEdge('B', 'ab', 'live')?.state, 'uncertain')
    await restart()
    assert.notEqual(discoverPeers(dir, Date.now(), { privateDirVerified: true }).find(p => p.alias === setup.b)!.bootGen, before)
    const retry = await a.coordinator.revokeGrant('ab', 'outbound')
    assert.equal(retry.peerNotified, true)
  },
}

if (process.argv[2] === '--peer-b') {
  worker()
} else {
  const test: (name: string, fn: () => Promise<void>) => void =
    process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test
  for (const [name, run] of Object.entries(cases)) test(name, () => withSetup(setup => withPeers(setup, run)))

  test('peer.cancel keeps the ACP session usable, grant revocation blocks it', () => withSetup(async setup => {
    const root = join(setup.dir, 'work')
    mkdirSync(root)
    const adapter: RuntimeAdapter = new StandaloneAcpAdapter({
      root, rootId: workspaceRef, command: process.execPath,
      args: [join(import.meta.dirname, 'fixtures', 'acp-peer.mjs'), '--no-close', '--no-resume'],
      readPolicy: () => ({ mode: 'read-only', billing: 'local' }),
    })
    const prompts = new EventEmitter()
    const run = adapter.run.bind(adapter)
    adapter.run = (...args) => {
      const result = run(...args)
      prompts.emit('started', args[0], result)
      return result
    }
    const a = await start('A', setup, controlledRuntime('A'))
    let b: PeerNode | undefined
    try {
      b = await start('B', setup, { adapter })
      for (const edgeId of ['cancel', 'revoke']) {
        const started = once(prompts, 'started', { signal: AbortSignal.timeout(waitMs) })
        assert.ok((await a.coordinator.dispatchToPeer(task(edgeId, 'hang'))).ok)
        const [session, result] = await started
        if (edgeId === 'cancel') {
          assert.equal((await a.coordinator.cancelOutboundEdge('B', 'ab', edgeId)).status, 'stopped')
          assert.deepEqual(await result, { stopReason: 'cancelled', text: '' })
          assert.equal(await adapter.acquire(session), session)
        } else {
          assert.ok((await a.coordinator.revokeGrant('ab', 'outbound')).peerNotified)
          assert.equal((await result).code, 'PAIR_REVOKED')
          assert.deepEqual(adapter.inspect(session), { ok: false, code: 'SESSION_MUST_RECONCILE' })
        }
      }
    } finally {
      await Promise.all([a.close(), b?.close()])
    }
  }))

  test('process exit withdraws the live announcement without an explicit close', () => withSetup(async setup => {
    const remote = launch()
    try {
      await remote.command(setup)
      const dir = join(setup.dir, 'discovery')
      assert.equal(readdirSync(dir).length, 1)
      remote.exit()
      assert.deepEqual(await remote.exited, [0, null])
      assert.deepEqual(readdirSync(dir), [])
    } finally {
      await remote.kill()
    }
  }))

  test('close detaches the exit hook even when adapter disposal fails', () => withSetup(async setup => {
    const runtime = controlledRuntime('A')
    runtime.adapter.dispose = () => { throw Error('DISPOSE_FAILED') }
    const count = process.listenerCount('exit')
    const a = await start('A', setup, runtime)
    const registered = process.listenerCount('exit')
    await assert.rejects(a.close(), /DISPOSE_FAILED/)
    assert.equal(registered, count + 1)
    assert.equal(process.listenerCount('exit'), count)
    assert.deepEqual(readdirSync(join(setup.dir, 'discovery')), [])
  }))
}
