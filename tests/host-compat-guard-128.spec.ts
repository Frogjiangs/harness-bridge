import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { build, transform } from 'esbuild'
import * as live from '../src/live-index.ts'
import * as simulation from '../src/index.ts'
import { parseActivation } from '../src/live-service.ts'
import { missingHostCapabilities, parseMismatch } from '../src/host-compat.ts'
import { defaultProbes, diagnose, hostEvidence, createDesktopHealth } from '../src/health-report.ts'
import { deviceRecordPath, enrollDevice } from '../src/remembered-device.ts'
import { createDesktopFixture } from './desktop-fixture.ts'

const test: (name: string, fn: () => Promise<void>) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test
const secret = 'fixture-private-do-not-copy'
const homeOf = () => mkdtempSync(join(tmpdir(), 'hb128-'))
const dirOf = (home: string) => join(home, 'state', 'harness-bridge')
const fileOf = (home: string) => join(dirOf(home), 'activation.json')
const read = (home: string) => JSON.parse(readFileSync(fileOf(home), 'utf8'))
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

// Run with the actual packages selected for each DSH dependency matrix.
test('native Desktop services activate without Smart Flash and retain their ordinary lifecycle', async () => {
  const fixture = await createDesktopFixture({ async installBundle(root) { await root.plugin(live) } })
  try {
    await tick()
    const record = read(process.env.DSH_HOME!)
    assert.equal(record.phase, 'ready')
    assert.equal(record.flashAvailable, false)
    assert.deepEqual(Object.keys(record).sort(), ['at', 'bridgeVersion', 'capabilities', 'flashAvailable', 'phase', 'pid'])
    assert.ok(existsSync(join(dirOf(process.env.DSH_HOME!), live.LIVE_JOBS_FILE)))
  } finally { await fixture.close() }
})

function services() {
  const unused = () => { throw Error(secret) }
  return {
    llm: { listProviders: unused, registerAdapter: unused, prepareCall: unused },
    sessions: { get: unused },
    agents: { get: unused, list: unused, create: unused, turnBoundaryOf: unused, currentInitiator: unused },
    sessionPersistence: { stat: unused, open: unused, create: unused },
    typert: { register: unused },
    typertGateway: { invoke: unused },
    connection: { allowsRemoteAuthorities: false, browserPeer: { principal: { kind: 'owner' }, signal: new AbortController().signal } },
  }
}

test('checks only the active contract, including inherited methods, without calling any of them', async () => {
  const shape = services()
  const ctx = { get(name: keyof typeof shape) { return shape[name] } } as unknown as Context
  shape.agents = Object.create(shape.agents)
  Reflect.deleteProperty(shape.llm, 'prepareCall')
  Reflect.deleteProperty(shape.llm, 'registerAdapter')
  assert.deepEqual(missingHostCapabilities(ctx), [])
  Reflect.set(shape.sessions, 'get', secret)
  Reflect.set(shape.agents, 'get', null)
  const expected = ['sessions.get', 'agents.get']
  assert.deepEqual(missingHostCapabilities(ctx), expected)
  assert.deepEqual(missingHostCapabilities(ctx), expected)
})

for (const outcome of ['late', 'missing', 'unloaded']) {
  test('loader.await defers the missing agents verdict until startup settles: ' + outcome, async () => {
    const fixture = await createDesktopFixture({ async installBundle() {} })
    const startup = Promise.withResolvers<void>()
    try {
      const home = process.env.DSH_HOME!
      const scoped = fixture.host.isolate('agents')
      scoped.provide('loader', { await: () => startup.promise } as never)
      const plugin = await scoped.plugin(live)
      await tick()
      await tick()
      assert.equal(existsSync(fileOf(home)), false, 'the loader is still starting dsh-agent')
      if (outcome === 'late') {
        scoped.provide('agents', fixture.host.get('agents')!)
        await tick()
        await tick()
        assert.equal(read(home).phase, 'ready')
      } else if (outcome === 'unloaded') await plugin.dispose()
      startup.resolve()
      await tick()
      if (outcome === 'missing') {
        assert.equal(read(home).phase, 'incompatible')
        assert.deepEqual(read(home).missingCapabilities, ['agents'])
      } else if (outcome === 'late') assert.equal(read(home).phase, 'ready')
      else assert.equal(existsSync(fileOf(home)), false)
    } finally {
      startup.resolve()
      await fixture.close()
    }
  })
}

test('a late but incompatible service replaces the pending report without publishing closed', async () => {
  const fixture = await createDesktopFixture({ async installBundle() {} })
  const rename = fs.renameSync
  try {
    const home = process.env.DSH_HOME!
    const scoped = fixture.host.isolate('typertGateway')
    const phases: string[] = []
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (to === fileOf(home)) phases.push(read(home).phase)
    }
    syncBuiltinESMExports()
    const plugin = await scoped.plugin(live)
    await tick()
    assert.deepEqual(read(home).missingCapabilities, ['typertGateway'])
    scoped.provide('typertGateway', {} as never)
    await tick()
    assert.deepEqual(read(home).missingCapabilities, ['typertGateway.invoke'])
    assert.deepEqual(phases, ['incompatible', 'incompatible'])
    await plugin.dispose()
    assert.equal(read(home).phase, 'closed')
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
    await fixture.close()
  }
})

