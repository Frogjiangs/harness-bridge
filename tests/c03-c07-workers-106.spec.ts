import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { listenLocal } from '../src/local-link.ts'
import { enrollDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { dshWorkerHost, Workers, WORKER_IDLE_MS, type WorkerHost } from '../src/workers.ts'
import { createDesktopFixture } from './desktop-fixture.ts'
import { closeAll, journal, settle } from './suites/tasks/kit.ts'

vi.mock('../src/local-link.ts', async original => ({
  ...await original<typeof import('../src/local-link.ts')>(),
  listenLocal: vi.fn(async () => ({ disconnect() {}, async close() {} })),
}))

afterEach(() => vi.restoreAllMocks())

const inspect = () => ({ available: true, busy: false, provider: 'fixture', model: 'fixture' })
const run = () => vi.fn(async () => { throw Error('unexpected send') })
function workerHost() {
  const messages: string[] = []
  const archived = new Set<string>()
  return {
    messages, archived,
    host: {
      create: async () => 'worker', modeOf: () => 'read-only', cwdOf: () => '/project', setMode() {},
      userMessageIds: async () => messages,
      archive: vi.fn(async (id: string) => { archived.add(id) }),
      archived: (id: string) => archived.has(id),
      decorate: vi.fn(),
    } satisfies WorkerHost,
  }
}

describe('C03 · a delayed create belongs to the desktop binding that requested it', () => {
  it.each(['same handle', 'replaced agent', 'unreadable history'])('DSH creation signal and reclamation: %s', async scenario => {
    const db = new JobStore(':memory:')
    onTestFinished(() => db.close())
    const controller = new AbortController(), dispose = vi.fn(async () => {})
    const session = { id: 'late', readEvents: async () => scenario === 'unreadable history' ? undefined : [] }
    const agent = { session }
    const registry = { archivedSessionIds: [] as string[], archiveSession: vi.fn(async (id: string) => { registry.archivedSessionIds.push(id) }) }
    const agents = {
      get: () => scenario === 'replaced agent' ? { session } : agent,
      create: vi.fn(async (_options: { signal?: AbortSignal }) => {
        controller.abort()
        return { agent, dispose }
      }),
    }
    const services: Record<string, unknown> = {
      agents, workspaceRegistry: registry, sessions: { get: () => ({ header: { cwd: '/project' } }) },
    }
    const host = dshWorkerHost({ get: (key: string) => services[key] } as unknown as Context)
    host.modeOf = () => 'read-only'
    const workers = new Workers({ db, scope: 'live:main', main: 'main', host, agent: { inspect, run: run() } })
    await expect(workers.open('task', undefined, controller.signal)).rejects.toThrow('WORKER_UNAVAILABLE')
    expect(agents.create.mock.calls[0]?.[0].signal).toBe(controller.signal)
    expect(registry.archiveSession).toHaveBeenCalledTimes(scenario === 'same handle' ? 1 : 0)
    expect(dispose).toHaveBeenCalledTimes(scenario === 'same handle' ? 1 : 0)
    expect(db.workers('live:main')).toEqual([])
  })

  it.each(['disabled', 'reopened', 'owner spoke', 'addWorker failed', 'cancelled', 'changing mode', 'in preflight'])('%s', async scenario => {
    const file = journal(), db = new JobStore(file), dir = dirname(file)
    const fixture = await createDesktopFixture(async () => {})
    const main = fixture.sessionId, scope = 'live:' + main
    const first = workerHost(), next = workerHost(), send = run()
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    onTestFinished(async () => {
      resume.resolve()
      try { await fixture.close() } finally { db.close(); await closeAll() }
    })
    let signal: AbortSignal | undefined, current = first
    let mode = scenario === 'changing mode' ? 'workspace-write' : 'read-only'
    const old: WorkerHost = {
      ...first.host,
      async create(input) {
        signal = input.signal
        if (scenario !== 'changing mode' && scenario !== 'in preflight') { entered.resolve(); await resume.promise }
        return 'worker'
      },
      async userMessageIds() {
        if (scenario === 'in preflight') { entered.resolve(); await resume.promise }
        return first.messages
      },
      modeOf: id => id === main ? 'read-only' : mode,
      async setMode(_id, value) { entered.resolve(); await resume.promise; mode = value },
    }
    const port: DesktopPort = {
      live: true, scope: 'live:', agent: { inspect, run: send },
      route: async () => ({}), snapshot: async () => undefined,
      workerHost: () => current === first ? old : next.host,
    }
    const seed = db.create(scope, 'completed-main', 'seed').job
    db.start(scope, seed.id, main)
    db.transition(scope, seed.id, ['running'], 'completed', { result: 'done' })
    enrollDevice(dir, main, true)
    let desktop!: ReturnType<typeof createDesktopHost>
    await fixture.host.plugin({
      inject: ['llm', 'agents', 'sessions', 'typert', 'typertGateway', 'connection'],
      async apply(ctx) {
        desktop = createDesktopHost(ctx, port, db, Date.now, dir)
        await desktop.restored
      },
    })
    const add = vi.spyOn(db, 'addWorker')
    const release = vi.spyOn(Workers.prototype, 'releaseUnused')
    const link = vi.mocked(listenLocal).mock.lastCall![0]
    expect(await link.onPair({ id: 'peer', code: '' })).toBe(true)
    const job = await link.handle('peer', {
      kind: 'submit', requestId: 'late-create', text: 'task', sessionId: 'new',
    }) as { id: string }
    await entered.promise
    if (scenario === 'addWorker failed') {
      add.mockImplementationOnce(() => { throw Error('write failed') })
    } else if (scenario === 'cancelled') {
      await desktop.control(main, { kind: 'cancel', id: job.id })
    } else {
      await desktop.control(main, { kind: 'disable' })
      if (scenario === 'reopened' || scenario === 'changing mode' || scenario === 'in preflight') {
        current = next
        const view = await desktop.control(main, { kind: 'enable', alias: 'again' })
        const bound = await desktop.control(main, { kind: 'remember', allowSend: true, version: view.rememberVersion })
        expect(bound.parallel?.available).toBe(true)
      }
      if (scenario === 'owner spoke' || scenario === 'in preflight') first.messages.push('owner-message')
    }
    const mark = vi.spyOn(db, 'setWorkerState'), touch = vi.spyOn(db, 'touchWorker')
    resume.resolve()
    await settle()
    const receipt = db.getByRequest(scope, 'late-create')
    expect(send).not.toHaveBeenCalled()
    expect.soft(release.mock.contexts.some(w => w instanceof Workers && w.host === next.host)).toBe(false)
    expect(next.host.archive).not.toHaveBeenCalled()
    expect(mark).not.toHaveBeenCalled()
    expect(touch).not.toHaveBeenCalled()
    if (scenario === 'in preflight') {
      expect(receipt).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
      expect(release).toHaveBeenCalledTimes(1)
      expect(first.host.archive).not.toHaveBeenCalled()
      expect(db.worker(scope, 'worker')?.state).toBe('active')
      return
    }
    if (scenario === 'addWorker failed') {
      expect(add).toHaveBeenCalledTimes(1)
      expect(receipt?.state).toBe('failed')
    } else {
      expect(receipt).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
      expect.soft(signal?.aborted).toBe(true)
      expect.soft(add).not.toHaveBeenCalled()
    }
    expect.soft(first.host.decorate).not.toHaveBeenCalled()
    expect.soft(first.host.archive.mock.calls).toEqual(scenario === 'owner spoke' ? [] : [['worker']])
    expect(db.workers(scope)).toEqual([])
    if (current === next || scenario === 'addWorker failed') {
      expect((await desktop.control(main, { kind: 'read' })).workers).toEqual([])
    }
  })
})

describe('C07 · only a confirmed archive releases the session', () => {
  const scope = 'live:main'
  function setup(host: WorkerHost) {
    const db = new JobStore(':memory:')
    onTestFinished(() => db.close())
    let now = 10
    const workers = new Workers({ db, scope, main: 'main', host, agent: { inspect, run: run() }, now: () => now })
    const sweep = () => { now += WORKER_IDLE_MS; return workers.sweep(() => false) }
    const cleanup = () => workers.cleanup(() => undefined, () => 0)
    return { db, workers, sweep, cleanup }
  }

  it('a follow-up can finish prepare during a slow idle history read and gets a fresh 30 minutes', async () => {
    const { host } = workerHost()
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    vi.spyOn(host, 'userMessageIds').mockImplementationOnce(async () => {
      entered.resolve()
      await resume.promise
      return []
    })
    const { workers, sweep } = setup(host)
    const id = await workers.open('reused')
    const inFlight = sweep()
    await entered.promise
    try { await workers.prepare(id) } finally { resume.resolve() }
    await inFlight
    expect(host.archive).not.toHaveBeenCalled()
    expect(workers.state(id)).toBe('active')
    await sweep()
    expect(host.archive).toHaveBeenCalledTimes(1)
  })

  for (const path of ['cancel', 'idle']) {
    it.each(['throws', 'does not archive'])('%s on ' + path + ' leaves a visible, retryable session', async failure => {
      const { host } = workerHost()
      const { db, workers, sweep, cleanup } = setup(host)
      const id = await workers.open('empty')
      host.archive.mockImplementationOnce(async () => { if (failure === 'throws') throw Error('busy') })
      if (path === 'idle') await sweep()
      else await workers.releaseUnused(id)
      expect(host.archive).toHaveBeenCalledTimes(1)
      expect.soft(workers.list()).toMatchObject([{ sessionId: id, state: 'active' }])
      expect.soft(db.worker(scope, id)?.state).toBe('active')
      const [a, b] = await Promise.all([cleanup(), cleanup()])
      expect(a.archived + b.archived).toBe(1)
      expect(host.archive).toHaveBeenCalledTimes(2)
      expect(db.worker(scope, id)?.state).toBe('released')
      expect((await cleanup()).archived).toBe(0)
    })
  }

  it.each(['owner spoke', 'pending input', 'used again', 'reserved', 'manual takeover', 'unconfirmed archive'])('during sidebar setup: %s', async event => {
    const attach = Promise.withResolvers<void>(), started = Promise.withResolvers<void>()
    const archiveSession = vi.fn(async () => {}), dispose = vi.fn(async () => {})
    const registry = {
      list: () => [{ sessionIds: ['main'], attachSession() { started.resolve(); return attach.promise } }],
      archiveSession, archivedSessionIds: [] as string[],
    }
    const session = { id: 'worker', header: { cwd: '/project' } }
    const agent = { session }
    const services: Record<string, unknown> = {
      workspaceRegistry: registry,
      agents: { create: async () => ({ agent, dispose }), get: () => agent },
      sessions: { get: () => session }, sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    }
    const host = dshWorkerHost({ get: (key: string) => services[key] } as unknown as Context)
    const messages: string[] = []
    host.userMessageIds = async () => messages
    const { workers, sweep, cleanup } = setup(host)
    const id = await workers.open('task')
    await started.promise
    const task = event === 'owner spoke' ? workers.releaseUnused(id) : event === 'manual takeover' ? cleanup() : sweep()
    await settle()
    expect(archiveSession).not.toHaveBeenCalled()
    if (event === 'owner spoke' || event === 'manual takeover') messages.push('owner-message')
    if (event === 'pending input') host.pendingInput = () => true
    if (event === 'used again') workers.touch(id)
    if (event === 'reserved') workers.reserve(id)
    attach.resolve()
    await task
    await settle()
    if (event === 'unconfirmed archive') {
      expect(archiveSession).toHaveBeenCalledTimes(1)
      expect(dispose).not.toHaveBeenCalled()
      expect(workers.state(id)).toBe('active')
      archiveSession.mockImplementationOnce(async () => { registry.archivedSessionIds.push(id) })
      expect((await cleanup()).archived).toBe(1)
      expect(dispose).toHaveBeenCalledTimes(1)
      return
    }
    expect(archiveSession).not.toHaveBeenCalled()
    expect(dispose).not.toHaveBeenCalled()
    expect(workers.state(id)).not.toBe('released')
  })
})
