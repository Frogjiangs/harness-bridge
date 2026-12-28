/**
 * 0.2.20 · N05b hardening tests (host & local-link):
 * 1. local-link listener/client error `cause` contains only errno code (no pipe path or device.id).
 * 2. Listener failure during remember/permission-change/switch rolls back cleanly so disk & memory stay identical.
 * 3. Unreadable record (format:2 / corrupt JSON) surfaces `remember.unreadableRecord: true` and clears via `forgetDevice`.
 * 4. Panel `remember` enforces CAS `version` and rejects stale requests with `STALE_REMEMBER_VIEW`.
 */
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {platform, tmpdir} from 'node:os'
import {Server} from 'node:net'
import {join} from 'node:path'
import {inspect} from 'node:util'
import {Context} from '@deepseek-ai/cordis'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {createDesktopHost, type DesktopHostOptions, type DesktopPort} from '../../../src/desktop.ts'
import {DesktopClient} from '../../../src/desktop-client.ts'
import type {DesktopAgent, DesktopInspection} from '../../../src/desktop-agent.ts'
import {listenLocal, LocalLinkError, resolveLocalLinkPath} from '../../../src/local-link.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {deviceRecordPath, loadDevice, saveDevice} from '../../../src/remembered-device.ts'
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


const okInspection = (): DesktopInspection => ({
  available: true, busy: false, model: 'flash-1214', provider: 'smart-flash-live',
})

