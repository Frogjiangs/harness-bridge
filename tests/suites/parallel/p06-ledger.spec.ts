// P06 · 0.2.20 第 11 轮 7–11 条：任务账本与排队，经得住几十个 T3 会话长期一起派。
// 每条都是改之前会红的：500 笔外的计数、重启后的闲置时间、空会话收起、按连接轮流出队与名次、旧账本补列。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { JobStore } from '../../../src/store.ts'
import { Runner } from '../../../src/runner.ts'
import { WORKER_QUEUE, WORKER_QUEUE_PER_PEER, Workers } from '../../../src/workers.ts'

const dirs: string[] = []
const stores: JobStore[] = []
afterEach(() => {
  for (const s of stores.splice(0)) try { s.close() } catch { /* 已关 */ }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
function journal() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-p06-'))
  dirs.push(dir)
  const file = join(dir, 'live.sqlite')
  const open = () => { const s = new JobStore(file); stores.push(s); return s }
  return { file, open }
}
const S = 'live:M'
const agent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
function host(opts: { said?: number; mode?: string; setModeFails?: boolean } = {}) {
  const modes = new Map([['M', 'workspace-write']]), cwds = new Map([['M', 'C:/w']])
  const archived: string[] = []
  let n = 0
  return {
    archived,
    host: {
      async create(input: { cwd: string }) { const id = `w${++n}`; modes.set(id, opts.mode ?? 'workspace-write'); cwds.set(id, input.cwd); return id },
      modeOf: (id: string) => modes.get(id),
      cwdOf: (id: string) => cwds.get(id),
      async setMode(id: string, mode: string) { if (opts.setModeFails) throw Error('nope'); modes.set(id, mode) },
      async archive(id: string) { archived.push(id) },
      async userMessages() { return opts.said ?? 0 },
    } as never,
  }
}

describe('P06-7 桥往某个工作会话发过几句：按会话直接计数，不受最近 500 笔限制', () => {
  it('那一笔之后又登记了 600 笔：仍数得到 1 句；没发出的不算', () => {
    const db = journal().open()
    const first = db.create(S, 'r-first', 'f').job
    expect(db.start(S, first.id, 'w1')).toBe(true)
    // 0.2.20（主控 G1.1）：只数 DSH 认领了的一轮，即桥的消息真正进了会话（记有 progress: started）。
    db.append(S, first.id, 'progress', { status: 'started' }, true)
    const refused = db.create(S, 'r-refused', 'f').job
    expect(db.start(S, refused.id, 'w1')).toBe(true)
    db.transition(S, refused.id, ['running'], 'failed', { error: 'TURN_REFUSED' })
    const withdrawn = db.create(S, 'r-withdrawn', 'f').job
    db.transition(S, withdrawn.id, ['queued'], 'cancelled', { error: 'NOT_SENT' })
    for (let i = 0; i < 600; i++) db.create(S, `r${i}`, 'f')
    // 0.2.19 的数法：最近 500 笔里找，早滚出去了。
    expect(db.list(S, 500).filter(j => j.sessionId === 'w1' && j.state !== 'queued').length).toBe(0)
    // 写了「在跑」但还没进会话就被拒发的那笔不算（G1.1）。
    expect(db.countSent(S, 'w1')).toBe(1)
    expect(db.countSent(S, 'w-none')).toBe(0)
  })
})

describe('P06-8 工作会话最后使用时间落盘；面板快照一条查询', () => {
  it('28 分钟时用过，31 分钟时重启：10 秒后的清理不归档它，30 分钟后才归档', async () => {
    const j = journal()
    let now = 1_000_000
    const h = host()
    const first = new Workers({ db: j.open(), scope: S, main: 'M', host: h.host, agent, now: () => now })
    const id = await first.open('任务')
    now += 28 * 60_000
    first.touch(id)
    // 重启：新进程从账本读回。
    now += 3 * 60_000 + 10_000
    const again = new Workers({ db: j.open(), scope: S, main: 'M', host: h.host, agent, now: () => now })
    await again.sweep(() => false)
    expect(again.state(id)).toBe('active')
    expect(h.archived).toEqual([])
    now += 27 * 60_000
    await again.sweep(() => false)
    expect(again.state(id)).toBe('released')
    expect(h.archived).toEqual([id])
  })

  it('2000 笔旧任务、300 个工作会话：待核实、必列任务、总数各一条查询，合计不超过 10 毫秒', () => {
    const db = journal().open()
    for (let w = 0; w < 300; w++) db.addWorker(S, `w${w}`, w)
    for (let i = 0; i < 2000; i++) {
      const job = db.create(S, `h${i}`, 'f').job
      if (i % 10 === 0) { db.start(S, job.id, `w${(i / 10) % 300}`); db.transition(S, job.id, ['running'], 'uncertain', { error: 'HOST_RESTARTED' }) }
      else db.transition(S, job.id, ['queued'], 'cancelled', { error: 'NOT_SENT' })
    }
    const live = db.create(S, 'live-1', 'f').job
    db.start(S, live.id, 'w7')
    let best = Infinity
    for (let k = 0; k < 5; k++) {
      const t = performance.now()
      const holds = db.pendingReviews(S)
      const open = db.listOpen(S)
      const total = db.countJobs(S)
      const recent = db.list(S, 20)
      best = Math.min(best, performance.now() - t)
      expect(holds.size).toBe(200)
      expect(open.length).toBe(201)
      expect(total).toBe(2001)
      expect(recent.length).toBe(20)
    }
    expect(best).toBeLessThan(10)
  }, 120_000)

  it('旧账本（没有 last_used_at 列）打开时自动补列；旧列含义不变', () => {
    const j = journal()
    const db = j.open()
    db.addWorker(S, 'w1', 5)
    db.close()
    const raw = new DatabaseSync(j.file)
    raw.exec('ALTER TABLE bridge_workers DROP COLUMN last_used_at')
    raw.close()
    const reopened = j.open()
    expect(reopened.workers(S)).toEqual([{ sessionId: 'w1', createdAt: 5, state: 'active' }])
    reopened.touchWorker(S, 'w1', 9)
    expect(reopened.workers(S)).toEqual([{ sessionId: 'w1', createdAt: 5, state: 'active', lastUsedAt: 9 }])
    reopened.close()
    // 0.2.18/0.2.19 的读写只点名旧列：新账本照样能读能写。
    const old = new DatabaseSync(j.file)
    expect(old.prepare('SELECT session_id, created_at, state FROM bridge_workers WHERE scope = ?').all(S)).toEqual([{ session_id: 'w1', created_at: 5, state: 'active' }])
    old.prepare('INSERT OR IGNORE INTO bridge_workers (scope, session_id, created_at, state) VALUES (?, ?, ?, ?)').run(S, 'w2', 6, 'active')
    old.close()
  })
})

describe('P06-9 没发出过话的新会话：取消或设权限失败后立即收起', () => {
  it('权限没继承上：标 refused 并当场归档', async () => {
    const h = host({ mode: 'danger-full-access', setModeFails: true })
    const workers = new Workers({ db: journal().open(), scope: S, main: 'M', host: h.host, agent })
    await expect(workers.open('任务')).rejects.toThrow('WORKER_UNAVAILABLE')
    await Promise.resolve()
    expect(workers.state('w1')).toBe('refused')
    expect(h.archived).toEqual(['w1'])
  })
  it('取消撞上建会话：一句没说的收起；说过话的不动', async () => {
    const h = host({ said: 0 })
    const workers = new Workers({ db: journal().open(), scope: S, main: 'M', host: h.host, agent })
    const id = await workers.open('任务')
    await workers.releaseUnused(id)
    expect(workers.state(id)).toBe('released')
    expect(h.archived).toEqual([id])
    const h2 = host({ said: 1 })
    const w2 = new Workers({ db: journal().open(), scope: S, main: 'M', host: h2.host, agent })
    const id2 = await w2.open('任务')
    await w2.releaseUnused(id2)
    expect(w2.state(id2)).toBe('active')
    expect(h2.archived).toEqual([])
  })
})

describe('P06-10 多个 T3 会话一起派：按连接轮流出队，带名次', () => {
  function rig(slots = 1) {
    const db = journal().open()
    const turns: Array<{ sid: string; text: string; done: (v: { stopReason: string; text: string }) => void }> = []
    let n = 0
    const runner = new Runner(db, S, {
      async acquire(s) { return s ?? `n${++n}` },
      run(sid, text) { return new Promise(done => { turns.push({ sid, text, done }) }) },
      async release() {},
    }, { maxActive: 9, maxQueued: 1, timeoutMs: 60_000, simulation: false, session: 'M',
      workers: { slots: () => slots, maxQueued: WORKER_QUEUE, maxQueuedPerPeer: WORKER_QUEUE_PER_PEER } })
    return { db, runner, turns }
  }
  const tick = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)) }

  it('A 先交 10 笔，B 后交 3 笔：B 的第一笔排第 1，名额一空先跑 B', async () => {
    const { runner, turns } = rig(1)
    const a = Array.from({ length: 10 }, (_, i) => runner.submit(`a${i}`, `A${i}`, undefined, undefined, 'peer-A'))
    await tick()
    expect(turns.map(t => t.text)).toEqual(['A0'])
    const b = Array.from({ length: 3 }, (_, i) => runner.submit(`b${i}`, `B${i}`, undefined, undefined, 'peer-B'))
    expect(b[0]).toMatchObject({ state: 'queued', position: 1, ahead: 0 })
    expect(runner.status(a[1]!.id)).toMatchObject({ position: 2, ahead: 1 })
    expect(runner.status(b[1]!.id)).toMatchObject({ position: 3, ahead: 2 })
    expect(runner.status(a[9]!.id)).toMatchObject({ position: 12, ahead: 11 })
    turns[0]!.done({ stopReason: 'end_turn', text: 'ok' })
    await tick()
    expect(turns.map(t => t.text)).toEqual(['A0', 'B0'])
    turns[1]!.done({ stopReason: 'end_turn', text: 'ok' })
    await tick()
    expect(turns.map(t => t.text)).toEqual(['A0', 'B0', 'A1'])
  })

  it('总排队上限 256，单个连接最多 128：A 占满自己的 128 笔后被拒，B 照样能排', async () => {
    expect(WORKER_QUEUE).toBe(256)
    expect(WORKER_QUEUE_PER_PEER).toBe(128)
    const { runner } = rig(0)
    for (let i = 0; i < 128; i++) expect(runner.submit(`a${i}`, `A${i}`, undefined, undefined, 'peer-A').state).toBe('queued')
    expect(runner.workerQueueFull('peer-A')).toBe(true)
    expect(() => runner.submit('a128', 'A128', undefined, undefined, 'peer-A')).toThrow('QUEUE_FULL')
    expect(runner.workerQueueFull('peer-B')).toBe(false)
    for (let i = 0; i < 128; i++) expect(runner.submit(`b${i}`, `B${i}`, undefined, undefined, 'peer-B').state).toBe('queued')
    expect(runner.workerQueueFull('peer-C')).toBe(true)
    expect(() => runner.submit('c0', 'C0', undefined, undefined, 'peer-C')).toThrow('QUEUE_FULL')
  })
})
