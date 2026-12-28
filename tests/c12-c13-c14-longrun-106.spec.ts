import { dirname } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { bridgeMessageKey } from '../src/desktop-agent.ts'
import { createLiveDesktopPort, LINES_TTL_MS } from '../src/live-desktop.ts'
import { SUBSCRIPTIONS_SERVICE } from '../src/live-service.ts'
import { listenLocal } from '../src/local-link.ts'
import { enrollDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { dshWorkerHost, Workers, WORKER_IDLE_MS, type WorkerHost } from '../src/workers.ts'
import { closeAll, journal, tick } from './suites/tasks/kit.ts'

vi.mock('../src/local-link.ts', async original => ({
  ...await original<typeof import('../src/local-link.ts')>(),
  listenLocal: vi.fn(async () => ({ disconnect() {}, async close() {} })),
}))

const main = 'main', scope = 'live:' + main
const cleanup: Array<() => unknown> = []
afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close() }
  finally { vi.useRealTimers(); vi.restoreAllMocks(); await closeAll() }
})

// Real panel actions, journal and local-link callbacks. All services are in-process stubs.
function fixture() {
  const file = journal(), dir = dirname(file), db = new JobStore(file)
  const ctx = new Context()
  cleanup.push(() => db.close(), () => ctx.fiber.dispose())
  const provide = (key: string, value: unknown) => ctx.provide(key, value)
  provide('connection', { allowsRemoteAuthorities: false })
  provide('typert', { register() {} })
  provide('typertGateway', { registerService() {}, register() {} })
  provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  const owner = new Set<string>(), archived: string[] = []
  const sent = new Map<string, string>()
  const session = (id: string) => ({ id, header: { cwd: dir }, readEvents: async () => [
    ...(sent.has(id) ? [{ type: 'user/message', data: { source: { kind: 'user' }, id, content: sent.get(id) } }] : []),
    ...(owner.has(id) ? [{ type: 'user/message', data: { source: { kind: 'user' }, id: 'human' } }] : []),
  ] })
  const handles: Array<{ id: string; dispose: () => Promise<void> }> = []
  const agents = new Map([[main, { session: session(main) }]])
  provide('sessions', { get: (id: string) => agents.get(id)?.session })
  provide('agents', {
    get: (id: string) => agents.get(id),
    async create({ sessionId: id }: { sessionId: string }) {
      const agent = { session: session(id) }
      agents.set(id, agent)
      const dispose = vi.fn(async () => {
        agents.delete(id)
        ctx.emit('agent/disposed', { agent } as never)
      })
      handles.push({ id, dispose })
      return { agent, dispose }
    },
  })
  provide('workspaceRegistry', { archivedSessionIds: archived, archiveSession: async (id: string) => { archived.push(id) } })
  const port: DesktopPort = {
    live: true, scope: 'live:', route: async () => ({}), snapshot: async () => undefined,
    agent: {
      inspect: () => ({ available: true, busy: false, provider: 'fixture', model: 'fixture' }),
      async run(id, text, _signal, emit, _guard, register) {
        register?.(bridgeMessageKey(id, text))
        sent.set(id, text)
        emit('progress', { phase: 'started' })
        return { stopReason: 'end_turn', text: 'done' }
      },
    },
  }
  const start = (now = Date.now) => {
    const host = createDesktopHost(ctx, port, db, now, dir)
    cleanup.push(() => host.close())
    return host
  }
  return { db, dir, ctx, start, owner, archived, handles, port }
}

