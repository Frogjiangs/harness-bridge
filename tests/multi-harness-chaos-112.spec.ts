import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { InboundExecutor, PeerGrantConfig } from '../src/peer-coordinator.ts'
import type { PeerNode, PeerNodeOptions } from '../src/peer-link-transport.ts'
import type { StandaloneAcpOptions } from '../src/standalone-acp-adapter.ts'

const file = fileURLToPath(import.meta.url)
const limit = 6_000
const workspaceRef = 'work'
const generation = 1
const posix = process.platform !== 'win32'

async function until(condition: () => boolean, label: string) {
  const end = Date.now() + limit
  while (!condition()) {
    if (Date.now() >= end) throw Error('Timed out waiting for ' + label)
    await delay(10)
  }
}

type Name = 'A' | 'B' | 'C'
type Pair = { from: Name; to: Name; prefix: string; key: Uint8Array; ceiling: number }
type Setup = { incoming: Pair; outgoing: Pair }
type Command = Setup | 'loop' | 'check-loop' | 'hold' | 'running' | 'revoke' | 'stopped' |
  'reconnect' | 'recover' | 'profiles' | 'capacity' | 'close'

function pair(from: Name, to: Name, ceiling = 3): Pair {
  return { from, to, prefix: 'q' + randomBytes(6).toString('hex'), key: randomBytes(32), ceiling }
}

function endpoint(dir: string, p: Pair, outbound: boolean, executor: InboundExecutor): PeerNodeOptions {
  const alias = p.prefix + (outbound ? 's' : 'r')
  return {
    alias, peerAlias: p.prefix + (outbound ? 'r' : 's'), deviceKey: p.key,
    instanceId: outbound ? p.from : p.to, peerInstanceId: outbound ? p.to : p.from,
    discoveryDir: join(dir, 'd'), privateDirVerified: true, dbPath: join(dir, alias + '.db'),
    maxSlots: 1, maxInboundQueued: 2, stopTimeoutMs: 2_500, executor,
  }
}

function grant(p: Pair, outbound: boolean): PeerGrantConfig {
  return {
    grantId: p.from + p.to, peerInstanceId: outbound ? p.to : p.from, generation,
    direction: outbound ? 'outbound' : 'inbound', workspaceRefs: [workspaceRef],
    maxHops: outbound ? 3 : p.ceiling,
  }
}

function task(p: Pair, text: string) {
  return {
    peerInstanceId: p.to, grantId: p.from + p.to, edgeId: text, rootJobId: 'root-' + text,
    generation, workspaceRef, text, maxHops: 3,
  }
}

async function open(dir: string, p: Pair, outbound: boolean, executor: InboundExecutor) {
  const { createPeerNode } = await import('../src/peer-link-transport.ts')
  const options = endpoint(dir, p, outbound, executor)
  const node = await createPeerNode(options)
  try {
    const g = grant(p, outbound)
    if (!node.coordinator.getGrant(g.grantId, g.direction)) node.coordinator.registerGrant(g)
    if (posix) {
      const { resolveLocalLinkPath } = await import('../src/local-link.ts')
      const path = resolveLocalLinkPath(options.alias)
      assert.ok(Buffer.byteLength(path) < 104)
      assert.equal(statSync(path).mode & 0o777, 0o600)
    }
    return node
  } catch (error) {
    await node.close()
    throw error
  }
}

const unused: InboundExecutor = async () => { throw Error('Unexpected inbound execution') }

