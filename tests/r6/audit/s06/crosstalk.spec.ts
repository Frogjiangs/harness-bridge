// S06-X · 串结果。4–8 笔交错完成（含失败、取消），每笔的结果、事件、用量只出现在自己名下；
// 用户在某个工作会话里插话（OWNER_JOINED）只结束那一笔，其他笔照常，之后桥不再往那个会话里发。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { C, boom, hold, openBridge, sleep, steps, tag, usageOf, type Bridge } from './kit.ts'
import { userMessage } from '../../agent/live-fixture.ts'
import { SessionId } from '@deepseek-ai/dsh-session'

vi.setConfig({ testTimeout: 40_000 })
const open: Bridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())) })
async function bridge(options: Parameters<typeof openBridge>[0] = {}) {
  const b = await openBridge(options)
  open.push(b)
  return b
}
function shuffle<T>(xs: T[], seed: number) {
  const out = [...xs]
  for (let i = out.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) % 2147483648
    const j = seed % (i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}
/** 一笔任务的全部事件，按页读完。 */
async function allEvents(b: Bridge, id: string) {
  const out: Array<{ seq: number; type: string; data?: unknown }> = []
  for (let after = 0; ;) {
    const page = await b.events(id, after)
    const items = (Array.isArray(page) ? page : page.events ?? page.items ?? []) as typeof out
    if (!items.length) return out
    out.push(...items)
    after = items.at(-1)!.seq
  }
}

describe('S06-X1 交错完成、失败、取消：结果、事件、用量只在自己名下', () => {
  for (const [n, seed] of [[4, 11], [6, 23], [8, 37]] as const) {
    it(`${n} 笔，上限 ${Math.min(n, 8)}，打乱放行（种子 ${seed}）`, async () => {
      const b = await bridge({ parallel: { enabled: true, max: Math.min(n, 8) } })
      const tags = Array.from({ length: n }, (_, i) => `x${n}-${i}`)
      const gates = new Map(tags.map(t => [t, Promise.withResolvers<void>()]))
      const fails = new Set([tags[1]!])
      const cancels = new Set([tags[2]!])
      for (const t of tags) b.on(t, fails.has(t) ? boom(t, gates.get(t)!.promise) : hold(t, gates.get(t)!.promise))
      const receipts = await Promise.all(tags.map(t => b.submit(`s06-${t}`, t, C.NEW)))
      await vi.waitFor(() => expect(tags.filter(t => b.sendsOf(t).length > 0)).toHaveLength(n), { timeout: 10_000 })
      for (const t of shuffle(tags, seed)) {
        if (cancels.has(t)) await b.cancel(receipts[tags.indexOf(t)]!.id)
        else gates.get(t)!.resolve()
        await sleep(15)
      }
      const jobs = await b.settle(receipts.map(r => r.id))
      const sessions = new Set<string>()
      for (const [i, t] of tags.entries()) {
        const job = jobs[i]!
        const sent = b.sendsOf(t)
        expect(sent, t).toHaveLength(1)
        expect(sent[0]!.sessionId).not.toBe(b.main)
        sessions.add(sent[0]!.sessionId)
        expect((await b.status(job.id)).sessionId, `${t} 的回执会话`).toBe(sent[0]!.sessionId)
        if (fails.has(t)) expect(job.state, t).toBe('failed')
        else if (cancels.has(t)) expect(['cancelled', 'uncertain'], t).toContain(job.state)
        else {
          expect(job.state, t).toBe('completed')
          expect(job.result, t).toContain(`答复 ${t}`)
        }
        for (const other of tags) if (other !== t) expect(job.result ?? '', `${t} 的结果里出现了 ${other}`).not.toContain(`答复 ${other}`)
        const list = await allEvents(b, job.id)
        const usageValues = new Set<number>()
        for (const e of list) {
          if (e.data === null || typeof e.data !== 'object') continue
          const d = e.data as Record<string, unknown>
          for (const k of ['input', 'inputTokens', 'tokens', 'used', 'usedTokens', 'total', 'totalTokens']) {
            if (typeof d[k] === 'number') usageValues.add(d[k])
          }
          if (e.type === 'usage') {
            for (const v of Object.values(d)) if (typeof v === 'number') usageValues.add(v)
          }
        }
        for (const other of tags) {
          if (other === t) continue
          const u = usageOf(other)
          expect(usageValues.has(u.inputTokens), `${t} 的事件用量字段里出现了 ${other} 的用量 ${u.inputTokens}`).toBe(false)
        }
        // 正对照：自己的输出字数只记在自己名下（桥只记字数，不记正文）。完成的那笔 = 「进行中」+「答复 <tag>」。
        const chars = list.filter(e => e.type === 'text').reduce((sum, e) => sum + Number((e.data as { chars?: unknown } | undefined)?.chars ?? 0), 0)
        expect(list.length, `${t} 没有任何事件：读事件的形状不对`).toBeGreaterThan(0)
        if (job.state === 'completed') expect(chars, `${t} 的输出字数`).toBe(('进行中' + `答复 ${t}`).length)
        if (fails.has(t)) expect(chars, `${t} 的输出字数`).toBe('半句'.length)
      }
      expect(sessions.size, '每笔在自己的工作会话里').toBe(n)
    })
  }

  it('wait ids until:any：先结束的那笔带自己的结果，其余列为在跑', async () => {
    const b = await bridge()
    const gates = ['w0', 'w1', 'w2'].map(() => Promise.withResolvers<void>())
    ;['w0', 'w1', 'w2'].forEach((t, i) => b.on(t, hold(t, gates[i]!.promise)))
    const rs = await Promise.all(['w0', 'w1', 'w2'].map(t => b.submit(`s06-${t}`, t, C.NEW)))
    await vi.waitFor(() => expect(b.sends.filter(s => s.tag?.startsWith('w'))).toHaveLength(3))
    const waiting = b.call({ kind: 'wait', ids: rs.map(r => r.id), until: 'any', timeoutMs: 8000 })
    await sleep(100)
    gates[1]!.resolve()
    const out = await waiting
    expect(out.done.map((x: { id: string }) => x.id)).toEqual([rs[1]!.id])
    expect(out.done[0].result).toContain('答复 w1')
    expect(out.running.map((x: { id: string }) => x.id).sort()).toEqual([rs[0]!.id, rs[2]!.id].sort())
    gates[0]!.resolve(); gates[2]!.resolve()
    await b.settle(rs.map(r => r.id))
  })
})

function agentOf(b: Bridge, id: string) {
  const handle = (b.host.ctx.get('agents') as unknown as { get(id: unknown): unknown }).get(SessionId(id)) as
    { agent?: { steer(m: unknown): void; followup(m: unknown): void; whenIdle(): Promise<void> } } | undefined
  const agent = handle?.agent ?? (handle as unknown as { steer(m: unknown): void; followup(m: unknown): void; whenIdle(): Promise<void> })
  if (agent === undefined) throw new Error(`session ${id} is not loaded`)
  return agent
}

describe('S06-X2 用户在某个工作会话里插话', () => {
  it('那一笔做完之后用户才在那个会话里说话：T3 再往里交回 OWNER_JOINED，不发', async () => {
    const b = await bridge()
    const r = await b.submit('s06-o-later', 'o-later', C.NEW)
    await b.settle([r.id])
    const worker = b.sendsOf('o-later')[0]!.sessionId
    const agent = agentOf(b, worker)
    agent.followup(userMessage(`用户接着问 ${tag('o-later-user')}`))
    await vi.waitFor(() => expect(b.sendsOf('o-later-user')).toHaveLength(1))
    await agent.whenIdle()
    const again = await b.attempt({ kind: 'submit', requestId: 's06-o-later-2', text: `接着 ${tag('o-later-2')}`, sessionId: worker })
    expect(again.rejected, '用户接管过的会话统一回 OWNER_JOINED（裁定 5）').toBe(C.codes.owner)
    await sleep(300)
    expect(b.sendsOf('o-later-2')).toEqual([])
  })

  it('只结束那一笔（OWNER_JOINED），其余照常；之后 T3 往那个会话交被拒且不发', async () => {
    const b = await bridge()
    const tags = ['o0', 'o1', 'o2', 'o3']
    const gates = tags.map(() => Promise.withResolvers<void>())
    tags.forEach((t, i) => b.on(t, hold(t, gates[i]!.promise)))
    // o1 是多步任务：用户的插话在它的下一步边界进入这一轮。
    b.on('o1', steps('o1', 4, 80, () => b.sendsOf('o1').length))
    const rs = await Promise.all(tags.map(t => b.submit(`s06-${t}`, t, C.NEW)))
    await vi.waitFor(() => expect(tags.filter(t => b.sendsOf(t).length > 0)).toHaveLength(4))
    const victim = b.sendsOf('o1')[0]!.sessionId
    agentOf(b, victim).steer(userMessage(`用户自己插一句 ${tag('owner-says')}`))
    gates.forEach(g => g.resolve())
    const jobs = await b.settle(rs.map(r => r.id))
    expect(jobs[1], JSON.stringify(jobs[1])).toMatchObject({ state: 'failed', error: C.codes.owner })
    for (const i of [0, 2, 3]) {
      expect(jobs[i]!.state, tags[i]).toBe('completed')
      expect(jobs[i]!.result).toContain(`答复 ${tags[i]}`)
      expect(jobs[i]!.result).not.toContain('owner-says')
    }
    const before = b.sends.filter(s => s.sessionId === victim).length
    const again = await b.attempt({ kind: 'submit', requestId: 's06-o1-next', text: `接着 ${tag('o1-next')}`, sessionId: victim })
    expect(again.rejected, '用户接管过的会话统一回 OWNER_JOINED（裁定 5）').toBe(C.codes.owner)
    await sleep(300)
    expect(b.sends.filter(s => s.sessionId === victim && s.tag === 'o1-next')).toEqual([])
    expect(b.sends.filter(s => s.sessionId === victim).length).toBeGreaterThanOrEqual(before)
    // 别的笔仍可以接着做，new 也照常。
    const w0 = b.sendsOf('o0')[0]!.sessionId
    const next = await b.submit('s06-o0-next', 'o0-next', w0)
    const fresh = await b.submit('s06-o-fresh', 'o-fresh', C.NEW)
    const [n0, n1] = await b.settle([next.id, fresh.id])
    expect(n0?.state).toBe('completed')
    expect(n1?.state).toBe('completed')
    expect(b.sendsOf('o0-next')[0]!.sessionId).toBe(w0)
  })
})
