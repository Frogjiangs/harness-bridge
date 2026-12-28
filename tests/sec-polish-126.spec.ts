import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createDesktopHost, type DesktopHostOptions, type DesktopPort } from '../src/desktop.ts'
import { LIVE_JOBS_SQLITE } from '../src/device-maintenance.ts'
import { grantScope } from '../src/grant-scope.ts'
import { listenLocal } from '../src/local-link.ts'
import { runPeerCli, type PeerCliIO, type PeerFileStat } from '../src/peer-cli.ts'
import { PeerCoordinator } from '../src/peer-coordinator.ts'
import { clearDevice, devicePipe, loadDevice, saveDevice } from '../src/remembered-device.ts'
import { JobStore, JobStoreError } from '../src/store.ts'
import { createSubscriptionClient, parseSubscriptionArgs } from '../src/subscription-cli.ts'

const test: typeof import('node:test').test = process.env.VITEST
  ? (await import('vitest')).it as unknown as typeof import('node:test').test
  : (await import('node:test')).test

const sid = 'private-main-126'
const scope = 'live:' + sid
const names = [undefined, 'hermes', 'cursor'] as const
const han = /\p{Script=Han}/u

async function until(check: () => boolean, reason = 'condition', timeoutMs = 6000) {
  const end = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > end) assert.fail('Timed out waiting for ' + reason)
    await delay(20)
  }
}

function desktopFixture() {
  const home = mkdtempSync(join(tmpdir(), 'hb126-'))
  const dir = join(home, 'state', 'harness-bridge')
  const path = join(dir, LIVE_JOBS_SQLITE)
  const db = new JobStore(path)
  try {
    const { job } = db.create(scope, 'seed-main', 'seed')
    db.start(scope, job.id, sid)
    db.transition(scope, job.id, ['running'], 'completed', { result: 'seed-ok' })
  } finally {
    db.close()
  }
  return {
    home,
    dir,
    path,
    cleanup: () => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  }
}

type DesktopFixture = ReturnType<typeof desktopFixture>

type OpenDesktopOptions = {
  waitForRestored?: boolean
  listenDevice?: DesktopHostOptions['listenDevice']
  extraSessions?: readonly string[]
}

async function openDesktop(f: DesktopFixture, db = new JobStore(f.path), opts: OpenDesktopOptions = {}) {
  const ctx = new Context()
  const services = ctx as unknown as { provide(name: string, value: unknown): void }
  services.provide('connection', { allowsRemoteAuthorities: false })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  services.provide('sessions', { get: (id: string) => ({ id, header: { title: id } }) })
  services.provide('agents', { get: (id: string) => ({ id }), list: () => [] })
  const allowed = new Set([sid, ...(opts.extraSessions ?? [])])
  const active = new Map<string, AbortSignal>()
  const callsBySession = new Map<string, number>()
  const state = { busy: false, calls: 0, callsFor: (id: string) => callsBySession.get(id) ?? 0 }
  const finish = Promise.withResolvers<void>()
  const port: DesktopPort = {
    live: true,
    scope: 'live:',
    snapshot: async () => undefined,
    route: async () => ({}),
    workerHost: () => ({
      modeOf: () => 'workspace-write',
      cwdOf: () => f.dir,
      setMode() {},
      async create() { throw Error('Unexpected worker') },
    }),
    agent: {
      inspect: id => ({ available: allowed.has(id), busy: state.busy, provider: 'fixture', model: 'fixture' }),
      async run(id, text, signal) {
        assert.ok(allowed.has(id))
        state.calls++
        callsBySession.set(id, (callsBySession.get(id) ?? 0) + 1)
        if (text.startsWith('hold-')) {
          active.set(text, signal)
          await Promise.race([
            finish.promise,
            new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
          ])
        }
        return { stopReason: 'end_turn', text: 'reply-' + text }
      },
    },
  }
  const host = createDesktopHost(ctx, port, db, Date.now, f.dir, {
    connectorDir: f.dir,
    ...(opts.listenDevice ? { listenDevice: opts.listenDevice } : {}),
  })
  const clients = names.map(name => createSubscriptionClient(
    parseSubscriptionArgs(['--remembered', ...(name === undefined ? [] : ['--profile', name])]),
    f.dir,
  ))
  async function close() {
    finish.resolve()
    for (const c of clients) c.close()
    try {
      await host.close()
      await ctx.fiber.dispose()
    } finally {
      db.close()
    }
  }
  if (opts.waitForRestored !== false) {
    try {
      await host.restored
    } catch (error) {
      await close()
      throw error
    }
  }
  return { host, clients, db, active, finish, close, state }
}

const profileScope = (f: DesktopFixture, name: string, sessionId = sid) => grantScope({
  hostId: 'local',
  direction: 'in',
  grantId: loadDevice(f.dir, name)!.id,
  bindingId: sessionId,
})

function seedInterrupted(db: JobStore, scoped: string, key: string, sessionId = sid) {
  const { id } = db.create(scoped, key, 'fixture').job
  assert.ok(db.start(scoped, id, sessionId))
  db.transition(scoped, id, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' })
  return id
}

function seedStrandedActive(path: string, scoped: string, sessionId = sid) {
  const db = new JobStore(path)
  try {
    const running = db.create(scoped, 'stranded-running', 'fixture').job.id
    assert.ok(db.start(scoped, running, sessionId))
    const queued = db.create(scoped, 'stranded-queued', 'fixture').job.id
    return { running, queued }
  } finally {
    db.close()
  }
}

test('126 #1a: transient startup activeProfileScopes failure retries before submit, recovers hold, and incurs zero overhead afterward', async () => {
  const f = desktopFixture()
  try {
    saveDevice(f.dir, sid, true)
    saveDevice(f.dir, sid, true, { profile: 'hermes' })
    const hermesScope = profileScope(f, 'hermes')
    const { running, queued } = seedStrandedActive(f.path, hermesScope)
    clearDevice(f.dir, 'hermes')

    const db = new JobStore(f.path)
    const realActive = db.activeProfileScopes.bind(db)
    let queries = 0
    db.activeProfileScopes = () => {
      queries++
      if (queries === 1) throw Error('transient-startup-failure')
      return realActive()
    }

    const h = await openDesktop(f, db)
    try {
      assert.equal(queries, 1)
      assert.equal(h.db.get(hermesScope, running)?.state, 'running')

      // Directly submit before any health/panel read to prove checkMainReview itself retries recovery.
      await assert.rejects(
        h.clients[0]!.handle({ kind: 'submit', requestId: 'after-transient', text: 'must-block' }),
        error => {
          assert.ok(error instanceof Error)
          assert.match(error.message, /SESSION_MUST_RECONCILE/)
          assert.ok(!error.message.includes(running))
          return true
        },
      )
      assert.equal(queries, 2)
      assert.equal(h.state.calls, 0)
      assert.equal((await h.clients[0]!.handle({ kind: 'connection' }) as { paired: boolean }).paired, true)
      assert.deepEqual(
        [h.db.get(hermesScope, running)?.state, h.db.get(hermesScope, running)?.error],
        ['uncertain', 'PREVIOUS_OWNER_LOST'],
      )
      assert.deepEqual(
        [h.db.get(hermesScope, queued)?.state, h.db.get(hermesScope, queued)?.error],
        ['cancelled', 'NOT_SENT'],
      )

      const panel = await h.host.control(sid, { kind: 'read' })
      assert.deepEqual(panel.jobs.filter(j => j.needsReview).map(j => j.id), [running])
      await h.host.control(sid, { kind: 'reconcile', id: running })
      assert.equal(h.db.isReviewed(hermesScope, running), true)

      const ack = await h.clients[0]!.handle({ kind: 'submit', requestId: 'after-reconcile', text: 'ok-1' }) as { id: string }
      const done = await h.clients[0]!.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 3000 }) as { job: { state: string } }
      assert.equal(done.job.state, 'completed')
      assert.equal(h.state.calls, 1)
      assert.equal(queries, 2, 'recovered host must not re-query activeProfileScopes on subsequent submits')
    } finally {
      await h.close()
    }
  } finally {
    f.cleanup()
  }
})

