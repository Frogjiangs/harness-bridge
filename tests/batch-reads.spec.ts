import type { Context } from '@deepseek-ai/cordis'
import { afterEach, assert, expect, it, vi } from 'vitest'
import { parseView } from '../src/client/remote.ts'
import { createDesktopHost } from '../src/desktop.ts'
import { createLiveDesktopPort, LIVE_SCOPE } from '../src/live-desktop.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../src/live-service.ts'
import { JobStore } from '../src/store.ts'
import { Workers, WORKER_IDLE_MS } from '../src/workers.ts'

// Keep the device file, listener and desktop services in memory. The host, runner,
// worker retirement and SQLite journal all take their normal paths.
const main = vi.hoisted(() => 's-main')
vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(),
  readFileSync: () => JSON.stringify({ format: 1, id: '1'.repeat(32), sessionId: main,
    key: Buffer.alloc(32).toString('base64url'), write: true }),
  lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true, nlink: 1, mode: 0o600 }),
  watch: () => ({ on() {}, close() {} }),
}))
vi.mock('../src/desktop-remote.ts', () => ({ registerRemote() {} }))
vi.mock('../src/device-maintenance.ts', () => ({ buildRememberedT3Config: () => ({ snippet: '' }) }))
afterEach(() => { vi.restoreAllMocks() })

async function confirmBatch(age: number) {
  const scope = LIVE_SCOPE + main
  const now = () => 1_800_000_000_000
  const workers = Array.from({ length: 30 }, (_, i) => 'worker-' + i)
  const history: string[] = []
  const archived: string[] = []
  const sessions = new Map([main, ...workers].map(id => [id, {
    id, header: {}, seq: 0, async readEvents() { history.push(id); return [] },
  }]))
  const title = vi.fn(({ id }: { id: string }) => ({ title: 'Work ' + id }))
  const services: Record<string, unknown> = {
    sessions, sessionTitle: { get: title }, connection: { allowsRemoteAuthorities: false },
    workspaceRegistry: {
      archivedSessionIds: archived,
      async archiveSession(id: string) { archived.push(id) },
    },
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    llm: { listProviders: () => [{ id: LIVE_PROVIDER, name: 'Smart Flash' }] },
    smartFlashSubscriptions: {
      apiVersion: 1, owns: () => false, pick() {},
      project: () => ({ pick: 'auto', lines: 4, subscriptionRoutes: ['go'], meters: {}, officialBalanceServesT3: false }),
    },
    agents: {
      get: (id: string) => ({ session: sessions.get(id), status: 'idle', inbox: { nextTurn: [], nextStep: [] },
        model: { current: () => ({ provider: LIVE_PROVIDER, model: LIVE_MODEL }) } }),
      currentInitiator: () => undefined, turnBoundaryOf: () => ({ openTurnStartSeq: null }),
    },
  }
  const ctx = { ...services, get: (key: string) => services[key], on: () => () => {}, effect() {},
    logger: { warn() {} } } as unknown as Context
  const port = createLiveDesktopPort(ctx, now)
  const run = vi.spyOn(port.agent, 'run').mockRejectedValue(Error('Unexpected dispatch'))
  const db = new JobStore(':memory:')
  for (const [i, sessionId] of workers.entries()) {
    const at = now() - age - i
    db.addWorker(scope, sessionId, at)
    const { id } = db.create(scope, 'request-' + i, 'fixture', at).job
    db.transition(scope, id, ['queued'], 'running', { sessionId }, at)
    db.append(scope, id, 'progress', { status: 'started' }, true, at)
    db.transition(scope, id, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' }, at)
  }
  const desktop = createDesktopHost(ctx, port, db, now, ':memory:', {
    listenDevice: async ({ onPair }) => {
      await onPair({ id: 'peer', code: '' })
      return { disconnect() {}, async close() {} }
    },
  })
  try {
    await desktop.restored
    const initial = parseView(await desktop.control(main, { kind: 'read' }), main)
    const ids = initial.jobs.filter(job => job.needsReview).map(job => job.id)
    expect(ids).toHaveLength(workers.length)
    expect(history).toEqual([])
    expect(archived).toEqual([])
    assert('reviewBatch' in initial && typeof initial.reviewBatch === 'string', '主面板缺少批量确认绑定标记')

    // Exclude startup and the opening read. Only one action supplies the final panel.
    title.mockClear()
    const snapshot = vi.spyOn(port, 'snapshot')
    const acknowledge = vi.spyOn(db, 'acknowledge')
    const timeline = vi.spyOn(db, 'timeline')
    const events = vi.spyOn(db, 'events')
    const sweep = vi.spyOn(Workers.prototype, 'sweep')
    const view = parseView(await desktop.control(main, {
      kind: 'reconcile-batch', binding: initial.reviewBatch, ids,
    }), main)
    // A control reply can precede idle retirement. Join it without another panel read.
    await Promise.all(sweep.mock.results.map(result => result.value))

    expect(run).not.toHaveBeenCalled()
    expect(db.countJobs(scope)).toBe(workers.length)
    expect(acknowledge.mock.calls.map(([, id]) => id).sort()).toEqual([...ids].sort())
    expect(db.pendingReviews(scope).size).toBe(0)
    expect(view).toMatchObject({
      enabled: true, available: true, connected: true, route: { mode: 'auto' }, totalJobs: workers.length,
      reviewResults: expect.arrayContaining(ids.map(id => ({ id, state: 'released' }))),
    })
    expect(view).toHaveProperty('reviewResults.length', ids.length)
    expect(view.jobs).toHaveLength(20)
    for (const job of view.jobs) {
      expect(job).toMatchObject({ reviewed: true, needsReview: false, trace: { id: job.id } })
    }
    expect(snapshot).toHaveBeenCalledTimes(1)
    return { workers, history, archived, rows: view.workers,
      titles: title.mock.calls.length, timelines: timeline.mock.calls.length, events: events.mock.calls.length }
  } finally {
    await desktop.close()
    db.close()
  }
}

it('一次确认 30 个近期工作会话，只读一份面板，不重发、不读历史、不归档', async () => {
  const { workers, history, archived, rows, titles, timelines, events } = await confirmBatch(0)
  expect(rows).toHaveLength(workers.length)
  expect(rows).toEqual(expect.arrayContaining(workers.map(sessionId => expect.objectContaining({
    sessionId, state: 'idle', title: 'Work ' + sessionId,
  }))))
  expect(titles).toBeLessThanOrEqual(workers.length + 1)
  expect(timelines).toBeLessThanOrEqual(20)
  expect(events).toBeLessThanOrEqual(20)
  expect(history).toEqual([])
  expect(archived).toEqual([])
})

it('一次确认 30 个已闲置的工作会话，各查一次历史、归档一次，主会话不动', async () => {
  const { workers, history, archived } = await confirmBatch(WORKER_IDLE_MS)
  // Exact membership and multiplicity catch a missing worker replaced by the main session.
  expect(history.sort()).toEqual([...workers].sort())
  expect(archived.sort()).toEqual([...workers].sort())
})
