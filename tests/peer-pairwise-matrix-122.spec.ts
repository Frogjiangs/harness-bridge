/**
 * Six harness roles as separate OS processes over the real device-key local-link
 * (Unix domain sockets on Linux, named pipes on Windows). Offline, no model, no network.
 *
 * Cost stays linear in roles: a ring plus a star is 9 pairs (18 directions), not the full
 * 30-direction mesh. Each scenario has a private HOME, and all its processes share it.
 *
 * CLI scenarios run the packaged dsh-bridge.mjs + peer-bridge.mjs, bundled once per file.
 * `peer send` is limited to one hop, so the 3 and 4 hop chains and the reconnect case fork
 * this file and drive src/peer-link-transport.ts directly.
 */
import assert from 'node:assert/strict'
import { fork, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { InboundExecutor } from '../src/peer-coordinator.ts'
import type { PeerNode } from '../src/peer-link-transport.ts'

const roles = ['claude-code', 'codex', 'hermes', 'pi', 'oh-my-pi', 'openclaw'] as const
type Role = typeof roles[number]
type Edge = { from: Role; to: Role }
type Json = Record<string, unknown>

const self = fileURLToPath(import.meta.url)
const windows = process.platform === 'win32'
const width = windows ? 6 : Math.max(4, Math.min(24, availableParallelism()))
const tail = (text: string) => text.length > 1_500 ? '…' + text.slice(-1_500) : text || '-'
const reason = (error: unknown) => error instanceof Error ? error.stack ?? error.message : String(error)

async function limited<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await run(items[i])
    }
  }))
  return results
}

// ---- Processes. An unexpected exit is always reported with its exit code and both streams. ----

class Proc {
  readonly label: string
  readonly child: ChildProcess
  readonly done: Promise<void>
  out = ''
  err = ''

  constructor(label: string, child: ChildProcess) {
    this.label = label
    this.child = child
    child.stdout!.setEncoding('utf8').on('data', (text: string) => { this.out += text })
    child.stderr!.setEncoding('utf8').on('data', (text: string) => { this.err += text })
    this.done = new Promise(resolve => {
      child.once('close', () => resolve())
      child.once('error', error => { this.err += reason(error); resolve() })
    })
  }

  get exited() { return this.child.exitCode !== null || this.child.signalCode !== null || this.child.pid === undefined }

  describe() {
    const { pid, exitCode, signalCode } = this.child
    return `- ${this.label} · pid ${pid ?? '-'} · ${this.exited ? `exit ${signalCode ?? exitCode ?? '-'}` : 'running'}` +
      `\n  stdout ${tail(this.out.trimEnd())}\n  stderr ${tail(this.err.trimEnd())}`
  }

  /** Wait for a line, but never outlive the process that has to print it. */
  async ready(code: string) {
    if (!this.out.includes('\n')) {
      await Promise.race([this.done, new Promise<void>(resolve => {
        this.child.stdout!.on('data', () => { if (this.out.includes('\n')) resolve() })
      })])
    }
    if (this.exited) await this.done
    assert.ok(!this.exited && this.out.includes('\n'), 'Exited before ' + code + '\n' + this.describe())
    assert.equal((JSON.parse(this.out.split('\n')[0]) as Json).code, code, this.describe())
  }

  async finish(status: number, code: string): Promise<Json> {
    await this.done
    assert.equal(this.child.exitCode, status, 'Unexpected exit\n' + this.describe())
    assert.equal(this.err, '', this.describe())
    const reply = JSON.parse(this.out.trim().split('\n').at(-1)!) as Json
    assert.equal(reply.code, code, this.describe())
    return reply
  }

  /** Windows has no POSIX signals. The preload turns a stdin line into the same Node event. */
  terminate() {
    if (windows) this.child.stdin!.write('SIGTERM')
    else this.child.kill('SIGTERM')
  }
}

// ---- Packaged entries and two small helpers, written once per file ----

let kit = ''
const kitFile = (name: string) => join(kit, name)

// Records only this process's own socket writes, so both ends together cover both directions.
// The ACP child uses plain stdio pipes and is not tapped. Also ends the process with its parent.
const preload = `
import { appendFileSync, lstatSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { dirname } from 'node:path'
const { HB122_WIRE: wire, HB122_ENDPOINTS: endpoints } = process.env
const tap = socket => {
  const write = socket.write
  socket.write = function (chunk, ...rest) { appendFileSync(wire, chunk); return write.call(this, chunk, ...rest) }
}
const { createConnection, createServer } = net
net.createConnection = (options, ...rest) => {
  const { path } = options, seen = { path }
  if (process.platform !== 'win32') {
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (file) Object.assign(seen, { socket: file.isSocket(), mode: file.mode & 0o777, dirMode: lstatSync(dirname(path)).mode & 0o777 })
  }
  appendFileSync(endpoints, JSON.stringify(seen) + '\\n')
  const socket = createConnection(options, ...rest)
  tap(socket)
  return socket
}
net.createServer = (...args) => createServer(...args).prependListener('connection', tap)
syncBuiltinESMExports()
process.stdin.on('data', signal => process.emit(signal.toString())).on('end', () => process.exit(70)).unref()
`

