// @vitest-environment node
import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildClientQuickCommand } from '../src/client-catalog.ts'
import { generateClientConfig } from '../src/client-config-gen.ts'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { getUiLocale, resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import { canInterruptRead } from '../src/client/panel-jobs.ts'
import { parseAction, parseView } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopHostOptions, type DesktopPort } from '../src/desktop.ts'
import { LIVE_JOBS_SQLITE } from '../src/device-maintenance.ts'
import { listenLocal } from '../src/local-link.ts'
import { deviceRecordPath, loadDevice, saveDevice } from '../src/remembered-device.ts'
import { JobStore, JobStoreError } from '../src/store.ts'
import { createSubscriptionClient, parseSubscriptionArgs } from '../src/subscription-cli.ts'
import { saveAcpRecord } from './fixtures/old-acp-record.ts'

const test: typeof import('node:test').test = process.env.VITEST
  ? (await import('vitest')).it as unknown as typeof import('node:test').test
  : (await import('node:test')).test
const sid = 'main-128'
const han = /\p{Script=Han}/u
type Row = NonNullable<BridgeView['rememberedProfiles']>[number]
const ask = (profile: string, allowSend = false): PanelAction => ({ kind: 'enroll-profile', profile, allowSend })
/** What each grant is. Whether its tool is connected at the moment is not part of that (see 136). */
const shown = (view: BridgeView) => (view.rememberedProfiles ?? []).map(({ version: _, connected: _now, ...row }) => row)
function revoke(view: BridgeView, profile: string): PanelAction {
  const row = view.rememberedProfiles?.find(r => r.profile === profile)
  assert.ok(row, profile)
  return { kind: 'revoke-profile', profile, mode: row.unreadable ? 'cleanup' : 'revoke', version: row.version }
}

async function until(check: () => boolean) {
  const end = Date.now() + 4000
  while (!check() && Date.now() < end) await delay(20)
  assert.ok(check())
}

function folder() {
  const home = mkdtempSync(join(tmpdir(), 'hb128-'))
  const dir = join(home, 'state', 'harness-bridge')
  mkdirSync(dir, { recursive: true })
  /** Every file but the job journal, with its bytes. */
  const tree = () => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && !e.name.includes('.sqlite'))
    .map(e => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), 'base64')]).sort()
  return { home, dir, tree, cleanup: () => rmSync(home, { recursive: true, force: true, maxRetries: 4 }) }
}

// Real host, journal, records and encrypted local pipes. Only the model turn is controlled by the test.
async function desktop(dir: string, over: { remote?: boolean; live?: boolean; listenDevice?: DesktopHostOptions['listenDevice'] } = {}) {
  const ctx = new Context()
  const services = ctx as unknown as { provide(name: string, value: unknown): void }
  services.provide('connection', { allowsRemoteAuthorities: over.remote ?? false })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  services.provide('sessions', { get: (id: string) => ({ id, header: { title: id } }) })
  services.provide('agents', { get: (id: string) => ({ id }), list: () => [] })
  const active = new Map<string, AbortSignal>()
  const finish = Promise.withResolvers<void>()
  /** Why DSH says the session cannot be used right now. */
  const session: { reason?: string } = {}
  const port: DesktopPort = {
    live: over.live ?? true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
    workerHost: () => ({
      modeOf: () => 'workspace-write', cwdOf: () => dir, setMode() {},
      async create() { throw Error('Unexpected worker') },
    }),
    agent: {
      inspect: id => {
        const reason = id === sid || id === 'work-1' ? session.reason : 'session-not-live'
        return { available: !reason, busy: reason === 'busy', provider: 'fixture', model: 'fixture', ...(reason ? { reason } : {}) }
      },
      async run(_id, text, signal) {
        if (text.startsWith('hold-')) {
          active.set(text, signal)
          await Promise.race([finish.promise, new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))])
        }
        return { stopReason: 'end_turn', text: 'reply-' + text }
      },
    },
  }
  const db = new JobStore(join(dir, LIVE_JOBS_SQLITE))
  const host = createDesktopHost(ctx, port, db, Date.now, dir, { connectorDir: dir, ...(over.listenDevice ? { listenDevice: over.listenDevice } : {}) })
  const clients: ReturnType<typeof createSubscriptionClient>[] = []
  /** The connector itself, started with these arguments. */
  function connector(args: string[]) {
    const c = createSubscriptionClient(parseSubscriptionArgs(args), dir)
    clients.push(c)
    return c
  }
  const client = (profile?: string) => connector(['--remembered', ...profile === undefined ? [] : ['--profile', profile]])
  async function close() {
    finish.resolve()
    for (const c of clients) c.close()
    try { await host.close(); await ctx.fiber.dispose() } finally { db.close() }
  }
  try { await host.restored } catch (error) { await close(); throw error }
  // Exactly what the panel gets: the action is parsed on the way in and the reply on the way out.
  const control = async (action: unknown, id = sid) =>
    parseView(JSON.parse(JSON.stringify(await host.control(id, parseAction(action)))), id)
  return { host, db, session, active, finish, connector, client, control, close }
}
type Client = ReturnType<Awaited<ReturnType<typeof desktop>>['client']>
const read: PanelAction = { kind: 'read' }
const paired = async (c: Client) => (await c.handle({ kind: 'connection' }) as { paired: boolean }).paired
async function runs(c: Client, text: string) {
  const { id } = await c.handle({ kind: 'submit', requestId: text, text }) as { id: string }
  const { job } = await c.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: 2500 }) as { job: { state: string; result?: string } }
  assert.deepEqual([job.state, job.result], ['completed', 'reply-' + text])
}
/** What must never reach the panel: a grant's id and key, the pipe they name, and where anything is kept. */
function secretFree(value: unknown, dir: string, ...names: (string | undefined)[]) {
  const text = value instanceof Error ? JSON.stringify([value.message, { ...value }]) : JSON.stringify(value)
  const plain = text.replaceAll('\\\\', '\\')
  for (const name of names) {
    const device = loadDevice(dir, name)
    if (device) for (const secret of [device.id, device.key.toString('base64url'), device.key.toString('hex')]) assert.ok(!text.includes(secret), name)
  }
  for (const path of [dir, dir.replaceAll('\\', '/'), 'paired-device', 'hb-device-']) assert.ok(!plain.includes(path), path)
  return text
}

