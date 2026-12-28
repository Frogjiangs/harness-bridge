// The owner's panel lists what separately remembered tools (`--profile`) sent to this session, and can really stop it.
// Real host, runners, journal, records and encrypted pipes. Only the model turn is played by the test.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { BridgePanel } from '../src/client/BridgePanel.tsx'
import { reviewBlocked, reviewLifted } from '../src/client/panel-jobs.ts'
import { parseAction, parseView, type BridgeView } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { LIVE_JOBS_SQLITE } from '../src/device-maintenance.ts'
import { grantScope } from '../src/grant-scope.ts'
import { inOrder } from '../src/profile-jobs.ts'
import type { Command } from '../src/protocol.ts'
import { clearDevice, deviceRecordPath, loadDevice, saveDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { createSubscriptionClient, parseSubscriptionArgs } from '../src/subscription-cli.ts'
import { saveAcpRecord } from './fixtures/old-acp-record.ts'

const sid = 'main-146', other = 'side-146', t3Scope = 'live:' + sid
const PROMPT = 'private-prompt-146', RESULT = 'private-result-146', REQUEST = 'private-request-146'
const cleanup: (() => unknown)[] = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })

async function until(check: () => boolean | Promise<boolean>, what = 'condition') {
  const end = Date.now() + 5000
  while (!await check()) {
    assert.ok(Date.now() < end, 'timed out: ' + what)
    await delay(15)
  }
}
function folder() {
  const home = mkdtempSync(join(tmpdir(), 'hb146-')), dir = join(home, 'state', 'harness-bridge')
  mkdirSync(dir, { recursive: true })
  cleanup.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 8 }))
  return dir
}
const scopeOf = (dir: string, profile: string, session = sid) =>
  grantScope({ hostId: 'local', direction: 'in', grantId: loadDevice(dir, profile)!.id, bindingId: session })

/** A prompt `hold …` runs until it is told to stop and confirms at once; `stubborn …` confirms only when the test lets it. */
async function desktop(dir: string, over: (db: JobStore) => void = () => {}) {
  const ctx = new Context(), services = ctx as unknown as { provide(name: string, value: unknown): void }
  services.provide('connection', { allowsRemoteAuthorities: false })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  services.provide('sessions', { get: (id: string) => ({ id, header: { title: id } }) })
  services.provide('agents', { get: (id: string) => ({ id }), list: () => [] })
  const turns = new Map<string, { signal: AbortSignal; settle: () => void }>(), sent: string[] = [], state = { busy: false }
  const port: DesktopPort = {
    live: true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
    workerHost: () => ({
      modeOf: () => 'workspace-write', cwdOf: () => dir, setMode() {}, async create() { throw Error('Unexpected worker') },
    }),
    agent: {
      inspect: id => ({ available: id === sid || id === other, busy: state.busy, provider: 'fixture', model: 'fixture' }),
      async run(_id, text, signal) {
        sent.push(text)
        const name = text.split(' ')[1]!
        if (/^(hold|stubborn) /.test(text)) {
          const done = Promise.withResolvers<void>()
          turns.set(name, { signal, settle: done.resolve })
          if (text.startsWith('hold ')) signal.addEventListener('abort', () => done.resolve(), { once: true })
          await done.promise
          if (signal.aborted) return { stopReason: 'cancelled', text: '' }
        }
        return text.startsWith('fail ') ? { stopReason: 'error', text: '' } : { stopReason: 'end_turn', text: RESULT }
      },
    },
  }
  const db = new JobStore(join(dir, LIVE_JOBS_SQLITE), { busyTimeoutMs: 200 })
  over(db)
  const host = createDesktopHost(ctx, port, db, Date.now, dir, { connectorDir: dir })
  let open = true
  const close = async () => {
    if (!open) return
    open = false
    for (const turn of turns.values()) turn.settle()
    try { await host.close(); await ctx.fiber.dispose() } finally { db.close() }
  }
  cleanup.push(close)
  await host.restored
  /** What the panel would receive: only plain JSON, and only what its own check accepts. */
  const control = async (action: unknown = { kind: 'read' }, id = sid) =>
    parseView(JSON.parse(JSON.stringify(await host.control(id, parseAction(action)))), id)
  function tool(profile?: string) {
    const c = createSubscriptionClient(parseSubscriptionArgs(['--remembered', ...(profile ? ['--profile', profile] : [])]), dir)
    cleanup.push(() => c.close())
    const call = async <T = { id: string; state: string; error?: string }>(command: Command) => await c.handle(command) as T
    let n = 0
    return {
      call, close: () => c.close(),
      send: async (text: string) => (await call({ kind: 'submit', requestId: `${REQUEST}-${profile ?? 't3'}-${++n}`, text: `${text} ${PROMPT}` })).id,
      state: async (id: string) => (await call({ kind: 'status', id })).state,
    }
  }
  const running = (name: string) => until(() => turns.has(name), name + ' to start')
  return { host, db, control, tool, turns, sent, state, running, close }
}
const row = (view: BridgeView, id: string) => {
  const rows = view.jobs.filter(job => job.id === id)
  assert.ok(rows.length <= 1, 'listed twice: ' + id)
  return rows[0]
}
const cancel = (id: string) => ({ kind: 'cancel', id })
const kept = (view: BridgeView) => Object.fromEntries(view.jobs.map(job => [job.id, [job.profile ?? 'T3', job.state]]))