test('parseMismatch rejects sparse capability arrays', async () => {
  assert.equal(parseMismatch('0.5.0', Array(1)), undefined)
  assert.equal(parseMismatch('0.5.0', ['agents', , 'sessions']), undefined)
})

test('diagnose omits an unknown incompatible version but retains a supplied one', async () => {
  const report = diagnose({ host: { status: 'incompatible' } })
  assert.equal(report.state, 'incompatible')
  assert.equal(Object.hasOwn(report, 'version'), false)
  assert.deepEqual(diagnose({ host: { status: 'incompatible', version: '0.5.18' } }), { ...report, version: '0.5.18' })
})

test('a late service recovers, and an older instance cannot overwrite a new incompatibility', async () => {
  const fixture = await createDesktopFixture({ async installBundle() {} })
  try {
    const home = process.env.DSH_HOME!
    const scoped = fixture.host.isolate('typertGateway')
    const old = await scoped.plugin(live)
    await tick()
    assert.deepEqual(read(home).missingCapabilities, ['typertGateway'])
    scoped.provide('typertGateway', fixture.host.get('typertGateway')!)
    await tick()
    await tick()
    assert.equal(read(home).phase, 'ready')
    const next = fixture.host.isolate('typertGateway')
    next.provide('typertGateway', {} as never)
    await next.plugin(live)
    await tick()
    assert.deepEqual(read(home).missingCapabilities, ['typertGateway.invoke'])
    await old.dispose()
    await tick()
    assert.equal(read(home).phase, 'incompatible')
  } finally { await fixture.close() }
})

async function broken(missing: string, change: (shape: ReturnType<typeof services>) => void,
  entry: typeof live | typeof simulation = live, version = '0.5.0-rc.1') {
  const home = homeOf(), dir = dirOf(home), saved = process.env.DSH_HOME
  const root = new Context()
  const originalListen = Server.prototype.listen
  let listeners = 0
  try {
    process.env.DSH_HOME = home
    mkdirSync(dir, { recursive: true })
    enrollDevice(dir, secret, true)
    const grant = readFileSync(deviceRecordPath(dir))
    const journal = join(dir, live.LIVE_JOBS_FILE)
    writeFileSync(journal, secret)
    const before = readdirSync(dir)
    const shape = services()
    change(shape)
    for (const [key, value] of Object.entries(shape)) if (value !== undefined) root.provide(key, value as never)
    root.provide('dshVersion', version as never)
    Server.prototype.listen = () => { listeners++; throw Error(secret) }
    await root.plugin(entry)
    await tick()
    const raw = read(home)
    if (!raw) throw Error('expected incompatible activation record')
    assert.equal(raw.phase, 'incompatible')
    assert.deepEqual(raw.missingCapabilities, [missing])
    assert.equal(raw.hostVersion, version === '0.5.0-rc.1' ? version : 'unknown')
    assert.deepEqual(parseActivation(raw), raw)
    assert.deepEqual(raw.capabilities, [])
    assert.equal(raw.flashAvailable, false)
    assert.equal(raw.pid, process.pid)
    assert.ok(Number.isSafeInteger(raw.at))
    assert.deepEqual(Object.keys(raw).sort(), ['at', 'bridgeVersion', 'capabilities', 'flashAvailable', 'hostVersion', 'missingCapabilities', 'phase', 'pid'])
    for (const text of [secret, home, dir, 'principal', 'browserPeer":{"']) {
      assert.ok(!JSON.stringify(raw).includes(JSON.stringify(text).slice(1, -1)))
    }
    assert.equal(listeners, 0)
    assert.deepEqual(readFileSync(deviceRecordPath(dir)), grant)
    assert.equal(readFileSync(journal, 'utf8'), secret)
    assert.deepEqual(readdirSync(dir).sort(), before.concat('activation.json').sort())
  } finally {
    Server.prototype.listen = originalListen
    await root.fiber.dispose()
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
    rmSync(home, { recursive: true, force: true })
  }
}

for (const [service, methods] of Object.entries(services())) {
  for (const key of Object.keys(methods)) {
    test('rejects invalid ' + service + '.' + key + ' before opening the journal or pairing', async () => {
      await broken(service + '.' + key, shape => {
        const target = shape[service as keyof typeof shape]
        if (typeof Reflect.get(target, key) === 'function') Reflect.deleteProperty(target, key)
        else Reflect.set(target, key, secret)
      }, ['prepareCall', 'registerAdapter'].includes(key) ? simulation : live)
    })
  }
}
test('a missing provider cannot leave Cordis silently pending', () =>
  broken('agents', shape => { Reflect.deleteProperty(shape, 'agents') }))
test('rejects empty services, survives throwing accessors and discards untrusted version suffixes', async () => {
  await broken('typert', shape => { Reflect.set(shape, 'typert', null) })
  await broken('sessions.get', shape => { Reflect.set(shape, 'sessions', {}) })
  await broken('agents.list', shape => { Object.defineProperty(shape.agents, 'list', { get() { throw Error(secret) } }) },
    live, '0.5.0-' + secret)
})

