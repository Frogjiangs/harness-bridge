// S06-D · 重复执行。parallel-0219 §四：去重范围是主会话加它的所有工作会话；同号同文本返回原回执，不管它在哪个会话跑过；
// 同号不同文本报冲突；范围之外 REQUEST_USED_ELSEWHERE。每种情形都只许真正发出一次、只建一个工作会话。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { C, RememberedClient, hold, openBridge, sleep, tag, type Bridge } from './kit.ts'

vi.setConfig({ testTimeout: 40_000 })
const open: Bridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())) })
async function bridge(options: Parameters<typeof openBridge>[0] = {}) {
  const b = await openBridge(options)
  open.push(b)
  return b
}
const text = (t: string) => `做 ${tag(t)}`

describe('S06-D 同一请求号只真正发出一次', () => {
  it('同号 new 并发提交 10 次（两条连接交错）：同一个回执、只建一个工作会话、只发一次', async () => {
    const b = await bridge()
    const gate = Promise.withResolvers<void>()
    b.on('d-10', hold('d-10', gate.promise))
    const second = new RememberedClient(b.dir)
    try {
      const calls = Array.from({ length: 10 }, (_, i) => i % 2
        ? second.handle({ kind: 'submit', requestId: 's06-d-10', text: text('d-10'), sessionId: C.NEW } as never)
        : b.call({ kind: 'submit', requestId: 's06-d-10', text: text('d-10'), sessionId: C.NEW }))
      const out = await Promise.allSettled(calls)
      const ids = new Set(out.flatMap(o => o.status === 'fulfilled' ? [(o.value as { id: string }).id] : []))
      expect(out.filter(o => o.status === 'rejected').map(o => String((o as PromiseRejectedResult).reason))).toEqual([])
      expect(ids.size).toBe(1)
      await sleep(300)
      gate.resolve()
      await b.settle([...ids])
      expect(b.sendsOf('d-10')).toHaveLength(1)
      expect(b.created()).toHaveLength(1)
      expect(b.journal().filter(j => j.requestId === 's06-d-10')).toHaveLength(1)
    } finally { second.close() }
  })

  it('提交后断线、重连再交一次：同一回执，不再发', async () => {
    const b = await bridge()
    const gate = Promise.withResolvers<void>()
    b.on('d-reconnect', hold('d-reconnect', gate.promise))
    const first = await b.submit('s06-d-reconnect', 'd-reconnect', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('d-reconnect')).toHaveLength(1))
    // 断线：客户端连接直接关掉；再用新连接同号重交。
    const again = new RememberedClient(b.dir)
    try {
      const replay = await again.handle({ kind: 'submit', requestId: 's06-d-reconnect', text: text('d-reconnect'), sessionId: C.NEW } as never) as { id: string }
      expect(replay.id).toBe(first.id)
      gate.resolve()
      await b.settle([first.id])
      const done = await again.handle({ kind: 'submit', requestId: 's06-d-reconnect', text: text('d-reconnect'), sessionId: C.NEW } as never) as { id: string; state: string }
      expect(done).toMatchObject({ id: first.id, state: 'completed' })
    } finally { again.close() }
    expect(b.sendsOf('d-reconnect')).toHaveLength(1)
    expect(b.created()).toHaveLength(1)
  })

  it('主会话跑过的号再用 "new" 交（同文本）：返回原回执，不建会话、不再发', async () => {
    const b = await bridge()
    const r = await b.submit('s06-d-main', 'd-main')
    await b.settle([r.id])
    const out = await b.attempt({ kind: 'submit', requestId: 's06-d-main', text: text('d-main'), sessionId: C.NEW })
    expect(out.rejected, '按 §四应返回原回执，而不是冲突').toBeUndefined()
    expect(out.id).toBe(r.id)
    await sleep(300)
    expect(b.sendsOf('d-main')).toHaveLength(1)
    expect(b.created()).toEqual([])
  })

  it('new 跑过的号再交到主会话、再交到它自己的工作会话编号（同文本）：都返回原回执，不再发', async () => {
    const b = await bridge()
    const r = await b.submit('s06-d-new', 'd-new', C.NEW)
    await b.settle([r.id])
    const worker = (await b.status(r.id)).sessionId!
    for (const sessionId of [undefined, worker, C.NEW]) {
      const out = await b.attempt({ kind: 'submit', requestId: 's06-d-new', text: text('d-new'), ...sessionId ? { sessionId } : {} })
      expect(out.rejected, `sessionId=${sessionId}`).toBeUndefined()
      expect(out.id).toBe(r.id)
    }
    await sleep(300)
    expect(b.sendsOf('d-new')).toHaveLength(1)
    expect(b.created()).toHaveLength(1)
  })

  it('同号不同文本：冲突，账本不变、不建、不发', async () => {
    const b = await bridge()
    const r = await b.submit('s06-d-conflict', 'd-conflict', C.NEW)
    await b.settle([r.id])
    const before = b.journal().find(j => j.id === r.id)
    for (const sessionId of [C.NEW, undefined]) {
      const out = await b.attempt({ kind: 'submit', requestId: 's06-d-conflict', text: text('d-conflict-other'), ...sessionId ? { sessionId } : {} })
      expect(out.rejected).toBeDefined()
      expect(out.rejected).not.toBe(C.codes.elsewhere)
    }
    expect(b.journal().find(j => j.id === r.id)).toEqual(before)
    expect(b.sendsOf('d-conflict-other')).toEqual([])
    expect(b.created()).toHaveLength(1)
  })

  it('重启后再交（已完成、排队中被撤、在途变待核实三种）：都拿回原回执，不再发', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const gate = Promise.withResolvers<void>()
    b.on('d-run', hold('d-run', gate.promise))
    const done = await b.submit('s06-d-done', 'd-done', C.NEW)
    await b.settle([done.id])
    const running = await b.submit('s06-d-run', 'd-run', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('d-run')).toHaveLength(1))
    const queued = await b.submit('s06-d-queued', 'd-queued', C.NEW)
    expect((await b.status(queued.id)).state).toBe('queued')
    await b.restartAfterCrash()
    gate.resolve()
    const after = new Map(b.journal().map(j => [j.requestId, j]))
    expect(after.get('s06-d-done')?.state).toBe('completed')
    expect(after.get('s06-d-run')?.state).toBe('uncertain')
    expect(after.get('s06-d-queued')).toMatchObject({ state: 'cancelled', error: C.codes.notSent })
    for (const [rid, t] of [['s06-d-done', 'd-done'], ['s06-d-run', 'd-run'], ['s06-d-queued', 'd-queued']] as const) {
      const out = await b.attempt({ kind: 'submit', requestId: rid, text: text(t), sessionId: C.NEW })
      expect(out.rejected, rid).toBeUndefined()
      expect(out.id, rid).toBe(after.get(rid)!.id)
    }
    await sleep(500)
    expect(b.sendsOf('d-done')).toHaveLength(1)
    expect(b.sendsOf('d-run')).toHaveLength(1)
    expect(b.sendsOf('d-queued')).toHaveLength(0)
  })
})
