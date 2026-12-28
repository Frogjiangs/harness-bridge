import { writeFileSync, type PathLike } from 'node:fs'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { deviceRecordPath, enrollDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { closeAll, journal } from './suites/tasks/kit.ts'

vi.mock('../src/local-link.ts', async original => ({
  ...await original<typeof import('../src/local-link.ts')>(),
  listenLocal: async () => ({ disconnect() {}, async close() {} }),
}))

const locked = vi.hoisted(() => ({ path: undefined as string | undefined }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    unlinkSync(path: PathLike) {
      if (path === locked.path) throw Object.assign(Error('EBUSY: unlink'), { code: 'EBUSY' })
      return fs.unlinkSync(path)
    },
  }
})

const main = 'main-A', next = 'main-B', other = 'ordinary'
const scope = 'live:' + main

type SetupOptions = {
  enroll?: (dir: string) => void
  beforeHost?: (env: { db: JobStore; dir: string }) => void
}

async function setup(opts: SetupOptions = {}) {
  const dir = join(dirname(journal()), 'harness-bridge')
  const db = new JobStore(join(dir, 'jobs.sqlite'))
  const ctx = new Context()
  const services = ctx as unknown as { provide(name: string, value: unknown): void }
  services.provide('connection', { allowsRemoteAuthorities: false })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  services.provide('sessions', { get: (id: string) => ({ id, header: { title: id } }) })
  services.provide('agents', { get: (id: string) => ({ id }), list: () => [] })
  const snapshot = vi.fn<DesktopPort['snapshot']>(async () => undefined)
  const port: DesktopPort = {
    live: true, scope: 'live:', snapshot, route: async () => ({}),
    agent: {
      inspect: () => ({ available: true, busy: false, provider: 'fixture', model: 'fixture' }),
      async run() { throw Error('读取待核实数量不应派发任务') },
    },
    workerHost: () => ({
      modeOf: () => 'workspace-write', cwdOf: () => dir, setMode() {},
      async create() { throw Error('不应创建工作会话') },
    }),
  }
  let hostRef: ReturnType<typeof createDesktopHost> | undefined
  onTestFinished(async () => {
    locked.path = undefined
    try { await hostRef?.close(); await ctx.fiber.dispose() }
    finally { db.close(); await closeAll() }
  })
  const { job } = db.create(scope, 'private-request-A', 'seed')
  const result = 'private-output-A', error = 'private-error-A'
  db.start(scope, job.id, main)
  db.transition(scope, job.id, ['running'], 'uncertain', { result, error })
  if (opts.enroll) opts.enroll(dir)
  else enrollDevice(dir, main, true)
  opts.beforeHost?.({ db, dir })
  const host = createDesktopHost(ctx, port, db, Date.now, dir, { connectorDir: dir, nodePath: process.execPath })
  hostRef = host
  await host.restored

  // 检查 Host 原始回复，不能靠客户端过滤掉越界的字段。
  function checkOther(view: BridgeView) {
    expect(db.pendingReview(scope, main)).toBe(job.id)
    expect(view).toMatchObject({ sessionId: other, jobs: [] })
    const raw = JSON.stringify(view)
    for (const value of [job.id, job.requestId, result, error]) expect(raw).not.toContain(value)
  }
  const read = () => host.control(other, { kind: 'read' })
  return { host, db, dir, snapshot, read, checkOther }
}

async function fixture() {
  const h = await setup()
  const before = await h.read()
  h.checkOther(before)
  expect(before.remember?.grant).toMatchObject({ sessionId: main, isCurrentSession: false, pendingReviewCount: 1 })
  return h
}

it.each([
  { kind: 'forgetDevice', blocked: false }, { kind: 'forgetDevice', blocked: true },
  { kind: 'disable', blocked: false }, { kind: 'disable', blocked: true },
])('$kind 后普通会话立刻看不到旧计数（删除被占用 $blocked）', async ({ kind, blocked }) => {
  const h = await fixture()
  if (blocked) {
    locked.path = deviceRecordPath(h.dir)
    await expect(h.host.control(main, { kind })).rejects.toThrow('DEVICE_CLEANUP_FAILED')
  } else {
    await h.host.control(main, { kind })
  }
  const after = await h.read()
  h.checkOther(after)
  if (blocked) {
    expect(after.remember?.cleanupPending).toBe(true)
    expect(after.remember?.grant).toMatchObject({ sessionId: main, isCurrentSession: false })
  } else {
    expect(after.remember?.grant).toBeUndefined()
  }
  expect(after).not.toHaveProperty('remember.grant.pendingReviewCount')
})

it('切换到没有待核实任务的主会话，普通会话迟到的读取和刷新都不带旧计数', async () => {
  const h = await fixture()
  const nextScope = 'live:' + next
  const { job } = h.db.create(nextScope, 'seed-B', 'seed')
  h.db.start(nextScope, job.id, next)
  h.db.transition(nextScope, job.id, ['running'], 'completed', { result: 'done' })
  const enabled = await h.host.control(next, { kind: 'enable', alias: next })
  await h.host.control(other, { kind: 'enable', alias: other })
  let inSnapshot = false
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  h.snapshot.mockImplementationOnce(async () => {
    inSnapshot = true
    entered.resolve()
    await release.promise
    return undefined
  })
  const late = h.read()
  try {
    await Promise.race([entered.promise, late.then(() => {
      if (!inSnapshot) throw Error('普通会话未等待快照')
    })])
    await h.host.control(next, { kind: 'remember', version: enabled.rememberVersion, allowSend: true })
  } finally { release.resolve() }
  for (const view of [await late, await h.read()]) {
    h.checkOther(view)
    expect(view.remember?.grant).toMatchObject({ sessionId: next, isCurrentSession: false })
    expect(view).not.toHaveProperty('remember.grant.pendingReviewCount')
  }
})

it('启动时无法核对撤销记录（unverified），普通会话不显示待核实计数', async () => {
  let failedRevokedCheck = false
  const h = await setup({
    beforeHost({ db }) {
      const readSetting = db.setting.bind(db)
      vi.spyOn(db, 'setting').mockImplementation((settingScope, key) => {
        if (!failedRevokedCheck && settingScope === 'live:' && key === 'revoked-device') {
          failedRevokedCheck = true
          throw Error('JOURNAL_BUSY')
        }
        return readSetting(settingScope, key)
      })
    },
  })
  expect(failedRevokedCheck).toBe(true)
  const view = await h.read()
  h.checkOther(view)
  expect(view.remember?.unverified).toBe(true)
  expect(view.remember?.grant).toMatchObject({ sessionId: main, isCurrentSession: false })
  expect(view).not.toHaveProperty('remember.grant.pendingReviewCount')
})

it.each([
  { stage: '启动前', atRuntime: false },
  { stage: '运行中', atRuntime: true },
])('记住记录无效（$stage损坏）时普通会话不显示待核实计数', async ({ atRuntime }) => {
  const invalidRecord = JSON.stringify({ format: 1, sessionId: main, write: true })
  const h = atRuntime
    ? await fixture()
    : await setup({
        enroll(dir) {
          writeFileSync(deviceRecordPath(dir), invalidRecord, { encoding: 'utf8', mode: 0o600 })
        },
      })
  if (atRuntime) writeFileSync(deviceRecordPath(h.dir), invalidRecord, { encoding: 'utf8', mode: 0o600 })
  const view = await h.read()
  h.checkOther(view)
  expect(view.remember?.unreadableRecord).toBe(true)
  expect(view.remember?.grant).toBeUndefined()
  expect(view).not.toHaveProperty('remember.grant.pendingReviewCount')
})
