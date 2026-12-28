/**
 * 0.2.20 · s07 attack suite — live host races and exits for 「记住这台电脑」.
 * Copy into harness-bridge/tests/suites/audit/s07/. Harness copied from
 * tests/suites/remember-panel/remember-host.spec.ts (fake agent, real named pipes, temp DSH_HOME).
 * Each `it` asserts the SAFE behaviour; a failing case is a defect (see s07 report).
 */
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Context} from '@deepseek-ai/cordis'
import {afterEach, describe, expect, it} from 'vitest'
import {createDesktopHost, type DesktopPort} from '../../../../src/desktop.ts'
import {DesktopClient} from '../../../../src/desktop-client.ts'
import type {DesktopAgent, DesktopInspection, DesktopResult} from '../../../../src/desktop-agent.ts'
import type {RememberedClient} from '../../../../src/remembered-client.ts'
import {loadDevice} from '../../../../src/remembered-device.ts'
import {JobStore} from '../../../../src/store.ts'
import type {BridgeView} from '../../../../src/client/remote.ts'

// 0.2.21 (T3-1): a remember request must name the version of the view it was made from; read it first.
const rv = async (host: { control(id: string, c: never): Promise<unknown> }, id: string) => {
  try { return ((await host.control(id, { kind: 'read' } as never)) as { rememberVersion?: number } | undefined)?.rememberVersion } catch { return undefined }
}



type SessionStub = {
  id: string
  title?: string
  inspection: DesktopInspection
  runHandler?: (text: string, signal: AbortSignal, emit: (type: string, data: unknown) => void) => Promise<DesktopResult>
}

function makeHarness(opts: {
  live?: boolean
  allowsRemoteAuthorities?: boolean
  sessions: SessionStub[]
  connectorDir?: string
  nodePath?: string
  now?: () => number
}) {
  const root = mkdtempSync(join(tmpdir(), 'hb-0220-n05-'))
  const home = join(root, 'dsh')
  const deviceDir = join(home, 'state', 'harness-bridge')
  mkdirSync(deviceDir, { recursive: true })
  const dbPath = join(deviceDir, 'live-desktop-jobs.sqlite')
  const db = new JobStore(dbPath)
  const sessions = new Map<string, SessionStub>(opts.sessions.map(s => [s.id, s]))
  const browserPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  let currentPeer: { principal: { kind: string }; signal: AbortSignal } | undefined = browserPeer

  const ctx = new Context()
  const rootAny = ctx as unknown as { provide(name: string, value: unknown, immediate?: boolean): void }
  rootAny.provide('connection', { allowsRemoteAuthorities: opts.allowsRemoteAuthorities ?? false, browserPeer }, true)
  rootAny.provide('typert', { register() {} }, true)
  rootAny.provide('typertGateway', {
    registerService() {},
    register() {},
  }, true)
  rootAny.provide('sessions', {
    get(sid: string) {
      const s = sessions.get(String(sid))
      return s ? { id: s.id, header: { title: s.title } } : undefined
    },
  }, true)
  rootAny.provide('agents', {
    get(sid: string) {
      return sessions.has(String(sid)) ? { id: sid } : undefined
    },
  }, true)
  rootAny.provide('sessionController', {
    resolveAgent: async (sid: string) => ({ agent: sessions.has(sid) ? { session: { id: sid } } : undefined }),
  }, true)
  Object.defineProperty(ctx, 'invocation', {
    configurable: true,
    get: () => (currentPeer ? { peer: currentPeer } : undefined),
  })

  const calls: Array<{ sessionId: string; text: string }> = []
  const agent: DesktopAgent = {
    inspect(sessionId: string): DesktopInspection {
      const s = sessions.get(sessionId)
      if (!s) return { available: false, busy: false, model: '', provider: '', reason: 'session-not-live' }
      return { ...s.inspection }
    },
    async run(sessionId, text, signal, emit) {
      calls.push({ sessionId, text })
      const s = sessions.get(sessionId)!
      if (s.runHandler) return s.runHandler(text, signal, emit)
      emit('progress', { phase: 'started' })
      emit('text', { delta: `ok:${text}` })
      return { stopReason: 'end_turn', text: `ok:${text}` }
    },
  }

  const live = opts.live ?? true
  const port: DesktopPort = {
    agent,
    live,
    scope: live ? 'live:' : 'desktop:',
    route: async () => ({ mode: 'auto', simulation: !live }),
    snapshot: async () => ({ mode: 'auto', simulation: !live }),
  }

  const clock = opts.now ?? Date.now
  const connectorDir = opts.connectorDir ?? join(root, 'connector', 'current')
  const nodePath = opts.nodePath ?? process.execPath
  const host = createDesktopHost(ctx, port, db, clock, deviceDir, { connectorDir, nodePath })
  const remoteService = (ctx as unknown as { get(k: string): { request(sid: string, cmd: unknown): Promise<unknown> } | undefined }).get('harnessBridge')

  const cleanup = async () => {
    await host.close()
    await ctx.fiber.dispose().catch(() => {})
    db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }

  return {
    root, home, deviceDir, dbPath, db, ctx, host, sessions, calls, connectorDir, nodePath, browserPeer,
    setPeer(p: typeof currentPeer) { currentPeer = p },
    get remote() { return remoteService },
    cleanup,
  }
}

