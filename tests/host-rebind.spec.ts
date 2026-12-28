import { dirname } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { request } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { listenLocal } from '../src/local-link.ts'
import { enrollDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { createDesktopFixture } from './desktop-fixture.ts'
import { closeAll, journal } from './suites/tasks/kit.ts'

// Both the restored device and the normal enable action use in-memory listeners.
vi.mock('../src/local-link.ts', async original => ({
  ...await original<typeof import('../src/local-link.ts')>(),
  listenLocal: vi.fn(async () => ({ disconnect() {}, async close() {} })),
}))

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close()
  } finally {
    await closeAll()
  }
})

it('旧 read 等快照时关闭并重开同一会话，只返回新绑定的线路和权限，不重发选路命令', async () => {
  const file = journal(), dir = dirname(file), db = new JobStore(file)
  cleanup.push(() => db.close())
  const f = await createDesktopFixture(async () => {})
  cleanup.push(() => f.close())
  const sid = f.sessionId
  enrollDevice(dir, sid, true)

  const oldRoute = { mode: 'go', fixed: 'go', simulation: false }
  const newRoute = { mode: 'auto', simulation: false }
  const snapshot = vi.fn<DesktopPort['snapshot']>(async () => oldRoute)
  const route = vi.fn<DesktopPort['route']>(async () => oldRoute)
  const port: DesktopPort = {
    live: true, scope: 'live:', snapshot, route,
    agent: {
      inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
      run: vi.fn(async () => { throw Error('读取面板不应派发任务') }),
    },
  }
  let host!: ReturnType<typeof createDesktopHost>
  await f.host.plugin({
    inject: ['llm', 'agents', 'sessions', 'typert', 'typertGateway', 'connection'],
    async apply(ctx) {
      host = createDesktopHost(ctx, port, db, Date.now, dir)
      await host.restored
    },
  })
  const oldLink = vi.mocked(listenLocal).mock.lastCall![0]
  expect(await oldLink.onPair({ id: 'peer', code: '' })).toBe(true)
  await oldLink.handle('peer', { kind: 'route', pick: 'go' })
  expect(route.mock.calls).toEqual([[sid, 'go', true]])
  const before = await host.control(sid, { kind: 'read' })
  expect(before).toMatchObject({
    enabled: true, remembered: true, connected: true, allowSend: true,
    remember: { grant: { sessionId: sid, write: true } }, parallel: { available: true }, route: oldRoute,
  })

  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  cleanup.push(() => release.resolve())
  snapshot.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return oldRoute
  })
  const read = request(f.client, sid, { kind: 'read' })
  await Promise.race([entered.promise, read.then(() => { throw Error('read 未等待旧快照') })])

  await host.control(sid, { kind: 'disable' })
  snapshot.mockResolvedValue(newRoute)
  const reopened = await host.control(sid, { kind: 'enable', alias: 'reopened' })
  expect(reopened).toMatchObject({
    sessionId: sid, enabled: true, alias: expect.stringMatching(/^reopened-/),
    connected: false, allowSend: false, jobs: [],
  })
  expect(reopened.route).toEqual(newRoute)
  expect(reopened.rememberVersion).not.toBe(before.rememberVersion)
  expect(reopened).not.toHaveProperty('remembered')
  expect(reopened).not.toHaveProperty('remember.grant')
  expect(reopened).not.toHaveProperty('parallel')

  release.resolve()
  expect(await read).toEqual(reopened)
  expect(route.mock.calls).toEqual([[sid, 'go', true]])
  expect(port.agent.run).not.toHaveBeenCalled()
})
