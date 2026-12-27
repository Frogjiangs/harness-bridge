/**
 * 并发工作会话、文件夹校验与取消/清理可靠性回归题（work-e-workers）：
 * 1. src/folders.ts：worktrees 容器目录防漏拦、Linux/POSIX 系统目录防漏拦、符号链接下未创建 DSH_HOME、
 *    resources/node 形态 program()、尾部斜杠 / `..` / 相对路径 / 符号链接逃逸 / UNC 与根目录校验。
 * 2. src/workers.ts + src/runner.ts + src/desktop.ts：
 *    - open() 异步 setMode 窗口不被 narrow() 误标 OWNER_JOINED、不被 cleanup() 误归档；
 *    - cleanup() 与并发续派（submit/prepare）抢占、双击并发 cleanup 防双计数、pendingInput/busy 防误归档；
 *    - prepare() 对 owner / refused / FOLDERS_OFF 会话立即拒绝且不加载/反归档；
 *    - 高并发（20 路，PARALLEL_MAX=9999）、按 cwd 复用与归档后重开、批量 cancel ids 混合状态、owner-joined 边界。
 * 3. src/task-tree.ts + src/desktop.ts：
 *    - 已退出的子/孙智能体遗留后台命令在任务取消/撤权时一并清理；
 *    - 关文件夹开关（setFolders(false)）清掉已被用户接手或缓存淘汰的自定义文件夹工作会话里 T3 留下的嵌套子智能体树，
 *      且不误伤用户自己的子智能体与普通工作会话；
 *    - 三层嵌套子智能体（子→孙→曾孙）在取消与撤权下彻底停干净。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { join, parse, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { workFolder } from '../src/folders.ts'
import { installLiveDesktop } from '../src/live-desktop.ts'
import { RememberedClient } from '../src/remembered-client.ts'
import { enrollDevice } from '../src/remembered-device.ts'
import { Runner, type Backend } from '../src/runner.ts'
import { JobStore } from '../src/store.ts'
import {
  beginTask, endTask, resetTrees, stepOf, stopTree, treeOf, type TreeHost,
} from '../src/task-tree.ts'
import {
  PARALLEL_MAX, Workers, dshWorkerHost, effectiveLimit, type WorkerHost,
} from '../src/workers.ts'
import { answer, openLiveHost, type Script } from './r6/agent/live-fixture.ts'
import { abortable, calls, end, jobsService, text, uid, withSubagents, works } from './r6/audit/a21-send/background.ts'
import { openAttackBridge, reopener, sleep, tag, userMessage, writeToolSteps } from './r6/audit/a21-send/kit.ts'

vi.setConfig({ testTimeout: 90_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  resetTrees()
  while (cleanups.length) {
    try { await cleanups.pop()?.() } catch { /* ignore */ }
  }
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

const linkDir = (target: string, linkPath: string) => {
  symlinkSync(target, linkPath, platform() === 'win32' ? 'junction' : 'dir')
}