test('126 #1b: persistent startup activeProfileScopes failure keeps plugin online but fails closed on submit and health', async () => {
  const f = desktopFixture()
  try {
    saveDevice(f.dir, sid, true)
    saveDevice(f.dir, sid, true, { profile: 'hermes' })
    const hermesScope = profileScope(f, 'hermes')
    seedStrandedActive(f.path, hermesScope)
    clearDevice(f.dir, 'hermes')

    const db = new JobStore(f.path)
    let queries = 0
    db.activeProfileScopes = () => {
      queries++
      throw Error('secret-path-unavailable')
    }

    const h = await openDesktop(f, db)
    try {
      assert.equal(queries, 1)
      assert.equal((await h.clients[0]!.handle({ kind: 'connection' }) as { paired: boolean }).paired, true)
      const health = await h.clients[0]!.handle({ kind: 'health' }) as { canSendNow: boolean; sessionState?: string }
      assert.equal(health.canSendNow, false)
      assert.equal(health.sessionState, 'review-required')
      const beforeSubmits = queries

      for (const reqId of ['persist-1', 'persist-2']) {
        await assert.rejects(
          h.clients[0]!.handle({ kind: 'submit', requestId: reqId, text: 'blocked' }),
          error => {
            assert.ok(error instanceof Error)
            assert.match(error.message, /JOURNAL_UNAVAILABLE|SESSION_MUST_RECONCILE/)
            assert.ok(!error.message.includes('secret-path'))
            return true
          },
        )
      }
      assert.equal(queries, beforeSubmits + 2, 'each failed submit must retry and stay fail-closed')
      assert.equal(h.state.calls, 0)
      assert.equal((await h.host.control(sid, { kind: 'disable' })).enabled, false)
    } finally {
      await h.close()
    }
  } finally {
    f.cleanup()
  }
})

test('126 #1c: healthy startup has zero extra activeProfileScopes queries, and a transiently locked offline scope retries cleanly', async () => {
  const f = desktopFixture()
  try {
    saveDevice(f.dir, sid, true)
    saveDevice(f.dir, sid, true, { profile: 'hermes' })
    const hermesScope = profileScope(f, 'hermes')
    const { running } = seedStrandedActive(f.path, hermesScope)
    clearDevice(f.dir, 'hermes')

    const locker = new JobStore(f.path)
    const release = locker.claimScope(hermesScope)
    let released = false
    const db = new JobStore(f.path)
    let queries = 0
    const realActive = db.activeProfileScopes.bind(db)
    db.activeProfileScopes = () => {
      queries++
      return realActive()
    }
    try {
      const h = await openDesktop(f, db)
      try {
        assert.equal(queries, 1)
        assert.equal(h.db.get(hermesScope, running)?.state, 'running')
        // While another owner still holds the stranded scope, submit must fail closed.
        await assert.rejects(
          h.clients[0]!.handle({ kind: 'submit', requestId: 'locked-1', text: 'blocked' }),
          /SESSION_MUST_RECONCILE/,
        )
        assert.equal(h.state.calls, 0)
        // Once released, submit retries the failed scope, transitions it to uncertain, and blocks cleanly.
        release()
        released = true
        await assert.rejects(
          h.clients[0]!.handle({ kind: 'submit', requestId: 'locked-2', text: 'blocked' }),
          /SESSION_MUST_RECONCILE/,
        )
        assert.equal(h.db.get(hermesScope, running)?.state, 'uncertain')
        await h.host.control(sid, { kind: 'reconcile', id: running })
        const ack = await h.clients[0]!.handle({ kind: 'submit', requestId: 'locked-3', text: 'ok' }) as { id: string }
        const done = await h.clients[0]!.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 3000 }) as { job: { state: string } }
        assert.equal(done.job.state, 'completed')
        assert.equal(queries, 1, 'per-scope retry must not re-run activeProfileScopes after startup query succeeded')
      } finally {
        await h.close()
      }
      // Clean startup (no stranded scopes) also incurs zero extra activeProfileScopes queries on submits.
      const cleanDb = new JobStore(f.path)
      let cleanQueries = 0
      const realClean = cleanDb.activeProfileScopes.bind(cleanDb)
      cleanDb.activeProfileScopes = () => {
        cleanQueries++
        return realClean()
      }
      const cleanHost = await openDesktop(f, cleanDb)
      try {
        assert.equal(cleanQueries, 1)
        for (const reqId of ['clean-1', 'clean-2']) {
          const ack = await cleanHost.clients[0]!.handle({ kind: 'submit', requestId: reqId, text: reqId }) as { id: string }
          const done = await cleanHost.clients[0]!.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 3000 }) as { job: { state: string } }
          assert.equal(done.job.state, 'completed')
        }
        assert.equal(cleanQueries, 1)
      } finally {
        await cleanHost.close()
      }
    } finally {
      if (!released) release()
      locker.close()
    }
  } finally {
    f.cleanup()
  }
})

