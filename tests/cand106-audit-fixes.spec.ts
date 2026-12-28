import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { connectLocal, listenLocal, type ListenLocalOptions } from '../src/local-link.ts'
import { enrollDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import {
  beginTask, completedOf, endTask, resetTrees, stepOf, STOP_WINDOW_MS, stopTree, taskGuard, treeOf, type TreeHost,
} from '../src/task-tree.ts'
import { dshWorkerHost, Workers, WORKER_IDLE_MS, type WorkerHost } from '../src/workers.ts'
import { createDesktopFixture } from './desktop-fixture.ts'
import { closeAll, journal, settle } from './suites/tasks/kit.ts'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close() }
  finally { vi.useRealTimers(); vi.restoreAllMocks(); resetTrees(); await closeAll() }
})

const agent: DesktopPort['agent'] = {
  inspect: () => ({ available: true, busy: false, provider: 'fixture', model: 'fixture' }),
  run: async () => { throw Error('no model call expected') },
}
const workerHost = (): WorkerHost => ({
  create: async () => 'worker', modeOf: () => 'read-only', setMode() {}, cwdOf: () => '/work',
  userMessageIds: async () => [], archive: vi.fn(async () => {}),
})

async function desktop(worker: WorkerHost) {
  const f = await createDesktopFixture(async () => {})
  const file = journal(), dir = dirname(file), db = new JobStore(file, { busyTimeoutMs: 0 })
  cleanup.push(() => db.close(), () => f.close())
  const main = f.sessionId, scope = 'live:' + main
  enrollDevice(dir, main, true)
  const factory = vi.fn(() => worker)
  const port: DesktopPort = {
    agent: { ...agent }, scope: 'live:', live: true, workerHost: factory,
    route: async () => ({}), snapshot: async () => undefined,
  }
  async function start() {
    let bridge!: ReturnType<typeof createDesktopHost>, link!: ListenLocalOptions
    await f.host.plugin({
      inject: ['llm', 'agents', 'sessions', 'typert', 'typertGateway', 'connection'],
      apply(ctx) {
        bridge = createDesktopHost(ctx, port, db, Date.now, dir, {
          listenDevice: async options => { link = options; return { disconnect() {}, async close() {} } },
        })
      },
    })
    cleanup.push(() => bridge.close())
    return { bridge, link }
  }
  return { file, main, scope, db, start, factory, port }
}

it('a parked restore releases its scope without starting Workers or overwriting the next owner', async () => {
  const worker = workerHost()
  worker.modeOf = id => id === 'worker' ? 'workspace-write' : 'read-only'
  worker.setMode = vi.fn()
  const { file, scope, db, start, factory } = await desktop(worker)
  db.addWorker(scope, 'worker', 1)
  db.setWorkerGiven(scope, 'worker', 'workspace-write')
  const { job } = db.create(scope, 'queued-before-restart', 'fp')
  const other = new JobStore(file), writer = new DatabaseSync(file)
  cleanup.push(() => other.close(), () => writer.close())
  const read = vi.spyOn(db, 'workers')
  const writes = [vi.spyOn(db, 'setWorkerGiven'), vi.spyOn(db, 'touchWorker'), vi.spyOn(db, 'setWorkerState')]
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  writer.exec('BEGIN IMMEDIATE')
  const { bridge, link } = await start()
  await expect(bridge.restored).rejects.toThrow('JOURNAL_BUSY')
  const release = other.claimScope(scope)
  try {
    await vi.advanceTimersByTimeAsync(10_500)
    writer.exec('ROLLBACK')
    other.setWorkerGiven(scope, 'worker', 'read-only')
    other.touchWorker(scope, 'worker', 999)
    other.setWorkerState(scope, 'worker', 'owner')
    await vi.advanceTimersByTimeAsync(10_500)
    expect(factory).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(worker.setMode).not.toHaveBeenCalled()
    expect(worker.archive).not.toHaveBeenCalled()
    for (const write of writes) expect(write).not.toHaveBeenCalled()
  } finally { release() }
  expect(await link.onPair({ id: 'peer', code: '' })).toBe(true)
  await expect(link.handle('peer', { kind: 'status', id: job.id })).resolves.toMatchObject({ state: 'cancelled' })
  expect(read).toHaveBeenCalledTimes(1)
  expect(other.workerGiven(scope, 'worker')).toBe('read-only')
  expect(other.worker(scope, 'worker')).toMatchObject({ state: 'owner', lastUsedAt: 999 })
  expect(() => other.claimScope(scope)).toThrow('ALREADY_ENABLED')
})