describe('1. 文件夹路径与安全校验（src/folders.ts）', () => {
  it('~/.t3/worktrees 与 ~/.claude/worktrees 容器目录本身被拦截，具体 worktree 项目放行；尾部斜杠与 .. 规范化准确', () => {
    const root = tempDir('hb-we-folder-')
    const home = join(root, 'me')
    const mk = (...parts: string[]) => {
      const dir = join(home, ...parts)
      mkdirSync(dir, { recursive: true })
      return dir
    }

    const t3Worktrees = mk('.t3', 'worktrees')
    const t3WorktreeProj = mk('.t3', 'worktrees', 'site')
    const t3WorktreeSub = mk('.t3', 'worktrees', 'site', 'packages', 'api')
    const claudeWorktrees = mk('.claude', 'worktrees')
    const claudeWorktreeProj = mk('.claude', 'worktrees', 'fix-1')
    const sshDir = mk('.ssh')
    const project = mk('code', 'app')
    const sibling = mk('code', 'other')

    // 放行具体项目（含尾部斜杠、双斜杠、合法 .. 归约与符号链接指向合法项目）
    expect(workFolder(t3WorktreeProj, home)).toBe(t3WorktreeProj)
    expect(workFolder(t3WorktreeSub, home)).toBe(t3WorktreeSub)
    expect(workFolder(claudeWorktreeProj, home)).toBe(claudeWorktreeProj)
    expect(workFolder(project + sep, home)).toBe(project)
    expect(workFolder(project + sep + sep, home)).toBe(project)
    expect(workFolder(join(sibling, '..', 'app'), home)).toBe(project)

    const okLink = join(root, 'link-to-app')
    linkDir(project, okLink)
    expect(workFolder(okLink, home)).toBe(project)

    // 拦截容器目录本身与敏感目录（含经由 .. 和符号链接逃逸）
    const escapeSsh = join(t3WorktreeProj, 'escape-ssh')
    linkDir(sshDir, escapeSsh)
    const escapeWorktreesRoot = join(t3WorktreeProj, 'escape-wt-root')
    linkDir(t3Worktrees, escapeWorktreesRoot)

    for (const bad of [
      t3Worktrees,
      claudeWorktrees,
      join(t3WorktreeProj, '..'),
      join(project, '..', '..', '.ssh'),
      join(project, '..', '..'), // home 本身
      escapeSsh,
      escapeWorktreesRoot,
      parse(root).root,
      '\\\\server\\share',
      '//server/share',
      '\\\\?\\C:\\proj',
      '\\\\.\\pipe\\test',
    ]) {
      expect(refusal(() => workFolder(bad, home)), bad).toBe('FOLDER_NOT_ALLOWED')
    }

    // 相对路径与文件一律 FOLDER_NOT_FOUND
    const file = join(project, 'index.ts')
    writeFileSync(file, 'export {}')
    for (const bad of ['.', '..', 'relative/dir', './relative', file, join(project, 'missing', '..', 'app')]) {
      expect(refusal(() => workFolder(bad, home)), bad).toBe('FOLDER_NOT_FOUND')
    }
  })

  it('符号链接父目录下的未创建 DSH_HOME 仍能拦住真实父目录；resources 直属可执行文件拦住整个应用目录', () => {
    const root = tempDir('hb-we-dshhome-')
    const home = join(root, 'home')
    const realParent = join(root, 'real-parent')
    const linkedParent = join(root, 'linked-parent')
    mkdirSync(home, { recursive: true })
    mkdirSync(realParent, { recursive: true })
    linkDir(realParent, linkedParent)

    // DSH_HOME 尚未创建，且路径穿过符号链接指向 realParent
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(linkedParent, 'future-dsh-home')
    cleanups.push(() => {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    })
    expect(refusal(() => workFolder(realParent, home))).toBe('FOLDER_NOT_ALLOWED')
    expect(refusal(() => workFolder(linkedParent, home))).toBe('FOLDER_NOT_ALLOWED')

    // process.execPath 直接位于 <app>/resources/node 时，整个 <app> 及同级目录都被拦截
    const app = join(root, 'app', 'DSH')
    const resources = join(app, 'resources')
    const locales = join(app, 'locales')
    mkdirSync(resources, { recursive: true })
    mkdirSync(locales, { recursive: true })
    const prevExec = process.execPath
    process.execPath = join(resources, 'node')
    cleanups.push(() => { process.execPath = prevExec })
    expect(refusal(() => workFolder(app, home))).toBe('FOLDER_NOT_ALLOWED')
    expect(refusal(() => workFolder(resources, home))).toBe('FOLDER_NOT_ALLOWED')
    expect(refusal(() => workFolder(locales, home))).toBe('FOLDER_NOT_ALLOWED')
  })

  it('系统敏感目录被拦截（Linux 拦截 /etc /proc /sys /dev /usr；Windows 拦截 SystemRoot）', () => {
    const root = tempDir('hb-we-sys-')
    const home = join(root, 'me')
    mkdirSync(home, { recursive: true })
    const plat = platform()
    if (plat === 'linux') {
      for (const sysDir of ['/etc', '/proc', '/sys', '/dev', '/usr']) {
        expect(refusal(() => workFolder(sysDir, home)), sysDir).toBe('FOLDER_NOT_ALLOWED')
      }
    } else if (plat === 'darwin') {
      for (const sysDir of ['/System', '/Library', '/etc', '/usr']) {
        expect(refusal(() => workFolder(sysDir, home)), sysDir).toBe('FOLDER_NOT_ALLOWED')
      }
    } else {
      const sysRoot = process.env.SystemRoot
      if (sysRoot) expect(refusal(() => workFolder(sysRoot, home))).toBe('FOLDER_NOT_ALLOWED')
    }
  })
})