test('146: tasks of two tools and T3 stand in one list, each named, without anything private', async () => {
  const dir = folder()
  saveDevice(dir, sid, true)
  for (const profile of ['cursor', 'codex']) saveDevice(dir, sid, true, { profile })
  const h = await desktop(dir), t3 = h.tool(), cursor = h.tool('cursor'), codex = h.tool('codex')
  const done = await codex.send('quick a')
  await until(async () => await codex.state(done) === 'completed')
  const failed = await cursor.send('fail b')
  await until(async () => await cursor.state(failed) === 'failed')
  const own = await t3.send('hold t')
  await h.running('t')
  const first = await cursor.send('hold c')
  await h.running('c')
  const waiting = await cursor.send('hold later')
  const last = await codex.send('hold d')
  await h.running('d')

  const view = await h.control()
  assert.deepEqual(kept(view), {
    [own]: ['T3', 'running'], [first]: ['cursor', 'running'], [waiting]: ['cursor', 'queued'], [last]: ['codex', 'running'],
    [failed]: ['cursor', 'failed'], [done]: ['codex', 'completed'],
  })
  // Open ones as they were registered, then the latest of the others: across tools the same order as within T3's list.
  assert.deepEqual(view.jobs.map(job => job.id), [own, first, waiting, last, failed, done])
  assert.equal(view.totalJobs, 6)
  // One shape for all. The name is the only thing a tool's row has more.
  const shape = (id: string) => Object.keys(row(view, id)!).sort()
  assert.ok(!('profile' in row(view, own)!))
  assert.deepEqual(shape(first).filter(key => key !== 'profile'), shape(own))
  assert.ok(!('worker' in row(view, first)!), 'it runs in this session, not in a work session')
  assert.equal(row(view, first)!.sessionId, sid)
  const raw = JSON.stringify(await h.host.control(sid, { kind: 'read' }))
  for (const secret of [PROMPT, RESULT, REQUEST, 'v2/local', ...['cursor', 'codex', undefined].flatMap(name => {
    const device = loadDevice(dir, name)!
    return [device.id, device.key.toString('base64url'), device.key.toString('hex')]
  })]) assert.ok(!raw.includes(secret), secret)
  // Another session's panel has none of it.
  assert.deepEqual((await h.control({ kind: 'read' }, other)).jobs, [])
  await assert.rejects(h.control(cancel(first), other))
  assert.equal(h.turns.get('c')!.signal.aborted, false)
})

