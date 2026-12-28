import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { traceErrorLabel } from '../src/client/trace-model.ts'
import { diagnosticReport } from '../src/diagnostics.ts'
import { grantScope } from '../src/grant-scope.ts'
import { Runner } from '../src/runner.ts'
import { DEFAULT_CANCEL_MS, type RuntimeAdapter } from '../src/runtime-adapter.ts'
import { StandaloneAcpAdapter, type StandaloneAcpOptions } from '../src/standalone-acp-adapter.ts'
import { JobStore } from '../src/store.ts'

// One offline Node process. The log records what actually crossed stdio, including denied requests.
const peer = String.raw`
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const log = entry => appendFileSync(process.argv[2], JSON.stringify(entry) + '\n')
const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
const reply = (id, result) => send({ id, result })
const chunk = (sessionId, text, sessionUpdate = 'agent_message_chunk') => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } },
})
log({ method: 'spawn', cwd: process.cwd(), arg: process.argv[3], inherited: process.env.HB_TEST_PARENT })
let n = 0
const turns = new Map()
const permissions = new Map()
const input = createInterface({ input: process.stdin })
input.on('close', () => log({ method: 'exit' }))
input.on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  if (permissions.has(id)) {
    const { sessionId, promptId } = permissions.get(id)
    permissions.delete(id)
    log({ method: 'permission', result })
    chunk(sessionId, 'world')
    reply(promptId, { stopReason: 'end_turn' })
    return
  }
  log({ method, params })
  const sid = params.sessionId
  switch (method) {
    case 'initialize':
      reply(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } })
      break
    case 'session/new': reply(id, { sessionId: 'offline-' + (++n) }); break
    case 'session/resume': reply(id, {}); break
    case 'session/close':
      if (turns.get(sid)?.text === 'ignore-close') break
      turns.delete(sid)
      reply(id, {})
      break
    case 'session/prompt': {
      const text = params.prompt[0].text
      if (text === 'crash') process.exit(23)
      chunk(sid, 'private reasoning', 'agent_thought_chunk')
      if (['wait', 'ignore', 'ignore-close', 'end_turn', 'max_tokens'].includes(text)) {
        turns.set(sid, { id, text })
        chunk(sid, 'pending')
        break
      }
      chunk(sid, '<think>hidden</think>hello ')
      const requestId = 'permission-' + id
      permissions.set(requestId, { sessionId: sid, promptId: id })
      send({ id: requestId, method: 'session/request_permission', params: { sessionId: sid, options: [
        { kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' },
      ] } })
      break
    }
    case 'session/cancel': {
      const turn = turns.get(sid)
      if (turn && !turn.text.startsWith('ignore')) {
        turns.delete(sid)
        reply(turn.id, { stopReason: turn.text === 'wait' ? 'cancelled' : turn.text })
      }
      break
    }
  }
})
`

const scope = grantScope({ hostId: 'local', direction: 'in', grantId: 'trusted-grant', bindingId: 'project' })
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

function workspace() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime acp-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'workspace'), outside = join(dir, 'outside')
  mkdirSync(root)
  mkdirSync(outside)
  const script = join(dir, 'offline peer.mjs'), log = join(dir, 'wire.log')
  writeFileSync(script, peer)
  const calls = (method: string) => existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.method === method)
    : []
  return { dir, root, outside, script, log, calls, file: join(dir, 'jobs.sqlite') }
}

function start(space = workspace(), options: Partial<StandaloneAcpOptions> = {}) {
  const db = new JobStore(space.file)
  cleanups.push(() => db.close())
  cleanups.push(db.claimScope(scope))
  const adapter = new StandaloneAcpAdapter({
    root: space.root, rootId: 'project', command: process.execPath,
    args: [space.script, space.log, 'literal & argument'], timeoutMs: 3000,
    readPolicy: () => ({ mode: 'read-only', billing: 'local' }),
    onExit: () => runner.interrupt('ACP_DISCONNECTED'), ...options,
  })
  cleanups.push(() => adapter.dispose())
  const runner: Runner = new Runner(db, scope, adapter, { maxActive: 2, cancelMs: options.cancelMs, simulation: false })
  cleanups.push(() => runner.stop())
  runner.recover()
  return { ...space, db, runner, adapter }
}