// Which text actually reached which receiver's agent. The static import attaches the agent's
// own stdin listener first, in the same tick, so neither listener can miss a line.
const agent = (peer: string) => `
import ${JSON.stringify(pathToFileURL(peer).href)}
import { appendFileSync } from 'node:fs'
const log = process.argv[2]
const note = value => appendFileSync(log, JSON.stringify(value) + '\\n')
let buffer = ''
note({ pid: process.pid })
process.stdin.on('data', chunk => {
  const lines = (buffer + chunk).split('\\n')
  buffer = lines.pop()
  for (const line of lines) {
    if (!line.trim()) continue
    const { method, params } = JSON.parse(line)
    if (method === 'session/prompt') note({ prompt: params.prompt.map(block => block.text).join('') })
  }
})
`

async function buildKit() {
  kit = realpathSync(mkdtempSync(join(tmpdir(), 'hb122k-')))
  const { buildConnector } = await import(/* @vite-ignore */ new URL('../scripts/build-connector.mjs', import.meta.url).href)
  const built = await buildConnector({ version: '0.5.6', release: true, out: kit })
  assert.deepEqual([built.findings.errors, built.findings.warnings, built.missing], [[], [], []])
  assert.deepEqual(readdirSync(kit).sort(),
    ['doctor.mjs', 'dsh-bridge.mjs', 'owner-device.mjs', 'peer-bridge.mjs'])
  writeFileSync(kitFile('preload.mjs'), preload)
  writeFileSync(kitFile('agent.mjs'), agent(join(import.meta.dirname, 'fixtures', 'acp-peer.mjs')))
}

// ---- One isolated directory per scenario, with a deadline shorter than the runner's ----

class Box {
  readonly base = realpathSync(mkdtempSync(join(tmpdir(), 'hb122-')))
  readonly wire = join(this.base, 'wire.bin')
  readonly endpoints = join(this.base, 'endpoints.jsonl')
  readonly procs: Proc[] = []
  readonly agents: string[] = []
  readonly expired = new AbortController()
  readonly #steps: { name: string; at: number }[] = [{ name: 'setup', at: performance.now() }]

  set step(name: string) { this.#steps.push({ name, at: performance.now() }) }
  /** Every step with its duration. The last one is where the scenario stopped. */
  get timeline() {
    return this.#steps.map(({ name, at }, i) =>
      `${name} ${Math.round((this.#steps[i + 1]?.at ?? performance.now()) - at)} ms`).join('\n  ')
  }

  env(): NodeJS.ProcessEnv {
    return {
      ...(windows ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: this.base, USERPROFILE: this.base, TMPDIR: this.base, TEMP: this.base, TMP: this.base,
      DSH_HOME: join(this.base, 'dsh'), HB_LANG: 'en',
      HB122_WIRE: this.wire, HB122_ENDPOINTS: this.endpoints,
    }
  }

  track(label: string, child: ChildProcess) {
    const proc = new Proc(label, child)
    this.procs.push(proc)
    return proc
  }

  cli(label: string, args: readonly string[]) {
    return this.track(label, spawn(process.execPath, [
      '--disable-warning=ExperimentalWarning', '--import', pathToFileURL(kitFile('preload.mjs')).href,
      kitFile('dsh-bridge.mjs'), 'peer', ...args, '--json', ...(windows ? ['--private-dir-verified'] : []),
    ], { cwd: this.base, env: this.env(), windowsHide: true, stdio: 'pipe' }))
  }

  /** Poll a condition, failing at once if a process it depends on has exited. */
  async until(what: string, check: () => boolean | Promise<boolean>, needs: readonly Proc[]) {
    for (;;) {
      this.expired.signal.throwIfAborted()
      const dead = needs.find(proc => proc.exited)
      if (await check()) return
      if (dead) {
        await dead.done
        throw Error('Exited while waiting for ' + what + '\n' + dead.describe())
      }
      await delay(20, undefined, { signal: this.expired.signal })
    }
  }

  /** Kill what is left, remove the directory, and return the pids of agents that did not exit. */
  async dispose() {
    for (const proc of this.procs) if (!proc.exited) proc.child.kill('SIGKILL')
    await Promise.all(this.procs.map(proc => proc.done))
    // An agent exits when its stdin closes. Wait for it, never signal a pid we do not own.
    const pids = this.agents.flatMap(notes).flatMap(note => note.pid ?? [])
    for (let i = 0; i < 150 && pids.some(alive); i++) await delay(20)
    const left = pids.filter(alive)
    rmSync(this.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    return left
  }
}

function alive(pid: number) {
  try { process.kill(pid, 0) } catch { return false }
  if (process.platform !== 'linux') return true
  // An exited orphan can stay a zombie when the job's container has no init to reap it.
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')) } catch { return false }
}

function notes(log: string): { pid?: number; prompt?: string }[] {
  if (!existsSync(log)) return []
  // The last line may still be in flight.
  return readFileSync(log, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line))
}
const prompts = (log: string) => notes(log).flatMap(note => note.prompt ?? [])

// ---- A pairing directory: one device key, two independent directions ----

class Pairing {
  readonly box: Box
  readonly a: Role
  readonly b: Role
  readonly dir: string
  readonly work: string
  readonly #tag = 'm' + randomBytes(5).toString('hex')