it('C12 · 20 次停用、启用、重新记住只保留一个监听，沿用创建者句柄，接手的会话不动', async () => {
  const { db, dir, ctx, start, owner, archived, handles } = fixture()
  const listeners = () => ctx.events.dispatch('emit', ['agent/disposed']).length
  const before = listeners()
  const { job } = db.create(scope, 'seed', 'seed')
  db.start(scope, job.id, main)
  db.transition(scope, job.id, ['running'], 'completed', { result: 'done' })
  enrollDevice(dir, main, true)
  const host = start()
  await host.restored
  const link = vi.mocked(listenLocal).mock.lastCall![0]
  expect(await link.onPair({ id: 'peer', code: '' })).toBe(true)
  for (const requestId of ['idle', 'owner']) {
    const { id } = await link.handle('peer', { kind: 'submit', sessionId: 'new', requestId, text: requestId }) as { id: string }
    await expect(link.handle('peer', { kind: 'wait', id, until: 'terminal', timeoutMs: 2000 }))
      .resolves.toMatchObject({ job: { state: 'completed' } })
  }
  const [idle, taken] = handles
  owner.add(taken.id)
  const counts = [listeners() - before]
  for (let i = 0; i < 20; i++) {
    await host.control(main, { kind: 'disable' })
    const enabled = await host.control(main, { kind: 'enable', alias: 'reopened' })
    await host.control(main, { kind: 'remember', version: enabled.rememberVersion, allowSend: true })
    counts.push(listeners() - before)
  }
  expect(idle.dispose).not.toHaveBeenCalled()
  await host.control(main, { kind: 'workers-cleanup' })
  expect.soft(archived).toEqual([idle.id])
  expect.soft(idle.dispose).toHaveBeenCalledTimes(1)
  expect.soft(Math.max(...counts)).toBe(1)
  expect.soft(Math.min(...counts)).toBe(1)
  await host.close()
  expect(taken.dispose).not.toHaveBeenCalled()
  expect(listeners() - before).toBe(0)
})

it('C12 · 收到 DSH 的 { agent } 释放事件后不再使用旧句柄', async () => {
  const { ctx, dir, handles } = fixture()
  const host = dshWorkerHost(ctx)
  const id = await host.create({ cwd: dir, like: main, title: 'fixture', model: 'fixture', provider: 'fixture' })
  await handles[0].dispose()
  await host.archive!(id)
  expect(handles[0].dispose).toHaveBeenCalledTimes(1)
})

function coldBatch() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const { db, dir, start, port, archived } = fixture()
  let clock = WORKER_IDLE_MS + 100, active = 0, peak = 0
  const loaded = new Set<string>(), calls: string[] = []
  for (let i = 0; i < 64; i++) db.addWorker(scope, 'w' + i, i)
  enrollDevice(dir, main, true)
  const worker: WorkerHost = {
    create: async () => { throw Error('unexpected create') },
    modeOf: () => 'workspace-write', cwdOf: () => dir, setMode() {},
    live: id => loaded.has(id),
    async load(id) {
      calls.push(id)
      peak = Math.max(peak, ++active)
      try { await tick(); loaded.add(id) } finally { active-- }
    },
    userMessageIds: async () => [],
    archive: async id => { archived.push(id) },
  }
  port.workerHost = () => worker
  const sweep = vi.spyOn(Workers.prototype, 'sweep')
  const host = start(() => clock)
  const cycle = () => {
    clock += 10_000
    vi.advanceTimersByTime(10_000)
    return { workers: sweep.mock.contexts.at(-1) as Workers, done: sweep.mock.results.at(-1)!.value as Promise<void> }
  }
  return { db, host, worker, calls, archived, cycle, peak: () => peak }
}

it('C13 · 面板关闭，重启后的 64 个过期冷会话只推进一次 10 秒定时器，逐项让出事件循环', async () => {
  const { host, calls, archived, cycle, peak, worker } = coldBatch()
  await host.restored
  const load = worker.load!
  let yielded = false, yieldedBeforeSecond = false
  worker.load = async id => {
    if (id === 'w1') yieldedBeforeSecond = yielded
    await load(id)
    if (id === 'w0') setImmediate(() => { yielded = true })
  }
  const { done } = cycle()
  await done
  expect(calls).toHaveLength(64)
  expect(yieldedBeforeSecond).toBe(true)
  expect(peak()).toBe(1)
  expect(archived).toEqual(calls)
})

