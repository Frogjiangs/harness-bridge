import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { DesktopAgent } from '../../../src/desktop-agent.ts'
import { JobStore } from '../../../src/store.ts'
import { Workers, dshWorkerHost, workerTitle } from '../../../src/workers.ts'

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

describe('N25 · JobStore durable boundary writes vs WAL NORMAL progress writes', () => {
  it('commits create/start/terminal under synchronous=FULL while standalone append/addWorker use synchronous=NORMAL', () => {
    const dir = tempDir('n25-store-sync-')
    const file = join(dir, 'jobs.sqlite')
    const modes: Array<{ op: string; sync: string }> = []
    let currentSync = 'FULL'
    const origExec = DatabaseSync.prototype.exec
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      const m = /PRAGMA\s+synchronous\s*=\s*(FULL|NORMAL)/i.exec(sql)
      if (m) currentSync = m[1]!.toUpperCase()
      if (/^\s*COMMIT\s*$/i.test(sql)) modes.push({ op: 'COMMIT', sync: currentSync })
      return origExec.call(this, sql)
    })

    const store = new JobStore(file)
    try {
      modes.length = 0
      const { job } = store.create('s1', 'req-1', 'fp-1')
      expect(modes.at(-1)?.sync).toBe('FULL')

      store.addWorker('s1', 'w-1', Date.now(), 'T3 · demo')
      expect(modes.at(-1)?.sync).toBe('NORMAL')

      expect(store.start('s1', job.id, 'w-1')).toBe(true)
      expect(modes.at(-1)?.sync).toBe('FULL')

      for (let i = 0; i < 5; i++) {
        const seq = store.append('s1', job.id, 'text', { chars: 40 }, true)
        expect(seq).toBeGreaterThan(1)
        expect(modes.at(-1)?.sync).toBe('NORMAL')
      }
      store.append('s1', job.id, 'status.route', { route: 'go', endpoint: 'go-1' }, false)
      expect(modes.at(-1)?.sync).toBe('NORMAL')

      const ended = store.transition('s1', job.id, ['running'], 'completed', { result: 'ok' })
      expect(ended?.state).toBe('completed')
      expect(modes.at(-1)?.sync).toBe('FULL')
    } finally {
      spy.mockRestore()
      store.close()
    }
  })

  it('survives abrupt process termination (power-loss simulation) at registered, sent, and ended boundaries', () => {
    const dir = tempDir('n25-store-crash-')
    const file = join(dir, 'jobs.sqlite')
    const storeUrl = new URL('../../../src/store.ts', import.meta.url).href

    const runCrashStage = (stage: 'registered' | 'sent' | 'ended', jobId?: string) => {
      const script = `
        import { JobStore } from ${JSON.stringify(storeUrl)};
        const store = new JobStore(${JSON.stringify(file)});
        const stage = ${JSON.stringify(stage)};
        if (stage === 'registered') {
          const { job } = store.create('s-crash', 'req-crash', 'fp-crash');
          process.stdout.write(JSON.stringify({ id: job.id }) + '\\n');
        } else if (stage === 'sent') {
          const id = ${JSON.stringify(jobId ?? '')};
          store.addWorker('s-crash', 'w-crash', Date.now(), 'T3 · crash');
          if (!store.start('s-crash', id, 'w-crash')) process.exit(2);
          store.append('s-crash', id, 'progress', { status: 'starting' }, true);
          process.stdout.write(JSON.stringify({ id, sent: true }) + '\\n');
        } else {
          const id = ${JSON.stringify(jobId ?? '')};
          store.append('s-crash', id, 'text', { chars: 12 }, true);
          const done = store.transition('s-crash', id, ['running'], 'completed', { result: 'final-answer' });
          if (!done) process.exit(3);
          process.stdout.write(JSON.stringify({ id, ended: true }) + '\\n');
        }
        // Abruptly terminate WITHOUT calling store.close() to simulate sudden crash / power loss.
        process.kill(process.pid, 'SIGKILL');
      `
      let out = ''
      try {
        out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          encoding: 'utf8',
          windowsHide: true,
        })
      } catch (err) {
        const e = err as { stdout?: string; signal?: string | null; status?: number | null }
        out = String(e.stdout ?? '')
        expect(e.signal === 'SIGKILL' || e.status !== 0).toBe(true)
      }
      return JSON.parse(out.trim()) as { id: string }
    }

    // 1. Crash immediately after create() -> must remain queued.
    const { id } = runCrashStage('registered')
    {
      const check = new JobStore(file)
      try {
        expect(check.get('s-crash', id)?.state).toBe('queued')
      } finally { check.close() }
    }

    // 2. Crash immediately after addWorker() + start() -> must remain running with sessionId & worker row (never reverted to queued).
    runCrashStage('sent', id)
    {
      const check = new JobStore(file)
      try {
        const job = check.get('s-crash', id)
        expect(job?.state).toBe('running')
        expect(job?.sessionId).toBe('w-crash')
        expect(check.workers('s-crash').some(w => w.sessionId === 'w-crash')).toBe(true)
      } finally { check.close() }
    }

    // 3. Crash immediately after terminal transition -> must remain completed with final result.
    runCrashStage('ended', id)
    {
      const check = new JobStore(file)
      try {
        const job = check.get('s-crash', id)
        expect(job?.state).toBe('completed')
        expect(job?.result).toBe('final-answer')
        expect(job?.endedAt).toBeGreaterThan(0)
      } finally { check.close() }
    }
  })
})

