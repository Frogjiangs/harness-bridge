import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { applyClientFile } from '../src/client-config-file.ts'
import { generateClientConfig, planClientInit } from '../src/client-config-gen.ts'
import { clientLocations } from '../src/client-locations.ts'
import { parseView } from '../src/client/remote.ts'
import { createDesktopHost } from '../src/desktop.ts'
import { LIVE_JOBS_SQLITE } from '../src/device-maintenance.ts'
import type { clientReport } from '../src/doctor-clients.ts'
import { grantScope } from '../src/grant-scope.ts'
import { saveDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test
function fixture(name: string, run: (root: string) => void | Promise<void>) {
  test(name, async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'hb130-'))
    try { await run(root) } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
  })
}

fixture('the first read after unlocking recovers a revoked, unready profile without client traffic', async dir => {
  const ctx = new Context()
  const services = ctx as unknown as { provide(name: string, value: unknown): void }
  services.provide('connection', { allowsRemoteAuthorities: false })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  services.provide('sessions', { get: (id: string) => ({ id, header: { title: id } }) })
  services.provide('agents', { get: (id: string) => ({ id }), list: () => [] })
  const sid = 'main-130', profile = 'hermes', file = join(dir, LIVE_JOBS_SQLITE)
  const device = saveDevice(dir, sid, true, { profile })
  const scope = grantScope({ hostId: 'local', direction: 'in', grantId: device.id, bindingId: sid })
  const db = new JobStore(file, { busyTimeoutMs: 2000 })
  const lock = new DatabaseSync(file)
  let host: ReturnType<typeof createDesktopHost> | undefined
  try {
    const { id } = db.create(scope, 'interrupted', 'fixture').job
    assert.ok(db.start(scope, id, sid))
    lock.exec('BEGIN IMMEDIATE')
    host = createDesktopHost(ctx, {
      live: true, scope: 'live:', route: async () => ({}), snapshot: async () => undefined,
      agent: { inspect: () => ({ available: true, busy: false, model: 'fixture', provider: 'fixture' }),
        async run() { throw Error('Unexpected dispatch') } },
    }, db, Date.now, dir)
    await host.restored
    const { control } = host
    const read = async (session: string, refresh = false) => parseView(await control(session, { kind: 'read', refresh }), session)
    const { version } = (await read(sid)).rememberedProfiles![0]
    const reply = await control(sid, { kind: 'revoke-profile', profile, version, mode: 'revoke' })
    assert.deepEqual(reply.revokedProfile, { profile, sessionId: sid, needsReview: 'unknown' })
    const busyStart = Date.now()
    assert.deepEqual((await read(sid, true)).jobs, [])
    assert.ok(Date.now() - busyStart < 500, 'a refresh while DB is write-locked must stay zero-wait')
    lock.exec('ROLLBACK')
    await read('elsewhere', true)
    assert.equal(db.get(scope, id)?.state, 'running')
    const view = await read(sid)
    assert.deepEqual(view.jobs.filter(j => j.needsReview).map(j => [j.id, j.state]), [[id, 'uncertain']])
  } finally {
    lock.close()
    try { await host?.close(); await ctx.fiber.dispose() } finally { db.close() }
  }
})

const defaults = { runtime: { command: '/bin/node', runAsNode: false }, entryPath: '/opt/dsh-bridge.mjs',
  dshHome: '/test/home', customHome: false, windows: process.platform === 'win32', language: 'en' }
function edit(id: string, path: string, mode: '--write' | '--remove') {
  const plan = planClientInit(['--client', id, '--config', path, mode], defaults)
  assert.ok(typeof plan !== 'string')
  applyClientFile(plan)
}
function doctor(root: string, id: string, lang = 'en') {
  const home = join(root, 'home')
  const cli = fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url))
  const report: ReturnType<typeof clientReport> = JSON.parse(execFileSync(process.execPath,
    ['--permission', '--allow-fs-read=*', cli, '--clients', '--client', id, '--json', '--lang', lang],
    { cwd: root, encoding: 'utf8', windowsHide: true, env: { SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home } }))
  return report.clients[0]
}