  constructor(box: Box, a: Role, b: Role) {
    this.box = box
    this.a = a
    this.b = b
    this.dir = join(box.base, `${a}+${b}`)
    this.work = join(box.base, `work-${a}+${b}`)
    mkdirSync(this.work)
  }

  get key() { return readFileSync(join(this.dir, 'key.bin')) }
  #alias(from: Role) { return this.#tag + (from === this.a ? 'f' : 'r') }
  log(from: Role) { return join(this.box.base, `${this.#alias(from)}.jsonl`) }
  ledger(from: Role, side: 'in' | 'out') { return join(this.dir, `${from === this.a ? 'forward' : 'reverse'}-${side}.sqlite`) }

  #run(name: string, edge: string, args: readonly string[]) {
    return this.box.cli(`${name} ${edge}`, [name, '--dir', this.dir, ...args])
  }
  pair(direction: 'in' | 'out' | 'both', billing?: string, exportKey = false) {
    return this.#run('pair', `${this.a}+${this.b}`, ['--instance', this.a, '--peer', this.b, '--direction', direction,
      '--workspace', this.work, ...(billing ? ['--billing', billing] : []),
      ...(exportKey ? ['--export-key-file', join(this.dir, 'key.bin')] : [])])
  }
  serve({ from, to }: Edge) {
    const log = this.log(from)
    if (!this.box.agents.includes(log)) this.box.agents.push(log)
    return this.#run('serve', `${from}→${to}`, ['--instance', to, '--peer', from,
      '--alias', this.#alias(from), '--peer-alias', this.#alias(from) + '-sender', '--cwd', this.work,
      '--acp-cmd', process.execPath, '--acp-arg', kitFile('agent.mjs'), '--acp-arg', log])
  }
  send({ from, to }: Edge, text: string, dryRun = false) {
    return this.#run('send', `${from}→${to}`, ['--to', to, '--peer-alias', this.#alias(from), '--cwd', this.work,
      '--text', text, ...(dryRun ? ['--dry-run'] : [])])
  }
  revoke(peer: Role, direction?: 'in' | 'out') {
    return this.#run('revoke', peer, ['--peer', peer, ...(direction ? ['--direction', direction] : [])])
  }
  status() { return this.#run('status', `${this.a}+${this.b}`, []) }
}

async function open(box: Box, a: Role, b: Role, billing: string) {
  const link = new Pairing(box, a, b)
  const reply = await link.pair('both', billing, true).finish(0, 'PAIRED')
  assert.match(String(reply.checkCode), /^\d{6}$/)
  assert.equal(reply.billingSource, billing)
  return link
}
async function serving(link: Pairing, edge: Edge) {
  const server = link.serve(edge)
  await server.ready('SERVING')
  return server
}
async function stop(servers: readonly Proc[]) {
  for (const server of servers) server.terminate()
  await Promise.all(servers.map(server => server.finish(0, 'CLOSED')))
}
async function rows(file: string, sql: string): Promise<Json[]> {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try { return db.prepare(sql).all().map(row => ({ ...row })) } finally { db.close() }
}

/** Device keys never leave the ledger directory. Task and result text never cross the socket in clear. */
function checkSecrecy(box: Box, links: readonly Pairing[], bodies: readonly string[]) {
  const wire = readFileSync(box.wire)
  // Positive control: the handshake is clear text by design, so the tap did see this traffic.
  assert.ok(wire.includes('"t":"commit"') && wire.includes('"t":"reveal"'), 'socket tap recorded no handshake')
  const printed = box.procs.map(proc => proc.out + proc.err).join('\n')
  const beacons = links.flatMap(link => readdirSync(link.dir).filter(name => name.endsWith('.json'))
    .map(name => readFileSync(join(link.dir, name), 'utf8'))).join('\n')
  for (const { key, dir } of links) {
    assert.ok(!wire.includes(key), 'raw device key on the socket')
    for (const form of ['hex', 'base64', 'base64url'] as const) {
      for (const [where, text] of [['socket', wire], ['output', printed], ['beacon', beacons]] as const) {
        assert.ok(!text.includes(key.toString(form)), `${form} device key in ${where}`)
      }
    }
    assert.ok(!printed.includes(dir) && !printed.includes(JSON.stringify(dir).slice(1, -1)), 'state directory in output')
  }
  for (const body of bodies) {
    assert.ok(!wire.includes(body), 'clear task or result text on the socket: ' + body)
    assert.ok(!beacons.includes(body), 'task text in a discovery beacon')
    const holders = box.procs.filter(proc => (proc.out + proc.err).includes(body)).map(proc => proc.label)
    assert.ok(holders.length <= 1 && holders.every(label => label.startsWith('send ')), body + ' printed by ' + holders.join())
  }
  const endpoints = readFileSync(box.endpoints, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Json)
  assert.ok(endpoints.length > 0)
  for (const seen of endpoints) {
    if (windows) assert.match(String(seen.path), /^\\\\\.\\pipe\\harness-bridge-link-v1-/)
    else if (seen.socket !== undefined) { // Absent when a revocation control socket has no live owner.
      assert.deepEqual([seen.socket, seen.mode, seen.dirMode], [true, 0o600, 0o700], String(seen.path))
      assert.ok(Buffer.byteLength(String(seen.path)) <= 103)
    }
  }
  if (!windows) {
    assert.ok(endpoints.some(seen => seen.socket === true))
    for (const link of links) {
      assert.equal(statSync(link.dir).mode & 0o777, 0o700)
      for (const name of readdirSync(link.dir)) {
        // A beacon refresh or a closing ledger may remove its temporary file at any time.
        const file = statSync(join(link.dir, name), { throwIfNoEntry: false })
        if (file) assert.equal(file.mode & 0o777, 0o600, name)
      }
    }
  }
}

