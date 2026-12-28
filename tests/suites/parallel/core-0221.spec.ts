// 0.2.21 宿主核心 A5/A6/A7（T2-1、T2-2、T2-4）：执行时限从发出起算、等线路不算；忙等前先查接手；
// 停止一直没确认时，会话空闲后放回名额、结果仍待核实。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOLD_IDLE_MS, Runner, type Backend } from '../../../src/runner.ts'
import { JobStore } from '../../../src/store.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) try { await c() } catch { /* gone */ } })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(fn: () => boolean, ms = 5000) {
  const end = Date.now() + ms
  while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await sleep(10) }
}
function setup(backend: Backend, cfg: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-core21-'))
  const store = new JobStore(join(dir, 'j.sqlite'))
  const runner = new Runner(store, 'live:M', backend, { maxActive: 2, simulation: false, session: 'M', ...cfg } as never)
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => runner.stop())
  return { store, runner }
}

describe('A5 执行时限从真正发出起算，等线路的时间不算', () => {
  it('忙等约 150 ms 后发出、执行 250 ms，时限 300 ms：照常完成（不再被忙等吃掉）', async () => {
    const t0 = Date.now()
    const { store, runner } = setup({
      async acquire(s) { return s! },
      busy: () => Date.now() - t0 < 100,
      async run() { await sleep(250); return { stopReason: 'end_turn', text: 'ok' } },
    }, { timeoutMs: 300 })
    const r = runner.submit('a5-1', 'x', 'M')
    await until(() => ['completed', 'cancelled', 'uncertain', 'failed'].includes(store.get('live:M', r.id)?.state ?? ''))
    expect(store.get('live:M', r.id)?.state).toBe('completed')
  })

  it('等线路 300 ms、真正执行 150 ms，时限 300 ms：照常完成', async () => {
    const { store, runner } = setup({
      async acquire(s) { return s! },
      async run(_s, _t, _sig, emit) {
        emit('progress', { status: 'started' })
        emit('wait', { state: 'waiting', reason: 'capacity', route: 'go', since: Date.now() }, false)
        await sleep(300)
        emit('wait', { state: 'ended' }, false)
        await sleep(150)
        return { stopReason: 'end_turn', text: 'ok' }
      },
    }, { timeoutMs: 300 })
    const r = runner.submit('a5-2', 'x', 'M')
    await until(() => ['completed', 'cancelled', 'uncertain', 'failed'].includes(store.get('live:M', r.id)?.state ?? ''))
    expect(store.get('live:M', r.id)?.state).toBe('completed')
  })

  it('真正执行超时照样停：发出后跑满时限就 TIMEOUT', async () => {
    const { store, runner } = setup({
      async acquire(s) { return s! },
      async run(_s, _t, signal) {
        await new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true }))
        return { stopReason: 'cancelled', text: '' }
      },
    }, { timeoutMs: 200 })
    const r = runner.submit('a5-3', 'x', 'M')
    await until(() => ['completed', 'cancelled', 'uncertain', 'failed'].includes(store.get('live:M', r.id)?.state ?? ''))
    expect(store.get('live:M', r.id)?.error).toBe('TIMEOUT')
  })
})

describe('A6 忙等前先查是否已接手', () => {
  it('工作会话忙（用户在说话）：不等忙完，当场 OWNER_JOINED，不占名额', async () => {
    let checks = 0
    const { store, runner } = setup({
      async acquire(s) { return s! },
      busy: s => s === 't3-w',
      preflight: async () => (++checks >= 2 ? 'OWNER_JOINED' : undefined), // 进队时还没接手，忙起来时已接手
      async run() { return { stopReason: 'end_turn', text: 'ok' } },
    }, { timeoutMs: 10_000, workers: { slots: () => 1, maxQueued: 8 } })
    const t0 = Date.now()
    const r = runner.submit('a6-1', 'x', 't3-w')
    await until(() => store.get('live:M', r.id)?.state === 'cancelled', 3000)
    expect(store.get('live:M', r.id)?.error).toBe('OWNER_JOINED')
    expect(Date.now() - t0, '不等到时限').toBeLessThan(2000)
    expect(runner.workerCounts().running).toBe(0)
  })
})