fixture('Nanobot 0.5.1 uses seconds, accepts both field spellings and flags its 30-second default', root => {
  const path = join(root, 'home/.nanobot/config.json')
  mkdirSync(dirname(path), { recursive: true })
  edit('nanobot', path, '--write')
  const data = JSON.parse(readFileSync(path, 'utf8'))
  const entry = data.tools.mcpServers['dsh-bridge']
  assert.equal(entry.toolTimeout, 620)
  assert.deepEqual(doctor(root, 'nanobot').advice, [])
  entry.toolTimeout = 30
  writeFileSync(path, JSON.stringify(data))
  assert.match(doctor(root, 'nanobot').advice.join(' '), /toolTimeout: 620 .*seconds/)
  assert.throws(() => edit('nanobot', path, '--remove'), /does not exactly match/)
  delete entry.toolTimeout
  for (const seconds of [620, 30, undefined]) {
    entry.tool_timeout = seconds
    writeFileSync(path, JSON.stringify(data))
    const advice = doctor(root, 'nanobot').advice
    if (seconds === 620) assert.deepEqual(advice, [])
    else assert.match(advice.join(' '), /toolTimeout.{1,4}620\b.*seconds/)
  }
  assert.match(doctor(root, 'nanobot', 'zh').advice.join(' '), /toolTimeout.{1,4}620.*秒/)
  assert.throws(() => edit('nanobot', path, '--write'), /added this entry without toolTimeout: 620/)
  edit('nanobot', path, '--remove') // unchanged pre-0.5.20 entry
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).tools.mcpServers, {})
})

fixture('ForgeCode keeps the project path first and also finds the user file without project trust', root => {
  const { files, label } = clientLocations(false, (_, en) => en).forgecode
  assert.deepEqual(files, ['.mcp.json', '~/forge/.mcp.json', '~/.forge/.mcp.json'])
  assert.deepEqual(label.split(/ (?:or|\/) /), files)
  assert.match(generateClientConfig(['--client', 'forgecode'], defaults), /~\/\.forge\/\.mcp\.json.*trust/is)
  const user = join(root, 'home/.forge/.mcp.json'), project = join(root, '.mcp.json')
  mkdirSync(dirname(user), { recursive: true })
  const visible = () => doctor(root, 'forgecode').visibleAt
  edit('forgecode', user, '--write')
  assert.deepEqual(visible(), ['~/.forge/.mcp.json'])
  edit('forgecode', project, '--write')
  assert.deepEqual(visible(), ['.mcp.json', '~/.forge/.mcp.json'])
  edit('forgecode', user, '--remove')
  assert.deepEqual(visible(), [files[0]])
  edit('forgecode', project, '--remove')
  assert.deepEqual(visible(), [])
})

test('Command Code warns in comments only for spaced Windows launch paths and keeps the single add command', () => {
  for (const language of ['zh', 'en']) for (const windows of [true, false]) {
    for (const command of ['C:\\node.exe', 'C:\\Node JS\\node.exe']) for (const folder of ['bin', 'my bin']) {
      const entryPath = 'C:\\' + folder + '\\dsh-bridge.mjs'
      const text = generateClientConfig(['--client', 'command-code'], {
        ...defaults, windows, language, entryPath, runtime: { command, runAsNode: false },
      })
      const [add, guide] = text.split('\n\n')
      assert.equal(add, (windows ? "cmdc mcp add dsh-bridge '--'" : 'cmd mcp add dsh-bridge --') + " '" + command + "' '" + entryPath + "'")
      assert.ok(guide.split('\n').every(line => line.startsWith('# ')))
      assert.equal(/8\.3/.test(guide), windows && (command + entryPath).includes(' '))
      assert.equal(/\p{Script=Han}/u.test(guide), language === 'zh')
    }
  }
})
