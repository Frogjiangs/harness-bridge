/**
 * 0.4.88 走查回归：
 * 1. 标准 T3 临时工作区 `~/.t3/scratch/<项目>` 可派活，`~/.t3`、`~/.t3/scratch` 本身及其他子目录照旧拦截；
 *    `AppData\Local\T3-Example\t3\scratch\...` 与 `...\worktrees\...` 照旧可用。
 * 2. 点击「清理已完成的会话」时，先前已归档（含上次清理、闲置自动归档、创建被拒、重启后恢复）的会话不再计入 `skipped.already`，
 *    面板确认框显示几个、清理完就报几个。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { workFolder } from '../src/folders.ts'
import { installLiveDesktop } from '../src/live-desktop.ts'
import { RememberedClient } from '../src/remembered-client.ts'
import { enrollDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { WORKER_IDLE_MS, Workers, dshWorkerHost, type WorkerHost } from '../src/workers.ts'
import { answer, openLiveHost, type Script } from './r6/agent/live-fixture.ts'
import { reopener } from './r6/audit/a21-send/kit.ts'

vi.setConfig({ testTimeout: 60_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

function tempDir(prefix: string) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return dir
}

const refusal = (run: () => unknown) => {
  try {
    run()
    return 'ok'
  } catch (e) {
    return (e as Error).message
  }
}

describe('T3 临时工作区目录规则', () => {
  it('标准 ~/.t3/scratch/<项目> 放行，~/.t3 与 ~/.t3/scratch 本身及别的子目录照旧拦截，T3-Example 路径不受影响', () => {
    const root = tempDir('hb-t3-scratch-')
    const home = join(root, 'me')
    const mk = (...parts: string[]) => {
      const dir = join(home, ...parts)
      mkdirSync(dir, { recursive: true })
      return dir
    }

    const prevAppData = process.env.APPDATA
    const roaming = mk('AppData', 'Roaming')
    process.env.APPDATA = roaming
    cleanups.push(() => {
      if (prevAppData === undefined) delete process.env.APPDATA
      else process.env.APPDATA = prevAppData
    })

    const scratchRoot = mk('.t3', 'scratch')
    const scratchProject = mk('.t3', 'scratch', 'ws-1')
    const scratchSub = mk('.t3', 'scratch', 'ws-1', 'packages', 'web')
    const worktreeProject = mk('.t3', 'worktrees', 'site')
    const worktreeBranch = mk('.t3', 'worktrees', 'site', 'feat')
    const t3Userdata = mk('.t3', 'userdata')
    const t3UserdataSub = mk('.t3', 'userdata', 'profile')
    const t3Config = mk('.t3', 'config')
    const claudeScratch = mk('.claude', 'scratch', 'proj')
    const agentsScratch = mk('.agents', 'scratch', 'proj')
    const schoolScratch = mk('AppData', 'Local', 'T3-Example', 't3', 'scratch', 'ws-1')
    const schoolWorktree = mk('AppData', 'Local', 'T3-Example', 't3', 'worktrees', 'site')

    const linkToScratchProject = join(root, 'link-to-scratch')
    symlinkSync(scratchProject, linkToScratchProject, 'junction')
    const sneakyLinkToUserdata = join(scratchRoot, 'escape-userdata')
    symlinkSync(t3Userdata, sneakyLinkToUserdata, 'junction')
    const sneakyLinkToScratchRoot = join(scratchRoot, 'escape-root')
    symlinkSync(scratchRoot, sneakyLinkToScratchRoot, 'junction')

    // 允许：标准 ~/.t3/scratch/<项目>（含子目录与指向它的链接）、worktrees、T3-Example 下的 scratch 与 worktrees
    for (const good of [scratchProject, scratchSub, worktreeProject, worktreeBranch, schoolScratch, schoolWorktree]) {
      expect(workFolder(good, home), good).toBe(good)
    }
    expect(workFolder(linkToScratchProject, home)).toBe(scratchProject)

    // 拦截：~/.t3 本身、~/.t3/scratch 本身、~/.t3 下其他目录、其他点目录下的 scratch、符号链接逃逸、AppData\Roaming
    for (const bad of [
      join(home, '.t3'),
      scratchRoot,
      t3Userdata,
      t3UserdataSub,
      t3Config,
      claudeScratch,
      agentsScratch,
      sneakyLinkToUserdata,
      sneakyLinkToScratchRoot,
      roaming,
    ]) {
      expect(refusal(() => workFolder(bad, home)), bad).toBe('FOLDER_NOT_ALLOWED')
    }

    // 若 DSH_HOME 落在 ~/.t3/scratch/<某目录> 下，DSH 自己的数据目录仍被拦截
    const dshInside = mk('.t3', 'scratch', 'dsh-data')
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshInside
    cleanups.push(() => {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    })
    expect(refusal(() => workFolder(dshInside, home))).toBe('FOLDER_NOT_ALLOWED')
  })
})

describe('二次清理不把先前已归档会话算成跳过早已归档', () => {
  it('清理、闲置自动归档、创建被拒和重启恢复后的已归档会话，再点清理时 skipped.already 为 0；外部手动归档只报一次', async () => {
    const dir = tempDir('hb-cleanup-unit-')
    const dbFile = join(dir, 'jobs.sqlite')
    const modes = new Map<string, string>([['M', 'workspace-write']])
    const cwds = new Map<string, string>([['M', '/main']])
    const archived = new Set<string>()
    const loaded = new Set<string>(['M'])
    let nextId = 0
    let forceBadMode = false
    let clock = 1_000_000

    const host: WorkerHost = {
      async create(input) {
        const id = `w-${++nextId}`
        modes.set(id, forceBadMode ? 'danger-full-access' : 'workspace-write')
        cwds.set(id, input.cwd)
        loaded.add(id)
        return id
      },
      modeOf: id => modes.get(id),
      cwdOf: id => cwds.get(id),
      setMode: (id, mode) => { if (!forceBadMode) modes.set(id, mode) },
      archive: async id => { archived.add(id); loaded.delete(id) },
      archived: id => archived.has(id),
      unarchive: async id => { archived.delete(id) },
      live: id => loaded.has(id),
      load: async id => { loaded.add(id) },
      userMessages: async () => 0,
    }
    const agent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    const openWorkers = () => {
      const db = new JobStore(dbFile)
      let closed = false
      const close = () => { if (!closed) { closed = true; db.close() } }
      cleanups.push(close)
      return { db, close, workers: new Workers({ db, scope: 'live:M', main: 'M', host, agent, now: () => clock }) }
    }

    const firstRun = openWorkers()
    const w1 = await firstRun.workers.open('任务1')
    const w2 = await firstRun.workers.open('任务2')
    const w3 = await firstRun.workers.open('任务3')

    // 造一条 refused 会话（创建时权限对不上，自动标 refused 并归档）
    forceBadMode = true
    await expect(firstRun.workers.open('被拒任务')).rejects.toThrow('WORKER_UNAVAILABLE')
    forceBadMode = false
    await new Promise(r => setTimeout(r, 0))

    // 首次清理：w1 闲置被归档，w2/w3 在跑被跳过，refused 会话不计入 skipped.already
    const r1 = await firstRun.workers.cleanup(id => (id === w2 || id === w3 ? 'running' : undefined), () => 0)
    expect(r1).toEqual({ archived: 1, skipped: { running: 2, queued: 0, review: 0, owner: 0, already: 0, failed: 0 } })
    expect(archived.has(w1)).toBe(true)

    // w2 闲置 30 分钟被 sweep 自动归档
    clock += WORKER_IDLE_MS + 1000
    await firstRun.workers.sweep(id => id === w3)
    await new Promise(r => setTimeout(r, 0))
    expect(archived.has(w2)).toBe(true)
    expect(firstRun.workers.state(w2)).toBe('released')

    // 二次清理：只剩 w3 闲置，先前归档的 w1、w2 和 refused 都不得计入 skipped.already
    const r2 = await firstRun.workers.cleanup(() => undefined, () => 0)
    expect(r2).toEqual({ archived: 1, skipped: { running: 0, queued: 0, review: 0, owner: 0, already: 0, failed: 0 } })

    // 重启后从 SQLite 恢复：再开 w4 清理，历史 released/refused 同样不计入 skipped.already
    firstRun.close()
    const secondRun = openWorkers()
    const w4 = await secondRun.workers.open('重启后任务')
    const r3 = await secondRun.workers.cleanup(() => undefined, () => 0)
    expect(r3).toEqual({ archived: 1, skipped: { running: 0, queued: 0, review: 0, owner: 0, already: 0, failed: 0 } })
    expect(archived.has(w4)).toBe(true)

    // T3 续派已归档的 w1：重新激活后应能再次正常清理，再清一次也不报 already
    await secondRun.workers.prepare(w1)
    expect(secondRun.workers.state(w1)).toBe('active')
    const r4 = await secondRun.workers.cleanup(() => undefined, () => 0)
    expect(r4).toEqual({ archived: 1, skipped: { running: 0, queued: 0, review: 0, owner: 0, already: 0, failed: 0 } })
    const r5 = await secondRun.workers.cleanup(() => undefined, () => 0)
    expect(r5).toEqual({ archived: 0, skipped: { running: 0, queued: 0, review: 0, owner: 0, already: 0, failed: 0 } })

    // 活跃会话在 DSH 侧被用户手动先归档了：当次清理计入 already:1 并转 released，下一次清理不再重复计
    const w5 = await secondRun.workers.open('外部手动归档')
    archived.add(w5)
    const r6 = await secondRun.workers.cleanup(() => undefined, () => 0)
    expect(r6).toEqual({ archived: 0, skipped: { running: 0, queued: 0, review: 0, owner: 0, already: 1, failed: 0 } })
    expect(secondRun.workers.state(w5)).toBe('released')
    const r7 = await secondRun.workers.cleanup(() => undefined, () => 0)
    expect(r7).toEqual({ archived: 0, skipped: { running: 0, queued: 0, review: 0, owner: 0, already: 0, failed: 0 } })
  })

  it('真 DSH 运行环境：确认框看到几个待清理，二次清理就归档几个且 skipped.already 为 0', async () => {
    const host = await openLiveHost({ panel: true })
    const root = tempDir('hb-cleanup-live-')
    const db = new JobStore(join(root, 'jobs.sqlite'))
    const main = 's-main'
    const archivedIds: unknown[] = []
    const savedLogs = new Map<string, { header: Record<string, unknown>; events: Array<Record<string, unknown>> }>()

    // 捕获会话卸载前日志，用于续派时真实恢复
    {
      const original = Symbol.for('cordis.original')
      const agProxy = host.ctx.get('agents') as unknown as Record<PropertyKey, unknown>
      const agents = (agProxy[original] ?? agProxy) as {
        create(o: unknown): Promise<{ agent?: { session?: { id?: unknown; header?: Record<string, unknown>; snapshotEvents?: () => Array<Record<string, unknown>> } }; dispose(): Promise<void> }>
      }
      const origCreate = agents.create
      agents.create = async function (this: unknown, o: unknown) {
        const h = await origCreate.call(this, o)
        const sid = String(h.agent?.session?.id ?? (o as { sessionId?: unknown })?.sessionId ?? '')
        const origDispose = h.dispose.bind(h)
        h.dispose = async () => {
          const s = h.agent?.session
          if (s?.header && s?.snapshotEvents) {
            savedLogs.set(sid, { header: structuredClone(s.header), events: structuredClone(s.snapshotEvents()) })
          }
          await origDispose()
        }
        return h
      }
    }

    const reopen = reopener(host.ctx)
    await host.ctx.plugin({
      name: 'cleanup-live-services',
      inject: ['agents'],
      apply(ctx: Context) {
        ctx.provide('workspaceRegistry' as never, {
          list: () => [{ path: host.work, sessionIds: [SessionId(main)], attachSession: async () => {} }],
          create: async (p: string) => ({ path: p, sessionIds: [], attachSession: async () => {} }),
          get archivedSessionIds() { return archivedIds },
          archiveSession: async (id: unknown) => {
            if (!archivedIds.some(x => String(x) === String(id))) archivedIds.push(id)
          },
          unarchiveSession: async (id: unknown) => {
            const i = archivedIds.findIndex(x => String(x) === String(id))
            if (i >= 0) archivedIds.splice(i, 1)
          },
        } as never)
        ctx.provide('sessionController' as never, {
          async resolveAgent(id: unknown) {
            const sid = String(id)
            const agents = ctx.get('agents') as unknown as { get(x: unknown): unknown }
            const live = agents.get(SessionId(sid))
            if (live !== undefined) return { agent: live }
            const saved = savedLogs.get(sid)
            if (saved !== undefined) return { agent: (await reopen(sid, saved)).agent }
            return { agent: await host.open(sid) }
          },
        } as never)
      },
    })

    const holdGate = Promise.withResolvers<void>()
    let holdStarted = false
    const script: Script = async function* (options) {
      const text = JSON.stringify((options as { messages?: unknown }).messages ?? [])
      if (options.purpose === undefined && text.includes('HOLD_ME')) {
        holdStarted = true
        await Promise.race([
          holdGate.promise,
          new Promise<void>(r => options.signal?.addEventListener('abort', () => r(), { once: true })),
        ])
        options.signal?.throwIfAborted()
      }
      yield* answer('做完了')(options)
    }
    class Always extends Map<string, Script[]> {
      override get() { return [script] }
    }
    ;(host.go as unknown as { scripts: Map<string, Script[]> }).scripts = new Always()

    await host.open(main)
    enrollDevice(root, main, true)

    let installed: ReturnType<typeof installLiveDesktop> | undefined
    await host.ctx.plugin({
      name: 'hb-cleanup-088',
      inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
      async apply(ctx: Context) {
        const base = dshWorkerHost(ctx)
        installed = installLiveDesktop(ctx, db, Date.now, root, {
          flashTotal: () => 5,
          workerHost: () => ({
            ...base,
            setMode: (id, mode) => host.setSandboxMode(id, mode as 'read-only' | 'workspace-write' | 'danger-full-access'),
          }),
        })
        await installed.restored
      },
    })

    const client = new RememberedClient(root)
    cleanups.push(async () => {
      holdGate.resolve()
      client.close()
      await installed?.close().catch(() => {})
      await host.close().catch(() => {})
      db.close()
    })

    type Receipt = { id: string; state: string; sessionId?: string }
    type PanelView = {
      workers?: Array<{ sessionId: string; state: string }>
      cleanup?: { archived: number; skipped: Record<string, number> }
    }
    const submit = (requestId: string, text: string, sessionId = 'new') =>
      client.handle({ kind: 'submit', requestId, text, sessionId }) as Promise<Receipt>
    const waitDone = async (id: string) => {
      for (;;) {
        const { job } = await client.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: 15_000 }) as { job: Receipt }
        if (!['queued', 'running', 'cancelling'].includes(job.state)) return job
      }
    }
    const control = (action: object) => installed!.control(main, action) as Promise<PanelView>

    // 1. 两个会话跑完闲置，第三个仍在跑
    const j1 = await waitDone((await submit('c088-1', '第一个任务')).id)
    const j2 = await waitDone((await submit('c088-2', '第二个任务')).id)
    const j3 = await submit('c088-3', 'HOLD_ME 第三个任务')
    await vi.waitFor(() => expect(holdStarted).toBe(true), { timeout: 15_000 })

    const beforeFirst = await control({ kind: 'read' })
    const cleanableFirst = (beforeFirst.workers ?? []).filter(w => w.state === 'idle').length
    expect(cleanableFirst).toBe(2)

    const first = await control({ kind: 'workers-cleanup' })
    expect(first.cleanup).toEqual({
      archived: 2,
      skipped: { running: 1, queued: 0, review: 0, owner: 0, already: 0, failed: 0 },
    })

    // 2. 第三个会话跑完，面板只露出 1 个待清理，二次清理必须只归档这 1 个且 skipped.already 为 0
    holdGate.resolve()
    await waitDone(j3.id)

    const beforeSecond = await control({ kind: 'read' })
    const cleanableSecond = (beforeSecond.workers ?? []).filter(w => w.state === 'idle').length
    expect(cleanableSecond).toBe(1)

    const second = await control({ kind: 'workers-cleanup' })
    expect(second.cleanup).toEqual({
      archived: 1,
      skipped: { running: 0, queued: 0, review: 0, owner: 0, already: 0, failed: 0 },
    })

    // 3. 续派第一个已归档会话后再次清理：确认数 1，清理数 1，旧归档仍不计入 already
    await waitDone((await submit('c088-4', '续派第一个会话', j1.sessionId!)).id)
    expect(archivedIds.map(String)).not.toContain(j1.sessionId)
    expect(archivedIds.map(String)).toContain(j2.sessionId)

    const beforeThird = await control({ kind: 'read' })
    expect((beforeThird.workers ?? []).filter(w => w.state === 'idle')).toHaveLength(1)

    const third = await control({ kind: 'workers-cleanup' })
    expect(third.cleanup).toEqual({
      archived: 1,
      skipped: { running: 0, queued: 0, review: 0, owner: 0, already: 0, failed: 0 },
    })
  })
})