function forest(root: string) {
  const cancel = vi.fn()
  const child = { session: { id: root + '-child' }, status: 'idle', cancel }
  const online: typeof child[] = []
  const header = vi.fn((id: string) => id === child.session.id && online.length ? { origin: 'subagent', parentSession: root } : undefined)
  const host: TreeHost = { header, agents: { list: () => online as unknown as ReturnType<TreeHost['agents']['list']> } }
  return { host, header, cancel, child, online }
}

it('narrowing checks children born while the previous worker was waiting on setMode', async () => {
  const worker = workerHost()
  const { db, scope, main, start } = await desktop(worker)
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const modes = new Map([[main, 'read-only']])
  for (const [i, id] of ['first', 'second'].entries()) {
    db.addWorker(scope, id, i + 1)
    db.setWorkerGiven(scope, id, 'workspace-write')
    modes.set(id, 'workspace-write')
  }
  worker.modeOf = id => modes.get(id)
  worker.setMode = async (id, mode) => {
    if (id === 'first') { entered.resolve(); await resume.promise }
    modes.set(id, mode)
  }
  const { host, online, child, cancel } = forest('second')
  const tree = beginTask('second', 'device', host)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const { bridge } = await start()
  await bridge.restored
  vi.advanceTimersByTime(500)
  await entered.promise
  online.push(child)
  resume.resolve()
  await settle()
  expect(modes.get('second')).toBe('read-only')
  expect(tree.stopped).toBe(true)
  expect(cancel).toHaveBeenCalled()
})

it('before a completion arrives an offline child cannot be evicted by 257 more turns', () => {
  const { host, online, child } = forest('root')
  const tree = beginTask('root', 'device', host)
  online.push(child)
  endTask(tree)
  online.length = 0
  stopTree(tree)
  for (let i = 0; i < 257; i++) endTask(beginTask('root', 'device', host))
  expect(completedOf(host, 'root', { session: child.session.id, settled: true })).toBe(tree)
})

it('a retired child resumes via a lazy lookup and re-enters the guard', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { host, header, online, child } = forest('root')
  const id = child.session.id, tree = beginTask('root', 'device', host)
  online.push(child)
  expect(treeOf(host, id)).toBe(tree)
  endTask(tree)
  online.length = 0
  expect(taskGuard().roots.has('root')).toBe(true)
  const writer = { session: id, settled: true }
  expect(completedOf(host, 'root', writer)).toBe(tree)
  vi.setSystemTime(Date.now() + STOP_WINDOW_MS + 1)
  expect(taskGuard().roots.has('root')).toBe(false)
  online.push(child)
  header.mockClear()
  expect(treeOf(host, id)).toBe(tree)
  expect(treeOf(host, id)).toBe(tree)
  expect(header).toHaveBeenCalledTimes(1)
  expect(taskGuard().roots.has('root')).toBe(true)
  stopTree(tree)
  expect(stepOf(host, 'root', 300, 1, [writer])).toBe(tree)
  expect(tree.follow.has(300)).toBe(false)
})

function pool(host: WorkerHost, signal?: AbortSignal, now = Date.now) {
  const db = new JobStore(':memory:'), scope = 'live:main'
  const workers = new Workers({ db, scope, main: 'main', agent, host, signal, now })
  cleanup.push(() => db.close(), () => workers.dispose())
  return { db, scope, workers }
}

it.each(['registered', 'returned', 'replaced', 'owner spoke'] as const)('withdrawal reclaims only the original empty handle (%s)', async scenario => {
  const controller = new AbortController(), task = new AbortController()
  const worker = workerHost()
  let combined: AbortSignal | undefined
  worker.create = async input => { combined = input.signal; return 'worker' }
  worker.ownsCreation = () => scenario !== 'replaced'
  worker.userMessageIds = async () => scenario === 'owner spoke' ? ['owner'] : []
  const { db, workers, scope } = pool(worker, controller.signal)
  const write = vi.spyOn(db, 'setWorkerState')
  if (scenario === 'registered') {
    const add = db.addWorker.bind(db)
    vi.spyOn(db, 'addWorker').mockImplementationOnce((...args) => { add(...args); controller.abort() })
    await expect(workers.open('job', undefined, task.signal)).rejects.toThrow('WORKER_UNAVAILABLE')
  } else {
    const id = await workers.open('job', undefined, task.signal)
    controller.abort()
    workers.dispose()
    await workers.releaseUnused(id)
  }
  expect(combined?.aborted).toBe(true)
  expect(worker.archive).toHaveBeenCalledTimes(scenario === 'registered' || scenario === 'returned' ? 1 : 0)
  expect(write).not.toHaveBeenCalled()
  expect(db.worker(scope, 'worker')?.state).toBe('active')
})

