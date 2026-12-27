/**
 * dec25 · bridge_health while only the main session is paused, on the real DSH runtime fixture
 * (live-fixture: AgentLoop, sessions, sandbox policy, real Smart Flash adapter, fake upstream), the real
 * desktop host and a RememberedClient over the real named pipe, read through the remembered connector's
 * own health handler (subscription-cli.ts: `rememberedMode:true`).
 *
 * Main session busy or held for the owner's review, remembered grant with send permission, Flash up and
 * a free work-session slot: diagnostics.next says the main session is what is paused, how to clear it,
 * that independent new work may go with sessionId:"new", and never a renumbered resend. The advice is
 * checked against what the host then does. Parallel switched off or a read-only grant keep the old advice.
 * Nothing here reaches a real model, the user's DSH home or the network.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { NEXT, createDesktopHealth, type Diagnostics } from '../../../src/health-report.ts'
import { installLiveDesktop } from '../../../src/live-desktop.ts'
import { enrollDevice } from '../../../src/remembered-device.ts'
import { RememberedClient } from '../../../src/remembered-client.ts'
import { JobStore } from '../../../src/store.ts'
import { dshWorkerHost, type WorkerHost } from '../../../src/workers.ts'
import { answer, openLiveHost, type LiveHost, type Script } from '../agent/live-fixture.ts'

vi.setConfig({ testTimeout: 90_000 })

const MAIN = 's-main'
const SCOPE = 'live:' + MAIN
type Reply = Record<string, unknown> & { diagnostics: Diagnostics; parallel?: { enabled?: unknown; max?: unknown } }
type Receipt = { id: string; state: string; result?: string; sessionId?: string }

const cleanups: Array<() => unknown> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.() })

/** Main-session turns wait for `release` (or their cancellation); any other session answers at once. */
function gateMain(host: LiveHost) {
  const gate = Promise.withResolvers<void>()
  const started: string[] = []
  const script: Script = async function* (options) {
    if (options.purpose !== undefined) { yield* answer('辅助')(options); return }
    const session = String(options.sessionId)
    started.push(session)
    if (session === MAIN) {
      await new Promise<void>(resolve => {
        void gate.promise.then(resolve)
        options.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    }
    options.signal?.throwIfAborted()
    yield* answer(session === MAIN ? '完成：主会话' : '完成：工作会话')(options)
  }
  class Always extends Map<string, Script[]> { override get() { return [script] } }
  ;(host.go as unknown as { scripts: Map<string, Script[]> }).scripts = new Always()
  return { started, release: () => gate.resolve() }
}

/** One live host with the main session open and a remembered grant enrolled for it. `held`: a job of the
 * main session whose outcome nobody confirmed (a host that went away mid-turn) waits for the owner's review. */
async function setup(o: { write?: boolean; held?: boolean } = {}) {
  const host = await openLiveHost({ panel: true })
  const root = mkdtempSync(join(tmpdir(), 'r6-health-main-'))
  const db = new JobStore(join(root, 'jobs.sqlite'))
  const clients: RememberedClient[] = []
  cleanups.push(async () => {
    for (const c of clients.splice(0)) c.close()
    await host.close().catch(() => {})
    db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  await host.open(MAIN)
  enrollDevice(root, MAIN, o.write ?? true)
  let heldId: string | undefined
  if (o.held) {
    const { job } = db.create(SCOPE, 'before-restart', 'f'.repeat(64))
    db.transition(SCOPE, job.id, ['queued'], 'running', { sessionId: MAIN })
    db.transition(SCOPE, job.id, ['running'], 'uncertain', { error: 'PREVIOUS_OWNER_LOST' })
    heldId = job.id
  }
  let installed: ReturnType<typeof installLiveDesktop> | undefined
  await host.ctx.plugin({ name: 'hb-health-main', inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
    async apply(ctx: Context) {
      const base = dshWorkerHost(ctx)
      const workerHost: WorkerHost = { ...base, setMode: (id, mode) => host.setSandboxMode(id, mode as 'read-only') }
      // Five subscription lines: one kept for the owner, so up to 4 work sessions (3 while a T3 job holds the main one).
      installed = installLiveDesktop(ctx, db, Date.now, root, { workerHost: () => workerHost, flashTotal: () => 5 })
      await installed.restored
    } })
  if (!installed) throw Error('no host')
  const t3 = () => { const c = new RememberedClient(root); clients.push(c); return c }
  // The remembered connector's own bridge_health (subscription-cli.ts), over DSH_HOME as the fixture set it.
  const health = (c: RememberedClient) => createDesktopHealth(c, { rememberedMode: true })() as Promise<Reply>
  return { host, db, root, installed, t3, health, heldId }
}

async function terminal(c: RememberedClient, id: string): Promise<Receipt> {
  for (;;) {
    const r = await c.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: 15_000 }) as { job: Receipt }
    if (!['queued', 'running', 'cancelling'].includes(r.job.state)) return r.job
  }
}

function offersNew(reply: Reply) {
  expect(reply.parallel).toMatchObject({ enabled: true })
  expect(reply.parallel?.max).toBeGreaterThan(0)
}

describe('bridge_health: only the main session is paused', () => {
  it('held for review: says to clear the main session, offers sessionId:"new", and the host bears both out', async () => {
    const s = await setup({ held: true })
    gateMain(s.host)
    const t = s.t3()
    const reply = await s.health(t)
    expect(reply).toMatchObject({ remembered: true, write: true, flashAvailable: true, canSendNow: false, sessionState: 'review-required' })
    offersNew(reply)
    expect(reply.diagnostics).toMatchObject({ state: 'ready', next: NEXT.mainReviewParallel, flashAvailable: true })
    // The held job is not named in the advice.
    expect(JSON.stringify(reply.diagnostics)).not.toContain(s.heldId!)
    // The main session really is paused; an independent new job really runs, elsewhere.
    await expect(t.handle({ kind: 'submit', requestId: 'main-after', text: '主会话的下一笔' })).rejects.toThrow('SESSION_MUST_RECONCILE')
    const side = await t.handle({ kind: 'submit', requestId: 'side-1', text: '独立的新任务', sessionId: 'new' }) as Receipt
    const done = await terminal(t, side.id)
    expect(done).toMatchObject({ state: 'completed', result: '完成：工作会话' })
    expect(done.sessionId).not.toBe(MAIN)
    expect(s.db.get(SCOPE, s.heldId!)?.state).toBe('uncertain')
    // The owner switches parallel off: the old advice, no sessionId:"new".
    await s.installed.control(MAIN, { kind: 'parallel', enabled: false, max: 4 } as never)
    const off = await s.health(t)
    expect(off).toMatchObject({ canSendNow: false, sessionState: 'review-required', parallel: { enabled: false } })
    expect(off.diagnostics).toMatchObject({ state: 'ready', next: NEXT.sessionReview })
  })

  it('busy with a T3 job: says to wait for the main session, offers sessionId:"new", which runs while main is still busy', async () => {
    const s = await setup()
    const up = gateMain(s.host)
    const t = s.t3()
    const main = await t.handle({ kind: 'submit', requestId: 'main-1', text: '主会话的长任务' }) as Receipt
    await vi.waitFor(() => expect(up.started).toContain(MAIN), { timeout: 15_000 })
    const reply = await s.health(t)
    expect(reply).toMatchObject({ remembered: true, write: true, flashAvailable: true, canSendNow: false, sessionState: 'busy' })
    offersNew(reply)
    expect(reply.diagnostics).toMatchObject({ state: 'ready', next: NEXT.mainBusyParallel })
    const side = await t.handle({ kind: 'submit', requestId: 'side-1', text: '独立的新任务', sessionId: 'new' }) as Receipt
    expect(await terminal(t, side.id)).toMatchObject({ state: 'completed', result: '完成：工作会话' })
    expect((await t.handle({ kind: 'status', id: main.id }) as Receipt).state).toBe('running')
    up.release()
    expect(await terminal(t, main.id)).toMatchObject({ state: 'completed', result: '完成：主会话' })
    await vi.waitFor(async () => expect((await s.health(t)).diagnostics).toMatchObject({ state: 'ready', next: NEXT.ready }), { timeout: 10_000 })
  })

  it('a read-only grant with the main session held keeps the read-only advice', async () => {
    const s = await setup({ write: false, held: true })
    const reply = await s.health(s.t3())
    expect(reply).toMatchObject({ remembered: true, write: false, canSendNow: false })
    expect(reply.diagnostics).toMatchObject({ state: 'read-only', next: NEXT.rememberedReadOnly })
    expect(reply.diagnostics.next).not.toContain('sessionId')
  })
})