test('126 #1d: delayed profile recovery blocks same-session default dispatch (startup scan ok or transient fail) without blocking other sessions', async () => {
  const otherSid = 'private-other-126'
  for (const failStartupScan of [false, true]) {
    const f = desktopFixture()
    try {
      saveDevice(f.dir, sid, true)
      saveDevice(f.dir, sid, true, { profile: 'hermes' })
      saveDevice(f.dir, otherSid, true, { profile: 'cursor' })
      const hermesScope = profileScope(f, 'hermes')
      const hermesPipe = devicePipe(loadDevice(f.dir, 'hermes')!)
      const defaultPipe = devicePipe(loadDevice(f.dir)!)
      const cursorPipe = devicePipe(loadDevice(f.dir, 'cursor')!)
      const { running, queued } = seedStrandedActive(f.path, hermesScope)

      const db = new JobStore(f.path)
      const realActive = db.activeProfileScopes.bind(db)
      let scanCalls = 0
      db.activeProfileScopes = () => {
        scanCalls++
        if (failStartupScan && scanCalls === 1) throw Error('transient-scan-1')
        return realActive()
      }

      const gate = Promise.withResolvers<void>()
      let defaultReady = false
      let cursorReady = false
      const h = await openDesktop(f, db, {
        waitForRestored: false,
        extraSessions: [otherSid],
        listenDevice: async (listenOpts, cfg) => {
          if (listenOpts.name === hermesPipe) await gate.promise
          const listener = await listenLocal(listenOpts, cfg)
          if (listenOpts.name === defaultPipe) defaultReady = true
          if (listenOpts.name === cursorPipe) cursorReady = true
          return listener
        },
      })
      try {
        await until(() => defaultReady && cursorReady, 'default and cursor listeners')
        let health: { canSendNow: boolean; sessionState?: string } | undefined
        for (let attempt = 0; attempt < 25; attempt++) {
          try {
            health = await h.clients[0]!.handle({ kind: 'health' }) as { canSendNow: boolean; sessionState?: string }
            break
          } catch {
            await delay(20)
          }
        }
        assert.ok(health, `failStartupScan=${failStartupScan}`)
        assert.equal(health.canSendNow, false, `failStartupScan=${failStartupScan}`)
        assert.equal(health.sessionState, 'review-required', `failStartupScan=${failStartupScan}`)

        // Default client must NOT dispatch while hermes's active job is unrecovered.
        await assert.rejects(
          h.clients[0]!.handle({ kind: 'submit', requestId: `delayed-block-${failStartupScan}`, text: 'must-block' }),
          /SESSION_MUST_RECONCILE/,
        )
        assert.equal(h.state.callsFor(sid), 0)
        assert.equal(h.db.get(hermesScope, running)?.state, 'running')

        // A different session's profile must remain completely unaffected.
        const otherAck = await h.clients[2]!.handle({ kind: 'submit', requestId: `other-ok-${failStartupScan}`, text: 'other-turn' }) as { id: string }
        const otherDone = await h.clients[2]!.handle({ kind: 'wait', id: otherAck.id, until: 'terminal', timeoutMs: 3000 }) as { job: { state: string } }
        assert.equal(otherDone.job.state, 'completed')
        assert.equal(h.state.callsFor(otherSid), 1)

        // Release hermes listener so it finishes recovery -> running becomes uncertain, queued becomes cancelled.
        gate.resolve()
        await h.host.restored
        assert.deepEqual(
          [h.db.get(hermesScope, running)?.state, h.db.get(hermesScope, running)?.error],
          ['uncertain', 'PREVIOUS_OWNER_LOST'],
        )
        assert.deepEqual(
          [h.db.get(hermesScope, queued)?.state, h.db.get(hermesScope, queued)?.error],
          ['cancelled', 'NOT_SENT'],
        )

        // Still blocked until reconciled; 0 backend calls on sid.
        await assert.rejects(
          h.clients[0]!.handle({ kind: 'submit', requestId: `after-recover-${failStartupScan}`, text: 'still-blocked' }),
          /SESSION_MUST_RECONCILE/,
        )
        assert.equal(h.state.callsFor(sid), 0)

        // After reconcile, default client dispatches cleanly.
        await h.host.control(sid, { kind: 'reconcile', id: running })
        const okAck = await h.clients[0]!.handle({ kind: 'submit', requestId: `after-lift-${failStartupScan}`, text: 'ok' }) as { id: string }
        const okDone = await h.clients[0]!.handle({ kind: 'wait', id: okAck.id, until: 'terminal', timeoutMs: 3000 }) as { job: { state: string } }
        assert.equal(okDone.job.state, 'completed')
        assert.equal(h.state.callsFor(sid), 1)
      } finally {
        gate.resolve()
        await h.close()
      }
    } finally {
      f.cleanup()
    }
  }
})