async function pairManual(
  control: (sid: string, cmd: unknown) => Promise<BridgeView>,
  sid: string,
  alias: string,
  allowSend = true,
) {
  const enabled = await control(sid, { kind: 'enable', alias })
  const client = new DesktopClient('subscription')
  await client.handle({ kind: 'pair', alias: enabled.alias })
  let pending: BridgeView['pending']
  for (let i = 0; i < 60; i++) {
    const view = await control(sid, { kind: 'read' })
    if (view.pending) { pending = view.pending; break }
    await new Promise(r => setTimeout(r, 15))
  }
  expect(pending).toBeDefined()
  await control(sid, { kind: 'pair', id: pending!.id, accept: true, allowSend })
  for (let i = 0; i < 60; i++) {
    const state = await client.handle({ kind: 'connection' }) as { paired?: boolean }
    if (state.paired) return client
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error('manual pairing did not settle')
}

async function submitAndWait(client: DesktopClient | RememberedClient, requestId: string, text: string) {
  const job = await client.handle({ kind: 'submit', requestId, text }) as { id: string; state: string }
  let cur = job
  for (let i = 0; i < 40 && !['completed', 'failed', 'cancelled', 'uncertain'].includes(cur.state); i++) {
    const res = await client.handle({ kind: 'wait', id: job.id, after: 0, timeoutMs: 2000, until: 'terminal' }) as { job: { id: string; state: string } }
    cur = res.job
  }
  return cur
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const okInspection = (): DesktopInspection => ({
  available: true, busy: false, model: 'flash-1214', provider: 'smart-flash-live',
})

const danger = (): DesktopInspection => ({
  available: false, busy: false, model: 'flash-1214', provider: 'smart-flash-live', reason: 'permission-bypass',
})

function secretsOf(d: { id: string; key: Buffer }) {
  return [d.id, d.key.toString('base64url'), d.key.toString('base64'), d.key.toString('hex'), 'hb-device-', '\\\\.\\pipe']
}

async function seeded(sid = 'sess-A', title?: string) {
  const h = makeHarness({ sessions: [{ id: sid, title, inspection: okInspection() }] })
  cleanups.push(h.cleanup)
  const manual = await pairManual(h.host.control, sid, 's07-' + sid.toLowerCase(), true)
  cleanups.push(async () => manual.close())
  expect((await submitAndWait(manual, 'seed-' + sid, 'seed')).state).toBe('completed')
  return { h, manual }
}

describe('s07 · 记住这台电脑 · 宿主竞态与出口', () => {
  it('S07-H1 点确认的同时会话切到完全访问：宿主须二次复检，拒绝且不留盘上授权', async () => {
    const { h } = await seeded()
    const stub = h.sessions.get('sess-A')!
    // First inspect (the pre-write check) sees a compliant mode; the user flips to
    // danger-full-access while the remembered listener is being opened.
    let calls = 0
    Object.defineProperty(stub, 'inspection', {
      configurable: true,
      get: () => (++calls === 1 ? okInspection() : danger()),
    })
    let outcome = 'resolved'
    try { await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') }) } catch { outcome = 'rejected' }
    const onDisk = loadDevice(h.deviceDir)
    expect({ outcome, onDisk: onDisk ? { sessionId: onDisk.sessionId, write: onDisk.write } : undefined })
      .toEqual({ outcome: 'rejected', onDisk: undefined })
  })

  it('S07-H2 记住后面板视图白名单：remember/grant 只含允许字段，全文不含 id/key/管道名', async () => {
    const { h } = await seeded('sess-A', '日常研发')
    const view = await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    const disk = loadDevice(h.deviceDir)!
    expect(disk).toBeDefined()
    const rememberKeys = ['grant', 'hasCompletedJob', 'eligible', 'ineligibleReason', 'canReRemember', 'needsRememberedArg', 't3ConfigSnippet']
    const grantKeys = ['sessionId', 'sessionLabel', 'isCurrentSession', 'write', 'rememberedAt']
    expect(Object.keys(view.remember!).filter(k => !rememberKeys.includes(k))).toEqual([])
    expect(Object.keys(view.remember!.grant!).filter(k => !grantKeys.includes(k))).toEqual([])
    const text = JSON.stringify(view)
    for (const s of secretsOf(disk)) expect(text).not.toContain(s)
    // The other session's panel (same owner) also reads the host-wide grant without secrets.
    const read = await h.host.control('sess-A', { kind: 'read' })
    for (const s of secretsOf(disk)) expect(JSON.stringify(read)).not.toContain(s)
  })

  it('S07-H3 错误文案出口：拒绝路径的 message/code 只含错误码，不含 id/key/管道名', async () => {
    const { h } = await seeded()
    await h.host.control('sess-A', { kind: 'remember', allowSend: false, version: await rv(h.host, 'sess-A') })
    const disk = loadDevice(h.deviceDir)!
    const errors: unknown[] = []
    for (const [sid, cmd] of [
      ['sess-missing', { kind: 'remember', allowSend: true }],
      ['sess-A', { kind: 'remember', allowSend: 'yes' }],
      ['sess-A', { kind: 'pair', id: 'stale', accept: true, allowSend: true }],
    ] as Array<[string, unknown]>) {
      try { await h.host.control(sid, cmd) } catch (e) { errors.push(e) }
    }
    expect(errors.length).toBe(3)
    for (const e of errors) {
      const err = e as { message?: string; code?: string }
      expect(err.message ?? '').toMatch(/^[A-Z][A-Z0-9_]{2,60}$|^[\w .:,'-]{1,120}$/)
      const flat = `${err.message ?? ''} ${err.code ?? ''} ${JSON.stringify(e)}`
      for (const s of secretsOf(disk)) expect(flat).not.toContain(s)
    }
  })

  it('S07-H4 非所有者入口：已中止的所有者信号、无 peer、伪造主体都不能记住或撤销', async () => {
    const { h } = await seeded()
    expect(h.remote).toBeDefined()
    const aborted = new AbortController(); aborted.abort()
    for (const peer of [
      { principal: { kind: 'owner' }, signal: aborted.signal },
      undefined,
      { principal: { kind: 'delegate' }, signal: new AbortController().signal },
      { principal: { kind: 'Owner' }, signal: new AbortController().signal },
    ]) {
      h.setPeer(peer)
      await expect(h.remote!.request('sess-A', { kind: 'remember', allowSend: true })).rejects.toThrow()
      await expect(h.remote!.request('sess-A', { kind: 'forgetDevice' })).rejects.toThrow()
    }
    h.setPeer(h.browserPeer)
    expect(loadDevice(h.deviceDir)).toBeUndefined()
    // A non-browserPeer owner object (forged in-process principal) is not the local owner either.
    h.setPeer({ principal: { kind: 'owner' }, signal: new AbortController().signal })
    await expect(h.remote!.request('sess-A', { kind: 'remember', allowSend: true })).rejects.toThrow()
    h.setPeer(h.browserPeer)
    expect(loadDevice(h.deviceDir)).toBeUndefined()
  })

  it('S07-H5 两个会话同时点记住：只留一处授权，内存与盘一致，落败方的旧授权不再可用', async () => {
    const h = makeHarness({ sessions: [
      { id: 'sess-A', inspection: okInspection() },
      { id: 'sess-B', inspection: okInspection() },
    ] })
    cleanups.push(h.cleanup)
    const a = await pairManual(h.host.control, 'sess-A', 's07-ra', true)
    cleanups.push(async () => a.close())
    const b = await pairManual(h.host.control, 'sess-B', 's07-rb', true)
    cleanups.push(async () => b.close())
    expect((await submitAndWait(a, 'ra-1', 'a')).state).toBe('completed')
    expect((await submitAndWait(b, 'rb-1', 'b')).state).toBe('completed')
    // 0.2.21 (T3-1): both clicked on the same view: serialized; the later one is stale and refused, then
    // retried on the refreshed view (last confirm wins, as before).
    const seen = await rv(h.host, 'sess-A')
    const [ra, rb] = await Promise.allSettled([
      h.host.control('sess-A', { kind: 'remember', allowSend: true, version: seen }),
      h.host.control('sess-B', { kind: 'remember', allowSend: false, version: seen }),
    ])
    expect(ra.status).toBe('fulfilled')
    expect(rb.status).toBe('rejected')
    expect(String((rb as PromiseRejectedResult).reason?.message)).toContain('STALE_REMEMBER_VIEW')
    await h.host.control('sess-B', { kind: 'remember', allowSend: false, version: await rv(h.host, 'sess-B') })
    const disk = loadDevice(h.deviceDir)!
    expect(disk.sessionId).toBe('sess-B') // serialized by withDeviceLock: last confirm wins
    expect(disk.write).toBe(false)
    const va = await h.host.control('sess-A', { kind: 'read' })
    const vb = await h.host.control('sess-B', { kind: 'read' })
    expect(va.remembered).toBeUndefined()
    expect(vb.remembered).toBe(true)
    expect(va.remember?.grant).toMatchObject({ sessionId: 'sess-B', isCurrentSession: false, write: false })
    expect(vb.allowSend).toBe(true) // manual B link keeps its own write; remembered grant is read-only
    expect(vb.remember?.grant?.write).toBe(false)
  })
})