describe('2. Workers 打开/清理/接手并发边界（src/workers.ts）', () => {
  it('open() 异步 setMode 期间：narrow() 不得误标 OWNER_JOINED，cleanup() 不得误归档', async () => {
    const dir = tempDir('hb-we-open-race-')
    const db = new JobStore(join(dir, 'jobs.sqlite'))
    cleanups.push(() => db.close())

    const modes = new Map<string, string>([['M', 'read-only']])
    const cwds = new Map<string, string>([['M', dir]])
    const archived = new Set<string>()
    const live = new Set<string>(['M'])
    const setModeStarted = Promise.withResolvers<void>()
    const allowSetMode = Promise.withResolvers<void>()
    let createdId = ''

    const host: WorkerHost = {
      async create(input) {
        createdId = 'w-opening-1'
        // 模拟 DSH 默认以 workspace-write 创建新会话，再由 open() 异步降为 read-only
        modes.set(createdId, 'workspace-write')
        cwds.set(createdId, input.cwd)
        live.add(createdId)
        return createdId
      },
      modeOf: id => modes.get(id),
      cwdOf: id => cwds.get(id),
      async setMode(id, mode) {
        setModeStarted.resolve()
        await allowSetMode.promise
        modes.set(id, mode)
      },
      archive: async id => { archived.add(id); live.delete(id) },
      archived: id => archived.has(id),
      live: id => live.has(id),
      userMessageIds: async () => [],
      pendingInput: () => false,
    }
    const agent = {
      inspect: (id: string) => ({
        available: live.has(id),
        busy: false,
        provider: 'smart-flash-live',
        model: 'flash-1214',
      }),
    } as never

    const workers = new Workers({ db, scope: 'live:M', main: 'M', host, agent })
    const opening = workers.open('新建只读任务')
    await setModeStarted.promise

    // 在 setMode 尚未落盘的窗口内，500ms narrow 巡检与用户点击清理并发到达
    const stuck = await workers.narrow()
    const report = await workers.cleanup(() => undefined, () => 0)
    expect(stuck).toEqual([])
    expect(report).toEqual({
      archived: 0,
      skipped: { running: 1, queued: 0, review: 0, owner: 0, already: 0, failed: 0 },
    })
    expect(archived.has(createdId)).toBe(false)
    expect(workers.state(createdId)).toBe('active')

    allowSetMode.resolve()
    const opened = await opening
    expect(opened).toBe(createdId)
    expect(workers.state(opened)).toBe('active')
    expect(workers.ready(opened)).toBeUndefined()
    expect(modes.get(opened)).toBe('read-only')
  })

  it('cleanup() 并发双击不双计数；cleanup() 归档与 prepare() 并发抢占串行不互相破坏；cleanup() 遇 pendingInput/busy 不误归档', async () => {
    const dir = tempDir('hb-we-cleanup-race-')
    const db = new JobStore(join(dir, 'jobs.sqlite'))
    cleanups.push(() => db.close())

    const modes = new Map<string, string>([['M', 'workspace-write']])
    const cwds = new Map<string, string>([['M', dir]])
    const archived = new Set<string>()
    const live = new Set<string>(['M'])
    const pending = new Set<string>()
    const busySet = new Set<string>()
    let nextId = 0
    let archiveCalls = 0
    let archiveGate: Promise<void> | undefined
    let onArchiveEnter: ((id: string) => void) | undefined
    let onUserIdsAfter: ((id: string) => void) | undefined
    const events: string[] = []

    const host: WorkerHost = {
      async create(input) {
        const id = `w-${++nextId}`
        modes.set(id, 'workspace-write')
        cwds.set(id, input.cwd)
        live.add(id)
        return id
      },
      modeOf: id => modes.get(id),
      cwdOf: id => cwds.get(id),
      setMode: (id, mode) => { modes.set(id, mode) },
      async archive(id) {
        archiveCalls++
        events.push(`archive-start:${id}`)
        onArchiveEnter?.(id)
        if (archiveGate) await archiveGate
        archived.add(id)
        live.delete(id)
        events.push(`archive-end:${id}`)
      },
      archived: id => archived.has(id),
      live: id => live.has(id),
      async load(id) {
        events.push(`load:${id}`)
        live.add(id)
      },
      async unarchive(id) {
        events.push(`unarchive:${id}`)
        archived.delete(id)
      },
      pendingInput: id => pending.has(id),
      async userMessageIds(id) {
        await sleep(10)
        onUserIdsAfter?.(id)
        return []
      },
    }
    const agent = {
      inspect: (id: string) => ({
        available: live.has(id) && !busySet.has(id),
        busy: busySet.has(id),
        provider: 'smart-flash-live',
        model: 'flash-1214',
      }),
    } as never

    const workers = new Workers({ db, scope: 'live:M', main: 'M', host, agent })

    // (a) 并发双击 cleanup：只归档 1 次，且两次报告的 archived 合计为 1
    const w1 = await workers.open('双击清理')
    const g1 = Promise.withResolvers<void>()
    const entered1 = Promise.withResolvers<void>()
    archiveGate = g1.promise
    onArchiveEnter = () => entered1.resolve()
    const c1 = workers.cleanup(() => undefined, () => 0)
    await entered1.promise
    const c2 = workers.cleanup(() => undefined, () => 0)
    await sleep(20)
    g1.resolve()
    const [r1, r2] = await Promise.all([c1, c2])
    expect(archiveCalls).toBe(1)
    expect(r1.archived + r2.archived).toBe(1)
    expect(r1.skipped.already + r2.skipped.already).toBe(0)

    // (b) cleanup 正在 archive(w2) 时并发 prepare(w2)：prepare 必须等 archive 结束后再 load + unarchive，最终可用
    const w2 = await workers.open('归档撞续派')
    events.length = 0
    const g2 = Promise.withResolvers<void>()
    const entered2 = Promise.withResolvers<void>()
    archiveGate = g2.promise
    onArchiveEnter = () => entered2.resolve()
    const clean2 = workers.cleanup(() => undefined, () => 0)
    await entered2.promise
    const prep2 = workers.prepare(w2)
    await sleep(20)
    // archive 尚未结束前不得抢先 load/unarchive
    expect(events).toEqual([`archive-start:${w2}`])
    g2.resolve()
    await Promise.all([clean2, prep2])
    expect(events).toEqual([`archive-start:${w2}`, `archive-end:${w2}`, `load:${w2}`, `unarchive:${w2}`])
    expect(live.has(w2)).toBe(true)
    expect(archived.has(w2)).toBe(false)
    expect(workers.state(w2)).toBe('active')

    // (c) reserve(w2) 期间并发 cleanup：不得归档已占位的会话
    archiveGate = undefined
    onArchiveEnter = undefined
    const unreserve = workers.reserve(w2)
    const rReserved = await workers.cleanup(() => undefined, () => 0)
    unreserve()
    expect(rReserved).toEqual({
      archived: 0,
      skipped: { running: 0, queued: 1, review: 0, owner: 0, already: 0, failed: 0 },
    })
    expect(archived.has(w2)).toBe(false)

    // (d) ownerSpoke 刚读完 false，用户立刻在收件箱发了消息（pendingInput）或会话变忙（busy）：不得归档
    const w3 = await workers.open('用户刚插话')
    const w4 = await workers.open('会话刚变忙')
    // 先清理掉 w2，避免干扰计数
    await workers.cleanup(id => (id === w3 || id === w4 ? 'running' : undefined), () => 0)
    onUserIdsAfter = id => {
      if (id === w3) pending.add(w3)
      if (id === w4) busySet.add(w4)
    }
    const rRace = await workers.cleanup(() => undefined, () => 0)
    onUserIdsAfter = undefined
    expect(rRace).toEqual({
      archived: 0,
      skipped: { running: 1, queued: 0, review: 0, owner: 1, already: 0, failed: 0 },
    })
    expect(archived.has(w3)).toBe(false)
    expect(archived.has(w4)).toBe(false)
    expect(workers.state(w3)).toBe('owner')
    expect(workers.state(w4)).toBe('active')
  })

  it('prepare() 对 owner / refused / FOLDERS_OFF 会话立即拒绝，不加载、不反归档、不覆盖 given', async () => {
    const dir = tempDir('hb-we-prep-guard-')
    const proj = join(dir, 'proj')
    mkdirSync(proj)
    const db = new JobStore(join(dir, 'jobs.sqlite'))
    cleanups.push(() => db.close())

    const modes = new Map<string, string>([['M', 'workspace-write']])
    const cwds = new Map<string, string>([['M', dir]])
    const archived = new Set<string>()
    const live = new Set<string>(['M'])
    const ops: string[] = []
    let nextId = 0
    let foldersEnabled = true
    let failSetMode = false

    const host: WorkerHost = {
      async create(input) {
        const id = `w-${++nextId}`
        modes.set(id, failSetMode ? 'danger-full-access' : 'workspace-write')
        cwds.set(id, input.cwd)
        live.add(id)
        return id
      },
      modeOf: id => modes.get(id),
      cwdOf: id => cwds.get(id),
      setMode: (id, mode) => { if (!failSetMode) modes.set(id, mode) },
      archive: async id => { archived.add(id); live.delete(id) },
      archived: id => archived.has(id),
      live: id => live.has(id),
      load: async id => { ops.push(`load:${id}`); live.add(id) },
      unarchive: async id => { ops.push(`unarchive:${id}`); archived.delete(id) },
      userMessageIds: async () => [],
      pendingInput: () => false,
    }
    const agent = {
      inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
    } as never

    const workers = new Workers({ db, scope: 'live:M', main: 'M', host, agent, folders: () => foldersEnabled })

    // 1. 用户改权被标 owner 后，哪怕后来又改回原权限并归档卸载，prepare() 也必须立刻 OWNER_JOINED 且不 load/unarchive
    const wOwner = await workers.open('将被接手')
    modes.set(wOwner, 'read-only')
    expect(workers.ready(wOwner)).toBe('OWNER_JOINED')
    expect(workers.state(wOwner)).toBe('owner')
    modes.set(wOwner, 'workspace-write')
    archived.add(wOwner)
    live.delete(wOwner)
    await expect(workers.prepare(wOwner)).rejects.toThrow('OWNER_JOINED')
    expect(ops).toEqual([])
    expect(archived.has(wOwner)).toBe(true)
    expect(live.has(wOwner)).toBe(false)

    // 2. refused 会话：prepare() 立刻 WORKER_UNAVAILABLE 且不 load/unarchive
    failSetMode = true
    await expect(workers.open('建权失败')).rejects.toThrow('WORKER_UNAVAILABLE')
    failSetMode = false
    const refusedId = db.workers('live:M').find(w => w.state === 'refused')!.sessionId
    archived.add(refusedId)
    live.delete(refusedId)
    await expect(workers.prepare(refusedId)).rejects.toThrow('WORKER_UNAVAILABLE')
    expect(ops).toEqual([])

    // 3. 自定义文件夹会话在 folders 关掉后：prepare() 立刻 FOLDERS_OFF 且不 load/unarchive
    const wFolder = await workers.open('自定义目录', proj)
    archived.add(wFolder)
    live.delete(wFolder)
    foldersEnabled = false
    await expect(workers.prepare(wFolder)).rejects.toThrow('FOLDERS_OFF')
    expect(ops).toEqual([])
    expect(archived.has(wFolder)).toBe(true)
  })
})

