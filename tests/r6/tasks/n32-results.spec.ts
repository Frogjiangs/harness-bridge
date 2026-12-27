/**
 * N32 · 第 11 轮评审结果交付修复回归测试（第 12–16、33、34、44 条）：
 * 12: max_tokens 保留正文、标 completed + truncated，不锁会话；16k/512 KiB 截断带标记并说明如何取全文；waitAny 不吞错。
 * 13: 队列满抛 QUEUE_FULL、不落库、不占 requestId，队列空后同号可重交；已登记号重放仍幂等。
 * 14/44: 已发出后 BRIDGE_UNLOADED/STREAM_CLOSED/UPSTREAM_TIMEOUT 记 uncertain；上游错误映射为固定公开码一路带到 T3/面板/诊断，原文不外传。
 * 15: 错误码统一用下划线、补齐 0.2.19 与上游码；自动枚举源码所有可落库错误码，缺中文说明即失败。
 * 16/33/34: 主会话自身 sessionId 等同于不传；无 Smart Flash/越权/额度用尽/思考档位派 new 当场拒收不占号且 health parallel.max=0；临时配对旧号加 new 直接返回原回执。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { JobStore } from '../../../src/store.ts'
import { Runner, SPECIFIC_ERRORS, type Backend } from '../../../src/runner.ts'
import { BATCH_RESULT_BYTES, jobs, type JobsOptions } from '../../../src/job-api.ts'
import { diagnosticReport } from '../../../src/diagnostics.ts'
import { MAX_ANSWER_CHARS, MAX_TOKENS_NOTICE, TRUNCATION_NOTICE } from '../../../src/safe-event.ts'
import { traceErrorLabel } from '../../../src/client/TraceView.tsx'
import { DESKTOP_CODES, TASK_CODES } from '../../../src/desktop-agent.ts'
import { LIVE_CODES } from '../../../src/live-agent.ts'
import { installLiveDesktop } from '../../../src/live-desktop.ts'
import { enrollDevice } from '../../../src/remembered-device.ts'
import { RememberedClient } from '../../../src/remembered-client.ts'
import { DesktopClient } from '../../../src/desktop-client.ts'
import { dshWorkerHost, type WorkerHost } from '../../../src/workers.ts'
import { answer, openLiveHost, type Script } from '../agent/live-fixture.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC_DIR = resolve(HERE, '../../../src')

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

const tick = (ms = 20) => new Promise<void>(r => setTimeout(r, ms))

function runnerKit(cfg: { maxActive?: number; maxQueued?: number; session?: string } = {}) {
  const db = new JobStore(':memory:')
  cleanups.push(() => db.close())
  type Turn = {
    session: string
    emit: (type: string, data: unknown, progress?: boolean) => void
    finish: (out: { stopReason: string; text: string; code?: string; sent?: boolean }) => void
  }
  const turns: Turn[] = []
  let seq = 0
  const backend: Backend = {
    acquire: async sid => sid ?? `s-${++seq}`,
    run: (session, _text, _signal, emit) => new Promise(resolve => {
      turns.push({ session, emit, finish: resolve })
    }),
  }
  const runner = new Runner(db, 'live:main', backend, {
    maxActive: cfg.maxActive ?? 4,
    maxQueued: cfg.maxQueued ?? 1,
    simulation: false,
    session: cfg.session ?? 'main',
  })
  cleanups.push(() => runner.stop())
  return { db, runner, turns }
}

describe('N32-12: max_tokens truncation, return-limit truncation hints, and waitAny error propagation', () => {
  it('completes max_tokens with retained sanitized answer, sets truncated flags, and does not lock the session', async () => {
    const { runner, turns } = runnerKit()
    const j1 = runner.submit('mt-1', 'long task', 'main')
    await tick()
    turns[0]!.finish({ stopReason: 'max_tokens', text: '<think>hidden</think>已生成的关键分析正文', sent: true })
    await tick()

    const status = runner.status(j1.id)
    expect(status.state).toBe('completed')
    expect(status.error).toBeUndefined()
    expect(status.result).toContain('已生成的关键分析正文')
    expect(status.result).toContain('输出已截断')
    expect(status.result).not.toContain('hidden')
    expect(status.truncated).toBe(true)
    expect(status.truncatedReason).toBe('max_tokens')
    expect(status.fullResultHint).toContain('长度上限')

    // Session must NOT be locked by SESSION_MUST_RECONCILE.
    const j2 = runner.submit('mt-2', 'continue', 'main')
    expect(j2.state).toBe('queued')
  })

  it('marks >32,000-char answers with truncated flags and tells T3 how to read full answer in DSH', async () => {
    const { runner, turns } = runnerKit()
    const j = runner.submit('long-1', 'big output', 'main')
    await tick()
    turns[0]!.finish({ stopReason: 'end_turn', text: '长文段落。'.repeat(8_000), sent: true })
    await tick()

    const status = runner.status(j.id)
    expect(status.state).toBe('completed')
    expect(status.result!.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(status.result).toContain('输出已截断')
    expect(status.result).toContain('40,000')
    expect(status.result).toContain('32,000')
    expect(status.truncated).toBe(true)
    expect(status.truncatedReason).toBe('max_chars')
    expect(status.fullResultHint).toContain('DSH')
    expect(status.fullResultHint).toContain('40,000')
    expect(status.fullResultHint).toContain('sessionId')
  })

  it('marks batch/waitAny resultOmitted items as truncated with retrieval hint and propagates waitAny errors', async () => {
    const { runner, turns } = runnerKit({ maxActive: 8, maxQueued: 64 })
    const opts: JobsOptions = { canWrite: true, desktop: false, route: async () => ({}) }
    // ~30 KB UTF-8 per answer -> 25 * 30 KB > 512 KiB BATCH_RESULT_BYTES
    const wide = '中'.repeat(10_000)
    expect(Buffer.byteLength(JSON.stringify(wide)) * 25).toBeGreaterThan(BATCH_RESULT_BYTES)
    const wideIds: string[] = []
    for (let i = 0; i < 25; i++) {
      const j = runner.submit(`wide-${i}`, `w-${i}`, `ws-${i}`)
      wideIds.push(j.id)
    }
    let finished = 0
    while (finished < 25) {
      await tick(10)
      for (const t of turns.splice(0)) {
        t.finish({ stopReason: 'end_turn', text: wide })
        finished++
      }
    }
    await tick()
    const reply = await jobs(runner, { kind: 'wait', ids: wideIds, until: 'any', timeoutMs: 0 }, opts) as {
      done: Array<{ result?: string; resultOmitted?: boolean; truncated?: boolean; truncatedReason?: string; fullResultHint?: string }>
    }
    const omitted = reply.done.filter(item => item.resultOmitted === true)
    expect(omitted.length).toBeGreaterThan(0)
    for (const item of omitted) {
      expect(item.result).toBeUndefined()
      expect(item.truncated).toBe(true)
      expect(item.truncatedReason).toBe('batch_limit')
      expect(item.fullResultHint).toContain('bridge_status')
    }

    // waitAny must NOT swallow TOO_MANY_SUBSCRIBERS into a 1 ms empty return.
    const slow = runner.submit('sub-limit', 'wait', 'sub-s')
    await tick()
    const stops: AbortController[] = []
    const parked: Promise<unknown>[] = []
    for (let i = 0; i < 64; i++) {
      const ac = new AbortController()
      stops.push(ac)
      parked.push(runner.wait(slow.id, 0, 5_000, 'terminal', ac.signal))
    }
    await expect(jobs(runner, { kind: 'wait', ids: [slow.id], until: 'any', timeoutMs: 2_000 }, opts))
      .rejects.toThrow('TOO_MANY_SUBSCRIBERS')
    for (const ac of stops) ac.abort()
    await Promise.allSettled(parked)
  })

  it('keeps max_chars beside batch_limit and says single status returns only the cut part, full text in DSH', async () => {
    const { runner, turns } = runnerKit({ maxActive: 8, maxQueued: 64 })
    const opts: JobsOptions = { canWrite: true, desktop: false, route: async () => ({}) }
    // Each answer is cut to 32,000 chars (~96 KB UTF-8); 25 of them exceed the 512 KiB batch budget.
    const huge = '中'.repeat(40_000)
    const ids: string[] = []
    for (let i = 0; i < 25; i++) ids.push(runner.submit(`cut-${i}`, `c-${i}`, `cs-${i}`).id)
    let finished = 0
    while (finished < 25) {
      await tick(10)
      for (const t of turns.splice(0)) {
        t.finish({ stopReason: 'end_turn', text: huge })
        finished++
      }
    }
    await tick()

    // Single status gives back the cut part, never the full answer.
    const single = await jobs(runner, { kind: 'status', id: ids[0]! }, opts) as { result?: string }
    expect(single.result!.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(single.result).toContain('输出已截断')
    expect(single.result).toContain('40,000')
    expect(single.result).toContain('32,000')

    type Item = { result?: string; resultOmitted?: boolean; truncated?: boolean; truncatedReason?: string; truncatedReasons?: string[]; fullResultHint?: string }
    const viaStatus = (await jobs(runner, { kind: 'status', ids }, opts) as { items: Array<{ ok: boolean; value?: Item }> })
      .items.map(item => item.value!).filter(item => item.resultOmitted === true)
    const viaWait = (await jobs(runner, { kind: 'wait', ids, until: 'any', timeoutMs: 0 }, opts) as { done: Item[] })
      .done.filter(item => item.resultOmitted === true)
    for (const omitted of [viaStatus, viaWait]) {
      expect(omitted.length).toBeGreaterThan(0)
      for (const item of omitted) {
        expect(item.result).toBeUndefined()
        expect(item.truncated).toBe(true)
        expect(item.truncatedReason).toBe('batch_limit')
        expect(item.truncatedReasons).toEqual(['max_chars', 'batch_limit'])
        expect(item.fullResultHint).toContain('bridge_status')
        expect(item.fullResultHint).toContain('40,000')
        expect(item.fullResultHint).toContain('32,000')
        expect(item.fullResultHint).toContain('DSH')
        expect(item.fullResultHint).toContain('sessionId')
        expect(item.fullResultHint).not.toContain('完整结果')
      }
    }
  })
})

describe('N32-13: QUEUE_FULL does not persist or consume requestId', () => {
  it('throws QUEUE_FULL without writing SQLite and lets the same requestId succeed once queue drains', async () => {
    const { db, runner, turns } = runnerKit({ maxActive: 1, maxQueued: 1 })
    const j1 = runner.submit('q-1', 'first', 'main')
    await tick()
    const j2 = runner.submit('q-2', 'second', 'main')
    expect(j2.state).toBe('queued')

    // Queue is full: new requestId is rejected without persisting.
    expect(() => runner.submit('q-3', 'third', 'main')).toThrow('QUEUE_FULL')
    expect(runner.hasRequest('q-3')).toBe(false)
    expect(db.getByRequest('live:main', 'q-3')).toBeUndefined()

    // Already-registered requestId still replays idempotently while queue is full.
    expect(runner.submit('q-1', 'first', 'main').id).toBe(j1.id)
    expect(runner.submit('q-2', 'second', 'main').id).toBe(j2.id)

    // Drain j1 -> j2 starts -> queue now has room -> same requestId q-3 succeeds!
    turns[0]!.finish({ stopReason: 'end_turn', text: 'done 1' })
    await tick()
    const j3 = runner.submit('q-3', 'third', 'main')
    expect(j3.state).toBe('queued')
    expect(j3.requestId).toBe('q-3')
  })
})

describe('N32-14 & 44: sent unload -> uncertain; upstream public error codes end-to-end without raw leaks', () => {
  it('marks BRIDGE_UNLOADED, STREAM_CLOSED, and UPSTREAM_TIMEOUT as uncertain when sent=true', async () => {
    for (const code of ['BRIDGE_UNLOADED', 'STREAM_CLOSED', 'UPSTREAM_TIMEOUT']) {
      const { runner, turns } = runnerKit()
      const j = runner.submit(`sent-${code}`, 'work', 'main')
      await tick()
      turns[0]!.finish({ stopReason: 'error', text: '', code, sent: true })
      await tick()
      const s = runner.status(j.id)
      expect(s.state, code).toBe('uncertain')
      expect(s.error, code).toBe(code)
    }
  })

  it('preserves fixed upstream public codes to T3 receipt, diagnostics, and TraceView, while hiding unknown raw text', async () => {
    const cases: Array<[string, string]> = [
      ['HTTP_401', 'HTTP_401'],
      ['HTTP_402', 'HTTP_402'],
      ['HTTP_403', 'HTTP_403'],
      ['HTTP_404', 'HTTP_404'],
      ['RATE_LIMIT', 'RATE_LIMITED'],
      ['QUOTA', 'QUOTA_EXCEEDED'],
      ['HTTP_503', 'HTTP_503'],
      ['UPSTREAM_UNAVAILABLE', 'UPSTREAM_UNAVAILABLE'],
      ['CONTEXT_WINDOW_EXCEEDED', 'CONTEXT_WINDOW_EXCEEDED'],
    ]
    for (const [raw, expected] of cases) {
      const { runner, turns } = runnerKit()
      const j = runner.submit(`up-${raw}`, 'work', 'main')
      await tick()
      turns[0]!.finish({ stopReason: 'error', text: '', code: raw, sent: false })
      await tick()
      const s = runner.status(j.id)
      expect(s.state).toBe('failed')
      expect(s.error).toBe(expected)
      expect(s.activity.message).toMatch(/[\p{Script=Han}]/u)
      expect(s.activity.message).not.toContain('任务已失败（终态）')

      const diag = diagnosticReport({ job: s })
      expect(diag.unrecognizedErrors).toBe(0)
      expect(diag.next.code).toBe(expected)
      expect(diag.next.text).toMatch(/[\p{Script=Han}]/u)
      expect(traceErrorLabel(expected)).toMatch(/[\p{Script=Han}]/u)
    }

    // Unknown raw error code is never passed through.
    const { runner, turns } = runnerKit()
    const j = runner.submit('up-secret', 'work', 'main')
    await tick()
    turns[0]!.finish({ stopReason: 'error', text: '', code: 'VENDOR_INTERNAL_SECRET_DETAIL', sent: true })
    await tick()
    const s = runner.status(j.id)
    expect(s.state).toBe('failed')
    expect(s.error).toBe('TURN_FAILED')
    expect(JSON.stringify(s)).not.toContain('VENDOR_INTERNAL_SECRET_DETAIL')
  })
})

describe('N32-15: underscore normalization + exhaustive check of every persistable error code', () => {
  it('normalizes hyphen/underscore and covers 0.2.19 codes in TraceView and diagnostics', () => {
    for (const code of [
      'WORKER_UNAVAILABLE', 'PARALLEL_OFF', 'OWNER_JOINED', 'EMPTY_ANSWER',
      'SUBSCRIPTION_EXHAUSTED', 'SUBSCRIPTION_RELOADED', 'SMART_FLASH_LIVE_NO_ROUTE',
      'BRIDGE_UNLOADED', 'EFFORT_NOT_SUPPORTED',
    ]) {
      expect(traceErrorLabel(code), code).toMatch(/[\p{Script=Han}]/u)
      expect(traceErrorLabel(code.replaceAll('_', '-')), `${code} hyphen`).toBe(traceErrorLabel(code))
      const diag = diagnosticReport({ job: { id: 'j1', state: 'failed', error: code } })
      expect(diag.unrecognizedErrors, code).toBe(0)
      expect(diag.next.code, code).toBe(code)
    }
  })

  it('enumerates EVERY error code persisted by source files and fails if any lacks Chinese wording or uses hyphens', () => {
    const persisted = new Set<string>()
    for (const c of SPECIFIC_ERRORS) persisted.add(c)
    for (const v of Object.values(TASK_CODES)) persisted.add(v)
    for (const v of Object.values(DESKTOP_CODES)) persisted.add(v.toUpperCase().replaceAll('-', '_'))
    for (const v of Object.values(LIVE_CODES)) persisted.add(v.toUpperCase().replaceAll('-', '_'))

    // Scan runner.ts, desktop.ts, broker.ts, store.ts for all literal error codes persisted into jobs.error.
    const files = ['runner.ts', 'desktop.ts', 'broker.ts', 'store.ts']
    for (const file of files) {
      const src = readFileSync(join(SRC_DIR, file), 'utf8')
      for (const m of src.matchAll(/\{\s*error\s*:\s*['"]([A-Za-z0-9_-]+)['"]/g)) persisted.add(m[1]!)
      for (const m of src.matchAll(/interrupt(?:Workers)?\(\s*['"]([A-Za-z0-9_-]+)['"]/g)) persisted.add(m[1]!)
      for (const m of src.matchAll(/error\s*:\s*[^,\n?]+\?\s*['"]([A-Z][A-Z0-9_-]+)['"]\s*:\s*['"]([A-Z][A-Z0-9_-]+)['"]/g)) {
        persisted.add(m[1]!)
        persisted.add(m[2]!)
      }
      for (const m of src.matchAll(/unconfirmed\([^,]+,[^,]+,[^)]*['"]([A-Z][A-Z0-9_-]+)['"]/g)) persisted.add(m[1]!)
    }
    // Also include runner catch/fallback codes explicitly.
    for (const c of ['BRIDGE_CLOSING', 'JOURNAL_UNAVAILABLE', 'BACKEND_ERROR', 'TURN_REFUSED', 'TURN_FAILED',
      'CANCEL_NOT_CONFIRMED', 'TIMEOUT_UNCONFIRMED', 'NO_CONFIRMED_ANSWER', 'NO_PUBLIC_RESULT',
      'PREVIOUS_OWNER_LOST', 'NOT_SENT', 'QUEUE_FULL', 'BRIDGE_CLOSED', 'DISCONNECTED',
      'PAIR_REVOKED', 'PAIR_EXPIRED', 'ACP_DISCONNECTED', 'ACP_STOP_UNCONFIRMED']) {
      persisted.add(c)
    }

    // Verify BridgePanel.tsx PANEL_ERRORS has no hyphenated keys.
    const panelSrc = readFileSync(join(SRC_DIR, 'client/BridgePanel.tsx'), 'utf8')
    const panelBlock = /const PANEL_ERRORS = new Map\(\[([\s\S]*?)\]\)/.exec(panelSrc)?.[1] ?? ''
    for (const m of panelBlock.matchAll(/\[\s*'([^']+)'/g)) {
      expect(m[1], `PANEL_ERRORS key ${m[1]} must use underscores`).not.toContain('-')
    }

    const missingTrace: string[] = []
    const missingDiag: string[] = []
    const hyphenated: string[] = []
    for (const code of [...persisted].sort()) {
      if (code.includes('-')) hyphenated.push(code)
      const label = traceErrorLabel(code)
      if (!label || !/\p{Script=Han}/u.test(label)) missingTrace.push(code)
      const report = diagnosticReport({ job: { id: 'j1', state: 'failed', error: code } })
      if (report.unrecognizedErrors > 0 || report.next.code !== code || !/\p{Script=Han}/u.test(report.next.text)) {
        missingDiag.push(code)
      }
    }
    expect(hyphenated, `Persisted codes with hyphens: ${hyphenated.join(', ')}`).toEqual([])
    expect(missingTrace, `Missing Chinese TraceView label: ${missingTrace.join(', ')}`).toEqual([])
    expect(missingDiag, `Missing Chinese diagnostic entry: ${missingDiag.join(', ')}`).toEqual([])
  })
})

describe('N32-16, 33, 34: main sessionId normalization, missing-Flash refusal & health max=0, manual replay with new', () => {
  async function liveSetup(opts: { remember?: boolean } = {}) {
    const host = await openLiveHost({ panel: true })
    const root = mkdtempSync(join(tmpdir(), 'n32-live-'))
    const db = new JobStore(join(root, 'jobs.sqlite'))
    const clients: RememberedClient[] = []
    cleanups.push(async () => {
      for (const c of clients.splice(0)) c.close()
      await host.close().catch(() => {})
      db.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    })
    const main = 's-main'
    await host.open(main)
    if (opts.remember !== false) enrollDevice(root, main, true)
    let installed: ReturnType<typeof installLiveDesktop> | undefined
    await host.ctx.plugin({
      name: 'hb-n32',
      inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
      async apply(ctx: Context) {
        const base = dshWorkerHost(ctx)
        const workerHost: WorkerHost = {
          ...base,
          setMode: (id, mode) => host.setSandboxMode(id, mode as 'read-only'),
        }
        installed = installLiveDesktop(ctx, db, Date.now, root, { workerHost: () => workerHost })
        await installed.restored
      },
    })
    const fast: Script = answer('ok-answer')
    class Always extends Map<string, Script[]> { override get() { return [fast] } }
    ;(host.go as unknown as { scripts: Map<string, Script[]> }).scripts = new Always()
    const t3 = () => { const c = new RememberedClient(root); clients.push(c); return c }
    return { host, db, root, main, installed: installed!, t3 }
  }

  it('N32-16: submitting with the main session own sessionId succeeds on the main session', async () => {
    const { main, t3 } = await liveSetup()
    const client = t3()
    const r1 = await client.handle({ kind: 'submit', requestId: 'main-id-1', text: 'first' }) as { id: string }
    const w1 = await client.handle({ kind: 'wait', id: r1.id, until: 'terminal', timeoutMs: 5_000 }) as { job: { state: string; sessionId: string } }
    expect(w1.job.state).toBe('completed')
    expect(w1.job.sessionId).toBe(main)

    // Pass the main session's own sessionId back — must NOT throw BOUND_SESSION_ONLY.
    const r2 = await client.handle({ kind: 'submit', requestId: 'main-id-2', text: 'second', sessionId: main }) as { id: string }
    const w2 = await client.handle({ kind: 'wait', id: r2.id, until: 'terminal', timeoutMs: 5_000 }) as { job: { state: string; sessionId: string; result: string } }
    expect(w2.job.state).toBe('completed')
    expect(w2.job.sessionId).toBe(main)
    expect(w2.job.result).toContain('ok-answer')
  })

  it('N32-33: missing Smart Flash or bypass permission rejects sessionId:"new" immediately without consuming requestId and reports parallel.max=0', async () => {
    const { host, db, main, t3 } = await liveSetup()
    const client = t3()
    // Warm up lineCache via health first while Flash is available.
    const hBefore = await client.handle({ kind: 'health' }) as { flashAvailable: boolean; parallel: { max: number } }
    expect(hBefore.flashAvailable).toBe(true)
    expect(hBefore.parallel.max).toBeGreaterThan(0)

    // Permission bypass on main session -> immediate PERMISSION_BYPASS without queueing or taking requestId.
    host.setSandboxMode(main, 'danger-full-access')
    await expect(client.handle({ kind: 'submit', requestId: 'bypass-new', text: 'hello', sessionId: 'new' }))
      .rejects.toMatchObject({ remoteCode: 'PERMISSION_BYPASS' })
    expect(db.getByRequest(`live:${main}`, 'bypass-new')).toBeUndefined()
    host.setSandboxMode(main, 'workspace-write')

    // Withdraw Smart Flash -> immediate SUBSCRIPTION_UNAVAILABLE without queueing, and health parallel.max = 0 even within cache window.
    await host.unloadFlash()
    const hAfter = await client.handle({ kind: 'health' }) as { flashAvailable: boolean; parallel: { max: number } }
    expect(hAfter.flashAvailable).toBe(false)
    expect(hAfter.parallel.max).toBe(0)
    await expect(client.handle({ kind: 'submit', requestId: 'no-flash-new', text: 'hello', sessionId: 'new' }))
      .rejects.toMatchObject({ remoteCode: 'SUBSCRIPTION_UNAVAILABLE' })
    expect(db.getByRequest(`live:${main}`, 'no-flash-new')).toBeUndefined()
  })

  it('N32-34: manual pairing replaying an existing requestId with sessionId:"new" returns original receipt instead of BOUND_SESSION_ONLY', async () => {
    const { installed, main } = await liveSetup({ remember: false })
    const view = await installed.control(main, { kind: 'enable', alias: 'manual-n32' })
    const client = new DesktopClient('subscription')
    cleanups.push(() => client.close())
    await client.handle({ kind: 'pair', alias: view.alias })
    let pendingId: string | undefined
    for (let i = 0; i < 40 && !pendingId; i++) {
      const v = await installed.control(main, { kind: 'read' })
      pendingId = v.pending?.id
      if (!pendingId) await tick(25)
    }
    expect(pendingId).toBeTruthy()
    await installed.control(main, { kind: 'pair', id: pendingId!, accept: true, allowSend: true })
    for (let i = 0; i < 40; i++) {
      const c = await client.handle({ kind: 'connection' }) as { paired?: boolean }
      if (c.paired) break
      await tick(25)
    }

    const first = await client.handle({ kind: 'submit', requestId: 'man-replay-1', text: 'hello manual' }) as { id: string }
    const waited = await client.handle({ kind: 'wait', id: first.id, until: 'terminal', timeoutMs: 5_000 }) as { job: { state: string } }
    expect(waited.job.state).toBe('completed')

    // Replaying existing requestId with sessionId:"new" returns original receipt directly.
    const replay = await client.handle({ kind: 'submit', requestId: 'man-replay-1', text: 'hello manual', sessionId: 'new' }) as { id: string; state: string }
    expect(replay.id).toBe(first.id)
    expect(replay.state).toBe('completed')

    // Different text with same requestId still throws conflict.
    await expect(client.handle({ kind: 'submit', requestId: 'man-replay-1', text: 'changed text', sessionId: 'new' }))
      .rejects.toMatchObject({ remoteCode: 'conflict' })

    // Brand-new requestId with sessionId:"new" on manual pairing still throws PARALLEL_OFF.
    await expect(client.handle({ kind: 'submit', requestId: 'man-brand-new', text: 'hello', sessionId: 'new' }))
      .rejects.toThrow(/PARALLEL_OFF/)
  })
})
