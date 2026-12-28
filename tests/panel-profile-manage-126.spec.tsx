// @vitest-environment node
import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import { canInterruptRead } from '../src/client/panel-jobs.ts'
import { parseAction, parseView } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { forgetDeviceCli, LIVE_JOBS_SQLITE, rememberDeviceFromJob } from '../src/device-maintenance.ts'
import { grantScope } from '../src/grant-scope.ts'
import { deviceRecordPath, loadDevice, saveDevice } from '../src/remembered-device.ts'
import { JobStore, JobStoreError } from '../src/store.ts'
import { createSubscriptionClient, parseSubscriptionArgs } from '../src/subscription-cli.ts'
import { saveAcpRecord } from './fixtures/old-acp-record.ts'

const test: typeof import('node:test').test = process.env.VITEST
  ? (await import('vitest')).it as unknown as typeof import('node:test').test
  : (await import('node:test')).test
const sid = 'main-126'
const han = /\p{Script=Han}/u
type Listed = Pick<BridgeView, 'rememberedProfiles'>
type Row = NonNullable<BridgeView['rememberedProfiles']>[number]
const rowsOf = (view: Listed) => view.rememberedProfiles
const namesOf = (view: Listed) => rowsOf(view)?.map(r => r.profile)
/** What a panel that shows this row sends when its button is clicked, however old that panel is. */
function click(view: Listed, profile: string): PanelAction {
  const row = rowsOf(view)?.find(r => r.profile === profile)
  assert.ok(row, profile)
  return { kind: 'revoke-profile', profile, mode: row.unreadable ? 'cleanup' : 'revoke', version: row.version }
}
const forged = (profile: string, mode: 'revoke' | 'cleanup' = 'revoke'): PanelAction => ({ kind: 'revoke-profile', profile, mode, version: 'A'.repeat(22) })
const stale = /STALE_PROFILE_VIEW/

async function until(check: () => boolean) {
  const end = Date.now() + 4000
  while (!check() && Date.now() < end) await delay(20)
  assert.ok(check())
}

function folder() {
  const home = mkdtempSync(join(tmpdir(), 'hb126-'))
  const dir = join(home, 'state', 'harness-bridge')
  mkdirSync(dir, { recursive: true })
  return { home, dir, cleanup: () => rmSync(home, { recursive: true, force: true, maxRetries: 4 }) }
}

// Real host, journal, records and encrypted local pipes. Only the model turn is controlled by the test.
async function desktop(dir: string, profiles: readonly (string | undefined)[], remote = false, customDb?: JobStore) {
  const ctx = new Context()
  const services = ctx as unknown as { provide(name: string, value: unknown): void }
  services.provide('connection', { allowsRemoteAuthorities: remote })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  services.provide('sessions', { get: (id: string) => ({ id, header: { title: id } }) })
  services.provide('agents', { get: (id: string) => ({ id }), list: () => [] })
  const active = new Map<string, AbortSignal>()
  const finish = Promise.withResolvers<void>()
  let calls = 0
  const port: DesktopPort = {
    live: true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
    workerHost: () => ({
      modeOf: () => 'workspace-write', cwdOf: () => dir, setMode() {},
      async create() { throw Error('Unexpected worker') },
    }),
    agent: {
      inspect: id => ({ available: id === sid, busy: false, provider: 'fixture', model: 'fixture' }),
      async run(_id, text, signal) {
        calls++
        if (text.startsWith('hold-')) {
          active.set(text, signal)
          await Promise.race([finish.promise, new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))])
        }
        return { stopReason: 'end_turn', text: 'reply-' + text }
      },
    },
  }
  const db = customDb ?? new JobStore(join(dir, LIVE_JOBS_SQLITE))
  const host = createDesktopHost(ctx, port, db, Date.now, dir, { connectorDir: dir })
  const clients = profiles.map(profile => createSubscriptionClient(
    parseSubscriptionArgs(['--remembered', ...profile === undefined ? [] : ['--profile', profile]]), dir))
  async function close() {
    finish.resolve()
    for (const c of clients) c.close()
    try { await host.close(); await ctx.fiber.dispose() } finally { db.close() }
  }
  try { await host.restored } catch (error) { await close(); throw error }
  // Exactly what the panel gets: the action is parsed on the way in and the reply on the way out.
  const control = async (action: unknown, session = sid) =>
    parseView(JSON.parse(JSON.stringify(await host.control(session, parseAction(action)))), session)
  return { host, db, clients, active, finish, control, close, calls: () => calls }
}
type Desktop = Awaited<ReturnType<typeof desktop>>

const paired = async (h: Desktop, i: number) => (await h.clients[i]!.handle({ kind: 'connection' }) as { paired: boolean }).paired
async function hold(h: Desktop, i: number, text: string) {
  const { id } = await h.clients[i]!.handle({ kind: 'submit', requestId: text, text }) as { id: string }
  await until(() => h.active.has(text))
  return id
}
async function runs(h: Desktop, i: number, text: string) {
  const { id } = await h.clients[i]!.handle({ kind: 'submit', requestId: text, text }) as { id: string }
  const { job } = await h.clients[i]!.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: 2500 }) as { job: { state: string; result?: string } }
  assert.deepEqual([job.state, job.result], ['completed', 'reply-' + text])
  return id
}

test('126: the view lists every Desktop profile without key, id or path, and never an ACP one', async () => {
  const f = folder()
  try {
    saveDevice(f.dir, sid, true)
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    saveDevice(f.dir, 'other-main', false, { profile: 'hermes', replace: true, now: () => 1_800_000_000_000 })
    saveAcpRecord(f.dir, sid, 'pi')
    const h = await desktop(f.dir, [])
    try {
      const expected = [
        { profile: 'cursor', sessionId: sid, write: true, connected: false },
        { profile: 'hermes', sessionId: 'other-main', write: false, rememberedAt: 1_800_000_000_000, connected: false },
      ]
      // Grants belong to the computer, so any session's panel shows them.
      for (const session of [sid, 'elsewhere']) {
        const view = await h.control({ kind: 'read' }, session)
        assert.deepEqual(rowsOf(view)?.map(({ version: _, ...row }) => row), expected)
        // The mark says which record a row is about, and nothing else about it. It holds still while the record does.
        const marks = rowsOf(view)!.map(r => r.version)
        for (const mark of marks) assert.match(mark, /^[\w-]{22}$/)
        assert.equal(new Set(marks).size, 2)
        assert.deepEqual(rowsOf(await h.control({ kind: 'read' })), rowsOf(view))
        const text = JSON.stringify(rowsOf(view))
        for (const name of ['cursor', 'hermes', 'pi']) {
          const { id, key } = JSON.parse(readFileSync(deviceRecordPath(f.dir, name), 'utf8'))
          for (const secret of [id, key, Buffer.from(key, 'base64url').toString('hex')]) assert.ok(!text.includes(secret))
        }
        assert.doesNotMatch(text, /"(?:key|id|path|dir|target)"|profiles|paired-device|hb126-|"pi"/)
      }
    } finally { await h.close() }
    // A host that does not use saved grants has none to show.
    const away = await desktop(f.dir, [], true)
    try { assert.equal('rememberedProfiles' in await away.control({ kind: 'read' }), false) } finally { await away.close() }
  } finally { f.cleanup() }
})

test('126: no named profile leaves the view without the field', async () => {
  const f = folder()
  try {
    saveDevice(f.dir, sid, true)
    saveAcpRecord(f.dir, sid, 'pi')
    const h = await desktop(f.dir, [])
    try { assert.equal('rememberedProfiles' in await h.control({ kind: 'read' }), false) } finally { await h.close() }
  } finally { f.cleanup() }
})

