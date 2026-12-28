import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { parseAction, parseView, type BridgeView } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { listenLocal, type ListenLocalOptions, type LocalListener } from '../src/local-link.ts'
import { enrollDevice, loadDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { closeAll, journal } from './suites/tasks/kit.ts'

vi.mock('../src/local-link.ts', async original => ({
  ...await original<typeof import('../src/local-link.ts')>(),
  listenLocal: vi.fn(),
}))

const sid = 'manual-host'
const disconnectManual = { kind: 'disconnect-manual' } as const

// Keep the original callbacks callable after disconnect so the host itself has to refuse stale peers.
function peer(id: string) {
  let link: ListenLocalOptions
  const disconnect = vi.fn<LocalListener['disconnect']>()
  const close = vi.fn(async () => {})
  const send = (body: unknown) => link.handle(id, body)
  return {
    id, disconnect, close, send,
    async listen(options: ListenLocalOptions) { link = options; return { disconnect, close } },
    pair: () => link.onPair({ id, code: '123456' }),
    leave: () => link.onDisconnect?.(id, 'client-closed'),
    submit: (text: string) => send({ kind: 'submit', requestId: text, text }) as Promise<{ id: string }>,
    wait: (id: string) => send({ kind: 'wait', id, until: 'terminal', timeoutMs: 2000 }),
  }
}

async function fixture(restore = false) {
  const dir = join(dirname(journal()), 'harness-bridge')
  const db = new JobStore(join(dir, 'jobs.sqlite'))
  const ctx = new Context()
  const services = ctx as unknown as {
    provide(name: string, value: unknown, immediate: boolean): void
    get(name: string): { request(id: string, action: unknown): Promise<unknown> }
  }
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  services.provide('connection', { allowsRemoteAuthorities: false, browserPeer: owner }, true)
  services.provide('typert', { register() {} }, true)
  services.provide('typertGateway', { registerService() {}, register() {} }, true)
  services.provide('sessions', { get: () => ({ id: sid, header: { title: 'fixture' } }) }, true)
  services.provide('agents', { get: () => ({ id: sid }) }, true)
  Object.defineProperty(ctx, 'invocation', { configurable: true, get: () => ({ peer: owner }) })

  const manual = peer('manual-peer'), remembered = peer('remembered-peer')
  vi.mocked(listenLocal).mockReset().mockImplementation(manual.listen)
  const started = Promise.withResolvers<{ signal: AbortSignal; guard?: () => string | undefined }>()
  const finish = Promise.withResolvers<void>()
  const port: DesktopPort = {
    live: true, scope: 'live:', route: async () => ({}), snapshot: async () => undefined,
    workerHost: () => ({
      modeOf: () => 'workspace-write', cwdOf: () => dir, setMode() {},
      async create() { throw Error('unexpected worker') },
    }),
    agent: {
      inspect: () => ({ available: true, busy: false, provider: 'fixture', model: 'fixture' }),
      async run(_sid, text, signal, _emit, guard) {
        if (text === 'hold' && !signal.aborted) {
          started.resolve({ signal, guard })
          signal.addEventListener('abort', () => finish.resolve(), { once: true })
          await finish.promise
        }
        return { stopReason: signal.aborted ? 'cancelled' : 'end_turn', text: 'done' }
      },
    },
  }
  if (restore) enrollDevice(dir, sid, true)
  else {
    // A previous completed turn makes Remember available even with a read-only manual peer.
    const scope = port.scope + sid
    const { job } = db.create(scope, 'seed', 'seed')
    db.start(scope, job.id, sid)
    db.transition(scope, job.id, ['running'], 'completed', { result: 'done' })
  }
  const host = createDesktopHost(ctx, port, db, Date.now, dir, {
    listenDevice: remembered.listen, connectorDir: dir, nodePath: process.execPath,
  })
  onTestFinished(async () => {
    finish.resolve()
    try { await host.close(); await ctx.fiber.dispose() }
    finally { db.close(); await closeAll() }
  })
  await host.restored
  const remote = services.get('harnessBridge')
  const panel = async (action: unknown) => parseView(await remote.request(sid, action), sid)
  const read = () => panel({ kind: 'read' })

  async function connectBoth(manualWrite: boolean, rememberedWrite: boolean) {
    await panel({ kind: 'enable', alias: 'fixture' })
    const pairing = manual.pair()
    const paired = await panel({ kind: 'pair', id: manual.id, accept: true, allowSend: manualWrite })
    expect(await pairing).toBe(true)
    const saved = await panel({ kind: 'remember', version: paired.rememberVersion, allowSend: rememberedWrite })
    const access = manualWrite ? 'write' : 'read'
    expect(saved).toMatchObject({ sessionLinks: { manual: access, remembered: 'off' } })
    expect(await remembered.pair()).toBe(true)
    const both = await read()
    expect(both).toMatchObject({
      connected: true, sessionLinks: { manual: access, remembered: rememberedWrite ? 'write' : 'read' },
    })
    return both
  }

  async function expectRememberedOnly(before: BridgeView, after: BridgeView) {
    const grant = before.remember?.grant
    expect(grant).toMatchObject({ sessionId: sid, isCurrentSession: true })
    expect(before.rememberVersion).toBeTypeOf('number')
    expect(after).toMatchObject({
      enabled: true, connected: true, remembered: true, allowSend: grant!.write,
      remember: { grant }, rememberVersion: before.rememberVersion,
      sessionLinks: { manual: 'off', remembered: grant!.write ? 'write' : 'read' },
    })
    expect(loadDevice(dir)).toMatchObject({ sessionId: sid, write: grant!.write })
    expect(remembered.disconnect).not.toHaveBeenCalled()
    expect(remembered.close).not.toHaveBeenCalled()
    await expect(remembered.send({ kind: 'health' })).resolves.toMatchObject({ ready: true, write: grant!.write })
  }

  return { dir, owner, manual, remembered, panel, read, connectBoth, expectRememberedOnly, started: started.promise, finish }
}

it('只恢复自动连接时，断开手动不能退回旧 disconnect 或撤掉本机授权', async () => {
  const h = await fixture(true)
  expect(await h.read()).toMatchObject({
    remembered: true, connected: false, sessionLinks: { manual: 'off', remembered: 'off' },
  })
  expect(await h.remembered.pair()).toBe(true)
  const before = await h.read()
  expect(before).toMatchObject({ sessionLinks: { manual: 'off', remembered: 'write' } })
  expect(parseAction(disconnectManual)).toEqual(disconnectManual)
  await h.expectRememberedOnly(before, await h.panel(disconnectManual))
  const { id } = await h.remembered.submit('after')
  await expect(h.remembered.wait(id)).resolves.toMatchObject({ job: { id, state: 'completed' } })
})

it.each([false, true])('断开手动并再点一次，自动连接的任务仍可继续并交回结果（手动可写 %s）', async manualWrite => {
  const h = await fixture()
  const before = await h.connectBoth(manualWrite, true)
  const { id } = await h.remembered.submit('hold')
  const { signal, guard } = await h.started
  const queued = await h.remembered.submit('next')
  expect(guard).toBeTypeOf('function')
  await h.expectRememberedOnly(before, await h.panel(disconnectManual))
  expect(h.manual.disconnect).toHaveBeenCalledWith(h.manual.id, 'revoked')
  await expect(h.manual.send({ kind: 'health' })).rejects.toThrow('UNPAIRED')
  await h.expectRememberedOnly(before, await h.panel(disconnectManual))
  expect(h.manual.disconnect).toHaveBeenCalledTimes(1)
  expect(signal.aborted).toBe(false)
  expect(guard!()).toBeUndefined()
  expect((await h.read()).jobs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, state: 'running' }),
    expect.objectContaining({ id: queued.id, state: 'queued' }),
  ]))
  h.finish.resolve()
  await expect(h.remembered.wait(id)).resolves.toMatchObject({ job: { id, state: 'completed', result: 'done' } })
  await expect(h.remembered.wait(queued.id)).resolves.toMatchObject({ job: { id: queued.id, state: 'completed' } })
})