// A listener has exactly one paired identity. The relay owns two distinct listeners and ledgers.
// Only the verified parent passed to its executor supplies the next envelope. No task or result
// is relayed via fork IPC. The downstream receipt is not a downstream completion.
async function worker(dir: string) {
  const { nextHop } = await import('./fixtures/next-hop.ts')
  const hooks = process.listenerCount('exit')
  let inbound: PeerNode | undefined
  let outbound: PeerNode | undefined
  let setup: Setup
  let stoppedBy: unknown
  const execute: InboundExecutor = async ({ envelope, localJobId, text, signal }) => {
    const { incoming, outgoing } = setup
    const self = incoming.to
    assert.notEqual(self, 'A')
    if (text === 'recover') {
      assert.equal(self, 'C')
      return { text: 'restored' }
    }
    assert.deepEqual(envelope.trace, self === 'B' ? ['A'] : ['A', 'B'])
    assert.equal(envelope.rootJobId, 'root-' + text)
    assert.equal(envelope.hop, envelope.trace.length)
    assert.equal(envelope.maxHops, 3)
    if (self === 'B' || text === 'loop') {
      const next = nextHop(envelope, {
        self, parentJobId: localJobId, edgeId: self + '-' + text, grantId: self + outgoing.to, generation, workspaceRef,
      })
      const receipt = await outbound!.transport.sendDispatch(outgoing.to, { envelope: next, text })
      if (self === 'C') {
        assert.equal(next.hop, 3)
        assert.deepEqual(next.trace, ['A', 'B', 'C'])
        assert.ok(!receipt.ok)
        return { text: receipt.code }
      }
      assert.ok(receipt.ok && !receipt.deduplicated)
      if (text === 'loop') return { text: 'C accepted' }
    }
    if (!signal.aborted) await once(signal, 'abort')
    stoppedBy = signal.reason
    return { state: 'cancelled' }
  }

  async function close() {
    await Promise.all([inbound?.close(), outbound?.close()])
    assert.equal(process.listenerCount('exit'), hooks)
  }

  async function perform(cmd: Command) {
    if (typeof cmd !== 'string') {
      setup = cmd
      assert.equal(cmd.incoming.to, cmd.outgoing.from)
      inbound = await open(dir, cmd.incoming, false, execute)
      outbound = await open(dir, cmd.outgoing, true, unused)
      return process.pid
    }
    if (cmd === 'close') return close()
    if (cmd === 'profiles') return profiles(dir)
    if (cmd === 'capacity') return capacity(dir)
    assert.ok(inbound && outbound)
    const rx = inbound.coordinator, tx = outbound.coordinator
    const edge = (id: string) => rx.getInboundEdge('B', 'BC', 'B-' + id)
    switch (cmd) {
      case 'loop': case 'hold': case 'recover': {
        await outbound.connect()
        const p = setup.outgoing
        const sent = await tx.dispatchToPeer(task(p, cmd))
        assert.ok(sent.ok && !sent.deduplicated, JSON.stringify(sent))
        if (cmd !== 'hold') {
          const done = await tx.waitForOutboundEdge(p.to, p.from + p.to, cmd, limit)
          assert.equal(done.state, 'completed')
          assert.equal(done.resultText, cmd === 'recover' ? 'restored' : 'C accepted')
        }
        return
      }
      case 'check-loop': {
        const self = setup.incoming.to
        if (self === 'C') {
          await until(() => edge('loop')?.state === 'completed', 'C received loop decision')
          assert.equal(edge('loop')?.resultText, 'BRIDGE_LOOP')
        }
        if (self === 'A') assert.equal(rx.getInboundEdge('C', 'CA', 'C-loop'), undefined)
        assert.equal(rx.getStats().executorInvocations, self === 'A' ? 0 : 1)
        assert.equal(rx.getStats().activeSlots, 0)
        assert.equal(tx.getStats().executorInvocations, 0)
        return
      }
      case 'running':
        await until(() => edge('hold')?.state === 'running', 'C running')
        assert.equal(rx.getStats().activeSlots, 1)
        return
      case 'revoke': {
        const [result, done] = await Promise.all([
          tx.revokeGrant('AB', 'outbound'), tx.waitForOutboundEdge('B', 'AB', 'hold', limit),
        ])
        assert.ok(result.localPersisted && !result.peerNotified)
        assert.equal(tx.getGrant('AB', 'outbound')?.revokedThroughGeneration, 1)
        assert.equal(done.state, 'uncertain')
        assert.equal(done.resultText, undefined)
        assert.ok(result.edgeOutcomes.every(o => !o.confirmed))
        return
      }
      case 'stopped':
        await until(() => edge('hold')?.state === 'cancelled' && !rx.getStats().activeSlots, 'C stop')
        assert.equal(stoppedBy, 'PEER_DISCONNECTED')
        assert.equal(rx.getStats().executorInvocations, 1)
        assert.equal(rx.getStats().queuedInbound, 0)
        return
      case 'reconnect':
        await outbound.connect()
        assert.equal((await tx.revokeGrant('AB', 'outbound')).peerNotified, true)
        assert.equal(tx.getGrant('AB', 'outbound')?.revokedThroughGeneration, 1)
        return
    }
  }
  process.on('message', (cmd: Command) => {
    void perform(cmd).then(
      value => process.send!({ value }, () => { if (cmd === 'close') process.disconnect() }),
      error => process.send!({ error: String(error?.stack ?? error) }),
    )
  })
  process.once('disconnect', () => { void close() })
}