it('manual cleanup samples a fresh log cursor after loading a previously unreadable session', async () => {
  const host = workerHost(), log = { seq: 1 }
  let loaded = false
  host.logCursor = () => loaded ? { log, seq: log.seq } : undefined
  host.load = async () => { loaded = true }
  host.userMessageIds = async () => {
    if (!loaded) return undefined
    log.seq++
    return []
  }
  const { workers } = pool(host)
  const id = await workers.open('job')
  const report = await workers.cleanup(() => undefined, () => 0)
  expect(report.skipped.running).toBe(1)
  expect(host.archive).not.toHaveBeenCalled()
  expect(workers.state(id)).toBe('active')
})

it('a broken cold session retries after 10 s, then cools down for 1 min and 10 min', async () => {
  let now = 1
  const host = workerHost()
  host.live = () => false
  host.load = vi.fn(async () => { throw Error('unreadable') })
  const { workers } = pool(host, undefined, () => now)
  await workers.open('job')
  for (const [elapsed, attempts] of [[WORKER_IDLE_MS, 1], [10_000, 2], [10_000, 2], [50_000, 3], [590_000, 3], [10_000, 4]]) {
    now += elapsed
    await workers.sweep(() => false)
    expect(host.load).toHaveBeenCalledTimes(attempts)
  }
  expect(host.archive).not.toHaveBeenCalled()
})

it.each([false, true])('maxPeers alone scales pending handshakes only for a device key (%s)', async remembered => {
  const name = 'hb-limit-' + randomBytes(6).toString('hex')
  const deviceKey = remembered ? randomBytes(32) : undefined
  const hold = Promise.withResolvers<boolean>()
  let entered = 0
  const server = await listenLocal({
    name, deviceKey, handle: async () => 'ok',
    onPair: async () => ++entered <= 4 ? hold.promise : true,
  }, { maxPeers: 16 })
  const connect = () => connectLocal({ name, deviceKey, onCode: () => {}, timeoutMs: 4000 })
  const waiting = Array.from({ length: 4 }, () => connect().catch(() => undefined))
  try {
    await vi.waitFor(() => expect(entered).toBe(4), { timeout: 3000 })
    if (remembered) await (await connect()).close()
    else await expect(connect()).rejects.toMatchObject({ code: 'E_LINK_BUSY' })
    expect(entered).toBe(remembered ? 5 : 4)
  } finally {
    hold.resolve(false)
    await Promise.all(waiting)
    await server.close()
  }
})

it('a stale disposed event cannot remove a replacement handle or skip a pending decoration', async () => {
  const created = { session: { id: 'worker' } }
  const dispose = vi.fn(async () => {})
  const attach = Promise.withResolvers<void>(), starting = Promise.withResolvers<void>()
  const archived: string[] = []
  const registry = {
    list: () => [{ sessionIds: ['main'], attachSession() { starting.resolve(); return attach.promise } }],
    archivedSessionIds: archived,
    archiveSession: async (id: string) => { archived.push(id) },
  }
  const services: Record<string, unknown> = {
    agents: { get: () => created, create: async () => ({ agent: created, dispose }) },
    workspaceRegistry: registry,
  }
  let disposed!: (event: unknown) => void
  const host = dshWorkerHost({
    get: (key: string) => services[key],
    on: (_: string, fn: typeof disposed) => { disposed = fn; return () => {} },
  } as never)
  cleanup.push(() => host.close())
  const id = await host.create({ like: 'main', cwd: '/work', title: 'title', provider: 'fixture', model: 'fixture' })
  host.decorate!(id, { like: 'main', title: 'title' })
  await starting.promise
  disposed({ agent: { session: { id } } })
  expect(host.ownsCreation!(id)).toBe(true)
  const pending = host.archive!(id)
  await settle()
  expect(archived).toEqual([])
  attach.resolve()
  await pending
  expect(archived).toEqual([id])
  expect(dispose).toHaveBeenCalledTimes(1)
})

