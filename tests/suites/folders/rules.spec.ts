// T3 自己指定文件夹开新会话：哪些文件夹能指定、命令怎么写、工作会话的权限和文件夹怎么核对、账本记不记得住。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { assertCommand } from '../../../src/commands.ts'
import { workFolder } from '../../../src/folders.ts'
import { JobStore } from '../../../src/store.ts'
import { Workers, workerTitle, type WorkerHost } from '../../../src/workers.ts'

const cleanups: Array<() => void> = []
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c() })
function temp() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'hb-folder-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return dir
}
const refusal = (run: () => unknown) => { try { run(); return 'ok' } catch (e) { return (e as Error).message } }

describe('哪些文件夹能指定', () => {
  it('普通项目文件夹给真实路径；经过链接的也给真实路径', () => {
    const root = temp(), project = join(root, '我的 项目')
    mkdirSync(project)
    expect(workFolder(project)).toBe(project)
    symlinkSync(project, join(root, 'link'), 'junction')
    expect(workFolder(join(root, 'link'))).toBe(project)
  })
  it('不存在、是文件、相对路径：FOLDER_NOT_FOUND；网络位置：FOLDER_NOT_ALLOWED', () => {
    const root = temp()
    writeFileSync(join(root, 'a.txt'), '')
    expect(refusal(() => workFolder(join(root, 'none')))).toBe('FOLDER_NOT_FOUND')
    expect(refusal(() => workFolder(join(root, 'a.txt')))).toBe('FOLDER_NOT_FOUND')
    for (const bad of ['src', './src', '..']) expect(refusal(() => workFolder(bad)), bad).toBe('FOLDER_NOT_FOUND')
    for (const bad of ['\\\\server\\share', '//server/share', '\\\\?\\C:\\x']) {
      expect(refusal(() => workFolder(bad)), bad).toBe('FOLDER_NOT_ALLOWED')
    }
  })
  it('整个硬盘、整个用户文件夹、临时文件夹本身、DSH 自己的文件夹（含里面的）：不能指定', () => {
    const root = temp(), home = join(root, 'dsh-home'), inside = join(home, 'state')
    mkdirSync(inside, { recursive: true })
    const before = process.env.DSH_HOME
    process.env.DSH_HOME = home
    cleanups.push(() => { if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before })
    for (const bad of [parse(root).root, homedir(), dirname(homedir()), tmpdir(), home, inside, root]) {
      expect(refusal(() => workFolder(bad)), bad).toBe('FOLDER_NOT_ALLOWED')
    }
    // DSH 装在哪：包着它的、它里面的都不行。
    const app = join(root, 'app', 'DSH'), deep = join(app, 'resources', 'runtime', 'bin')
    mkdirSync(deep, { recursive: true })
    const exec = process.execPath
    cleanups.push(() => { process.execPath = exec })
    for (const at of [join(app, 'DSH.exe'), join(deep, 'node.exe')]) {
      process.execPath = at
      for (const bad of [app, join(app, 'resources'), deep, join(root, 'app')]) expect(refusal(() => workFolder(bad)), `${at} ${bad}`).toBe('FOLDER_NOT_ALLOWED')
    }
    process.execPath = exec
    if (process.env.SystemRoot) expect(refusal(() => workFolder(`${process.env.SystemRoot}\\System32`))).toBe('FOLDER_NOT_ALLOWED')
  })
})

describe('用户文件夹里放设置的文件夹', () => {
  it('.claude 这类不能指定；工具放在里面的 worktrees 是普通项目；同名的普通文件夹不受影响', () => {
    const root = temp(), at = (...p: string[]) => { const dir = join(root, ...p); mkdirSync(dir, { recursive: true }); return dir }
    const home = at('me')
    for (const bad of [at('me', '.claude'), at('me', '.agents', 'skills'), home, root]) expect(refusal(() => workFolder(bad, home)), bad).toBe('FOLDER_NOT_ALLOWED')
    for (const good of [at('me', '.t3', 'worktrees', 'site'), at('me', 'code', '.github'), at('other', '.x')]) expect(workFolder(good, home)).toBe(good)
  })
})

describe('命令', () => {
  const submit = (extra: object) => ({ kind: 'submit', requestId: 'a', text: 't', ...extra })
  const code = (value: unknown) => { try { assertCommand(value); return 'ok' } catch (e) { return (e as { code?: string }).code ?? (e as Error).message } }
  it('文件夹只能和 "new" 一起用；空的、带换行的、太长的不收', () => {
    expect(code(submit({ sessionId: 'new', cwd: 'E:\\a' }))).toBe('ok')
    expect(code(submit({ cwd: 'E:\\a' }))).toBe('CWD_NEW_ONLY')
    expect(code(submit({ sessionId: 's-1', cwd: 'E:\\a' }))).toBe('CWD_NEW_ONLY')
    for (const cwd of ['', ' ', 'E:\\a\nb', 'x'.repeat(1025), 7, null]) expect(code(submit({ sessionId: 'new', cwd })), String(cwd)).toBe('CWD_INVALID')
  })
})

