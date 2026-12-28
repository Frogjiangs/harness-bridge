import { existsSync, type PathLike } from 'node:fs'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { parseView, type BridgeView, type PanelAction } from '../src/client/remote.ts'
import type { DesktopPort } from '../src/desktop.ts'
import type { ListenLocalOptions } from '../src/local-link.ts'
import { devicePipe, deviceRecordPath, loadDevice, stillEnrolled, type Device } from '../src/remembered-device.ts'
import type { JobStore } from '../src/store.ts'
import { closeAll, journal } from './suites/tasks/kit.ts'

const held = vi.hoisted(() => ({ path: undefined as string | undefined, hits: 0 }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    unlinkSync(path: PathLike) {
      if (path !== held.path) return fs.unlinkSync(path)
      held.hits++
      throw Object.assign(Error('EBUSY: unlink'), { code: 'EBUSY', syscall: 'unlink', path })
    },
  }
})

const listenLocal = vi.hoisted(() => vi.fn(async (_options: ListenLocalOptions) => ({
  disconnect() {}, async close() {},
})))
vi.mock('../src/local-link.ts', async original => ({
  ...await original<typeof import('../src/local-link.ts')>(),
  listenLocal,
}))

afterEach(async () => {
  held.path = undefined
  held.hits = 0
  await closeAll()
})

const sid = 'reload-block'
type Panel = (action: PanelAction) => Promise<BridgeView>

// 每次重新加载宿主、重开同一个 SQLite 文件，不能靠上个宿主的内存记住撤销。
async function withHost<T>(dir: string, check: (panel: Panel, db: JobStore) => Promise<T>) {
  vi.resetModules()
  const { createDesktopHost } = await import('../src/desktop.ts')
  const { JobStore } = await import('../src/store.ts')
  const ctx = new Context()
  const services = ctx as unknown as {
    provide(name: string, value: unknown, immediate: boolean): void
    get(name: string): { request(id: string, action: PanelAction): Promise<unknown> }
  }
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  services.provide('connection', { allowsRemoteAuthorities: false, browserPeer: owner }, true)
  services.provide('typert', { register() {} }, true)
  services.provide('typertGateway', { registerService() {}, register() {} }, true)
  services.provide('sessions', { get: () => ({ id: sid, header: { title: sid } }) }, true)
  services.provide('agents', { get: () => ({ id: sid }) }, true)
  Object.defineProperty(ctx, 'invocation', { configurable: true, get: () => ({ peer: owner }) })
  const port: DesktopPort = {
    live: true, scope: 'live:', route: async () => ({}), snapshot: async () => undefined,
    workerHost: () => ({
      modeOf: () => 'workspace-write', cwdOf: () => dir, setMode() {},
      async create() { throw Error('不应创建工作会话') },
    }),
    agent: {
      inspect: () => ({ available: true, busy: false, provider: 'fixture', model: 'fixture' }),
      async run() { throw Error('不应派发任务') },
    },
  }
  listenLocal.mockClear()
  const db = new JobStore(join(dir, 'live-desktop-jobs.sqlite'))
  try {
    const host = createDesktopHost(ctx, port, db, Date.now, dir, { connectorDir: dir, nodePath: process.execPath })
    try {
      await host.restored
      const remote = services.get('harnessBridge')
      return await check(async action => parseView(await remote.request(sid, action), sid), db)
    } finally {
      await host.close()
    }
  } finally {
    try { await ctx.fiber.dispose() } finally { db.close() }
  }
}

async function remember(panel: Panel, dir: string) {
  const enabled = await panel({ kind: 'enable', alias: sid })
  await panel({ kind: 'remember', version: enabled.rememberVersion, allowSend: true })
  const device = loadDevice(dir)
  expect(device?.sessionId).toBe(sid)
  return device!
}

async function expectConnected(device: Device) {
  const link = listenLocal.mock.lastCall?.[0]
  expect(link?.name).toBe(devicePipe(device))
  expect(await link!.onPair({ id: 'peer', code: '123456' })).toBe(true)
  await expect(link!.handle('peer', { kind: 'health' })).resolves.toMatchObject({ ready: true, write: true })
}