test('126: revoking Cursor stops it at once; T3, Hermes and ACP keep their grants and T3 and Hermes still run jobs', async () => {
  const f = folder()
  try {
    const names = [undefined, 'hermes', 'cursor'] as const
    for (const profile of names) saveDevice(f.dir, sid, true, { profile })
    saveAcpRecord(f.dir, sid, 'pi')
    const kept = [undefined, 'hermes', 'pi'].map(name => [deviceRecordPath(f.dir, name), readFileSync(deviceRecordPath(f.dir, name))] as const)
    const h = await desktop(f.dir, names)
    let marked: PanelAction
    try {
      for (const i of [0, 1, 2]) assert.equal(await paired(h, i), true)
      await runs(h, 2, 'cursor-before')
      const t3 = await hold(h, 0, 'hold-t3'), hermes = await hold(h, 1, 'hold-hermes')
      const before = await h.control({ kind: 'read' })
      marked = click(before, 'hermes')
      const view = await h.control(click(before, 'cursor'))
      // The reply itself already shows the change; no second read is needed.
      assert.deepEqual(namesOf(view), ['hermes'])
      assert.deepEqual(view.revokedProfile, { profile: 'cursor', sessionId: sid, needsReview: false })
      assert.equal(view.profileCount, 1)
      assert.equal(existsSync(deviceRecordPath(f.dir, 'cursor')), false)
      await assert.rejects(h.clients[2]!.handle({ kind: 'submit', requestId: 'late', text: 'late' }))
      assert.equal(await paired(h, 2), false)
      for (const [path, bytes] of kept) assert.deepEqual(readFileSync(path), bytes)
      // Work already running for the others goes on, and they can send more.
      for (const name of ['hold-t3', 'hold-hermes']) assert.equal(h.active.get(name)!.aborted, false)
      h.finish.resolve()
      for (const [i, id] of [[0, t3], [1, hermes]] as const) {
        const { job } = await h.clients[i]!.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: 2500 }) as { job: { state: string } }
        assert.equal(job.state, 'completed')
      }
      await runs(h, 0, 't3-after')
      await runs(h, 1, 'hermes-after')
      // The same click again, from this panel or another: it is gone, which is all that was asked.
      for (const session of [sid, 'elsewhere']) assert.deepEqual(namesOf(await h.control(click(before, 'cursor'), session)), ['hermes'])
    } finally { await h.close() }
    const again = await desktop(f.dir, names)
    try {
      assert.deepEqual(await Promise.all([0, 1, 2].map(i => paired(again, i))), [true, true, false])
      // A mark lasts as long as the host that made it. A panel older than that has to look again first.
      const kept = click(await again.control({ kind: 'read' }), 'hermes')
      assert.notDeepEqual(kept, marked)
      await assert.rejects(again.control(marked), stale)
      assert.equal(await paired(again, 1), true)
    } finally { await again.close() }
  } finally { f.cleanup() }
})