test('126 #1e: abandoned profile recovers via default health/submit after busy clears, and health-before-revoke never loses unrecovered hold', async () => {
  // Part A: hermes hits JOURNAL_BUSY at startup with 0 wait budget and abandons ownership; startup scan also fails once.
  {
    const f = desktopFixture()
    try {
      saveDevice(f.dir, sid, true)
      saveDevice(f.dir, sid, true, { profile: 'hermes' })
      const hermesScope = profileScope(f, 'hermes')
      const { running, queued } = seedStrandedActive(f.path, hermesScope)

      const db = new JobStore(f.path, { busyTimeoutMs: 0 })
      const busyErr = () => new JobStoreError('unavailable', 'busy', { cause: { errcode: 5 } })
      let failBusy = true
      const realActive = db.activeProfileScopes.bind(db)
      const realListActive = db.listActive.bind(db)
      db.activeProfileScopes = () => {
        if (failBusy) throw busyErr()
        return realActive()
      }
      db.listActive = (limit, scoped) => {
        if (failBusy && scoped === hermesScope) throw busyErr()
        return realListActive(limit, scoped)
      }

      const h = await openDesktop(f, db)
      try {
        // host.restored settled; hermes abandoned ownership and its job is still running.
        assert.equal(h.db.get(hermesScope, running)?.state, 'running')
        failBusy = false

        // Default client calls health first -> triggers non-waiting resume on hermes and reports review-required.
        const health = await h.clients[0]!.handle({ kind: 'health' }) as { canSendNow: boolean; sessionState?: string }
        assert.equal(health.canSendNow, false)
        assert.equal(health.sessionState, 'review-required')
        assert.deepEqual(
          [h.db.get(hermesScope, running)?.state, h.db.get(hermesScope, running)?.error],
          ['uncertain', 'PREVIOUS_OWNER_LOST'],
        )
        assert.deepEqual(
          [h.db.get(hermesScope, queued)?.state, h.db.get(hermesScope, queued)?.error],
          ['cancelled', 'NOT_SENT'],
        )

        // Default submit must be blocked until reconciled; backend calls stay 0.
        await assert.rejects(
          h.clients[0]!.handle({ kind: 'submit', requestId: 'abandoned-block', text: 'must-block' }),
          /SESSION_MUST_RECONCILE/,
        )
        assert.equal(h.state.calls, 0)

        await h.host.control(sid, { kind: 'reconcile', id: running })
        const ack = await h.clients[0]!.handle({ kind: 'submit', requestId: 'abandoned-ok', text: 'ok' }) as { id: string }
        const done = await h.clients[0]!.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 3000 }) as { job: { state: string } }
        assert.equal(done.job.state, 'completed')
        assert.equal(h.state.calls, 1)
      } finally {
        await h.close()
      }
    } finally {
      f.cleanup()
    }
  }

  // Part B: health runs while hermes is unready, then hermes is revoked on disk before listener resolves -> closeBinding recovers immediately.
  {
    const f = desktopFixture()
    try {
      saveDevice(f.dir, sid, true)
      saveDevice(f.dir, sid, true, { profile: 'hermes' })
      const hermesScope = profileScope(f, 'hermes')
      const hermesPipe = devicePipe(loadDevice(f.dir, 'hermes')!)
      const defaultPipe = devicePipe(loadDevice(f.dir)!)
      const { running } = seedStrandedActive(f.path, hermesScope)

      const gate = Promise.withResolvers<void>()
      let defaultReady = false
      const h = await openDesktop(f, new JobStore(f.path), {
        waitForRestored: false,
        listenDevice: async (listenOpts, cfg) => {
          if (listenOpts.name === hermesPipe) await gate.promise
          const listener = await listenLocal(listenOpts, cfg)
          if (listenOpts.name === defaultPipe) defaultReady = true
          return listener
        },
      })
      try {
        await until(() => defaultReady, 'default listener')
        let health: { canSendNow: boolean; sessionState?: string } | undefined
        for (let attempt = 0; attempt < 25; attempt++) {
          try {
            health = await h.clients[0]!.handle({ kind: 'health' }) as { canSendNow: boolean; sessionState?: string }
            break
          } catch {
            await delay(20)
          }
        }
        assert.ok(health)
        assert.equal(health.canSendNow, false)
        assert.equal(health.sessionState, 'review-required')

        // Revoke hermes while unready and unblock its listener -> binding closes and immediately recovers stranded hold.
        clearDevice(f.dir, 'hermes')
        gate.resolve()
        await h.host.restored

        assert.deepEqual(
          [h.db.get(hermesScope, running)?.state, h.db.get(hermesScope, running)?.error],
          ['uncertain', 'PREVIOUS_OWNER_LOST'],
        )
        const panel = await h.host.control(sid, { kind: 'read' })
        assert.deepEqual(panel.jobs.filter(j => j.needsReview).map(j => j.id), [running])

        await assert.rejects(
          h.clients[0]!.handle({ kind: 'submit', requestId: 'post-revoke-block', text: 'must-block' }),
          /SESSION_MUST_RECONCILE/,
        )
        assert.equal(h.state.calls, 0)

        await h.host.control(sid, { kind: 'reconcile', id: running })
        const ack = await h.clients[0]!.handle({ kind: 'submit', requestId: 'post-revoke-ok', text: 'ok' }) as { id: string }
        const done = await h.clients[0]!.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 3000 }) as { job: { state: string } }
        assert.equal(done.job.state, 'completed')
        assert.equal(h.state.calls, 1)
      } finally {
        gate.resolve()
        await h.close()
      }
    } finally {
      f.cleanup()
    }
  }

  // Part C: health runs while hermes is abandoned AND DB is busy, then hermes is revoked on disk and DB clears -> submit falls back to offline recovery.
  {
    const f = desktopFixture()
    try {
      saveDevice(f.dir, sid, true)
      saveDevice(f.dir, sid, true, { profile: 'hermes' })
      const hermesScope = profileScope(f, 'hermes')
      const { running } = seedStrandedActive(f.path, hermesScope)

      const db = new JobStore(f.path, { busyTimeoutMs: 0 })
      const busyErr = () => new JobStoreError('unavailable', 'busy', { cause: { errcode: 5 } })
      let failBusy = true
      const realActive = db.activeProfileScopes.bind(db)
      const realListActive = db.listActive.bind(db)
      db.activeProfileScopes = () => {
        if (failBusy) throw busyErr()
        return realActive()
      }
      db.listActive = (limit, scoped) => {
        if (failBusy && scoped === hermesScope) throw busyErr()
        return realListActive(limit, scoped)
      }

      const h = await openDesktop(f, db)
      try {
        const healthWhileBusy = await h.clients[0]!.handle({ kind: 'health' }) as { canSendNow: boolean; sessionState?: string }
        assert.equal(healthWhileBusy.canSendNow, false)
        assert.equal(healthWhileBusy.sessionState, 'review-required')

        clearDevice(f.dir, 'hermes')
        failBusy = false

        await assert.rejects(
          h.clients[0]!.handle({ kind: 'submit', requestId: 'abandoned-revoked-block', text: 'must-block' }),
          /SESSION_MUST_RECONCILE/,
        )
        assert.equal(h.state.calls, 0)
        assert.equal(h.db.get(hermesScope, running)?.state, 'uncertain')

        await h.host.control(sid, { kind: 'reconcile', id: running })
        const ack = await h.clients[0]!.handle({ kind: 'submit', requestId: 'abandoned-revoked-ok', text: 'ok' }) as { id: string }
        const done = await h.clients[0]!.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 3000 }) as { job: { state: string } }
        assert.equal(done.job.state, 'completed')
        assert.equal(h.state.calls, 1)
      } finally {
        await h.close()
      }
    } finally {
      f.cleanup()
    }
  }
})