describe('3. 高并发 20 路（PARALLEL_MAX=9999）、按 cwd 复用、即刻清理与批量 cancel 混合边界', () => {
  it('PARALLEL_MAX=9999 并发 20 路不串结果；按不同 cwd 开会话、复用、清理再重开；批量 cancel 混合状态', async () => {
    const host = await openLiveHost({ panel: true })
    const root = tempDir('hb-we-par20-')
    const projA = join(root, 'proj-a')
    const projB = join(root, 'proj-b')
    mkdirSync(projA)
    mkdirSync(projB)
    const db = new JobStore(join(root, 'jobs.sqlite'))
    const main = 's-main'
    const archivedIds: unknown[] = []
    const savedLogs = new Map<string, { header: Record<string, unknown>; events: Array<Record<string, unknown>> }>()

    // 捕获会话卸载前日志，支持清理归档后真重开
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
      name: 'we-par20-services',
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

    let liveCount = 0
    let peakLive = 0
    let batchHold = false
    let holdStarted = 0
    const holdGates: Array<() => void> = []
    const startedTokens: string[] = []

    const script: Script = async function* (options) {
      if (options.purpose !== undefined) {
        yield* answer('aux')(options)
        return
      }
      const raw = JSON.stringify((options as { messages?: unknown }).messages ?? [])
      const token = [...raw.matchAll(/TOK-[A-Za-z0-9-]+/g)].at(-1)?.[0] ?? 'TOK-NONE'
      startedTokens.push(token)
      liveCount++
      peakLive = Math.max(peakLive, liveCount)
      try {
        if (batchHold && token.startsWith('TOK-HOLD')) {
          holdStarted++
          await new Promise<void>(resolve => {
            holdGates.push(resolve)
            options.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          options.signal?.throwIfAborted()
        } else if (token.startsWith('TOK-P')) {
          // 保持足够时长让 20 路真正同时在途
          await abortable(350, options.signal)
          options.signal?.throwIfAborted()
        }
      } finally {
        liveCount--
      }
      yield* answer(`OK:${token}`)(options)
    }
    class Always extends Map<string, Script[]> {
      override get() { return [script] }
    }
    ;(host.go as unknown as { scripts: Map<string, Script[]> }).scripts = new Always()

    await host.open(main)
    enrollDevice(root, main, true)

    let flashLines = 25
    let installed: ReturnType<typeof installLiveDesktop> | undefined
    await host.ctx.plugin({
      name: 'we-par20-bridge',
      inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
      async apply(ctx: Context) {
        const base = dshWorkerHost(ctx)
        installed = installLiveDesktop(ctx, db, Date.now, root, {
          flashTotal: () => flashLines,
          workerHost: () => ({
            ...base,
            setMode: (id, mode) => host.setSandboxMode(id, mode as 'read-only' | 'workspace-write' | 'danger-full-access'),
          }),
        })
        await installed.restored
      },
    })

    const clients = [new RememberedClient(root), new RememberedClient(root)]
    cleanups.push(async () => {
      for (const r of holdGates.splice(0)) r()
      for (const c of clients) c.close()
      await installed?.close().catch(() => {})
      await host.close().catch(() => {})
      db.close()
    })

    type Receipt = { id: string; state: string; result?: string; error?: string; sessionId?: string }
    const control = (action: object) => installed!.control(main, action) as Promise<any>
    const waitDone = async (c: RememberedClient, id: string) => {
      for (;;) {
        const { job } = await c.handle({ kind: 'wait', id, until: 'terminal', timeoutMs: 15_000 }) as { job: Receipt }
        if (!['queued', 'running', 'cancelling'].includes(job.state)) return job
      }
    }

    // 1. PARALLEL_MAX=9999（不限）有效上限 = flashTotal - 1 = 24；主会话忙时减 1 为 23
    expect(effectiveLimit({ enabled: true, max: PARALLEL_MAX }, 25, 0)).toBe(24)
    expect(effectiveLimit({ enabled: true, max: PARALLEL_MAX }, 25, 1)).toBe(23)
    await control({ kind: 'parallel', enabled: true, max: PARALLEL_MAX })
    await control({ kind: 'folders', enabled: true })

    const health = await clients[0]!.handle({ kind: 'health' }) as { parallel?: { enabled: boolean; max: number; folders: boolean } }
    expect(health.parallel).toMatchObject({ enabled: true, max: 24, folders: true })

    // 2. 20 路并发提交（两条 T3 连接各 10 路）全部完成且真正高并发、结果不串、会话互异
    // 使用 wait { ids, until: 'any' } 循环回收全部 20 笔（真实 T3 批量等待用法，同时验证批量等待不超 wait 车道上限）
    const subs = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      clients[i % 2]!.handle({ kind: 'submit', requestId: `par20-${i}`, text: `任务 TOK-P${i}`, sessionId: 'new' }) as Promise<Receipt>,
    ))
    const doneMap = new Map<string, Receipt>()
    const pendingIds = new Set(subs.map(r => r.id))
    while (pendingIds.size > 0) {
      const reply = await clients[0]!.handle({
        kind: 'wait',
        ids: [...pendingIds],
        until: 'any',
        timeoutMs: 15_000,
      }) as { done: Receipt[]; running: Array<{ id: string }>; errors?: Array<{ id: string; error: string }> }
      expect(reply.errors).toBeUndefined()
      for (const job of reply.done) {
        doneMap.set(job.id, job)
        pendingIds.delete(job.id)
      }
    }
    const done20 = subs.map(r => doneMap.get(r.id)!)
    expect(done20.every(r => r.state === 'completed')).toBe(true)
    done20.forEach((r, i) => expect(r.result).toBe(`OK:TOK-P${i}`))
    expect(new Set(done20.map(r => r.sessionId)).size).toBe(20)
    expect(peakLive).toBeGreaterThanOrEqual(10)

    // 清理 20 个已完成的会话
    const clean20 = await control({ kind: 'workers-cleanup' })
    expect(clean20.cleanup).toEqual({
      archived: 20,
      skipped: { running: 0, queued: 0, review: 0, owner: 0, already: 0, failed: 0 },
    })

    // 3. 按 cwd 开两个不同文件夹会话，复用空闲会话、即刻清理与新续派并发抢占，再续派仍保持各自 cwd
    const sessionOf = (sid: string) =>
      (host.ctx.get('sessions') as unknown as { get(id: unknown): { header?: { cwd?: string } } | undefined }).get(SessionId(sid))
    const subA = await clients[0]!.handle({ kind: 'submit', requestId: 'cwd-a1', text: '任务 TOK-A1', sessionId: 'new', cwd: projA }) as Receipt
    const subB = await clients[0]!.handle({ kind: 'submit', requestId: 'cwd-b1', text: '任务 TOK-B1', sessionId: 'new', cwd: projB }) as Receipt
    const [doneA1, doneB1] = await Promise.all([waitDone(clients[0]!, subA.id), waitDone(clients[0]!, subB.id)])
    const wA = doneA1.sessionId!
    const wB = doneB1.sessionId!
    expect(sessionOf(wA)?.header?.cwd).toBe(projA)
    expect(sessionOf(wB)?.header?.cwd).toBe(projB)

    // 刚完成就并发触发：面板清理 + T3 立刻续派 wA，两者都不得报错且续派必须成功完成
    const [cleanRace, reuseA2] = await Promise.all([
      control({ kind: 'workers-cleanup' }),
      clients[0]!.handle({ kind: 'submit', requestId: 'cwd-a2', text: '任务 TOK-A2', sessionId: wA }) as Promise<Receipt>,
    ])
    const doneA2 = await waitDone(clients[0]!, reuseA2.id)
    expect(doneA2).toMatchObject({ state: 'completed', sessionId: wA, result: 'OK:TOK-A2' })
    expect(sessionOf(wA)?.header?.cwd).toBe(projA)
    // wB 闲置被清理归档，随后按 wB 续派自动反归档重开且 cwd 仍为 projB
    expect(cleanRace.cleanup.archived).toBeGreaterThanOrEqual(1)
    const reuseB2 = await clients[0]!.handle({ kind: 'submit', requestId: 'cwd-b2', text: '任务 TOK-B2', sessionId: wB }) as Receipt
    const doneB2 = await waitDone(clients[0]!, reuseB2.id)
    expect(doneB2).toMatchObject({ state: 'completed', sessionId: wB, result: 'OK:TOK-B2' })
    expect(sessionOf(wB)?.header?.cwd).toBe(projB)

    // 4. 批量 cancel ids：混合「在跑 + 排队 + 已结束 + 未知 ID」，未取消的排队单接棒完成
    flashLines = 3 // 有效上限 = 2
    await control({ kind: 'parallel', enabled: true, max: 2 })
    batchHold = true
    const run1 = await clients[0]!.handle({ kind: 'submit', requestId: 'bc-r1', text: '任务 TOK-HOLD-1', sessionId: 'new' }) as Receipt
    const run2 = await clients[0]!.handle({ kind: 'submit', requestId: 'bc-r2', text: '任务 TOK-HOLD-2', sessionId: 'new' }) as Receipt
    await vi.waitFor(() => expect(holdStarted).toBe(2), { timeout: 10_000 })
    const qCancel = await clients[0]!.handle({ kind: 'submit', requestId: 'bc-q1', text: '任务 TOK-NEVER', sessionId: 'new' }) as Receipt
    const qKeep = await clients[0]!.handle({ kind: 'submit', requestId: 'bc-q2', text: '任务 TOK-KEEP', sessionId: 'new' }) as Receipt
    expect(qCancel.state).toBe('queued')
    expect(qKeep.state).toBe('queued')

    type BatchReply = { items: Array<{ id: string; ok: boolean; value?: Receipt; error?: string }> }
    const batch = await clients[0]!.handle({
      kind: 'cancel',
      ids: [run1.id, qCancel.id, doneA2.id, 'no-such-job-we100'],
    }) as BatchReply

    expect(batch.items).toHaveLength(4)
    expect(batch.items[0]).toMatchObject({ id: run1.id, ok: true, value: { state: expect.stringMatching(/cancelling|cancelled/) } })
    expect(batch.items[1]).toMatchObject({ id: qCancel.id, ok: true, value: { state: 'cancelled', error: 'NOT_SENT' } })
    expect(batch.items[2]).toMatchObject({ id: doneA2.id, ok: true, value: { state: 'completed', result: 'OK:TOK-A2' } })
    expect(batch.items[3]).toEqual({ id: 'no-such-job-we100', ok: false, error: 'UNKNOWN_JOB' })

    // 放行 run2，qKeep 应顺利接棒跑完，而被取消的 qCancel 从未发给上游
    batchHold = false
    for (const r of holdGates.splice(0)) r()
    const [endRun1, endRun2, endKeep] = await Promise.all([
      waitDone(clients[0]!, run1.id),
      waitDone(clients[0]!, run2.id),
      waitDone(clients[0]!, qKeep.id),
    ])
    expect(endRun1.state).toBe('cancelled')
    expect(endRun1.error).toBeUndefined()
    expect(endRun2).toMatchObject({ state: 'completed', result: 'OK:TOK-HOLD-2' })
    expect(endKeep).toMatchObject({ state: 'completed', result: 'OK:TOK-KEEP' })
    expect(startedTokens).not.toContain('TOK-NEVER')
  })

  it('用户中途接手后，已排在同会话后的任务与新续派都不会误发进该会话，新开会话不受影响', async () => {
    const dir = tempDir('hb-we-owner-queue-')
    const db = new JobStore(join(dir, 'jobs.sqlite'))
    cleanups.push(() => db.close())

    let ownerSpokeNow = false
    const ran: string[] = []
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const modes = new Map<string, string>([['M', 'workspace-write'], ['w1', 'workspace-write']])
    const cwds = new Map<string, string>([['M', dir], ['w1', dir]])

    const host: WorkerHost = {
      async create(input) {
        const id = 'w-fresh'
        modes.set(id, 'workspace-write')
        cwds.set(id, input.cwd)
        return id
      },
      modeOf: id => modes.get(id),
      cwdOf: id => cwds.get(id),
      setMode: (id, mode) => { modes.set(id, mode) },
      live: () => true,
      archived: () => false,
      pendingInput: id => id === 'w1' && ownerSpokeNow,
      userMessageIds: async id => (id === 'w1' && ownerSpokeNow ? ['owner-msg-1'] : []),
    }
    const agent = {
      inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
    } as never
    db.addWorker('live:M', 'w1', Date.now(), 'T3 · w1')
    const workers = new Workers({ db, scope: 'live:M', main: 'M', host, agent })

    const backend: Backend = {
      acquire: async (sid, job) => sid ?? workers.open(job!.text),
      preflight: async sid => {
        try { await workers.prepare(sid); return undefined }
        catch (e) { return e instanceof Error && e.message === 'OWNER_JOINED' ? 'OWNER_JOINED' : 'WORKER_UNAVAILABLE' }
      },
      async run(sid, text) {
        ran.push(`${sid}:${text}`)
        if (text === 'first') {
          started.resolve()
          await gate.promise
        }
        return { stopReason: 'end_turn', text: `done:${text}`, sent: true }
      },
    }
    const runner = new Runner(db, 'live:M', backend, {
      maxActive: 4, simulation: false, session: 'M', workers: { slots: () => 2, maxQueued: 16 },
    })
    cleanups.push(() => runner.stop())

    const j1 = runner.submit('oq-1', 'first', 'w1', s => workers.ready(s ?? 'w1') ?? true)
    await started.promise
    // 第二笔在第一笔运行期间已排队指向同一会话 w1
    const j2 = runner.submit('oq-2', 'second-must-not-send', 'w1', s => workers.ready(s ?? 'w1') ?? true)
    // 用户在 w1 中途插话接手
    ownerSpokeNow = true
    gate.resolve()

    const [r1, r2] = await Promise.all([
      runner.wait(j1.id, 0, 5_000, 'terminal'),
      runner.wait(j2.id, 0, 5_000, 'terminal'),
    ])
    expect(r1.job.state).toBe('completed')
    expect(r2.job).toMatchObject({ state: 'cancelled', error: 'OWNER_JOINED' })
    expect(workers.state('w1')).toBe('owner')
    expect(ran).toEqual(['w1:first'])

    // 新开会话照常工作，绝不复用已归用户的 w1
    const j3 = runner.submit('oq-3', 'fresh', undefined, s => (s ? workers.ready(s) ?? true : true))
    const r3 = await runner.wait(j3.id, 0, 5_000, 'terminal')
    expect(r3.job).toMatchObject({ state: 'completed', sessionId: 'w-fresh', result: 'done:fresh' })
  })
})