// ---- Scenarios on the packaged CLI ----

/** (a) and the wide half of (c): ring + star, all 18 directions at once, then without codex. */
async function mesh(box: Box) {
  const pairs = new Map<string, [Role, Role]>()
  const join2 = (a: Role, b: Role) => { pairs.set([a, b].sort().join(), [a, b]) }
  roles.forEach((role, i) => join2(role, roles[(i + 1) % roles.length]))
  roles.slice(1).forEach(role => join2(roles[0], role))
  assert.equal(pairs.size, 9)

  box.step = 'pair 9 directories'
  const links = await limited([...pairs.values()], ([a, b]) => open(box, a, b, 'local'))
  assert.equal(new Set(links.map(link => link.key.toString('hex'))).size, 9)
  const edges = links.flatMap(link => [{ link, from: link.a, to: link.b }, { link, from: link.b, to: link.a }])

  box.step = 'start 18 receivers'
  const servers = await limited(edges, edge => serving(edge.link, edge))

  const bodies: string[] = []
  const round = (name: string, blocked: (edge: Edge) => boolean) => Promise.all(edges.map(async edge => {
    const text = `${name} ${edge.from} to ${edge.to} ${randomBytes(4).toString('hex')}`
    bodies.push(text)
    const sender = edge.link.send(edge, text)
    if (blocked(edge)) {
      await sender.finish(2, 'OUT_DISABLED')
      return { edge, text, edgeId: undefined }
    }
    const reply = await sender.finish(0, 'COMPLETED')
    assert.equal(reply.resultText, 'echo: ' + text, sender.describe())
    return { edge, text, edgeId: String(reply.edgeId) }
  }))

  box.step = 'dispatch 18 directions at once'
  const before = await round('first', () => false)

  const status = (pending: number, online: number) => limited(links, async link => {
    const reply = await link.status().finish(0, 'STATUS')
    const revoked = cut.includes(link)
    assert.deepEqual([reply.grants, reply.pending, reply.edges], [revoked ? 0 : 2, revoked ? pending : 0, []])
    assert.equal((reply.peers as string[]).length, online)
  })

  box.step = 'revoke codex in both of its pairings'
  const codex = (edge: Edge) => edge.from === 'codex' || edge.to === 'codex'
  const cut = links.filter(link => link.a === 'codex' || link.b === 'codex')
  assert.equal(cut.length, 2)
  // Both directions close at once. The outgoing one is confirmed by its live receiver. The other
  // side of the incoming one was a one-shot sender, so its confirmation waits until it returns.
  await Promise.all(cut.map(async link => {
    const reply = await link.revoke('codex').finish(3, 'REVOKE_PENDING')
    assert.deepEqual([reply.localRevoked, reply.peerNotified], [true, false])
  }))
  await status(1, 2)

  box.step = 'dispatch again: 4 codex directions refused, 14 others unaffected'
  const after = await round('second', codex)
  assert.equal(after.filter(({ edgeId }) => !edgeId).length, 4)

  checkSecrecy(box, links, bodies)

  box.step = 'stop receivers'
  await stop(servers)

  box.step = 'codex returns as a sender: still refused, and the pending confirmation is settled'
  await Promise.all(edges.filter(edge => edge.from === 'codex')
    .map(edge => edge.link.send(edge, 'late').finish(2, 'OUT_DISABLED')))
  await status(0, 0)

  box.step = 'compare both ledgers and the agent log of every direction'
  for (const edge of edges) {
    const { link, from, to } = edge
    const sent = [...before, ...after].filter(job => job.edge === edge && job.edgeId)
    const label = `${from}→${to}`
    assert.deepEqual(prompts(link.log(from)), sent.map(job => job.text), label + ' agent')
    const order = ' ORDER BY created_at, rowid'
    const inbound = await rows(link.ledger(from, 'in'),
      'SELECT edge_id, origin_id, peer_instance_id, trace_json, hop, state, root_job_id FROM inbound_edges' + order)
    const outbound = await rows(link.ledger(from, 'out'),
      'SELECT edge_id, peer_instance_id, state, root_job_id FROM outbound_edges' + order)
    assert.deepEqual(outbound.map(row => [row.edge_id, row.peer_instance_id, row.state]),
      sent.map(job => [job.edgeId, to, 'completed']), label + ' outbound')
    assert.deepEqual(inbound, outbound.map(row => ({
      edge_id: row.edge_id, origin_id: from, peer_instance_id: from, trace_json: JSON.stringify([from]),
      hop: 1, state: 'completed', root_job_id: row.root_job_id,
    })), label + ' inbound')
  }
}

