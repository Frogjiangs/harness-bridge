import { dirname } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it } from 'vitest'
import { parseView, request, type PanelAction } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { enrollDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { SMART_MODEL, SMART_PROVIDER } from '../vendor/smart-flash/contracts.ts'
import { createDesktopFixture } from './desktop-fixture.ts'
import { closeAll, journal } from './suites/tasks/kit.ts'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close()
  } finally {
    await closeAll()
  }
})

it('另一普通会话只提示主面板待核实的一笔，主会话手动核对后提示消失', async () => {
  const file = journal(), dir = dirname(file), db = new JobStore(file)
  cleanup.push(() => db.close())
  const f = await createDesktopFixture(async () => {})
  cleanup.push(() => f.close())
  const main = f.sessionId, other = 'desktop-other'
  const handle = await f.host.agents.create({
    sessionId: SessionId(other), agentOptions: { provider: SMART_PROVIDER, model: SMART_MODEL }, meta: { cwd: dir },
  })
  cleanup.push(() => handle.dispose())

  const port: DesktopPort = {
    live: true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
    agent: {
      inspect: () => ({ available: true, busy: false, provider: SMART_PROVIDER, model: SMART_MODEL }),
      async run() { throw Error('读取或核对不应派发任务') },
    },
  }
  const scope = port.scope + main
  function record(key: string, state: 'completed' | 'uncertain') {
    const { id } = db.create(scope, key, key).job
    expect(db.start(scope, id, main)).toBe(true)
    db.transition(scope, id, ['running'], state,
      state === 'completed' ? { result: 'done' } : { error: 'CANCEL_NOT_CONFIRMED' })
    return id
  }
  const success = record('success', 'completed')
  const old = record('old', 'uncertain')
  expect(db.acknowledge(scope, old)).toBe(true)
  const pending = record('pending', 'uncertain')
  enrollDevice(dir, main, true)
  await f.host.plugin({
    inject: ['llm', 'agents', 'sessions', 'typert', 'typertGateway', 'connection'],
    async apply(ctx) {
      const host = createDesktopHost(ctx, port, db, Date.now, dir, {
        listenDevice: async () => ({ disconnect() {}, async close() {} }),
      })
      await host.restored
    },
  })
  const panel = async (sid: string, action: PanelAction = { kind: 'read' }) =>
    parseView(await request(f.client, sid, action), sid)

  // 先打开普通会话，不能依赖主面板预先刷新。
  const first = await panel(other)
  expect(first).toMatchObject({ enabled: false, jobs: [], remember: { grant: {
    sessionId: main, isCurrentSession: false, pendingReviewCount: 1,
  } } })
  const current = await panel(main)
  expect(current.remember?.grant).toMatchObject({ sessionId: main, isCurrentSession: true })
  expect(current.remember?.grant).not.toHaveProperty('pendingReviewCount')
  expect(current.jobs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: success, state: 'completed' }),
    expect.objectContaining({ id: old, state: 'uncertain', reviewed: true }),
  ]))
  expect(current.jobs.filter(job => job.needsReview).map(job => job.id)).toEqual([pending])

  const checked = await panel(main, { kind: 'reconcile', id: pending })
  expect(checked.jobs.find(job => job.id === pending)).toMatchObject({ state: 'uncertain', reviewed: true })
  expect(checked.jobs.filter(job => job.needsReview)).toEqual([])
  const refreshed = await panel(other)
  expect(refreshed.remember?.grant).toMatchObject({ sessionId: main, isCurrentSession: false })
  expect(refreshed.remember?.grant).not.toHaveProperty('pendingReviewCount')
})
