import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { JobStore, JobStoreError } from '../../../src/store.ts'
import { WORKER_CACHE_MAX, WORKER_IDLE_MS, Workers, type WorkerHost } from '../../../src/workers.ts'
import { Runner, type Backend } from '../../../src/runner.ts'
import type { DesktopAgent } from '../../../src/desktop-agent.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.() })

it('bounds in-memory Workers records well past the cap while preserving old job lookup and requestId dedup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-n22-bounds-'))
  const db = new JobStore(join(dir, 'jobs.sqlite'))
  cleanups.push(() => { db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) })

  let clock = 1_700_000_000_000
  let seq = 0
  const archived = new Set<string>()
  const live = new Set<string>(['main-1'])
  const modes = new Map<string, string>([['main-1', 'read-only']])
  const cwds = new Map<string, string>([['main-1', dir]])

  const host: WorkerHost = {
    async create({ cwd }) {
      const id = `t3-w-${++seq}`
      live.add(id)
      modes.set(id, 'read-only')
      cwds.set(id, cwd)
      return id
    },
    modeOf: id => modes.get(id),
    cwdOf: id => cwds.get(id),
    setMode: (id, m) => { modes.set(id, m) },
    archive: async id => { archived.add(id); live.delete(id) },
    live: id => live.has(id),
    archived: id => archived.has(id),
    reopen: async id => { archived.delete(id); live.add(id) },
    userMessages: async () => 1,
  }

  const agent: DesktopAgent = {
    inspect: (id: string) => ({
      available: live.has(id),
      provider: 'smart-flash-live',
      model: 'flash-1214',
      busy: false,
      running: false,
    }),
  } as unknown as DesktopAgent

  const scope = 'live:main-1'
  const workers = new Workers({ db, scope, main: 'main-1', host, agent, now: () => clock })
  const backend: Backend = {
    acquire: async (sid, job) => sid ?? workers.open(job!.text),
    // As DSH does: the one user message this host reports is the bridge's own, journaled when it starts.
    run: async (_sid, text, _signal, emit) => { emit('progress', { status: 'started' }); return { stopReason: 'end_turn', text: `ok:${text}`, sent: true } },
  }
  const runner = new Runner(db, scope, backend, {
    session: 'main-1',
    workers: { slots: () => 4, maxQueued: 16 },
  })
  cleanups.push(() => runner.stop())

  const N = WORKER_CACHE_MAX + 56
  const created: Array<{ jobId: string; requestId: string; sessionId: string; text: string }> = []

  for (let i = 0; i < N; i += 4) {
    const batch: Array<{ id: string; requestId: string; text: string }> = []
    for (let j = 0; j < 4; j++) {
      const k = i + j + 1
      const requestId = `req-${k}`
      const text = `task-${k}`
      const sub = runner.submit(requestId, text, undefined)
      batch.push({ id: sub.id, requestId, text })
    }
    for (const item of batch) {
      const done = await runner.wait(item.id, 0, 5000, 'terminal')
      expect(done.job.state).toBe('completed')
      expect(done.job.sessionId).toMatch(/^t3-w-/)
      created.push({ jobId: item.id, requestId: item.requestId, sessionId: done.job.sessionId!, text: item.text })
    }
    clock += WORKER_IDLE_MS + 1_000
    await workers.sweep(sid => runner.sessionsInUse().running.has(sid) || runner.sessionsInUse().queued.has(sid))
  }

  // 1. In-memory Workers records must stay bounded, NOT grow linearly to N.
  expect(workers.list().length).toBeLessThanOrEqual(WORKER_CACHE_MAX)

  // 2. Oldest job (whose worker record was evicted from memory) is STILL queryable and known/reopenable.
  const first = created[0]!
  expect(workers.known(first.sessionId)).toBe(true)
  expect(workers.owns(first.sessionId)).toBe(true)
  expect(workers.state(first.sessionId)).toBe('released')
  expect(runner.status(first.jobId).state).toBe('completed')
  expect(db.getByRequest(scope, first.requestId)?.id).toBe(first.jobId)

  // 3. Replaying the oldest requestId returns the exact original receipt; conflicting input is rejected.
  const replay = runner.submit(first.requestId, first.text, undefined)
  expect(replay.id).toBe(first.jobId)
  expect(() => runner.submit(first.requestId, 'different-text', undefined)).toThrow(JobStoreError)
})