test('128: a tool is enrolled read-only for this session unless the owner says otherwise', async () => {
  const f = folder()
  try {
    const h = await desktop(f.dir)
    try {
      const before = await h.control(read)
      assert.equal(before.canEnrollProfile, true)
      assert.equal(before.enabled, false, 'T3 need not have been paired here')
      const view = await h.control(ask('cursor'))
      assert.deepEqual(shown(view), [{ profile: 'cursor', sessionId: sid, write: false }])
      assert.equal(view.profileCount, 1)
      secretFree(view, f.dir, 'cursor')
      assert.doesNotMatch(JSON.stringify(view.rememberedProfiles), /"(?:key|id|path|dir|target)"/)

      const path = deviceRecordPath(f.dir, 'cursor'), record = JSON.parse(readFileSync(path, 'utf8'))
      assert.deepEqual(Object.keys(record).sort(), ['format', 'id', 'key', 'profile', 'sessionId', 'write'])
      assert.deepEqual([record.format, record.sessionId, record.write, record.profile], [1, sid, false, 'cursor'])
      assert.deepEqual(f.tree().map(([name]) => name), [path], 'no T3 record and no staging file')
      if (process.platform !== 'win32') {
        assert.deepEqual([path, join(path, '..'), join(path, '../..')].map(p => statSync(p).mode & 0o777), [0o600, 0o700, 0o700])
      }

      // It is connected over the encrypted pipe at once, and may look but not send.
      const cursor = h.client('cursor')
      assert.equal(await paired(cursor), true)
      await assert.rejects(cursor.handle({ kind: 'submit', requestId: 'no', text: 'no' }), /READ_ONLY/)
      assert.equal(await paired(h.client('hermes')), false)
      assert.equal(await paired(h.client()), false)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('128: allowed to send, it runs a job at once and again after a restart, and nobody else’s grant changes', async () => {
  const f = folder()
  try {
    for (const profile of [undefined, 'hermes']) saveDevice(f.dir, sid, true, { profile })
    saveAcpRecord(f.dir, sid, 'pi')
    const kept = f.tree()
    const h = await desktop(f.dir)
    try {
      const t3 = h.client(), hermes = h.client('hermes')
      const { id } = await t3.handle({ kind: 'submit', requestId: 'hold-t3', text: 'hold-t3' }) as { id: string }
      await until(() => h.active.has('hold-t3'))
      const view = await h.control(ask('claude-code', true))
      secretFree(view, f.dir, undefined, 'hermes', 'pi', 'claude-code')
      assert.deepEqual(shown(view), [{ profile: 'claude-code', sessionId: sid, write: true }, { profile: 'hermes', sessionId: sid, write: true }])
      assert.equal(h.active.get('hold-t3')!.aborted, false)
      h.finish.resolve()
      const { job } = await t3.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: 2500 }) as { job: { state: string } }
      assert.equal(job.state, 'completed')
      for (const [name, c] of [['claude', h.client('claude-code')], ['hermes', hermes], ['t3', t3]] as const) await runs(c, name + '-now')
      const rows = new Map(f.tree().map(([name, bytes]) => [name, bytes]))
      for (const [name, bytes] of kept) assert.equal(rows.get(name!), bytes, name)
      assert.equal(rows.size, kept.length + 1)
    } finally { await h.close() }
    const again = await desktop(f.dir)
    try { await runs(again.client('claude-code'), 'claude-later') } finally { await again.close() }
  } finally { f.cleanup() }
})

test('128: the command the panel shows starts a connector that is already let in', async () => {
  const f = folder()
  try {
    const h = await desktop(f.dir)
    const command = (profile: string, client: Parameters<typeof buildClientQuickCommand>[0]) =>
      buildClientQuickCommand(client, { connectorCliPath: 'C:\\Bridge kit\\dsh-bridge.mjs', profile })
    const defaults = { runtime: { command: process.execPath, runAsNode: false }, entryPath: join(f.dir, 'dsh-bridge.mjs'), dshHome: f.home,
      customHome: true, windows: process.platform === 'win32' }
    try {
      assert.equal(command('cursor', 'cursor'), "node 'C:\\Bridge kit\\dsh-bridge.mjs' init --client cursor --remembered")
      assert.equal(command('my-tool', 'generic'), "node 'C:\\Bridge kit\\dsh-bridge.mjs' init --client generic --remembered --profile my-tool")
      for (const [profile, client] of [['cursor', 'cursor'], ['my-tool', 'generic']] as const) {
        await h.control(ask(profile, true))
        const line = command(profile, client)
        secretFree(line, f.dir, profile)
        // The printed settings, taken as the tool would take them.
        const printed = JSON.parse(generateClientConfig(line.split(' init ')[1]!.split(' '), defaults).split('\n\n')[0]!)
        const server = client === 'generic' ? printed : printed.mcpServers['dsh-bridge']
        await runs(h.connector(server.args.slice(1)), profile + '-from-config')
      }
      // Only a name goes in. Anything that could end the argument gives no command at all.
      for (const bad of ['', '../x', 'a b', "a';calc", 'A', '--write', 'a\n']) assert.equal(command(bad, 'cursor'), '', bad)
      assert.equal(buildClientQuickCommand('cursor'), 'node dsh-bridge.mjs init --client cursor')
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('128: a name that has a record of any kind keeps it, with its connection and its running job', async () => {
  const f = folder()
  try {
    for (const profile of ['cursor', 'cold', 'broken', 'hermes']) saveDevice(f.dir, sid, profile === 'cursor', { profile })
    for (const profile of ['pi', 'acp-cut', 'acp-later']) saveAcpRecord(f.dir, sid, profile)
    writeFileSync(deviceRecordPath(f.dir, 'broken'), '{')
    writeFileSync(deviceRecordPath(f.dir, 'acp-cut'), '{"format":1,"target":"acp",')
    writeFileSync(deviceRecordPath(f.dir, 'acp-later'), '{"target":"later-kind"}')
    symlinkSync(join(f.dir, 'profiles', 'hermes'), join(f.dir, 'profiles', 'linked'), 'junction')
    const h = await desktop(f.dir)
    try {
      const cursor = h.client('cursor'), before = f.tree(), list = shown(await h.control(read))
      const { id } = await cursor.handle({ kind: 'submit', requestId: 'hold-cursor', text: 'hold-cursor' }) as { id: string }
      await until(() => h.active.has('hold-cursor'))
      for (const name of ['cursor', 'cold', 'broken', 'hermes', 'pi', 'acp-cut', 'acp-later', 'linked']) for (const send of [false, true]) {
        await assert.rejects(h.control(ask(name, send)), (error: Error) => {
          secretFree(error, f.dir, name)
          return error.message === 'PROFILE_EXISTS'
        }, name)
      }
      assert.deepEqual(f.tree(), before)
      assert.deepEqual(shown(await h.control(read)), list)
      assert.equal(h.active.get('hold-cursor')!.aborted, false)
      h.finish.resolve()
      const { job } = await cursor.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: 2500 }) as { job: { state: string } }
      assert.equal(job.state, 'completed')
      await runs(cursor, 'cursor-after')
      // Cleaned up first, as the message asks, the name is free.
      const cleaned = await h.control(revoke(await h.control(read), 'broken'))
      assert.ok(!cleaned.rememberedProfiles?.some(r => r.profile === 'broken'))
      await h.control(ask('broken', true))
      await runs(h.client('broken'), 'broken-again')
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('128: hostile and reserved names are refused before anything is touched', async () => {
  const f = folder()
  try {
    let pipes = 0
    const h = await desktop(f.dir, { listenDevice: (options, config) => { pipes++; return listenLocal(options, config) } })
    try {
      for (const profile of ['../x', '..\\x', '..', '.', '', ' ', ' cursor', 'cursor ', 'a/b', 'a\\b', '/etc', 'C:\\x', 'cursor\0', 'cursor\n', '-cursor',
        '__proto__', '__defineGetter__', 'Cursor', 'CURSOR', 'ｃursor', '光标', 'a'.repeat(33), 7, null, undefined, ['cursor'], { toString: () => 'cursor' }]) {
        assert.throws(() => parseAction({ kind: 'enroll-profile', profile, allowSend: false }), TypeError, String(profile))
        await assert.rejects(h.host.control(sid, { kind: 'enroll-profile', profile, allowSend: false }), TypeError)
      }
      // Sending is a choice of its own: never missing, never something that merely reads as true.
      for (const allowSend of [undefined, null, 1, 'true', 'yes', {}]) {
        assert.throws(() => parseAction({ kind: 'enroll-profile', profile: 'cursor', allowSend }), TypeError, String(allowSend))
      }
      assert.throws(() => parseAction(Object.assign(Object.create(ask('cursor', true)), { kind: 'enroll-profile' })), TypeError)
      // The session is the panel's own and the record is the host's to make. Neither can be named here.
      assert.deepEqual(parseAction({ ...ask('cursor'), sessionId: 'other', target: 'acp', id: 'x', key: 'y', path: '/x', write: true, replace: true }), ask('cursor'))
      for (const name of ['t3', 'default', 'con', 'nul.txt', 'com1', 'a..b', 'x.']) await assert.rejects(h.control(ask(name)), /^Error: INVALID_PROFILE$/, name)
      assert.deepEqual([pipes, readdirSync(f.dir).filter(name => !name.includes('.sqlite'))], [0, []])
      assert.equal('rememberedProfiles' in await h.control(read), false)
      // A name the owner may really use, however odd it looks to JavaScript.
      assert.deepEqual(shown(await h.control(ask('constructor'))), [{ profile: 'constructor', sessionId: sid, write: false }])
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('128: without a usable session of the owner’s own nothing is enrolled', async () => {
  const f = folder()
  try {
    const empty = () => assert.deepEqual(readdirSync(f.dir).filter(name => !name.includes('.sqlite')), [])
    const h = await desktop(f.dir)
    try {
      for (const id of ['', 'closed', '../main', 'x'.repeat(101)]) await assert.rejects(h.host.control(id, ask('cursor')), /^Error: SESSION_NOT_LIVE$/, id)
      h.session.reason = 'permission-bypass'
      await assert.rejects(h.control(ask('cursor')), /^Error: PERMISSION_BYPASS$/)
      empty()
      // Busy is only a matter of time; the grant is good either way, as for T3.
      h.session.reason = 'busy'
      await h.control(ask('cursor'))
      await h.control(revoke(await h.control(read), 'cursor'))
    } finally { await h.close() }
    // Hosts that do not use saved grants say nothing of it and refuse.
    for (const over of [{ remote: true }, { live: false }]) {
      const away = await desktop(f.dir, over)
      try {
        assert.equal('canEnrollProfile' in await away.control(read), false)
        await assert.rejects(away.control(ask('cursor')), /^Error: REMEMBER_NOT_AVAILABLE$/)
      } finally { await away.close() }
    }
    assert.deepEqual(f.tree(), [])
    // A work session the bridge opened belongs to T3's grant, not to a panel that happens to show it.
    saveDevice(f.dir, sid, true)
    const kept = f.tree(), db = new JobStore(join(f.dir, LIVE_JOBS_SQLITE))
    db.addWorker('live:' + sid, 'work-1', Date.now())
    db.close()
    const main = await desktop(f.dir)
    try {
      const view = await main.control(read, 'work-1')
      assert.deepEqual([view.workerOf?.mainSessionId, 'canEnrollProfile' in view], [sid, false])
      await assert.rejects(main.control(ask('cursor'), 'work-1'), /^Error: ACTION_NOT_ALLOWED$/)
      assert.deepEqual(f.tree(), kept)
    } finally { await main.close() }
  } finally { f.cleanup() }
})

test('128: the record is written only once its pipe is open, and a pipe that fails leaves nothing', async () => {
  const f = folder()
  try {
    const path = deviceRecordPath(f.dir, 'cursor'), seen: boolean[] = []
    let fail = true
    const h = await desktop(f.dir, { listenDevice: async (options, config) => {
      seen.push(existsSync(path))
      if (fail) throw Object.assign(Error(`listen EACCES: \\\\.\\pipe\\${options.name} in ${f.dir}`), { code: 'EACCES', address: options.name })
      const server = await listenLocal(options, config)
      seen.push(existsSync(path))
      return server
    } })
    try {
      await assert.rejects(h.control(ask('cursor', true)), (error: Error) => {
        secretFree(error, f.dir)
        assert.deepEqual({ ...error }, { code: 'PROFILE_NOT_SAVED' })
        return error.message === 'PROFILE_NOT_SAVED'
      })
      assert.deepEqual(readdirSync(f.dir).filter(name => !name.includes('.sqlite')), [])
      const view = await h.control(read)
      assert.deepEqual([view.rememberedProfiles, view.profileCount], [undefined, undefined])
      fail = false
      await h.control(ask('cursor', true))
      assert.deepEqual(seen, [false, false, false])
      await runs(h.client('cursor'), 'second-try')
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('128: a record that cannot be written, or a journal that stays busy, leaves no grant and no pipe behind', async () => {
  const f = folder(), link = fs.linkSync
  try {
    const servers: { closed: boolean }[] = []
    const h = await desktop(f.dir, { listenDevice: async (options, config) => {
      const server = await listenLocal(options, config), state = { closed: false }
      servers.push(state)
      return { ...server, disconnect: server.disconnect.bind(server), close: async () => { await server.close(); state.closed = true } }
    } })
    try {
      fs.linkSync = (from, to) => { throw Object.assign(Error(`ENOSPC: no space left on device, link '${from}' -> '${to}'`), { code: 'ENOSPC', path: from, dest: to }) }
      syncBuiltinESMExports()
      await assert.rejects(h.control(ask('cursor', true)), (error: Error) => {
        secretFree(error, f.dir)
        return error.message === 'PROFILE_NOT_SAVED'
      })
      fs.linkSync = link
      syncBuiltinESMExports()
      assert.deepEqual([f.tree(), servers], [[], [{ closed: true }]])

      // Saved, but the journal then stays locked by someone else: said as "not registered", so it must not be.
      const wait = h.db.withoutBusyWait, budget = Object.getOwnPropertyDescriptor(JobStore.prototype, 'busyTimeoutMs')!
      let saved = false
      Object.defineProperty(h.db, 'busyTimeoutMs', { value: 0, configurable: true })
      h.db.withoutBusyWait = () => {
        saved ||= existsSync(deviceRecordPath(f.dir, 'cursor'))
        throw new JobStoreError('unavailable', 'busy', { cause: { errcode: 5 } })
      }
      await assert.rejects(h.control(ask('cursor', true)), /^Error: JOURNAL_BUSY$/)
      h.db.withoutBusyWait = wait
      Object.defineProperty(h.db, 'busyTimeoutMs', { ...budget, configurable: true })
      assert.equal(saved, true)
      assert.deepEqual([f.tree(), servers.at(-1)], [[], { closed: true }])
      assert.equal('rememberedProfiles' in await h.control(read), false)

      await h.control(ask('cursor', true))
      await runs(h.client('cursor'), 'third-try')
    } finally { await h.close() }
  } finally {
    fs.linkSync = link
    syncBuiltinESMExports()
    f.cleanup()
  }
})

test('128: what the owner does while the pipe is opening wins', async () => {
  const f = folder(), link = fs.linkSync
  try {
    let gate = Promise.withResolvers<void>(), opening = Promise.withResolvers<void>()
    const h = await desktop(f.dir, { listenDevice: async (options, config) => {
      opening.resolve()
      await gate.promise
      return listenLocal(options, config)
    } })
    /** Asked for, and held where the pipe is about to open. In an object, or awaiting this would await the answer too. */
    const box = async () => {
      gate = Promise.withResolvers<void>(); opening = Promise.withResolvers<void>()
      const asked = h.control(ask('cursor', true))
      await Promise.race([opening.promise, asked.catch(() => {})])
      return { asked }
    }
    try {
      // The session was given full access meanwhile.
      const wide = await box()
      h.session.reason = 'permission-bypass'
      gate.resolve()
      await assert.rejects(wide.asked, /^Error: PERMISSION_BYPASS$/)
      h.session.reason = undefined
      assert.deepEqual(f.tree(), [])
      // The bridge was switched off meanwhile.
      const off = await box()
      let written = 0
      fs.linkSync = (from, to) => { written++; link(from, to) }
      syncBuiltinESMExports()
      const disabled = h.control({ kind: 'disable' })
      gate.resolve()
      await assert.rejects(off.asked, /^Error: CLOSED$/)
      assert.equal('rememberedProfiles' in await disabled, false)
      fs.linkSync = link
      syncBuiltinESMExports()
      assert.deepEqual([written, f.tree()], [0, []], 'not even for a moment')
      // Another program took the name meanwhile: its record stays as it is.
      const taken = await box()
      saveDevice(f.dir, sid, false, { profile: 'cursor' })
      const theirs = f.tree()
      gate.resolve()
      await assert.rejects(taken.asked, /^Error: PROFILE_EXISTS$/)
      assert.deepEqual(f.tree(), theirs)
    } finally { gate.resolve(); await h.close() }
  } finally {
    fs.linkSync = link
    syncBuiltinESMExports()
    f.cleanup()
  }
})

test('128: two clicks give one grant, and the second never changes what the first may do', async () => {
  const f = folder()
  try {
    const h = await desktop(f.dir)
    try {
      const [first, second, other] = await Promise.allSettled([h.control(ask('cursor')), h.control(ask('cursor', true)), h.control(ask('hermes', true))])
      assert.deepEqual([first.status, second.status, other.status], ['fulfilled', 'rejected', 'fulfilled'])
      assert.equal((second as PromiseRejectedResult).reason.message, 'PROFILE_EXISTS')
      assert.deepEqual(shown(await h.control(read)), [{ profile: 'cursor', sessionId: sid, write: false }, { profile: 'hermes', sessionId: sid, write: true }])
      assert.equal(await paired(h.client('cursor')), true)
      await runs(h.client('hermes'), 'hermes-runs')
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('128: enrolled, revoked and enrolled again, each time from the row on screen', async () => {
  const f = folder()
  try {
    saveDevice(f.dir, sid, true)
    const t3 = f.tree()
    const h = await desktop(f.dir)
    try {
      const view = await h.control(ask('cursor', true)), old = h.client('cursor')
      await runs(old, 'one')
      const after = await h.control(revoke(view, 'cursor'))
      assert.deepEqual(after.revokedProfile, { profile: 'cursor', sessionId: sid, needsReview: false })
      assert.equal('rememberedProfiles' in after, false)
      assert.deepEqual(f.tree(), t3)
      assert.equal(await paired(old), false)
      const again = await h.control(ask('cursor'))
      assert.notEqual(again.rememberedProfiles![0]!.version, view.rememberedProfiles![0]!.version)
      // The first grant's row cannot remove the second grant.
      await assert.rejects(h.control(revoke(view, 'cursor')), /STALE_PROFILE_VIEW/)
      const now = h.client('cursor')
      assert.equal(await paired(now), true)
      await assert.rejects(now.handle({ kind: 'submit', requestId: 'two', text: 'two' }), /READ_ONLY/)
      // Replaced on disk while connected: the row on screen still ends the connection it was made for.
      saveDevice(f.dir, sid, true, { profile: 'cursor', replace: true })
      const theirs = f.tree()
      await assert.rejects(h.control(revoke(again, 'cursor')), /STALE_PROFILE_VIEW/)
      assert.equal(await paired(now), false)
      assert.deepEqual(f.tree(), theirs)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

const clockNow = Date.UTC(2026, 11, 27, 5)
const view: BridgeView = {
  sessionId: sid, simulation: false, available: true, enabled: true, busy: false, model: 'flash-1214', provider: 'smart-flash-live',
  alias: 'demo', connected: false, allowSend: false, jobs: [],
}
const sample: Row[] = [
  { profile: 'cursor', version: 'c'.repeat(22), sessionId: sid, write: true },
  { profile: 'hermes', version: 'h'.repeat(22), sessionId: 'other-main', write: false },
]
function render(next: BridgeView, locale: 'zh' | 'en' = 'zh', connectorCliPath?: string) {
  const clock = Date.now
  Date.now = () => clockNow
  setUiLocale(locale)
  try { return renderToStaticMarkup(createElement(BridgePanel, { view: next, connectorCliPath, close() {}, send: async () => next })) }
  finally { Date.now = clock; resetUiLocaleForTest() }
}
const form = (html: string) => html.match(/<details class="hb-details hb-enroll(?: hb-enroll--first)?".*?<\/details>/s)?.[0] ?? ''
const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

test('128: the entry shows only where the host offers it; everything else stays the same to the byte but for the place of manual pairing', () => {
  assert.equal(parseView({ ...view, canEnrollProfile: true }, sid).canEnrollProfile, true)
  for (const flag of ['yes', 1, null, {}]) assert.throws(() => parseView({ ...view, canEnrollProfile: flag }, sid), { code: 'harness-bridge/invalid-view' })
  const states: Partial<BridgeView>[] = [
    { enabled: false, alias: '' }, {}, { connected: true, allowSend: true, expiresAt: clockNow + 600_000 },
    { pending: { id: 'p', code: '123456' } }, { rememberedProfiles: sample },
    { connected: true, allowSend: true, remembered: true, parallel: { enabled: true, max: 4, running: 0, queued: 0, folders: true } },
  ]
  for (const locale of ['zh', 'en'] as const) for (const state of states) {
    const cli = '/kit/dsh-bridge.mjs'
    const base = render({ ...view, ...state }, locale, cli), open = render({ ...view, ...state, canEnrollProfile: true }, locale, cli)
    assert.equal(form(base), '')
    assert.equal(render({ ...view, ...state, canEnrollProfile: false }, locale, cli), base)
    assert.ok(form(open))
    // The tools and their form, the rule about them, and the line that manual pairing and its settings are folded into while the bridge is off.
    const bare = (html: string) => html.replace(/ (?:id|for|name|aria-[a-z]+)="[^"]*_R_[^"]*"/g, '')
    const parts = (html: string) => {
      const take = (part: RegExp) => { const found = html.match(part)?.[0] ?? ''; html = html.replace(found, ''); return found }
      take(/<li class="hb-rule">(?:每个工具的授权各自独立|Each tool has its own access).*?<\/li>/s)
      const offered = form(html)
      html = html.replace(offered, '')
      take(/<section class="hb-section"[^>]*><h3[^>]*>(?:已授权的工具|Tools with access)<.*?<\/section>/s)
      take(/<div class="hb-tools" data-hb="tools"><\/div>/)
      const card = take(/<details class="hb-details" data-hb="client-connect">.*?<\/details>/s)
      const enable = take(/<section class="hb-section"[^>]*><h3[^>]*>(?:启用桥接|Enable bridge)<.*?<\/section>/s)
      const line = take(/<details class="hb-details hb-manual-pairing"[^>]*>.*?<\/details>/s)
      return { line, card, enable, rest: html }
    }
    const [was, now] = [parts(bare(base)), parts(bare(open))]
    const off = state.enabled === false
    assert.ok(was.card)
    assert.equal(now.card, was.card)
    assert.equal(now.enable, was.enable)
    assert.equal(Boolean(now.enable), off)
    assert.deepEqual([was.line, Boolean(now.line)], ['', off])
    if (off) {
      assert.doesNotMatch(now.line, / open/)
      const at = (text: string) => open.indexOf(text)
      assert.ok(at('data-hb="tools"') < at('data-hb="manual-pairing"') && at('data-hb="manual-pairing"') < at('data-hb="alias-input"')
        && at('data-hb="alias-input"') < at('data-hb="client-connect"') && at('data-hb="client-connect"') < at('hb-disclosures'))
    } else {
      const outside = (html: string) => parts(html).rest
      if (!state.rememberedProfiles) assert.equal(outside(open), outside(base))
    }
    assert.equal(now.rest, was.rest)
  }
})

test('128: what the panel opens with while no tool has access and the bridge is off, and folded in every other case', () => {
  const off = { ...view, enabled: false, alias: '', canEnrollProfile: true }, elsewhere = sample[1]!
  for (const [locale, title, lead] of [['zh', '连接一个编程工具', '选好工具和权限，授权后按提示设置它。'],
    ['en', 'Connect a coding tool', 'Pick a tool and its access, save, then follow the setup shown.']] as const) {
    const html = render(off, locale), first = form(html)
    assert.match(first, /^<details class="hb-details hb-enroll hb-enroll--first" open="">/)
    assert.ok(plain(first).startsWith(title + ' ' + lead))
    assert.equal(html.split('hb-enroll').length, html.split('hb-enroll--first').length + 1, 'one form')
    if (locale === 'en') assert.doesNotMatch(first, han)
    for (const next of [{ ...off, rememberedProfiles: [elsewhere] }, { ...off, rememberedProfiles: sample }, { ...view, canEnrollProfile: true }]) {
      const folded = form(render(next, locale))
      assert.match(folded, /^<details class="hb-details hb-enroll">/)
      assert.ok(!plain(folded).includes(lead))
    }
    // What stands in the way is said first, above the form, and the form points to it.
    const stopped = plain(render({ ...off, available: false, reason: 'permission-bypass' }, locale))
    const [why, here] = locale === 'zh' ? ['会话权限是「完全权限」', '请先处理上面的提示，再授权。'] : ['Bridge unavailable', 'Fix the issue above first, then save.']
    assert.ok(stopped.indexOf(why) >= 0 && stopped.indexOf(why) < stopped.indexOf(title) && stopped.indexOf(title) < stopped.indexOf(here), locale)
  }
})

test('128: a refresh neither folds the form over what is being typed nor opens what the owner has folded', async () => {
  const p = await open(), send = async () => { throw Error('nothing to send') }
  try {
    const off: BridgeView = { ...view, enabled: false, alias: '', canEnrollProfile: true }
    const card = () => p.page.querySelector<HTMLDetailsElement>('.hb-enroll')!
    setUiLocale('zh')
    p.show(off, send)
    await p.type('my-tool')
    p.show({ ...off, rememberedProfiles: sample }, send)
    assert.deepEqual([card().open, p.one<HTMLInputElement>('.hb-input').value], [true, 'my-tool'])
    await p.type('')
    p.show(off, send)
    p.show({ ...off, rememberedProfiles: sample }, send)
    assert.equal(card().open, false)
    p.show(off, send)
    assert.equal(card().open, true, 'the last tool is gone: the form is the way in again')
    await p.press(p.one('summary'))
    p.show({ ...off }, send)
    assert.equal(card().open, false)
    // T3 has its own way in, on the line below.
    await p.press(p.one('summary'))
    await p.type('t3')
    for (const typed of ['t3', 'T3 Code', 't3  code ']) {
      await p.type(typed)
      assert.match(p.one('[role="alert"]').textContent!, /T3 Code 不在这里添加，请展开下面的「T3 Code，或用六位数字手动配对」。/, typed)
    }
    assert.ok(p.page.querySelector('[data-hb="manual-pairing"] > summary')!.textContent === 'T3 Code，或用六位数字手动配对')
    assert.deepEqual(p.problems, [])
  } finally { p.close() }
})

test('128: an open setup goes with its row, and nothing is open afterwards', async () => {
  const p = await open(), send = async () => { throw Error('nothing to send') }
  try {
    const row = (profile: string, version: string): Row => ({ profile, version: version.repeat(22), sessionId: sid, write: true, connected: false })
    const both: BridgeView = { ...view, enabled: false, alias: '', canEnrollProfile: true, rememberedProfiles: [row('cursor', 'c'), row('pi', 'p')] }
    const setup = (name: string) => p.page.querySelector<HTMLDetailsElement>(`[data-hb-tool="${name}"] .hb-tool-setup`)!
    const next = '设置好以后重启工具，让它调用一次 bridge_health，就会连上。'
    setUiLocale('zh')
    p.show(both, send)
    await p.press(setup('cursor').querySelector('summary')!)
    assert.deepEqual([setup('cursor').open, p.text().includes(next)], [true, false])
    p.show({ ...both, rememberedProfiles: [row('pi', 'p')] }, send)
    assert.deepEqual([setup('pi').open, p.text().includes(next)], [false, true])
    p.show({ ...both, rememberedProfiles: [row('cursor', 'd'), row('pi', 'p')] }, send)
    assert.deepEqual([setup('cursor').open, p.text().includes(next)], [false, true])
    assert.deepEqual(p.problems, [])
  } finally { p.close() }
})

test('128: the name being typed while another one is saved keeps the focus, the text and the open form', async () => {
  const p = await open(), reply = Promise.withResolvers<BridgeView>()
  try {
    const off: BridgeView = { ...view, enabled: false, alias: '', canEnrollProfile: true }
    const done: BridgeView = { ...off, rememberedProfiles: [{ ...sample[0]!, connected: false }] }
    setUiLocale('zh')
    const send = () => reply.promise.then(next => { p.show(next, send); return next })
    p.show(off, send)
    await p.type('cursor')
    await p.press(p.save())
    const input = p.one<HTMLInputElement>('.hb-input')
    act(() => input.focus())
    await p.type('pi')
    await act(async () => { reply.resolve(done); await reply.promise })
    await act(() => delay(5))
    assert.ok(p.page.querySelector('[data-hb-tool="cursor"]'))
    assert.deepEqual([p.page.activeElement === input, input.value, p.page.querySelector<HTMLDetailsElement>('.hb-enroll')!.open], [true, 'pi', true])
    assert.deepEqual(p.problems, [])
  } finally { p.close() }
})

test('128: a tool typed by its usual name is found, and a click fills in the name that can be saved', async () => {
  const p = await open(), sent: PanelAction[] = []
  try {
    const off: BridgeView = { ...view, enabled: false, alias: '', canEnrollProfile: true }
    const names = () => [...p.page.querySelectorAll('.hb-enroll .hb-btn--chip')].map(b => b.textContent)
    const usual = ['claude-code', 'codex', 'cursor', 'hermes', 'pi']
    setUiLocale('zh')
    p.show(off, async action => { sent.push(action); return off })
    for (const [typed, found] of [['Kilo Code', ['kilo-code']], ['赫尔墨斯', ['hermes']], ['cla', ['claude-code', 'claude-desktop', 'openclaw', 'zeroclaw', 'nanoclaw']]] as const) {
      await p.type(typed)
      assert.deepEqual(names(), found, typed)
      assert.deepEqual([p.has('[role="alert"]'), p.one('.hb-input').getAttribute('aria-invalid')], [false, 'false'], typed)
    }
    await p.type('Kilo Code')
    assert.equal(p.save().disabled, true, 'nothing is saved under a name that is only close')
    await p.pick('kilo-code')
    assert.deepEqual([p.one<HTMLInputElement>('.hb-input').value, names(), p.save().disabled, p.choice('read-only').checked], ['kilo-code', ['kilo-code'], false, true])
    // A name of the owner's own, one of the usual ones and a discontinued tool leave the usual names; a path is no search.
    for (const typed of ['my-tool', 'Cursor', 'iflow', '']) { await p.type(typed); assert.deepEqual(names(), usual, typed) }
    await p.type('../codex')
    assert.deepEqual([names(), p.has('[role="alert"]')], [usual, true])
    // T3 is never among them: it has a way of its own.
    await p.type('t3')
    assert.deepEqual([names(), p.has('[role="alert"]')], [usual, true])
    assert.deepEqual([sent, p.problems], [[], []])
  } finally { p.close() }
})

test('128: folded once the bridge is on, with a name, a choice that starts read-only and one button, in both languages', () => {
  const zh = form(render({ ...view, canEnrollProfile: true })), en = form(render({ ...view, canEnrollProfile: true }, 'en'))
  assert.equal(plain(zh), '再加一个工具 工具名称 claude-code codex cursor hermes pi 只能查看 可发单 只能看连接状态，不能发任务。 授权给当前会话')
  assert.equal(plain(en), 'Add another tool Tool name claude-code codex cursor hermes pi Read-only Can send Can check the connection but not send tasks. Save for this chat')
  assert.doesNotMatch(en, han)
  assert.doesNotMatch(zh, /<details[^>]* open/)
  assert.deepEqual([...zh.matchAll(/<input type="radio"[^>]*>/g)].map(([tag]) => [tag.match(/value="([^"]+)"/)![1], tag.includes(' checked=""')]),
    [['read-only', true], ['allow-send', false]])
  assert.match(zh, /<button type="button" class="hb-btn hb-btn--primary" disabled="">授权给当前会话/)
  // Why it cannot be saved here is said before anyone tries.
  const wide = render({ ...view, canEnrollProfile: true, available: false, reason: 'permission-bypass' })
  assert.match(plain(wide.slice(0, wide.indexOf(form(wide)))), /会话权限是「完全权限」.*把本会话权限换成「仅可查看」或「工作区内修改」/)
  assert.match(plain(form(wide)), /请先处理上面的提示，再授权。/)
  assert.doesNotMatch(form(render({ ...view, canEnrollProfile: true, available: false, busy: true, reason: 'busy' })), /会话忙碌/)
  assert.equal(canInterruptRead(ask('cursor')), false)
})

test('128: the styles stay inside hb- classes, use the panel’s own colours, fit a narrow panel and a finger', () => {
  const css = readFileSync(new URL('../src/client/bridge.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map(m => [m[1]!.trim(), m[2]!] as const).filter(([s]) => /^\.hb-(?:enroll|tool-setup)/.test(s))
  assert.ok(rules.length > 0)
  const tall = new Set<string>()
  for (const [selectors, body] of rules) for (const selector of selectors.split(',').map(s => s.trim())) {
    assert.match(selector, /^\.hb-(?:enroll|tool-setup)/)
    for (const [, name] of selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) assert.match(name!, /^hb-/)
    assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b|rgb|hsl|!important|url\(|nowrap|min-inline-size:\s*[1-9]/i)
    if (/min-block-size:\s*36px/.test(body)) tall.add(selector)
  }
  for (const part of ['.hb-details-summary', '.hb-input', '.hb-btn', '.hb-check']) assert.ok(tall.has('.hb-enroll ' + part), part)
  for (const part of ['.hb-details-summary', '.hb-btn', '.hb-copy']) assert.ok(tall.has('.hb-tool-setup ' + part), part)
})

// The real panel in a DOM. Like DSH's dock, it shows every reply, a status read included.
async function open() {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true }
  const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  const problems: unknown[] = [], error = console.error
  // On a slow computer a fold says that it was opened only after the step that opened it, so outside act(). Nothing is wrong then.
  console.error = (...args) => { if (!String(args[0]).includes('not wrapped in act')) problems.push(args) }
  dom.window.addEventListener('error', e => { problems.push(e.message) })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root')!)
  const page = dom.window.document
  const text = () => page.body.textContent!
  const one = <T extends HTMLElement>(selector: string) => {
    const el = page.querySelector<T>('.hb-enroll ' + selector)
    assert.ok(el, selector)
    return el
  }
  // A fold says that it was opened or closed a moment after the fact.
  const press = async (el: HTMLElement) => {
    await act(async () => { el.click(); await delay(0) })
    await act(() => delay(5))
  }
  return {
    page, text, one, press, problems,
    show: (next: BridgeView, send: (a: PanelAction) => Promise<BridgeView>, connectorCliPath?: string) =>
      act(() => root.render(createElement(BridgePanel, { view: next, send, close() {}, connectorCliPath }))),
    pick: (name: string) => press([...page.querySelectorAll<HTMLElement>('.hb-enroll .hb-btn--chip')].find(b => b.textContent === name)!),
    type: (value: string) => act(async () => {
      const input = one<HTMLInputElement>('.hb-input')
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    }),
    choice: (value: 'read-only' | 'allow-send') => one<HTMLInputElement>(`input[value="${value}"]`),
    save: () => one<HTMLButtonElement>('.hb-btn--primary'),
    has: (selector: string) => page.querySelector('.hb-enroll ' + selector) !== null,
    command: (name: string) => page.querySelector(`[data-hb-tool="${name}"] .hb-tool-setup pre`)?.textContent,
    async settled(want: string) {
      const end = Date.now() + 4000
      while (!text().includes(want) && Date.now() < end) await act(() => delay(20))
      assert.ok(text().includes(want), want + ' | ' + text())
    },
    close() {
      act(() => root.unmount())
      console.error = error
      resetUiLocaleForTest()
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete (globalThis as Record<string, unknown>)[key]
      }
      dom.window.close()
    },
  }
}

test('128: from the panel, a tool is added, configured, revoked and added again on a real host', async () => {
  const p = await open(), f = folder()
  let h: Awaited<ReturnType<typeof desktop>> | undefined
  try {
    saveAcpRecord(f.dir, sid, 'pi')
    const acp = f.tree()
    h = await desktop(f.dir)
    const live = h, sent: PanelAction[] = [], lastSent = (): PanelAction | undefined => sent.at(-1), cli = 'C:\\Kit\\dsh-bridge.mjs'
    let current = await live.control(read)
    const send = async (action: PanelAction) => {
      sent.push(action)
      current = await live.control(action)
      p.show(current, send, cli)
      return current
    }
    setUiLocale('zh')
    p.show(current, send, cli)
    assert.equal(p.page.querySelector<HTMLDetailsElement>('.hb-enroll')!.open, true)
    assert.equal(p.one<HTMLInputElement>('.hb-input').value, '')
    assert.deepEqual([p.save().disabled, p.choice('read-only').disabled], [true, true])

    // A bad name is said in words, and only a good one can be saved. Names are lower case; a typed capital is not a mistake.
    await p.type('../x')
    assert.match(p.one('[role="alert"]').textContent!, /这个名称不能用。请用小写字母、数字、点、短横线或下划线，最多 32 位，不要用 t3 或 default。/)
    assert.deepEqual([p.save().disabled, p.one('.hb-input').getAttribute('aria-invalid')], [true, 'true'])
    await p.type('Cursor')
    assert.deepEqual([p.has('[role="alert"]'), p.save().disabled, p.choice('read-only').checked, p.choice('allow-send').checked], [false, false, true, false])
    assert.deepEqual(sent, [])

    // Default: read-only.
    await p.press(p.save())
    await p.settled('已授权 cursor（只能查看）。')
    assert.deepEqual(sent, [ask('cursor')])
    assert.equal(loadDevice(f.dir, 'cursor')!.write, false)
    assert.equal(await paired(live.client('cursor')), true)
    const row = () => { const li = p.page.querySelector('.hb-profile'); return li ? li.querySelector('.hb-cap-main')!.textContent! + li.querySelector(':scope > button')!.textContent : undefined }
    assert.equal(row(), 'cursor只能查看等它连上当前会话撤销')
    assert.equal(p.command('cursor'), "node 'C:\\Kit\\dsh-bridge.mjs' init --client cursor --remembered --lang zh")
    secretFree(p.page.body.innerHTML, f.dir, 'cursor', 'pi')
    // The form is empty and folded; the next step is on the tool's own row, open.
    const enroll = p.page.querySelector<HTMLDetailsElement>('.hb-enroll')!, setup = p.page.querySelector<HTMLDetailsElement>('.hb-tool-setup')!
    assert.deepEqual([enroll.open, p.one<HTMLInputElement>('.hb-input').value, setup.open], [false, '', true])
    assert.ok(setup.contains(p.page.activeElement), 'focus goes on to the next step')
    // There is nothing left to choose for this name, so nothing here can look like a change to the grant.
    await p.pick('cursor')
    assert.deepEqual([p.has('input[type="radio"]'), p.has('.hb-btn--primary')], [false, false])

    // One click takes it back, and the form is ready again, read-only as before.
    await p.press(p.page.querySelector<HTMLElement>('.hb-profile button')!)
    await p.settled('已撤销 cursor')
    assert.deepEqual([row(), existsSync(deviceRecordPath(f.dir, 'cursor')), p.choice('read-only').checked], [undefined, false, true])

    // Sending is chosen for one tool at a time. The cost is said next to the choice.
    await p.press(p.choice('allow-send'))
    assert.match(p.one('.hb-check').closest('.hb-details-body')!.textContent!, /可以向当前会话发任务。任务只用订阅额度，不扣官方余额。/)
    await p.pick('codex')
    assert.deepEqual([p.one<HTMLInputElement>('.hb-input').value, p.choice('read-only').checked], ['codex', true])
    await p.press(p.choice('allow-send'))
    await p.press(p.save())
    await p.settled('已授权 codex（可发单）。')
    assert.equal(row(), 'codex可发单等它连上当前会话撤销')
    await runs(live.client('codex'), 'codex-panel')
    await p.press(p.page.querySelector<HTMLElement>('.hb-profile button')!)
    await p.settled('已撤销 codex')
    await p.pick('codex')
    assert.equal(p.choice('read-only').checked, true, 'a revoked tool starts over read-only')

    // A record the list does not show is never replaced, and the owner is told what to do instead.
    act(() => setUiLocale('en'))
    await p.pick('pi')
    await p.press(p.choice('allow-send'))
    await p.press(p.save())
    await p.settled('Save access for pi: This name already has access or a record, and it was not overwritten. Revoke or clean it up in the list first. If it is not listed, use another name.')
    await until(() => lastSent()?.kind === 'read')
    assert.deepEqual(f.tree(), acp)

    // A name of the owner's own gets the general settings.
    await p.type('my-tool')
    await p.press(p.save())
    await p.settled('Access saved for my-tool (read-only).')
    assert.equal(p.command('my-tool'), "node 'C:\\Kit\\dsh-bridge.mjs' init --client generic --remembered --profile my-tool --lang en")
    assert.doesNotMatch(p.one('.hb-details-body').textContent!, han)
    assert.doesNotMatch(p.page.querySelector('.hb-tool-setup')!.textContent!, han)
    assert.equal(getUiLocale(), 'en')
    assert.deepEqual(p.problems, [])
  } finally {
    await h?.close()
    p.close()
    f.cleanup()
  }
})

test('128: for a name already in the list the form says where it stands instead of offering to save it', async () => {
  const p = await open()
  try {
    const rows: Row[] = [...sample, { profile: 'pi', version: 'p'.repeat(22), sessionId: '', write: false, unreadable: true }]
    const next: BridgeView = { ...view, canEnrollProfile: true, rememberedProfiles: rows }
    const send = async () => { throw Error('nothing to send') }
    setUiLocale('zh')
    p.show(next, send)
    // An earlier grant survives a missing connector. There is no usable command yet.
    const setup = (name: string) => p.page.querySelector(`[data-hb-tool="${name}"] .hb-tool-setup`)?.textContent
    await p.pick('cursor')
    assert.match(p.one('.hb-details-body').textContent!, /cursor 已授权，设置在上面的「设置 cursor」里。要改权限，请先撤销再重新添加。/)
    assert.deepEqual([p.command('cursor'), p.has('.hb-btn--primary')], [undefined, false])
    assert.match(setup('cursor')!, /放不进 <DSH_HOME>\/connector\/current.*重启 DSH/)
    // Neither a tool of another chat nor a damaged record can be set up from here.
    assert.deepEqual([setup('hermes'), setup('pi')], [undefined, undefined])
    assert.match(p.page.querySelector('[data-hb="client-connect"]')!.textContent!, /放不进 <DSH_HOME>\/connector\/current/)
    p.show({ ...next, connectorTooOld: true }, send)
    assert.equal(p.command('cursor'), undefined)
    assert.match(setup('cursor')!, /本机的连接器太旧，不能添加新工具/)
    assert.match(p.page.querySelector('[data-hb="client-connect"]')!.textContent!, /本机的连接器太旧/)
    p.show(next, send)
    await p.pick('hermes')
    assert.match(p.one('.hb-details-body').textContent!, /hermes 已授权给「other-main」。要改到当前会话，请先在上面撤销。/)
    await p.pick('pi')
    assert.match(p.one('.hb-details-body').textContent!, /pi 有一份损坏的记录，请先在上面清理。/)
    assert.deepEqual([p.has('pre'), p.has('.hb-btn--primary')], [false, false])
    // An alias is the owner's choice of name; the settings are still that tool's.
    p.show({ ...next, rememberedProfiles: [{ ...sample[0]!, profile: 'claude' }] }, send, '/kit/dsh-bridge.mjs')
    assert.equal(p.command('claude'), "node '/kit/dsh-bridge.mjs' init --client claude-code --remembered --profile claude --lang zh")
    // The same words whatever the route says.
    await p.pick('codex')
    p.show({ ...next, route: { mode: 'auto', officialBalanceServesT3: false } }, send)
    await p.press(p.choice('allow-send'))
    assert.match(p.one('.hb-details-body').textContent!, /可以向当前会话发任务。任务只用订阅额度，不扣官方余额。/)
    // Esc folds the form, not the whole panel.
    const card = p.page.querySelector<HTMLDetailsElement>('.hb-enroll')!
    card.open = true
    await act(async () => { p.one('.hb-input').dispatchEvent(new p.page.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    assert.equal(card.open, false)
    assert.deepEqual(p.problems, [])
  } finally { p.close() }
})

test('128: switching to another tool and back resets send permission to read-only (chips and typed names)', async () => {
  const p = await open(), f = folder()
  let h: Awaited<ReturnType<typeof desktop>> | undefined
  try {
    h = await desktop(f.dir)
    const live = h, sent: PanelAction[] = []
    let current = await live.control(read)
    const send = async (action: PanelAction) => {
      sent.push(action)
      current = await live.control(action)
      p.show(current, send)
      return current
    }
    setUiLocale('zh')
    p.show(current, send)

    // Chip round-trip: cursor (allow-send) -> codex -> cursor must reset to read-only and save read-only.
    await p.pick('cursor')
    await p.press(p.choice('allow-send'))
    assert.deepEqual([p.choice('read-only').checked, p.choice('allow-send').checked], [false, true])
    await p.pick('codex')
    assert.deepEqual([p.choice('read-only').checked, p.choice('allow-send').checked], [true, false])
    await p.pick('cursor')
    assert.deepEqual([p.choice('read-only').checked, p.choice('allow-send').checked], [true, false], 'returning to cursor via chip must stay read-only')
    await p.press(p.save())
    await p.settled('已授权 cursor（只能查看）。')
    assert.deepEqual(sent.at(-1), ask('cursor', false))
    assert.equal(loadDevice(f.dir, 'cursor')!.write, false)
    await assert.rejects(live.client('cursor').handle({ kind: 'submit', requestId: 'ro-1', text: 'ro-1' }), /READ_ONLY/)

    // Second chip round-trip: codex (allow-send) -> pi -> codex.
    await p.pick('codex')
    await p.press(p.choice('allow-send'))
    assert.equal(p.choice('allow-send').checked, true)
    await p.pick('pi')
    assert.equal(p.choice('read-only').checked, true)
    await p.pick('codex')
    assert.deepEqual([p.choice('read-only').checked, p.choice('allow-send').checked], [true, false], 'returning to codex must stay read-only')

    // Typed name round-trip (including case difference) and save: must stay read-only.
    await p.type('custom-a')
    await p.press(p.choice('allow-send'))
    assert.equal(p.choice('allow-send').checked, true)
    await p.type('custom-b')
    assert.equal(p.choice('read-only').checked, true)
    await p.type('Custom-A')
    assert.deepEqual([p.choice('read-only').checked, p.choice('allow-send').checked], [true, false], 'typing back to original tool must stay read-only')
    await p.press(p.save())
    await p.settled('已授权 custom-a（只能查看）。')
    assert.deepEqual(sent.at(-1), ask('custom-a', false))
    assert.equal(loadDevice(f.dir, 'custom-a')!.write, false)

    // Backspacing a character and retyping the same name also resets to read-only.
    await p.type('tool-x')
    await p.press(p.choice('allow-send'))
    assert.equal(p.choice('allow-send').checked, true)
    await p.type('tool-')
    await p.type('tool-x')
    assert.deepEqual([p.choice('read-only').checked, p.choice('allow-send').checked], [true, false])
    assert.deepEqual(p.problems, [])
  } finally {
    await h?.close()
    p.close()
    f.cleanup()
  }
})

test('128: bridge chip distinguishes T3-off with active named profiles on new hosts only', () => {
  const offWithProfile: BridgeView = { ...view, enabled: false, alias: '', profileCount: 1 }
  // Legacy host (no canEnrollProfile) and explicit false remain unchanged.
  for (const extra of [{}, { canEnrollProfile: false }] as Partial<BridgeView>[]) {
    const zh = render({ ...offWithProfile, ...extra }, 'zh')
    const en = render({ ...offWithProfile, ...extra }, 'en')
    assert.match(zh, /已关闭（默认）/)
    assert.doesNotMatch(zh, /对已授权的工具开启/)
    assert.match(en, /Off \(default\)/)
    assert.doesNotMatch(en, /On for the tools with access/)
  }
  // New host without active named profiles keeps default label.
  assert.match(render({ ...view, enabled: false, alias: '', canEnrollProfile: true }, 'zh'), /已关闭（默认）/)
  assert.match(render({ ...view, enabled: false, alias: '', canEnrollProfile: true }, 'en'), /Off \(default\)/)
  // New host with active named profile while T3 bridge is off says so clearly in both languages.
  const zhNew = render({ ...offWithProfile, canEnrollProfile: true }, 'zh')
  const enNew = render({ ...offWithProfile, canEnrollProfile: true }, 'en')
  assert.match(zhNew, /对已授权的工具开启/)
  assert.doesNotMatch(zhNew, /已关闭（默认）/)
  assert.match(enNew, /On for the tools with access/)
  assert.doesNotMatch(enNew, /Off \(default\)/)
  assert.doesNotMatch(enNew.replaceAll('中文', '').replace('Flash 1214 · 智能订阅', ''), han)
  // Enabled T3 bridge still says Enabled.
  assert.match(render({ ...view, enabled: true, profileCount: 1, canEnrollProfile: true }, 'zh'), /已启用/)
  assert.match(render({ ...view, enabled: true, profileCount: 1, canEnrollProfile: true }, 'en'), /Enabled/)
})

test('128: form validation syncs with host reserved profile rules before submission', async () => {
  const p = await open()
  try {
    const send = async () => { throw Error('must not submit reserved name') }
    for (const locale of ['zh', 'en'] as const) {
      act(() => setUiLocale(locale))
      p.show({ ...view, canEnrollProfile: true }, send)
      for (const reserved of ['t3', 'T3', 'default', 'Default', 'con', 'NUL.txt', 'com1', 'lpt9', 'a..b', 'x.']) {
        await p.type(reserved)
        assert.equal(p.one('.hb-input').getAttribute('aria-invalid'), 'true', `${locale}:${reserved}`)
        const alert = p.one('[role="alert"]').textContent!
        assert.ok(alert.length > 0, `${locale}:${reserved}`)
        if (locale === 'en') assert.doesNotMatch(alert, han, reserved)
        assert.deepEqual([p.save().disabled, p.choice('read-only').disabled, p.choice('allow-send').disabled], [true, true, true], `${locale}:${reserved}`)
      }
      // Host accepts constructor; form accepts normalized Constructor as well.
      await p.type('Constructor')
      assert.deepEqual([p.has('[role="alert"]'), p.one('.hb-input').getAttribute('aria-invalid'), p.save().disabled], [false, 'false', false], locale)
    }
    assert.deepEqual(p.problems, [])
  } finally { p.close() }
})

test('128: panel enrollment refuses non-atomic fallback on EXDEV and ENOSYS and leaves no record or pipe', async () => {
  const f = folder(), link = fs.linkSync
  try {
    const servers: { closed: boolean }[] = []
    const h = await desktop(f.dir, { listenDevice: async (options, config) => {
      const server = await listenLocal(options, config), state = { closed: false }
      servers.push(state)
      return { ...server, disconnect: server.disconnect.bind(server), close: async () => { await server.close(); state.closed = true } }
    } })
    try {
      for (const code of ['ENOSYS', 'EXDEV'] as const) {
        fs.linkSync = (from, to) => { throw Object.assign(Error(`${code}: atomic link unsupported '${from}' -> '${to}'`), { code, path: from, dest: to }) }
        syncBuiltinESMExports()
        await assert.rejects(h.control(ask('cursor', true)), (error: Error) => {
          secretFree(error, f.dir)
          assert.deepEqual({ ...error }, { code: 'PROFILE_NOT_SAVED' })
          return error.message === 'PROFILE_NOT_SAVED'
        }, code)
        assert.deepEqual([f.tree(), servers.at(-1)], [[], { closed: true }], code)
        assert.equal('rememberedProfiles' in await h.control(read), false, code)
      }
    } finally { await h.close() }
  } finally {
    fs.linkSync = link
    syncBuiltinESMExports()
    f.cleanup()
  }
})

test('128: init help documents panel enrollment without quitting DSH in both languages', () => {
  const defaults = {
    runtime: { command: process.execPath, runAsNode: false }, entryPath: join(tmpdir(), 'dsh-bridge.mjs'),
    dshHome: tmpdir(), customHome: false, windows: process.platform === 'win32',
  }
  const zh = generateClientConfig(['--lang', 'zh'], defaults)
  const en = generateClientConfig(['--lang', 'en'], defaults)
  assert.match(zh, /「桥接」面板.*无需退出 DSH/)
  assert.match(en, /Bridge panel.*no need to quit DSH/i)
  assert.doesNotMatch(en, han)
})

test('128: disabling bridge invalidates all previously queued panel enrollments so none can save or send after disable', async () => {
  const f = folder()
  try {
    let firstEntered!: () => void
    const onFirstEnter = new Promise<void>(r => { firstEntered = r })
    let unlockFirst!: () => void
    const firstGate = new Promise<void>(r => { unlockFirst = r })
    let calls = 0
    const h = await desktop(f.dir, {
      listenDevice: async (options, config) => {
        if (++calls === 1) {
          firstEntered()
          await firstGate
        }
        return listenLocal(options, config)
      },
    })
    try {
      const first = h.control(ask('first-tool', true))
      await onFirstEnter
      const second = h.control(ask('second-tool', true))
      const disabled = h.control({ kind: 'disable' })
      unlockFirst()
      const [r1, r2, rd] = await Promise.allSettled([first, second, disabled])
      assert.equal(rd.status, 'fulfilled')
      assert.equal(r1.status, 'rejected')
      assert.equal(r2.status, 'rejected')
      assert.equal('rememberedProfiles' in await h.control(read), false)
      assert.deepEqual(f.tree(), [])
      assert.equal(await paired(h.client('first-tool')), false)
      assert.equal(await paired(h.client('second-tool')), false)
      // A brand-new enrollment AFTER disable still works normally.
      await h.control(ask('after-disable', false))
      assert.equal(await paired(h.client('after-disable')), true)
    } finally { await h.close() }
  } finally { f.cleanup() }
})