it('手动连接先掉线，迟到的断开请求保留自动连接的只读权限', async () => {
  const h = await fixture()
  const before = await h.connectBoth(true, false)
  h.manual.leave()
  await h.expectRememberedOnly(before, await h.panel(disconnectManual))
  await expect(h.remembered.submit('denied')).rejects.toThrow('READ_ONLY')
})

it('只有本机 owner 能断开手动连接，彻底停用会关掉两路并终止任务', async () => {
  const h = await fixture()
  await h.connectBoth(true, true)
  await expect(h.remembered.send(disconnectManual)).rejects.toThrow('BAD_COMMAND')
  h.owner.principal.kind = 'viewer'
  await expect(h.panel(disconnectManual)).rejects.toThrow(/local DSH owner/)
  h.owner.principal.kind = 'owner'
  expect(await h.read()).toMatchObject({ sessionLinks: { manual: 'write', remembered: 'write' } })
  await h.remembered.submit('hold')
  const { signal } = await h.started
  const off = await h.panel({ kind: 'disable' })
  expect(off).toMatchObject({ enabled: false, connected: false, allowSend: false, jobs: [] })
  if ('sessionLinks' in off) expect(off.sessionLinks).toEqual({ manual: 'off', remembered: 'off' })
  expect(off).not.toHaveProperty('remember.grant')
  expect(loadDevice(h.dir)).toBeUndefined()
  expect(signal.aborted).toBe(true)
  for (const link of [h.manual, h.remembered]) {
    expect(link.close).toHaveBeenCalled()
    await expect(link.send({ kind: 'health' })).rejects.toThrow(/UNPAIRED|E_LINK_REVOKED|CLOSED/)
  }
})