it('manual cleanup counts a takeover found by a concurrent idle sweep', async () => {
  const host = workerHost(), read = Promise.withResolvers<string[]>()
  let now = 1
  host.userMessageIds = async () => read.promise
  const { workers } = pool(host, undefined, () => now)
  await workers.open('job')
  now += WORKER_IDLE_MS
  const sweep = workers.sweep(() => false)
  const manual = workers.cleanup(() => undefined, () => 0)
  read.resolve(['user'])
  await sweep
  expect((await manual).skipped.owner).toBe(1)
  expect(host.archive).not.toHaveBeenCalled()
})

it('an old setMode and a queued touch cannot write after disposal and scope handover', async () => {
  const file = journal(), scope = 'live:main', db = new JobStore(file)
  const writer = new DatabaseSync(file)
  cleanup.push(() => db.close(), () => writer.close())
  const release = db.claimScope(scope)
  db.addWorker(scope, 'worker', 1)
  db.setWorkerGiven(scope, 'worker', 'workspace-write')
  const host = workerHost(), resume = Promise.withResolvers<void>()
  let mode = 'workspace-write'
  host.modeOf = id => id === 'main' ? 'read-only' : mode
  host.setMode = async (_, next) => { await resume.promise; mode = next }
  const workers = new Workers({ db, scope, main: 'main', host, agent })
  const pending = workers.narrow()
  writer.exec('BEGIN IMMEDIATE')
  workers.touch('worker')
  workers.dispose()
  release()
  writer.exec('ROLLBACK')
  const next = db.claimScope(scope)
  try {
    db.setWorkerState(scope, 'worker', 'owner')
    db.touchWorker(scope, 'worker', 321)
    const writes = [vi.spyOn(db, 'touchWorker'), vi.spyOn(db, 'setWorkerGiven'), vi.spyOn(db, 'setWorkerState')]
    resume.resolve()
    await pending
    workers.touch('worker')
    workers.takenOver('worker')
    await new Promise(resolve => setTimeout(resolve, 80))
    for (const write of writes) expect(write).not.toHaveBeenCalled()
    expect(db.worker(scope, 'worker')).toMatchObject({ state: 'owner', lastUsedAt: 321 })
    expect(db.workerGiven(scope, 'worker')).toBe('workspace-write')
  } finally { next() }
})

it('two history readers discard a replaced session, even when the new log has the same sequence', async () => {
  const deferred = Promise.withResolvers<unknown[]>()
  let session = { seq: 1, readEvents: () => deferred.promise }
  const agents = { get: () => ({ session }) }
  const host = dshWorkerHost({ get: () => agents } as never)
  cleanup.push(() => host.close())
  const first = host.userMessageIds!('worker'), second = host.userMessageIds!('worker')
  session = { seq: 1, readEvents: async () => [{ seq: 0, type: 'user/message', data: { source: { kind: 'user' }, id: 'owner' } }] }
  deferred.resolve([{ seq: 0, type: 'system' }])
  expect(await Promise.all([first, second])).toEqual([undefined, undefined])
  expect(await host.userMessageIds!('worker')).toHaveLength(1)
  session = { seq: 2, readEvents: async () => [{ seq: 1, type: 'system' }] }
  expect(await host.userMessageIds!('worker')).toBeUndefined()
})

it('late completion of a previously disabled worker does not take over the replacement binding', async () => {
  const { db, scope, main, port, start } = await desktop(workerHost())
  const seed = db.create(scope, 'seed', 'seed').job
  db.start(scope, seed.id, main)
  db.transition(scope, seed.id, ['running'], 'completed', { result: 'ok' })
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  port.agent.run = async () => {
    started.resolve()
    await resume.promise
    return { stopReason: 'error', code: 'OWNER_JOINED', text: '' }
  }
  const { bridge, link } = await start()
  await bridge.restored
  expect(await link.onPair({ id: 'peer', code: '' })).toBe(true)
  await link.handle('peer', { kind: 'submit', requestId: 'late-result', text: 'test', sessionId: 'new' })
  await started.promise
  await bridge.control(main, { kind: 'disable' })
  const enabled = await bridge.control(main, { kind: 'enable', alias: 'reopened' })
  await bridge.control(main, { kind: 'remember', allowSend: true, version: enabled.rememberVersion })
  const before = db.worker(scope, 'worker')
  expect(before?.state).toBe('active')
  const write = vi.spyOn(db, 'setWorkerState'), touch = vi.spyOn(db, 'touchWorker')
  resume.resolve()
  await settle()
  expect(write).not.toHaveBeenCalled()
  expect(touch).not.toHaveBeenCalled()
  expect(db.worker(scope, 'worker')).toEqual(before)
})
