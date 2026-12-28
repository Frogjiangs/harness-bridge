// Linux worker for scripts/check-harness-matrix.mjs. The editor/CLI hosts are simulated.
// Every Client connects to a separate packaged dsh-bridge.mjs over SDK stdio.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { buildConnector } from '../scripts/build-connector.mjs'
import { grantScope } from '../src/grant-scope.ts'
import { deviceRecordPath, deviceStateTag, saveDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { openDesktop } from './fixtures/desktop-profiles.ts'

const pairs = [
  ['hermes', 'pi'], ['oh-my-pi', 'openclaw'], ['zeroclaw', 'claude-code'],
  ['codex', 'cursor'], ['goose', 'vscode-copilot'],
  ['t3', 'opencode'], // Last: T3 uses the computer's default grant, which the other pairs must leave alone.
]
const server = 'dsh-bridge'
const named = profile => profile === 't3' ? undefined : profile

// Read only the emitted YAML/TOML subsets. The CLI uses JSON strings and arrays
// for paths, so whitespace, quotes and '#' stay inside each argument.
function field(line, prefix) {
  assert.ok(line?.startsWith(prefix), 'expected ' + prefix + ', got ' + line)
  return JSON.parse(line.slice(prefix.length))
}

export function readLaunch(id, output) {
  const block = output.split(/\r?\n\r?\n/, 1)[0]
  const lines = block.split(/\r?\n/)
  if (id === 'hermes' || id === 'goose') {
    const goose = id === 'goose'
    assert.deepEqual(lines.splice(0, 2), [goose ? 'extensions:' : 'mcp_servers:', '  dsh-bridge:'])
    if (goose) assert.deepEqual(lines.splice(0, 2), ['    name: DSH Bridge', '    type: stdio'])
    const command = field(lines.shift(), goose ? '    cmd: ' : '    command: ')
    assert.equal(lines.shift(), '    args:')
    const args = []
    while (lines[0]?.startsWith('      - ')) args.push(field(lines.shift(), '      - '))
    assert.deepEqual(lines.splice(0, goose ? 3 : 2), goose
      ? ['    enabled: true', '    timeout: 620', '    envs:'] : ['    timeout: 620', '    env:'])
    assert.equal(lines.length, 1)
    return { command, args, env: { DSH_HOME: field(lines[0], '      DSH_HOME: ') } }
  }
  if (id === 'codex' || id === 'zeroclaw') {
    const header = id === 'codex' ? ['[mcp_servers.dsh-bridge]']
      : ['[mcp]', 'enabled = true', '[[mcp.servers]]', 'name = "dsh-bridge"', 'transport = "stdio"']
    assert.deepEqual(lines.splice(0, header.length), header)
    const command = field(lines.shift(), 'command = ')
    const args = field(lines.shift(), 'args = ')
    if (id === 'codex') {
      assert.deepEqual(lines.splice(0, 3), ['startup_timeout_sec = 15', 'tool_timeout_sec = 620', '[mcp_servers.dsh-bridge.env]'])
      const home = field(lines.shift(), 'DSH_HOME = ')
      assert.deepEqual(lines, [])
      return { command, args, env: { DSH_HOME: home } }
    }
    const env = /^env = \{ DSH_HOME = (.+) \}$/.exec(lines.shift())
    assert.ok(env, 'expected TOML DSH_HOME')
    assert.deepEqual(lines, ['tool_timeout_secs = 600'])
    return { command, args, env: { DSH_HOME: JSON.parse(env[1]) } }
  }
  const json = JSON.parse(block)
  if (id === 'opencode') {
    const local = json.mcp[server]
    assert.equal(local.type, 'local')
    const [command, ...args] = local.command
    return { command, args, env: local.environment }
  }
  const config = id === 'openclaw' ? json.mcp.servers[server] : json.mcpServers[server]
  if (id === 'pi') assert.equal(config.lifecycle, 'keep-alive')
  if (id === 'oh-my-pi' || id === 'vscode-copilot') assert.equal(config.type, 'stdio')
  const { command, args, env } = config
  return { command, args, env }
}

function generate(entry, profile, workspace) {
  const options = ['--client', profile, '--remembered', '--workspace', workspace, '--lang', 'en']
  if (profile === 'claude-code') options.push('--project')
  const output = execFileSync(process.execPath, [entry, 'init', ...options], {
    cwd: workspace, encoding: 'utf8', timeout: 30_000,
  })
  const launch = readLaunch(profile, output)
  assert.deepEqual(launch, {
    command: process.execPath,
    args: [entry, '--remembered', ...(named(profile) ? ['--profile', profile] : []), '--workspace', workspace],
    env: { DSH_HOME: process.env.DSH_HOME },
  })
  return launch
}

const names = ['submit', 'status', 'list', 'wait', 'cancel', 'connection', 'disconnect', 'health', 'pair', 'route']
async function connect(resources, launch, cwd, version, profile) {
  const client = new Client({ name: 'matrix-' + profile, version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  const wireErrors = []
  client.onerror = error => wireErrors.push(error)
  const transport = new StdioClientTransport({
    command: launch.command, args: launch.args, cwd,
    env: { HOME: homedir(), TMPDIR: tmpdir(), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, ...launch.env },
  })
  resources.defer(async () => {
    await client.close()
    assert.deepEqual(wireErrors, [], profile + ' stdio errors')
  })
  await client.connect(transport, { timeout: 20_000 })
  assert.ok(transport.pid > 0 && transport.pid !== process.pid)
  const info = client.getServerVersion()
  assert.equal(info?.name, 'dsh-bridge')
  assert.equal(info.version, version)
  const { tools } = await client.listTools(undefined, { timeout: 10_000 })
  assert.deepEqual(tools.map(tool => tool.name).sort(), names.map(name => 'bridge_' + name).sort())
  for (const { inputSchema } of tools) {
    assert.equal(inputSchema.type, 'object')
    assert.equal(inputSchema.additionalProperties, false)
  }
  assert.deepEqual(tools.find(tool => tool.name === 'bridge_submit').inputSchema.required, ['requestId', 'text'])
  return async (method, args = {}, denied) => {
    const name = 'bridge_' + method
    const reply = await client.callTool({ name, arguments: args }, { timeout: 20_000 })
    assert.equal(reply.content.length, 1)
    assert.equal(reply.content[0].type, 'text')
    const value = JSON.parse(reply.content[0].text)
    assert.equal(reply.isError === true, !!denied, [profile, name, value?.error?.reason].join(' '))
    if (denied) {
      assert.equal(value.error.code, 'bridge_command_failed')
      assert.equal(value.error.reason, denied, profile + ' ' + name)
    }
    return value
  }
}

async function checkManual(launch, cwd, version, profile) {
  await using resources = new AsyncDisposableStack()
  const call = await connect(resources, launch, cwd, version, profile)
  assert.partialDeepStrictEqual(await call('connection'), { target: 'desktop', paired: false, allowSend: false })
  await call('list', {}, 'PAIR_REQUIRED')
}

// Grants are saved before DSH starts, each for its own session. The host then serves both at once.
function enroll({ dir, entry, workspace }, profile) {
  const session = 'main-' + profile, launch = generate(entry, profile, workspace)
  const { id } = saveDevice(dir, session, true, { profile: named(profile), replace: !named(profile) })
  const scope = named(profile) ? grantScope({ hostId: 'local', direction: 'in', grantId: id, bindingId: session }) : 'live:' + session
  return { profile, session, scope, launch }
}

async function turn(_session, text, signal, emit) {
  emit('text', { attempt: 1, delta: text })
  if (text === 'hang' && !signal.aborted) await once(signal, 'abort')
  return { stopReason: 'end_turn', text: 'echo: ' + text }
}

async function start(resources, ctx, owner) {
  const { profile, launch } = owner, { version } = ctx
  // Same settings, valid grant, sibling cwd. Must fall back to manual pairing.
  await checkManual(launch, ctx.outside, version, profile)
  const call = await connect(resources, launch, ctx.workspace, version, profile)
  assert.partialDeepStrictEqual(await call('health'), {
    target: 'desktop', mode: 'subscription', ready: true, paired: true, remembered: true, allowSend: true,
  })
  const request = { requestId: 'same-request', text: 'from ' + profile }
  const { id } = await call('submit', request)
  assert.ok(id)
  const { job } = await call('wait', { id, until: 'terminal', timeoutMs: 12_000 })
  assert.partialDeepStrictEqual(job, { id, state: 'completed', result: 'echo: ' + request.text })
  assert.equal((await call('submit', request)).id, id)
  return { ...owner, call, id }
}

async function hold(owner) {
  // 'hang' sends a text event and waits for cancellation. Wait for this event
  // instead of assuming a running receipt has reached the session.
  const { id } = await owner.call('submit', { requestId: 'same-live', text: 'hang' })
  let after = 0
  for (;;) {
    const page = await owner.call('wait', { id, after, until: 'event', timeoutMs: 12_000 })
    assert.ok(page.cursor > after, owner.profile + ' missing progress')
    if (page.events.some(event => event.type === 'text')) {
      assert.equal(page.job.state, 'running')
      return id
    }
    after = page.cursor
  }
}

async function isolate(owner, other) {
  const { call, id } = owner
  assert.deepEqual((await call('list', { requestId: 'same-request' })).map(job => job.id), [id])
  assert.deepEqual((await call('list', { open: true })).map(job => job.id), [owner.live])
  await call('status', { id: other.id }, 'UNKNOWN_JOB')
  await call('wait', { id: other.live, after: 0, timeoutMs: 0 }, 'UNKNOWN_JOB')
  await call('wait', { id: other.live, timeoutMs: 0 }, 'UNKNOWN_JOB')
  await call('cancel', { id: other.live }, 'UNKNOWN_JOB')
}

// The owner's own click in the panel of the session the grant is for.
async function revoke(ctx, host, owner) {
  const { profile, session, scope, call, live } = owner
  if (named(profile)) {
    const { rememberedProfiles } = await host.control(session, { kind: 'read' })
    const { version } = rememberedProfiles.find(row => row.profile === profile)
    await host.control(session, { kind: 'revoke-profile', profile, mode: 'revoke', version })
  } else await host.control(session, { kind: 'forgetDevice' })
  assert.equal(existsSync(deviceRecordPath(ctx.dir, named(profile))), false)
  assert.partialDeepStrictEqual(ctx.db.get(scope, live), { state: 'uncertain', error: 'PAIR_REVOKED' })
  assert.partialDeepStrictEqual(await call('connection'), { paired: false, remembered: false, allowSend: false })
  await call('status', { id: owner.id }, 'PAIR_REQUIRED')
  await call('submit', { requestId: 'after-revoke', text: 'denied' }, 'PAIR_REQUIRED')
  // A new process in the right workspace must no longer inherit any pairing.
  await checkManual(owner.launch, ctx.workspace, ctx.version, profile)
}

async function checkPair(ctx, pair) {
  await using resources = new AsyncDisposableStack()
  const [left, right] = pair.map(profile => enroll(ctx, profile))
  const { host, close } = await openDesktop(ctx.dir, ctx.db, turn)
  resources.defer(close)
  const a = await start(resources, ctx, left)
  const b = await start(resources, ctx, right)
  assert.notEqual(a.id, b.id)
  a.live = await hold(a)
  b.live = await hold(b)
  assert.notEqual(a.live, b.live)
  await isolate(a, b)
  await isolate(b, a)
  await revoke(ctx, host, a)
  assert.partialDeepStrictEqual(await b.call('status', { id: b.live }), { id: b.live, state: 'running' })
  assert.partialDeepStrictEqual(await b.call('connection'), { paired: true, allowSend: true })
  await revoke(ctx, host, b)
}

async function run() {
  const root = process.cwd()
  assert.match(root, /^\/tmp\/hb118-[a-zA-Z0-9]{6}$/, 'use node scripts/check-harness-matrix.mjs')
  assert.equal(homedir(), join(root, 'home'))
  assert.equal(process.env.DSH_HOME, join(root, 'DSH #1'))
  assert.equal(tmpdir(), join(root, 'tmp'))
  const workspace = join(root, "O'Brien #1 工作区"), outside = workspace + '-other'
  mkdirSync(workspace)
  mkdirSync(outside)
  const out = join(root, 'connector #1')
  const version = process.argv[2]
  const built = await buildConnector({ out, version, release: version !== undefined })
  const dir = join(process.env.DSH_HOME, 'state', 'harness-bridge')
  saveDevice(dir, 'legacy', true)
  const legacy = deviceStateTag(dir)
  const db = new JobStore(':memory:')
  try {
    const ctx = { db, dir, workspace, outside, version: built.version, entry: join(out, 'dsh-bridge.mjs') }
    assert.equal(new Set(pairs.flat()).size, 12)
    console.log('Version', built.version, '| simulated hosts | packaged stdio | real Desktop host, played model turns')
    for (const pair of pairs) {
      console.log('RUN', ...pair)
      await checkPair(ctx, pair)
      if (!pair.includes('t3')) assert.equal(deviceStateTag(dir), legacy, 'default T3 grant changed')
      console.log('PASS', ...pair)
    }
    console.log('PASS 12/12 simulated hosts | 10 tools | isolated and revoked')
  } finally {
    db.close()
  }
}

if (import.meta.main) await run()
