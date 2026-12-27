import type { Context } from '@deepseek-ai/cordis'
import { assert, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/desktop.ts'
import { JobStore } from '../src/store.ts'

const main = vi.hoisted(() => 'main-082')
const scope = 'live:' + main
const ordinary = 'ordinary-082', workerA = 'worker-a-082', workerB = 'worker-b-082'

vi.mock('../src/desktop-remote.ts', () => ({ registerRemote() {} }))
vi.mock('../src/device-maintenance.ts', () => ({ buildRememberedT3Config: () => ({ snippet: '' }) }))
vi.mock('../src/remembered-device.ts', async original => {
  const real = await original<typeof import('../src/remembered-device.ts')>()
  const device = real.createDeviceRecord(main, true)
  return { ...real, loadDevice: () => device, stillEnrolled: () => true, deviceStateTag: () => 'fixture' }
})
vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(), watch: () => ({ on() {}, close() {} }),
}))

function journal() {
  const db = new JobStore(':memory:')
  onTestFinished(() => db.close())
  for (const worker of [workerA, workerB]) db.addWorker(scope, worker, Date.now())
  function hold(sessionId: string, requestId: string, ownerScope = scope) {
    const { id } = db.create(ownerScope, requestId, 'fixture').job
    db.transition(ownerScope, id, ['queued'], 'running', { sessionId })
    db.transition(ownerScope, id, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' })
    return id
  }
  function stopping(sessionId: string, requestId: string, ownerScope = scope) {
    const { id } = db.create(ownerScope, requestId, 'fixture').job
    db.transition(ownerScope, id, ['queued'], 'running', { sessionId })
    db.transition(ownerScope, id, ['running'], 'cancelling')
    return id
  }
  return { db, hold, stopping }
}

async function openHost(db: JobStore) {
  const ctx = {
    get: (key: string) => key === 'connection' ? { allowsRemoteAuthorities: false } : undefined,
    sessions: { get: () => undefined }, on: () => () => {}, effect() {}, logger: { warn() {} },
  } as unknown as Context
  const host = createDesktopHost(ctx, {
    live: true, scope: 'live:', route: async () => ({}), snapshot: async () => undefined,
    agent: {
      inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
      async run() { throw Error('核实不应派发任务') },
    },
  }, db, Date.now, ':memory:', {
    listenDevice: async () => ({ disconnect() {}, async close() {} }),
  })
  onTestFinished(() => host.close())
  await host.restored

  async function checkCount(...expected: string[]) {
    // 普通会话先打开，不能依赖主面板先刷新一次。
    const other = await host.control(ordinary, { kind: 'read' })
    expect(other.remember?.grant).toMatchObject({ sessionId: main, isCurrentSession: false })
    const panel = await host.control(main, { kind: 'read' })
    const visible = panel.jobs.filter(job => job.needsReview).map(job => job.id)
    expect(visible.sort()).toEqual(expected.sort())
    if (visible.length) expect(other.remember?.grant).toHaveProperty('pendingReviewCount', visible.length)
    else expect(other.remember?.grant).not.toHaveProperty('pendingReviewCount')
    assert(typeof panel.reviewBatch === 'string')
    return panel.reviewBatch
  }
  async function confirm(binding: string, ...ids: string[]) {
    const reply = await host.control(main, { kind: 'reconcile-batch', binding, ids })
    expect(reply.reviewResults).toEqual(ids.map(id => ({ id, state: 'released' })))
  }
  return { host, checkCount, confirm }
}

it('普通会话只统计归属本机授权的两个工作会话，批核后省略计数', async () => {
  const { db, hold } = journal()
  const a = hold(workerA, 'a'), b = hold(workerB, 'b')
  const unknown = hold('unregistered-082', 'unknown')
  const elsewhere = 'live:elsewhere-082'
  db.addWorker(elsewhere, 'foreign-082', Date.now())
  const foreign = hold('foreign-082', 'foreign', elsewhere)
  const { checkCount, confirm } = await openHost(db)
  const binding = await checkCount(a, b)
  await confirm(binding, a, b)
  await checkCount()
  expect(db.pendingReview(scope, 'unregistered-082')).toBe(unknown)
  expect(db.pendingReview(elsewhere, 'foreign-082')).toBe(foreign)
})

it('主会话和两个工作会话共三笔，批核首笔后同一工作会话的下一笔才计入', async () => {
  const { db, hold } = journal()
  const owner = hold(main, 'owner')
  const first = hold(workerA, 'first'), next = hold(workerA, 'next')
  const b = hold(workerB, 'b')
  const { checkCount, confirm } = await openHost(db)
  const binding = await checkCount(owner, first, b)
  await confirm(binding, owner, first, b)
  await checkCount(next)
})

it('主会话自身 2 笔待核实加 1 笔正在停止中时只计 1 笔，与主面板 needsReview 一致且不重复计数', async () => {
  const { db, hold, stopping } = journal()
  const first = hold(main, 'owner-first')
  const second = hold(main, 'owner-second')
  const { host, checkCount, confirm } = await openHost(db)
  // 在宿主恢复完成后写入 cancelling 任务，避免启动恢复把活跃任务转成 uncertain。
  const cancelling = stopping(main, 'owner-cancelling')

  const binding = await checkCount(first)
  const panel = await host.control(main, { kind: 'read' })
  expect(panel.jobs.find(job => job.id === first)).toMatchObject({ state: 'uncertain', needsReview: true })
  expect(panel.jobs.find(job => job.id === second)).toMatchObject({ state: 'uncertain', needsReview: false })
  expect(panel.jobs.find(job => job.id === cancelling)).toMatchObject({ state: 'cancelling', needsReview: false })

  await confirm(binding, first)
  const nextBinding = await checkCount(second)
  await confirm(nextBinding, second)
  await checkCount()

  const after = await host.control(main, { kind: 'read' })
  expect(after.jobs.find(job => job.id === cancelling)).toMatchObject({ state: 'cancelling', needsReview: false })
})
