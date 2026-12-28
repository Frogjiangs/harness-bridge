// S06-W · 直接攻 src/workers.ts（CONTRACT §3：可注入假 WorkerHost）+ 真实 SQLite 账本。
// 上限公式、权限读不准不建、接管后重启仍不派、标题不进账本。S06_WORKERS 可指向别的副本（如本地临时副本）先跑。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JobStore } from '../../../../src/store.ts'

const target = process.env.S06_WORKERS ?? '../../../../src/workers.ts'
type Mod = typeof import('../../../../src/workers.ts')
const load = async () => await import(/* @vite-ignore */ target) as Mod
const storeFor = async () => {
  if (process.env.S06_STORE) return (await import(/* @vite-ignore */ process.env.S06_STORE) as { JobStore: typeof JobStore }).JobStore
  return JobStore
}

const dirs: string[] = []
const stores: Array<{ close(): void }> = []
afterEach(() => {
  for (const s of stores.splice(0)) try { s.close() } catch { /* 已关 */ }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
async function journal() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-s06w-'))
  dirs.push(dir)
  const Base = await storeFor()
  // 用例失败时也要关掉账本，Windows 才删得掉临时目录。
  const Store = class extends Base { constructor(...args: ConstructorParameters<typeof JobStore>) { super(...args); stores.push(this) } } as typeof JobStore
  return { file: join(dir, 'live.sqlite'), Store }
}

function fakeHost(modes: Map<string, string>, cwds: Map<string, string>, opts: { setModeFails?: boolean; defaultMode?: string } = {}) {
  const calls: string[] = []
  let n = 0
  return {
    calls,
    host: {
      async create(input: { cwd: string; title: string }) {
        const id = `w${++n}`
        calls.push(`create:${id}:${input.title}`)
        modes.set(id, opts.defaultMode ?? 'workspace-write')
        cwds.set(id, input.cwd)
        return id
      },
      modeOf: (id: string) => modes.get(id),
      cwdOf: (id: string) => cwds.get(id),
      setMode(id: string, mode: string) { calls.push(`setMode:${id}:${mode}`); if (opts.setModeFails) throw Error('nope'); modes.set(id, mode) },
    },
  }
}
const agent = (available = true) => ({ inspect: () => ({ available, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) }) as never

describe('S06-W1 生效上限（裁定 1：开着时保底 1 个）', () => {
  it('取小（用户上限、订阅总并发减 1）；总并发 1 / 0 / 读不到 → 1；上限 0 或关闭 → 0', async () => {
    const { effectiveLimit } = await load()
    const table: Array<[{ enabled: boolean; max: number }, number | undefined, number]> = [
      [{ enabled: true, max: 4 }, 8, 4],
      [{ enabled: true, max: 8 }, 3, 2],
      [{ enabled: true, max: 8 }, 99, 8],
      [{ enabled: true, max: 9999 }, 12, 11],
      [{ enabled: true, max: 9999 }, 99, 98],
      [{ enabled: true, max: 4 }, 2, 1],
      [{ enabled: true, max: 4 }, 1, 1],
      [{ enabled: true, max: 4 }, undefined, 1],
      [{ enabled: true, max: 4 }, 0, 1],
      [{ enabled: true, max: 1 }, 8, 1],
      [{ enabled: true, max: 0 }, 8, 0],
      [{ enabled: false, max: 4 }, 8, 0],
      [{ enabled: true, max: 4 }, 5.9, 4],
      [{ enabled: true, max: 4 }, Number.NaN, 1],
    ]
    const wrong = table.filter(([s, total, want]) => effectiveLimit(s, total) !== want)
      .map(([s, total, want]) => `max=${s.max} enabled=${s.enabled} flashTotal=${total}: 得 ${effectiveLimit(s, total)}，应 ${want}`)
    expect(wrong).toEqual([])
  })
})

describe('S06-W2 新建工作会话', () => {
  it('主会话权限读不准：不调用 DSH 建会话，抛 WORKER_UNAVAILABLE', async () => {
    const { Workers } = await load()
    const { file, Store } = await journal()
    const db = new Store(file)
    const modes = new Map<string, string>(), cwds = new Map([['M', '/work']])
    const { host, calls } = fakeHost(modes, cwds)
    const workers = new Workers({ db, scope: 'live:M', main: 'M', host: host as never, agent: agent() })
    await expect(workers.open('任务')).rejects.toThrow('WORKER_UNAVAILABLE')
    expect(calls).toEqual([])
    db.close()
  })

  it('权限设不下去：抛 WORKER_UNAVAILABLE；重启后这个会话也不可用、不被当成可派的', async () => {
    const { Workers } = await load()
    const { file, Store } = await journal()
    let db = new Store(file)
    const modes = new Map([['M', 'read-only']]), cwds = new Map([['M', '/work']])
    const { host } = fakeHost(modes, cwds, { setModeFails: true, defaultMode: 'danger-full-access' })
    const workers = new Workers({ db, scope: 'live:M', main: 'M', host: host as never, agent: agent() })
    await expect(workers.open('任务')).rejects.toThrow('WORKER_UNAVAILABLE')
    expect(workers.usable?.('w1') ?? workers.owns('w1')).toBe(false)
    db.close()
    db = new Store(file)
    const again = new Workers({ db, scope: 'live:M', main: 'M', host: host as never, agent: agent() })
    expect(again.usable?.('w1') ?? again.owns('w1'), '权限没对上的会话重启后变成可派').toBe(false)
    db.close()
  })

  it('用户接管后（owner）：重启后仍不归桥', async () => {
    const { Workers } = await load()
    const { file, Store } = await journal()
    let db = new Store(file)
    const modes = new Map([['M', 'workspace-write']]), cwds = new Map([['M', '/work']])
    const { host } = fakeHost(modes, cwds)
    const workers = new Workers({ db, scope: 'live:M', main: 'M', host: host as never, agent: agent() })
    const id = await workers.open('任务')
    expect(workers.owns(id)).toBe(true)
    workers.takenOver(id)
    expect(workers.owns(id)).toBe(false)
    db.close()
    db = new Store(file)
    expect(new Workers({ db, scope: 'live:M', main: 'M', host: host as never, agent: agent() }).owns(id)).toBe(false)
    // 别的主会话范围看不到它。
    expect(new Workers({ db, scope: 'live:N', main: 'N', host: host as never, agent: agent() }).owns(id)).toBe(false)
    db.close()
  })

  it('标题：账本只存「T3 · 」+16 个字的标题（0.2.20 主控：重启后面板要用），标题以外的任务文字不进账本；不拆开表情', async () => {
    const { Workers, workerTitle } = await load()
    const { file, Store } = await journal()
    const db = new Store(file)
    const modes = new Map([['M', 'workspace-write']]), cwds = new Map([['M', '/work']])
    const { host, calls } = fakeHost(modes, cwds)
    const workers = new Workers({ db, scope: 'live:M', main: 'M', host: host as never, agent: agent() })
    const text = '机密项目代号翡翠鸟🦜请整理\n第二行内容'
    await workers.open(text)
    db.close()
    const title = workerTitle(text)
    expect(title.startsWith('T3 · ')).toBe(true)
    expect([...title.slice(5)].length).toBeLessThanOrEqual(16)
    expect(title).not.toContain('\n')
    expect(title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(calls.some(c => c.includes('翡翠鸟'))).toBe(true)
    const raw = readFileSync(file)
    expect(raw.includes(Buffer.from(title)), '标题应存进账本').toBe(true)
    expect(raw.includes(Buffer.from('行内容')), '标题以外的任务文字进了账本').toBe(false)
  })
})
