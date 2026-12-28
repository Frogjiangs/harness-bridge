// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import * as timers from 'node:timers'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import type { ListenLocalOptions } from '../src/local-link.ts'
import { deviceRecordPath, saveDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { buttonNamed, hasButton, mountRealDock, openManage, press, textOf } from './suites/first-run/harness.tsx'
import { closeAll, journal } from './suites/tasks/kit.ts'

vi.mock('../src/desktop-remote.ts', () => ({ registerRemote() {} }))

it('仅恢复记住本机时没有断开按钮，取消保留授权，确认只撤销授权并保持桥接启用', async () => {
  const sessionId = 'offline-079'
  const file = journal(), dir = dirname(file)
  const db = new JobStore(file)
  onTestFinished(async () => {
    db.close()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await closeAll()
  })
  vi.stubEnv('DSH_HOME', dirname(dir))
  // Host 需要 Node 定时器的 unref()。
  for (const key of ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] as const) {
    vi.stubGlobal(key, timers[key])
  }
  const ctx = {
    get: (name: string) => name === 'connection' ? { allowsRemoteAuthorities: false } : undefined,
    sessions: { get: () => undefined }, on: () => () => {}, effect() {}, logger: { warn() {} },
  } as unknown as Context
  const port: DesktopPort = {
    live: true, scope: 'live:', route: async () => ({}), snapshot: async () => undefined,
    agent: {
      inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
      async run() { throw Error('NO_SEND_EXPECTED') },
    },
  }
  const scope = port.scope + sessionId
  const { job } = db.create(scope, 'seed', 'fixture')
  db.start(scope, job.id, sessionId)
  db.transition(scope, job.id, ['running'], 'completed', { result: 'ok' })
  saveDevice(dir, sessionId, true, { replace: true })
  const record = deviceRecordPath(dir)
  const original = readFileSync(record)

  // Host 从临时目录恢复授权，只在内存中接入记住连接。
  let link!: ListenLocalOptions
  const host = createDesktopHost(ctx, port, db, Date.now, dir, {
    listenDevice: async options => {
      link = options
      return { disconnect() {}, async close() {} }
    },
  })
  onTestFinished(() => host.close())
  await host.restored
  expect(await link.onPair({ id: 'peer', code: '' })).toBe(true)
  const read = () => host.control(sessionId, { kind: 'read' })
  const rememberedOnly = {
    enabled: true, connected: true, remembered: true, alias: '',
    remember: { grant: { sessionId, isCurrentSession: true, write: true }, needsRememberedArg: false },
  }
  expect(await read()).toMatchObject(rememberedOnly)

  const dock = await mountRealDock({
    sessionId,
    async respond(sid, action) { return { ok: true, value: await host.control(sid, action) } },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  const click = (name: string) => press(buttonNamed(dialog, name))
  const writes = () => dock.calls.filter(call => call.action.kind !== 'read')
  await openManage(dialog)
  expect(hasButton(dialog, '断开连接')).toBe(false)
  expect(hasButton(dialog, '断开手动配对')).toBe(false)

  await click('撤销记住本机')
  expect(hasButton(dialog, '确认撤销')).toBe(true)
  await click('取消')
  expect(hasButton(dialog, '确认撤销')).toBe(false)
  expect(writes()).toEqual([])
  expect(readFileSync(record).equals(original)).toBe(true)
  expect(await read()).toMatchObject(rememberedOnly)

  await click('撤销记住本机')
  expect(writes()).toEqual([])
  await click('确认撤销')
  expect(writes()).toEqual([{ sessionId, action: { kind: 'forgetDevice' } }])
  const after = await read()
  expect(after).toMatchObject({ enabled: true, connected: false, alias: '' })
  expect(after.remembered).not.toBe(true)
  expect(after.remember?.grant).toBeUndefined()
  expect(existsSync(record)).toBe(false)
  expect(textOf(dialog)).toContain('已撤销记住本机')
  expect(textOf(dialog)).not.toMatch(/复制(?:下方)?(?:完整)?连接名/)
})
