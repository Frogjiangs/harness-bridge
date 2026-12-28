import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { generateClientConfig } from '../src/client-config-gen.ts'
import { parseView } from '../src/client/remote.ts'
import { reviewBlocked, reviewLifted } from '../src/client/panel-jobs.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { taskGrants } from '../src/desktop-agent.ts'
import { LIVE_JOBS_SQLITE } from '../src/device-maintenance.ts'
import { grantScope } from '../src/grant-scope.ts'
import { clearDevice, deviceRecordPath, loadDevice, saveDevice } from '../src/remembered-device.ts'
import { Runner } from '../src/runner.ts'
import { JobStore } from '../src/store.ts'
import { beginTask, resetTrees } from '../src/task-tree.ts'
import { createSubscriptionClient, parseSubscriptionArgs } from '../src/subscription-cli.ts'
import type { Command } from '../src/protocol.ts'
import { saveAcpRecord } from './fixtures/old-acp-record.ts'

const test: typeof import('node:test').test = process.env.VITEST
  ? (await import('vitest')).it as unknown as typeof import('node:test').test
  : (await import('node:test')).test
const owner = fileURLToPath(new URL('../scripts/owner-device.mjs', import.meta.url))
const sid = 'private-main-122'
const scope = 'live:' + sid
const flags = (profile?: string) => profile === undefined ? [] : ['--profile', profile]
const client = (dir: string, profile?: string) => createSubscriptionClient(parseSubscriptionArgs(['--remembered', ...flags(profile)]), dir)
const names = [undefined, 'hermes', 'cursor'] as const

async function until(check: () => boolean) {
  const end = Date.now() + 4000
  while (!check() && Date.now() < end) await delay(20)
  assert.ok(check())
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'hb122-'))
  const dir = join(home, 'state', 'harness-bridge')
  const path = join(dir, LIVE_JOBS_SQLITE)
  const db = new JobStore(path)
  function seed(request: string, session: string) {
    const { job } = db.create(scope, request, 'seed')
    db.start(scope, job.id, session)
    db.transition(scope, job.id, ['running'], 'completed', { result: 'private-result-122' })
    return job.id
  }
  const job = seed('main', sid), worker = seed('worker', 'private-worker-122')
  db.close()
  function cli(...args: string[]) {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', owner, ...args], {
      env: { ...process.env, DSH_HOME: home, HB_LANG: 'en' }, windowsHide: true, encoding: 'utf8', timeout: 8000,
    })
    if (r.error) throw r.error
    assert.doesNotMatch(r.stdout + r.stderr, /private-(main|worker|result)-122|[\u3400-\u9fff]/u)
    for (const name of names) {
      const device = loadDevice(dir, name)
      if (device) for (const value of [device.id, device.key.toString('base64url')]) assert.ok(!(r.stdout + r.stderr).includes(value))
    }
    return r
  }
  function ok(...args: string[]) {
    const r = cli(...args)
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  return { home, dir, path, job, worker, cli, ok, cleanup: () => rmSync(home, { recursive: true, force: true, maxRetries: 4 }) }
}

// Real Cordis, host, journal and local pipes. Only the model turn is controlled by the test.
async function desktop(f: ReturnType<typeof fixture>, remote = false, db = new JobStore(f.path)) {
  const ctx = new Context()
  const services = ctx as unknown as { provide(name: string, value: unknown): void }
  services.provide('connection', { allowsRemoteAuthorities: remote })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  services.provide('sessions', { get: (id: string) => ({ id, header: { title: id } }) })
  services.provide('agents', { get: (id: string) => ({ id }), list: () => [] })
  const active = new Map<string, AbortSignal>()
  const state = { mode: 'workspace-write' as 'workspace-write' | 'read-only', busy: false, calls: 0 }
  const finish = Promise.withResolvers<void>()
  const port: DesktopPort = {
    live: true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
    workerHost: () => ({
      modeOf: () => state.mode, cwdOf: () => f.dir, setMode() {},
      async create() { throw Error('Unexpected worker') },
    }),
    agent: {
      inspect: id => ({ available: id === sid, busy: state.busy, provider: 'fixture', model: 'fixture' }),
      async run(id, text, signal) {
        assert.equal(id, sid)
        state.calls++
        if (text.startsWith('hold-')) {
          active.set(text, signal)
          await Promise.race([finish.promise, new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))])
        }
        return { stopReason: 'end_turn', text: 'reply-' + text }
      },
    },
  }
  const host = createDesktopHost(ctx, port, db, Date.now, f.dir, { connectorDir: f.dir })
  const clients = names.map(name => client(f.dir, name))
  async function close() {
    finish.resolve()
    for (const c of clients) c.close()
    try { await host.close(); await ctx.fiber.dispose() } finally { db.close() }
  }
  try { await host.restored } catch (error) { await close(); throw error }
  return { host, clients, db, active, finish, close, state }
}

