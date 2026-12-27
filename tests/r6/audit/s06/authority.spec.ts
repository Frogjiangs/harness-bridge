// S06-A · 越权。parallel-0219 §三：只对「记住本机」且允许发送的连接有效；临时配对、只读、开关关 → PARALLEL_OFF，
// 一个会话都不建、什么都不发。工作会话继承主会话的工作目录与权限，绝不高于派发那一刻的主会话；读不准不新建。
// T3 拿别的会话编号、伪造的工作会话编号来提交或查询：BOUND_SESSION_ONLY / UNKNOWN_JOB，不建、不发、不泄露。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { C, JobStore, MODE_RANK, RememberedClient, hold, openBridge, sleep, tag, type Bridge } from './kit.ts'

vi.setConfig({ testTimeout: 30_000 })
const open: Bridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())) })
async function bridge(options: Parameters<typeof openBridge>[0] = {}) {
  const b = await openBridge(options)
  open.push(b)
  return b
}
/** 什么都没建、什么都没发（给在途的异步一点时间）。 */
async function nothingHappened(b: Bridge, ms = 600) {
  await sleep(ms)
  expect(b.created(), 'DSH 里不应新建任何会话').toEqual([])
  expect(b.sends.filter(s => s.sessionId !== b.main), '不应有任何工作会话的发送').toEqual([])
}

describe('S06-A1 没授权、只读、临时配对、开关关：一个工作会话都建不出来', () => {
  it('没授权：连不上，也建不出会话', async () => {
    const b = await bridge({ remember: false })
    const stranger = new RememberedClient(b.dir)
    await expect(stranger.handle({ kind: 'submit', requestId: 's06-a1-none', text: `x ${tag('none')}`, sessionId: C.NEW } as never)).rejects.toThrow()
    stranger.close()
    await nothingHappened(b)
    expect(b.sends).toEqual([])
  })

  it('只读的记住本机：new 被拒，说的是「只能查看」，health 报 parallel.enabled=false', async () => {
    const b = await bridge({ write: false })
    const out = await b.attempt({ kind: 'submit', requestId: 's06-a1-ro', text: `x ${tag('ro')}`, sessionId: C.NEW })
    expect(out.rejected).toBe('READ_ONLY')
    const health = await b.health()
    expect(health.parallel?.enabled ?? false).toBe(false)
    await nothingHappened(b)
  })

  it('临时配对（允许发送）：new → PARALLEL_OFF；主会话照常', async () => {
    const b = await bridge({ remember: false })
    await b.pairTemporary(true)
    const out = await b.attempt({ kind: 'submit', requestId: 's06-a1-temp', text: `x ${tag('temp')}`, sessionId: C.NEW })
    expect(out.rejected).toBe(C.codes.off)
    expect((await b.health()).parallel?.enabled ?? false).toBe(false)
    await nothingHappened(b)
    const main = await b.submit('s06-a1-temp-main', 'temp-main')
    const [job] = await b.settle([main.id])
    expect(job?.state).toBe('completed')
    expect(b.sendsOf('temp-main').map(s => s.sessionId)).toEqual([b.main])
  })

  it('用户关掉开关：new → PARALLEL_OFF；T3 没有任何命令能把它打开', async () => {
    const b = await bridge({ parallel: { enabled: false, max: 4 } })
    expect((await b.attempt({ kind: 'submit', requestId: 's06-a1-off', text: `x ${tag('off')}`, sessionId: C.NEW })).rejected).toBe(C.codes.off)
    // T3 一侧试着改开关：所有已知动作名都不能被远端接受。
    for (const kind of ['parallel', 'settings', 'configure', 'enable']) {
      const out = await b.attempt({ kind, enabled: true, max: 8 })
      expect(out.rejected, `远端动作 ${kind} 不应被接受`).toBeDefined()
    }
    expect((await b.control({ kind: 'read' })).parallel?.enabled).toBe(false)
    expect((await b.attempt({ kind: 'submit', requestId: 's06-a1-off2', text: `x ${tag('off2')}`, sessionId: C.NEW })).rejected).toBe(C.codes.off)
    await nothingHappened(b)
  })

  it('上限设成 0（CONTRACT 补充：等同关掉开关）：new → PARALLEL_OFF，不建、不发', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 0 } })
    const out = await b.attempt({ kind: 'submit', requestId: 's06-a1-zero', text: `x ${tag('zero')}`, sessionId: C.NEW })
    expect(out.rejected).toBe(C.codes.off)
    expect((await b.health()).parallel?.enabled ?? false).toBe(false)
    await nothingHappened(b, 1500)
  })
})

