import type { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { parseView } from '../src/client/remote.ts'
import { createDesktopHost } from '../src/desktop.ts'
import { JobStore } from '../src/store.ts'
import { beginTask, endTask, resetTrees, treeOf, type TreeHost } from '../src/task-tree.ts'

const main = 'main-078', scope = 'live:' + main

// 同 review-busy-worker，保留真实宿主和账本，授权、监听和工作会话只在内存中。
vi.mock('../src/desktop-remote.ts', () => ({ registerRemote() {} }))
vi.mock('../src/device-maintenance.ts', () => ({ buildRememberedT3Config: () => ({ snippet: '' }) }))
vi.mock('../src/remembered-device.ts', async original => {
  const real = await original<typeof import('../src/remembered-device.ts')>()
  return { ...real, loadDevice: () => real.createDeviceRecord(main, true),
    stillEnrolled: () => true, deviceStateTag: () => 'fixture' }
})
vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(), watch: () => ({ on() {}, close() {} }),
}))
afterEach(resetTrees)

function parkedChild(parentSession: string) {
  const child = { session: { id: 'child-078' }, status: 'idle' }
  const live: typeof child[] = []
  const host: TreeHost = {
    agents: { list: () => live as unknown as ReturnType<TreeHost['agents']['list']> },
    header: id => id === child.session.id ? { origin: 'subagent', parentSession } : undefined,
  }
  const task = beginTask(parentSession, 'device', host)
  live.push(child)
  expect(treeOf(host, child.session.id)).toBe(task)
  endTask(task)
  return child
}

it('批量确认时跳过刚变忙和后台仍在工作的两笔，只解除安全的一笔，原结果仍不明且不重派', async () => {
  const db = new JobStore(':memory:')
  function interrupted(sessionId: string) {
    db.addWorker(scope, sessionId, Date.now())
    const { id } = db.create(scope, 'request-' + sessionId, 'fixture').job
    db.transition(scope, id, ['queued'], 'running', { sessionId })
    db.append(scope, id, 'progress', { status: 'started' }, true)
    db.transition(scope, id, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' })
    return id
  }
  const safe = interrupted('worker-safe')
  const busy = interrupted('worker-busy')
  const background = interrupted('worker-background')
  const ids = [busy, background, safe]
  const original = db.list(scope)
  const acknowledge = vi.spyOn(db, 'acknowledge')
  const run = vi.fn(async () => { throw Error('NO_SEND_EXPECTED') })
  let busySession: string | undefined
  const ctx = {
    get: (name: string) => name === 'connection' ? { allowsRemoteAuthorities: false } : undefined,
    sessions: { get: () => undefined }, on: () => () => {}, effect() {}, logger: { warn() {} },
  } as unknown as Context
  const desktop = createDesktopHost(ctx, {
    live: true, scope: 'live:', route: async () => ({}), snapshot: async () => undefined,
    agent: {
      run,
      inspect: session => ({
        available: session !== busySession, busy: session === busySession,
        provider: 'smart-flash-live', model: 'flash-1214',
        ...(session === busySession ? { reason: 'busy' } : {}),
      }),
    },
  }, db, Date.now, ':memory:', {
    listenDevice: async ({ onPair }) => {
      await onPair({ id: 'peer', code: '' })
      return { disconnect() {}, async close() {} }
    },
  })
  try {
    await desktop.restored
    const child = parkedChild('worker-background')
    const before = parseView(await desktop.control(main, { kind: 'read' }), main)
    expect(before.reviewBatch).toEqual(expect.any(String))
    expect(before.jobs.filter(j => j.needsReview && !j.backgroundActive).map(j => j.id).sort())
      .toEqual([...ids].sort())

    // 打开名单后才变忙。后台子任务恢复工作时，它的父会话仍空闲。
    busySession = 'worker-busy'
    child.status = 'running'
    const view = parseView(await desktop.control(main, {
      kind: 'reconcile-batch', binding: before.reviewBatch, ids,
    }), main)
    expect(view.reviewResults).toEqual([
      { id: busy, state: 'held' }, { id: background, state: 'held' }, { id: safe, state: 'released' },
    ])
    expect(acknowledge.mock.calls).toEqual([[scope, safe]])
    expect(db.pendingReviews(scope)).toEqual(new Map([['worker-busy', busy], ['worker-background', background]]))
    expect(view.jobs.find(j => j.id === busy)).toMatchObject({ state: 'uncertain', needsReview: true })
    expect(view.jobs.find(j => j.id === background)).toMatchObject({
      state: 'uncertain', needsReview: true, backgroundActive: true,
    })
    expect(view.jobs.find(j => j.id === safe)).toMatchObject({ state: 'uncertain', needsReview: false, reviewed: true })
    expect(db.list(scope)).toStrictEqual(original)
    expect(run).not.toHaveBeenCalled()
  } finally {
    await desktop.close()
    db.close()
  }
})