/** (c) A one-way revocation stops that direction's running task. The opposite task keeps running. */
async function oneWay(box: Box) {
  box.step = 'pair and start'
  const link = await open(box, 'hermes', 'pi', 'local')
  const forward: Edge = { from: 'hermes', to: 'pi' }, reverse: Edge = { from: 'pi', to: 'hermes' }
  const servers = await Promise.all([serving(link, forward), serving(link, reverse)])

  box.step = 'one running task in each direction'
  const stopped = link.send(forward, 'hang:forward'), kept = link.send(reverse, 'slow:120')
  await box.until('both agents to receive their prompt',
    () => prompts(link.log('hermes')).length === 1 && prompts(link.log('pi')).length === 1, [...servers, stopped, kept])

  box.step = 'hermes revokes out only'
  assert.equal((await link.revoke('pi', 'out').finish(0, 'REVOKED')).peerNotified, true)
  await stopped.finish(130, 'CANCELLED')
  const reply = await kept.finish(0, 'COMPLETED')
  assert.equal(String(reply.resultText).split(';').length, 121)

  box.step = 'only the revoked direction is closed'
  const [, next] = await Promise.all([
    link.send(forward, 'blocked').finish(2, 'OUT_DISABLED'),
    link.send(reverse, 'still open').finish(0, 'COMPLETED'),
  ])
  assert.equal(next.resultText, 'echo: still open')
  assert.equal((await link.status().finish(0, 'STATUS')).grants, 1)
  assert.deepEqual(prompts(link.log('hermes')), ['hang:forward'])
  assert.deepEqual(prompts(link.log('pi')), ['slow:120', 'still open'])
  await stop(servers)
}

/** (d) Billing is checked per direction, before any socket or agent process exists. */
async function billing(box: Box) {
  box.step = 'subscription out, payg in, on the same device key'
  const link = new Pairing(box, 'claude-code', 'openclaw')
  const forward: Edge = { from: 'claude-code', to: 'openclaw' }, reverse: Edge = { from: 'openclaw', to: 'claude-code' }
  await link.pair('out', 'subscription', true).finish(0, 'PAIRED')
  await link.pair('in', 'payg').finish(0, 'PAIRED')
  const unknown = new Pairing(box, 'codex', 'openclaw')
  await unknown.pair('both').finish(0, 'PAIRED')

  box.step = 'payg and unknown sources are refused at both ends'
  const undecided: Edge = { from: 'codex', to: 'openclaw' }
  await Promise.all([
    link.send(reverse, 'must not run').finish(2, 'PAYG'),
    link.serve(reverse).finish(2, 'PAYG'),
    unknown.send(undecided, 'must not run').finish(2, 'BILLING_UNVERIFIED'),
    unknown.serve(undecided).finish(2, 'BILLING_UNVERIFIED'),
  ])
  assert.equal((await link.send(reverse, 'preview', true).finish(0, 'DRY_RUN')).billingSource, 'payg')
  // A later pair command cannot quietly turn payg into an allowed source, or the reverse.
  await link.pair('in', 'subscription').finish(2, 'PROFILE_CONFLICT')
  await link.pair('out', 'payg').finish(2, 'PROFILE_CONFLICT')
  assert.ok(!existsSync(box.wire), 'a refused task opened a socket')
  assert.deepEqual(box.agents.flatMap(notes), [], 'a refused task started an agent')

  box.step = 'the subscription direction still works'
  const server = await serving(link, forward)
  assert.equal((await link.send(forward, 'covered').finish(0, 'COMPLETED')).resultText, 'echo: covered')
  assert.equal((await link.status().finish(0, 'STATUS')).grants, 1)
  await link.send(reverse, 'must not run').finish(2, 'PAYG')
  assert.deepEqual(box.agents.flatMap(prompts), ['covered'])
  await stop([server])
}

