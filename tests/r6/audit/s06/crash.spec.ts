// S06-K · 崩溃点。在「建会话前 / 后、登记工作会话前 / 后、写 running 前 / 后（= 派发前）、发出后」各让桥当场消失，
// 再在同一账本文件上重启。要求：发出过的绝不记成 NOT_SENT；排着没发的记 NOT_SENT；崩溃那笔的工作会话待核实只暂停它自己，
// 另一个工作会话和主会话照常接活；重启后认得自己建过（且已登记）的工作会话，没登记上的会话不认领、不往里发。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { C, hold, openBridge, sleep, tag, type Behavior, type Bridge } from './kit.ts'

vi.setConfig({ testTimeout: 40_000 })
const open: Bridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())) })

class Gone extends Error { constructor() { super('S06_PROCESS_GONE') } }

/** 包住当前账本实例上名字匹配的方法：调用前 / 后触发崩溃。只对这一个实例有效，重启后的新实例不受影响。 */
function trap(b: Bridge, pattern: RegExp, phase: 'before' | 'after', when: () => boolean) {
  const db = b.db as unknown as Record<string, unknown>
  const names = new Set<string>()
  for (let proto = Object.getPrototypeOf(db); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) if (pattern.test(name) && typeof db[name] === 'function') names.add(name)
  }
  for (const name of names) {
    const original = db[name] as (...args: unknown[]) => unknown
    db[name] = function (this: unknown, ...args: unknown[]) {
      if (phase === 'before' && when()) { b.crashNow(); throw new Gone() }
      const out = original.apply(this, args)
      if (phase === 'after' && when()) { b.crashNow(); throw new Gone() }
      return out
    }
  }
  return [...names]
}

/** registered：崩溃前工作会话已登记进账本（重启后归桥）；false：建了但没登记（重启后不归桥，不认领）。 */
type Point = { name: string; registered?: boolean; arm: (b: Bridge, armed: () => boolean) => void }
const points: Point[] = [
  { name: '建会话前', arm: (b, armed) => b.setOnCreate(phase => { if (phase === 'before' && armed()) { b.crashNow(); throw new Gone() } }) },
  { name: '建会话后、登记前', arm: (b, armed) => b.setOnCreate(phase => { if (phase === 'after' && armed()) { b.crashNow(); throw new Gone() } }) },
  { name: '登记工作会话前', arm: (b, armed) => { expect(trap(b, /^(add|put|insert|register|record)Worker$/i, 'before', armed), '账本里登记工作会话的方法（CONTRACT §4 bridge_workers；P01 草稿名 addWorker）').not.toEqual([]) } },
  { name: '登记工作会话后', registered: true, arm: (b, armed) => { expect(trap(b, /^(add|put|insert|register|record)Worker$/i, 'after', armed)).not.toEqual([]) } },
  { name: '写 running 前', registered: true, arm: (b, armed) => { trap(b, /^start$/, 'before', armed) } },
  { name: '写 running 后、派发前', registered: true, arm: (b, armed) => { trap(b, /^start$/, 'after', armed) } },
  { name: '发出后', registered: true, arm: (b, armed) => {
    const behavior: Behavior = async function* (options, sent) { if (armed()) b.crashNow(); yield* hold('k-target', new Promise(() => {}))(options, sent) }
    b.on('k-target', behavior)
  } },
]

