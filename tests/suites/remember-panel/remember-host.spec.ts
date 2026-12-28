/**
 * 0.2.20 · In-panel one-click 「记住这台电脑」 end-to-end host, authority, concurrency,
 * atomic persistence, and owner-device.mjs interop tests.
 */
import {execFileSync} from 'node:child_process'
import {chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs'
import {platform, tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {Context} from '@deepseek-ai/cordis'
import {afterEach, describe, expect, it} from 'vitest'
import {assertCommand} from '../../../src/commands.ts'
import {createDesktopHost, type DesktopPort} from '../../../src/desktop.ts'
import {DesktopClient} from '../../../src/desktop-client.ts'
import type {DesktopAgent, DesktopInspection, DesktopResult} from '../../../src/desktop-agent.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {
  deviceRecordPath, loadDevice, saveDevice,
} from '../../../src/remembered-device.ts'
import {JobStore} from '../../../src/store.ts'
import type {BridgeView} from '../../../src/client/remote.ts'

// 0.2.21 (T3-1): a remember request must name the version of the view it was made from; read it first.
const rv = async (host: { control(id: string, c: never): Promise<unknown> }, id: string) => {
  try { return ((await host.control(id, { kind: 'read' } as never)) as { rememberVersion?: number } | undefined)?.rememberVersion } catch { return undefined }
}

/** Production rejects group/world-readable records on POSIX (0600); keep fixtures at 0600/0700
 * regardless of umask. chmod is best-effort on Windows and filesystems without POSIX modes. */
function pinMode(path: string, mode: number): void {
  if (platform() === 'win32') return
  try { chmodSync(path, mode) } catch { /* filesystem without POSIX modes */ }
}


const OWNER_DEVICE = fileURLToPath(new URL('../../../scripts/owner-device.mjs', import.meta.url))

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
  mkdirSync(deviceDir, { recursive: true, mode: 0o700 })
  pinMode(deviceDir, 0o700)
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
  mkdirSync(connectorDir, { recursive: true })
  writeFileSync(join(connectorDir, 'dsh-bridge.mjs'), '// stub connector\n', 'utf8')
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
  const existing = await control(sid, { kind: 'read' })
  const enabled = existing.enabled && existing.alias ? existing : await control(sid, { kind: 'enable', alias })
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

describe('0.2.20 · 一键记住这台电脑（宿主、授权边界、并发与原子持久化）', () => {
  // 0.4.86: a title over 64 characters used to vanish, so another session's panel could only say 主会话（未命名）.
  it.each([
    ['正好 64 个字符，原样', '甲'.repeat(64), '甲'.repeat(64)],
    ['超过 64 个字符，截短并带省略号', '甲'.repeat(65), '甲'.repeat(63) + '…'],
    ['表情不切成半个', '🙂'.repeat(80), '🙂'.repeat(63) + '…'],
    ['截断处不留空格', '甲'.repeat(60) + '   ' + '乙'.repeat(20), '甲'.repeat(60) + '…'],
  ])('会话名 %s', async (_, title, shown) => {
    const h = makeHarness({ sessions: [
      { id: 'sess-A', title, inspection: okInspection() },
      { id: 'sess-B', title: '另一个会话', inspection: okInspection() },
    ] })
    cleanups.push(h.cleanup)
    const manual = await pairManual(h.host.control, 'sess-A', 'dev-long', true)
    cleanups.push(async () => manual.close())
    await submitAndWait(manual, 'req-long', 'first task')
    await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    for (const id of ['sess-A', 'sess-B']) {
      const label = (await h.host.control(id, { kind: 'read' })).remember?.grant?.sessionLabel
      expect(label, id).toBe(shown)
      expect([...label!].length).toBeLessThanOrEqual(64)
    }
  })

  it('requires a completed live job, takes effect immediately without restart or dropping manual link, and emits connector/current T3 snippet', async () => {
    const fixedNow = Date.UTC(2026, 11, 16, 13, 15, 0)
    const h = makeHarness({
      sessions: [{ id: 'sess-A', title: '日常研发', inspection: okInspection() }],
      now: () => fixedNow,
    })
    cleanups.push(h.cleanup)

    const manual = await pairManual(h.host.control, 'sess-A', 'dev-a', true)
    cleanups.push(async () => manual.close())

    // Before any completed job: cannot remember.
    const before = await h.host.control('sess-A', { kind: 'read' })
    expect(before.remember?.hasCompletedJob).toBe(false)
    expect(before.remember?.eligible).toBe(false)
    expect(before.remember?.ineligibleReason).toBe('no-completed-job')
    await expect(h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })).rejects.toThrow('CONFIRMED_LIVE_JOB_REQUIRED')
    expect(loadDevice(h.deviceDir)).toBeUndefined()

    // Complete 1 live job over the manual connection.
    const done1 = await submitAndWait(manual, 'req-1', 'first task')
    expect(done1.state).toBe('completed')

    const ready = await h.host.control('sess-A', { kind: 'read' })
    expect(ready.remember?.hasCompletedJob).toBe(true)
    expect(ready.remember?.eligible).toBe(true)
    expect(ready.remember?.grant).toBeUndefined()

    // Owner clicks Remember (allowSend: true): immediate effect, no restart, manual link stays alive.
    const after = await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    expect(after.remembered).toBe(true)
    expect(after.connected).toBe(true)
    expect(after.remember?.grant).toEqual({
      sessionId: 'sess-A', sessionLabel: '日常研发', isCurrentSession: true, write: true, rememberedAt: fixedNow,
    })
    // Secrets never leak into BridgeView.
    const disk = loadDevice(h.deviceDir)!
    expect(disk).toBeDefined()
    expect(disk.rememberedAt).toBe(fixedNow)
    const serialized = JSON.stringify(after)
    expect(serialized).not.toContain(disk.id)
    expect(serialized).not.toContain(disk.key.toString('base64url'))

    // Manual connection is NOT connected via --remembered -> guidance snippet points to connector/current with --remembered.
    expect(after.remember?.needsRememberedArg).toBe(true)
    expect(after.remember?.t3ConfigSnippet).toBeDefined()
    const parsedSnippet = JSON.parse(after.remember!.t3ConfigSnippet!)
    expect(parsedSnippet.mcpServers['dsh-bridge'].args).toEqual([join(h.connectorDir, 'dsh-bridge.mjs'), '--remembered'])
    expect(parsedSnippet.mcpServers['dsh-bridge'].env.DSH_HOME).toBe(h.home)

    // Current manual connection did NOT drop and can still execute a job.
    const done2 = await submitAndWait(manual, 'req-2', 'still alive on manual')
    expect(done2.state).toBe('completed')

    // A brand-new RememberedClient connects IMMEDIATELY without restarting DSH!
    const remClient = new RememberedClient(h.deviceDir)
    cleanups.push(async () => remClient.close())
    const health = await remClient.handle({ kind: 'health' }) as { paired: boolean; remembered: boolean; allowSend: boolean }
    expect(health).toMatchObject({ paired: true, remembered: true, allowSend: true })
    const done3 = await submitAndWait(remClient, 'req-3', 'via remembered immediately')
    expect(done3.state).toBe('completed')

    // No temp files leaked in state directory.
    expect(readdirSync(h.deviceDir).filter(f => f.endsWith('.tmp'))).toEqual([])
  })

  it('stops running main-session remembered jobs within 1s (no next step, uncertain) on downgrade/revoke, cancels unsent jobs, and supports re-remembering', async () => {
    let releaseBusy: (() => void) | undefined
    let activeHolds = 0
    let step2Count = 0
    const h = makeHarness({
      sessions: [{
        id: 'sess-A',
        inspection: okInspection(),
        runHandler: async (text, signal, emit) => {
          emit('progress', { phase: 'started' })
          if (text === 'hold') {
            activeHolds++
            try {
              await new Promise<void>(r => {
                releaseBusy = r
                if (signal.aborted) { r(); return }
                signal.addEventListener('abort', () => r(), { once: true })
              })
              if (signal.aborted) return { stopReason: 'cancelled', text: '' }
              step2Count++
              emit('progress', { phase: 'step' })
            } finally {
              activeHolds--
            }
          }
          emit('text', { delta: `done:${text}` })
          return { stopReason: 'end_turn', text: `done:${text}` }
        },
      }],
    })
    cleanups.push(async () => { releaseBusy?.(); await h.cleanup() })

    const manual = await pairManual(h.host.control, 'sess-A', 'dev-a', true)
    cleanups.push(async () => manual.close())
    expect((await submitAndWait(manual, 'seed-1', 'seed')).state).toBe('completed')
    manual.close()
    await new Promise(r => setTimeout(r, 30))

    const waitUntil = async (fn: () => boolean, timeoutMs = 1000) => {
      const end = Date.now() + timeoutMs
      while (Date.now() < end) {
        if (fn()) return
        await new Promise(r => setTimeout(r, 15))
      }
      throw new Error('timed out waiting for condition')
    }

    // Remember with allowSend: true.
    await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    const rem1 = new RememberedClient(h.deviceDir)
    cleanups.push(async () => rem1.close())
    expect(await rem1.handle({ kind: 'health' })).toMatchObject({ paired: true, allowSend: true })

    // Queue a 2nd unsent job behind the active slot (maxActive:1, maxQueued:1 -> stays queued!).
    const jHold = await rem1.handle({ kind: 'submit', requestId: 'hold-1', text: 'hold' }) as { id: string }
    await waitUntil(() => h.db.get('live:sess-A', jHold.id)?.state === 'running')
    const jQueued = await rem1.handle({ kind: 'submit', requestId: 'queued-1', text: 'must-not-send' }) as { id: string; state: string }
    expect(jQueued.state).toBe('queued')

    // Downgrade permission to read-only -> queued job is cancelled (NOT_SENT), running main job stops < 1 s with no step 2 and is marked uncertain!
    const tDown = Date.now()
    const downgraded = await h.host.control('sess-A', { kind: 'remember', allowSend: false, version: await rv(h.host, 'sess-A') })
    await waitUntil(() => activeHolds === 0, 1000)
    expect(Date.now() - tDown).toBeLessThan(1000)
    expect(downgraded.remember?.grant?.write).toBe(false)
    expect(h.db.get('live:sess-A', jQueued.id)?.state).toBe('cancelled')
    expect(h.db.get('live:sess-A', jQueued.id)?.error).toBe('NOT_SENT')
    expect(h.db.get('live:sess-A', jHold.id)?.state).toBe('uncertain')
    expect(h.db.get('live:sess-A', jHold.id)?.error).toBe('PAIR_REVOKED')
    expect(step2Count).toBe(0)
    expect(h.calls.some(c => c.text === 'must-not-send')).toBe(false)
    await h.host.control('sess-A', { kind: 'reconcile', id: jHold.id })

    // New RememberedClient gets read-only access and cannot submit.
    const remRo = new RememberedClient(h.deviceDir)
    cleanups.push(async () => remRo.close())
    expect(await remRo.handle({ kind: 'health' })).toMatchObject({ paired: true, allowSend: false })
    await expect(remRo.handle({ kind: 'submit', requestId: 'ro-deny', text: 'nope' })).rejects.toThrow(/READ_ONLY/)

    // Upgrade back to allowSend, queue another unsent job, then REVOKE via forgetDevice.
    await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    const rem2 = new RememberedClient(h.deviceDir)
    cleanups.push(async () => rem2.close())
    const jHold2 = await rem2.handle({ kind: 'submit', requestId: 'hold-2', text: 'hold' }) as { id: string }
    await waitUntil(() => h.db.get('live:sess-A', jHold2.id)?.state === 'running')
    const jQueued2 = await rem2.handle({ kind: 'submit', requestId: 'queued-2', text: 'must-not-send-after-revoke' }) as { id: string }

    const tRevoke = Date.now()
    const revoked = await h.host.control('sess-A', { kind: 'forgetDevice' })
    await waitUntil(() => activeHolds === 0, 1000)
    expect(Date.now() - tRevoke).toBeLessThan(1000)
    expect(revoked.enabled).toBe(true) // Bridge stays enabled so owner can re-remember in the same place!
    expect(revoked.remembered).toBeUndefined()
    expect(revoked.remember?.grant).toBeUndefined()
    expect(revoked.remember?.canReRemember).toBe(true)
    expect(loadDevice(h.deviceDir)).toBeUndefined()
    expect(h.db.get('live:sess-A', jQueued2.id)?.state).toBe('cancelled')
    expect(h.db.get('live:sess-A', jQueued2.id)?.error).toBe('NOT_SENT')
    expect(h.db.get('live:sess-A', jHold2.id)?.state).toBe('uncertain')
    expect(h.db.get('live:sess-A', jHold2.id)?.error).toBe('PAIR_REVOKED')
    expect(step2Count).toBe(0)
    expect(h.calls.some(c => c.text === 'must-not-send-after-revoke')).toBe(false)
    await h.host.control('sess-A', { kind: 'reconcile', id: jHold2.id })

    // Re-remember right in the same place immediately works!
    const reRemembered = await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    expect(reRemembered.remembered).toBe(true)
    expect(reRemembered.remember?.grant?.sessionId).toBe('sess-A')
    const rem3 = new RememberedClient(h.deviceDir)
    cleanups.push(async () => rem3.close())
    expect(await rem3.handle({ kind: 'health' })).toMatchObject({ paired: true, remembered: true, allowSend: true })
  })

  it('stops standalone remembered main-session job on switch within 1s, while never interrupting coexisting manual-pairing main jobs', async () => {
    const releases = new Map<string, () => void>()
    const active = new Set<string>()
    const step2Ran: string[] = []
    const h = makeHarness({
      sessions: [
        {
          id: 'sess-A',
          title: '会话 A',
          inspection: okInspection(),
          runHandler: async (text, signal, emit) => {
            emit('progress', { phase: 'started' })
            if (text.startsWith('hold:')) {
              active.add(text)
              try {
                await new Promise<void>(r => {
                  releases.set(text, r)
                  if (signal.aborted) { r(); return }
                  signal.addEventListener('abort', () => r(), { once: true })
                })
                if (signal.aborted) return { stopReason: 'cancelled', text: '' }
                step2Ran.push(text)
                emit('progress', { phase: 'step' })
              } finally {
                active.delete(text)
                releases.delete(text)
              }
            }
            emit('text', { delta: `done:${text}` })
            return { stopReason: 'end_turn', text: `done:${text}` }
          },
        },
        { id: 'sess-B', title: '会话 B', inspection: okInspection() },
      ],
    })
    cleanups.push(async () => { for (const r of releases.values()) r(); await h.cleanup() })

    const waitUntil = async (fn: () => boolean, timeoutMs = 1000) => {
      const end = Date.now() + timeoutMs
      while (Date.now() < end) {
        if (fn()) return
        await new Promise(r => setTimeout(r, 15))
      }
      throw new Error('timed out waiting for condition')
    }

    // Seed both A and B, then drop manual pairings so only remembered grant exists on A.
    const seedA = await pairManual(h.host.control, 'sess-A', 'sw-a', true)
    expect((await submitAndWait(seedA, 'sw-seed-a', 'seed-a')).state).toBe('completed')
    seedA.close()
    const seedB = await pairManual(h.host.control, 'sess-B', 'sw-b', true)
    expect((await submitAndWait(seedB, 'sw-seed-b', 'seed-b')).state).toBe('completed')
    seedB.close()
    await new Promise(r => setTimeout(r, 30))

    // 1) Standalone remembered grant on A: switching remembered grant to B stops running main job on A in < 1s, no step 2, marked uncertain.
    await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    const remA = new RememberedClient(h.deviceDir)
    cleanups.push(async () => remA.close())
    const jSwitch = await remA.handle({ kind: 'submit', requestId: 'sw-hold', text: 'hold:switch-rem' }) as { id: string }
    await waitUntil(() => h.db.get('live:sess-A', jSwitch.id)?.state === 'running')
    const jSwitchQ = await remA.handle({ kind: 'submit', requestId: 'sw-q', text: 'must-not-send-switch' }) as { id: string }

    const tSwitch = Date.now()
    const switched = await h.host.control('sess-B', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-B') })
    await waitUntil(() => !active.has('hold:switch-rem'), 1000)
    expect(Date.now() - tSwitch).toBeLessThan(1000)
    expect(switched.remember?.grant?.sessionId).toBe('sess-B')
    expect(h.db.get('live:sess-A', jSwitchQ.id)?.state).toBe('cancelled')
    expect(h.db.get('live:sess-A', jSwitchQ.id)?.error).toBe('NOT_SENT')
    expect(h.db.get('live:sess-A', jSwitch.id)?.state).toBe('uncertain')
    expect(h.db.get('live:sess-A', jSwitch.id)?.error).toBe('PAIR_REVOKED')
    expect(step2Ran).not.toContain('hold:switch-rem')
    await h.host.control('sess-A', { kind: 'reconcile', id: jSwitch.id })

    // 2) Coexisting valid manual pairing on A: manual-submitted main jobs are NOT interrupted by downgrade, revoke, or switch of remembered grant!
    const manualA = await pairManual(h.host.control, 'sess-A', 'co-a', true)
    cleanups.push(async () => manualA.close())

    for (const [tag, action] of [
      ['downgrade', async () => h.host.control('sess-A', { kind: 'remember', allowSend: false, version: await rv(h.host, 'sess-A') })],
      ['revoke', () => h.host.control('sess-A', { kind: 'forgetDevice' })],
      ['switch', async () => h.host.control('sess-B', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-B') })],
    ] as const) {
      await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
      const label = `hold:manual-${tag}`
      const mJob = await manualA.handle({ kind: 'submit', requestId: `m-${tag}`, text: label }) as { id: string }
      await waitUntil(() => h.db.get('live:sess-A', mJob.id)?.state === 'running')
      await action()
      await new Promise(r => setTimeout(r, 40))
      expect(active.has(label), `manual job should still be running after ${tag}`).toBe(true)
      expect(h.db.get('live:sess-A', mJob.id)?.state).toBe('running')
      releases.get(label)?.()
      await waitUntil(() => h.db.get('live:sess-A', mJob.id)?.state === 'completed')
      expect(step2Ran).toContain(label)
    }

    // 3) Even while manualA is connected, a job submitted by the remembered grant STILL stops < 1s on revoke without dropping manualA.
    await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    const remCo = new RememberedClient(h.deviceDir)
    cleanups.push(async () => remCo.close())
    const rJob = await remCo.handle({ kind: 'submit', requestId: 'rem-co-1', text: 'hold:rem-co' }) as { id: string }
    await waitUntil(() => h.db.get('live:sess-A', rJob.id)?.state === 'running')
    const tCoRevoke = Date.now()
    await h.host.control('sess-A', { kind: 'forgetDevice' })
    await waitUntil(() => !active.has('hold:rem-co'), 1000)
    expect(Date.now() - tCoRevoke).toBeLessThan(1000)
    expect(h.db.get('live:sess-A', rJob.id)?.state).toBe('uncertain')
    expect(h.db.get('live:sess-A', rJob.id)?.error).toBe('PAIR_REVOKED')
    expect(step2Ran).not.toContain('hold:rem-co')
    await h.host.control('sess-A', { kind: 'reconcile', id: rJob.id })
    expect((await submitAndWait(manualA, 'manual-still-alive', 'after-rem-revoke')).state).toBe('completed')
  })

  it('enforces authority boundaries: T3 has no remember command, non-compliant permission mode is refused, simulation refuses', async () => {
    // 1. T3 wire protocol rejects remember / forgetDevice outright.
    expect(() => assertCommand({ kind: 'remember', allowSend: true })).toThrow('BAD_COMMAND')
    expect(() => assertCommand({ kind: 'forgetDevice' })).toThrow('BAD_COMMAND')

    // 2. Non-owner panel caller (LiveShare viewer / guest) is rejected by BridgeRemote before reaching host.
    const h = makeHarness({
      sessions: [{ id: 'sess-A', inspection: okInspection() }],
    })
    cleanups.push(h.cleanup)
    const manual = await pairManual(h.host.control, 'sess-A', 'dev-a', true)
    cleanups.push(async () => manual.close())
    expect((await submitAndWait(manual, 'perm-1', 'seed')).state).toBe('completed')

    expect(h.remote).toBeDefined()
    h.setPeer({ principal: { kind: 'viewer' }, signal: new AbortController().signal })
    await expect(h.remote!.request('sess-A', { kind: 'remember', allowSend: true })).rejects.toThrow(/local DSH owner/)
    expect(loadDevice(h.deviceDir)).toBeUndefined()
    h.setPeer(h.browserPeer)

    // 3. Non-compliant permission mode (danger-full-access / permission-unverified) cannot be remembered.

    h.sessions.get('sess-A')!.inspection = {
      available: false, busy: false, model: 'flash-1214', provider: 'smart-flash-live', reason: 'permission-bypass',
    }
    const bypassView = await h.host.control('sess-A', { kind: 'read' })
    expect(bypassView.remember?.eligible).toBe(false)
    expect(bypassView.remember?.ineligibleReason).toBe('permission-bypass')
    await expect(h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })).rejects.toThrow('PERMISSION_BYPASS')
    expect(loadDevice(h.deviceDir)).toBeUndefined()

    h.sessions.get('sess-A')!.inspection = {
      available: false, busy: false, model: 'flash-1214', provider: 'smart-flash-live', reason: 'permission-unverified',
    }
    await expect(h.host.control('sess-A', { kind: 'remember', allowSend: false, version: await rv(h.host, 'sess-A') })).rejects.toThrow('PERMISSION_UNVERIFIED')

    // 3. Remote deployment (allowsRemoteAuthorities: true) never allows remembering.
    const remoteH = makeHarness({
      allowsRemoteAuthorities: true,
      sessions: [{ id: 'sess-R', inspection: okInspection() }],
    })
    cleanups.push(remoteH.cleanup)
    await remoteH.host.control('sess-R', { kind: 'enable', alias: 'rem' })
    expect((await remoteH.host.control('sess-R', { kind: 'read' })).remember).toBeUndefined()
    await expect(remoteH.host.control('sess-R', { kind: 'remember', allowSend: false })).rejects.toThrow('REMEMBER_NOT_AVAILABLE')

    // 4. Simulation host never allows remembering.
    const simH = makeHarness({
      live: false,
      sessions: [{ id: 'sess-S', inspection: okInspection() }],
    })
    cleanups.push(simH.cleanup)
    await simH.host.control('sess-S', { kind: 'enable', alias: 'sim' })
    expect((await simH.host.control('sess-S', { kind: 'read' })).remember).toBeUndefined()
    await expect(simH.host.control('sess-S', { kind: 'remember', allowSend: false })).rejects.toThrow('REMEMBER_NOT_AVAILABLE')
  })

  it('handles concurrency: disconnect on confirm, running task on confirm, dual bridged sessions + switch, and concurrent remember race', async () => {
    let finishTaskA: (() => void) | undefined
    const h = makeHarness({
      sessions: [
        {
          id: 'sess-A',
          title: '会话 A',
          inspection: okInspection(),
          runHandler: async (text, _signal, emit) => {
            emit('progress', { phase: 'started' })
            if (text === 'slow-A') {
              await new Promise<void>(r => { finishTaskA = r })
            }
            emit('text', { delta: `A:${text}` })
            return { stopReason: 'end_turn', text: `A:${text}` }
          },
        },
        { id: 'sess-B', title: '会话 B', inspection: okInspection() },
      ],
    })
    cleanups.push(h.cleanup)

    // Both Session A and Session B manually paired and each completed a job.
    const manualA = await pairManual(h.host.control, 'sess-A', 'sess-a', true)
    cleanups.push(async () => manualA.close())
    expect((await submitAndWait(manualA, 'a-seed', 'init-A')).state).toBe('completed')

    const manualB = await pairManual(h.host.control, 'sess-B', 'sess-b', true)
    cleanups.push(async () => manualB.close())
    expect((await submitAndWait(manualB, 'b-seed', 'init-B')).state).toBe('completed')

    // (a) Running task on Session A during Remember confirm (inspection reports busy): succeeds without disturbing the running turn or manualA!
    const slowJob = await manualA.handle({ kind: 'submit', requestId: 'a-slow', text: 'slow-A' }) as { id: string }
    await new Promise(r => setTimeout(r, 40))
    h.sessions.get('sess-A')!.inspection = { ...okInspection(), available: false, busy: true, reason: 'busy' }
    const remAView = await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    expect(remAView.remembered).toBe(true)
    expect(remAView.connected).toBe(true)
    // Allow queueing a 2nd job behind the active slot to test unsent withdrawal on switch.
    h.sessions.get('sess-A')!.inspection = okInspection()

    // Session B sees Session A as the remembered session.
    const viewB = await h.host.control('sess-B', { kind: 'read' })
    expect(viewB.remember?.grant).toMatchObject({
      sessionId: 'sess-A', sessionLabel: '会话 A', isCurrentSession: false, write: true,
    })

    // Connect a RememberedClient to A and queue an unsent job while A is still running slow-A.
    const remClientA = new RememberedClient(h.deviceDir)
    cleanups.push(async () => remClientA.close())
    expect(await remClientA.handle({ kind: 'health' })).toMatchObject({ paired: true, allowSend: true })
    const queuedA = await remClientA.handle({ kind: 'submit', requestId: 'a-queued', text: 'queued-on-A' }) as { id: string }

    // (b) Switch remembered device to Session B (read-only) while A is busy + manually paired!
    const switchedB = await h.host.control('sess-B', { kind: 'remember', allowSend: false, version: await rv(h.host, 'sess-B') })
    expect(switchedB.remembered).toBe(true)
    expect(switchedB.remember?.grant).toMatchObject({ sessionId: 'sess-B', isCurrentSession: true, write: false })
    // A's queued remembered job is immediately cancelled (NOT_SENT); A's running manual task still finishes cleanly!
    expect(h.db.get('live:sess-A', queuedA.id)?.state).toBe('cancelled')
    expect(h.db.get('live:sess-A', queuedA.id)?.error).toBe('NOT_SENT')
    finishTaskA?.()
    await new Promise(r => setTimeout(r, 50))
    expect(h.db.get('live:sess-A', slowJob.id)?.state).toBe('completed')
    // A's manual link stayed alive; B's manual link stayed alive; fresh RememberedClient connects to B (read-only).
    expect((await submitAndWait(manualA, 'a-after-switch', 'manual-A-still-ok')).state).toBe('completed')
    expect((await submitAndWait(manualB, 'b-after-switch', 'manual-B-still-ok')).state).toBe('completed')
    const remClientB = new RememberedClient(h.deviceDir)
    cleanups.push(async () => remClientB.close())
    expect(await remClientB.handle({ kind: 'health' })).toMatchObject({ paired: true, allowSend: false })

    // (c) Disconnect right before confirm: close manualB then immediately confirm remember on B -> succeeds cleanly.
    manualB.close()
    await new Promise(r => setTimeout(r, 30))
    const afterDrop = await h.host.control('sess-B', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-B') })
    expect(afterDrop.remembered).toBe(true)
    expect(afterDrop.connected).toBe(false)
    expect(afterDrop.remember?.needsRememberedArg).toBe(true)

    // (d) Concurrent confirm race on A and B simultaneously: mutex serializes them so disk === live listener!
    // 0.2.21 (T3-1): both made from the same view: the mutex serializes them; the second sees a newer version
    // and is refused as stale (never a silent overwrite).
    const seen = await rv(h.host, 'sess-A')
    const race = await Promise.allSettled([
      h.host.control('sess-A', { kind: 'remember', allowSend: true, version: seen }),
      h.host.control('sess-B', { kind: 'remember', allowSend: false, version: seen }),
    ])
    expect(race.filter(r => r.status === 'fulfilled').length).toBe(1)
    expect(String((race.find(r => r.status === 'rejected') as PromiseRejectedResult | undefined)?.reason?.message)).toContain('STALE_REMEMBER_VIEW')
    const finalDisk = loadDevice(h.deviceDir)!
    expect(['sess-A', 'sess-B']).toContain(finalDisk.sessionId)
    const verifyClient = new RememberedClient(h.deviceDir)
    cleanups.push(async () => verifyClient.close())
    expect(await verifyClient.handle({ kind: 'health' })).toMatchObject({
      paired: true, remembered: true, allowSend: finalDisk.write,
    })
  })

  it('persists atomically across simulated power cut, cleans stale temps, reads legacy records, and interoperates with owner-device.mjs', async () => {
    const h = makeHarness({
      sessions: [{ id: 'sess-A', inspection: okInspection() }],
    })
    cleanups.push(h.cleanup)

    // 1. Legacy record without rememberedAt loads cleanly.
    const legacy = {
      format: 1, id: 'a'.repeat(32), sessionId: 'sess-A', write: false,
      key: Buffer.alloc(32, 7).toString('base64url'),
    }
    const legacyRecord = deviceRecordPath(h.deviceDir)
    writeFileSync(legacyRecord, JSON.stringify(legacy), { encoding: 'utf8', mode: 0o600 })
    pinMode(legacyRecord, 0o600)
    const loadedLegacy = loadDevice(h.deviceDir)!
    expect(loadedLegacy).toMatchObject({ sessionId: 'sess-A', write: false })
    expect(loadedLegacy.rememberedAt).toBeUndefined()

    // 2. Simulated power cut mid-save leaves original intact and cleans temp file.
    const originalRaw = readFileSync(deviceRecordPath(h.deviceDir), 'utf8')
    expect(() => saveDevice(h.deviceDir, 'sess-A', true, {
      replace: true,
      onStage: () => { throw new Error('SIMULATED_POWER_CUT') },
    })).toThrow('SIMULATED_POWER_CUT')
    expect(readFileSync(deviceRecordPath(h.deviceDir), 'utf8')).toBe(originalRaw)
    expect(readdirSync(h.deviceDir).filter(f => f.endsWith('.tmp'))).toEqual([])

    // 3. Stale temp left by OS power loss is ignored by loadDevice and swept on next save.
    const staleTmp = join(h.deviceDir, '.paired-device.v1.json.99999.abcdef123456.tmp')
    writeFileSync(staleTmp, '{broken')
    const oldTime = new Date(Date.now() - 120_000)
    utimesSync(staleTmp, oldTime, oldTime)
    expect(loadDevice(h.deviceDir)?.id).toBe(loadedLegacy.id)

    const saved = saveDevice(h.deviceDir, 'sess-A', true, { replace: true })
    expect(saved.rememberedAt).toBeGreaterThan(0)
    expect(readdirSync(h.deviceDir).filter(f => f.endsWith('.tmp'))).toEqual([])

    // 4. owner-device.mjs reads and clears the exact same record via shared device-maintenance.ts!
    const env = { ...process.env, DSH_HOME: h.home }
    const statusOut = JSON.parse(execFileSync(process.execPath, [OWNER_DEVICE, 'status'], { env, encoding: 'utf8', windowsHide: true }))
    expect(statusOut).toEqual({ remembered: true, allowSend: true })
    const forgetOut = JSON.parse(execFileSync(process.execPath, [OWNER_DEVICE, 'forget'], { env, encoding: 'utf8', windowsHide: true }))
    expect(forgetOut).toEqual({ remembered: false })
    expect(loadDevice(h.deviceDir)).toBeUndefined()
  })
})