it.each(['forgetDevice', 'disable'] as const)('owner %s 遇到 EBUSY，重开不监听残留授权，清理后可自动接回新授权', async kind => {
  const dir = join(dirname(journal()), 'harness-bridge')
  const file = deviceRecordPath(dir)
  const old = await withHost(dir, async (panel, db) => {
    const scope = 'live:' + sid
    const { job } = db.create(scope, 'seed', 'seed')
    db.start(scope, job.id, sid)
    db.transition(scope, job.id, ['running'], 'completed', { result: 'done' })
    const device = await remember(panel, dir)
    await expectConnected(device)

    held.path = file
    await expect(panel({ kind })).rejects.toThrow()
    expect(held.hits).toBeGreaterThan(0)
    expect(stillEnrolled(dir, device)).toBe(true)
    return device
  })

  expect(stillEnrolled(dir, old)).toBe(true)
  const fresh = await withHost(dir, async panel => {
    const view = await panel({ kind: 'read' })
    expect(stillEnrolled(dir, old)).toBe(true)
    expect(listenLocal).not.toHaveBeenCalled()
    expect(view).toMatchObject({ enabled: false, connected: false, allowSend: false })
    expect(view.remembered).not.toBe(true)
    expect(view.remember).toMatchObject({ cleanupPending: true, needsRememberedArg: false })
    expect(view.remember?.t3ConfigSnippet).toBeUndefined()

    held.path = undefined
    const cleared = await panel({ kind: 'clear-revoked', version: view.rememberVersion! })
    expect(existsSync(file)).toBe(false)
    expect(cleared.remember?.grant).toBeUndefined()
    const device = await remember(panel, dir)
    expect(device.id).not.toBe(old.id)
    return device
  })

  await withHost(dir, async panel => {
    expect(listenLocal).toHaveBeenCalledTimes(1)
    await expectConnected(fresh)
    expect(await panel({ kind: 'read' })).toMatchObject({
      enabled: true, remembered: true, connected: true, sessionLinks: { remembered: 'write' },
    })
  })
})

it('读不到撤销记录时宿主仍可刷新和手动配对，旧授权不自动监听，直到明确清理才删除', async () => {
  const dir = join(dirname(journal()), 'harness-bridge')
  const { enrollDevice } = await import('../src/remembered-device.ts')
  const saved = enrollDevice(dir, sid, true)

  // withHost 会 resetModules，确保重载后拿到装有这个 spy 的同一个 JobStore。
  const store = await import('../src/store.ts')
  const original = store.JobStore.prototype.setting
  const setting = vi.spyOn(store.JobStore.prototype, 'setting').mockImplementation(function (this: JobStore, scope, key) {
    if (scope === 'live:' && key === 'revoked-device') throw Error('撤销记录暂时不可读')
    return original.call(this, scope, key)
  })
  vi.doMock('../src/store.ts', () => store)
  try {
    await withHost(dir, async panel => {
      expect(setting).toHaveBeenCalledWith('live:', 'revoked-device')
      const view = await panel({ kind: 'read' })
      expect(view).toMatchObject({ enabled: false, connected: false, allowSend: false })
      expect(view.remember?.needsRememberedArg).toBe(false)
      expect(view.remember?.unverified).toBe(true)
      expect(view.remember?.t3ConfigSnippet).toBeUndefined()
      expect(view.remember?.cleanupPending).not.toBe(true)
      expect(view.remembered).not.toBe(true)
      expect(stillEnrolled(dir, saved)).toBe(true)
      expect(listenLocal).not.toHaveBeenCalled()

      const manual = await panel({ kind: 'enable', alias: sid })
      expect(listenLocal).toHaveBeenCalledTimes(1)
      const link = listenLocal.mock.lastCall![0]
      expect(link.name).toBe(manual.alias)
      expect(link.name).not.toBe(devicePipe(saved))
      const pairing = link.onPair({ id: 'manual', code: '123456' })
      const paired = await panel({ kind: 'pair', id: 'manual', accept: true, allowSend: false })
      expect(await pairing).toBe(true)
      expect(paired).toMatchObject({ connected: true, allowSend: false, sessionLinks: { manual: 'read', remembered: 'off' } })

      expect(stillEnrolled(dir, saved)).toBe(true)
      const cleared = await panel({ kind: 'forgetDevice' })
      expect(cleared.remember?.grant).toBeUndefined()
      expect(existsSync(deviceRecordPath(dir))).toBe(false)
      expect(listenLocal).toHaveBeenCalledTimes(1)
    })
  } finally {
    vi.doUnmock('../src/store.ts')
    setting.mockRestore()
  }
})