function paused() {
  return { phase: 'incompatible', bridgeVersion: '0.5.18', pid: process.pid, at: Date.now(),
    hostVersion: '0.5.0', missingCapabilities: ['sessions.get'], capabilities: [], flashAvailable: false }
}
test('only a valid live incompatibility wins over Flash and does not probe a remembered device', async () => {
  const home = homeOf()
  try {
    mkdirSync(dirOf(home), { recursive: true })
    const legacy = join(home, 'state', 'smart-flash-subscriptions')
    mkdirSync(legacy)
    writeFileSync(join(legacy, 'activation.json'), JSON.stringify({ mode: 'subscription', phase: 'ready', pid: process.pid }))
    writeFileSync(fileOf(home), JSON.stringify(paused()))
    const probes = { ...defaultProbes, alive: () => true }
    assert.equal(hostEvidence(home, probes).status, 'incompatible')
    let calls = 0
    const health = createDesktopHealth({ async handle() { calls++; throw Error(secret) } }, { probes, home: () => home, rememberedMode: true })
    const response = await health()
    assert.equal(calls, 0)
    assert.equal(response.ready, false)
    assert.equal(response.allowSend, false)
    assert.equal((response.diagnostics as { state: string }).state, 'incompatible')
    assert.equal(hostEvidence(home, { ...probes, alive: () => false }).status, 'exited')
    for (const patch of [{ missingCapabilities: [secret] }, { hostVersion: secret }, { missingCapabilities: [] }]) {
      const raw = { ...paused(), ...patch }
      assert.equal(parseActivation(raw), undefined)
      writeFileSync(fileOf(home), JSON.stringify(raw))
      assert.equal(hostEvidence(home, probes).status, 'flash-only')
    }
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('CLI dictionary has unique keys and English values without Han characters before Map construction', async () => {
  const source = readFileSync(new URL('../src/cli-i18n.ts', import.meta.url), 'utf8')
  const { code } = await transform(source, { loader: 'ts', format: 'cjs' })
  let count = 0
  class CheckedMap extends Map<string, string> {
    constructor(entries: [string, string][]) {
      super(entries)
      assert.equal(this.size, entries.length)
      for (const [, text] of entries) assert.doesNotMatch(text, /\p{Script=Han}/u)
      count += entries.length
    }
  }
  runInNewContext(code, { Map: CheckedMap, module: { exports: {} } })
  assert.ok(count > 0)
})

test('bundled bridge_health, bridge_connection and doctor give the same safe upgrade advice in both languages', async () => {
  const home = homeOf()
  try {
    mkdirSync(dirOf(home), { recursive: true })
    writeFileSync(fileOf(home), JSON.stringify(paused()))
    await build({ absWorkingDir: join(import.meta.dirname, '..'), bundle: true, platform: 'node', target: 'node24',
      format: 'esm', outdir: home, outExtension: { '.js': '.mjs' }, logLevel: 'silent',
      banner: { js: "import {createRequire as __make} from 'node:module';const require=__make(import.meta.url);" },
      entryPoints: { 'dsh-bridge': 'src/subscription-cli.ts', doctor: 'scripts/doctor.mjs' } })
    const env = { DSH_HOME: home, HOME: home, USERPROFILE: home }
    for (const lang of ['zh', 'en']) {
      const check = (text: string) => {
        assert.match(text, /DeepSeek Harness/)
        if (lang === 'en') {
          assert.doesNotMatch(text, /\p{Script=Han}/u)
          assert.match(text, /paused/i)
          assert.match(text, /update Harness Bridge/i)
        } else {
          assert.match(text, /接口已变化/)
          assert.match(text, /安全暂停/)
          assert.match(text, /更新 Harness Bridge/)
        }
      }
      const flags = lang === 'en' ? ['--remembered'] : []
      const client = new Client({ name: 'compat-test', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
      try {
        await client.connect(new StdioClientTransport({ command: process.execPath, env,
          args: [join(home, 'dsh-bridge.mjs'), ...flags, '--lang', lang], stderr: 'pipe' }))
        for (const name of ['bridge_health', 'bridge_connection']) {
          const result = await client.callTool({ name, arguments: {} }) as CallToolResult
          assert.ok(!result.isError && result.content[0]?.type === 'text')
          const value = JSON.parse(result.content[0].text)
          assert.equal(value.paired, false)
          assert.equal(value.allowSend, false)
          assert.equal(value.diagnostics.state, 'incompatible')
          check(result.content[0].text)
        }
      } finally { await client.close() }
      const { stdout } = await promisify(execFile)(process.execPath, [join(home, 'doctor.mjs'), '--json', ...flags, '--lang', lang],
        { env: { ...process.env, ...env }, windowsHide: true })
      const report = JSON.parse(stdout)
      assert.equal(report.state, 'host_incompatible')
      assert.equal(report.diagnostics.breakpoint, 'host')
      check(stdout)
    }
  } finally { rmSync(home, { recursive: true, force: true, maxRetries: 3 }) }
})