/** (d) A killed receiver leaves "Needs check" on both sides. A restart accepts new work and replays nothing. */
async function receiverCrash(box: Box) {
  box.step = 'pair and start'
  const edge: Edge = { from: 'pi', to: 'oh-my-pi' }
  const link = await open(box, edge.from, edge.to, 'local')
  const crashed = await serving(link, edge)

  box.step = 'kill the receiver during a task'
  const sender = link.send(edge, 'hang:crash')
  await box.until('the agent to receive its prompt', () => prompts(link.log('pi')).length === 1, [crashed, sender])
  crashed.child.kill('SIGKILL')
  await crashed.done
  const lost = await sender.finish(3, 'NEEDS_CHECK')
  assert.equal(lost.state, 'uncertain')

  const open3 = async () => {
    const reply = await link.status().finish(0, 'STATUS')
    return (reply.edges as Json[]).map(row => [row.edgeId, row.direction, row.state]).sort()
  }
  const uncertain = [[lost.edgeId, 'in', 'uncertain'], [lost.edgeId, 'out', 'uncertain']]

  box.step = 'restart on the same alias, ledger and key'
  const server = await serving(link, edge)
  assert.deepEqual(await open3(), uncertain)
  assert.equal((await link.send(edge, 'after restart').finish(0, 'COMPLETED')).resultText, 'echo: after restart')
  // Nobody can prove how the interrupted task ended, so it stays visible until a person checks it.
  assert.deepEqual(await open3(), uncertain)
  assert.deepEqual(prompts(link.log('pi')), ['hang:crash', 'after restart'])
  await stop([server])
}

// ---- Relay chains. Each role is a forked process that owns one listener per neighbour. ----

type Link = Edge & { alias: string; key: Uint8Array; maxHops: number; ceiling: number }
type Seen = { text: string; trace: string[]; hop: number; code: string }
type Command =
  | { op: 'open'; incoming?: Link; outgoing?: Link }
  | { op: 'start' | 'finish' | 'edge'; text: string }
  | { op: 'reconnect' | 'seen' | 'close' }
type EdgeView = { state: string; resultText?: string; errorCode?: string }
type Observed = { seen: Seen[]; invocations: number; active: number }

const generation = 1
const workspaceRef = 'work'
const grantId = ({ from, to }: Edge) => `${from}.${to}`

async function peerProcess(base: string) {
  const { createPeerNode } = await import('../src/peer-link-transport.ts')
  const { nextHop } = await import('./fixtures/next-hop.ts')
  const seen: Seen[] = []
  let incoming: Link | undefined, outgoing: Link | undefined
  let inbound: PeerNode | undefined, outbound: PeerNode | undefined

  const execute: InboundExecutor = async ({ envelope, localJobId, text, signal }) => {
    const entry: Seen = { text, trace: [...envelope.trace], hop: envelope.hop, code: '' }
    seen.push(entry)
    if (text === 'hold') {
      if (!signal.aborted) await once(signal, 'abort')
      entry.code = String(signal.reason)
      return { state: 'cancelled' }
    }
    if (!outgoing) return { text: 'done ' + text }
    const { from, to } = outgoing
    const next = nextHop(envelope, {
      self: from, parentJobId: localJobId, edgeId: from + '.' + text, grantId: grantId(outgoing), generation, workspaceRef,
    })
    const receipt = await outbound!.transport.sendDispatch(to, { envelope: next, text })
    entry.code = receipt.ok ? 'ACCEPTED' : receipt.code
    return { text: entry.code }
  }

  async function node(link: Link, side: 'in' | 'out') {
    const out = side === 'out'
    const created = await createPeerNode({
      alias: link.alias + (out ? 's' : 'r'), peerAlias: link.alias + (out ? 'r' : 's'), deviceKey: link.key,
      instanceId: out ? link.from : link.to, peerInstanceId: out ? link.to : link.from,
      discoveryDir: join(base, 'd'), privateDirVerified: true, dbPath: join(base, `${link.alias}-${side}.sqlite`),
      maxSlots: 1, maxInboundQueued: 2, stopTimeoutMs: 2_500,
      executor: out ? async () => { throw Error('Unexpected inbound task') } : execute,
    })
    const direction = out ? 'outbound' : 'inbound'
    if (!created.coordinator.getGrant(grantId(link), direction)) {
      created.coordinator.registerGrant({
        grantId: grantId(link), direction, peerInstanceId: out ? link.to : link.from, generation,
        workspaceRefs: [workspaceRef], maxHops: out ? link.maxHops : link.ceiling,
      })
    }
    return created
  }

  const view = ({ state, resultText, errorCode }: EdgeView): EdgeView => ({ state, resultText, errorCode })
  async function perform(command: Command): Promise<unknown> {
    switch (command.op) {
      case 'open':
        ({ incoming, outgoing } = command)
        if (incoming) inbound = await node(incoming, 'in')
        if (outgoing) outbound = await node(outgoing, 'out')
        return process.pid
      case 'start':
        return outbound!.coordinator.dispatchToPeer({
          peerInstanceId: outgoing!.to, grantId: grantId(outgoing!), edgeId: command.text, rootJobId: 'root-' + command.text,
          generation, workspaceRef, text: command.text, maxHops: outgoing!.maxHops,
        })
      case 'finish':
        return view(await outbound!.coordinator.waitForOutboundEdge(outgoing!.to, grantId(outgoing!), command.text, 8_000))
      case 'edge':
        return view(outbound!.coordinator.getOutboundEdge(outgoing!.to, grantId(outgoing!), command.text)!)
      case 'reconnect': return outbound!.connect()
      case 'seen': {
        const stats = inbound?.coordinator.getStats()
        return { seen, invocations: stats?.executorInvocations ?? 0, active: stats?.activeSlots ?? 0 } satisfies Observed
      }
      case 'close':
        await Promise.all([inbound?.close(), outbound?.close()])
    }
  }
  process.on('message', ({ id, command }: { id: number; command: Command }) => {
    void perform(command).then(
      value => process.send!({ id, value }, () => { if (command.op === 'close') process.disconnect() }),
      error => process.send!({ id, error: reason(error) }),
    )
  })
  // The runner is gone or finished with us. Nothing may keep this process alive.
  process.once('disconnect', () => { void perform({ op: 'close' }).finally(() => process.exit()) })
}

