// 0.2.21 · 用户接手按身份认，不再数数（0.2.20 定稿评审 T3 阻断）。
// R1/R2：评审探针收作回归（真实 DSH 套件）。U1–U3：三种「数数」会放行、「认身份」不会的情况（真实账本 + 假宿主，
// 每条都并排跑一次只会数数的宿主，证明它真的会放行）。L1：0.2.19/0.2.20 旧账本认不出就当用户接手。
// A1：用户接手并归档的会话，T3 再派时被拒且仍是归档的。N1：降权时把工作会话告诉调用方（停带子代理的那一笔）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { userMessage } from '../../agent/live-fixture.ts'
import { C, openBridge, tag } from '../s06/kit.ts'
import { Workers, type WorkerHost } from '../../../../src/workers.ts'
import { JobStore } from '../../../../src/store.ts'

vi.setConfig({ testTimeout: 40_000 })

const tempDirs: string[] = []
const openStores: JobStore[] = []
afterEach(() => {
  for (const s of openStores.splice(0)) try { s.close() } catch { /* closed */ }
  for (const d of tempDirs.splice(0)) try { rmSync(d, { recursive: true, force: true }) } catch { /* in use */ }
})
function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-id-'))
  tempDirs.push(dir)
  const db = new JobStore(join(dir, 'live.sqlite'))
  openStores.push(db)
  return db
}

type Agentish = { followup(m: unknown): void; whenIdle(): Promise<void>; session: { readEvents(): Promise<any[]> } }
function agentOf(b: Awaited<ReturnType<typeof openBridge>>, id: string): Agentish {
  const h = (b.host.ctx.get('agents') as unknown as { get(id: unknown): any }).get(SessionId(id))
  return (h?.agent ?? h) as Agentish
}

describe('R · 评审探针（真实 DSH）', () => {
  it('R1 首步在认领后被拒、用户随后说一句，再按原工作会话派：OWNER_JOINED 且 0 发送', async () => {
    const b = await openBridge({ mainMode: 'workspace-write' })
    try {
      const r1 = await b.submit('t3p-1', 't3p-init', C.NEW)
      await b.settle([r1.id])
      const worker = b.sendsOf('t3p-init')[0]!.sessionId
      // DSH 认领第二笔的那一刻，主会话被调成只读 → 第一步前 stepGuard 拒绝：账本记了 started，会话历史没有这句。
      const off = (b.host.ctx as any).on('agent/inbox/claimed', ({ message }: any) => {
        if (JSON.stringify(message).includes('t3p-two')) b.host.setSandboxMode(b.main, 'read-only')
      })
      const r2 = await b.attempt({ kind: 'submit', requestId: 't3p-2', text: `two ${tag('t3p-two')}`, sessionId: worker })
      if (r2.rejected === undefined) await b.settle([r2.id])
      try { off() } catch { /* released */ }
      expect(b.sendsOf('t3p-two')).toEqual([])
      await new Promise(r => setTimeout(r, 1200)) // narrow() 把工作会话降到只读
      const a = agentOf(b, worker)
      a.followup(userMessage(`用户说话 ${tag('t3p-owner')}`))
      await a.whenIdle()
      const r3 = await b.attempt({ kind: 'submit', requestId: 't3p-3', text: `three ${tag('t3p-three')}`, sessionId: worker })
      const [j3] = r3.rejected === undefined ? await b.settle([r3.id]) : [undefined]
      expect(r3.rejected ?? j3?.error, '用户已在工作会话说话：OWNER_JOINED').toBe('OWNER_JOINED')
      expect(b.sendsOf('t3p-three'), '用户已在工作会话说话，T3 接着派不得发出').toEqual([])
    } finally { await b.close() }
  })

  it('R2 对照：没有被拒的那一笔，用户说一句后再派同样被拒、0 发送；没说话时照常接着派', async () => {
    const b = await openBridge({ mainMode: 'workspace-write' })
    try {
      const r1 = await b.submit('t3c-1', 't3c-init', C.NEW)
      await b.settle([r1.id])
      const worker = b.sendsOf('t3c-init')[0]!.sessionId
      // 没说话：认得出桥自己的那句，照常接着派（认身份不误拒）。
      const r2 = await b.submit('t3c-2', 't3c-two', worker)
      const [j2] = await b.settle([r2.id])
      expect(j2?.state).toBe('completed')
      expect(b.sendsOf('t3c-two').length).toBeGreaterThan(0)
      const a = agentOf(b, worker)
      a.followup(userMessage(`用户说话 ${tag('t3c-owner')}`))
      await a.whenIdle()
      const r3 = await b.attempt({ kind: 'submit', requestId: 't3c-3', text: `three ${tag('t3c-three')}`, sessionId: worker })
      const [j3] = r3.rejected === undefined ? await b.settle([r3.id]) : [undefined]
      expect(r3.rejected ?? j3?.error).toBe('OWNER_JOINED')
      expect(b.sendsOf('t3c-three')).toEqual([])
      // 桥登记的就是 DSH 历史里那两句的编号。
      const mine = b.db.bridgeMessages(`live:${b.main}`, worker)
      const history = (await a.session.readEvents()).filter((e: any) => e.type === 'user/message' && e.data?.source?.kind === 'user')
      const bridgeLines = history.filter((e: any) => [...mine].some(k => k.startsWith(`${String(e.data.id)}.`)))
      expect(bridgeLines.length).toBe(2)
      expect(history.length - bridgeLines.length, '只有用户那一句不在登记里').toBe(1)
    } finally { await b.close() }
  })
})