test('146: stopping one goes through its own runner, and nobody else notices', async () => {
  const dir = folder()
  saveDevice(dir, sid, true)
  for (const profile of ['cursor', 'codex']) saveDevice(dir, sid, true, { profile })
  const h = await desktop(dir), t3 = h.tool(), cursor = h.tool('cursor'), codex = h.tool('codex')
  const own = await t3.send('hold t'), mine = await cursor.send('stubborn c')
  await h.running('t'); await h.running('c')
  const later = await cursor.send('hold later'), theirs = await codex.send('hold d')
  await h.running('d')

  // Never sent: it leaves the queue and its turn never starts.
  let view = await h.control(cancel(later))
  assert.deepEqual([row(view, later)!.state, row(view, later)!.error], ['cancelled', 'NOT_SENT'])
  assert.equal(h.turns.get('c')!.signal.aborted, false)

  view = await h.control(cancel(mine))
  assert.equal(h.turns.get('c')!.signal.aborted, true, 'the turn itself was told to stop')
  // Told is not stopped: until the turn confirms it, the panel and the tool both say so.
  assert.equal(row(view, mine)!.state, 'cancelling')
  assert.equal(await cursor.state(mine), 'cancelling')
  h.turns.get('c')!.settle()
  await until(async () => await cursor.state(mine) === 'cancelled')
  view = await h.control()
  assert.equal(row(view, mine)!.state, 'cancelled')
  assert.deepEqual([row(view, own)!.state, row(view, theirs)!.state], ['running', 'running'])
  for (const name of ['t', 'd']) assert.equal(h.turns.get(name)!.signal.aborted, false, name)
  assert.deepEqual([await t3.state(own), await codex.state(theirs)], ['running', 'running'])
  assert.ok(!h.sent.some(text => text.includes('later')))

  // T3's own is stopped as before, and an unknown number stops nothing.
  await h.control(cancel(own))
  await until(async () => await t3.state(own) === 'cancelled')
  await assert.rejects(h.control(cancel('no-such-task')), /UNKNOWN_JOB/)
  assert.equal(await codex.state(theirs), 'running')
})

test('146: with T3 never enabled here the owner still sees and stops them', async () => {
  const dir = folder()
  saveDevice(dir, sid, true, { profile: 'cursor' })
  const h = await desktop(dir), cursor = h.tool('cursor')
  const id = await cursor.send('hold c')
  await h.running('c')
  const before = await h.control()
  assert.deepEqual([before.enabled, kept(before), before.totalJobs], [false, { [id]: ['cursor', 'running'] }, 1])
  await h.control(cancel(id))
  await until(async () => row(await h.control(), id)!.state === 'cancelled')
  assert.equal(await cursor.state(id), 'cancelled')
  await assert.rejects(h.control(cancel('no-such-task')), /NOT_ENABLED/)
})

test('146: tools never see one another’s tasks, nor does T3', async () => {
  const dir = folder()
  saveDevice(dir, sid, true)
  for (const profile of ['cursor', 'codex']) saveDevice(dir, sid, true, { profile })
  const h = await desktop(dir), tools = { t3: h.tool(), cursor: h.tool('cursor'), codex: h.tool('codex') }
  const ids: Record<string, string> = {}
  for (const [name, tool] of Object.entries(tools)) {
    ids[name] = await tool.send('hold ' + name)
    await h.running(name)
  }
  await h.control()
  for (const [name, tool] of Object.entries(tools)) {
    for (const open of [true, false]) {
      const listed = await tool.call<{ id: string }[]>({ kind: 'list', ...(open ? { open } : {}) })
      assert.deepEqual(listed.map(job => job.id), [ids[name]], name)
      assert.ok(!JSON.stringify(listed).includes('"profile"'))
    }
    for (const [whose, id] of Object.entries(ids)) if (whose !== name) {
      for (const kind of ['status', 'cancel', 'events', 'wait'] as const) {
        await assert.rejects(tool.call({ kind, id }), /UNKNOWN_JOB/, `${name} ${kind} ${whose}`)
      }
    }
  }
  for (const name of Object.keys(tools)) assert.equal(h.turns.get(name)!.signal.aborted, false)
})

test('146: revoked while its task still runs: named, already told to stop, not to be waved through', async () => {
  const dir = folder()
  saveDevice(dir, sid, true)
  for (const profile of ['cursor', 'codex']) saveDevice(dir, sid, true, { profile })
  const h = await desktop(dir), cursor = h.tool('cursor'), codex = h.tool('codex')
  const id = await cursor.send('stubborn c'), theirs = await codex.send('hold d')
  await h.running('c'); await h.running('d')
  const old = await h.control(), grant = old.rememberedProfiles!.find(r => r.profile === 'cursor')!
  let view = await h.control({ kind: 'revoke-profile', profile: 'cursor', mode: 'revoke', version: grant.version })
  assert.equal(h.turns.get('c')!.signal.aborted, true)
  const held = row(view, id)!
  assert.deepEqual([held.profile, held.state, held.error, held.needsReview, held.mainReview], ['cursor', 'uncertain', 'PAIR_REVOKED', true, true])
  // A click on Cancel from a panel that had not seen the revocation yet: it says how things stand, and lifts nothing.
  view = await h.control(cancel(id))
  assert.equal(row(view, id)!.needsReview, true)
  h.state.busy = true
  await assert.rejects(h.control({ kind: 'reconcile', id }), /SESSION_BUSY/)
  h.state.busy = false
  h.turns.get('c')!.settle()
  assert.equal(row(await h.control(), theirs)!.state, 'running')
  assert.equal(h.turns.get('d')!.signal.aborted, false)
})