test('126 #1f: health offline recheck runs inside withoutBusyWait with zero-wait scope claim and self-recovers after write/gate locks release', async () => {
  // Part A: verify withoutBusyWait nesting depth === 1/1/1 for activeProfileScopes, listActive, and transaction during health.
  {
    const f = desktopFixture()
    try {
      saveDevice(f.dir, sid, true)
      saveDevice(f.dir, sid, true, { profile: 'hermes' })
      const hermesScope = profileScope(f, 'hermes')
      const { running } = seedStrandedActive(f.path, hermesScope)
      clearDevice(f.dir, 'hermes')

      const db = new JobStore(f.path)
      let depth = 0
      const realWithout = db.withoutBusyWait.bind(db)
      db.withoutBusyWait = <T>(run: () => T): T => {
        depth++
        try { return realWithout(run) }
        finally { depth-- }
      }
      const realActive = db.activeProfileScopes.bind(db)
      const realListActive = db.listActive.bind(db)
      const realTransaction = db.transaction.bind(db)
      const realClaim = db.claimScope.bind(db)
      let activeCalls = 0
      let observing = false
      const observed = { active: [] as number[], list: [] as number[], tx: [] as number[], claimWait: [] as Array<boolean | undefined> }
      db.activeProfileScopes = () => {
        activeCalls++
        if (activeCalls === 1) throw Error('startup-transient')
        if (observing) observed.active.push(depth)
        return realActive()
      }
      db.listActive = (limit, scoped) => {
        if (observing && scoped === hermesScope) observed.list.push(depth)
        return realListActive(limit, scoped)
      }
      db.transaction = <T>(fn: () => T): T => {
        if (observing) observed.tx.push(depth)
        return realTransaction(fn)
      }
      db.claimScope = (scoped, options) => {
        if (observing && scoped === hermesScope) observed.claimWait.push(options?.wait)
        return realClaim(scoped, options)
      }

      const h = await openDesktop(f, db)
      try {
        observing = true
        const health = await h.clients[0]!.handle({ kind: 'health' }) as { canSendNow: boolean; sessionState?: string }
        observing = false
        assert.equal(health.canSendNow, false)
        assert.equal(health.sessionState, 'review-required')
        assert.deepEqual(observed.active, [1], 'health activeProfileScopes must run inside withoutBusyWait')
        assert.deepEqual(observed.list, [1], 'health listActive must run inside withoutBusyWait')
        assert.deepEqual(observed.tx, [1], 'health recovery transaction must run inside withoutBusyWait')
        assert.deepEqual(observed.claimWait, [false], 'health claimScope must use zero-wait mode')
        assert.equal(h.db.get(hermesScope, running)?.state, 'uncertain')
      } finally {
        await h.close()
      }
    } finally {
      f.cleanup()
    }
  }

  // Part B: real SQLite .owners gate lock and main journal writer lock (with 5000ms default busyTimeout) must not block health.
  {
    const f = desktopFixture()
    try {
      saveDevice(f.dir, sid, true)
      saveDevice(f.dir, sid, true, { profile: 'hermes' })
      const hermesScope = profileScope(f, 'hermes')
      const { running } = seedStrandedActive(f.path, hermesScope)
      clearDevice(f.dir, 'hermes')

      const db = new JobStore(f.path, { busyTimeoutMs: 5000 })
      const realActive = db.activeProfileScopes.bind(db)
      let activeCalls = 0
      db.activeProfileScopes = () => {
        activeCalls++
        if (activeCalls === 1) throw Error('startup-transient')
        return realActive()
      }

      const h = await openDesktop(f, db)
      const gateLocker = new DatabaseSync(f.path + '.owners')
      const mainLocker = new DatabaseSync(f.path)
      try {
        // 1. Hold .owners gate lock -> health returns immediately (< 1500ms, never waiting 5000ms).
        gateLocker.exec('BEGIN IMMEDIATE')
        const t0 = performance.now()
        const h1 = await h.clients[0]!.handle({ kind: 'health' }) as { canSendNow: boolean; sessionState?: string }
        const gateElapsed = performance.now() - t0
        gateLocker.exec('ROLLBACK')
        assert.equal(h1.canSendNow, false)
        assert.equal(h1.sessionState, 'review-required')
        assert.ok(gateElapsed < 1500, `health blocked on .owners gate for ${gateElapsed.toFixed(1)}ms`)
        assert.equal(h.db.get(hermesScope, running)?.state, 'running')

        // 2. Hold main journal write lock -> health and submit return immediately (< 1500ms, never waiting 5000ms).
        mainLocker.exec('BEGIN IMMEDIATE')
        const t1 = performance.now()
        const h2 = await h.clients[0]!.handle({ kind: 'health' }) as { canSendNow: boolean; sessionState?: string }
        const writeElapsed = performance.now() - t1
        assert.equal(h2.canSendNow, false)
        assert.equal(h2.sessionState, 'review-required')
        assert.ok(writeElapsed < 1500, `health blocked on journal writer lock for ${writeElapsed.toFixed(1)}ms`)
        assert.equal(h.db.get(hermesScope, running)?.state, 'running')

        const t2 = performance.now()
        await assert.rejects(
          h.clients[0]!.handle({ kind: 'submit', requestId: 'busy-submit', text: 'blocked' }),
          /JOURNAL_BUSY/,
        )
        const submitElapsed = performance.now() - t2
        assert.ok(submitElapsed < 1500, `submit blocked on journal writer lock for ${submitElapsed.toFixed(1)}ms`)
        mainLocker.exec('ROLLBACK')

        // 3. After unlock, health self-recovers the stranded job to uncertain; submit stays blocked until reconcile.
        const h3 = await h.clients[0]!.handle({ kind: 'health' }) as { canSendNow: boolean; sessionState?: string }
        assert.equal(h3.canSendNow, false)
        assert.equal(h3.sessionState, 'review-required')
        assert.equal(h.db.get(hermesScope, running)?.state, 'uncertain')

        await assert.rejects(
          h.clients[0]!.handle({ kind: 'submit', requestId: 'post-unlock-block', text: 'blocked' }),
          /SESSION_MUST_RECONCILE/,
        )
        assert.equal(h.state.calls, 0)

        await h.host.control(sid, { kind: 'reconcile', id: running })
        const ack = await h.clients[0]!.handle({ kind: 'submit', requestId: 'post-unlock-ok', text: 'ok' }) as { id: string }
        const done = await h.clients[0]!.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 3000 }) as { job: { state: string } }
        assert.equal(done.job.state, 'completed')
        assert.equal(h.state.calls, 1)
      } finally {
        try { if (gateLocker.isTransaction) gateLocker.exec('ROLLBACK') } catch { /* ignore */ }
        try { if (mainLocker.isTransaction) mainLocker.exec('ROLLBACK') } catch { /* ignore */ }
        gateLocker.close()
        mainLocker.close()
        await h.close()
      }
    } finally {
      f.cleanup()
    }
  }
})

test('126 #2a: duplicate reconcile on default main-session hold returns ALREADY_REVIEWED even when busy, while live/later holds stay blocked', async () => {
  const f = desktopFixture()
  try {
    saveDevice(f.dir, sid, true)
    const h = await openDesktop(f)
    try {
      const first = seedInterrupted(h.db, scope, 'dup-first')
      const second = seedInterrupted(h.db, scope, 'dup-second')

      // Safety baselines: skipping ahead and reconciling while busy stay rejected.
      await assert.rejects(h.host.control(sid, { kind: 'reconcile', id: second }), /REVIEW_NOT_READY/)
      h.state.busy = true
      await assert.rejects(h.host.control(sid, { kind: 'reconcile', id: first }), /SESSION_BUSY/)
      assert.equal(h.db.isReviewed(scope, first), false)

      // First reconcile succeeds.
      h.state.busy = false
      await h.host.control(sid, { kind: 'reconcile', id: first })
      assert.equal(h.db.isReviewed(scope, first), true)
      assert.equal(h.db.isReviewed(scope, second), false)

      // Duplicate reconcile from a stale second panel reports ALREADY_REVIEWED (both idle and busy), never lifting second.
      await assert.rejects(h.host.control(sid, { kind: 'reconcile', id: first }), /ALREADY_REVIEWED/)
      h.state.busy = true
      await assert.rejects(h.host.control(sid, { kind: 'reconcile', id: first }), /ALREADY_REVIEWED/)
      assert.equal(h.db.isReviewed(scope, second), false)

      // Reconciling second then repeating also reports ALREADY_REVIEWED when no holds remain.
      h.state.busy = false
      await h.host.control(sid, { kind: 'reconcile', id: second })
      await assert.rejects(h.host.control(sid, { kind: 'reconcile', id: second }), /ALREADY_REVIEWED/)

      // A genuinely running job must still be rejected with REVIEW_NOT_READY.
      const live = await h.clients[0]!.handle({ kind: 'submit', requestId: 'live-run', text: 'hold-live' }) as { id: string }
      await until(() => h.active.has('hold-live'), 'live job to start')
      await assert.rejects(h.host.control(sid, { kind: 'reconcile', id: live.id }), /REVIEW_NOT_READY/)
      assert.equal(h.db.isReviewed(scope, live.id), false)
    } finally {
      await h.close()
    }
  } finally {
    f.cleanup()
  }
})

test('126 #2b: duplicate reconcile on named profile hold returns ALREADY_REVIEWED with or without T3 and keeps cross-session isolation', async () => {
  for (const withT3 of [false, true]) {
    const f = desktopFixture()
    try {
      if (withT3) saveDevice(f.dir, sid, true)
      saveDevice(f.dir, sid, true, { profile: 'cursor' })
      const cursorScope = profileScope(f, 'cursor')
      const h = await openDesktop(f)
      try {
        const first = seedInterrupted(h.db, cursorScope, 'cur-first')
        const second = seedInterrupted(h.db, cursorScope, 'cur-second')
        await h.host.control(sid, { kind: 'reconcile', id: first })
        assert.equal(h.db.isReviewed(cursorScope, first), true)
        assert.equal(h.db.isReviewed(cursorScope, second), false)

        await assert.rejects(h.host.control(sid, { kind: 'reconcile', id: first }), /ALREADY_REVIEWED/)
        h.state.busy = true
        await assert.rejects(h.host.control(sid, { kind: 'reconcile', id: first }), /ALREADY_REVIEWED/)
        h.state.busy = false
        assert.equal(h.db.isReviewed(cursorScope, second), false)

        // Another session must never learn about sid's reviewed profile job.
        await assert.rejects(h.host.control('elsewhere', { kind: 'reconcile', id: first }), /NOT_ENABLED/)
      } finally {
        await h.close()
      }
    } finally {
      f.cleanup()
    }
  }

  // Offline-revoked profile hold confirmed once, then clicked again from a stale second panel.
  {
    const f = desktopFixture()
    try {
      saveDevice(f.dir, sid, true)
      saveDevice(f.dir, sid, true, { profile: 'hermes' })
      const hermesScope = profileScope(f, 'hermes')
      const { running } = seedStrandedActive(f.path, hermesScope)
      clearDevice(f.dir, 'hermes')
      const h = await openDesktop(f)
      try {
        await h.host.control(sid, { kind: 'reconcile', id: running })
        assert.equal(h.db.isReviewed(hermesScope, running), true)
        await assert.rejects(h.host.control(sid, { kind: 'reconcile', id: running }), /ALREADY_REVIEWED/)
        await assert.rejects(h.host.control('elsewhere', { kind: 'reconcile', id: running }), /NOT_ENABLED/)
      } finally {
        await h.close()
      }
    } finally {
      f.cleanup()
    }
  }
})