describe('S06-K 崩溃点：重启后不说谎、不卡住别的会话', () => {
  for (const point of points) {
    it(point.name, async () => {
      const b = await openBridge({ parallel: { enabled: true, max: 4 } })
      open.push(b)
      // 先有一个在跑的工作会话 A（崩溃时它也在途），和一个已经做完的工作会话 B（重启后要能接着用）。
      const gateA = Promise.withResolvers<void>()
      b.on('k-a', hold('k-a', gateA.promise))
      const doneB = await b.submit('s06-k-b', 'k-b', C.NEW)
      await b.settle([doneB.id])
      const workerB = (await b.status(doneB.id)).sessionId!
      const a = await b.submit('s06-k-a', 'k-a', C.NEW)
      await vi.waitFor(() => expect(b.sendsOf('k-a')).toHaveLength(1))
      const workerA = b.sendsOf('k-a')[0]!.sessionId
      const createdBefore = new Set(b.created())

      let armed = true
      point.arm(b, () => { if (!armed || b.dead) return false; armed = false; return true })
      const target = await b.attempt({ kind: 'submit', requestId: 's06-k-target', text: `做 ${tag('k-target')}`, sessionId: C.NEW })
      // 等崩溃发生（或确认这个点在本实现里根本走不到）。
      await vi.waitFor(() => expect(b.dead).toBe(true), { timeout: 5000 }).catch(() => undefined)
      const crashed = b.dead
      await b.restartAfterCrash()
      gateA.resolve()

      const rows = new Map(b.journal().map(j => [j.requestId, j]))
      const t = rows.get('s06-k-target')
      const sentTarget = b.sendsOf('k-target').length > 0
      if (t) {
        if (sentTarget) expect(t.error, '发出过却记成没发出').not.toBe(C.codes.notSent)
        expect(['queued', 'running', 'cancelling'], '重启后不许还在途').not.toContain(t.state)
        if (!sentTarget) expect(t.state === 'cancelled' && t.error === C.codes.notSent || t.state === 'failed' && t.error === C.codes.unavailable || t.state === 'uncertain',
          `没发出：${t.state}/${t.error}`).toBe(true)
      } else {
        expect(target.rejected, '受理失败就不该留下记录，也不该发出').toBeDefined()
        expect(sentTarget).toBe(false)
      }
      // A 在途时崩溃：待核实，只暂停 A。
      expect(rows.get('s06-k-a')?.state).toBe('uncertain')
      const intoA = await b.attempt({ kind: 'submit', requestId: 's06-k-a2', text: `接着 ${tag('k-a2')}`, sessionId: workerA })
      expect(intoA.rejected).toBe(C.codes.reconcile)
      // B：重启后认得，能接着做；new 和主会话照常。
      const intoB = await b.submit('s06-k-b2', 'k-b2', workerB)
      const fresh = await b.submit('s06-k-fresh', 'k-fresh', C.NEW)
      const mainJob = await b.submit('s06-k-main', 'k-main')
      const [jb, jf, jm] = await b.settle([intoB.id, fresh.id, mainJob.id])
      expect(jb?.state, JSON.stringify(jb)).toBe('completed')
      expect(jf?.state, JSON.stringify(jf)).toBe('completed')
      expect(jm?.state, JSON.stringify(jm)).toBe('completed')
      expect(b.sendsOf('k-b2')[0]?.sessionId).toBe(workerB)
      // 崩溃中途建出来的会话：没登记上的不认领、不往里发（BOUND_SESSION_ONLY）；登记过的归桥——
      // 那一笔待核实就只暂停它（SESSION_MUST_RECONCILE），没发出就照常接着做。
      const midCrash = b.created().filter(id => !createdBefore.has(id) && id !== b.sendsOf('k-fresh')[0]?.sessionId)
      for (const id of midCrash) {
        const out = await b.attempt({ kind: 'submit', requestId: `s06-k-mid-${id.slice(-6)}`, text: `x ${tag(`k-mid-${id.slice(-6)}`)}`, sessionId: id })
        if (!point.registered) {
          expect(out.rejected, `没登记上的 ${id}`).toBe(C.codes.bound)
          expect(b.sendsOf(`k-mid-${id.slice(-6)}`)).toEqual([])
        } else if (t?.state === 'uncertain') {
          expect(out.rejected, `登记过、那一笔待核实的 ${id}`).toBe(C.codes.reconcile)
        } else {
          expect(out.rejected, `登记过、没发出的 ${id}`).toBeUndefined()
          const [mid] = await b.settle([out.id])
          expect(mid?.state, JSON.stringify(mid)).toBe('completed')
          expect(b.sendsOf(`k-mid-${id.slice(-6)}`)[0]?.sessionId).toBe(id)
        }
      }
      expect(b.sendsOf('k-a2')).toEqual([])
      expect(crashed, `崩溃点「${point.name}」没有被走到：请核对实现的调用路径后改 arm()`).toBe(true)
      await sleep(50)
    })
  }
})