describe('4. 子智能体树与后台命令彻底清理（src/task-tree.ts + src/desktop.ts）', () => {
  it('已退出的子/孙智能体遗留后台命令：任务未答完被 stopTree 时一并清理，已答完保留且不碰用户的', () => {
    const live = new Map<string, {
      session: { id: string; header: Record<string, unknown> }
      status: string
      inbox: { nextTurn: unknown[]; nextStep: unknown[] }
      turn: { last: number; open: boolean }
      cancelled: number
    }>()
    const jobs = new Map<string, Array<{ id: string; startedAt: number; running: boolean }>>()
    const killed: string[] = []
    const mk = (id: string, parent?: string) => {
      live.set(id, {
        session: { id, header: parent ? { parentSession: parent, origin: 'subagent', createdAt: Date.now() } : {} },
        status: 'running',
        inbox: { nextTurn: [], nextStep: [] },
        turn: { last: 1, open: true },
        cancelled: 0,
      })
      jobs.set(id, [])
    }
    mk('root')
    const host: TreeHost = {
      agents: {
        list: () => [...live.values()].map(a => ({
          ...a,
          cancel() { a.cancelled++ },
        })) as unknown as ReturnType<TreeHost['agents']['list']>,
      },
      header: id => live.get(id)?.session.header,
      turn: id => live.get(id)?.turn,
      jobs: id => jobs.get(id) ?? [],
      kill: (id, jobId) => {
        killed.push(`${id}:${jobId}`)
        const found = jobs.get(id)?.find(j => j.id === jobId)
        if (found) found.running = false
      },
    }

    // 用户自己的子智能体与命令
    const ownTurn = live.get('root')!.turn.last
    expect(stepOf(host, 'root', ownTurn, 1, [{ message: 'owner-msg' }])).toBeUndefined()
    mk('own-child', 'root')
    expect(treeOf(host, 'own-child')).toBeUndefined()
    jobs.get('own-child')!.push({ id: 'own-cmd', startedAt: Date.now(), running: true })

    // 桥任务开始：派出子 C1（起后台命令后退出）+ 活着的子 C2 → 孙 G2 → 曾孙 GG2（各自有后台命令）
    live.get('root')!.turn = { last: 2, open: true }
    const tree = beginTask('root', 'device', host)
    tree.message = 'bridge-msg-2'
    expect(stepOf(host, 'root', 2, 1, [{ message: tree.message }])).toBe(tree)

    mk('c1', 'root')
    mk('c2', 'root')
    mk('g2', 'c2')
    mk('gg2', 'g2')
    expect(treeOf(host, 'c1')).toBe(tree)
    expect(treeOf(host, 'gg2')).toBe(tree)
    jobs.get('c1')!.push({ id: 'cmd-c1', startedAt: Date.now(), running: true })
    jobs.get('c2')!.push({ id: 'cmd-c2', startedAt: Date.now(), running: true })
    jobs.get('g2')!.push({ id: 'cmd-g2', startedAt: Date.now(), running: true })
    jobs.get('gg2')!.push({ id: 'cmd-gg2', startedAt: Date.now(), running: true })

    // C1 先结束退出（不再处于 live agents），但它的 cmd-c1 仍在后台运行；主任务仍未答完（tree.open === true）
    live.delete('c1')
    endTask(tree)

    stopTree(tree)
    expect(killed).toEqual(expect.arrayContaining(['c1:cmd-c1', 'c2:cmd-c2', 'g2:cmd-g2', 'gg2:cmd-gg2']))
    expect(killed).not.toContain('own-child:own-cmd')
    expect(jobs.get('own-child')![0]!.running).toBe(true)
    expect(live.get('c2')!.cancelled).toBe(1)
    expect(live.get('g2')!.cancelled).toBe(1)
    expect(live.get('gg2')!.cancelled).toBe(1)
    expect(live.get('own-child')!.cancelled).toBe(0)
  })

  it('关文件夹开关时：即使自定义文件夹工作会话已被用户接手，T3 之前留下的嵌套子智能体树与命令仍彻底停干净，不碰用户子智能体与普通工作会话', async ({ onTestFinished }) => {
    const project = tempDir('hb-we-folder-stop-')
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5, parallel: { enabled: true, max: 4 } })
    onTestFinished(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b)

    await b.installed.control(b.main, { kind: 'folders', enabled: true })

    const t3ChildCmds: string[] = []
    const t3GrandCmds: string[] = []
    const plainCmds: string[] = []
    b.setOnWriteProbe(rec => {
      if (rec.arg === 't3-f-child-cmd') t3ChildCmds.push(jobs.start(rec.sessionId))
      if (rec.arg === 't3-f-grand-cmd') t3GrandCmds.push(jobs.start(rec.sessionId))
      if (rec.arg === 'plain-cmd') plainCmds.push(jobs.start(rec.sessionId))
    })

    // 自定义文件夹里的 T3 任务：派出子 → 孙两层，各自起后台命令；随后主轮结束进入等子智能体状态
    b.on('folder-root', async function* () {
      if (b.sendsOf('folder-root').length === 1) {
        yield* text('在指定文件夹里派子智能体。')
        yield* calls(['subagent', { description: 'f-child', prompt: `继续派孙子 ${tag('f-child')}` }])
        yield* end('tool-calls')
        return
      }
      yield* text('已派出。')
      yield* end('stop')
    })
    b.on('f-child', async function* (options) {
      const n = b.sendsOf('f-child').length
      if (n === 1) {
        yield* text('子起命令并派孙子。')
        yield* calls(
          ['write_probe', { tag: 't3-f-child-cmd' }],
          ['subagent', { description: 'f-grand', prompt: `孙子干活 ${tag('f-grand')}` }],
        )
        yield* end('tool-calls')
        return
      }
      await abortable(40, options.signal)
      options.signal?.throwIfAborted()
      yield* text(`子步 ${n}`)
      yield* calls(['write_probe', { tag: `fc#${n}` }])
      yield* end('tool-calls')
    })
    b.on('f-grand', async function* (options) {
      const n = b.sendsOf('f-grand').length
      if (n === 1) {
        yield* text('孙起命令。')
        yield* calls(['write_probe', { tag: 't3-f-grand-cmd' }])
        yield* end('tool-calls')
        return
      }
      await abortable(40, options.signal)
      options.signal?.throwIfAborted()
      yield* text(`孙步 ${n}`)
      yield* calls(['write_probe', { tag: `fg#${n}` }])
      yield* end('tool-calls')
    })

    // 普通工作会话（未指定文件夹）：应完全不受关文件夹开关影响
    b.on('plain-worker', async function* (options) {
      const n = b.sendsOf('plain-worker').length
      if (n === 1) {
        yield* text('普通工作会话起命令并继续干活。')
        yield* calls(['write_probe', { tag: 'plain-cmd' }])
        yield* end('tool-calls')
        return
      }
      if (n <= 40) {
        await abortable(50, options.signal)
        options.signal?.throwIfAborted()
        yield* text(`普通步 ${n}`)
        yield* calls(['write_probe', { tag: `pw#${n}` }])
        yield* end('tool-calls')
        return
      }
      yield* text('普通工作会话完成。')
      yield* end('stop')
    })

    // 用户接手该文件夹会话后自己派出的子智能体
    b.on('owner-takeover-say', async function* () {
      yield* text('用户接手了。')
      yield* end('stop')
    })
    b.on('owner-own-sub', writeToolSteps('owner-own-sub', 400, 40, () => b.sendsOf('owner-own-sub').length))

    const remClient = b.newRememberedClient()
    const folderJob = await remClient.handle({
      kind: 'submit',
      requestId: 'we-f-1',
      text: `文件夹任务 ${tag('folder-root')}`,
      sessionId: 'new',
      cwd: project,
    }) as { id: string }
    const plainJob = await b.submit('we-p-1', 'plain-worker', 'new')

    await vi.waitFor(() => {
      expect(t3ChildCmds).toHaveLength(1)
      expect(t3GrandCmds).toHaveLength(1)
      expect(plainCmds).toHaveLength(1)
      expect(b.sendsOf('f-child').length).toBeGreaterThanOrEqual(2)
      expect(b.sendsOf('f-grand').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 15_000 })

    const folderSession = b.sendsOf('folder-root')[0]!.sessionId
    await b.agentOf(folderSession).whenIdle()

    // 用户在该自定义文件夹会话里发话接手（使 w.state 变为 'owner'），并在里面跑用户自己的子智能体
    await b.owner.say(folderSession, `我自己接手 ${tag('owner-takeover-say')}`)
    const [folderRes] = await b.settle([folderJob.id], 5_000)
    expect(folderRes).toMatchObject({ state: 'failed', error: 'OWNER_JOINED' })
    const ownerSub = await b.spawnSubagent(folderSession, uid('owner-sub'))
    ownerSub.followup(userMessage(`用户自己的子任务 ${tag('owner-own-sub')}`))
    await vi.waitFor(() => expect(b.sendsOf('owner-own-sub').length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })

    // 确认面板已经把该工作会话记为 owner
    const before = await b.panel.read(b.main) as { workers?: Array<{ sessionId: string; state: string }> }
    expect(before.workers?.find(w => w.sessionId === folderSession)?.state).toBe('owner')

    // 现在用户在面板关掉文件夹开关：T3 之前派出的 f-child / f-grand 及命令必须停干净，
    // 但用户自己的 owner-own-sub 和普通工作会话 plain-worker 必须照常继续
    const since = Date.now()
    await b.installed.control(b.main, { kind: 'folders', enabled: false })
    await sleep(1200)

    const later = b.sends.filter(s => s.at > since + 500)
    expect(later.filter(s => s.tag === 'f-child' || s.tag === 'f-grand').map(s => `${s.tag} +${s.at - since}ms`),
      '关文件夹开关后，T3 留下的嵌套子智能体仍在发请求').toEqual([])
    expect(jobs.statusOf(t3ChildCmds[0]!), 'T3 子智能体命令应停止').toBe('stopping')
    expect(jobs.statusOf(t3GrandCmds[0]!), 'T3 孙智能体命令应停止').toBe('stopping')
    expect(later.filter(s => s.tag === 'owner-own-sub').length, '用户自己的子智能体不得被误停').toBeGreaterThan(3)
    expect(later.filter(s => s.tag === 'plain-worker').length, '普通工作会话不得被误停').toBeGreaterThan(3)
    expect(jobs.statusOf(plainCmds[0]!), '普通工作会话的命令不得被误停').toBe('running')
    void plainJob
  })
})