function start(box: Box, role: Role) {
  const proc = box.track('peer ' + role, fork(self, ['--hb-peer-122', box.base], {
    cwd: box.base, env: box.env(), execArgv: ['--disable-warning=ExperimentalWarning'], serialization: 'advanced', silent: true,
  }))
  const waiting = new Map<number, PromiseWithResolvers<unknown>>()
  let id = 0
  proc.child.on('message', message => {
    const reply = message as { id: number; value?: unknown; error?: string }
    const caller = waiting.get(reply.id)
    waiting.delete(reply.id)
    if (reply.error !== undefined) caller?.reject(Error(`${proc.label}: ${reply.error}`))
    else caller?.resolve(reply.value)
  })
  void proc.done.then(() => {
    for (const caller of waiting.values()) caller.reject(Error('Exited before replying\n' + proc.describe()))
    waiting.clear()
  })
  async function ask<T = unknown>(command: Command): Promise<T> {
    if (proc.exited) {
      await proc.done
      throw Error(`Exited before ${command.op}\n` + proc.describe())
    }
    const caller = Promise.withResolvers<unknown>()
    waiting.set(++id, caller)
    proc.child.send({ id, command })
    return await caller.promise as T
  }
  async function close() {
    await ask({ op: 'close' })
    await proc.done
    assert.equal(proc.child.exitCode, 0, proc.describe())
    assert.equal(proc.err, '', proc.describe())
  }
  return { role, proc, ask, close }
}

const connect = (from: Role, to: Role, maxHops = 1, ceiling = maxHops): Link =>
  ({ from, to, maxHops, ceiling, alias: 'c' + randomBytes(5).toString('hex'), key: randomBytes(32) })

/**
 * (b) The last receiver's ceiling is one below the arriving hop, so its hop limit is broken in every case.
 * Only a target already in the trace may report BRIDGE_LOOP. The open chain is the control for that.
 */
async function chain(box: Box, path: readonly Role[], target: Role, expected: 'BRIDGE_LOOP' | 'HOP_LIMIT') {
  const hops = path.length
  const closes = path.includes(target)
  assert.equal(closes, expected === 'BRIDGE_LOOP')
  const links = path.map((from, i) => connect(from, path[i + 1] ?? target, hops, i === hops - 1 ? hops - 1 : hops))

  box.step = `start ${hops} hops ending at ${target}`
  const peers = [...new Set([...path, target])].map(role => start(box, role))
  const pids = await Promise.all(peers.map(({ role, ask }) => ask({
    op: 'open', incoming: links.find(link => link.to === role), outgoing: links.find(link => link.from === role),
  })))
  assert.equal(new Set([process.pid, ...pids]).size, peers.length + 1)

  box.step = 'relay to the last receiver'
  const [origin] = peers
  const sent = await origin.ask<{ ok: boolean }>({ op: 'start', text: 'relay' })
  assert.ok(sent.ok, JSON.stringify(sent))
  // One hop's result means "handed on". It is not the end of the chain, which the last relay reports.
  assert.deepEqual(await origin.ask({ op: 'finish', text: 'relay' }),
    { state: 'completed', resultText: 'ACCEPTED', errorCode: undefined })
  const relay = peers[hops - 1], receiver = peers.find(peer => peer.role === target)!
  // Receipts travel on separate sockets, so an earlier relay may hear back after the last one.
  await box.until('every relay to be answered', async () => {
    const replies = await Promise.all(peers.slice(1, hops).map(peer => peer.ask<Observed>({ op: 'seen' })))
    return replies.every(({ seen, active }) => !!seen[0]?.code && active === 0)
  }, peers.map(peer => peer.proc))

  box.step = 'check every relay and the refusing receiver'
  for (const [i, peer] of peers.entries()) {
    const { seen, invocations, active } = await peer.ask<Observed>({ op: 'seen' })
    const last = peer === relay
    assert.deepEqual(seen, peer === origin || peer === receiver ? [] : [{
      text: 'relay', trace: path.slice(0, i), hop: i, code: last ? expected : 'ACCEPTED',
    }], peer.role)
    assert.equal(invocations, seen.length, peer.role)
    assert.equal(active, 0, peer.role)
  }
  box.step = 'close'
  await Promise.all(peers.map(peer => peer.close()))
  assert.deepEqual(readdirSync(join(box.base, 'd')), [])
}