type Fixture = ReturnType<typeof fixture>
type Desktop = Awaited<ReturnType<typeof desktop>>
const profileScope = (f: Fixture, name = 'cursor') => grantScope({
  hostId: 'local', direction: 'in', grantId: loadDevice(f.dir, name)!.id, bindingId: sid,
})
async function startHeld(h: Desktop, index: number, requestId = 'check') {
  const text = 'hold-' + requestId
  const { id } = await h.clients[index]!.handle({ kind: 'submit', requestId, text }) as { id: string }
  await until(() => h.active.has(text))
  return id
}
function interrupted(db: JobStore, scoped: string, key: string) {
  const { id } = db.create(scoped, key, 'fixture').job
  assert.ok(db.start(scoped, id, sid))
  db.transition(scoped, id, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' })
  return id
}
async function blocked(h: Desktop, index: number, hidden: string, requestId = 'check') {
  await assert.rejects(h.clients[index]!.handle({ kind: 'submit', requestId, text: 'hold-' + requestId }), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /SESSION_MUST_RECONCILE/)
    assert.ok(![error.message, ...Object.values(error)].join(' ').includes(hidden))
    return true
  })
}

test('122: Cursor alone can review a turn interrupted by host shutdown, only after the session is idle', async () => {
  const f = fixture()
  try {
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    const original = profileScope(f)
    const first = await desktop(f)
    let id: string
    try { id = await startHeld(first, 2) } finally { await first.close() }
    const h = await desktop(f)
    try {
      assert.equal(h.db.pendingReview(original, sid), id)
      const view = parseView(await h.host.control(sid, { kind: 'read' }), sid)
      assert.deepEqual(view.jobs.filter(j => j.needsReview).map(j => j.id), [id])
      assert.equal(reviewBlocked(view, view.jobs[0]!), false)
      h.state.busy = true
      await assert.rejects(h.host.control(sid, { kind: 'reconcile', id }), /SESSION_BUSY/)
      assert.equal(h.db.isReviewed(original, id), false)
      h.state.busy = false
      const next = await h.host.control(sid, { kind: 'reconcile', id })
      assert.ok(reviewLifted(next, view, id))
      assert.equal(h.db.isReviewed(original, id), true)
      assert.equal(h.db.get(original, id)?.state, 'uncertain')
      assert.equal(h.state.calls, 0)
      await h.clients[2]!.handle({ kind: 'submit', requestId: 'next', text: 'resume' })
      await until(() => h.state.calls === 1)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('122: forget and remember cannot replay a pending request under a new grant', async () => {
  const f = fixture()
  try {
    f.ok('remember', f.job, '--profile', 'cursor', '--allow-send')
    const old = profileScope(f)
    const first = await desktop(f)
    let id: string
    try { id = await startHeld(first, 2) } finally { await first.close() }
    f.ok('forget', '--profile', 'cursor')
    f.ok('remember', f.job, '--profile', 'cursor', '--allow-send')
    const current = profileScope(f)
    assert.notEqual(old, current)
    const h = await desktop(f)
    try {
      await blocked(h, 2, id)
      assert.equal(h.db.getByRequest(current, 'check'), undefined)
      assert.equal(h.state.calls, 0)
      await h.host.control(sid, { kind: 'reconcile', id })
      assert.ok(h.db.isReviewed(old, id))
      // A retry after review must not turn the old, possibly sent request into a new turn.
      await assert.rejects(h.clients[2]!.handle({ kind: 'submit', requestId: 'check', text: 'hold-check' }), /REQUEST_USED_ELSEWHERE/)
      assert.equal(h.db.getByRequest(current, 'check'), undefined)
      assert.equal(h.state.calls, 0)
      await h.clients[2]!.handle({ kind: 'submit', requestId: 'fresh', text: 'new-turn' })
      await until(() => h.state.calls === 1)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('122: T3 and Cursor block one another without disclosing the other job ID and lift only the selected hold', async () => {
  const f = fixture()
  try {
    for (const profile of names) saveDevice(f.dir, sid, true, { profile })
    const h = await desktop(f)
    try {
      const t3 = interrupted(h.db, scope, 't3')
      await blocked(h, 2, t3)
      await h.host.control(sid, { kind: 'reconcile', id: t3 })
      const cursor = interrupted(h.db, profileScope(f), 'cursor')
      const other = interrupted(h.db, profileScope(f, 'hermes'), 'hermes')
      await blocked(h, 0, cursor)
      const panel = await h.host.control(sid, { kind: 'read' })
      assert.deepEqual(panel.jobs.filter(j => j.needsReview).map(j => j.id).sort(), [cursor, other].sort())
      assert.equal((await h.host.control('elsewhere', { kind: 'read' })).jobs.length, 0)
      await assert.rejects(h.host.control('elsewhere', { kind: 'reconcile', id: cursor }))
      const next = await h.host.control(sid, { kind: 'reconcile', id: cursor })
      assert.deepEqual(next.jobs.filter(j => j.needsReview).map(j => j.id), [other])
      await blocked(h, 0, other)
      assert.equal(h.state.calls, 0)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('124: ordinary count and owner panel show one pending job per grant, including T3', async () => {
  const f = fixture()
  try {
    for (const profile of names) saveDevice(f.dir, sid, true, { profile })
    const h = await desktop(f)
    try {
      const grants = [scope, profileScope(f), profileScope(f, 'hermes')]
      const first = grants.map((grant, i) => interrupted(h.db, grant, 'first-' + i))
      const next = grants.map((grant, i) => interrupted(h.db, grant, 'next-' + i))
      const ordinary = await h.host.control('elsewhere', { kind: 'read' })
      assert.equal(ordinary.remember?.grant?.pendingReviewCount, first.length)
      assert.deepEqual(ordinary.jobs, [])
      const panel = await h.host.control(sid, { kind: 'read' })
      assert.deepEqual(panel.jobs.filter(j => j.needsReview).map(j => j.id).sort(), [...first].sort())
      const reply = await h.host.control(sid, { kind: 'reconcile', id: first[1] })
      assert.deepEqual(reply.jobs.filter(j => j.needsReview).map(j => j.id).sort(), [first[0], next[1], first[2]].sort())
      assert.equal(h.db.mainReviews(sid).length, 5)
      assert.equal(h.state.calls, 0)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('124: single and batch review cannot skip ahead or release a hidden second hold', async () => {
  const f = fixture()
  try {
    for (const profile of [undefined, 'cursor']) saveDevice(f.dir, sid, true, { profile })
    const h = await desktop(f)
    try {
      const first = interrupted(h.db, scope, 'first'), second = interrupted(h.db, scope, 'second')
      const cursor = profileScope(f)
      const other = interrupted(h.db, cursor, 'other'), later = interrupted(h.db, cursor, 'later')
      const panel = await h.host.control(sid, { kind: 'read' })
      await assert.rejects(h.host.control(sid, { kind: 'reconcile', id: second }), /REVIEW_NOT_READY/)
      const reply = await h.host.control(sid, {
        kind: 'reconcile-batch', binding: panel.reviewBatch, ids: [first, second, other, later],
      })
      assert.deepEqual(reply.reviewResults, [
        { id: first, state: 'released' }, { id: second, state: 'held' },
        { id: other, state: 'released' }, { id: later, state: 'held' },
      ])
      assert.deepEqual(reply.jobs.filter(j => j.needsReview).map(j => j.id).sort(), [second, later].sort())
      assert.equal(h.db.isReviewed(scope, second), false)
      assert.equal(h.db.isReviewed(cursor, later), false)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('124: after revocation each offline hold still blocks the next grant until individually reviewed', async () => {
  const f = fixture()
  try {
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    const old = profileScope(f)
    const db = new JobStore(f.path)
    let first: string, second: string
    try {
      first = interrupted(db, old, 'old-first')
      second = interrupted(db, old, 'old-second')
    } finally { db.close() }
    f.ok('forget', '--profile', 'cursor')
    saveDevice(f.dir, sid, true, { profile: 'hermes' })
    const h = await desktop(f)
    try {
      await blocked(h, 1, first)
      const reply = await h.host.control(sid, { kind: 'reconcile', id: first })
      assert.deepEqual(reply.jobs.filter(j => j.needsReview).map(j => j.id), [second])
      await blocked(h, 1, second)
      assert.equal(h.state.calls, 0)
      await h.host.control(sid, { kind: 'reconcile', id: second })
      assert.deepEqual(h.db.mainReviews(sid), [])
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('122: a queued turn rechecks other grants after waiting for the main session', async () => {
  const db = new JobStore(':memory:')
  const scoped = grantScope({ hostId: 'local', direction: 'in', grantId: 'cursor', bindingId: sid })
  let busy = true, checked = false, sends = 0
  const runner = new Runner(db, scope, {
    acquire: async () => sid,
    busy() { checked = true; return busy },
    async run() { sends++; return { stopReason: 'end_turn', text: 'unexpected' } },
  }, { session: sid })
  try {
    const turn = runner.submit('waiting', 'next', sid)
    await until(() => checked)
    const hidden = interrupted(db, scoped, 'other')
    busy = false
    const { job } = await runner.wait(turn.id, 0, 2000, 'terminal')
    assert.equal(sends, 0)
    assert.equal(job.error, 'SESSION_MUST_RECONCILE')
    assert.ok(!JSON.stringify(job).includes(hidden))
  } finally { await runner.stop(); db.close() }
})

for (const lateT3 of [false, true]) test('122: mode narrowing stops ' + (lateT3 ? 'T3 enrolled after Cursor' : 'Cursor alongside T3'), async () => {
  const f = fixture()
  try {
    if (!lateT3) saveDevice(f.dir, sid, true)
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    const h = await desktop(f)
    try {
      if (lateT3) {
        const view = await h.host.control(sid, { kind: 'enable', alias: 'local' })
        await h.host.control(sid, { kind: 'remember', version: view.rememberVersion, allowSend: true })
      }
      const id = await startHeld(h, lateT3 ? 0 : 2)
      const signal = h.active.get('hold-check')!
      let running = true
      beginTask(sid, taskGrants.get(signal), {
        agents: { list: () => [] }, header: () => undefined,
        jobs: () => [{ id: 'cmd', running, startedAt: Date.now() }], kill() { running = false },
      })
      h.state.mode = 'read-only'
      await until(() => !running)
      assert.equal(signal.aborted, true)
      const job = h.db.get(lateT3 ? scope : profileScope(f), id)
      assert.deepEqual([job?.state, job?.error], ['uncertain', 'MODE_NARROWED'])
    } finally { resetTrees(); await h.close() }
  } finally { f.cleanup() }
})

test('122: Disable bridge stops and forgets every Desktop profile across restart, preserving ACP', async () => {
  const f = fixture()
  try {
    for (const profile of names) saveDevice(f.dir, sid, true, { profile })
    saveDevice(f.dir, 'other-main', false, { profile: 'extra' })
    const acp = saveAcpRecord(f.dir, sid, 'pi'), bytes = readFileSync(acp)
    const h = await desktop(f)
    try {
      const prior = parseView(await h.host.control(sid, { kind: 'read' }), sid)
      await startHeld(h, 2)
      const off = await h.host.control(sid, { kind: 'disable' })
      assert.equal(h.active.get('hold-check')!.aborted, true)
      assert.equal(off.enabled, false)
      assert.equal(off.connected, false)
      await assert.rejects(h.clients[2]!.handle({ kind: 'submit', requestId: 'after', text: 'x' }))
      assert.equal(prior.profileCount, 2)
      assert.ok(!('profileCount' in off))
      assert.deepEqual(f.ok('status', '--all-profiles'), { profiles: [] })
      assert.deepEqual(readFileSync(acp), bytes)
    } finally { await h.close() }
    const next = await desktop(f)
    try {
      for (const c of next.clients) assert.equal((await c.handle({ kind: 'connection' }) as { paired: boolean }).paired, false)
    } finally { await next.close() }
  } finally { f.cleanup() }
})

test('124: a failed offline scope query leaves T3 usable and disabling ignores only damaged ACP records', async () => {
  const f = fixture()
  try {
    saveDevice(f.dir, sid, true)
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    const path = saveAcpRecord(f.dir, sid, 'pi')
    const damaged = '{"target":"acp","format":0}'
    writeFileSync(path, damaged)
    const db = new JobStore(f.path)
    let queried = false
    db.activeProfileScopes = () => { queried = true; throw Error('unavailable') }
    const h = await desktop(f, false, db)
    try {
      assert.equal(queried, true)
      assert.equal((await h.clients[0]!.handle({ kind: 'connection' }) as { paired: boolean }).paired, true)
      assert.equal((await h.host.control(sid, { kind: 'disable' })).enabled, false)
      assert.equal(existsSync(deviceRecordPath(f.dir, 'cursor')), false)
      assert.equal(readFileSync(path, 'utf8'), damaged)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('122: corrupt Desktop records are listed and removable without clearing ACP or unsafe links', () => {
  const f = fixture()
  try {
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    const acp = saveAcpRecord(f.dir, sid, 'hermes')
    const damaged = deviceRecordPath(f.dir, 'cursor')
    writeFileSync(damaged, '{')
    assert.deepEqual(f.ok('status', '--all-profiles'), { profiles: [{ profile: 'cursor', remembered: false, allowSend: false, unreadable: true }] })
    f.ok('forget', '--profile', 'cursor')
    assert.equal(existsSync(damaged), false)
    assert.equal(f.ok('remember', f.job, '--profile', 'cursor', '--allow-send').changed, true)
    const profiles = [{ profile: 'cursor', remembered: true, allowSend: true }]
    for (const bytes of [readFileSync(acp, 'utf8'), '{"target":"acp","format":0}']) {
      writeFileSync(acp, bytes)
      assert.deepEqual(f.ok('status', '--all-profiles'), { profiles })
      assert.equal(f.cli('forget', '--profile', 'hermes').status, 1)
      assert.equal(readFileSync(acp, 'utf8'), bytes)
    }
    symlinkSync(join(f.dir, 'profiles', 'cursor'), join(f.dir, 'profiles', 'pi'), 'junction')
    assert.equal(f.cli('forget', '--profile', 'pi').status, 1)
    assert.ok(loadDevice(f.dir, 'cursor'))
  } finally { f.cleanup() }
})

test('124: damaged-only cleanup cannot delete a healthy replacement Desktop grant', () => {
  const f = fixture()
  try {
    const path = deviceRecordPath(f.dir, 'cursor')
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    const valid = readFileSync(path)
    writeFileSync(path, '{')
    assert.equal(loadDevice(f.dir, 'cursor'), undefined)
    writeFileSync(path, valid)
    for (const skipAcp of [false, true]) {
      assert.throws(() => clearDevice(f.dir, 'cursor', { damagedOnly: true, skipAcp }), /DEVICE_RECORD_UNREADABLE/)
      assert.deepEqual(readFileSync(path), valid)
    }
    clearDevice(f.dir, 'cursor')
    assert.equal(existsSync(path), false)
  } finally { f.cleanup() }
})

test('124: explicit named cleanup preserves valid ACP bytes and refuses a truncated ACP record', () => {
  const f = fixture()
  try {
    const path = saveAcpRecord(f.dir, sid, 'pi')
    for (const bytes of [readFileSync(path), Buffer.from('{"target":"acp",')]) {
      writeFileSync(path, bytes)
      assert.throws(() => clearDevice(f.dir, 'pi'), /DEVICE_RECORD_UNREADABLE/)
      clearDevice(f.dir, 'pi', { damagedOnly: true, skipAcp: true })
      assert.deepEqual(readFileSync(path), bytes)
    }
  } finally { f.cleanup() }
})

test('122: a brief unreadable profile does not interrupt a live turn or lose its listener', async () => {
  const f = fixture()
  try {
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    const h = await desktop(f)
    try {
      await startHeld(h, 2)
      const path = deviceRecordPath(f.dir, 'cursor'), data = readFileSync(path)
      writeFileSync(path, '{')
      await delay(15)
      writeFileSync(path, data)
      await delay(100)
      assert.equal(h.active.get('hold-check')!.aborted, false)
      assert.equal((await h.clients[2]!.handle({ kind: 'connection' }) as { paired: boolean }).paired, true)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('122: startup recovers offline-revoked local scopes and leaves other authorities alone', async () => {
  const f = fixture()
  try {
    saveDevice(f.dir, sid, true, { profile: 'cursor' })
    const old = profileScope(f), remote = old.replace('/local/', '/remote/')
    const db = new JobStore(f.path)
    try {
      for (const scoped of [old, remote]) {
        const { id } = db.create(scoped, 'running', 'fixture').job
        db.start(scoped, id, sid)
        db.create(scoped, 'queued', 'fixture')
      }
    } finally { db.close() }
    f.ok('forget', '--profile', 'cursor')
    const h = await desktop(f)
    try {
      const lost = h.db.getByRequest(old, 'running')!
      assert.deepEqual([lost.state, lost.error], ['uncertain', 'PREVIOUS_OWNER_LOST'])
      assert.equal(h.db.getByRequest(old, 'queued')?.error, 'NOT_SENT')
      assert.equal(h.db.scopeStats(old).activeJobs, 0)
      assert.equal(h.db.scopeStats(remote).activeJobs, 2)
      assert.deepEqual((await h.host.control(sid, { kind: 'read' })).jobs.map(j => j.id), [lost.id])
      await h.host.control(sid, { kind: 'reconcile', id: lost.id })
      assert.equal(h.db.isReviewed(old, lost.id), true)
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('122: bilingual owner help explains read-only isolation and complete uninstall', async () => {
  const { ownerMessages } = await import(/* @vite-ignore */ new URL('../scripts/owner-device.mjs', import.meta.url).href)
  const en = ownerMessages('win32', 'en').HELP, zh = ownerMessages('win32', 'zh').HELP
  assert.match(en, /--read-only.*connection status.*other clients/i)
  assert.match(zh, /--read-only.*连接状态.*其他.*任务/)
  for (const help of [en, zh]) assert.match(help, /status --all-profiles[\s\S]*forget --profile /)
})

test('T3, Hermes and Cursor enroll separately, resume the same session and isolate jobs across restart and live forget', async () => {
  const f = fixture()
  try {
    assert.equal(f.cli('remember', f.job, '--allow-send').stdout, '{"remembered":true,"allowSend":true,"changed":true}' + '\n')
    const original = readFileSync(deviceRecordPath(f.dir))
    for (const name of ['hermes', 'cursor']) {
      assert.equal(f.ok('remember', '--profile', name, f.job, '--allow-send').changed, true)
      assert.equal(f.ok('remember', f.job, '--allow-send', '--profile=' + name).changed, false)
      assert.deepEqual(f.ok('status', '--profile', name), { profile: name, remembered: true, allowSend: true })
      if (process.platform !== 'win32') {
        for (const path of [join(f.dir, 'profiles'), join(f.dir, 'profiles', name)]) assert.equal(statSync(path).mode & 0o777, 0o700)
        assert.equal(statSync(deviceRecordPath(f.dir, name)).mode & 0o777, 0o600)
      }
    }
    const records = names.map(name => loadDevice(f.dir, name)!)
    assert.equal(new Set(records.map(d => d.id)).size, 3)
    assert.equal(new Set(records.map(d => d.key.toString('hex'))).size, 3)
    const scopes = records.map((d, i) => i === 0 ? scope : grantScope({ hostId: 'local', direction: 'in', grantId: d.id, bindingId: sid }))
    const hermes = readFileSync(deviceRecordPath(f.dir, 'hermes'))
    const rows = ['cursor', 'hermes'].map(profile => ({ profile, remembered: true, allowSend: true }))
    assert.deepEqual(f.ok('status', '--all-profiles'), { profiles: rows })
    assert.equal(f.cli('status').stdout, '{"remembered":true,"allowSend":true}\n')
    const ids: string[] = []
    for (const restarted of [false, true]) {
      const h = await desktop(f)
      try {
        for (const [i, c] of h.clients.entries()) {
          assert.equal((await c.handle({ kind: 'connection' }) as { paired: boolean }).paired, true)
          const ack = await c.handle({ kind: 'submit', requestId: 'identical', text: 'run-' + i }) as { id: string }
          if (restarted) assert.equal(ack.id, ids[i])
          else ids.push(ack.id)
          const result = await c.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 2500 }) as { job: { result: string } }
          assert.equal(result.job.result, 'reply-run-' + i)
          assert.equal(h.db.get(scopes[i]!, ack.id)?.state, 'completed')
        }
        assert.equal(new Set(ids).size, 3)
        if (!restarted) continue
        for (const [i, c] of h.clients.entries()) {
          const own = await c.handle({ kind: 'list', requestId: 'identical' }) as { id: string }[]
          assert.deepEqual(own.map(j => j.id), [ids[i]])
          for (const id of ids.filter((_, n) => n !== i)) {
            const denied: Command[] = [{ kind: 'status', id, trace: true }, { kind: 'cancel', id }, { kind: 'events', id },
              { kind: 'wait', id, timeoutMs: 0 }, { kind: 'list', beforeId: id }, { kind: 'list', open: true, afterId: id }]
            for (const cmd of denied) await assert.rejects(c.handle(cmd), /UNKNOWN_JOB/)
            for (const kind of ['status', 'cancel'] as const) {
              assert.deepEqual(await c.handle({ kind, ids: [id] }), { items: [{ id, ok: false, error: 'UNKNOWN_JOB' }] })
            }
            assert.deepEqual(await c.handle({ kind: 'wait', ids: [id] }), { done: [], running: [], errors: [{ id, error: 'UNKNOWN_JOB' }] })
          }
        }
        await assert.rejects(h.clients[1]!.handle({ kind: 'submit', sessionId: 'foreign', requestId: 'escape', text: 'x' }), /BOUND_SESSION_ONLY/)
        const running = await Promise.all(h.clients.map((c, i) => c.handle({ kind: 'submit', requestId: 'same-again', text: 'hold-' + i }))) as { id: string }[]
        await until(() => h.active.size === 3)
        assert.equal(new Set([...h.active.values()].map(signal => taskGrants.get(signal))).size, 3)
        assert.deepEqual(f.ok('forget', '--profile', 'cursor'), { profile: 'cursor', remembered: false })
        await until(() => h.active.get('hold-2')!.aborted)
        assert.equal(h.db.get(scopes[2]!, running[2]!.id)?.error, 'PAIR_REVOKED')
        await assert.rejects(h.clients[2]!.handle({ kind: 'status', id: running[2]!.id }), /PAIR_REQUIRED/)
        assert.equal(loadDevice(f.dir, 'cursor'), undefined)
        assert.deepEqual(f.ok('status', '--all-profiles'), { profiles: [rows[1]] })
        for (const i of [0, 1]) {
          assert.equal(h.active.get('hold-' + i)!.aborted, false)
          assert.equal((await h.clients[i]!.handle({ kind: 'status', id: running[i]!.id }) as { state: string }).state, 'running')
        }
        h.finish.resolve()
        for (const i of [0, 1]) {
          const done = await h.clients[i]!.handle({ kind: 'wait', id: running[i]!.id, until: 'terminal', timeoutMs: 2500 }) as { job: { state: string } }
          assert.equal(done.job.state, 'completed')
        }
        assert.deepEqual(readFileSync(deviceRecordPath(f.dir)), original)
        assert.deepEqual(readFileSync(deviceRecordPath(f.dir, 'hermes')), hermes)
        await h.host.control(sid, { kind: 'forgetDevice' })
        assert.equal(loadDevice(f.dir), undefined)
        assert.equal((await h.clients[1]!.handle({ kind: 'connection' }) as { paired: boolean }).paired, true)
      } finally { await h.close() }
    }
  } finally { f.cleanup() }
})

test('six generated client configs reconnect to separate read-only grants, without a default T3 record', async () => {
  const f = fixture()
  try {
    const defaults = { runtime: { command: process.execPath, runAsNode: false }, entryPath: join(f.home, 'dsh-bridge.mjs'),
      dshHome: f.home, customHome: true, windows: process.platform === 'win32' }
    const profiles = ['hermes', 'pi', 'oh-my-pi', 'cursor', 'claude-code', 'codex']
    for (const profile of profiles) f.ok('remember', f.job, '--read-only', '--profile', profile)
    assert.equal(existsSync(deviceRecordPath(f.dir)), false)
    const h = await desktop(f)
    try {
      for (const profile of profiles) {
        const snippet = generateClientConfig(['--client', profile, '--remembered', ...(profile === 'claude-code' ? ['--project'] : [])], defaults).split('\n\n')[0]!
        const args: string[] = profile === 'codex' ? JSON.parse(/^args = (.+)$/m.exec(snippet)![1]!)
          : profile === 'hermes' ? [...snippet.matchAll(/^      - (.+)$/gm)].map(m => JSON.parse(m[1]!))
          : JSON.parse(snippet).mcpServers['dsh-bridge'].args
        const opts = parseSubscriptionArgs(args.slice(1))
        assert.deepEqual(opts, { remembered: true, profile })
        const c = createSubscriptionClient(opts, f.dir)
        try {
          const state = await c.handle({ kind: 'connection' }) as { paired: boolean; allowSend: boolean }
          assert.equal(state.paired, true, profile)
          assert.equal(state.allowSend, false)
          await assert.rejects(c.handle({ kind: 'status', id: f.job }), /UNKNOWN_JOB/)
        } finally { c.close() }
      }
    } finally { await h.close() }
  } finally { f.cleanup() }
})

test('explicit desktop profiles work without T3, never claim ACP or remote hosts and retain read-only grants', async () => {
  const f = fixture()
  try {
    saveDevice(f.dir, sid, false, { profile: 'hermes' })
    const acp = saveAcpRecord(f.dir, sid, 'cursor'), bytes = readFileSync(acp)
    for (const remote of [false, true]) {
      const h = await desktop(f, remote)
      try {
        for (const [i, c] of h.clients.entries()) {
          const state = await c.handle({ kind: 'connection' }) as { paired: boolean; allowSend: boolean }
          assert.equal(state.paired, !remote && i === 1)
          assert.equal(state.allowSend, false)
        }
        if (!remote) await assert.rejects(h.clients[1]!.handle({ kind: 'submit', requestId: 'read', text: 'x' }), /READ_ONLY/)
      } finally { await h.close() }
    }
    assert.equal(f.cli('remember', f.job, '--profile', 'cursor', '--allow-send').status, 1)
    assert.equal(f.cli('forget', '--profile', 'cursor').status, 1)
    assert.deepEqual(readFileSync(acp), bytes)
    assert.equal(existsSync(deviceRecordPath(f.dir)), false)
  } finally { f.cleanup() }
})

test('profile names, copied records, junctions and owner-only checks fail closed', async () => {
  const f = fixture()
  try {
    const { parseOwnerArgs, ownerMessages } = await import(/* @vite-ignore */ new URL('../scripts/owner-device.mjs', import.meta.url).href)
    for (const platform of ['win32', 'linux']) {
      const en = ownerMessages(platform, 'en')
      assert.match(en.HELP, /--profile <name>/)
      assert.match(en.HELP, /--all-profiles/)
      assert.doesNotMatch(JSON.stringify(en), /\p{Script=Han}/u)
      assert.match(ownerMessages(platform, 'zh').HELP, /--all-profiles/)
    }
    for (const name of ['', '.', '../t3', 'a..b', 'a/b', 'a\\b', 'NUL', 'con.txt', 'lpt1', 'x.', 't3', 'default', 'a'.repeat(33)]) {
      assert.throws(() => parseOwnerArgs(['forget', '--profile', name]))
    }
    for (const args of [['forget', '--all-profiles'], ['remember', '--all-profiles', f.job, '--allow-send'],
      ['ledger-stats', '--profile', 'pi'], ['status', '--profile', 'pi', '--all-profiles'], ['status', '--profile', 'pi', '--profile', 'cursor']]) {
      assert.throws(() => parseOwnerArgs(args))
    }
    assert.deepEqual(f.ok('status', '--all-profiles'), { profiles: [] })
    assert.equal(existsSync(join(f.dir, 'profiles')), false)
    assert.match(f.cli('remember', f.worker, '--profile', 'pi', '--allow-send').stderr, /CONFIRMED_LIVE_JOB_REQUIRED/)
    const lock = join(f.home, 'profiles', 'desktop', 'lock')
    mkdirSync(join(f.home, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(lock, '')
    assert.match(f.cli('remember', f.job, '--profile', 'pi', '--allow-send').stderr, /DESKTOP_RUNNING/)
    rmSync(lock)
    assert.equal(f.ok('remember', f.job, '--profile', 'pi', '--read-only').allowSend, false)
    assert.match(f.cli('remember', f.job, '--profile', 'pi', '--allow-send').stderr, /\nnode owner-device\.mjs forget --profile "<original-name>"\n/)
    saveDevice(f.dir, sid, true)
    const original = readFileSync(deviceRecordPath(f.dir))
    for (const reserved of ['t3', 'default']) {
      // Existing connector flags may select an ACP profile. They cannot select implicit T3.
      const c = client(f.dir, reserved)
      try { assert.equal((await c.handle({ kind: 'connection' }) as { paired: boolean }).paired, false) }
      finally { c.close() }
    }
    const profiles = join(f.dir, 'profiles')
    symlinkSync(f.dir, join(profiles, 'cursor'), 'junction')
    for (const args of [['status'], ['remember', f.job, '--allow-send'], ['forget']]) {
      assert.equal(f.cli(...args, '--profile', 'cursor').status, 1)
    }
    assert.equal(loadDevice(f.dir, 'cursor'), undefined)
    mkdirSync(join(profiles, 'hermes'), { mode: 0o700 })
    copyFileSync(deviceRecordPath(f.dir), deviceRecordPath(f.dir, 'hermes'))
    assert.equal(loadDevice(f.dir, 'hermes'), undefined)
    copyFileSync(deviceRecordPath(f.dir, 'pi'), deviceRecordPath(f.dir, 'hermes'))
    assert.equal(loadDevice(f.dir, 'hermes'), undefined)
    const h = await desktop(f)
    try {
      for (const [i, c] of h.clients.entries()) assert.equal((await c.handle({ kind: 'connection' }) as { paired: boolean }).paired, i === 0)
    } finally { await h.close() }
    assert.deepEqual(readFileSync(deviceRecordPath(f.dir)), original)
  } finally { f.cleanup() }
})