describe('A7 停止一直没确认：会话空闲后放回名额，结果仍待核实', () => {
  it('DSH 不回 finished：会话空闲满 HOLD_IDLE_MS 后，下一笔能发出；前一笔仍是 uncertain', async () => {
    const runs: string[] = []
    let stuck = true
    const { store, runner } = setup({
      async acquire(s) { return s! },
      busy: () => false,
      async run(_s, text) {
        runs.push(text)
        if (text === 'stuck') await new Promise(() => {}) // 永不结束、也不理会中止
        return { stopReason: 'end_turn', text: 'ok' }
      },
    }, { timeoutMs: 60_000, cancelMs: 50, releaseSlotOnUnconfirmed: true, maxActive: 3, workers: { slots: () => 1, maxQueued: 8 } })
    const a = runner.submit('a7-1', 'stuck', 't3-a')
    await until(() => runs.includes('stuck'))
    runner.cancel(a.id)
    await until(() => store.get('live:M', a.id)?.state === 'uncertain')
    const b = runner.submit('a7-2', 'next', 't3-b')
    await sleep(300)
    expect(runs, '没空闲够之前不放').not.toContain('next')
    await until(() => runs.includes('next'), HOLD_IDLE_MS + 3000)
    await until(() => store.get('live:M', b.id)?.state === 'completed')
    expect(store.get('live:M', a.id)?.state, '前一笔仍待核实').toBe('uncertain')
    void stuck
  }, 15_000)
})

describe('A4 主会话任务的会话号登记时就落盘', () => {
  it('回执从提交起就带会话号；强退后另一个 Runner 读同一账本，前后一致；session_id 列的意思不变', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-core21-'))
    const file = join(dir, 'j.sqlite')
    const store = new JobStore(file)
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close())
    const busy: Backend = { async acquire(s) { return s! }, busy: () => true, async run() { return { stopReason: 'end_turn', text: 'ok' } } }
    const runner = new Runner(store, 'live:M', busy, { maxActive: 1, simulation: false, session: 'M', timeoutMs: 60_000 } as never)
    cleanups.push(() => runner.stop())
    const r = runner.submit('a4-1', 'x', 'M') as { id: string; sessionId?: string; state: string }
    expect(r.state).toBe('queued')
    expect(r.sessionId, '提交时的回执就带会话号').toBe('M')
    expect(store.get('live:M', r.id)?.sessionId, '已有列 session_id 仍只在开跑时写').toBeUndefined()
    // 强退：另一个账本连接、另一个 Runner 接手，先恢复。
    const store2 = new JobStore(file)
    cleanups.push(() => store2.close())
    const runner2 = new Runner(store2, 'live:M', busy, { maxActive: 1, simulation: false, session: 'M' } as never)
    cleanups.push(() => runner2.stop())
    expect((runner2.status(r.id) as { sessionId?: string }).sessionId).toBe('M')
  })
})

describe('A8 当场被拒的不消耗这个连接的轮次', () => {
  it('A 的一笔在开跑前被拒：A 的下一笔仍排在刚被服务过的 B 前面', async () => {
    const order: string[] = []
    let releaseB0!: () => void
    const gate = new Promise<void>(r => { releaseB0 = r })
    const { store, runner } = setup({
      async acquire(s) { return s! },
      async run(_s, text) { order.push(text); if (text === 'B0') await gate; return { stopReason: 'end_turn', text: 'ok' } },
    }, { timeoutMs: 60_000, maxActive: 3, workers: { slots: () => 1, maxQueued: 16 } })
    const b0 = runner.submit('b0', 'B0', 't3-b0', () => true, 'B')
    await until(() => order.includes('B0'))
    const a1 = runner.submit('a1', 'A1', 't3-a1', () => 'NOT_SENT', 'A')
    runner.submit('a2', 'A2', 't3-a2', () => true, 'A')
    runner.submit('b1', 'B1', 't3-b1', () => true, 'B')
    releaseB0()
    await until(() => order.length >= 3)
    expect(store.get('live:M', a1.id)?.state).toBe('cancelled')
    expect(order, 'A1 被拒没用掉 A 的轮次').toEqual(['B0', 'A2', 'B1'])
    void b0
  })
})

describe('工作会话标题先脱敏', () => {
  it('标题和任务正文用同一套遮蔽规则，原始令牌不进 DSH 标题也不进账本', async () => {
    const { workerTitle } = await import('../../../src/workers.ts')
    const { scrub } = await import('../../../src/store.ts')
    const raw = 'sk-abcdefghijklmnopqrstuvwxyz0123456789 修登录'
    const title = workerTitle(raw)
    expect(scrub(raw)).not.toContain('sk-abcdefghij')
    expect(title).not.toContain('sk-abcdefghij')
    expect(workerTitle('修好 登录页')).toBe('T3 · 修好 登录页')
  })
})