test('126: revoking Cursor interrupts the job it has running and nobody else’s', async () => {
  const f = folder()
  try {
    const names = [undefined, 'hermes', 'cursor'] as const
    for (const profile of names) saveDevice(f.dir, sid, true, { profile })
    const h = await desktop(f.dir, names)
    try {
      for (const [i, text] of ['hold-t3', 'hold-hermes', 'hold-cursor'].entries()) await hold(h, i, text)
      // Clicked twice before either answers.
      const once = click(await h.control({ kind: 'read' }), 'cursor')
      const [view] = await Promise.all([h.control(once, 'elsewhere'), h.control(once, 'elsewhere')])
      assert.deepEqual(['hold-t3', 'hold-hermes', 'hold-cursor'].map(text => h.active.get(text)!.aborted), [false, false, true])
      assert.deepEqual(namesOf(view), ['hermes'])
      // Its outcome is unknown, so the main session still asks the owner to check it, as after `forget --profile`.
      const [job] = (await h.control({ kind: 'read' })).jobs.filter(j => j.needsReview)
      assert.deepEqual([job?.state, job?.error], ['uncertain', 'PAIR_REVOKED'])
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('126: a damaged Desktop record is listed and cleared; damaged ACP records and links are neither', async () => {
  const f = folder()
  try {
    saveDevice(f.dir, sid, true)
    saveDevice(f.dir, sid, true, { profile: 'hermes' })
    for (const profile of ['cursor', 'live-one']) saveDevice(f.dir, sid, true, { profile })
    for (const profile of ['acp-a', 'acp-b', 'acp-c']) saveAcpRecord(f.dir, sid, profile)
    const cursor = deviceRecordPath(f.dir, 'cursor'), t3 = readFileSync(deviceRecordPath(f.dir))
    writeFileSync(cursor, '{')
    writeFileSync(deviceRecordPath(f.dir, 'acp-a'), '{"target":"acp","format":0}')
    writeFileSync(deviceRecordPath(f.dir, 'acp-b'), '{"format":1,"target":"acp",')
    writeFileSync(deviceRecordPath(f.dir, 'acp-c'), '{"target":"later-kind"}')
    symlinkSync(join(f.dir, 'profiles', 'hermes'), join(f.dir, 'profiles', 'linked'), 'junction')
    const others = ['acp-a', 'acp-b', 'acp-c', 'hermes'].map(name => [deviceRecordPath(f.dir, name), readFileSync(deviceRecordPath(f.dir, name))] as const)
    const damaged = { profile: 'cursor', sessionId: '', write: false, unreadable: true }
    const h = await desktop(f.dir, ['live-one'])
    try {
      const view = await h.control({ kind: 'read' })
      assert.deepEqual(namesOf(view), ['cursor', 'hermes', 'live-one'])
      const { version: _, ...first } = rowsOf(view)![0]!
      assert.deepEqual(first, damaged)
      for (const name of ['acp-a', 'acp-b', 'acp-c', 'linked']) for (const mode of ['revoke', 'cleanup'] as const) {
        await assert.rejects(h.control(forged(name, mode)), stale, name)
      }
      assert.deepEqual(namesOf(await h.control(click(view, 'cursor'))), ['hermes', 'live-one'])
      assert.equal(existsSync(cursor), false)
      // Damaged after the panel listed it as a grant, its listener still up: the connection ends, and the owner sees what is left first.
      assert.equal(await paired(h, 0), true)
      writeFileSync(deviceRecordPath(f.dir, 'live-one'), '{')
      await assert.rejects(h.control(click(view, 'live-one')), stale)
      assert.equal(await paired(h, 0), false)
      assert.equal(readFileSync(deviceRecordPath(f.dir, 'live-one'), 'utf8'), '{')
      assert.deepEqual(namesOf(await h.control(click(await h.control({ kind: 'read' }), 'live-one'))), ['hermes'])
      for (const [path, bytes] of others) assert.deepEqual(readFileSync(path), bytes)
      assert.deepEqual(readFileSync(deviceRecordPath(f.dir)), t3)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('126: a panel from before the same name was enrolled again cannot remove the new grant', async () => {
  const f = folder()
  try {
    for (const profile of [undefined, 'cursor']) saveDevice(f.dir, sid, true, { profile })
    const path = deviceRecordPath(f.dir, 'cursor')
    const first = await desktop(f.dir, [undefined, 'cursor'])
    let old: BridgeView, job: string
    try { old = await first.control({ kind: 'read' }); job = await runs(first, 0, 'seed') } finally { await first.close() }
    // The owner's own commands, with DSH closed: forgotten twice, then enrolled twice for the same session and access.
    for (const _ of [1, 2]) forgetDeviceCli(f.dir, 'cursor')
    assert.deepEqual([1, 2].map(() => rememberDeviceFromJob(f.dir, { jobId: job, write: true, profile: 'cursor' }).changed), [true, false])
    const renewed = readFileSync(path)
    const h = await desktop(f.dir, [undefined, 'cursor'])
    try {
      const view = await h.control({ kind: 'read' })
      const shown = (v: Listed) => rowsOf(v)?.map(({ version: _, ...row }) => row)
      assert.deepEqual(shown(view), shown(old), 'nothing on screen tells the two apart')
      const running = await hold(h, 1, 'hold-new')
      await assert.rejects(h.control(click(old, 'cursor')), stale)
      assert.deepEqual(readFileSync(path), renewed)
      assert.equal(h.active.get('hold-new')!.aborted, false)
      h.finish.resolve()
      const { job: done } = await h.clients[1]!.handle({ kind: 'wait', id: running, until: 'terminal', timeoutMs: 2500 }) as { job: { state: string } }
      assert.equal(done.state, 'completed')
      await runs(h, 1, 'cursor-new')

      // Replaced under a running host: the panel's own grant is cut off, the one that took its name is not touched.
      saveDevice(f.dir, sid, true, { profile: 'cursor', replace: true })
      const third = readFileSync(path)
      await assert.rejects(h.control(click(view, 'cursor')), stale)
      assert.deepEqual(readFileSync(path), third)
      assert.equal(await paired(h, 1), false)
      // Once the owner has seen the current row, one click is enough.
      const latest = await h.control({ kind: 'read' })
      assert.equal('rememberedProfiles' in await h.control(click(latest, 'cursor')), false)
      assert.equal(existsSync(path), false)
      assert.equal(await paired(h, 0), true)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('126: a grant enrolled while the old connection is still closing is kept', async () => {
  const f = folder()
  try {
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    const path = deviceRecordPath(f.dir, 'cursor')
    const h = await desktop(f.dir, ['cursor'])
    try {
      await hold(h, 0, 'hold-cursor')
      const view = await h.control({ kind: 'read' })
      const closing = h.control(click(view, 'cursor'))
      assert.equal(existsSync(path), false)
      saveDevice(f.dir, sid, true, { profile: 'cursor' })
      const next = readFileSync(path)
      const reply = await closing
      assert.equal(h.active.get('hold-cursor')!.aborted, true)
      assert.deepEqual(readFileSync(path), next)
      assert.deepEqual(namesOf(reply), ['cursor'])
      assert.notEqual(rowsOf(reply)![0]!.version, rowsOf(view)![0]!.version)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('126: when the file cannot be deleted the connection still ends for good, and the same click works later', async () => {
  const f = folder(), unlink = fs.unlinkSync
  try {
    for (const profile of ['cursor', 'broken']) saveDevice(f.dir, sid, true, { profile })
    writeFileSync(deviceRecordPath(f.dir, 'broken'), '{')
    const h = await desktop(f.dir, ['cursor'])
    try {
      const view = await h.control({ kind: 'read' })
      fs.unlinkSync = path => {
        if (String(path).endsWith('paired-device.v1.json')) throw Object.assign(Error('EBUSY'), { code: 'EBUSY' })
        unlink(path)
      }
      syncBuiltinESMExports()
      for (const name of ['cursor', 'broken']) await assert.rejects(h.control(click(view, name)), /DEVICE_CLEANUP_FAILED/, name)
      assert.equal(await paired(h, 0), false)
      assert.deepEqual(rowsOf(await h.control({ kind: 'read' })), rowsOf(view))
    } finally { await h.close() }
    const next = await desktop(f.dir, ['cursor'])
    try {
      assert.equal(await paired(next, 0), false)
      const view = await next.control({ kind: 'read' })
      fs.unlinkSync = unlink
      syncBuiltinESMExports()
      await next.control(click(view, 'broken'))
      assert.equal('rememberedProfiles' in await next.control(click(view, 'cursor')), false)
    } finally { await next.close() }
  } finally {
    fs.unlinkSync = unlink
    syncBuiltinESMExports()
    f.cleanup()
  }
})

test('126: a panel that still shows a damaged record cannot clear it once it is a working grant again', async () => {
  const f = folder()
  try {
    for (const profile of ['cursor', 'hermes']) saveDevice(f.dir, sid, true, { profile })
    const path = deviceRecordPath(f.dir, 'cursor'), valid = readFileSync(path)
    writeFileSync(path, '{')
    const h = await desktop(f.dir, [])
    try {
      const old = await h.control({ kind: 'read' })
      assert.equal(rowsOf(old)![0]!.unreadable, true)
      writeFileSync(path, valid)
      await assert.rejects(h.control(click(old, 'cursor')), stale)
      assert.deepEqual(readFileSync(path), valid)
      // Even with the current mark, cleaning up never removes a working grant, nor revoking a damaged record.
      const view = await h.control({ kind: 'read' })
      await assert.rejects(h.control({ ...click(view, 'cursor'), mode: 'cleanup' }), stale)
      assert.deepEqual(readFileSync(path), valid)
      writeFileSync(path, '{')
      await assert.rejects(h.control({ ...click(await h.control({ kind: 'read' }), 'cursor'), mode: 'revoke' }), stale)
      assert.equal(readFileSync(path, 'utf8'), '{')
      // Clearing the same damaged record twice is fine.
      const again = click(await h.control({ kind: 'read' }), 'cursor')
      for (const _ of [1, 2]) assert.deepEqual(namesOf(await h.control(again)), ['hermes'])
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('126: the current mark with the wrong intent leaves a connected grant, its record and its running job alone', async () => {
  const f = folder()
  try {
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    const path = deviceRecordPath(f.dir, 'cursor'), kept = readFileSync(path)
    const h = await desktop(f.dir, ['cursor'])
    try {
      assert.equal(await paired(h, 0), true)
      const id = await hold(h, 0, 'hold-cursor')
      const view = await h.control({ kind: 'read' })
      await assert.rejects(h.control({ ...click(view, 'cursor'), mode: 'cleanup' }), stale)
      assert.deepEqual(readFileSync(path), kept)
      assert.equal(await paired(h, 0), true)
      assert.equal(h.active.get('hold-cursor')!.aborted, false)
      h.finish.resolve()
      const { job } = await h.clients[0]!.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: 2500 }) as { job: { state: string; result?: string } }
      assert.deepEqual([job.state, job.result], ['completed', 'reply-hold-cursor'])
      await runs(h, 0, 'cursor-after')
      // The row is still the current one, and its own button still works.
      assert.equal('rememberedProfiles' in await h.control(click(view, 'cursor')), false)
      assert.equal(existsSync(path), false)
      assert.equal(await paired(h, 0), false)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('126: hostile names, marks and ACP records change nothing on disk and close no connection', async () => {
  const f = folder()
  try {
    // `constructor` is a name the owner may really use. It must behave like any other.
    for (const profile of [undefined, 'cursor', 'hermes', 'constructor']) saveDevice(f.dir, sid, true, { profile })
    for (const profile of ['pi', 'acp-cut', 'acp-old', 'acp-later']) saveAcpRecord(f.dir, sid, profile)
    writeFileSync(deviceRecordPath(f.dir, 'acp-cut'), '{"format":1,"target":"acp",')
    writeFileSync(deviceRecordPath(f.dir, 'acp-old'), '{"target":"acp","format":0}')
    writeFileSync(deviceRecordPath(f.dir, 'acp-later'), '{"target":"later-kind"}')
    writeFileSync(join(f.dir, 'x'), 'outside the profiles')
    const tree = () => readdirSync(f.dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && !e.name.includes('.sqlite'))
      .map(e => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), 'base64')]).sort()
    const h = await desktop(f.dir, [undefined, 'cursor', 'constructor'])
    try {
      const view = await h.control({ kind: 'read' }), before = tree()
      assert.deepEqual(namesOf(view), ['constructor', 'cursor', 'hermes'])
      const good = click(view, 'cursor')
      // Refused on the way in, by the panel's parser and again by the host. Windows folders ignore case, so case variants count.
      for (const profile of ['../x', '..\\x', '../../x', '..', '.', '', ' cursor', 'cursor ', 'a/b', 'a\\b', 'cursor/../hermes', '/etc', 'C:\\x', 'cursor\0', 'cursor\n',
        '__proto__', '__defineGetter__', 'Cursor', 'CURSOR', 'cursoR', 'Constructor', 'ｃursor', 'a'.repeat(33), 7, null, undefined, ['cursor'], { toString: () => 'cursor' }]) {
        assert.throws(() => parseAction({ ...good, profile }), TypeError, String(profile))
        await assert.rejects(h.host.control(sid, { ...good, profile }), TypeError)
      }
      for (const bad of [{ mode: undefined }, { mode: 'delete' }, { mode: 'constructor' }, { version: undefined }, { version: '' }, { version: 1 }, { version: '../x' },
        { version: 'a'.repeat(21) }, { version: 'a'.repeat(23) }, { version: ['a'.repeat(22)] }]) {
        assert.throws(() => parseAction({ ...good, ...bad }), TypeError, JSON.stringify(bad))
        await assert.rejects(h.host.control(sid, { ...good, ...bad }), TypeError)
      }
      // Fields that are only inherited are not fields.
      assert.throws(() => parseAction(Object.assign(Object.create(good), { kind: 'revoke-profile' })), TypeError)
      assert.throws(() => parseAction(JSON.parse('{"kind":"revoke-profile","__proto__":' + JSON.stringify(good) + '}')), TypeError)
      assert.deepEqual(parseAction({ ...good, write: true, path: '/x', target: 'acp' }), good)
      for (const name of ['t3', 'default', 'con', 'nul.txt', 'a..b', 'x.']) await assert.rejects(h.control(forged(name)), /INVALID_PROFILE/, name)
      // A made-up mark, or one that belongs to another row, removes nothing. No ACP record ever has a mark.
      for (const mode of ['revoke', 'cleanup'] as const) {
        for (const name of ['pi', 'acp-cut', 'acp-old', 'acp-later', 'cursor', 'constructor']) {
          await assert.rejects(h.control(forged(name, mode)), stale, name)
          if (name !== 'cursor') await assert.rejects(h.control({ ...good, profile: name, mode }), stale, name)
        }
      }
      // Nothing is enrolled under these: nothing to remove, and nothing is made or found through a prototype.
      for (const name of ['valueof', 'hasownproperty', 'nobody']) assert.deepEqual(rowsOf(await h.control(forged(name))), rowsOf(view))
      assert.deepEqual(tree(), before)
      assert.deepEqual(await Promise.all([0, 1, 2].map(i => paired(h, i))), [true, true, true])
      // An ACP record that has since taken the listed name keeps it.
      const path = deviceRecordPath(f.dir, 'hermes')
      saveAcpRecord(f.dir, sid, 'hermes', { replace: true })
      for (const bytes of [readFileSync(path), Buffer.from('{"target":"acp",')]) {
        writeFileSync(path, bytes)
        for (const mode of ['revoke', 'cleanup'] as const) await assert.rejects(h.control({ ...click(view, 'hermes'), mode }), stale)
        assert.deepEqual(readFileSync(path), bytes)
      }
      assert.deepEqual(namesOf(await h.control(click(view, 'constructor'))), ['cursor'])
      assert.deepEqual(await Promise.all([0, 1, 2].map(i => paired(h, i))), [true, true, false])
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('126: revoked from another session’s panel, the reply says the grant’s own session has a task to check', async () => {
  const f = folder()
  try {
    // No default T3 grant: nothing else on this panel would mention the main session.
    for (const profile of ['cursor', 'hermes']) saveDevice(f.dir, sid, true, { profile })
    const h = await desktop(f.dir, ['cursor', 'hermes'])
    try {
      await hold(h, 0, 'hold-cursor')
      const reply = await h.control(click(await h.control({ kind: 'read' }, 'elsewhere'), 'cursor'), 'elsewhere')
      assert.deepEqual(reply.jobs, [])
      assert.deepEqual(reply.revokedProfile, { profile: 'cursor', sessionId: sid, needsReview: true })
      assert.ok(!('revokedProfile' in await h.control({ kind: 'read' }, 'elsewhere')))
      await assert.rejects(h.clients[1]!.handle({ kind: 'submit', requestId: 'wait', text: 'wait' }), /SESSION_MUST_RECONCILE/)
      const main = await h.control({ kind: 'read' })
      await h.control({ kind: 'reconcile', id: main.jobs.find(j => j.needsReview)!.id })
      await runs(h, 1, 'hermes-again')
      const last = await h.control(click(reply, 'hermes'), 'elsewhere')
      assert.deepEqual(last.revokedProfile, { profile: 'hermes', sessionId: sid, needsReview: false })
    } finally { await h.close() }
  } finally { f.cleanup() }
})

const now = Date.UTC(2026, 11, 27, 5)
const view: BridgeView = {
  sessionId: sid, simulation: false, available: true, enabled: true, busy: false, model: 'flash-1214', provider: 'smart-flash-live',
  alias: 'demo', connected: false, allowSend: false, jobs: [],
}
const withRows = (rows: Row[] | undefined, over: Partial<BridgeView> = {}): BridgeView => ({ ...view, ...over, rememberedProfiles: rows })
const sample: Row[] = [
  { profile: 'cursor', version: 'c'.repeat(22), sessionId: sid, write: true },
  { profile: 'hermes', version: 'h'.repeat(22), sessionId: 'other-main', write: false },
  { profile: 'pi', version: 'p'.repeat(22), sessionId: '', write: false, unreadable: true },
]

function render(next: BridgeView, locale: 'zh' | 'en' = 'zh') {
  const clock = Date.now
  Date.now = () => now
  setUiLocale(locale)
  try { return renderToStaticMarkup(createElement(BridgePanel, { view: next, close() {}, send: async () => next })) }
  finally { Date.now = clock; resetUiLocaleForTest() }
}
const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const listOf = (html: string) => html.match(/<ul class="[^"]*hb-profiles[^"]*">.*?<\/ul>/s)?.[0] ?? ''

test('126: the parsed view refuses a malformed list instead of hiding a grant', () => {
  const parse = (rows: unknown) => parseView({ ...view, rememberedProfiles: rows }, sid)
  assert.deepEqual(rowsOf(parse(sample)), sample)
  assert.deepEqual(rowsOf(parse([])), [])
  const good = sample[0]!
  for (const rows of [null, {}, 'cursor', [null], [{ ...good, key: 'k' }], [{ ...good, id: 'i' }], [{ ...good, profile: '../x' }],
    [{ ...good, version: undefined }], [{ ...good, version: '../x' }], [{ ...good, version: 'valid:0:main-126:1:0' }],
    [{ ...good, write: 'yes' }], [{ ...good, sessionId: 1 }], [{ ...good, unreadable: 1 }], [{ ...good, rememberedAt: -1 }], [good, good]]) {
    assert.throws(() => parse(rows), { code: 'harness-bridge/invalid-view' }, JSON.stringify(rows))
  }
})

test('126: the parsed view builds each row from the fields it knows, so anything else a host adds stops there', () => {
  const extra = { deviceId: 'd'.repeat(32), secret: 's3cret', path: 'C:\\Users\\someone\\state', target: 'acp', nested: { key: 'k' }, stateTag: 'valid:x' }
  const input = JSON.parse(JSON.stringify({ ...view, rememberedProfiles: sample.map(row => ({ ...row, rememberedAt: 5, ...extra })),
    revokedProfile: { profile: 'cursor', sessionId: sid, needsReview: true, ...extra } }).replaceAll('"secret"', '"__proto__"'))
  const sent = JSON.stringify(input)
  const out = parseView(input, sid)
  assert.deepEqual(rowsOf(out), sample.map(row => ({ ...row, rememberedAt: 5 })))
  assert.deepEqual(out.revokedProfile, { profile: 'cursor', sessionId: sid, needsReview: true })
  for (const row of [...rowsOf(out)!, out.revokedProfile!]) assert.equal(Object.getPrototypeOf(row), Object.prototype)
  assert.doesNotMatch(JSON.stringify(out), /s3cret|someone|deviceId|stateTag|nested|"acp"|__proto__/)
  assert.equal(JSON.stringify(input), sent)
  // An unconfirmed recovery state (`unknown`) survives whitelist projection without leaking extra fields.
  const unknownOut = parseView({ ...view, revokedProfile: { profile: 'cursor', sessionId: sid, needsReview: 'unknown', ...extra } }, sid)
  assert.deepEqual(unknownOut.revokedProfile, { profile: 'cursor', sessionId: sid, needsReview: 'unknown' })
  assert.equal(Object.getPrototypeOf(unknownOut.revokedProfile!), Object.prototype)
  assert.doesNotMatch(JSON.stringify(unknownOut.revokedProfile), /s3cret|someone|deviceId|stateTag|nested|"acp"/)
  // The note about the last click only informs. A malformed one is left out and the panel falls back to a careful sentence.
  for (const revokedProfile of [null, 'cursor', { profile: '../x', needsReview: true }, { profile: 'cursor' }, { profile: 'cursor', needsReview: 'no' }, { profile: 'cursor', sessionId: '', needsReview: true }]) {
    assert.equal('revokedProfile' in parseView({ ...view, revokedProfile }, sid), false)
  }
})

test('126: without named profiles the panel is the same to the byte, ids included', () => {
  const states: Partial<BridgeView>[] = [
    { enabled: false, alias: '' }, {}, { connected: true, allowSend: true, expiresAt: now + 600_000 },
    { pending: { id: 'p', code: '123456' } }, { profileCount: 1 },
    { connected: true, allowSend: true, remembered: true, parallel: { enabled: true, max: 4, running: 0, queued: 0, folders: true } },
  ]
  for (const locale of ['zh', 'en'] as const) for (const state of states) {
    const base = render({ ...view, ...state }, locale)
    assert.equal(render(withRows([], state), locale), base)
    assert.equal(render(withRows(undefined, state), locale), base)
    assert.doesNotMatch(base, /hb-profile/)
    // With them, everything around the list keeps its place and its ids.
    const ids = (html: string) => [...html.replace(/<section class="hb-section" aria-labelledby="[^"]+"><h3 [^>]*>(?:已授权的工具|Tools with access)<.*?<\/section>/s, '').matchAll(/ (?:id|for|aria-[a-z]+by)="([^"]+)"/g)].map(m => m[1])
    if (!state.profileCount) assert.deepEqual(ids(render(withRows(sample, state), locale)), ids(base))
  }
})

test('126: each row names the tool, its session, its access and one button, in both languages', () => {
  const zh = render(withRows(sample)), en = render(withRows(sample), 'en')
  // In the body itself, before the tasks and everything that is folded.
  const body = zh.slice(zh.indexOf('data-hb="body"'), zh.indexOf('连接与授权'))
  assert.ok(listOf(zh) && body.includes(listOf(zh)) && body.indexOf(listOf(zh)) < body.indexOf('hb-jobs-section'))
  assert.match(plain(body), /已授权的工具/)
  const rules = zh.slice(zh.indexOf('hb-rules'))
  assert.match(plain(rules), /每个工具的授权各自独立，撤销一个不影响其他工具。同一会话有任务待核实时，所有工具暂停发新任务。/)
  const rows = (html: string) => [...listOf(html).matchAll(/<li .*?<\/li>/gs)].map(m => plain(m[0]).trim())
  assert.deepEqual(rows(zh), ['cursor 可发单 当前会话 撤销', 'hermes 只能查看 other-main 撤销', 'pi 记录已损坏 清理'])
  assert.deepEqual(rows(en), ['cursor Can send Current session Revoke', 'hermes Read-only other-main Revoke', 'pi Record damaged Clean up'])
  assert.match(plain(en), /Each tool has its own access; revoking one leaves the others\. If a task in the same session needs your review, all tools pause new tasks\./)
  assert.doesNotMatch(plain(en).replaceAll('中文', ''), han)
  assert.deepEqual([...listOf(zh).matchAll(/<button [^>]*aria-label="([^"]+)"/g)].map(m => m[1]), ['撤销 cursor', '撤销 hermes', '清理 pi'])
  // A raw session UUID says nothing to the owner.
  const uuid = '01234567-89ab-cdef-0123-456789abcdef'
  assert.ok(!listOf(render(withRows([{ ...sample[0]!, sessionId: uuid }]))).includes(uuid))
})

test('126: the styles stay inside hb- classes, use the panel’s own colours and fit a narrow panel', () => {
  const css = readFileSync(new URL('../src/client/bridge.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map(m => [m[1]!.trim(), m[2]!] as const).filter(([s]) => s.includes('hb-profile'))
  assert.ok(rules.length > 0)
  for (const [selectors, body] of rules) {
    for (const selector of selectors.split(',')) {
      assert.match(selector.trim(), /^\.hb-/)
      for (const [, name] of selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) assert.match(name!, /^hb-/)
    }
    assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b|rgb|hsl|!important|url\(/i)
  }
  const body = (selector: string) => rules.filter(([s]) => s === selector).map(([, b]) => b).join('')
  assert.match(body('.hb-profile > .hb-btn'), /min-block-size:\s*36px/)
  assert.match(body('.hb-profile > .hb-btn'), /flex:\s*none/)
  assert.match(body('.hb-profile > .hb-cap-main'), /overflow-wrap:\s*anywhere/)
})

// The real panel in a DOM. Like DSH's dock, it shows every reply, a status read included.
async function open() {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true }
  const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root')!)
  const page = dom.window.document
  const text = () => page.body.textContent!
  return {
    page, text,
    show: (next: BridgeView, send: (a: PanelAction) => Promise<BridgeView>, sessionTitle?: (id: string) => string | undefined) =>
      act(() => root.render(createElement(BridgePanel, { view: next, send, close() {}, sessionTitle }))),
    button: (label: string) => page.querySelector<HTMLButtonElement>(`.hb-profile button[aria-label="${label}"]`),
    labels: () => [...page.querySelectorAll('.hb-profile button')].map(b => b.getAttribute('aria-label')),
    press: (el: HTMLElement) => act(async () => { el.click(); await delay(0) }),
    async settled(want: string) {
      const end = Date.now() + 4000
      while (!text().includes(want) && Date.now() < end) await act(() => delay(20))
      assert.ok(text().includes(want), want + ' | ' + text())
    },
    close() {
      act(() => root.unmount())
      resetUiLocaleForTest()
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete (globalThis as Record<string, unknown>)[key]
      }
      dom.window.close()
    },
  }
}

test('126: clicking a row’s button in the panel revokes exactly that tool on a real host', async () => {
  const p = await open(), f = folder()
  let h: Desktop | undefined
  try {
    const names = [undefined, 'hermes', 'cursor'] as const
    for (const profile of names) saveDevice(f.dir, sid, true, { profile })
    saveDevice(f.dir, sid, true, { profile: 'broken' })
    writeFileSync(deviceRecordPath(f.dir, 'broken'), '{')
    h = await desktop(f.dir, names)
    const live = h, sent: PanelAction[] = []
    let current = await live.control({ kind: 'read' }), stuck: Promise<BridgeView> | undefined, fail: Error | undefined
    const send = async (action: PanelAction) => {
      sent.push(action)
      if (action.kind === 'read' && stuck) return stuck
      if (action.kind !== 'read' && fail) throw fail
      current = await live.control(action)
      p.show(current, send)
      return current
    }
    setUiLocale('zh')
    p.show(current, send)
    assert.deepEqual(p.labels(), ['清理 broken', '撤销 cursor', '撤销 hermes'])

    // A failure is said in words, names the tool, outlasts the read that follows it and leaves the row to try again.
    fail = Object.assign(Error('DEVICE_CLEANUP_FAILED'), { code: 'DEVICE_CLEANUP_FAILED' })
    await p.press(p.button('撤销 cursor')!)
    await p.settled('撤销 cursor：本机授权记录未清除')
    await until(() => sent.at(-1)?.kind === 'read')
    await act(() => delay(20))
    await p.settled('撤销 cursor：本机授权记录未清除')
    assert.ok(p.button('撤销 cursor'))
    fail = undefined

    // A status read that never answers must not hold up a revocation.
    stuck = new Promise(() => {})
    await p.press(p.page.querySelector<HTMLButtonElement>('[data-hb="refresh"]')!)
    sent.length = 0
    const asked = click(current, 'cursor')
    await p.press(p.button('撤销 cursor')!)
    await p.settled('已撤销 cursor')
    assert.deepEqual(sent, [asked])
    assert.match(p.text(), /已撤销 cursor，并请求停止它派出的任务。T3 和其他工具的授权不变。(?!.{0,20}待核实，)/)
    assert.deepEqual(p.labels(), ['清理 broken', '撤销 hermes'])
    assert.deepEqual(await Promise.all([0, 1, 2].map(i => paired(live, i))), [true, true, false])
    await runs(live, 0, 't3-panel')
    await runs(live, 1, 'hermes-panel')
    stuck = undefined

    // Repaired since the panel listed it: the grant stays, the owner is told why and the row is brought up to date.
    const broken = deviceRecordPath(f.dir, 'broken')
    saveDevice(f.dir, sid, false, { profile: 'spare' })
    writeFileSync(broken, readFileSync(deviceRecordPath(f.dir, 'spare'), 'utf8').replace('"spare"', '"broken"'))
    assert.ok(loadDevice(f.dir, 'broken'))
    await p.press(p.button('清理 broken')!)
    await p.settled('清理 broken：这个工具的授权已经变了，这次没有删除它。请刷新列表，核对后再操作。')
    await until(() => p.button('撤销 broken') !== null)
    assert.ok(loadDevice(f.dir, 'broken'))
    act(() => setUiLocale('en'))
    await p.settled('Clean up broken: This tool\'s access has changed, so it was not removed. Refresh the list and check it before trying again.')
    await p.press(p.button('Revoke broken')!)
    await p.settled('Revoked broken and asked its running tasks to stop.')
    assert.equal(existsSync(broken), false)

    // Cut off in the middle of a job: the owner is told why this session now waits.
    await hold(live, 1, 'hold-panel')
    await p.press(p.button('Revoke hermes')!)
    await p.settled('Revoked hermes and asked its running tasks to stop. T3 and your other tools keep their access. The current session has a task to review and takes no new ones until you check it.')
    assert.equal(live.active.get('hold-panel')!.aborted, true)
    assert.deepEqual(await Promise.all([0, 1].map(i => paired(live, i))), [true, false])
    assert.equal(canInterruptRead(forged('cursor')), true)
  } finally {
    await h?.close()
    p.close()
    f.cleanup()
  }
})

test('126: revoking a busy tool from another session names the session to go and check', async () => {
  const p = await open(), f = folder()
  let h: Desktop | undefined
  try {
    for (const profile of ['cursor', 'hermes']) saveDevice(f.dir, sid, true, { profile })
    h = await desktop(f.dir, ['cursor', 'hermes'])
    const live = h
    let current = await live.control({ kind: 'read' }, 'elsewhere')
    const title = (id: string) => id === sid ? '论文修改' : undefined
    const send = async (action: PanelAction) => {
      current = await live.control(action, 'elsewhere')
      p.show(current, send, title)
      return current
    }
    await hold(live, 0, 'hold-cursor')
    setUiLocale('zh')
    p.show(current, send, title)
    await p.press(p.button('撤销 cursor')!)
    await p.settled('已撤销 cursor，并请求停止它派出的任务。T3 和其他工具的授权不变。「论文修改（main-126）」有任务待核实，请到那里核实，核实前该会话暂停接单。')
    act(() => setUiLocale('en'))
    await p.settled('T3 and your other tools keep their access. "论文修改 (main-126)" has a task to review. Check it there; that session takes no new ones until you do.')
  } finally {
    await h?.close()
    p.close()
    f.cleanup()
  }
})

test('126: the session to check is never a bare UUID, and an unknown outcome is said as one', async () => {
  const p = await open()
  try {
    const main = '01234567-89ab-cdef-0123-456789abcdef'
    const rows: Row[] = [{ ...sample[0]!, sessionId: main }]
    const reply = async (revokedProfile: BridgeView['revokedProfile'], title?: string) => {
      const send = async () => ({ ...view, revokedProfile })
      p.show(withRows(rows), send, () => title)
      await p.press(p.button('撤销 cursor')!)
      await p.settled('已撤销 cursor')
      assert.ok(!p.text().replace(/会话编号.*/s, '').includes(main))
      const said = p.text().match(/已撤销 cursor.*?T3 和其他工具的授权不变。((?:「|若)[^。]*。)?/)
      return said?.[1]
    }
    setUiLocale('zh')
    assert.equal(await reply({ profile: 'cursor', sessionId: main, needsReview: true }), '「主会话（未命名）」有任务待核实，请到那里核实，核实前该会话暂停接单。')
    assert.equal(await reply({ profile: 'cursor', sessionId: main, needsReview: true }, '论文'), '「论文」有任务待核实，请到那里核实，核实前该会话暂停接单。')
    assert.equal(await reply({ profile: 'cursor', sessionId: main, needsReview: 'unknown' }), '「主会话（未命名）」的任务状态尚未查清；若有任务仍在运行，请稍后刷新并到「主会话（未命名）」核实，核实前该会话暂停接单。')
    assert.equal(await reply({ profile: 'cursor', sessionId: main, needsReview: 'unknown' }, '论文'), '「论文」的任务状态尚未查清；若有任务仍在运行，请稍后刷新并到「论文」核实，核实前该会话暂停接单。')
    assert.equal(await reply({ profile: 'cursor', sessionId: main, needsReview: false }), undefined)
    // Already gone when asked: nobody can say whether a task was cut off.
    assert.equal(await reply(undefined, '论文'), '若当时有任务在跑，请到「论文」核实，核实前该会话暂停接单。')
    assert.equal(await reply({ profile: 'other', sessionId: main, needsReview: false }, '论文'), '若当时有任务在跑，请到「论文」核实，核实前该会话暂停接单。')

    // Current session with `unknown` must also show the unconfirmed-status notice in both languages (never bare UUID).
    const hereRows: Row[] = [{ ...sample[0]!, sessionId: main }]
    const hereView: BridgeView = { ...view, sessionId: main }
    const sendHere = async () => ({ ...hereView, revokedProfile: { profile: 'cursor', sessionId: main, needsReview: 'unknown' as const } })
    p.show({ ...hereView, rememberedProfiles: hereRows }, sendHere)
    await p.press(p.button('撤销 cursor')!)
    await p.settled('当前会话的任务状态尚未查清；若有任务仍在运行，请稍后刷新并在当前会话核实，核实前当前会话暂停接单。')
    const zhNotice = p.page.querySelector('.hb-notice')?.textContent ?? ''
    assert.ok(!zhNotice.includes(main))
    act(() => setUiLocale('en'))
    await p.settled('Task status for the current session could not be confirmed yet. If a task was still running, refresh shortly and check it here; this session takes no new ones until you do.')
    const enNotice = p.page.querySelector('.hb-notice')?.textContent ?? ''
    assert.ok(!enNotice.includes(main))
    assert.doesNotMatch(enNotice, han)
    assert.doesNotMatch(p.text().replaceAll('中文', ''), han)
  } finally { p.close() }
})

test('126: revoking an unrecovered profile while DB is busy reports needsReview=unknown on both panels and never dispatches before review', async () => {
  type Case = {
    label: string
    panelSession: string
    unlockBeforeRevoke: boolean
    busyMode: 'owners-lock' | 'list-active'
    expectedNeedsReview: true | 'unknown'
    expectedJobStateAtRevoke: 'uncertain' | 'running'
  }
  const cases: Case[] = [
    { label: 'unlocked before revoke (other session)', panelSession: 'elsewhere', unlockBeforeRevoke: true, busyMode: 'owners-lock', expectedNeedsReview: true, expectedJobStateAtRevoke: 'uncertain' },
    { label: 'busy owners lock (other session)', panelSession: 'elsewhere', unlockBeforeRevoke: false, busyMode: 'owners-lock', expectedNeedsReview: 'unknown', expectedJobStateAtRevoke: 'running' },
    { label: 'busy listActive (other session)', panelSession: 'elsewhere', unlockBeforeRevoke: false, busyMode: 'list-active', expectedNeedsReview: 'unknown', expectedJobStateAtRevoke: 'running' },
    { label: 'busy owners lock (current session)', panelSession: sid, unlockBeforeRevoke: false, busyMode: 'owners-lock', expectedNeedsReview: 'unknown', expectedJobStateAtRevoke: 'running' },
  ]
  for (const tc of cases) {
    const f = folder(), p = await open()
    const dbPath = join(f.dir, LIVE_JOBS_SQLITE)
    let h: Desktop | undefined
    let ownersLocker: DatabaseSync | undefined
    try {
      saveDevice(f.dir, sid, true)
      saveDevice(f.dir, sid, true, { profile: 'hermes' })
      const hermesScope = grantScope({ hostId: 'local', direction: 'in', grantId: loadDevice(f.dir, 'hermes')!.id, bindingId: sid })
      const seedDb = new JobStore(dbPath)
      let strandedId = ''
      try {
        strandedId = seedDb.create(hermesScope, 'stranded-run', 'fixture').job.id
        assert.ok(seedDb.start(hermesScope, strandedId, sid))
      } finally { seedDb.close() }

      const db = new JobStore(dbPath, { busyTimeoutMs: 0 })
      const busyErr = () => new JobStoreError('unavailable', 'busy', { cause: { errcode: 5 } })
      let failStartup = true
      let failListActive = false
      const realActive = db.activeProfileScopes.bind(db)
      const realListActive = db.listActive.bind(db)
      db.activeProfileScopes = () => {
        if (failStartup) throw busyErr()
        return realActive()
      }
      db.listActive = (limit, scoped) => {
        if ((failStartup || failListActive) && scoped === hermesScope) throw busyErr()
        return realListActive(limit, scoped)
      }

      h = await desktop(f.dir, [undefined], false, db)
      const live = h
      assert.equal(live.db.get(hermesScope, strandedId)?.state, 'running', tc.label)

      // End initial startup fault; now engage the runtime busy fault matching the reported repro.
      failStartup = false
      if (tc.busyMode === 'owners-lock') {
        ownersLocker = new DatabaseSync(dbPath + '.owners')
        ownersLocker.exec('BEGIN IMMEDIATE')
      } else {
        failListActive = true
      }

      // Default client calls health first while DB is busy.
      const health = await live.clients[0]!.handle({ kind: 'health' }) as { canSendNow: boolean; sessionState?: string }
      assert.deepEqual([health.canSendNow, health.sessionState], [false, 'review-required'], tc.label)
      assert.equal(live.db.get(hermesScope, strandedId)?.state, 'running', tc.label)

      const unlock = () => {
        failListActive = false
        if (ownersLocker?.isTransaction) ownersLocker.exec('ROLLBACK')
      }
      if (tc.unlockBeforeRevoke) unlock()

      // Revoke through the real BridgePanel in either another session or the current session.
      const title = (id: string) => id === sid ? '论文修改' : undefined
      let current = await live.control({ kind: 'read' }, tc.panelSession)
      let revokeReply: BridgeView | undefined
      const send = async (action: PanelAction) => {
        current = await live.control(action, tc.panelSession)
        if (action.kind === 'revoke-profile') revokeReply = current
        p.show(current, send, title)
        return current
      }
      setUiLocale('zh')
      p.show(current, send, title)
      await p.press(p.button('撤销 hermes')!)
      await p.settled('已撤销 hermes')

      assert.ok(revokeReply, tc.label)
      assert.equal(live.db.get(hermesScope, strandedId)?.state, tc.expectedJobStateAtRevoke, tc.label)
      assert.deepEqual(
        revokeReply.revokedProfile,
        { profile: 'hermes', sessionId: sid, needsReview: tc.expectedNeedsReview },
        tc.label,
      )
      if (tc.expectedNeedsReview === true) {
        await p.settled('「论文修改（main-126）」有任务待核实，请到那里核实，核实前该会话暂停接单。')
      } else if (tc.panelSession === sid) {
        assert.deepEqual(revokeReply.jobs.filter(j => j.needsReview), [], tc.label)
        await p.settled('当前会话的任务状态尚未查清；若有任务仍在运行，请稍后刷新并在当前会话核实，核实前当前会话暂停接单。')
        act(() => setUiLocale('en'))
        await p.settled('Task status for the current session could not be confirmed yet. If a task was still running, refresh shortly and check it here; this session takes no new ones until you do.')
      } else {
        await p.settled('「论文修改（main-126）」的任务状态尚未查清；若有任务仍在运行，请稍后刷新并到「论文修改（main-126）」核实，核实前该会话暂停接单。')
        act(() => setUiLocale('en'))
        await p.settled('Task status for "论文修改 (main-126)" could not be confirmed yet. If a task was still running, refresh shortly and check it in "论文修改 (main-126)"; that session takes no new ones until you do.')
      }

      // Release busy lock: first submit MUST recover to uncertain and refuse dispatch with 0 backend calls.
      unlock()
      await assert.rejects(
        live.clients[0]!.handle({ kind: 'submit', requestId: 'after-revoke-busy', text: 'must-block' }),
        /SESSION_MUST_RECONCILE/,
        tc.label,
      )
      assert.equal(live.calls(), 0, tc.label)
      assert.deepEqual(
        [live.db.get(hermesScope, strandedId)?.state, live.db.get(hermesScope, strandedId)?.error],
        ['uncertain', 'PREVIOUS_OWNER_LOST'],
        tc.label,
      )

      // After owner reconciles, normal dispatch resumes.
      await live.control({ kind: 'reconcile', id: strandedId }, sid)
      await runs(live, 0, 'after-reconcile')
      assert.equal(live.calls(), 1, tc.label)
    } finally {
      try { if (ownersLocker?.isTransaction) ownersLocker.exec('ROLLBACK') } catch { /* ignore */ }
      ownersLocker?.close()
      await h?.close()
      p.close()
      f.cleanup()
    }
  }
})

test('126: Disable bridge names everything it removes on this computer, a damaged record included', async () => {
  const p = await open(), f = folder()
  let h: Desktop | undefined
  try {
    // Neither has a live listener, so the two older flags say nothing about them.
    for (const profile of [undefined, 'editor']) saveDevice(f.dir, sid, true, { profile })
    writeFileSync(deviceRecordPath(f.dir, 'editor'), '{')
    h = await desktop(f.dir, [])
    const live = h
    const current = await live.control({ kind: 'read' })
    assert.deepEqual([current.profileCount, current.otherProfiles, namesOf(current)], [undefined, undefined, ['editor']])
    const send = async (action: PanelAction) => {
      const next = await live.control(action)
      p.show(next, send)
      return next
    }
    const manage = () => p.press(p.page.querySelector<HTMLElement>('[data-hb="manage-toggle"]')!)
    const press = (label: string) => p.press([...p.page.querySelectorAll('button')].find(b => b.textContent === label)!)
    const part = (selector: string) => p.page.querySelector(selector)?.textContent ?? ''

    // Older hosts only count: they have no list to point to, so the command stays.
    setUiLocale('zh')
    p.show({ ...view, profileCount: 1 }, send)
    await manage()
    assert.match(part('.hb-manage'), /停用桥接会撤销本机所有单独授权的工具，包括其他会话的。只想断开一个工具时，请用 forget --profile <名称>。/)
    await press('停用并撤销全部授权')
    assert.match(part('.hb-manage-confirm'), /撤销下列工具的授权.*本机所有单独授权的工具/)
    await press('取消')
    // No other tool at all: nothing machine-wide is mentioned.
    p.show(view, send)
    assert.doesNotMatch(part('.hb-manage'), /单独|撤销/)
    assert.match(part('.hb-manage'), /停用桥接/)

    p.show(current, send)
    assert.match(part('.hb-manage'), /停用桥接会撤销本机所有单独授权的工具，包括其他会话的。只想断开一个工具时，请点它名称旁边的「撤销」。/)
    act(() => setUiLocale('en'))
    assert.match(part('.hb-manage'), /revokes every separately approved tool on this computer, in other sessions too\. To revoke just one, click "Revoke" next to its name\./)
    act(() => setUiLocale('zh'))
    await press('停用并撤销全部授权')
    assert.equal(part('[data-hb="disable-names"]'), 'T3、editor（记录已损坏）')
    assert.match(part('.hb-manage-confirm'), /撤销下列工具的授权，以后要重新授权才能再连/)
    assert.ok(existsSync(deviceRecordPath(f.dir, 'editor')))
    await press('确认停用')
    await p.settled('已停用本会话的桥接，并撤销了这些工具的授权：T3、editor（记录已损坏）。请核对在途任务的结果。')
    act(() => setUiLocale('en'))
    await p.settled('Bridge disabled for this session. Access revoked for: T3, editor (damaged record). Check any jobs that were in progress.')
    assert.deepEqual([undefined, 'editor'].map(name => existsSync(deviceRecordPath(f.dir, name))), [false, false])

    // A row that is still there means it did not go through, whatever the older flags say.
    p.show({ ...current }, async () => ({ ...current, enabled: false }))
    await manage()
    await press('Disable and revoke all access')
    await press('Confirm disable')
    await p.settled('Disable bridge: ')
    assert.doesNotMatch(p.text(), /Access revoked for/)
  } finally {
    await h?.close()
    p.close()
    f.cleanup()
  }
})

test('126: revoking a ready profile with a live running job while SQLite is write-locked keeps needsReview=true and blocks new dispatch after unlock', async () => {
  for (const tc of [
    { label: 'busy lock (current session)', panelSession: sid, holdLock: true },
    { label: 'busy lock (other session)', panelSession: 'elsewhere', holdLock: true },
    { label: 'unlocked control (current session)', panelSession: sid, holdLock: false },
  ] as const) {
    const f = folder()
    const dbPath = join(f.dir, LIVE_JOBS_SQLITE)
    let h: Desktop | undefined
    let dbLocker: DatabaseSync | undefined
    try {
      saveDevice(f.dir, sid, true)
      saveDevice(f.dir, sid, true, { profile: 'hermes' })
      const hermesScope = grantScope({ hostId: 'local', direction: 'in', grantId: loadDevice(f.dir, 'hermes')!.id, bindingId: sid })
      const db = new JobStore(dbPath, { busyTimeoutMs: 0 })
      h = await desktop(f.dir, [undefined, 'hermes'], false, db)
      assert.equal(await paired(h, 0), true, tc.label)
      assert.equal(await paired(h, 1), true, tc.label)

      const liveJobId = await hold(h, 1, 'hold-live')
      assert.equal(h.calls(), 1, tc.label)
      const view = await h.control({ kind: 'read' }, tc.panelSession)

      if (tc.holdLock) {
        dbLocker = new DatabaseSync(dbPath)
        dbLocker.exec('BEGIN IMMEDIATE')
      }

      const revokeReply = await h.control(click(view, 'hermes'), tc.panelSession)
      assert.equal(h.active.get('hold-live')!.aborted, true, tc.label)
      assert.deepEqual(revokeReply.revokedProfile, { profile: 'hermes', sessionId: sid, needsReview: true }, tc.label)

      if (dbLocker?.isTransaction) dbLocker.exec('ROLLBACK')
      dbLocker?.close()
      dbLocker = undefined
      h.finish.resolve()

      // After DB unlock, default client MUST be blocked by SESSION_MUST_RECONCILE with 0 extra backend calls.
      await assert.rejects(
        h.clients[0]!.handle({ kind: 'submit', requestId: 'after-live-busy-revoke', text: 'must-block' }),
        /SESSION_MUST_RECONCILE/,
        tc.label,
      )
      assert.equal(h.calls(), 1, tc.label)
      assert.equal(h.db.get(hermesScope, liveJobId)?.state, 'uncertain', tc.label)

      await h.control({ kind: 'reconcile', id: liveJobId }, sid)
      await runs(h, 0, 'after-live-reconcile')
      assert.equal(h.calls(), 2, tc.label)
    } finally {
      try { if (dbLocker?.isTransaction) dbLocker.exec('ROLLBACK') } catch { /* ignore */ }
      dbLocker?.close()
      h?.finish.resolve()
      await h?.close()
      f.cleanup()
    }
  }
})