test('126 #2c: single-item work-session reconcile enforces strict head-of-queue order from both main panel and worker panel', async () => {
  const workerA = 'worker-a-126'
  const workerB = 'worker-b-126'
  for (const panel of ['main', 'worker'] as const) {
    const f = desktopFixture()
    try {
      saveDevice(f.dir, sid, true)
      const h = await openDesktop(f, new JobStore(f.path), { extraSessions: [workerA, workerB] })
      try {
        h.db.addWorker(scope, workerA, Date.now())
        h.db.addWorker(scope, workerB, Date.now())
        const first = seedInterrupted(h.db, scope, `w-first-${panel}`, workerA)
        const second = seedInterrupted(h.db, scope, `w-second-${panel}`, workerA)

        // Skipping ahead to the second uncertain job must be rejected from both main and worker panels.
        const panelSession = panel === 'main' ? sid : workerA
        await assert.rejects(h.host.control(panelSession, { kind: 'reconcile', id: second }), /REVIEW_NOT_READY/)
        assert.equal(h.db.isReviewed(scope, first), false, `panel=${panel} must keep first unreviewed`)
        assert.equal(h.db.isReviewed(scope, second), false, `panel=${panel} must keep second unreviewed`)

        // Sibling worker panel still cannot act on workerA's jobs.
        await assert.rejects(h.host.control(workerB, { kind: 'reconcile', id: first }), /ACTION_NOT_ALLOWED/)
        assert.equal(h.db.isReviewed(scope, first), false)

        // Reconciling first succeeds; repeating first reports ALREADY_REVIEWED without lifting second.
        await h.host.control(panelSession, { kind: 'reconcile', id: first })
        assert.equal(h.db.isReviewed(scope, first), true)
        assert.equal(h.db.isReviewed(scope, second), false)
        await assert.rejects(h.host.control(panelSession, { kind: 'reconcile', id: first }), /ALREADY_REVIEWED/)
        assert.equal(h.db.isReviewed(scope, second), false)

        // Now second is head-of-queue and can be reconciled; repeating it reports ALREADY_REVIEWED.
        await h.host.control(panelSession, { kind: 'reconcile', id: second })
        assert.equal(h.db.isReviewed(scope, second), true)
        await assert.rejects(h.host.control(panelSession, { kind: 'reconcile', id: second }), /ALREADY_REVIEWED/)
      } finally {
        await h.close()
      }
    } finally {
      f.cleanup()
    }
  }
})