function world(mainMode = 'workspace-write') {
  const dir = temp(), project = join(dir, 'site')
  mkdirSync(project)
  const modes = new Map([['M', mainMode]]), cwds = new Map([['M', '/main']]), shown: unknown[] = []
  let n = 0
  const host: WorkerHost = {
    async create(input) { const id = `w${++n}`; modes.set(id, 'workspace-write'); cwds.set(id, input.cwd); return id },
    modeOf: id => modes.get(id), cwdOf: id => cwds.get(id), setMode: (id, mode) => { modes.set(id, mode) },
    decorate: (_id, input) => { shown.push(input) },
    userMessages: async () => 0,
  }
  const file = join(dir, 'jobs.sqlite'), on = { value: true }
  const open = () => {
    const db = new JobStore(file)
    let closed = false
    const close = () => { if (!closed) { closed = true; db.close() } }
    cleanups.push(close)
    const agent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
    return { db, close, workers: new Workers({ db, scope: 'live:M', main: 'M', host, agent, folders: () => on.value }) }
  }
  return { project, modes, cwds, shown, file, on, open }
}

describe('在指定文件夹里开的工作会话', () => {
  it('在那个文件夹里开，能派；没指定的照旧跟主会话；重启后还记得', async () => {
    const w = world(), a = w.open()
    const named = await a.workers.open('修登录页', w.project), plain = await a.workers.open('照旧')
    expect([w.cwds.get(named), w.cwds.get(plain)]).toEqual([w.project, '/main'])
    expect([a.workers.ready(named), a.workers.ready(plain)]).toEqual([undefined, undefined])
    expect(w.shown).toEqual([
      { title: 'T3 · site · 修登录页', like: 'M', cwd: w.project }, { title: 'T3 · 照旧', like: 'M' }])
    a.close()
    const b = w.open()
    expect([b.workers.folderOf(named), b.workers.folderOf(plain)]).toEqual([w.project, undefined])
    await b.workers.prepare(named)
    expect(b.workers.ready(named)).toBeUndefined()
  })
  it('主会话是完全权限：指定文件夹的只给「工作区内修改」，不会被当成用户改过；主会话只读时也只读', async () => {
    const full = world('danger-full-access'), a = full.open(), id = await a.workers.open('x', full.project)
    expect(full.modes.get(id)).toBe('workspace-write')
    expect(await a.workers.narrow()).toEqual([])
    expect([a.workers.ready(id), a.workers.stepGuard(id), a.workers.state(id)]).toEqual([undefined, undefined, 'active'])
    // 主会话调低：跟着调低；用户自己把它调到完全权限：归用户，不再派。
    full.modes.set('M', 'read-only')
    await a.workers.narrow()
    expect(full.modes.get(id)).toBe('read-only')
    const low = world('read-only'), b = low.open(), ro = await b.workers.open('x', low.project)
    expect(low.modes.get(ro)).toBe('read-only')
    low.modes.set(ro, 'danger-full-access')
    expect(b.workers.ready(ro)).toBe('OWNER_JOINED')
  })
  it('开关关着：不开新的，已开的也不派、不走下一步；没指定文件夹的不受影响', async () => {
    const w = world(), { workers } = w.open(), id = await workers.open('x', w.project), plain = await workers.open('y')
    w.on.value = false
    await expect(workers.open('z', w.project)).rejects.toThrow('FOLDERS_OFF')
    expect([workers.ready(id), workers.stepGuard(id)]).toEqual(['FOLDERS_OFF', 'FOLDERS_OFF'])
    expect([workers.ready(plain), workers.stepGuard(plain)]).toEqual([undefined, undefined])
    await expect(workers.open('z')).resolves.toBeTruthy()
  })
  it('DSH 没在那个文件夹里开成：不派', async () => {
    const w = world(), { workers } = w.open(), set = w.cwds.set.bind(w.cwds)
    w.cwds.set = (id: string) => set(id, '/elsewhere')
    await expect(workers.open('x', w.project)).rejects.toThrow('WORKER_UNAVAILABLE')
  })
  it('旧账本补上这一列；旧记录读作没指定', () => {
    const w = world(), a = w.open()
    a.db.addWorker('live:M', 'old', 1, 'T3 · 旧的')
    a.close()
    const raw = new DatabaseSync(w.file)
    raw.exec('ALTER TABLE bridge_workers DROP COLUMN cwd')
    raw.close()
    const b = w.open()
    expect(b.db.workers('live:M')).toEqual([{ sessionId: 'old', createdAt: 1, state: 'active', title: 'T3 · 旧的' }])
    b.db.addWorker('live:M', 'new', 2, 'T3', 'E:\\a')
    expect(b.db.worker('live:M', 'new')?.cwd).toBe('E:\\a')
  })
  it('标题里的文件夹名不会太长', () => {
    expect(workerTitle('做', join(tmpdir(), '长'.repeat(60)))).toBe(`T3 · ${'长'.repeat(24)} · 做`)
  })
})