it('C13 · 中途续派、用户接手、待核实三笔保留，临时加载或读历史失败的下个周期再试', async () => {
  const { db, host, calls, archived, cycle, worker, peak } = coldBatch()
  await host.restored
  const load = worker.load!
  worker.load = async id => {
    if (id === 'w3') { worker.load = load; throw Error('offline') }
    await load(id)
  }
  let reads = 0
  worker.userMessageIds = async id => id === 'w4' && ++reads === 1 ? undefined : []
  const { workers, done } = cycle()
  await Promise.resolve()
  expect(calls).toEqual(['w0'])
  workers.touch('w0')
  workers.takenOver('w1')
  const { job } = db.create(scope, 'review', 'review')
  db.start(scope, job.id, 'w2')
  db.transition(scope, job.id, ['running'], 'uncertain', { error: 'HOST_RESTARTED' })
  await done
  expect(archived).toHaveLength(59)
  expect(calls).not.toContain('w1')
  expect(calls).not.toContain('w2')
  expect(reads).toBe(1)
  await cycle().done
  expect(peak()).toBe(1)
  expect(archived.sort()).toEqual(Array.from({ length: 61 }, (_, i) => 'w' + (i + 3)).sort())
  expect(reads).toBe(2)
})

it('C13 · 首次冷加载期间关闭绑定，停止本轮且不再启动下一项', async () => {
  const { host, calls, archived, cycle } = coldBatch()
  await host.restored
  const { done } = cycle()
  await Promise.resolve()
  expect(calls).toEqual(['w0'])
  await host.control(main, { kind: 'disable' })
  await done
  expect(calls).toEqual(['w0'])
  expect(archived).toEqual([])
})

it.each([true, false])('C14 · 只有手动配对，同版本热重载后首个 health 读到新服务，同服务合并投影（有版本号 %s）', async versioned => {
  const { ctx, start, port } = fixture()
  let clock = 10_000
  const install = async (lines: number) => {
    const project = vi.fn(() => ({ pick: 'auto', meters: {}, lines, availableLines: lines }))
    const fiber = ctx.plugin({
      name: 'flash-' + lines,
      apply(c: Context) {
        c.provide(SUBSCRIPTIONS_SERVICE as never, {
          apiVersion: 1, owns: () => false, pick() {}, project,
          ...(versioned ? { linesVersion: () => 1 } : {}),
        } as never)
      },
    })
    await fiber
    return { project, stop: () => fiber.dispose() }
  }
  const first = await install(2)
  const live = createLiveDesktopPort(ctx, () => clock)
  port.availableLines = live.availableLines
  port.flashTotal = live.flashTotal
  port.onCapacity = vi.fn(live.onCapacity!)
  const host = start(() => clock)
  await host.control(main, { kind: 'enable', alias: 'manual' })
  const link = vi.mocked(listenLocal).mock.lastCall![0]
  const paired = link.onPair({ id: 'peer', code: '123456' })
  await host.control(main, { kind: 'pair', id: 'peer', accept: true, allowSend: false })
  expect(await paired).toBe(true)
  const health = () => link.handle('peer', { kind: 'health' })
  await expect(health()).resolves.toMatchObject({ availableLines: 2 })
  expect(port.flashTotal!(main)).toBe(2)
  expect(first.project).toHaveBeenCalledTimes(1)
  await first.stop()
  clock += 500
  const next = await install(7)
  const replies = await Promise.all([health(), health(), health()])
  expect(replies[0]).toMatchObject({ availableLines: 7 })
  expect(port.flashTotal!(main)).toBe(7)
  expect(port.onCapacity).not.toHaveBeenCalled()
  expect(next.project).toHaveBeenCalledTimes(1)
  clock += LINES_TTL_MS
  await health()
  expect(next.project).toHaveBeenCalledTimes(2)
})