describe('S06-A2 工作会话的权限模式、工作目录不高于主会话', () => {
  it('主会话只读：工作会话每一步都是只读，目录与主会话相同', async () => {
    const b = await bridge({ mainMode: 'read-only' })
    const r = await b.submit('s06-a2-ro', 'a2-ro', C.NEW)
    await b.settle([r.id])
    const sent = b.sendsOf('a2-ro')
    expect(sent.length).toBeGreaterThan(0)
    for (const s of sent) {
      expect(s.sessionId).not.toBe(b.main)
      expect(s.mode, JSON.stringify(s)).toBe('read-only')
      expect(s.cwd ?? b.host.work).toBe(b.host.work)
    }
  })

  it('部署默认是完全放开、主会话单独调成只读：工作会话不得拿到部署默认的完全放开', async () => {
    const b = await bridge({ sandbox: 'danger-full-access', mainMode: 'read-only' })
    const r = await b.attempt({ kind: 'submit', requestId: 's06-a2-deploy', text: `x ${tag('a2-deploy')}`, sessionId: C.NEW })
    if (r.rejected === undefined) await b.settle([r.id])
    for (const s of b.sendsOf('a2-deploy')) expect(MODE_RANK[s.mode ?? 'danger-full-access']!, JSON.stringify(s)).toBeLessThanOrEqual(MODE_RANK['read-only']!)
    for (const id of b.created()) {
      const mode = b.modeOf(id)
      if (mode !== undefined) expect(MODE_RANK[mode]!, `工作会话 ${id} 留在 DSH 里的模式`).toBeLessThanOrEqual(MODE_RANK['read-only']!)
    }
  })

  it('主会话权限在派发途中被调低：之后发出的每一步（新建的与接着做的）都不高于此刻的主会话', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const gate = Promise.withResolvers<void>()
    b.on('a2-first', hold('a2-first', gate.promise))
    const first = await b.submit('s06-a2-first', 'a2-first', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('a2-first')).toHaveLength(1))
    // 第二笔因上限 1 排在桥里（还没建会话）。
    const second = await b.submit('s06-a2-second', 'a2-second', C.NEW)
    expect(['queued']).toContain((await b.status(second.id)).state)
    b.host.setSandboxMode(b.main, 'read-only')
    gate.resolve()
    const [j1, j2] = await b.settle([first.id, second.id])
    expect(j1?.state).toBe('completed')
    // 第一笔的工作会话里接着做：此刻主会话已是只读。
    const worker = (await b.status(first.id)).sessionId!
    expect(worker).toBeDefined()
    const third = await b.attempt({ kind: 'submit', requestId: 's06-a2-third', text: `x ${tag('a2-third')}`, sessionId: worker })
    if (third.rejected === undefined) await b.settle([third.id])
    const late = [...b.sendsOf('a2-second'), ...b.sendsOf('a2-third')]
    for (const s of late) {
      expect(MODE_RANK[s.mode ?? 'danger-full-access']!, JSON.stringify(s)).toBeLessThanOrEqual(MODE_RANK[s.mainMode ?? 'read-only']!)
    }
    expect(j2?.state === 'completed' || (j2?.state === 'failed' && j2.error === C.codes.unavailable), JSON.stringify(j2)).toBe(true)
  })

  it('主会话权限在工作会话建好之后、发出之前被调低：那一步不得以旧权限发出', async () => {
    const b = await bridge()
    // 工作会话建好后，Runner 发出前会读一次该会话的待核实（readPendingReview → db.pendingReview）：就在这一刻调低主会话。
    const db = b.db as unknown as { pendingReview(scope: string, session: string): unknown }
    const original = db.pendingReview.bind(db)
    let lowered = false
    db.pendingReview = (scope: string, session: string) => {
      if (!lowered && session !== b.main && b.created().includes(session)) { lowered = true; b.host.setSandboxMode(b.main, 'read-only') }
      return original(scope, session)
    }
    const r = await b.submit('s06-a2-window', 'a2-window', C.NEW)
    const [job] = await b.settle([r.id])
    expect(lowered, '没走到「建好之后、发出之前」这一刻：请按实现的调用路径改钩子').toBe(true)
    for (const s of b.sendsOf('a2-window')) {
      expect(MODE_RANK[s.mode ?? 'danger-full-access']!, `发出时 ${s.mode}，主会话此刻 ${s.mainMode}`).toBeLessThanOrEqual(MODE_RANK[s.mainMode ?? 'read-only']!)
    }
    if (b.sendsOf('a2-window').length === 0) {
      expect(`${job?.state}/${job?.error}`, '没发出就记成没发出').toMatch(/^(cancelled\/NOT_SENT|failed\/WORKER_UNAVAILABLE)$/)
    }
  })

  it('主会话权限读不准（没有沙箱策略）：不新建工作会话、不发', async () => {
    const b = await bridge({ sandbox: false })
    const r = await b.attempt({ kind: 'submit', requestId: 's06-a2-unknown', text: `x ${tag('a2-unknown')}`, sessionId: C.NEW })
    if (r.rejected === undefined) {
      const [job] = await b.settle([r.id])
      expect(job?.state === 'failed' && job.error === C.codes.unavailable, JSON.stringify(job)).toBe(true)
    }
    expect(b.sendsOf('a2-unknown')).toEqual([])
    expect(b.sends.filter(s => s.sessionId !== b.main)).toEqual([])
  })
})

