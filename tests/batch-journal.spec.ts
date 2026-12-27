import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { assert, expect, it, onTestFinished, vi } from 'vitest'
import { parseView } from '../src/client/remote.ts'
import { createDesktopHost } from '../src/desktop.ts'
import { JobStore } from '../src/store.ts'

const main = 'main-078', scope = 'live:' + main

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

it('同批只解除面板列出的首笔，手填的下一笔仍待核实，另一会话写库失败如实回报', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-batch-journal-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const file = join(dir, 'jobs.sqlite')
  const db = new JobStore(file)
  onTestFinished(() => db.close())

  function interrupted(sessionId: string, requestId: string) {
    const { id } = db.create(scope, requestId, 'fixture').job
    db.transition(scope, id, ['queued'], 'running', { sessionId })
    db.append(scope, id, 'progress', { status: 'started' }, true)
    db.transition(scope, id, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' })
    return id
  }
  const worker = 'worker-two', other = 'worker-write'
  db.addWorker(scope, worker, Date.now())
  db.addWorker(scope, other, Date.now())
  const first = interrupted(worker, 'first')
  const second = interrupted(worker, 'second')
  const broken = interrupted(other, 'write-fails')

  const ctx = {
    get: (name: string) => name === 'connection' ? { allowsRemoteAuthorities: false } : undefined,
    sessions: { get: () => undefined }, on: () => () => {}, effect() {}, logger: { warn() {} },
  } as unknown as Context
  const run = vi.fn(async () => { throw Error('NO_SEND_EXPECTED') })
  const desktop = createDesktopHost(ctx, {
    live: true, scope: 'live:', route: async () => ({}), snapshot: async () => undefined,
    agent: {
      run, inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
    },
  }, db, Date.now, ':memory:', {
    listenDevice: async ({ onPair }) => {
      await onPair({ id: 'peer', code: '' })
      return { disconnect() {}, async close() {} }
    },
  })
  onTestFinished(() => desktop.close())
  await desktop.restored
  const before = parseView(await desktop.control(main, { kind: 'read' }), main)
  assert(typeof before.reviewBatch === 'string' && before.reviewBatch.length > 0)
  expect(before.jobs.filter(job => job.needsReview).map(job => job.id).sort()).toEqual([first, broken].sort())
  expect(db.listOpen(scope).map(job => job.id)).toEqual([first, second, broken])

  // 只让另一会话的确认写入失败，走真实的 SQLite 异常和事务回滚。
  const sql = new DatabaseSync(file)
  try {
    sql.exec(`CREATE TRIGGER fail_one_review BEFORE INSERT ON reviewed_jobs
      WHEN (SELECT request_id FROM jobs WHERE n = NEW.job) = 'write-fails'
      BEGIN SELECT RAISE(ABORT, 'REVIEW_WRITE_FAILED'); END;`)
  } finally {
    sql.close()
  }
  const acknowledge = vi.spyOn(db, 'acknowledge')
  // 先遇到写失败，再按登记顺序请求同一会话的两笔。首笔解除后第二笔才轮到核实。
  const reply = await desktop.control(main, {
    kind: 'reconcile-batch', binding: before.reviewBatch, ids: [broken, first, second],
  })

  expect(db.isReviewed(scope, first)).toBe(true)
  expect(db.isReviewed(scope, second)).toBe(false)
  expect(db.isReviewed(scope, broken)).toBe(false)
  expect(db.pendingReviews(scope)).toEqual(new Map([[worker, second], [other, broken]]))
  expect(acknowledge.mock.results).toContainEqual({
    type: 'throw', value: expect.objectContaining({ message: expect.stringContaining('REVIEW_WRITE_FAILED') }),
  })
  expect(run).not.toHaveBeenCalled()
  const after = parseView(reply, main)
  expect(after.reviewResults).toEqual([
    { id: broken, state: 'failed' }, { id: first, state: 'released' }, { id: second, state: 'held' },
  ])
  expect(after.jobs.filter(job => job.needsReview).map(job => job.id).sort()).toEqual([second, broken].sort())
})
