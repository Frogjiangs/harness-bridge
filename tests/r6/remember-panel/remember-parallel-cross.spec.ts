/**
 * 0.2.20 · Cross-integration tests for in-panel one-click 「记住这台电脑」 × parallel work sessions:
 * 1. Revoking (`forgetDevice`) withdraws queued worker tasks (`cancelled/NOT_SENT`) AND stops running
 *    worker tasks within < 1 s.
 * 2. Downgrading to read-only (`remember { allowSend: false }`) withdraws queued worker tasks AND
 *    stops running worker tasks within < 1 s.
 * 3. Switching remembered session from A to B stops A's worker tasks, does NOT carry A's work sessions
 *    over to B (`view.workers` isolated, T3 targeting A's old worker on B gets `BOUND_SESSION_ONLY`),
 *    and lets B open its own isolated work sessions.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { createDesktopHost, type DesktopPort } from '../../../src/desktop.ts'
import { DesktopClient } from '../../../src/desktop-client.ts'
import type { DesktopAgent, DesktopInspection, DesktopResult } from '../../../src/desktop-agent.ts'
import { RememberedClient } from '../../../src/remembered-client.ts'
import { JobStore } from '../../../src/store.ts'
import type { WorkerHost } from '../../../src/workers.ts'
import type { BridgeView } from '../../../src/client/remote.ts'

// 0.2.21 (T3-1): a remember request must name the version of the view it was made from; read it first.
const rv = async (host: { control(id: string, c: never): Promise<unknown> }, id: string) => {
  try { return ((await host.control(id, { kind: 'read' } as never)) as { rememberVersion?: number } | undefined)?.rememberVersion } catch { return undefined }
}


type SessionState = {
  id: string
  title: string
  inspection: DesktopInspection
  mode: string
  userMessages: number
  runHandler?: (text: string, signal: AbortSignal, emit: (type: string, data: unknown) => void) => Promise<DesktopResult>
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

function makeParallelRememberHarness(initial: Array<{ id: string; title: string }>) {
  const root = mkdtempSync(join(tmpdir(), 'hb-0220-rem-par-'))
  const deviceDir = join(root, 'dsh', 'state', 'harness-bridge')
  mkdirSync(deviceDir, { recursive: true })
  const db = new JobStore(join(deviceDir, 'live-desktop-jobs.sqlite'))

  const sessions = new Map<string, SessionState>(initial.map(s => [s.id, {
    id: s.id,
    title: s.title,
    mode: 'workspace-write',
    userMessages: 0,
    inspection: { available: true, busy: false, model: 'flash-1214', provider: 'smart-flash-live' },
  }]))

  let workerSeq = 0
  let workerRunHandler: SessionState['runHandler']
  const abortedWorkers: Array<{ sessionId: string; at: number }> = []

  const browserPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const ctx = new Context()
  const rootAny = ctx as unknown as { provide(name: string, value: unknown, immediate?: boolean): void }
  rootAny.provide('connection', { allowsRemoteAuthorities: false, browserPeer }, true)
  rootAny.provide('typert', { register() {} }, true)
  rootAny.provide('typertGateway', { registerService() {}, register() {} }, true)
  rootAny.provide('sessions', {
    get(sid: string) {
      const s = sessions.get(String(sid))
      return s ? { id: s.id, header: { title: s.title } } : undefined
    },
  }, true)
  rootAny.provide('agents', {
    get(sid: string) { return sessions.has(String(sid)) ? { id: sid } : undefined },
  }, true)
  rootAny.provide('sessionController', {
    resolveAgent: async (sid: string) => ({ agent: sessions.has(sid) ? { session: { id: sid } } : undefined }),
  }, true)
  Object.defineProperty(ctx, 'invocation', { configurable: true, get: () => ({ peer: browserPeer }) })

  const workerHost: WorkerHost = {
    async create(input) {
      const parent = sessions.get(input.like)
      const wid = `worker-${input.like}-${++workerSeq}`
      sessions.set(wid, {
        id: wid,
        title: input.title,
        mode: parent?.mode ?? 'workspace-write',
        userMessages: 0,
        inspection: { available: true, busy: false, model: input.model, provider: input.provider },
      })
      return wid
    },
    modeOf(id) { return sessions.get(id)?.mode },
    cwdOf() { return root },
    setMode(id, mode) {
      const s = sessions.get(id)
      if (s) s.mode = mode
    },
    live(id) { return sessions.has(id) },
    async reopen() {},
    archived() { return false },
    async userMessages(id) { return sessions.get(id)?.userMessages },
    titleOf(id) { return sessions.get(id)?.title },
    async archive() {},
  }

  const agent: DesktopAgent = {
    inspect(sessionId: string): DesktopInspection {
      const s = sessions.get(sessionId)
      if (!s) return { available: false, busy: false, model: '', provider: '', reason: 'session-not-live' }
      return { ...s.inspection }
    },
    async run(sessionId, text, signal, emit) {
      const s = sessions.get(sessionId)!
      s.userMessages++
      const handler = s.runHandler ?? (sessionId.startsWith('worker-') ? workerRunHandler : undefined)
      if (handler) {
        signal.addEventListener('abort', () => {
          if (sessionId.startsWith('worker-')) abortedWorkers.push({ sessionId, at: Date.now() })
        }, { once: true })
        return handler(text, signal, emit)
      }
      emit('progress', { phase: 'started' })
      emit('text', { delta: `ok:${text}` })
      return { stopReason: 'end_turn', text: `ok:${text}` }
    },
  }

  const port: DesktopPort = {
    agent,
    live: true,
    scope: 'live:',
    workerHost: () => workerHost,
    flashTotal: () => 5,
    route: async () => ({ mode: 'auto', simulation: false }),
    snapshot: async () => ({ mode: 'auto', simulation: false }),
  }

  const host = createDesktopHost(ctx, port, db, Date.now, deviceDir)
  const clients: Array<DesktopClient | RememberedClient> = []

  cleanups.push(async () => {
    for (const c of clients) c.close()
    await host.close()
    await ctx.fiber.dispose().catch(() => {})
    db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })

  async function seedCompletedJob(sid: string, alias: string, reqId: string) {
    const enabled = await host.control(sid, { kind: 'enable', alias })
    const manual = new DesktopClient('subscription')
    clients.push(manual)
    await manual.handle({ kind: 'pair', alias: enabled.alias })
    let pending: BridgeView['pending']
    for (let i = 0; i < 60; i++) {
      const v = await host.control(sid, { kind: 'read' })
      if (v.pending) { pending = v.pending; break }
      await new Promise(r => setTimeout(r, 15))
    }
    expect(pending).toBeDefined()
    await host.control(sid, { kind: 'pair', id: pending!.id, accept: true, allowSend: true })
    for (let i = 0; i < 60; i++) {
      const st = await manual.handle({ kind: 'connection' }) as { paired?: boolean }
      if (st.paired) break
      await new Promise(r => setTimeout(r, 15))
    }
    const sub = await manual.handle({ kind: 'submit', requestId: reqId, text: `seed ${sid}` }) as { id: string }
    for (let i = 0; i < 60; i++) {
      const cur = await manual.handle({ kind: 'status', id: sub.id }) as { state: string }
      if (cur.state === 'completed') break
      await new Promise(r => setTimeout(r, 15))
    }
    manual.close()
  }

  function connectRemembered() {
    const c = new RememberedClient(deviceDir)
    clients.push(c)
    return c
  }

  return {
    db, host, deviceDir, sessions, abortedWorkers,
    setWorkerHandler(fn: SessionState['runHandler']) { workerRunHandler = fn },
    seedCompletedJob,
    connectRemembered,
  }
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const v = fn()
    if (v !== undefined) return v
    await new Promise(r => setTimeout(r, 15))
  }
  throw Error('timed out waiting for condition')
}

describe('0.2.20 · in-panel remember × parallel work sessions', () => {
  it('forgetDevice and read-only downgrade both withdraw queued worker tasks and stop running worker tasks within < 1 s', async () => {
    const h = makeParallelRememberHarness([{ id: 'sess-A', title: '主会话 A' }])
    await h.seedCompletedJob('sess-A', 'a-manual', 'seed-A')

    // One-click remember in panel + turn parallel on (max 1 worker slot so 2nd worker task queues!).
    await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    await h.host.control('sess-A', { kind: 'parallel', enabled: true, max: 1 })

    let runningCount = 0
    h.setWorkerHandler((_text, signal, emit) => new Promise<DesktopResult>(resolve => {
      runningCount++
      emit('progress', { phase: 'started' })
      const done = () => {
        runningCount--
        resolve({ stopReason: 'cancelled', text: '' })
      }
      if (signal.aborted) { done(); return }
      signal.addEventListener('abort', done, { once: true })
    }))

    const t3 = h.connectRemembered()
    const wRun1 = await t3.handle({ kind: 'submit', requestId: 'w-run-1', text: 'long worker 1', sessionId: 'new' }) as { id: string }
    const wQueue1 = await t3.handle({ kind: 'submit', requestId: 'w-queue-1', text: 'queued worker 1', sessionId: 'new' }) as { id: string }

    await waitFor(() => (h.db.get('live:sess-A', wRun1.id)?.state === 'running' ? true : undefined))
    expect(h.db.get('live:sess-A', wQueue1.id)?.state).toBe('queued')

    // 1) Downgrade to read-only: queued worker task withdrawn immediately, running worker task stops in < 1 s!
    const tDown = Date.now()
    await h.host.control('sess-A', { kind: 'remember', allowSend: false, version: await rv(h.host, 'sess-A') })
    await waitFor(() => (runningCount === 0 ? true : undefined), 1000)
    const downElapsed = Date.now() - tDown

    expect(downElapsed).toBeLessThan(1000)
    expect(h.db.get('live:sess-A', wQueue1.id)?.state).toBe('cancelled')
    expect(h.db.get('live:sess-A', wQueue1.id)?.error).toBe('NOT_SENT')
    expect(h.db.get('live:sess-A', wRun1.id)?.state).not.toBe('running')

    // Read-only grant can no longer submit to work sessions.
    const t3Ro = h.connectRemembered()
    await expect(t3Ro.handle({ kind: 'submit', requestId: 'w-ro-denied', text: 'nope', sessionId: 'new' })).rejects.toThrow()

    // 2) Re-grant allowSend, start another running + queued worker pair, then REVOKE via forgetDevice.
    await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    const t3Again = h.connectRemembered()
    const wRun2 = await t3Again.handle({ kind: 'submit', requestId: 'w-run-2', text: 'long worker 2', sessionId: 'new' }) as { id: string }
    const wQueue2 = await t3Again.handle({ kind: 'submit', requestId: 'w-queue-2', text: 'queued worker 2', sessionId: 'new' }) as { id: string }
    await waitFor(() => (h.db.get('live:sess-A', wRun2.id)?.state === 'running' ? true : undefined))
    expect(h.db.get('live:sess-A', wQueue2.id)?.state).toBe('queued')

    const tRevoke = Date.now()
    await h.host.control('sess-A', { kind: 'forgetDevice' })
    await waitFor(() => (runningCount === 0 ? true : undefined), 1000)
    const revokeElapsed = Date.now() - tRevoke

    expect(revokeElapsed).toBeLessThan(1000)
    expect(h.db.get('live:sess-A', wQueue2.id)?.state).toBe('cancelled')
    expect(h.db.get('live:sess-A', wQueue2.id)?.error).toBe('NOT_SENT')
    expect(h.db.get('live:sess-A', wRun2.id)?.state).not.toBe('running')
  })

  it('switching remembered session from A to B stops A workers and never carries A work sessions over to B', async () => {
    const h = makeParallelRememberHarness([
      { id: 'sess-A', title: '主会话 A' },
      { id: 'sess-B', title: '主会话 B' },
    ])
    await h.seedCompletedJob('sess-A', 'a-manual', 'seed-A')
    await h.seedCompletedJob('sess-B', 'b-manual', 'seed-B')

    // Remember A + enable parallel + create an idle work session `wA` AND a running+queued pair on A.
    await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    await h.host.control('sess-A', { kind: 'parallel', enabled: true, max: 2 })
    const t3A = h.connectRemembered()
    const jDoneA = await t3A.handle({ kind: 'submit', requestId: 'wA-done', text: 'first on A', sessionId: 'new' }) as { id: string }
    const doneRowA = await waitFor(() => {
      const row = h.db.get('live:sess-A', jDoneA.id)
      return row?.state === 'completed' ? row : undefined
    })
    const workerA = doneRowA.sessionId!
    expect(workerA).toMatch(/^worker-sess-A-/)

    // Now start a slow worker job on A so we also prove switch stops A's running worker within < 1 s.
    let runningA = 0
    h.setWorkerHandler((_text, signal, emit) => new Promise<DesktopResult>(resolve => {
      runningA++
      emit('progress', { phase: 'started' })
      const done = () => { runningA--; resolve({ stopReason: 'cancelled', text: '' }) }
      if (signal.aborted) { done(); return }
      signal.addEventListener('abort', done, { once: true })
    }))
    const jRunA = await t3A.handle({ kind: 'submit', requestId: 'wA-run', text: 'slow on A', sessionId: workerA }) as { id: string }
    await waitFor(() => (h.db.get('live:sess-A', jRunA.id)?.state === 'running' ? true : undefined))

    // Owner switches remembered grant to session B!
    const tSwitch = Date.now()
    const viewB = await h.host.control('sess-B', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-B') })
    await waitFor(() => (runningA === 0 ? true : undefined), 1000)
    expect(Date.now() - tSwitch).toBeLessThan(1000)

    // Session B's workers list MUST NOT contain A's work session.
    expect(viewB.remember?.grant?.sessionId).toBe('sess-B')
    expect((viewB.workers ?? []).map(w => w.sessionId)).not.toContain(workerA)

    // Enable parallel on B and connect T3 to B: trying to target A's old worker MUST fail with BOUND_SESSION_ONLY!
    await h.host.control('sess-B', { kind: 'parallel', enabled: true, max: 2 })
    h.setWorkerHandler(undefined)
    const t3B = h.connectRemembered()
    await expect(
      t3B.handle({ kind: 'submit', requestId: 'cross-A-from-B', text: 'steal worker A', sessionId: workerA }),
    ).rejects.toThrow(/BOUND_SESSION_ONLY/)

    // B opens its own isolated work session cleanly.
    const jOnB = await t3B.handle({ kind: 'submit', requestId: 'wB-own', text: 'work on B', sessionId: 'new' }) as { id: string }
    const doneRowB = await waitFor(() => {
      const row = h.db.get('live:sess-B', jOnB.id)
      return row?.state === 'completed' ? row : undefined
    })
    expect(doneRowB.sessionId).toMatch(/^worker-sess-B-/)
    expect(doneRowB.sessionId).not.toBe(workerA)
  })
})

import { existsSync, type PathLike } from 'node:fs'
import { vi } from 'vitest'
import { deviceRecordPath } from '../../../src/remembered-device.ts'
import { parseAction } from '../../../src/client/remote.ts'

const heldGrant = vi.hoisted(() => ({ path: undefined as string | undefined, hits: 0, read: false }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      if (heldGrant.read && args[0] === heldGrant.path) throw Object.assign(Error('EBUSY: read'), { code: 'EBUSY' })
      return fs.readFileSync(...args)
    },
    unlinkSync(path: PathLike) {
      if (path !== heldGrant.path) return fs.unlinkSync(path)
      heldGrant.hits++
      throw Object.assign(Error('EBUSY: resource busy or locked, unlink'), { code: 'EBUSY', syscall: 'unlink', path })
    },
  }
})

it.each(['sess-A', 'sess-B'])('清理残留只删确认过的旧记录，即使 %s 已重新记住也不动新授权', async next => {
  const a = 'sess-A', b = 'sess-B'
  const h = makeParallelRememberHarness([{ id: a, title: '主会话 A' }, { id: b, title: '主会话 B' }])
  await h.seedCompletedJob(a, 'm-a', 'seed-A')
  await h.seedCompletedJob(b, 'm-b', 'seed-B')
  const remember = async (id: string) => h.host.control(id, { kind: 'remember', allowSend: true, version: await rv(h.host, id) })
  await remember(a)
  heldGrant.path = deviceRecordPath(h.deviceDir)
  try {
    await expect(h.host.control(a, { kind: 'forgetDevice' })).rejects.toThrow('DEVICE_CLEANUP_FAILED')
  } finally { heldGrant.path = undefined; heldGrant.hits = 0 }
  const pending = await h.host.control(a, { kind: 'read' })
  expect(pending.remember?.cleanupPending).toBe(true)
  const old = { kind: 'clear-revoked', version: pending.rememberVersion! } as const
  const newer = await remember(next)
  expect(newer.remembered).toBe(true)
  expect(newer.remember?.cleanupPending).not.toBe(true)
  expect(parseAction(old)).toEqual(old)
  await expect(h.host.control(a, old)).rejects.toThrow('STALE_REMEMBER_VIEW')
  expect((await h.host.control(next, { kind: 'read' })).remember?.grant).toEqual(newer.remember?.grant)
  await expect(h.connectRemembered().handle({ kind: 'health' })).resolves.toMatchObject({ ready: true, write: true })
})

it('面板撤销遇到授权文件占用时仍撤回排队任务、叫停运行任务，解除占用后可重试清除', async () => {
  const sid = 'sess-A', scope = 'live:sess-A'
  const h = makeParallelRememberHarness([{ id: sid, title: '主会话 A' }])
  await h.seedCompletedJob(sid, 'a-manual', 'seed-A')
  await h.host.control(sid, { kind: 'remember', allowSend: true, version: await rv(h.host, sid) })
  await h.host.control(sid, { kind: 'parallel', enabled: true, max: 1 })

  const sent: string[] = []
  h.setWorkerHandler((text, signal, emit) => new Promise<DesktopResult>(resolve => {
    sent.push(text)
    emit('progress', { phase: 'started' })
    const stop = () => resolve({ stopReason: 'cancelled', text: '' })
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  }))
  const t3 = h.connectRemembered()
  const submit = (requestId: string) => t3.handle({ kind: 'submit', sessionId: 'new', requestId, text: requestId }) as Promise<{ id: string }>
  const running = await submit('worker-running')
  await waitFor(() => sent[0])
  const worker = h.db.get(scope, running.id)
  expect(worker).toMatchObject({ state: 'running', sessionId: expect.stringMatching(/^worker-sess-A-/) })
  const queued = await submit('worker-queued')
  expect(h.db.get(scope, queued.id)?.state).toBe('queued')
  expect(h.abortedWorkers).toHaveLength(0)

  const file = deviceRecordPath(h.deviceDir)
  heldGrant.path = file
  try {
    const start = Date.now()
    await expect(h.host.control(sid, { kind: 'forgetDevice' })).rejects.toThrow()
    expect(heldGrant.hits).toBeGreaterThan(0)
    expect(existsSync(file)).toBe(true)
    // 先看执行端和任务记录，避免刷新或重试掩盖漏停。
    expect.soft(h.db.get(scope, queued.id)).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
    const stopped = await waitFor(() => h.abortedWorkers[0], 1000)
    expect(stopped.sessionId).toBe(worker!.sessionId)
    expect(stopped.at - start).toBeLessThan(1000)
    expect(h.db.get(scope, running.id)).toMatchObject({ state: 'uncertain', error: 'PAIR_REVOKED' })
    await expect(submit('worker-after-revoke')).rejects.toThrow()
    expect(h.db.hasRequest(scope, 'worker-after-revoke')).toBe(false)
  } finally {
    heldGrant.path = undefined
    heldGrant.hits = 0
  }

  const cleared = await h.host.control(sid, { kind: 'forgetDevice' })
  expect(existsSync(file)).toBe(false)
  expect(cleared.remember?.grant).toBeUndefined()
  expect(sent).toEqual(['worker-running'])
})

it('A 停用遇到 EBUSY 后，迟到的清理不能撤销 B 的新授权或叫停 B 的任务', async () => {
  const { loadDevice, stillEnrolled } = await import('../../../src/remembered-device.ts')
  const a = 'sess-A', b = 'sess-B'
  const h = makeParallelRememberHarness([{ id: a, title: '主会话 A' }, { id: b, title: '主会话 B' }])
  await h.seedCompletedJob(a, 'a-manual', 'seed-A')
  await h.seedCompletedJob(b, 'b-manual', 'seed-B')
  await h.host.control(a, { kind: 'remember', allowSend: true, version: await rv(h.host, a) })

  heldGrant.path = deviceRecordPath(h.deviceDir)
  try {
    await h.host.control(a, { kind: 'disable' }).catch(error => {
      expect(error.message).toMatch(/EBUSY|DEVICE_CLEANUP_FAILED/)
    })
    expect(heldGrant.hits).toBeGreaterThan(0)
    expect(await h.host.control(a, { kind: 'read' })).toMatchObject({
      enabled: false, remember: { grant: { sessionId: a, isCurrentSession: true } },
    })
  } finally {
    heldGrant.path = undefined
    heldGrant.hits = 0
  }

  await h.host.control(b, { kind: 'remember', allowSend: true, version: await rv(h.host, b) })
  const grantB = loadDevice(h.deviceDir)
  expect(grantB?.sessionId).toBe(b)
  await h.host.control(b, { kind: 'parallel', enabled: true, max: 1 })
  let finish: (() => void) | undefined
  h.setWorkerHandler((_text, signal, emit) => new Promise<DesktopResult>(resolve => {
    emit('progress', { phase: 'started' })
    finish = () => resolve({ stopReason: 'end_turn', text: 'done' })
    const stop = () => resolve({ stopReason: 'cancelled', text: '' })
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  }))
  const t3B = h.connectRemembered()
  const { id } = await t3B.handle({ kind: 'submit', sessionId: 'new', requestId: 'running-B', text: 'work on B' }) as { id: string }
  const complete = await waitFor(() => finish)
  expect(h.db.get('live:sess-B', id)?.state).toBe('running')

  // 不刷新 A，直接送达旧面板的清理请求。宿主可以提示过期，也可以忽略。
  await h.host.control(a, { kind: 'forgetDevice' }).catch(error => {
    expect(error.message).toBe('STALE_REMEMBER_VIEW')
  })
  expect.soft(stillEnrolled(h.deviceDir, grantB!)).toBe(true)
  expect.soft(h.abortedWorkers).toHaveLength(0)
  await expect(t3B.handle({ kind: 'status', id })).resolves.toMatchObject({ state: 'running' })
  complete()
  await waitFor(() => h.db.get('live:sess-B', id)?.state === 'completed' ? true : undefined)
  await expect(h.connectRemembered().handle({ kind: 'status', id })).resolves.toMatchObject({ state: 'completed' })
})

it.each(['disable', 'forgetDevice'] as const)('授权文件被独占，监视器先叫停任务后，面板 %s 仍只标记原授权', async kind => {
  const { loadDevice } = await import('../../../src/remembered-device.ts')
  const sid = 'sess-A', scope = 'live:sess-A'
  const h = makeParallelRememberHarness([{ id: sid, title: '主会话 A' }])
  const remember = async () => h.host.control(sid, { kind: 'remember', allowSend: true, version: await rv(h.host, sid) })
  await h.seedCompletedJob(sid, 'a-manual', 'seed-A')
  await remember()
  const original = loadDevice(h.deviceDir)?.id
  expect(original).toBeDefined()
  await h.host.control(sid, { kind: 'parallel', enabled: true, max: 1 })

  let running: AbortSignal | undefined
  h.setWorkerHandler((_text, signal, emit) => new Promise<DesktopResult>(resolve => {
    running = signal
    emit('progress', { phase: 'started' })
    const stop = () => resolve({ stopReason: 'cancelled', text: '' })
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  }))
  const { id } = await h.connectRemembered().handle({
    kind: 'submit', sessionId: 'new', requestId: 'watch-lock', text: 'hold',
  }) as { id: string }
  const signal = await waitFor(() => running)
  expect(signal.aborted).toBe(false)
  const worker = h.db.get(scope, id)
  expect(worker?.state).toBe('running')

  heldGrant.path = deviceRecordPath(h.deviceDir)
  heldGrant.read = true
  try {
    // 不刷新面板，也不向宿主发请求，先等监视器独立叫停执行端。
    const stopped = await waitFor(() => h.abortedWorkers[0])
    expect(stopped.sessionId).toBe(worker!.sessionId)
    expect(h.db.get(scope, id)).toMatchObject({ state: 'uncertain', error: 'PAIR_REVOKED' })
    expect(h.db.setting('live:', 'revoked-device')).not.toBe(original)
    await h.host.control(sid, { kind }).catch(error => {
      expect(error.message).toBe('DEVICE_CLEANUP_FAILED')
    })
    expect(h.db.setting('live:', 'revoked-device')).toBe(original)
  } finally {
    heldGrant.read = false
    heldGrant.path = undefined
    heldGrant.hits = 0
  }

  expect(loadDevice(h.deviceDir)?.id).toBe(original)
  if (kind === 'disable') await h.host.control(sid, { kind: 'enable', alias: 'a-manual' })
  const renewed = await remember()
  const next = loadDevice(h.deviceDir)?.id
  expect(next).toBeDefined()
  expect(next).not.toBe(original)
  expect(h.db.setting('live:', 'revoked-device')).not.toBe(next)
  expect(renewed.remember?.cleanupPending).not.toBe(true)
  await expect(h.connectRemembered().handle({ kind: 'health' })).resolves.toMatchObject({ ready: true, write: true })
})
