import type { Context } from '@deepseek-ai/cordis'
import { assert, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView } from '../src/client/remote.ts'
import { createDesktopHost } from '../src/desktop.ts'
import { JobStore } from '../src/store.ts'

const main = 's-main', worker = 't3-worker', other = 's-other'

// 记住的主会话带一个工作会话，另一主会话手动启用。两种监听都留在内存里。
vi.mock('../src/desktop-remote.ts', () => ({ registerRemote() {} }))
vi.mock('../src/local-link.ts', async original => ({
  ...await original<typeof import('../src/local-link.ts')>(),
  listenLocal: async () => ({ disconnect() {}, async close() {} }),
}))
vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(),
  watch: () => ({ on() {}, close() {} }),
}))
vi.mock('../src/device-maintenance.ts', () => ({ buildRememberedT3Config: () => ({ snippet: '' }) }))
vi.mock('../src/remembered-device.ts', async original => {
  const real = await original<typeof import('../src/remembered-device.ts')>()
  return {
    ...real, loadDevice: () => real.createDeviceRecord(main, true),
    stillEnrolled: () => true, deviceStateTag: () => 'fixture',
  }
})

function marker(view: BridgeView) {
  expect(view.enabled).toBe(true)
  assert('reviewBatch' in view && typeof view.reviewBatch === 'string' && view.reviewBatch.length > 0)
  return view.reviewBatch
}

async function fixture() {
  const db = new JobStore(':memory:')
  function hold(owner: string, sessionId: string) {
    const scope = 'live:' + owner
    if (sessionId !== owner) db.addWorker(scope, sessionId, Date.now())
    const { id } = db.create(scope, 'request-' + sessionId, 'fixture').job
    db.transition(scope, id, ['queued'], 'running', { sessionId })
    db.transition(scope, id, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' })
    return id
  }
  const mainId = hold(main, main), workerId = hold(main, worker), otherId = hold(other, other)
  function expectHeld() {
    expect(db.pendingReview('live:' + main, main)).toBe(mainId)
    expect(db.pendingReview('live:' + main, worker)).toBe(workerId)
    expect(db.pendingReview('live:' + other, other)).toBe(otherId)
  }
  const ctx = {
    get: (key: string) => key === 'connection' ? { allowsRemoteAuthorities: false } : undefined,
    sessions: { get: () => undefined }, on: () => () => {}, effect() {}, logger: { warn() {} },
  } as unknown as Context
  const host = createDesktopHost(ctx, {
    live: true, scope: 'live:', route: async () => ({}), snapshot: async () => undefined,
    agent: {
      inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
      async run() { throw Error('核实暂停不应派发任务') },
    },
  }, db, Date.now, ':memory:')
  onTestFinished(async () => {
    try { await host.close() } finally { db.close() }
  })
  await host.restored
  const { control } = host
  const enableOther = () => control(other, { kind: 'enable', alias: 'other' })
  const mainBinding = marker(await control(main, { kind: 'read' }))
  const otherBinding = marker(await enableOther())
  expect(otherBinding).not.toBe(mainBinding)
  expectHeld()

  async function refuse(panel: string, binding: string, ids: string[]) {
    // 宿主可整批拒绝，也可逐项回执。协议解析出错不能算作验证了绑定。
    const reply = await control(panel, { kind: 'reconcile-batch', binding, ids }).catch((error: unknown) => {
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(TypeError)
    })
    expectHeld()
    if (reply) {
      assert('reviewResults' in reply && Array.isArray(reply.reviewResults))
      expect(reply.reviewResults).not.toContainEqual(expect.objectContaining({ state: 'released' }))
    }
  }
  return { control, enableOther, refuse, mainBinding, otherBinding, mainId, workerId, otherId, db }
}

it('同一主会话停用后用原名重开，旧标记失效，原暂停只能用新标记解除', async () => {
  const { control, enableOther, refuse, otherBinding, otherId, db } = await fixture()
  await control(other, { kind: 'disable' })
  const current = marker(await enableOther())
  expect(current).not.toBe(otherBinding)
  await refuse(other, otherBinding, [otherId])
  await control(other, { kind: 'reconcile-batch', binding: current, ids: [otherId] })
  expect(db.isReviewed('live:' + other, otherId)).toBe(true)
})

it('主会话未启用时，停用前拿到的标记不能解除原暂停', async () => {
  const { control, refuse, otherBinding, otherId } = await fixture()
  expect(await control(other, { kind: 'disable' })).toMatchObject({ enabled: false })
  await refuse(other, otherBinding, [otherId])
})

it('工作会话拿主会话标记批量核实，连排在首位的自身暂停也不能解除', async () => {
  const { control, refuse, mainBinding, workerId, mainId } = await fixture()
  expect(await control(worker, { kind: 'read' })).toMatchObject({
    workerOf: { mainSessionId: main, pendingReviewJobId: workerId },
  })
  await refuse(worker, mainBinding, [workerId])
  await refuse(worker, mainBinding, [workerId, mainId])
})

it('另一已启用的主会话拿错标记，既不能解除自己的暂停，也不能解除原主会话的整批暂停', async () => {
  const { refuse, mainBinding, mainId, workerId, otherId } = await fixture()
  await refuse(other, mainBinding, [otherId])
  await refuse(other, mainBinding, [mainId, workerId])
})