test('126 #3a: PeerCoordinator initSchema sets busy_timeout before WAL and waits out a ~550ms cross-process write lock', async () => {
  const base = mkdtempSync(join(tmpdir(), 'hb126-wal-'))
  const dbPath = join(base, 'forward-out.sqlite')
  // Create a non-WAL rollback-journal SQLite database file first.
  const seed = new DatabaseSync(dbPath)
  try {
    seed.exec('PRAGMA journal_mode = DELETE; CREATE TABLE _init_probe (id INTEGER PRIMARY KEY);')
  } finally {
    seed.close()
  }

  const holdMs = 550
  const holdScript = [
    "import { DatabaseSync } from 'node:sqlite'",
    'const db = new DatabaseSync(process.argv[1])',
    "db.exec('BEGIN EXCLUSIVE')",
    "db.exec('INSERT INTO _init_probe VALUES (1)')",
    "process.stdout.write('LOCKED\\n')",
    `setTimeout(() => { try { db.exec('COMMIT') } finally { db.close() } }, ${holdMs})`,
  ].join(';')
  const holder = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', holdScript, dbPath],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let out = '', err = ''
  holder.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
  holder.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
  const holderDone = new Promise<number | null>((resolve, reject) => {
    holder.once('close', code => resolve(code))
    holder.once('error', reject)
  })
  const watchdog = setTimeout(() => holder.kill('SIGKILL'), 10_000)

  let coordinator: PeerCoordinator | undefined
  try {
    await until(() => out.includes('LOCKED\n') || holder.exitCode !== null || holder.signalCode !== null, 'write-lock holder')
    assert.equal(holder.exitCode, null, `holder exited early: stdout=${JSON.stringify(out)} stderr=${JSON.stringify(err)}`)
    const startedAt = performance.now()
    coordinator = new PeerCoordinator({
      instanceId: 'A',
      dbPath,
      transport: {
        sendDispatch: async () => { throw Error('UNUSED') },
        sendEdgeResult: async () => ({ accepted: false }),
        sendStopEdge: async (_p, req) => ({ edgeId: req.edgeId, confirmed: false, state: 'uncertain' }),
        sendRevokeGrant: async (_p, req) => ({
          grantId: req.grantId, revokedThroughGeneration: req.revokedThroughGeneration, persisted: false, edgeResults: {},
        }),
        sendRemoteRevoked: async () => ({ acknowledged: false, persisted: false }),
      },
      executor: async () => { throw Error('UNUSED') },
    })
    const elapsed = performance.now() - startedAt
    assert.ok(elapsed >= 300, `expected initSchema to wait out write lock, finished in ${elapsed.toFixed(1)}ms`)
    assert.equal(await holderDone, 0, `holder stderr=${JSON.stringify(err)}`)
    assert.equal(err, '')
    const probe = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(probe.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
    } finally {
      probe.close()
    }
  } finally {
    clearTimeout(watchdog)
    coordinator?.close()
    if (holder.exitCode === null && !holder.signalCode) holder.kill('SIGKILL')
    await holderDone.catch(() => {})
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

async function callPeer(args: string[], io: PeerCliIO = {}) {
  const lines: string[] = []
  const status = await runPeerCli([...args, '--json'], {
    env: { HB_LANG: 'en' },
    privateDirVerified: true,
    stdout: line => lines.push(line),
    stderr: line => lines.push(line),
    ...io,
  })
  assert.equal(lines.length, 1, lines.join('\n'))
  assert.doesNotMatch(lines[0], han)
  return { status, value: JSON.parse(lines[0]) }
}

function peerFixture() {
  const base = mkdtempSync(join(tmpdir(), 'hb126-peer-'))
  const dir = join(base, 'state')
  const cwd = join(base, 'work')
  const db = join(dir, 'pair.sqlite')
  mkdirSync(dir, { mode: 0o700 })
  mkdirSync(cwd)
  return {
    base,
    dir,
    cwd,
    db,
    pair: ['pair', '--dir', dir, '--instance', 'A', '--peer', 'B', '--direction', 'out', '--billing', 'local', '--workspace', cwd],
    status: ['status', '--dir', dir],
    cleanup: () => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  }
}

test('126 #3b: peer-cli rechecks POSIX permissions, uid, symlink, hardlink and size after async SQLite load before opening pair.sqlite', async () => {
  type Mutation = 'mode' | 'uid' | 'symlink'
  const mutations: readonly Mutation[] = ['mode', 'uid', 'symlink']

  for (const prePaired of [false, true]) {
    for (const mutation of mutations) {
      const x = peerFixture()
      try {
        if (prePaired) {
          assert.equal((await callPeer(x.pair)).value.code, 'PAIRED')
        } else {
          writeFileSync(x.db, '', { mode: 0o600 })
        }
        const beforeBytes = readFileSync(x.db)
        let phase: 'before' | 'after' = 'before'
        let opened = 0
        const SpyDatabaseSync = new Proxy(DatabaseSync, {
          construct(target, args, newTarget) {
            opened++
            return Reflect.construct(target, args, newTarget)
          },
        })
        const result = await callPeer(x.pair, {
          fileGuard: {
            policy: { enforcePosixMode: true, uid: 1000 },
            lstat: (path): PeerFileStat | undefined => {
              const real = lstatSync(path, { throwIfNoEntry: false })
              if (!real) return undefined
              if (path !== x.db) return real
              const widened = phase === 'after'
              return {
                isFile: () => real.isFile(),
                isSymbolicLink: () => widened && mutation === 'symlink',
                nlink: real.nlink,
                uid: widened && mutation === 'uid' ? 1001 : 1000,
                mode: widened && mutation === 'mode' ? 0o100644 : 0o100600,
                size: real.size,
              }
            },
            loadDatabaseSync: async () => {
              await delay(5)
              phase = 'after'
              return SpyDatabaseSync
            },
          },
        })
        assert.equal(result.status, 2, `prePaired=${prePaired} mutation=${mutation}`)
        assert.equal(result.value.code, 'STATE_ERROR', `prePaired=${prePaired} mutation=${mutation}`)
        assert.equal(opened, 0, `SQLite must not open on refused ${mutation} (prePaired=${prePaired})`)
        assert.deepEqual(readFileSync(x.db), beforeBytes)
      } finally {
        x.cleanup()
      }
    }
  }

  // Positive control under enforced POSIX policy: valid 0600 owned file still pairs.
  {
    const x = peerFixture()
    try {
      writeFileSync(x.db, '', { mode: 0o600 })
      let opened = 0
      const SpyDatabaseSync = new Proxy(DatabaseSync, {
        construct(target, args, newTarget) {
          opened++
          return Reflect.construct(target, args, newTarget)
        },
      })
      const ok = await callPeer(x.pair, {
        fileGuard: {
          policy: { enforcePosixMode: true, uid: 1000 },
          lstat: (path): PeerFileStat | undefined => {
            const real = lstatSync(path, { throwIfNoEntry: false })
            if (!real) return undefined
            if (path !== x.db) return real
            return {
              isFile: () => real.isFile(),
              isSymbolicLink: () => false,
              nlink: real.nlink,
              uid: 1000,
              mode: 0o100600,
              size: real.size,
            }
          },
          loadDatabaseSync: async () => SpyDatabaseSync,
        },
      })
      assert.equal(ok.status, 0)
      assert.equal(ok.value.code, 'PAIRED')
      assert.equal(opened, 1)
    } finally {
      x.cleanup()
    }
  }

  // Status command also rechecks before opening an existing paired file.
  {
    const x = peerFixture()
    try {
      assert.equal((await callPeer(x.pair)).value.code, 'PAIRED')
      let phase: 'before' | 'after' = 'before'
      let opened = 0
      const SpyDatabaseSync = new Proxy(DatabaseSync, {
        construct(target, args, newTarget) {
          opened++
          return Reflect.construct(target, args, newTarget)
        },
      })
      const refused = await callPeer(x.status, {
        fileGuard: {
          policy: { enforcePosixMode: true, uid: 1000 },
          lstat: (path): PeerFileStat | undefined => {
            const real = lstatSync(path, { throwIfNoEntry: false })
            if (!real) return undefined
            if (path !== x.db) return real
            return {
              isFile: () => real.isFile(),
              isSymbolicLink: () => false,
              nlink: real.nlink,
              uid: 1000,
              mode: phase === 'after' ? 0o100644 : 0o100600,
              size: real.size,
            }
          },
          loadDatabaseSync: async () => {
            await delay(5)
            phase = 'after'
            return SpyDatabaseSync
          },
        },
      })
      assert.equal(refused.status, 2)
      assert.equal(refused.value.code, 'STATE_ERROR')
      assert.equal(opened, 0)
    } finally {
      x.cleanup()
    }
  }

  // Real filesystem TOCTOU (zero lstat/policy override): hardlink or non-empty write between check #1 and check #2.
  for (const prePaired of [false, true]) {
    const x = peerFixture()
    try {
      if (prePaired) assert.equal((await callPeer(x.pair)).value.code, 'PAIRED')
      else writeFileSync(x.db, '', { mode: 0o600 })
      const beforeBytes = readFileSync(x.db)
      let opened = 0
      const SpyDatabaseSync = new Proxy(DatabaseSync, {
        construct(target, args, newTarget) {
          opened++
          return Reflect.construct(target, args, newTarget)
        },
      })
      const aliasLink = join(x.base, 'hardlink-between-checks')
      const refused = await callPeer(x.pair, {
        fileGuard: {
          loadDatabaseSync: async () => {
            linkSync(x.db, aliasLink)
            return SpyDatabaseSync
          },
        },
      })
      assert.equal(refused.status, 2, `real hardlink prePaired=${prePaired}`)
      assert.equal(refused.value.code, 'STATE_ERROR', `real hardlink prePaired=${prePaired}`)
      assert.equal(opened, 0)
      assert.deepEqual(readFileSync(x.db), beforeBytes)
    } finally {
      x.cleanup()
    }
  }

  // Real 1-byte write into an empty pair.sqlite between check #1 and check #2 must never initialize or overwrite it.
  {
    const x = peerFixture()
    try {
      writeFileSync(x.db, '', { mode: 0o600 })
      let opened = 0
      const SpyDatabaseSync = new Proxy(DatabaseSync, {
        construct(target, args, newTarget) {
          opened++
          return Reflect.construct(target, args, newTarget)
        },
      })
      const refused = await callPeer(x.pair, {
        fileGuard: {
          loadDatabaseSync: async () => {
            writeFileSync(x.db, 'x')
            return SpyDatabaseSync
          },
        },
      })
      assert.equal(refused.status, 2)
      assert.equal(refused.value.code, 'STATE_ERROR')
      assert.equal(opened, 0)
      assert.deepEqual(readFileSync(x.db), Buffer.from('x'))
    } finally {
      x.cleanup()
    }
  }

  // On POSIX hosts, also verify real OS chmod(0o644) between check #1 and check #2 with zero lstat/policy override.
  if (typeof process.getuid === 'function') {
    for (const prePaired of [false, true]) {
      const x = peerFixture()
      try {
        if (prePaired) assert.equal((await callPeer(x.pair)).value.code, 'PAIRED')
        else writeFileSync(x.db, '', { mode: 0o600 })
        const beforeBytes = readFileSync(x.db)
        let opened = 0
        const SpyDatabaseSync = new Proxy(DatabaseSync, {
          construct(target, args, newTarget) {
            opened++
            return Reflect.construct(target, args, newTarget)
          },
        })
        const refused = await callPeer(x.pair, {
          fileGuard: {
            loadDatabaseSync: async () => {
              chmodSync(x.db, 0o644)
              return SpyDatabaseSync
            },
          },
        })
        assert.equal(refused.status, 2, `real chmod prePaired=${prePaired}`)
        assert.equal(refused.value.code, 'STATE_ERROR', `real chmod prePaired=${prePaired}`)
        assert.equal(opened, 0)
        assert.deepEqual(readFileSync(x.db), beforeBytes)
      } finally {
        x.cleanup()
      }
    }
  }
})

test('126 #3c: peer check rechecks pair.sqlite presence, privacy and non-empty consistency after async SQLite load before opening', async () => {
  type CheckMutation = 'empty' | 'missing' | 'mode' | 'uid' | 'symlink'
  const mutations: readonly CheckMutation[] = ['empty', 'missing', 'mode', 'uid', 'symlink']

  for (const mutation of mutations) {
    const x = peerFixture()
    try {
      assert.equal((await callPeer(x.pair)).value.code, 'PAIRED')
      let phase: 'before' | 'after' = 'before'
      let opened = 0
      const SpyDatabaseSync = new Proxy(DatabaseSync, {
        construct(target, args, newTarget) {
          opened++
          return Reflect.construct(target, args, newTarget)
        },
      })
      const result = await callPeer(['check', '--dir', x.dir], {
        fileGuard: {
          policy: { enforcePosixMode: true, uid: 1000 },
          lstat: (path): PeerFileStat | undefined => {
            const real = lstatSync(path, { throwIfNoEntry: false })
            if (!real) return undefined
            if (path !== x.db) return real
            if (phase === 'after' && mutation === 'missing') return undefined
            return {
              isFile: () => real.isFile(),
              isSymbolicLink: () => phase === 'after' && mutation === 'symlink',
              nlink: real.nlink,
              uid: phase === 'after' && mutation === 'uid' ? 1001 : 1000,
              mode: phase === 'after' && mutation === 'mode' ? 0o100644 : 0o100600,
              size: phase === 'after' && mutation === 'empty' ? 0 : real.size,
            }
          },
          loadDatabaseSync: async () => {
            await delay(5)
            phase = 'after'
            return SpyDatabaseSync
          },
        },
      })
      assert.equal(result.status, 1, `peer check mutation=${mutation}`)
      assert.equal(result.value.code, 'CHECK_NEEDS_ACTION', `peer check mutation=${mutation}`)
      assert.equal(result.value.ready, false, `peer check mutation=${mutation}`)
      assert.equal(result.value.checkStatus, 'state_error', `peer check mutation=${mutation}`)
      assert.equal(result.value.checks?.pairing, 'unsafe', `peer check mutation=${mutation}`)
      assert.equal(opened, 0, `peer check must not construct DatabaseSync on post-load ${mutation}`)
    } finally {
      x.cleanup()
    }
  }

  // Real filesystem TOCTOU on peer check (zero lstat/policy override): hardlink and truncate-to-empty between checks.
  for (const kind of ['hardlink', 'truncate'] as const) {
    const x = peerFixture()
    try {
      assert.equal((await callPeer(x.pair)).value.code, 'PAIRED')
      let opened = 0
      const SpyDatabaseSync = new Proxy(DatabaseSync, {
        construct(target, args, newTarget) {
          opened++
          return Reflect.construct(target, args, newTarget)
        },
      })
      const aliasLink = join(x.base, 'check-hardlink')
      const result = await callPeer(['check', '--dir', x.dir], {
        fileGuard: {
          loadDatabaseSync: async () => {
            if (kind === 'hardlink') linkSync(x.db, aliasLink)
            else writeFileSync(x.db, '')
            return SpyDatabaseSync
          },
        },
      })
      assert.equal(result.status, 1, `peer check real ${kind}`)
      assert.equal(result.value.code, 'CHECK_NEEDS_ACTION', `peer check real ${kind}`)
      assert.equal(result.value.checkStatus, 'state_error', `peer check real ${kind}`)
      assert.equal(result.value.checks?.pairing, 'unsafe', `peer check real ${kind}`)
      assert.equal(opened, 0, `peer check must not open SQLite on real ${kind}`)
    } finally {
      x.cleanup()
    }
  }

  // On POSIX hosts, also verify real OS chmod(0o644) between check #1 and check #2 on peer check.
  if (typeof process.getuid === 'function') {
    const x = peerFixture()
    try {
      assert.equal((await callPeer(x.pair)).value.code, 'PAIRED')
      let opened = 0
      const SpyDatabaseSync = new Proxy(DatabaseSync, {
        construct(target, args, newTarget) {
          opened++
          return Reflect.construct(target, args, newTarget)
        },
      })
      const result = await callPeer(['check', '--dir', x.dir], {
        fileGuard: {
          loadDatabaseSync: async () => {
            chmodSync(x.db, 0o644)
            return SpyDatabaseSync
          },
        },
      })
      assert.equal(result.status, 1)
      assert.equal(result.value.code, 'CHECK_NEEDS_ACTION')
      assert.equal(result.value.checkStatus, 'state_error')
      assert.equal(result.value.checks?.pairing, 'unsafe')
      assert.equal(opened, 0)
    } finally {
      x.cleanup()
    }
  }

  // Positive control: valid 0600 non-empty pair.sqlite passes recheck and opens read-only once.
  {
    const x = peerFixture()
    try {
      assert.equal((await callPeer(x.pair)).value.code, 'PAIRED')
      let opened = 0
      const SpyDatabaseSync = new Proxy(DatabaseSync, {
        construct(target, args, newTarget) {
          opened++
          return Reflect.construct(target, args, newTarget)
        },
      })
      const ok = await callPeer(['check', '--dir', x.dir], {
        fileGuard: {
          policy: { enforcePosixMode: true, uid: 1000 },
          lstat: (path): PeerFileStat | undefined => {
            const real = lstatSync(path, { throwIfNoEntry: false })
            if (!real) return undefined
            if (path !== x.db) return real
            return {
              isFile: () => real.isFile(),
              isSymbolicLink: () => false,
              nlink: real.nlink,
              uid: 1000,
              mode: 0o100600,
              size: real.size,
            }
          },
          loadDatabaseSync: async () => SpyDatabaseSync,
        },
      })
      assert.equal(ok.status, 0)
      assert.equal(ok.value.code, 'CHECK_READY')
      assert.equal(ok.value.checks?.pairing, 'paired')
      assert.equal(opened, 1)
    } finally {
      x.cleanup()
    }
  }
})