test('146: a grant just deleted from disk can still have its task stopped from the panel', async () => {
  const dir = folder()
  saveDevice(dir, sid, true, { profile: 'cursor' })
  const h = await desktop(dir), cursor = h.tool('cursor')
  const id = await cursor.send('hold c')
  await h.running('c')
  clearDevice(dir, 'cursor')
  const view = await h.control(cancel(id))
  assert.equal(h.turns.get('c')!.signal.aborted, true)
  assert.equal(row(view, id)?.profile, 'cursor')
  assert.notEqual(row(view, id)!.state, 'running')
})

test('146: revoked while the journal was locked, the task left open is listed and can be settled', async () => {
  const dir = folder()
  saveDevice(dir, sid, true, { profile: 'cursor' })
  const h = await desktop(dir), cursor = h.tool('cursor')
  const id = await cursor.send('hold c')
  await h.running('c')
  const { version } = (await h.control()).rememberedProfiles![0]!
  const lock = new DatabaseSync(join(dir, LIVE_JOBS_SQLITE))
  cleanup.push(() => lock.close())
  lock.exec('BEGIN IMMEDIATE')
  await h.control({ kind: 'revoke-profile', profile: 'cursor', mode: 'revoke', version })
  assert.equal(h.turns.get('c')!.signal.aborted, true)
  // The turn was stopped; only its receipt could not be written. No runner serves this grant any more.
  let view = await h.control()
  assert.deepEqual(kept(view), { [id]: ['cursor', 'running'] })
  await assert.rejects(h.control(cancel(id)), /JOURNAL_BUSY/)
  lock.exec('ROLLBACK')
  view = await h.control(cancel(id))
  assert.deepEqual([row(view, id)!.profile, row(view, id)!.state, row(view, id)!.needsReview], ['cursor', 'uncertain', true])
  // The usual check, by the owner, and only then is the session free again.
  const next = await h.control({ kind: 'reconcile', id })
  assert.ok(reviewLifted(next, view, id))
})

