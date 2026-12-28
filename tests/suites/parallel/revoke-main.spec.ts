// 0.2.21 · 阻断二（0.2.20 第 13 轮 B-T3-1）：撤销记住本机 / 改成只能查看 / 换会话时，那份授权派进主会话、
// 正在跑的多步任务 1 秒内停下，不再有新的步骤，记待核实；按每笔任务自己的授权判断，不误伤仍有效的手动配对。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Runner, type Backend } from '../../../src/runner.ts'
import { JobStore } from '../../../src/store.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) try { await c() } catch { /* gone */ } })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** 一个多步主会话任务：每步前问一次 allowed（第二道），每步 60 ms，收到中止就停。 */
function multiStep(steps: string[], total = 8): Backend {
  return {
    async acquire(s) { return s! },
    async run(_s, text, signal, emit, allowed) {
      for (let i = 1; i <= total; i++) {
        if (signal.aborted) return { stopReason: 'cancelled', text: '' }
        if (allowed && !allowed()) return { stopReason: 'refusal', text: '', code: 'PAIR_REVOKED', sent: true }
        steps.push(`${text}#${i}`)
        emit('progress', { status: i === 1 ? 'started' : 'step' })
        await sleep(60)
      }
      return { stopReason: 'end_turn', text: 'done' }
    },
  }
}
function setup(backend: Backend) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-revoke-'))
  const store = new JobStore(join(dir, 'j.sqlite'))
  const runner = new Runner(store, 'live:M', backend, { maxActive: 1, simulation: false, session: 'M', releaseSlotOnUnconfirmed: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => runner.stop())
  return { store, runner }
}
async function until(fn: () => boolean, ms = 3000) {
  const end = Date.now() + ms
  while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await sleep(10) }
}

describe('B-T3-1 撤权后主会话在跑的任务', () => {
  it('记住本机的授权失效：同一调用里记待核实，之后不再有新步骤', async () => {
    const steps: string[] = []
    const { store, runner } = setup(multiStep(steps))
    let granted = true
    const r = runner.submit('rem-1', 'remembered', 'M', () => granted)
    await until(() => steps.length >= 2)
    granted = false // 面板撤销记住本机 / 改成只能查看 / 换会话：这份授权不再允许派活
    const t0 = Date.now()
    runner.interruptDenied('PAIR_REVOKED')
    expect(store.get('live:M', r.id)?.state, '同一调用里记待核实').toBe('uncertain')
    expect(store.get('live:M', r.id)?.error).toBe('PAIR_REVOKED')
    const at = steps.length
    await sleep(400)
    expect(steps.length, '撤权后不再有新的步骤').toBe(at)
    expect(Date.now() - t0).toBeLessThan(1000)
  })

  it('第二道：没走面板（只剩每步检查）时，下一步前也会停', async () => {
    const steps: string[] = []
    const { runner } = setup(multiStep(steps))
    let granted = true
    runner.submit('rem-2', 'remembered', 'M', () => granted)
    await until(() => steps.length >= 2)
    granted = false
    const at = steps.length
    await sleep(400)
    expect(steps.length - at, '最多正在跑的那一步').toBeLessThanOrEqual(0)
  })

  it('正在等线路、第一步还没发出的那一笔：同一调用里收回（记待核实）并中止，之后不发', async () => {
    const steps: string[] = []
    let aborted = false
    const { store, runner } = setup({
      async acquire(s) { return s! },
      async run(_s, text, signal, emit) {
        emit('wait', { state: 'waiting', reason: 'capacity', route: 'go', since: Date.now() }, false)
        await new Promise<void>(r => signal.addEventListener('abort', () => { aborted = true; r() }, { once: true }))
        if (!signal.aborted) steps.push(text)
        return { stopReason: 'cancelled', text: '' }
      },
    })
    let granted = true
    const r = runner.submit('rem-w', 'waiting', 'M', () => granted)
    await until(() => store.get('live:M', r.id)?.state === 'running')
    granted = false
    runner.interruptDenied('PAIR_REVOKED')
    expect(store.get('live:M', r.id)?.state).toBe('uncertain')
    await until(() => aborted, 1000)
    expect(steps).toEqual([])
  })

  it('还在排队、没出队的那一笔：直接撤回，NOT_SENT', async () => {
    const { store, runner } = setup({
      async acquire(s) { return s! }, busy: () => true,
      async run() { return { stopReason: 'end_turn', text: 'ok' } },
    })
    let granted = true
    const r = runner.submit('rem-q', 'queued', 'M', () => granted)
    granted = false
    runner.interruptDenied('PAIR_REVOKED')
    await until(() => store.get('live:M', r.id)?.state === 'cancelled', 1000)
    expect(store.get('live:M', r.id)?.error).toBe('NOT_SENT')
  })

  it('不误伤：仍然有效的手动配对派的任务照常跑完', async () => {
    const steps: string[] = []
    const { store, runner } = setup(multiStep(steps, 4))
    const r = runner.submit('man-1', 'manual', 'M', () => true)
    await until(() => steps.length >= 1)
    runner.interruptDenied('PAIR_REVOKED')
    await until(() => store.get('live:M', r.id)?.state === 'completed')
    expect(steps).toEqual(['manual#1', 'manual#2', 'manual#3', 'manual#4'])
  })
})