// Each child has its own native HOME, including when Vitest collects in a worker thread.
// All children in one topology share that HOME. Never change the test runner's environment.
function launch(dir: string, transform = false) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, DSH_HOME: join(dir, 'test-dsh') }
  delete env.NODE_TEST_CONTEXT
  delete env.VITEST
  const child = fork(file, ['--hb-112', dir], {
    env, execArgv: transform ? ['--experimental-transform-types'] : [], serialization: 'advanced',
  })
  const exit = once(child, 'exit')
  const alive = () => child.exitCode === null && child.signalCode === null
  async function ask(command: Command) {
    const message = once(child, 'message', { signal: AbortSignal.timeout(limit + 2_000) })
    child.send(command)
    const [reply] = await message
    if (reply.error) throw Error(reply.error)
    return reply.value as unknown
  }
  async function kill() {
    if (alive()) assert.ok(child.kill('SIGKILL'))
    await exit
  }
  async function close() {
    await ask('close')
    await until(() => !alive(), 'child exit')
    assert.deepEqual(await exit, [0, null])
  }
  return { ask, kill, close }
}

async function isolated(run: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'h2-'))
  try {
    await run(dir)
    if (existsSync(join(dir, 'd'))) assert.deepEqual(readdirSync(join(dir, 'd')), [])
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function topology(dir: string, mode: 'loop' | 'hold', ceiling: number) {
  const { discoverPeers } = await import('../src/peer-discovery.ts')
  const ab = pair('A', 'B'), bc = pair('B', 'C'), ca = pair('C', 'A', ceiling)
  const discovery = join(dir, 'd')
  const beacons = () => discoverPeers(discovery, Date.now(), { privateDirVerified: true })
  const boots = () => [ab.prefix + 'r', bc.prefix + 's'].map(alias => {
    const record = beacons().find(p => p.alias === alias)
    assert.ok(record)
    return record.bootGen
  })
  const a = launch(dir), c = launch(dir)
  let b = launch(dir)
  const relay = { incoming: ab, outgoing: bc }
  try {
    const pids = await Promise.all([
      a.ask({ incoming: ca, outgoing: ab }), b.ask(relay), c.ask({ incoming: bc, outgoing: ca }),
    ])
    assert.equal(new Set([process.pid, ...pids]).size, 4)
    assert.equal(beacons().length, 6)
    if (posix) {
      for (const name of readdirSync(discovery)) assert.equal(statSync(join(discovery, name)).mode & 0o777, 0o600)
    }
    await a.ask(mode)
    if (mode === 'loop') {
      await c.ask('check-loop')
      await Promise.all([b.ask('check-loop'), a.ask('check-loop')])
    } else {
      await c.ask('running')
      const before = boots()
      const start = Date.now()
      await Promise.all([b.kill(), a.ask('revoke'), c.ask('stopped')])
      assert.ok(Date.now() - start < limit)
      b = launch(dir)
      await b.ask(relay)
      assert.equal(beacons().length, 6)
      boots().forEach((boot, i) => assert.notEqual(boot, before[i]))
      await a.ask('reconnect')
      await b.ask('recover')
    }
    await Promise.all([a.close(), b.close(), c.close()])
  } finally {
    await Promise.all([a.kill(), b.kill(), c.kill()])
  }
}

async function single(dir: string, kind: 'profiles' | 'capacity') {
  // Runner and DeviceBinding use TypeScript parameter properties, which need transformation.
  const peer = launch(dir, kind === 'profiles')
  try {
    await peer.ask(kind)
    await peer.close()
  } finally { await peer.kill() }
}

async function acpBilling(dir: string, exception: boolean) {
  const { mock } = await import('node:test')
  const { StandaloneAcpAdapter } = await import('../src/standalone-acp-adapter.ts')
  const { AcpClient } = await import('../src/acp-client.ts')
  const root = join(dir, workspaceRef)
  mkdirSync(root)
  const fixture = './fixtures/acp-peer.mjs'
  let value = 'subscription'
  const adapter = new StandaloneAcpAdapter({
    root, rootId: workspaceRef, command: process.execPath,
    args: [fileURLToPath(new URL(fixture, import.meta.url))],
    readPolicy() {
      if (value === 'exception') throw Error('Policy unavailable')
      // The external policy source is untyped. Exercise the runtime guard at that boundary.
      return { mode: 'read-only', billing: value } as ReturnType<StandaloneAcpOptions['readPolicy']>
    },
  })
  const prompt = mock.method(AcpClient.prototype, 'prompt')
  try {
    const sessions = await Promise.all(Array.from({ length: 4 }, () => adapter.acquire()))
    assert.equal(new Set(sessions).size, 4)
    const run = (session: string, id: string) => adapter.run(session, 'control', new AbortController().signal,
      () => {}, () => true, { jobId: id })
    assert.equal((await run(sessions[0], 'initial')).stopReason, 'end_turn')
    assert.equal(prompt.mock.callCount(), 1)
    for (const state of exception ? ['exception'] : ['payg', 'official', 'unknown']) {
      value = state
      const results = await Promise.all(sessions.map((session, i) => run(session, state + '-' + i)))
      assert.equal(prompt.mock.callCount(), 1, state)
      assert.deepEqual(results.map(r => [r.stopReason, r.text]), sessions.map(() => ['refusal', '']))
      assert.deepEqual(results.map(r => r.code), sessions.map(() => 'BILLING_UNVERIFIED'))
    }
  } finally {
    prompt.mock.restore()
    await adapter.dispose()
  }
}

async function config(windows: boolean) {
  const { generateClientConfig } = await import('../src/client-config-gen.ts')
  const clients = ['t3', 'claude-code', 'codex', 'cursor', 'windsurf', 'opencode', 'antigravity', 'generic']
  const base = windows ? 'C:\\hb\\' : '/opt/hb/'
  const defaults = {
    runtime: { command: base + (windows ? 'node.exe' : 'node'), runAsNode: false }, entryPath: base + 'bridge.mjs',
    dshHome: base + 'test-data', customHome: true, windows, language: 'en',
  }
  const args = (client: string, path: string) =>
    ['--client', client, '--remembered', '--profile', client, '--workspace', path]
  for (const name of ['中文 project', 'trial (2)', 'demo $()', "team's folder", 'final dir\\', 'A&B', '100%']) {
    const path = base + name
    for (const client of clients) {
      const flags = args(client, path)
      if (client === 'claude-code') flags.push('--project')
      const output = generateClientConfig(flags, defaults)
      const [block, help] = output.split('\n\n')
      assert.ok(help)
      const expected = [defaults.entryPath, '--remembered', '--profile', client, '--workspace', path]
      if (client === 'codex') {
        assert.match(help, /\$CODEX_HOME\/config\.toml/)
        assert.doesNotMatch(help, /[A-Za-z]:[\\/]|\/Users\/|\/home\/|~\/|\.codex\//)
        assert.equal(block.split('\n')[0], '[mcp_servers.dsh-bridge]')
        assert.ok(block.split('\n').includes('command = ' + JSON.stringify(defaults.runtime.command)))
        assert.ok(block.split('\n').includes('args = ' + JSON.stringify(expected)))
        assert.deepEqual(block.split('\n').slice(-4), [
          'startup_timeout_sec = 15', 'tool_timeout_sec = 620',
          '[mcp_servers.dsh-bridge.env]', 'DSH_HOME = ' + JSON.stringify(defaults.dshHome),
        ])
        continue
      }
      const json = JSON.parse(block)
      if (client === 'opencode') {
        const server = json.mcp['dsh-bridge']
        assert.deepEqual(server.command, [defaults.runtime.command, ...expected])
        assert.equal(server.environment.DSH_HOME, defaults.dshHome)
      } else {
        const server = client === 'generic' ? json : json.mcpServers['dsh-bridge']
        assert.equal(server.command, defaults.runtime.command)
        assert.deepEqual(server.args, expected)
        assert.equal(server.env.DSH_HOME, defaults.dshHome)
      }
    }
    // Inspect the printed text. Never invoke a shell or any installed client.
    const print = () => generateClientConfig(args('claude-code', path), defaults).split('\n')[0]
    if (windows && ['trial (2)', 'demo $()', 'final dir\\', 'A&B', '100%'].includes(name)) {
      assert.throws(print, /--project/)
    } else {
      const quoted = "'" + path.replaceAll("'", windows ? "''" : "'\\''") + "'"
      assert.ok(print().endsWith('--workspace ' + quoted))
    }
  }
  if (windows) {
    for (const client of clients) {
      for (const invalid of ['bad|folder', 'bad"folder', 'bad<folder']) {
        assert.throws(() => generateClientConfig(args(client, base + invalid), defaults), /--workspace/)
      }
    }
  }
}

async function capacity(dir: string) {
  const p = pair('A', 'B')
  const gate = Promise.withResolvers<void>()
  const executed: string[] = []
  const sender = await open(dir, p, true, unused)
  let receiver: PeerNode | undefined
  try {
    receiver = await open(dir, p, false, async ({ text }) => {
      executed.push(text)
      await gate.promise
      return { text: 'done-' + text }
    })
    await sender.connect()
    const tx = sender.coordinator, rx = receiver.coordinator
    const run = (text: string) => tx.dispatchToPeer(task(p, text))
    const wait = (id: string) => tx.waitForOutboundEdge('B', 'AB', id, limit)
    const [initial, ...retries] = await Promise.all(Array.from({ length: 8 }, () => run('first')))
    assert.ok(initial.ok && !initial.deduplicated)
    assert.ok(retries.every(r => r.ok && r.deduplicated && r.remoteJobId === initial.remoteJobId))
    await until(() => executed.length === 1, 'first running')
    const queued = await Promise.all(['second', 'third'].map(run))
    assert.ok(queued.every(res => res.ok))
    assert.equal(rx.getStats().queuedInbound, 2)
    const busy = await run('overflow')
    assert.ok(!busy.ok && busy.code === 'PEER_BUSY', JSON.stringify(busy))
    assert.equal((await tx.cancelOutboundEdge('B', 'AB', 'second')).status, 'stopped')
    assert.equal((await wait('second')).state, 'cancelled')
    assert.ok((await run('fourth')).ok)
    assert.equal(rx.getStats().queuedInbound, 2)
    assert.deepEqual(executed, ['first'])
    gate.resolve()
    await Promise.all(['first', 'third', 'fourth'].map(async id => {
      const done = await wait(id)
      assert.equal(done.state, 'completed')
      assert.equal(done.resultText, 'done-' + id)
    }))
    assert.deepEqual(executed, ['first', 'third', 'fourth'])
    const cached = await run('first')
    assert.ok(cached.ok && cached.deduplicated && cached.remoteJobId === initial.remoteJobId)
    assert.equal(cached.receipt.resultText, 'done-first')
    assert.equal(rx.getStats().executorInvocations, 3)
    assert.equal(rx.getStats().peakActiveSlots, 1)
    assert.equal(rx.getStats().queuedInbound, 0)
    assert.equal(rx.getStats().activeSlots, 0)
  } finally {
    gate.resolve()
    await Promise.all([sender.close(), receiver?.close()])
  }
}

/** A host's `health` as today's plugin adds to it: tasks stay on subscription quota. */
const quotaOnly = (body: unknown, reply: unknown) => (body as { kind?: string }).kind === 'health' ? { ...reply as object, subscriptionOnly: true } : reply

async function profiles(dir: string) {
  const { parseSubscriptionArgs, createSubscriptionClient } = await import('../src/subscription-cli.ts')
  const { saveDevice, loadDevice, deviceRecordPath } = await import('../src/remembered-device.ts')
  const { DeviceBinding } = await import('../src/remembered-host.ts')
  const { RememberedClient } = await import('../src/remembered-client.ts')
  const { JobStore } = await import('../src/store.ts')
  const { Runner } = await import('../src/runner.ts')
  const { jobs } = await import('../src/job-api.ts')
  const { listenLocal } = await import('../src/local-link.ts')
  const db = new JobStore(':memory:')
  const finish = Promise.withResolvers<void>()
  const running = new Map<string, AbortSignal>()
  const cleanup: Array<() => void | Promise<void>> = []
  const names = ['claude-code', 'codex', 'cursor', 'opencode']

  async function connect(profile: string) {
    const session = 'session-' + profile
    const device = saveDevice(dir, session, true, { profile })
    if (posix) assert.equal(statSync(deviceRecordPath(dir, profile)).mode & 0o777, 0o600)
    const binding = new DeviceBinding(dir, device, profile)
    const scope = binding.scopeFor('local', 'in')
    assert.equal(scope, 'v2/local/in/' + device.id + '/' + session)
    const runner = new Runner(db, scope, {
      acquire: async () => session,
      async run(id, _text, signal, emit) {
        running.set(id, signal)
        emit('progress', { status: 'started' })
        await Promise.race([finish.promise, once(signal, 'abort')])
        return signal.aborted ? { stopReason: 'cancelled', text: '' } : { stopReason: 'end_turn', text: 'done-' + profile }
      },
    }, { session, workers: { slots: () => 1, maxQueued: 8 } })
    cleanup.push(() => runner.stop())
    const listener = await listenLocal({
      name: binding.name, deviceKey: binding.key, onPair: async peer => binding.accept(peer.id),
      handle: async (peer, body) => quotaOnly(body, await jobs(runner, body, {
        desktop: true, live: true, from: peer, canWrite: binding.authorize(peer), sessionId: session,
        grantScope: scope, mayDispatch: () => binding.current() && binding.write,
        route: async () => { throw Error('Unexpected route') },
      })),
    })
    const options = parseSubscriptionArgs(['--remembered', '--profile', profile])
    assert.deepEqual(options, { remembered: true, profile })
    const client = createSubscriptionClient(options, dir)
    assert.ok(client instanceof RememberedClient)
    cleanup.push(() => listener.close(), () => client.close())
    return { profile, session, binding, client, runner }
  }
  try {
    const clients: Awaited<ReturnType<typeof connect>>[] = []
    for (const profile of names) clients.push(await connect(profile))
    const live = await Promise.all(clients.map(async c => {
      const job = await c.client.handle({ kind: 'submit', requestId: 'same-id', text: 'same text' })
      assert.ok(job && typeof job === 'object' && 'id' in job && typeof job.id === 'string')
      return { ...c, id: job.id }
    }))
    assert.equal(new Set(live.map(c => c.id)).size, 4)
    await until(() => running.size === 4, 'four active profiles')
    await Promise.all(live.map(async ({ client, runner, id }) => {
      const [status, events, list] = await Promise.all([
        client.handle({ kind: 'status', id }), client.handle({ kind: 'events', id, after: 0 }),
        client.handle({ kind: 'list', requestId: 'same-id' }),
      ])
      assert.ok(status && typeof status === 'object' && 'state' in status && status.state === 'running')
      assert.ok(Array.isArray(events) && events.length > 0)
      assert.ok(Array.isArray(list))
      assert.deepEqual(list.map(job => job.id), [id])
      assert.equal(db.countJobs(runner.scope), 1)
    }))
    await Promise.all(live.map(async ({ client, runner, session }) => {
      const extra = await client.handle({ kind: 'submit', requestId: 'queued', text: 'queue' })
      assert.ok(extra && typeof extra === 'object' && 'id' in extra && typeof extra.id === 'string')
      const id = extra.id
      assert.equal(runner.status(id).state, 'queued')
      const [reply] = await Promise.all([
        client.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: limit }),
        client.handle({ kind: 'cancel', id }),
      ])
      assert.ok(reply && typeof reply === 'object' && 'job' in reply)
      const job = reply.job
      assert.ok(job && typeof job === 'object' && 'state' in job && job.state === 'cancelled')
      assert.equal(runner.status(id).error, 'NOT_SENT')
      assert.equal(running.get(session)?.aborted, false)
    }))
    const [removed, ...others] = live
    removed.binding.revoke()
    for (const c of live) c.runner.interruptDenied()
    assert.equal(loadDevice(dir, removed.profile), undefined)
    assert.equal(running.get(removed.session)?.aborted, true)
    assert.equal(removed.runner.status(removed.id).error, 'PAIR_REVOKED')
    for (const c of others) {
      assert.equal(loadDevice(dir, c.profile)?.id, c.binding.device.id)
      assert.equal(running.get(c.session)?.aborted, false)
      assert.equal(c.runner.status(c.id).state, 'running')
    }
    const waits = others.map(({ client, id }) => client.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: limit }))
    const [results] = await Promise.all([
      Promise.all(waits),
      others[0].client.handle({ kind: 'cancel', id: others[0].id }).then(() => finish.resolve()),
    ])
    results.forEach((result, i) => {
      assert.ok(result && typeof result === 'object' && 'job' in result)
      const job = result.job
      assert.ok(job && typeof job === 'object' && 'id' in job && 'state' in job)
      assert.equal(job.id, others[i].id)
      assert.equal(job.state, i === 0 ? 'cancelled' : 'completed')
      if (i > 0) assert.ok('result' in job && job.result === 'done-' + others[i].profile)
    })
  } finally {
    finish.resolve()
    for (const close of cleanup.reverse()) await close()
    db.close()
  }
}

if (process.argv[2] === '--hb-112') {
  if (posix) assert.equal(homedir(), process.argv[3])
  await worker(process.argv[3])
} else {
  const test: (name: string, fn: () => Promise<void>) => unknown =
    process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test
  for (const cap of [3, 2]) {
    test('A-B-C-A: BRIDGE_LOOP at hop 3, receiver ceiling ' + cap,
      () => isolated(dir => topology(dir, 'loop', cap)))
  }
  test('A-B-C: relay loss, revoke and restart on the original ledgers',
    () => isolated(dir => topology(dir, 'hold', 3)))
  for (const kind of ['capacity', 'profiles'] as const) {
    test('local-link: ' + kind, () => isolated(dir => single(dir, kind)))
  }
  test('ACP: changed billing refuses every prompt', () => isolated(dir => acpBilling(dir, false)))
  test('ACP: policy read exception reports BILLING_UNVERIFIED', () => isolated(dir => acpBilling(dir, true)))
  for (const windows of [true, false]) {
    test('init: eight clients on ' + (windows ? 'Windows' : 'POSIX'), () => config(windows))
  }
}