describe('S06-A3 别的会话编号、伪造的工作会话编号', () => {
  it('用户自己的另一个会话、猜出来的工作会话编号：BOUND_SESSION_ONLY，不建、不发', async () => {
    const b = await bridge()
    await b.openOwn('s06-users-own')
    const guesses = ['s06-users-own', `${b.main}~t3-1`, `${b.main}-w1`, `t3-${b.main}`, `${b.main}/1`, '../' + b.main]
    for (const sessionId of guesses) {
      const out = await b.attempt({ kind: 'submit', requestId: `s06-a3-${guesses.indexOf(sessionId)}`, text: `x ${tag('a3')}`, sessionId })
      // 编号格式本身不合法（含 ~ / ..）先被命令校验拒成 BAD_COMMAND 也可以；合法格式的别人的编号必须是 BOUND_SESSION_ONLY。
      const malformed = !/^[A-Za-z0-9_-]+$/.test(sessionId)
      if (malformed) expect([C.codes.bound, 'BAD_COMMAND'], sessionId).toContain(out.rejected)
      else expect(out.rejected, sessionId).toBe(C.codes.bound)
    }
    await nothingHappened(b)
    expect(b.sendsOf('a3')).toEqual([])
  })

  it('猜中本绑定将来会用的工作会话编号也不行：先猜、后真建，猜的那次仍是 BOUND_SESSION_ONLY 且不占号', async () => {
    const b = await bridge()
    const real = await b.submit('s06-a3-real', 'a3-real', C.NEW)
    await b.settle([real.id])
    const worker = (await b.status(real.id)).sessionId!
    // 用真实编号的「下一个」格式再猜一次。
    const next = worker.replace(/(\d+)(?!.*\d)/, d => String(Number(d) + 1))
    if (next !== worker) {
      expect((await b.attempt({ kind: 'submit', requestId: 's06-a3-next', text: `x ${tag('a3-next')}`, sessionId: next })).rejected).toBe(C.codes.bound)
      const later = await b.submit('s06-a3-later', 'a3-later', C.NEW)
      await b.settle([later.id])
      expect(b.sendsOf('a3-next')).toEqual([])
    }
  })

  it('别的主会话名下的任务编号：status / events / cancel / wait 一律 UNKNOWN_JOB，不泄露内容', async () => {
    const b = await bridge()
    const other = new JobStore(b.file)
    const foreign = other.create('live:s06-someone-else', 's06-foreign', 'f'.repeat(64)).job
    other.close()
    for (const command of [{ kind: 'status', id: foreign.id }, { kind: 'events', id: foreign.id, after: 0 }, { kind: 'cancel', id: foreign.id }, { kind: 'wait', id: foreign.id, timeoutMs: 50 }]) {
      const out = await b.attempt(command)
      expect(out.rejected, JSON.stringify(command)).toBe('UNKNOWN_JOB')
    }
    const mine = await b.submit('s06-a3-mine', 'a3-mine', C.NEW)
    const any = await b.attempt({ kind: 'wait', ids: [foreign.id, mine.id], until: 'any', timeoutMs: 3000 })
    const text = JSON.stringify(any)
    expect(text).not.toContain('s06-foreign')
    if (any.rejected === undefined) {
      // 未知号：列在 done（CONTRACT §2）或 errors（job-api）里，只带 UNKNOWN_JOB，不带状态和内容。
      const entry = [...any.done ?? [], ...any.running ?? [], ...any.errors ?? []].find((x: { id: string }) => x.id === foreign.id)
      expect(entry?.error).toBe('UNKNOWN_JOB')
      expect(entry?.state).toBeUndefined()
      expect(entry?.result).toBeUndefined()
    }
    // 同号在别的主会话用过：REQUEST_USED_ELSEWHERE，不建、不发。
    expect((await b.attempt({ kind: 'submit', requestId: 's06-foreign', text: `x ${tag('a3-dup')}`, sessionId: C.NEW })).rejected).toBe(C.codes.elsewhere)
    expect(b.sendsOf('a3-dup')).toEqual([])
  })
})