function makeHarness(sessionIds: string[], hostOptions: DesktopHostOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hb-0220-n05b-'))
  const home = join(root, 'dsh')
  const deviceDir = join(home, 'state', 'harness-bridge')
  mkdirSync(deviceDir, { recursive: true, mode: 0o700 })
  pinMode(deviceDir, 0o700)
  const db = new JobStore(join(deviceDir, 'live-desktop-jobs.sqlite'))
  const sessions = new Set(sessionIds)
  const browserPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const ctx = new Context()
  const p = ctx as unknown as { provide(name: string, value: unknown, immediate?: boolean): void }
  p.provide('connection', { allowsRemoteAuthorities: false, browserPeer }, true)
  p.provide('typert', { register() {} }, true)
  p.provide('typertGateway', { registerService() {}, register() {} }, true)
  p.provide('sessions', { get: (sid: string) => sessions.has(String(sid)) ? { id: String(sid), header: { title: String(sid) } } : undefined }, true)
  p.provide('agents', { get: (sid: string) => sessions.has(String(sid)) ? { id: String(sid) } : undefined }, true)
  p.provide('sessionController', { resolveAgent: async (sid: string) => ({ agent: sessions.has(sid) ? { session: { id: sid } } : undefined }) }, true)
  Object.defineProperty(ctx, 'invocation', { configurable: true, get: () => ({ peer: browserPeer }) })

  const agent: DesktopAgent = {
    inspect: (sid: string) => sessions.has(sid) ? okInspection() : { available: false, busy: false, model: '', provider: '', reason: 'session-not-live' },
    async run(_sid, text, _signal, emit) {
      emit('progress', { phase: 'started' })
      emit('text', { delta: `ok:${text}` })
      return { stopReason: 'end_turn', text: `ok:${text}` }
    },
  }
  const port: DesktopPort = {
    agent, live: true, scope: 'live:',
    route: async () => ({ mode: 'auto', simulation: false }),
    snapshot: async () => ({ mode: 'auto', simulation: false }),
  }
  const host = createDesktopHost(ctx, port, db, Date.now, deviceDir, hostOptions)
  return {
    root, deviceDir, db, host,
    cleanup: async () => {
      await host.close()
      await ctx.fiber.dispose().catch(() => {})
      db.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}

async function seedSession(control: (sid: string, cmd: unknown) => Promise<BridgeView>, sid: string) {
  const enabled = await control(sid, { kind: 'enable', alias: `a-${sid.toLowerCase()}` })
  const client = new DesktopClient('subscription')
  await client.handle({ kind: 'pair', alias: enabled.alias })
  let pending: BridgeView['pending']
  for (let i = 0; i < 60; i++) {
    const view = await control(sid, { kind: 'read' })
    if (view.pending) { pending = view.pending; break }
    await new Promise(r => setTimeout(r, 15))
  }
  expect(pending).toBeDefined()
  await control(sid, { kind: 'pair', id: pending!.id, accept: true, allowSend: true })
  for (let i = 0; i < 60; i++) {
    const st = await client.handle({ kind: 'connection' }) as { paired?: boolean }
    if (st.paired) break
    await new Promise(r => setTimeout(r, 15))
  }
  const job = await client.handle({ kind: 'submit', requestId: `seed-${sid}`, text: 'seed' }) as { id: string; state: string }
  let cur = job
  for (let i = 0; i < 40 && cur.state !== 'completed'; i++) {
    const w = await client.handle({ kind: 'wait', id: job.id, after: 0, timeoutMs: 2000, until: 'terminal' }) as { job: { id: string; state: string } }
    cur = w.job
  }
  expect(cur.state).toBe('completed')
  return client
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

describe('0.2.20 · N05b 安全与一致性加固（宿主与链路层）', () => {
  it('strips pipe path and device.id from listenLocal error cause while preserving errno code', async () => {
    const fakeId = 'deadbeef'.repeat(4)
    const pipeName = `hb-device-${fakeId}`
    const first = await listenLocal({ name: pipeName, onPair: async () => false, handle: async () => ({}) })
    cleanups.push(async () => first.close())

    // A live Unix socket is rejected before bind. Give the second listener a fresh
    // name for preflight, then bind it to the occupied address to get a real errno.
    const occupied = resolveLocalLinkPath(pipeName)
    const listen = Server.prototype.listen
    const bind = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function(this: Server) {
      return Reflect.apply(listen, this, [occupied])
    })
    let caught: unknown
    try {
      const unexpected = await listenLocal({ name: 'hb-errno-test', onPair: async () => false, handle: async () => ({}) })
      cleanups.push(async () => unexpected.close())
    } catch (e) {
      caught = e
    } finally {
      bind.mockRestore()
    }
    expect(caught).toBeInstanceOf(LocalLinkError)
    const err = caught as LocalLinkError & { cause?: { code?: string } }
    expect(err.code).toBe('E_LINK_IN_USE')
    expect(err.cause).toEqual({code: 'EADDRINUSE'})
    const dumped = `${err.message}\n${JSON.stringify(err)}\n${inspect(err, { depth: 5 })}`
    expect(dumped).not.toContain(fakeId)
    expect(dumped).not.toContain(occupied)
    expect(dumped).not.toContain('hb-device-')
    expect(dumped).not.toContain('\\\\.\\pipe')
  })

  it('rolls back cleanly when opening the new listener fails: prior grant stays intact on disk and in memory', async () => {
    let failNextListen = false
    const h = makeHarness(['sess-A', 'sess-B'], {
      listenDevice: (opts, cfg) => {
        if (failNextListen) {
          return Promise.reject(new LocalLinkError('E_LINK_IN_USE', 'another process already listens on this link', { cause: { code: 'EADDRINUSE' } }))
        }
        return listenLocal(opts, cfg)
      },
    })
    cleanups.push(h.cleanup)

    const mA = await seedSession(h.host.control, 'sess-A')
    const mB = await seedSession(h.host.control, 'sess-B')
    cleanups.push(async () => { mA.close(); mB.close() })

    // Initial remember succeeds on sess-A (allowSend: true).
    const initial = await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })
    expect(initial.remembered).toBe(true)
    const before = loadDevice(h.deviceDir)!
    expect(before).toBeDefined()

    // Now listener open fails during permission change AND during session switch to sess-B:
    failNextListen = true
    await expect(h.host.control('sess-A', { kind: 'remember', allowSend: false, version: await rv(h.host, 'sess-A') })).rejects.toThrow(/another process already listens/)
    await expect(h.host.control('sess-B', { kind: 'remember', allowSend: false, version: await rv(h.host, 'sess-B') })).rejects.toThrow(/another process already listens/)

    // Disk record is STILL the exact prior sess-A grant (same id, same key, write: true).
    const after = loadDevice(h.deviceDir)!
    expect(after).toBeDefined()
    expect(after.id).toBe(before.id)
    expect(after.key.equals(before.key)).toBe(true)
    expect(after.sessionId).toBe('sess-A')
    expect(after.write).toBe(true)

    // In-memory listener on sess-A is STILL alive and serves a fresh RememberedClient consistently!
    const remClient = new RememberedClient(h.deviceDir)
    cleanups.push(async () => remClient.close())
    expect(await remClient.handle({ kind: 'health' })).toMatchObject({ paired: true, remembered: true, allowSend: true })

    // Panel view reflects the intact prior grant on sess-A.
    const viewA = await h.host.control('sess-A', { kind: 'read' })
    expect(viewA.remembered).toBe(true)
    expect(viewA.remember?.grant).toMatchObject({ sessionId: 'sess-A', isCurrentSession: true, write: true })
  })

  it('surfaces unreadableRecord on format:2 or corrupt files, blocks overwrite, and clears via forgetDevice', async () => {
    const h = makeHarness(['sess-A'])
    cleanups.push(h.cleanup)
    const mA = await seedSession(h.host.control, 'sess-A')
    cleanups.push(async () => mA.close())

    for (const payload of [
      JSON.stringify({ format: 2, id: 'f'.repeat(32), sessionId: 'sess-new', write: false, key: 'A'.repeat(43) }),
      '{"format":1,"id":"0123',
    ]) {
      const record = deviceRecordPath(h.deviceDir)
      writeFileSync(record, payload, { encoding: 'utf8', mode: 0o600 })
      pinMode(record, 0o600)
      const view = await h.host.control('sess-A', { kind: 'read' })
      expect(view.remember?.unreadableRecord).toBe(true)
      expect(view.remember?.grant).toBeUndefined()
      expect(view.remember?.eligible).toBe(false)
      expect(view.remember?.ineligibleReason).toBe('device-record-unreadable')

      // Remember refuses without overwriting the unreadable file.
      await expect(h.host.control('sess-A', { kind: 'remember', allowSend: true, version: await rv(h.host, 'sess-A') })).rejects.toThrow('DEVICE_RECORD_UNREADABLE')
      expect(readFileSync(deviceRecordPath(h.deviceDir), 'utf8')).toBe(payload)

      // Clearing via forgetDevice removes it cleanly and re-enables remembering.
      const cleared = await h.host.control('sess-A', { kind: 'forgetDevice' })
      expect(cleared.remember?.unreadableRecord).toBeUndefined()
      expect(cleared.remember?.eligible).toBe(true)
    }
  })

  it('rejects stale panel remember requests with STALE_REMEMBER_VIEW and preserves current state', async () => {
    const h = makeHarness(['sess-A', 'sess-B'])
    cleanups.push(h.cleanup)
    const mA = await seedSession(h.host.control, 'sess-A')
    const mB = await seedSession(h.host.control, 'sess-B')
    cleanups.push(async () => { mA.close(); mB.close() })

    // Two windows read the same initial rememberVersion.
    const view1 = await h.host.control('sess-A', { kind: 'read' })
    const view2 = await h.host.control('sess-B', { kind: 'read' })
    expect(typeof view1.rememberVersion).toBe('number')
    expect(view2.rememberVersion).toBe(view1.rememberVersion)

    // Window 1 wins with the current version.
    const updated = await h.host.control('sess-A', { kind: 'remember', allowSend: true, version: view1.rememberVersion })
    expect(updated.rememberVersion).toBeGreaterThan(view1.rememberVersion!)
    const winner = loadDevice(h.deviceDir)!
    expect(winner.sessionId).toBe('sess-A')

    // Window 2 submits with the stale version -> rejected with STALE_REMEMBER_VIEW, disk & memory untouched!
    await expect(
      h.host.control('sess-B', { kind: 'remember', allowSend: false, version: view2.rememberVersion }),
    ).rejects.toThrow('STALE_REMEMBER_VIEW')
    expect(loadDevice(h.deviceDir)?.id).toBe(winner.id)

    // External modification on disk also invalidates the previously read version.
    const beforeExternal = await h.host.control('sess-A', { kind: 'read' })
    saveDevice(h.deviceDir, 'sess-A', false, { replace: true })
    await expect(
      h.host.control('sess-A', { kind: 'remember', allowSend: true, version: beforeExternal.rememberVersion }),
    ).rejects.toThrow('STALE_REMEMBER_VIEW')
  })
})