test('146: after a restart a task that was cut off is there once, and is checked as before', async () => {
  const dir = folder()
  saveDevice(dir, sid, true)
  saveDevice(dir, sid, true, { profile: 'cursor' })
  const first = await desktop(dir), before = first.tool('cursor')
  const done = await before.send('quick a')
  await until(async () => await before.state(done) === 'completed')
  const id = await before.send('stubborn c')
  await first.running('c')
  await first.close()

  const h = await desktop(dir), scope = scopeOf(dir, 'cursor')
  let view = await h.control()
  assert.deepEqual(kept(view), { [id]: ['cursor', 'uncertain'], [done]: ['cursor', 'completed'] })
  assert.deepEqual([row(view, id)!.needsReview, row(view, id)!.mainReview, view.totalJobs], [true, true, 2])
  assert.equal(reviewBlocked(view, row(view, id)!), false)
  // A second one that waits behind it is listed as T3's would be, but can be neither lifted nor cancelled away.
  const extra = h.db.create(scope, 'second', 'f', undefined, false, undefined, sid).job.id
  h.db.start(scope, extra, sid)
  h.db.transition(scope, extra, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' })
  view = await h.control()
  assert.deepEqual(view.jobs.filter(job => job.needsReview).map(job => job.id), [id])
  assert.deepEqual([row(view, extra)!.profile, row(view, extra)!.state, row(view, extra)!.reviewed], ['cursor', 'uncertain', undefined])
  await assert.rejects(h.control({ kind: 'reconcile', id: extra }))
  for (const job of [id, extra]) await h.control(cancel(job))
  assert.deepEqual([h.db.isReviewed(scope, id), h.db.isReviewed(scope, extra)], [false, false])

  const next = await h.control({ kind: 'reconcile', id })
  assert.ok(reviewLifted(next, view, id))
  assert.deepEqual([row(next, id)!.reviewed, row(next, id)!.profile], [true, 'cursor'])
  assert.deepEqual(next.jobs.filter(job => job.needsReview).map(job => job.id), [extra])
  // And it stays as T3's does: checked, once, still named.
  const again = await h.control()
  assert.deepEqual([row(again, id)!.state, row(again, id)!.reviewed, row(again, id)!.needsReview], ['uncertain', true, false])
  assert.equal(again.totalJobs, 3)
  assert.equal(h.sent.length, 0)
})

test('146: damaged, ACP, foreign-format or unreadable grants hide only themselves', async () => {
  const dir = folder()
  saveDevice(dir, sid, true)
  for (const profile of ['cursor', 'codex', 'broken', 'newer']) saveDevice(dir, sid, true, { profile })
  saveAcpRecord(dir, sid, 'pi')
  const codexScope = scopeOf(dir, 'codex')
  writeFileSync(deviceRecordPath(dir, 'broken'), '{')
  writeFileSync(deviceRecordPath(dir, 'newer'), JSON.stringify({ format: 99, sessionId: sid }))
  const h = await desktop(dir, db => {
    // One grant's journal rows cannot be read.
    const listOpen = db.listOpen.bind(db)
    db.listOpen = (scope, ...rest) => {
      if (scope === codexScope) throw Error('stored job has an unknown state')
      return listOpen(scope, ...rest)
    }
  })
  const cursor = h.tool('cursor'), codex = h.tool('codex'), t3 = h.tool()
  const id = await cursor.send('hold c'), own = await t3.send('hold t')
  await codex.send('hold d')
  for (const name of ['c', 't', 'd']) await h.running(name)
  const view = await h.control()
  assert.deepEqual(kept(view), { [id]: ['cursor', 'running'], [own]: ['T3', 'running'] })
  await h.control(cancel(id))
  await until(async () => row(await h.control(), id)!.state === 'cancelled')
})

test('146: a host that is not local shows none of it', async () => {
  const dir = folder()
  saveDevice(dir, sid, true, { profile: 'cursor' })
  const db = new JobStore(join(dir, LIVE_JOBS_SQLITE)), scope = scopeOf(dir, 'cursor')
  const { id } = db.create(scope, 'r', 'f', undefined, false, undefined, sid).job
  const ctx = new Context(), services = ctx as unknown as { provide(name: string, value: unknown): void }
  services.provide('connection', { allowsRemoteAuthorities: true })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  services.provide('sessions', { get: (s: string) => ({ id: s }) })
  services.provide('agents', { get: () => undefined, list: () => [] })
  const host = createDesktopHost(ctx, {
    live: true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
    agent: { inspect: () => ({ available: true, busy: false, provider: 'f', model: 'f' }), async run() { throw Error('no') } },
  }, db, Date.now, dir)
  cleanup.push(async () => { await host.close(); await ctx.fiber.dispose(); db.close() })
  await host.restored
  assert.deepEqual((await host.control(sid, { kind: 'read' })).jobs, [])
  await assert.rejects(host.control(sid, cancel(id)))
  assert.equal(db.get(scope, id)!.state, 'queued')
})

test('146: twenty in all, newest first, and thousands of old ones do not slow a read down', async () => {
  const dir = folder(), sizes = 4000
  saveDevice(dir, sid, true)
  for (const profile of ['cursor', 'codex']) saveDevice(dir, sid, true, { profile })
  const file = join(dir, LIVE_JOBS_SQLITE), scopes = [t3Scope, scopeOf(dir, 'cursor'), scopeOf(dir, 'codex')]
  const seed = (db: JobStore, from: number, to: number) => {
    for (let at = from; at < to; at += 500) db.transaction(() => {
      for (let i = at; i < Math.min(to, at + 500); i++) for (const scope of scopes) {
        const { id } = db.create(scope, 'r' + i, 'f', undefined, false, undefined, sid).job
        db.transition(scope, id, ['queued'], 'running', { sessionId: sid })
        db.transition(scope, id, ['running'], 'completed', { result: RESULT })
      }
    })
  }
  const typical = async (h: Awaited<ReturnType<typeof desktop>>) => {
    const times: number[] = []
    for (let i = 0; i < 40; i++) {
      const start = performance.now()
      await h.host.control(sid, { kind: 'read' })
      times.push(performance.now() - start)
    }
    return times.sort((a, b) => a - b)[20]!
  }
  const few = new JobStore(file); seed(few, 0, 10); few.close()
  const small = await desktop(dir), base = await typical(small)
  await small.close()
  const many = new JobStore(file); seed(many, 10, sizes); many.close()
  const h = await desktop(dir), full = await typical(h), view = await h.control()
  assert.equal(view.jobs.length, 20)
  assert.equal(view.totalJobs, 3 * sizes)
  assert.deepEqual(new Set(view.jobs.map(job => job.profile)), new Set([undefined, 'cursor', 'codex']))
  assert.deepEqual(view.jobs.map(job => job.startedAt), view.jobs.map(job => job.startedAt).sort((a, b) => b! - a!))
  assert.ok(full < base * 3 + 15, `${base.toFixed(1)} ms with 30 tasks, ${full.toFixed(1)} ms with ${3 * sizes}`)
  // The total is not counted anew on every read, yet it follows a new task at once.
  const cursor = h.tool('cursor'), fresh = await cursor.send('quick new')
  await until(async () => await cursor.state(fresh) === 'completed')
  const after = await h.control()
  assert.deepEqual([after.jobs[0]!.id, after.jobs[0]!.profile, after.jobs.length, after.totalJobs], [fresh, 'cursor', 20, 3 * sizes + 1])
}, 60_000)

test('146: merging two lists never reorders either of them', () => {
  const at = (...times: number[]) => times.map((startedAt, i) => ({ startedAt, id: `${startedAt}-${i}` }))
  const times = (rows: { startedAt: number }[]) => rows.map(r => r.startedAt)
  assert.deepEqual(times(inOrder(at(1, 4, 6), at(2, 4, 9))), [1, 2, 4, 4, 6, 9])
  assert.deepEqual(times(inOrder(at(9, 4, 2), at(6, 4, 1), true)), [9, 6, 4, 4, 2, 1])
  // The clock was set back between two of them: the journal's order still stands.
  const back = at(5, 3, 7)
  assert.deepEqual(inOrder(back, []), back)
  assert.deepEqual(inOrder(back, at(4)).filter(r => back.includes(r)), back)
  assert.deepEqual(inOrder([], at(4)).length, 1)
})

function lockWrites(dir:string){
  const lock=new DatabaseSync(join(dir,LIVE_JOBS_SQLITE))
  cleanup.push(()=>lock.close())
  lock.exec('BEGIN IMMEDIATE')
  return ()=>lock.exec('ROLLBACK')
}

test('146: a task left open under a lock turns up for review on the next ordinary read',async()=>{
  const dir=folder()
  saveDevice(dir,sid,true,{profile:'cursor'})
  const h=await desktop(dir), c=h.tool('cursor')
  const id=await c.send('stubborn c')
  await h.running('c')
  const {version}=(await h.control()).rememberedProfiles![0]!
  const cancelling=await h.control(cancel(id))
  assert.equal(row(cancelling,id)?.state,'cancelling')
  const unlock=lockWrites(dir)
  const gone=await h.control({kind:'revoke-profile',mode:'revoke',profile:'cursor',version})
  assert.equal(gone.enabled,false)
  assert.equal(gone.rememberedProfiles?.length??0,0)
  assert.equal(h.turns.get('c')!.signal.aborted,true)
  h.turns.get('c')!.settle()
  unlock()
  const reread=await h.control()
  assert.deepEqual([row(reread,id)?.state,row(reread,id)?.needsReview],['uncertain',true])
})

test('146: a record of another session in a tool’s journal is neither listed nor cancelled here', async()=>{
  const dir=folder()
  saveDevice(dir,sid,true,{profile:'cursor'})
  const h=await desktop(dir), scope=scopeOf(dir,'cursor'),c=h.tool('cursor')
  const wrong=h.db.create(scope,'foreign','f',undefined,false,undefined,other).job
  h.db.transition(scope,wrong.id,['queued'],'running',{sessionId:other})
  h.db.transition(scope,wrong.id,['running'],'completed',{result:RESULT})
  const right=await c.send('hold normal')
  await h.running('normal')
  const visible=await c.call<{id:string}[]>({kind:'list'})
  assert.deepEqual(visible.map(r=>r.id),[right])
  await assert.rejects(c.call(cancel(wrong.id) as Command),/UNKNOWN_JOB/)
  const v=await h.control()
  const action=await h.control(cancel(wrong.id)).then(()=> 'accepted',()=> 'refused')
  assert.equal(h.turns.get('normal')!.signal.aborted,false)
  assert.deepEqual([row(v,wrong.id),action],[undefined,'refused'])
})

test('146: twenty tasks of another tool do not crowd out T3’s last success',async()=>{
  const dir=folder()
  saveDevice(dir,sid,true)
  saveDevice(dir,sid,true,{profile:'cursor'})
  const h=await desktop(dir), t3=h.tool(), c=h.tool('cursor')
  const own=await t3.send('quick t')
  await until(async()=>await t3.state(own)==='completed')
  const includes=(v:BridgeView)=>renderToStaticMarkup(createElement(BridgePanel,{view:v,close(){},send:async()=>v})).includes('hb-summary-job')
  const before=await h.control()
  assert.equal(includes(before),true)
  for(let i=0;i<20;i++){
    const id=await c.send('quick c'+i)
    await until(async()=>await c.state(id)==='completed')
  }
  const after=await h.control()
  assert.equal(after.totalJobs,21)
  assert.equal(after.jobs.length,20)
  assert.equal(await t3.state(own),'completed')
  assert.equal(includes(after),true)
})

test('146: history that cannot be read does not hide what the same tool has running',async()=>{
  const dir=folder()
  saveDevice(dir,sid,true,{profile:'cursor'})
  saveDevice(dir,sid,true,{profile:'codex'})
  const bad=scopeOf(dir,'cursor')
  const h=await desktop(dir), c=h.tool('cursor'), d=h.tool('codex')
  const prior=h.db.create(bad,'old','f',undefined,true,undefined,sid).job
  const id=await c.send('hold one'),otherId=await d.send('hold two')
  await h.running('one'); await h.running('two')
  const writer=new DatabaseSync(join(dir,LIVE_JOBS_SQLITE))
  cleanup.push(()=>writer.close())
  writer.prepare('UPDATE jobs SET started_at=9223372036854775807 WHERE id=?').run(prior.id)
  const v=await h.control()
  assert.equal(row(v,otherId)?.state,'running')
  assert.equal(h.turns.get('one')!.signal.aborted,false)
  assert.equal(await c.state(id),'running')
  assert.equal(row(v,id)?.state,'running')
})

test('146: a recovery that failed at start is tried again by an ordinary read',async()=>{
  const dir=folder()
  saveDevice(dir,sid,true,{profile:'cursor'})
  const h=await desktop(dir), c=h.tool('cursor')
  const id=await c.send('stubborn c')
  await h.running('c')
  const scope=scopeOf(dir,'cursor')
  const dbfile=join(dir,LIVE_JOBS_SQLITE)
  const lock=new DatabaseSync(dbfile)
  cleanup.push(()=>lock.close())
  lock.exec('BEGIN IMMEDIATE')
  const before=await h.control({kind:'disable'})
  assert.equal(row(before,id)?.state,'running')
  assert.equal(h.turns.get('c')!.signal.aborted,true)
  await h.close()
  // As a cold host would: open a fresh journal and claim the stranded scope.
  const next=await desktop(dir)
  assert.equal(next.db.getMeta(scope,id)?.state,'running')
  lock.exec('ROLLBACK')
  const ordinary=await next.control()
  assert.equal(row(ordinary,id)?.needsReview,true)
})

test('146: one unreadable grant does not stop the cancel of another tool’s task',async()=>{
  const dir=folder()
  for(const name of ['alpha','zulu'])saveDevice(dir,sid,true,{profile:name})
  const h=await desktop(dir), c=h.tool('zulu')
  const id=await c.send('stubborn z')
  await h.running('z')
  const bad=scopeOf(dir,'alpha')
  const lookup=h.db.getMeta.bind(h.db)
  h.db.getMeta=(s,id)=>{if(s===bad)throw Error('bad profile metadata');return lookup(s,id)}
  const v=await h.control()
  assert.equal(row(v,id)?.profile,'zulu')
  const after=await h.control(cancel(id))
  assert.ok(h.turns.get('z')!.signal.aborted)
  assert.equal(row(after,id)?.state,'cancelling')
})
