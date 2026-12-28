import { dirname } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { request, type PanelAction } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import type { ListenLocalOptions } from '../src/local-link.ts'
import { enrollDevice, loadDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { createDesktopFixture } from './desktop-fixture.ts'
import { closeAll, journal } from './suites/tasks/kit.ts'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close()
  } finally {
    await closeAll()
  }
})

// One isolated owner, two callers. The panel uses Typert, the other caller uses
// host.control directly. The remembered listener stays in memory.
async function fixture() {
  const file = journal(), dir = dirname(file), db = new JobStore(file)
  cleanup.push(() => db.close())
  const f = await createDesktopFixture(async () => {})
  cleanup.push(() => f.close())
  const sid = f.sessionId
  enrollDevice(dir, sid, true)
  const started = Promise.withResolvers<AbortSignal>()
  const route = { mode: 'auto', simulation: false } as const
  const snapshot = vi.fn<DesktopPort['snapshot']>(async () => route)
  const port: DesktopPort = {
    live: true, scope: 'live:', snapshot, route: async () => ({}),
    agent: {
      inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
      async run(_sid, _text, signal) {
        started.resolve(signal)
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        return { stopReason: 'cancelled', text: '' }
      },
    },
  }
  let host!: ReturnType<typeof createDesktopHost>, link!: ListenLocalOptions
  await f.host.plugin({
    inject: ['llm', 'agents', 'sessions', 'typert', 'typertGateway', 'connection'],
    async apply(ctx) {
      host = createDesktopHost(ctx, port, db, Date.now, dir, {
        listenDevice: async options => { link = options; return { disconnect() {}, async close() {} } },
      })
      await host.restored
    },
  })
  expect(await link.onPair({ id: 'peer', code: '' })).toBe(true)
  const { id } = await link.handle('peer', { kind: 'submit', requestId: 'hold', text: 'hold' }) as { id: string }
  const signal = await started.promise
  const control = (action: PanelAction) => host.control(sid, action)
  const before = await control({ kind: 'read' })
  expect(before).toMatchObject({
    enabled: true, remembered: true, connected: true, allowSend: true,
    route: { mode: 'auto' }, jobs: [{ id, state: 'running' }],
  })
  function pauseNextSnapshot() {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    cleanup.push(() => release.resolve())
    snapshot.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return route
    })
    return { entered: entered.promise, release: () => release.resolve() }
  }
  return {
    id, dir, signal, control, before, pauseNextSnapshot,
    panelRead: () => request(f.client, sid, { kind: 'read' }),
    job: () => db.get('live:' + sid, id),
  }
}

function expectRevoked(view: unknown, enabled: boolean) {
  expect(view).toMatchObject({ enabled, connected: false, allowSend: false })
  expect(view).not.toHaveProperty('remembered', true)
  expect(view).not.toHaveProperty('remember.grant')
  if (!enabled) {
    expect.soft(view).toMatchObject({ alias: '', jobs: [] })
    expect.soft(view).not.toHaveProperty('route')
    expect.soft(view).not.toHaveProperty('parallel')
  }
}

it.each(['disable', 'forgetDevice', 'cancel'] as const)(
  '面板还在等 snapshot 时，直接 %s 生效，迟到的 read 反映操作结果',
  async kind => {
    const h = await fixture()
    const gate = h.pauseNextSnapshot()
    const read = h.panelRead()
    await Promise.race([gate.entered, read.then(() => { throw Error('read 未等待快照') })])
    const receipt = await h.control(kind === 'cancel' ? { kind, id: h.id } : { kind })
    expect(h.signal.aborted).toBe(true)
    if (kind === 'cancel') {
      expect(loadDevice(h.dir)?.write).toBe(true)
      expect(receipt).toMatchObject({ enabled: true, connected: true, allowSend: true })
      await vi.waitFor(() => expect(h.job()?.state).toBe('cancelled'))
    } else {
      expect(loadDevice(h.dir)).toBeUndefined()
      expectRevoked(receipt, kind === 'forgetDevice')
      expect(receipt.rememberVersion).not.toBe(h.before.rememberVersion)
    }
    gate.release()
    const late = await read
    if (kind === 'cancel') {
      expect(late).toMatchObject({ allowSend: true, jobs: [{ id: h.id, state: 'cancelled' }] })
    } else {
      expectRevoked(late, kind === 'forgetDevice')
      expect(late).toMatchObject({ rememberVersion: receipt.rememberVersion })
    }
  },
)

it.each(['forgetDevice', 'cancel'] as const)(
  '%s 已生效但自己的回执仍在等 snapshot，随后关闭不能再回传旧线路和任务',
  async kind => {
    const h = await fixture()
    const gate = h.pauseNextSnapshot()
    const pending = h.control(kind === 'cancel' ? { kind, id: h.id } : { kind })
    // A host that returns the action immediately has no late receipt to invalidate.
    const waiting = await Promise.race([gate.entered.then(() => true), pending.then(() => false)])
    expect(h.signal.aborted).toBe(true)
    if (kind === 'forgetDevice') expect(loadDevice(h.dir)).toBeUndefined()
    const off = await h.control({ kind: 'disable' })
    expectRevoked(off, false)
    gate.release()
    if (waiting) expectRevoked(await pending, false)
  },
)