it.each([false, true])('断开手动会叫停手动提交的在途任务，保留记住本机的授权（手动已掉线 %s）', async dropped => {
  const h = await fixture()
  const before = await h.connectBoth(true, true)
  const { id } = await h.manual.submit('hold')
  const { signal, guard } = await h.started

  if (dropped) h.manual.leave()
  const active = await h.read()
  expect(active.sessionLinks).toEqual({ manual: dropped ? 'off' : 'write', remembered: 'write' })
  expect(active.jobs.find(job => job.id === id)).toMatchObject({ state: 'running' })
  expect(signal.aborted).toBe(false)
  expect(guard).toBeTypeOf('function')
  expect(guard!()).toBeUndefined()

  const after = await h.panel(disconnectManual)
  // 回执只表示结果待核实，另查执行端是否收到了停止请求、下一步是否已被拒绝。
  expect(after.jobs.find(job => job.id === id)).toMatchObject({
    state: 'uncertain', error: 'PAIR_REVOKED', needsReview: true,
  })
  expect(signal.aborted).toBe(true)
  expect(guard!()).toBe('PAIR_REVOKED')
  await h.expectRememberedOnly(before, after)
})

it.each([false, true])('同一会话再次确认「可以派任务」，两路连接保留，自动连接的任务各执行一次（手动可写 %s）', async manualWrite => {
  const h = await fixture()
  await h.connectBoth(manualWrite, true)
  const deviceId = loadDevice(h.dir)?.id
  expect(deviceId).toBeDefined()

  // 在 fixture 的已完成任务之后开始计数。每次派发前，Runner 都要用原任务号调用 start。
  const starts = vi.spyOn(JobStore.prototype, 'start')
  onTestFinished(() => { starts.mockRestore() })
  const startedIds = () => starts.mock.calls.map(([, id]) => id)
  const running = await h.remembered.submit('hold')
  const { signal, guard } = await h.started
  const queued = await h.remembered.submit('next')
  const before = await h.read()
  expect(before.rememberVersion).toBeTypeOf('number')
  expect(before.remember?.grant).toMatchObject({ sessionId: sid, isCurrentSession: true, write: true })
  const pending = expect.arrayContaining([
    expect.objectContaining({ id: running.id, state: 'running' }),
    expect.objectContaining({ id: queued.id, state: 'queued' }),
  ])
  expect(before.jobs).toEqual(pending)
  expect(startedIds()).toEqual([running.id])

  const saved = await h.panel({ kind: 'remember', version: before.rememberVersion, allowSend: true })
  for (const view of [saved, await h.read()]) {
    expect(view).toMatchObject({
      enabled: true, connected: true, remembered: true, allowSend: true,
      rememberVersion: before.rememberVersion, remember: { grant: before.remember!.grant },
      sessionLinks: { manual: manualWrite ? 'write' : 'read', remembered: 'write' },
      totalJobs: before.totalJobs, jobs: pending,
    })
  }
  expect(loadDevice(h.dir)?.id).toBe(deviceId)
  expect(signal.aborted).toBe(false)
  expect(guard!()).toBeUndefined()
  expect(startedIds()).toEqual([running.id])
  for (const [link, write] of [[h.manual, manualWrite], [h.remembered, true]] as const) {
    expect(link.disconnect).not.toHaveBeenCalled()
    expect(link.close).not.toHaveBeenCalled()
    await expect(link.send({ kind: 'health' })).resolves.toMatchObject({ ready: true, write })
  }

  h.finish.resolve()
  for (const { id } of [running, queued]) {
    await expect(h.remembered.wait(id)).resolves.toMatchObject({ job: { id, state: 'completed', result: 'done' } })
  }
  expect(startedIds()).toEqual([running.id, queued.id])
})

it.each(['remembered', 'manual'] as const)('撤销记住本机时授权文件删除失败，只叫停自动提交的主会话任务（来源 %s）', async source => {
  const { DeviceBinding } = await import('../src/remembered-host.ts')
  const h = await fixture()
  await h.connectBoth(true, true)
  const deviceId = loadDevice(h.dir)?.id
  expect(deviceId).toBeDefined()
  const { id } = await h[source].submit('hold')
  const { signal, guard } = await h.started
  expect(signal.aborted).toBe(false)
  expect(guard).toBeTypeOf('function')
  expect(guard!()).toBeUndefined()

  const revoke = vi.spyOn(DeviceBinding.prototype, 'revoke')
  revoke.mockImplementation(function (this: InstanceType<typeof DeviceBinding>) {
    this.withdraw()
    throw Object.assign(Error('EBUSY: unlink'), { code: 'EBUSY' })
  })
  try {
    await expect(h.panel({ kind: 'forgetDevice' })).rejects.toThrow()
    expect(revoke).toHaveBeenCalled()
  } finally {
    revoke.mockRestore()
  }

  // 先看执行端是否收到停止请求，避免刷新面板触发的清理掩盖漏停。
  expect(signal.aborted).toBe(source === 'remembered')
  expect(guard!()).toBe(source === 'remembered' ? 'PAIR_REVOKED' : undefined)
  expect(loadDevice(h.dir)?.id).toBe(deviceId)
  const after = await h.read()
  expect(after.remember?.grant).toMatchObject({ sessionId: sid, isCurrentSession: true, write: true })
  expect(after.sessionLinks).toEqual({ manual: 'write', remembered: 'off' })
  if (source === 'manual') {
    h.finish.resolve()
    await expect(h.manual.wait(id)).resolves.toMatchObject({ job: { id, state: 'completed', result: 'done' } })
  }
})