describe('N25 · Workers.open defers attachSession/rename after permission verification', () => {
  function mockDsh(opts: {
    attachGate: PromiseWithResolvers<void>
    renameGate: PromiseWithResolvers<void>
    setModeFails?: boolean
  }) {
    const order: string[] = []
    const sessions = new Map<string, { id: string; mode: string; cwd: string; title?: string }>()
    sessions.set('main-1', { id: 'main-1', mode: 'read-only', cwd: '/proj' })
    let seq = 0
    const ctx = {
      get(name: string) {
        if (name === 'agents') {
          return {
            async create(o: { sessionId: unknown; meta?: { cwd?: string } }) {
              order.push('agents.create')
              const id = `w-${++seq}`
              sessions.set(id, { id, mode: 'workspace-write', cwd: o.meta?.cwd ?? '/proj' })
              return {
                agent: { session: { id } },
                async dispose() { order.push(`dispose:${id}`) },
              }
            },
            get(id: unknown) { return sessions.has(String(id)) ? {} : undefined },
          }
        }
        if (name === 'sessions') {
          return {
            get(id: unknown) {
              const s = sessions.get(String(id))
              if (!s) return undefined
              return {
                id: s.id,
                header: { cwd: s.cwd },
                async append(type: string, data: { mode?: string }) {
                  if (type === 'sandbox/mode') {
                    order.push(`setMode:${s.id}`)
                    if (opts.setModeFails) throw Error('MODE_UNSETTABLE')
                    if (data.mode) s.mode = data.mode
                  }
                },
              }
            },
          }
        }
        if (name === 'sandboxPolicy') {
          return {
            resolve({ session }: { session: { id: string } }) {
              return { mode: sessions.get(session.id)?.mode }
            },
          }
        }
        if (name === 'workspaceRegistry') {
          return {
            list() {
              return [{
                sessionIds: ['main-1'],
                async attachSession(id: unknown) {
                  order.push(`attach:start:${String(id)}`)
                  await opts.attachGate.promise
                  order.push(`attach:end:${String(id)}`)
                },
              }]
            },
            async archiveSession(id: unknown) { order.push(`archive:${String(id)}`) },
          }
        }
        if (name === 'sessionTitle') {
          return {
            async rename(s: { id: string }, title: string) {
              order.push(`rename:start:${s.id}`)
              await opts.renameGate.promise
              const row = sessions.get(s.id)
              if (row) row.title = title
              order.push(`rename:end:${s.id}`)
            },
            get(s: { id: string }) { return { title: sessions.get(s.id)?.title } },
          }
        }
        return undefined
      },
    } as unknown as Context

    const agent: DesktopAgent = {
      inspect: (id: string) => sessions.has(id)
        ? { available: true, busy: false, provider: 'smart-flash', model: 'deepseek-v4.1-flash-1214' }
        : { available: false, busy: false, provider: '', model: '', reason: 'missing' },
      run: async () => ({ stopReason: 'end_turn', text: 'ok' }),
    }
    return { ctx, agent, sessions, order }
  }

  it('returns right after create + setMode verify without waiting for attachSession/rename, and runs both in background', async () => {
    const dir = tempDir('n25-workers-fast-')
    const db = new JobStore(join(dir, 'jobs.sqlite'))
    const attachGate = Promise.withResolvers<void>()
    const renameGate = Promise.withResolvers<void>()
    const { ctx, agent, sessions, order } = mockDsh({ attachGate, renameGate })
    try {
      const host = dshWorkerHost(ctx)
      const workers = new Workers({ db, scope: 'sc', main: 'main-1', host, agent })
      // Must resolve EVEN WHILE attachSession and rename are still blocked!
      const id = await Promise.race([
        workers.open('analyze parallel bottleneck'),
        new Promise<string>((_, reject) => setTimeout(() => reject(Error('OPEN_BLOCKED_ON_DECORATION')), 250)),
      ])
      expect(id).toBe('w-1')
      // Permission MUST already be set and verified before open() returned.
      expect(sessions.get(id)?.mode).toBe('read-only')
      expect(order).toEqual(['agents.create', 'setMode:w-1'])

      // Let setImmediate fire so attachSession & rename start in parallel in background.
      await new Promise(r => setImmediate(r))
      expect(order).toContain('attach:start:w-1')
      expect(order).toContain('rename:start:w-1')

      // archive() must wait for pending decoration before archiving.
      const archivePromise = host.archive!(id)
      await new Promise(r => setTimeout(r, 10))
      expect(order).not.toContain('archive:w-1')

      attachGate.resolve()
      renameGate.resolve()
      await archivePromise
      expect(sessions.get(id)?.title).toBe(workerTitle('analyze parallel bottleneck'))
      expect(order.indexOf('attach:end:w-1')).toBeLessThan(order.indexOf('archive:w-1'))
      expect(order.indexOf('rename:end:w-1')).toBeLessThan(order.indexOf('archive:w-1'))
    } finally {
      attachGate.resolve()
      renameGate.resolve()
      db.close()
    }
  })

  it('refuses before send and never calls attachSession/rename when setMode fails', async () => {
    const dir = tempDir('n25-workers-refuse-')
    const db = new JobStore(join(dir, 'jobs.sqlite'))
    const attachGate = Promise.withResolvers<void>()
    const renameGate = Promise.withResolvers<void>()
    attachGate.resolve()
    renameGate.resolve()
    const { ctx, agent, order } = mockDsh({ attachGate, renameGate, setModeFails: true })
    try {
      const host = dshWorkerHost(ctx)
      const workers = new Workers({ db, scope: 'sc', main: 'main-1', host, agent })
      await expect(workers.open('should fail perm')).rejects.toThrow('WORKER_UNAVAILABLE')
      await new Promise(r => setImmediate(r))
      expect(workers.state('w-1')).toBe('refused')
      expect(order.some(x => x.startsWith('attach:') || x.startsWith('rename:'))).toBe(false)
    } finally {
      db.close()
    }
  })
})