// ---------- 真实账本 + 假宿主：同一份历史，一个只会数数的宿主、一个认身份的宿主 ----------
const SCOPE = 'live:M', W = 't3-w1'
function ledger(db: JobStore, lines: Array<{ started: boolean; id?: string }>) {
  let n = 0
  for (const line of lines) {
    const { job } = db.create(SCOPE, `req-${++n}`, `fp-${n}`)
    expect(db.start(SCOPE, job.id, W)).toBe(true)
    if (line.id !== undefined) expect(db.recordMessage(SCOPE, job.id, line.id)).toBe(true)
    if (line.started) db.append(SCOPE, job.id, 'progress', { status: 'started' }, true)
  }
}
function hosts(history: string[], inbox: string[] = []) {
  const base = {
    async create() { return W },
    modeOf: () => 'workspace-write', cwdOf: () => '/work', setMode: () => {},
    live: () => true, archived: () => false,
  }
  const counting: WorkerHost = { ...base, userMessages: async () => history.length } // 0.2.20 只看历史条数
  const identity: WorkerHost = { ...base, load: async () => {}, unarchive: async () => {}, userMessageIds: async () => [...history, ...inbox] }
  return { counting, identity }
}
const agent = { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }) } as never
function workersOn(db: JobStore, host: WorkerHost) {
  const w = new Workers({ db, scope: SCOPE, main: 'M', host, agent })
  db.addWorker(SCOPE, W, Date.now())
  return w
}

describe('U · 三种数数会放行、认身份不会的情况', () => {
  it('U1 用户那句还在收件箱（没落盘）：历史条数正好等于账本，数数放行；认身份拒', async () => {
    const db = makeStore()
    ledger(db, [{ started: true, id: 'b-1' }])
    const { counting, identity } = hosts(['b-1'], ['u-1'])
    await expect(workersOn(db, counting).prepare(W, db.countSent(SCOPE, W)), '数数只看历史：放行（缺陷对照）').resolves.toBeUndefined()
    await expect(workersOn(db, identity).prepare(W, db.countSent(SCOPE, W))).rejects.toThrow('OWNER_JOINED')
  })

  it('U2 用户回退改写：把桥那句换成自己的话，条数不变、身份变了；数数放行，认身份拒', async () => {
    const db = makeStore()
    ledger(db, [{ started: true, id: 'b-1' }])
    const { counting, identity } = hosts(['u-rewrite'])
    await expect(workersOn(db, counting).prepare(W, db.countSent(SCOPE, W))).resolves.toBeUndefined()
    await expect(workersOn(db, identity).prepare(W, db.countSent(SCOPE, W))).rejects.toThrow('OWNER_JOINED')
  })

  it('U3 认领后崩溃（第一步没跑）、复核后用户说一句：账本多 1 抵掉用户那句；数数放行，认身份拒', async () => {
    const db = makeStore()
    // J1 进了历史；J2 认领即崩溃：started 记了、编号也登记了，但历史里没有这句。
    ledger(db, [{ started: true, id: 'b-1' }, { started: true, id: 'b-2' }])
    const { counting, identity } = hosts(['b-1', 'u-1'])
    await expect(workersOn(db, counting).prepare(W, db.countSent(SCOPE, W))).resolves.toBeUndefined()
    await expect(workersOn(db, identity).prepare(W, db.countSent(SCOPE, W))).rejects.toThrow('OWNER_JOINED')
  })

  it('U0 认身份不误拒：历史里只有登记过的句子（含被拒那笔没进历史），照常放行', async () => {
    const db = makeStore()
    ledger(db, [{ started: true, id: 'b-1' }, { started: true, id: 'b-2' }, { started: true, id: 'b-3' }])
    const { identity } = hosts(['b-1', 'b-3'])
    await expect(workersOn(db, identity).prepare(W, 0)).resolves.toBeUndefined()
  })

  it('U4 读不到、对不上一律按用户接手：读不出这一笔拒（不永久记接手，短暂重试）；有一句没编号就记接手', async () => {
    const db = makeStore()
    ledger(db, [{ started: true, id: 'b-1' }])
    const { identity } = hosts(['b-1'])
    const w1 = workersOn(db, { ...identity, userMessageIds: async () => undefined })
    await expect(w1.prepare(W, 1)).rejects.toThrow('OWNER_JOINED')
    expect(w1.state(W), '读失败不永久标记').not.toBe('owner')
    await expect(workersOn(db, { ...identity, userMessageIds: async () => { throw Error('io') } }).prepare(W, 1)).rejects.toThrow('OWNER_JOINED')
    let reads = 0
    await expect(workersOn(db, { ...identity, userMessageIds: async () => (++reads === 1 ? undefined : ['b-1']) }).prepare(W, 1),
      '刚加载偶尔读失败一次：重试后照常').resolves.toBeUndefined()
    const w2 = workersOn(db, { ...identity, userMessageIds: async () => ['b-1', ''] })
    await expect(w2.prepare(W, 1)).rejects.toThrow('OWNER_JOINED')
    expect(w2.state(W), '真有一句没编号的用户消息：记接手').toBe('owner')
  })
})

