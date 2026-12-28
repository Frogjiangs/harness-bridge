/**
 * 0.2.22（真实使用中发现，12-16 18:22）：真活常常超过 10 分钟，两件被固定的时限砍掉。
 * 现在只要一直有进展就继续；太久没动静，或者总时间到顶，才停。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Runner, type Backend } from '../../../src/runner.ts'
import { JobStore } from '../../../src/store.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function run(work: (emit: (type: string, data: unknown, progress?: boolean) => void, signal: AbortSignal) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-long-')), db = new JobStore(join(dir, 'j.sqlite'))
  const backend: Backend = {
    acquire: async () => 's-1',
    run: async (_sid, _text, signal, emit) => {
      await work(emit, signal)
      return signal.aborted ? { stopReason: 'cancelled', text: '' } : { stopReason: 'end_turn', text: '做完了', sent: true }
    },
  }
  const runner = new Runner(db, 'sim:long', backend, { timeoutMs: 120, maxMs: 700, cancelMs: 200, simulation: true, session: 's-1' })
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) }, () => db.close(), () => (runner as unknown as { close?(): unknown }).close?.())
  const at = Date.now(), { id } = runner.submit('r-1', '一件长活')
  for (let i = 0; i < 200; i++) { const s = runner.status(id); if (/completed|failed|cancelled|uncertain/.test(s.state)) return { state: s.state, error: s.error, ms: Date.now() - at }; await sleep(10) }
  throw Error('never ended')
}
const until = async (signal: AbortSignal, ms: number, each: () => void) => { const end = Date.now() + ms; while (Date.now() < end && !signal.aborted) { each(); await sleep(30) } }

it('一直有进展：超过单段时限照样做完', async () => {
  const r = await run((emit, signal) => until(signal, 400, () => emit('progress', { phase: 'step' })))
  expect(r).toMatchObject({ state: 'completed' })
  expect(r.ms).toBeGreaterThan(350)
})

it('太久没动静：按时停', async () => {
  const r = await run((_emit, signal) => until(signal, 2000, () => {}))
  expect(r.error).toBe('TIMEOUT')
  expect(r.ms).toBeLessThan(600)
})

it('不算进展的事件不延长', async () => {
  const r = await run((emit, signal) => until(signal, 2000, () => emit('progress', { phase: 'blocked-request' }, false)))
  expect(r.error).toBe('TIMEOUT')
  expect(r.ms).toBeLessThan(600)
})

it('进展不断但总时间到顶：停', async () => {
  const r = await run((emit, signal) => until(signal, 5000, () => emit('progress', { phase: 'step' })))
  expect(r.error).toBe('TIMEOUT')
  expect(r.ms).toBeGreaterThan(600)
  expect(r.ms).toBeLessThan(1600)
})