async function terminal(runner: Runner, id: string) {
  return (await runner.wait(id, 0, 8000, 'terminal')).job
}

// Wait on an actual text event, so cancellation can never race the initial handshake or an unsent job.
async function streaming(runner: Runner, id: string) {
  let cursor = 0
  for (;;) {
    const next = await runner.wait(id, cursor, 5000)
    if (next.events.some(event => event.type === 'text')) {
      expect(next.job.state).toBe('running')
      return next.job.sessionId!
    }
    if (!next.events.length || next.cursor <= cursor) throw Error('expected live output for ' + id)
    cursor = next.cursor
  }
}

describe('standalone ACP runtime', () => {
  it('submits once with a trusted immutable job id, streams counts, rejects permission and returns only public text', async () => {
    vi.stubEnv('HB_TEST_PARENT', 'must not reach child')
    const { adapter, runner, calls, root } = start()
    const runtime: RuntimeAdapter = adapter
    const run = vi.spyOn(adapter, 'run')
    const input = JSON.stringify({ jobId: 'fake', grantId: 'fake', command: 'fake', env: { x: 'fake' }, mcpServers: [1], model: 'fake' })
    const { id } = runner.submit('request', input, undefined, undefined, 'untrusted-peer', root)
    const job = await terminal(runner, id)
    expect(job).toMatchObject({ state: 'completed', result: 'hello world', sessionId: 'offline-1' })
    expect(runner.submit('request', input, undefined, undefined, undefined, root).id).toBe(id)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0]![5]).toEqual({ jobId: id, grantId: 'trusted-grant' })
    expect(Object.isFrozen(run.mock.calls[0]![5])).toBe(true)
    const events = runner.events(id)
    expect(events.filter(e => e.type === 'text').map(e => e.data)).toEqual([
      { chars: '<think>hidden</think>hello '.length }, { chars: 5 },
    ])
    expect(JSON.stringify({ events, job })).not.toMatch(/hidden|private reasoning|fake/)
    expect(calls('spawn')).toEqual([{ method: 'spawn', cwd: root, arg: 'literal & argument' }])
    expect(calls('session/new')).toEqual([{ method: 'session/new', params: { cwd: root, mcpServers: [] } }])
    expect(calls('session/prompt')).toEqual([{ method: 'session/prompt', params: {
      sessionId: job.sessionId, prompt: [{ type: 'text', text: input }],
    } }])
    expect(calls('permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
    await runtime.dispose()
    await runtime.dispose()
    expect(calls('exit')).toHaveLength(1)
    await expect(adapter.acquire()).rejects.toThrow('WORKER_DISCONNECTED')
  })

  it('cancels only the owned prompt, coalesces duplicate stops and waits for a real cancellation reply', async () => {
    const { runner, adapter, calls } = start()
    const a = runner.submit('a', 'wait'), b = runner.submit('b', 'wait')
    const [left, right] = await Promise.all([streaming(runner, a.id), streaming(runner, b.id)])
    expect(left).not.toBe(right)
    expect(adapter.inspect(left)).toEqual({ ok: true, busy: true, rootId: 'project', billing: 'local', mode: 'read-only' })
    expect(await adapter.stopOwned('a')).toBe('unknown')
    expect(runner.cancel(a.id).state).toBe('cancelling')
    expect(await adapter.stopOwned(a.id)).toBe('stopped')
    expect((await terminal(runner, a.id)).state).toBe('cancelled')
    expect(calls('session/cancel')).toEqual([{ method: 'session/cancel', params: { sessionId: left } }])
    expect(runner.status(b.id).state).toBe('running')
    expect(await adapter.stopOwned(b.id)).toBe('stopped')
    expect((await terminal(runner, b.id)).state).toBe('cancelled')
  })

  it('keeps the billing refusal that happens between preflight and sending', async () => {
    let verified = true
    const { runner, adapter, calls } = start(workspace(), {
      readPolicy: () => ({ mode: 'read-only', billing: verified ? 'local' : undefined }),
    })
    const preflight = adapter.preflight.bind(adapter)
    vi.spyOn(adapter, 'preflight').mockImplementationOnce(async sid => {
      const refusal = await preflight(sid)
      verified = false
      return refusal
    })
    const job = await terminal(runner, runner.submit('billing', 'never send').id)
    expect(job).toMatchObject({ state: 'failed', error: 'BILLING_UNVERIFIED' })
    expect(calls('session/prompt')).toHaveLength(0)
    expect(traceErrorLabel(job.error!)).toContain('计费')
    expect(diagnosticReport({ job }).next.code).toBe('BILLING_UNVERIFIED')
  })

  it('latches revocation on update even if permission returns before the late end_turn', async () => {
    const { runner, adapter, calls, db } = start()
    let granted = true
    const run = adapter.run.bind(adapter)
    vi.spyOn(adapter, 'run').mockImplementationOnce((...args) => {
      const pending = run(...args)
      granted = false // The prompt is already in flight, before its first update.
      return pending
    })
    const stop = adapter.stopOwned.bind(adapter)
    vi.spyOn(adapter, 'stopOwned').mockImplementationOnce(id => {
      granted = true
      return stop(id)
    })
    const guard = Object.assign(() => true, { granted: () => granted })
    const { id } = runner.submit('revoked', 'end_turn', undefined, guard)
    const job = await terminal(runner, id)
    expect(job).toMatchObject({ state: 'uncertain', error: 'PAIR_REVOKED' })
    expect(job.result).toBeUndefined()
    expect(runner.events(id).some(e => e.type === 'text')).toBe(false)
    expect(db.pendingReview(scope, job.sessionId!)).toBe(id)
    expect(calls('session/cancel')).toHaveLength(1)
    const held = runner.submit('held', 'never send', job.sessionId)
    expect(await terminal(runner, held.id)).toMatchObject({ error: 'SESSION_MUST_RECONCILE' })
    expect(calls('session/prompt')).toHaveLength(1)
  })

  it.each(['end_turn', 'max_tokens'])('checks the grant again when %s arrives without another update', async reason => {
    const { adapter } = start()
    const sid = await adapter.acquire()
    const first = Promise.withResolvers<void>()
    let allowed = true
    const result = adapter.run(sid, reason, new AbortController().signal, () => first.resolve(), () => allowed, { jobId: 'late' })
    await first.promise
    allowed = false
    expect(await adapter.stopOwned('late')).toBe('unknown')
    expect(await result).toEqual({ stopReason: 'cancel_unconfirmed', text: '', code: 'PAIR_REVOKED' })
    expect(adapter.inspect(sid)).toEqual({ ok: false, code: 'SESSION_MUST_RECONCILE' })
  })

  it.each([false, true])('never treats a dispose close as cancellation acknowledgement (pending stop %s)', async stopping => {
    const { runner, adapter, db, calls } = start()
    const { id } = runner.submit('closing', 'ignore')
    const sid = await streaming(runner, id)
    const stop = stopping ? adapter.stopOwned(id) : undefined
    const closed = adapter.dispose()
    expect(await (stop ?? adapter.stopOwned(id))).toBe('unknown')
    await closed
    expect(await terminal(runner, id)).toMatchObject({ state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED' })
    expect(db.pendingReview(scope, sid)).toBe(id)
    expect(calls('session/close')).toHaveLength(1)
    expect(calls('session/cancel')).toHaveLength(stopping ? 1 : 0)
  })

  it('bounds a silent close of an active prompt by cancelMs, independently of control requests', async () => {
    const { runner, adapter } = start(workspace(), { cancelMs: 250 })
    const { id } = runner.submit('closing', 'ignore-close')
    const sid = await streaming(runner, id)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const closing = adapter.dispose()
      await vi.advanceTimersByTimeAsync(250)
      expect(adapter.busy(sid)).toBe(false)
      expect(runner.status(id)).toMatchObject({ state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED' })
      await closing
    } finally { vi.useRealTimers() }
  })

  it.each([undefined, 250])('releases a silent turn at the runner cancellation deadline (%s ms)', async cancelMs => {
    const { runner, adapter } = start(workspace(), { timeoutMs: undefined, cancelMs })
    const { id } = runner.submit('silent', 'ignore')
    const sid = await streaming(runner, id)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      runner.cancel(id)
      const stop = adapter.stopOwned(id)
      await vi.advanceTimersByTimeAsync((cancelMs ?? DEFAULT_CANCEL_MS) - 1)
      expect(adapter.busy(sid)).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(adapter.busy(sid)).toBe(false)
      expect(await stop).toBe('unknown')
      expect(runner.status(id)).toMatchObject({ state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED' })
    } finally { vi.useRealTimers() }
  })

  it('maps a silent cancel to unknown and uncertain, holds the journal fence until review, then resumes', async () => {
    const { runner, adapter, calls, root } = start(workspace(), { timeoutMs: 1000 })
    const { id } = runner.submit('ignore', 'ignore')
    const sessionId = await streaming(runner, id)
    expect(runner.cancel(id).state).toBe('cancelling')
    expect(await adapter.stopOwned(id)).toBe('unknown')
    expect(await terminal(runner, id)).toMatchObject({ state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED' })
    const held = runner.submit('held', 'never send', sessionId)
    expect(await terminal(runner, held.id)).toMatchObject({ error: 'SESSION_MUST_RECONCILE' })
    expect(calls('session/prompt')).toHaveLength(1)
    runner.acknowledge(id)
    const next = runner.submit('after', 'continue', sessionId)
    expect(await terminal(runner, next.id)).toMatchObject({ state: 'completed', result: 'hello world' })
    expect(calls('session/resume')).toEqual([{ method: 'session/resume', params: { sessionId, cwd: root, mcpServers: [] } }])
  })

  it('on actual process loss marks both in-flight jobs uncertain and withdraws queued work as NOT_SENT', async () => {
    const { runner, adapter, calls } = start()
    const running = runner.submit('running', 'wait')
    await streaming(runner, running.id)
    const crash = runner.submit('crash', 'crash')
    const queued = runner.submit('queued', 'never send')
    for (const { id } of [running, crash]) {
      expect(await terminal(runner, id)).toMatchObject({ state: 'uncertain', error: 'ACP_DISCONNECTED' })
      expect(await adapter.stopOwned(id)).toBe('unknown')
    }
    expect(await terminal(runner, queued.id)).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
    expect(runner.submit('crash', 'crash').id).toBe(crash.id)
    expect(calls('session/prompt')).toHaveLength(2)
    expect(calls('spawn')).toHaveLength(1)
  })

  it('recovers a reopened journal without starting or replaying any prompt', async () => {
    const space = workspace()
    const prior = new JobStore(space.file)
    const make = (name: string) => prior.create(scope, name, name).job.id
    const queued = make('queued'), running = make('running'), cancelling = make('cancelling')
    prior.start(scope, running, 'left')
    prior.start(scope, cancelling, 'right')
    prior.transition(scope, cancelling, ['running'], 'cancelling')
    prior.close()
    const { runner, calls, db } = start(space)
    expect(runner.status(queued)).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
    for (const id of [running, cancelling]) {
      expect(runner.status(id)).toMatchObject({ state: 'uncertain', error: 'PREVIOUS_OWNER_LOST' })
    }
    expect(db.pendingReview(scope, 'left')).toBe(running)
    expect(db.pendingReview(scope, 'right')).toBe(cancelling)
    expect(calls('spawn')).toEqual([])
  })

  it('refuses unregistered sessions before connecting and never resumes an id from a different binding', async () => {
    const { runner, adapter, calls } = start()
    expect(adapter.inspect('foreign')).toEqual({ ok: false, code: 'UNKNOWN_SESSION' })
    await expect(adapter.acquire('foreign')).rejects.toThrow('UNKNOWN_SESSION')
    expect(calls('spawn')).toEqual([])
    await adapter.acquire()
    const bad = runner.submit('bad', 'no', 'foreign')
    expect(await terminal(runner, bad.id)).toMatchObject({ state: 'failed', error: 'UNKNOWN_SESSION' })
    expect(calls('session/resume')).toEqual([])
    expect(calls('session/prompt')).toEqual([])
  })

  it('rejects a different cwd and rechecks a redirected workspace before any prompt', async () => {
    const space = workspace()
    const link = join(space.dir, 'alias')
    symlinkSync(space.root, link, 'junction')
    const { runner, adapter, calls } = start(space, { root: link })
    const bad = runner.submit('outside', 'no', undefined, undefined, undefined, space.outside)
    expect(await terminal(runner, bad.id)).toMatchObject({ state: 'failed', error: 'FOLDER_NOT_ALLOWED' })
    expect(calls('spawn')).toEqual([])
    const sid = await adapter.acquire()
    expect(await adapter.preflight(sid)).toBeUndefined()
    rmSync(link)
    symlinkSync(space.outside, link, 'junction')
    expect(await adapter.preflight(sid)).toBe('FOLDER_NOT_ALLOWED')
    expect(await adapter.run(sid, 'no', new AbortController().signal, () => {}, undefined, { jobId: 'test' }))
      .toMatchObject({ stopReason: 'refusal', code: 'FOLDER_NOT_ALLOWED' })
    expect(calls('session/prompt')).toEqual([])
  })

  it('requires explicit verified billing and rechecks the enforced mode and grant at send time', async () => {
    let policy: ReturnType<StandaloneAcpOptions['readPolicy']> = { mode: 'workspace-write' }
    const { adapter, calls } = start(workspace(), { readPolicy: () => policy })
    await expect(adapter.acquire()).rejects.toThrow('BILLING_UNVERIFIED')
    expect(calls('spawn')).toEqual([])
    policy = { mode: 'workspace-write', billing: 'subscription' }
    const sid = await adapter.acquire()
    expect(adapter.inspect(sid)).toEqual({ ok: true, mode: 'workspace-write', billing: 'subscription', busy: false, rootId: 'project' })
    policy = { mode: 'read-only', billing: 'subscription' }
    expect(await adapter.preflight(sid)).toBe('PERMISSION_UNVERIFIED')
    policy = { mode: 'workspace-write', billing: 'local' }
    expect(await adapter.preflight(sid)).toBe('BILLING_UNVERIFIED')
    policy = { mode: 'workspace-write', billing: 'subscription' }
    const controller = new AbortController()
    const run = (allowed: boolean) => adapter.run(sid, 'no', controller.signal, () => {}, () => allowed, { jobId: 'local' })
    expect(await run(false)).toMatchObject({ stopReason: 'refusal' })
    controller.abort()
    expect(await run(true)).toMatchObject({ stopReason: 'cancelled' })
    expect(calls('session/prompt')).toEqual([])
  })

  it('keeps the adapter contract and standalone implementation free of host imports', () => {
    for (const name of ['runtime-adapter', 'standalone-acp-adapter']) {
      const source = readFileSync(new URL('../src/' + name + '.ts', import.meta.url), 'utf8')
      expect(source).not.toMatch(/@deepseek-ai\/|['"]\.\/(?:acp-runtime|desktop[^'"]*|live-[^'"]*)\.ts/)
    }
  })
})