/** (d) A killed sender recovers its own ledger, asks the receiver, and settles on the confirmed state. */
async function senderCrash(box: Box) {
  box.step = 'start'
  const link = connect('oh-my-pi', 'openclaw')
  const receiver = start(box, link.to), crashed = start(box, link.from)
  await Promise.all([receiver.ask({ op: 'open', incoming: link }), crashed.ask({ op: 'open', outgoing: link })])

  box.step = 'kill the sender during a task'
  assert.ok((await crashed.ask<{ ok: boolean }>({ op: 'start', text: 'hold' })).ok)
  const observed = () => receiver.ask<Observed>({ op: 'seen' })
  await box.until('the task to run', async () => (await observed()).active === 1, [receiver.proc, crashed.proc])
  crashed.proc.child.kill('SIGKILL')
  await crashed.proc.done
  await box.until('the receiver to stop the orphan', async () => (await observed()).active === 0, [receiver.proc])

  box.step = 'restart on the same ledger'
  const sender = start(box, link.from)
  await sender.ask({ op: 'open', outgoing: link })
  assert.deepEqual(await sender.ask({ op: 'edge', text: 'hold' }),
    { state: 'uncertain', resultText: undefined, errorCode: 'PREVIOUS_OWNER_LOST' })

  box.step = 'reconcile, then dispatch new work'
  await sender.ask({ op: 'reconnect' })
  assert.equal((await sender.ask<EdgeView>({ op: 'edge', text: 'hold' })).state, 'cancelled')
  assert.ok((await sender.ask<{ ok: boolean }>({ op: 'start', text: 'next' })).ok)
  assert.equal((await sender.ask<EdgeView>({ op: 'finish', text: 'next' })).resultText, 'done next')
  const { seen, invocations } = await observed()
  assert.deepEqual(seen.map(entry => [entry.text, entry.code]), [['hold', 'PEER_DISCONNECTED'], ['next', '']])
  assert.equal(invocations, 2)
  await Promise.all([sender.close(), receiver.close()])
}

// ---- Registration for Vitest and node:test ----

async function register() {
  const vitest = process.env.VITEST ? await import('vitest') : undefined
  const node = vitest ? undefined : await import('node:test')
  const removeKit = () => { if (kit) rmSync(kit, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
  if (vitest) {
    vitest.beforeAll(buildKit, 60_000)
    vitest.afterAll(removeKit)
  } else {
    node!.before(buildKit, { timeout: 60_000 })
    node!.after(removeKit)
  }

  // The scenario's own budget ends first. It kills the children and reports each one, instead of
  // leaving a timed-out body running into the next test.
  function scenario(name: string, budgetMs: number, run: (box: Box) => Promise<void>) {
    const body = async () => {
      const box = new Box()
      const { signal } = box.expired
      const timer = setTimeout(() => box.expired.abort(Error(`Exceeded ${budgetMs} ms`)), budgetMs)
      const work = run(box)
      let failure: Error | undefined
      try {
        await Promise.race([work, once(signal, 'abort').then(() => { throw signal.reason })])
        assert.deepEqual(box.procs.filter(proc => !proc.exited).map(proc => proc.label), [], 'processes left running')
        if (process.env.HB122_STEPS) console.log(`${name}\n  ${box.timeline}`)
      } catch (error) {
        const live = box.procs.filter(proc => !proc.exited).map(proc => proc.describe())
        failure = Error(`${reason(error)}\nSteps\n  ${box.timeline}${live.length ? '\nStill running\n' + live.join('\n') : ''}`)
      }
      clearTimeout(timer)
      box.expired.abort(Error('Scenario ended'))
      const left = await box.dispose()
      await work.catch(() => {})
      if (failure) throw failure
      assert.deepEqual(left, [], 'ACP agents outlived their receivers')
    }
    if (vitest) vitest.it(name, body, budgetMs + 10_000)
    else void node!.test(name, { timeout: budgetMs + 10_000 }, body)
  }

  scenario('ring and star: 18 concurrent directions stay separate, then codex alone is revoked', 45_000, mesh)
  scenario('revoking out stops that direction only, with a task running in each', 20_000, oneWay)
  scenario('local and subscription run, payg and unknown never open a socket or start an agent', 20_000, billing)
  scenario('receiver crash: both sides need a check, restart takes new work and replays nothing', 20_000, receiverCrash)
  scenario('sender crash: the restarted ledger reconciles to the confirmed stop', 20_000, senderCrash)
  const [claude, codex, hermes, pi, omp] = roles
  scenario('3 hops back to the origin: BRIDGE_LOOP before HOP_LIMIT', 20_000,
    box => chain(box, [claude, codex, hermes], claude, 'BRIDGE_LOOP'))
  scenario('4 hops back to the origin: BRIDGE_LOOP before HOP_LIMIT', 20_000,
    box => chain(box, [claude, codex, hermes, pi], claude, 'BRIDGE_LOOP'))
  scenario('4 hops to a new role with the same ceiling: HOP_LIMIT', 20_000,
    box => chain(box, [claude, codex, hermes, pi], omp, 'HOP_LIMIT'))
}

if (process.argv[2] === '--hb-peer-122') await peerProcess(process.argv[3])
else await register()