describe('A · 已接手又归档的会话', () => {
  it('A1 用户已接手并归档：T3 再派先读后拒，不取消归档；没接手的才取消归档后接着派', async () => {
    const db = makeStore()
    ledger(db, [{ started: true, id: 'b-1' }])
    const calls: string[] = []
    let archived = true, loaded = false
    const make = (history: string[]): WorkerHost => ({
      async create() { return W }, modeOf: () => 'workspace-write', cwdOf: () => '/work', setMode: () => {},
      live: () => loaded, archived: () => archived,
      load: async () => { calls.push('load'); loaded = true },
      unarchive: async () => { calls.push('unarchive'); archived = false },
      reopen: async () => { calls.push('reopen'); archived = false; loaded = true },
      userMessageIds: async () => loaded ? history : undefined,
    })
    await expect(workersOn(db, make(['b-1', 'u-1'])).prepare(W, 1)).rejects.toThrow('OWNER_JOINED')
    expect(calls, '先读，拒绝时不碰归档').toEqual(['load'])
    expect(archived).toBe(true)
    const db2 = makeStore()
    ledger(db2, [{ started: true, id: 'b-1' }])
    calls.length = 0; archived = true; loaded = false
    await expect(workersOn(db2, make(['b-1'])).prepare(W, 1)).resolves.toBeUndefined()
    expect(calls, '还是桥的：读过之后才取消归档').toEqual(['load', 'unarchive'])
    expect(archived).toBe(false)
  })
})

describe('L · 旧账本过渡', () => {
  it('L1 0.2.19/0.2.20 的账本（只有 started，没有编号）：认不出，当用户接手，不发；数数会放行', async () => {
    const db = makeStore()
    ledger(db, [{ started: true }])
    const { counting, identity } = hosts(['old-bridge-line'])
    await expect(workersOn(db, counting).prepare(W, db.countSent(SCOPE, W))).resolves.toBeUndefined()
    const w = workersOn(db, identity)
    await expect(w.prepare(W, db.countSent(SCOPE, W))).rejects.toThrow('OWNER_JOINED')
    expect(w.state(W)).toBe('owner')
  })

  it('L2 新列只加不改：新账本里 countSent（0.2.20 的读法）照旧，登记只在在跑的任务上生效', async () => {
    const db = makeStore()
    ledger(db, [{ started: true, id: 'b-1' }, { started: false, id: 'b-2' }])
    expect(db.countSent(SCOPE, W)).toBe(1)
    const { job } = db.create(SCOPE, 'req-queued', 'fp-q')
    expect(db.recordMessage(SCOPE, job.id, 'b-q'), '排队中的任务不登记（不会被交给 DSH）').toBe(false)
    expect([...db.bridgeMessages(SCOPE, W)].sort()).toEqual(['b-1', 'b-2'])
  })
})

describe('N · 降权时告知（停带子代理的那一笔）', () => {
  it('N1 narrow() 先把要降的工作会话告诉调用方，再降；不比主会话宽的不告知', async () => {
    const db = makeStore()
    const modes = new Map([['M', 'read-only'], [W, 'workspace-write'], ['t3-w2', 'read-only']])
    const host: WorkerHost = {
      async create() { return W }, cwdOf: () => '/work', live: () => true, archived: () => false,
      modeOf: id => modes.get(id), setMode: (id, m) => { modes.set(id, m) },
    }
    const w = new Workers({ db, scope: SCOPE, main: 'M', host, agent })
    db.addWorker(SCOPE, W, Date.now())
    db.addWorker(SCOPE, 't3-w2', Date.now())
    // 0.2.25 (N3): the journal keeps the mode the bridge gave each (the owner's session was workspace-write when W opened);
    // a row with no record of it is never taken as the bridge's to lower (atk25-hb-blockers N3).
    db.setWorkerGiven(SCOPE, W, 'workspace-write')
    db.setWorkerGiven(SCOPE, 't3-w2', 'read-only')
    const w2 = new Workers({ db, scope: SCOPE, main: 'M', host, agent })
    const told: Array<[string, string | undefined]> = []
    expect(await w2.narrow(s => told.push([s, modes.get(s)]))).toEqual([])
    expect(told, '在降之前告知，且只告知被降的').toEqual([[W, 'workspace-write']])
    expect(modes.get(W)).toBe('read-only')
    void w
  })
})
