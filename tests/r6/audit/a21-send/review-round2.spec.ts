/**
 * 0.2.21 定稿评审挑出的几处（多席独立提到），修好后收作回归：
 * Q1 闲置自动归档不能收走用户正在用的工作会话；Q2 临时配对到期不能误停记住本机派的任务；
 * Q3 DSH 自己在长任务里写的提醒不算用户说话；Q4 名额放回以后，迟到的收尾不能把别人的会话锁删掉。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { HOLD_IDLE_MS, Runner, type Backend } from '../../../../src/runner.ts'
import { JobStore } from '../../../../src/store.ts'
import { C, openAttackBridge, sleep, tag, writeToolSteps, type AttackBridge } from './kit.ts'

vi.setConfig({ testTimeout: 60_000 })
const realNow = Date.now.bind(Date)
let offset = 0
vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
const MIN = 60_000
const open: AttackBridge[] = []
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  await Promise.all(open.splice(0).map(b => b.close())); offset = 0
  for (const c of cleanups.splice(0).reverse()) try { await c() } catch { /* gone */ }
})
async function bridge(opts: Record<string, unknown> = {}) { const b = await openAttackBridge(opts as never); open.push(b); return b }
async function openWorker(b: AttackBridge, p: string) {
  const r = await b.submit(`${p}-init`, `${p}-init`, C.NEW)
  await b.settle([r.id])
  return b.sendsOf(`${p}-init`)[0]!.sessionId
}

describe('Q1 闲置 30 分钟自动归档', () => {
  it('用户在工作会话里接着聊、T3 没再来过：不归档，记成用户的；没人用过的照常归档', async () => {
    const b = await bridge({ workspaceRegistry: true })
    const mine = await openWorker(b, 'q1a'), idle = await openWorker(b, 'q1b')
    await b.owner.say(mine, `用户接着聊 ${tag('q1-owner')}`)
    offset = 31 * MIN
    await b.panel.read()
    await sleep(400)
    await b.panel.read()
    const archived = b.archivedIds.map(String)
    expect(archived).toContain(idle)
    expect(archived, '用户正在用的会话被自动归档了').not.toContain(mine)
    const again = await b.attempt({ kind: 'submit', requestId: 'q1-2', text: `再派 ${tag('q1-x')}`, sessionId: mine })
    expect(again.rejected).toBe(C.codes.owner)
  })
})

describe('Q2 临时配对和记住本机同时在', () => {
  it('临时配对闲置到期：记住本机派的工作会话任务照常跑完', async () => {
    const b = await bridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: 15 })
    const link = await b.pairManualAlso(b.main, true)
    const seed = await b.callManual(link, { kind: 'submit', requestId: 'q2-seed', text: `seed ${tag('q2-seed')}` }) as { id: string }
    await b.settle([seed.id])
    await b.panel.remember({ allowSend: true })
    const rem = b.newRememberedClient()
    b.on('q2-work', writeToolSteps('q2-work', 24, 50, () => b.sendsOf('q2-work').length))
    const r = await rem.handle({ kind: 'submit', requestId: 'q2-1', text: `run ${tag('q2-work')}`, sessionId: C.NEW }) as { id: string }
    await vi.waitFor(() => expect(b.sendsOf('q2-work').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    offset = 6 * MIN
    expect((await b.attemptManual(link, { kind: 'list' })).rejected).toBeDefined()
    await b.settle([r.id], 20_000)
    expect(b.journal().find(j => j.id === r.id)?.state, '临时配对到期把记住本机的任务也停了').toBe('completed')
  })
})

describe('Q3 DSH 自己写进会话的消息', () => {
  for (const kind of ['todo-reminder', 'ptc-mode', 'session-auto-resume']) it(`${kind}：不算用户接手，T3 能接着派`, async () => {
    const b = await bridge()
    const w = await openWorker(b, `q3-${kind}`)
    await b.agentOf(w).session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '系统提醒' }], source: { kind } as never }) as never, { surfaceOp: 'append' } as never)
    const r = await b.attempt({ kind: 'submit', requestId: `q3-${kind}`, text: `接着派 ${tag('q3-' + kind)}`, sessionId: w })
    expect(r.rejected).toBeUndefined()
    await b.settle([r.id])
    expect(b.sendsOf('q3-' + kind).length).toBeGreaterThanOrEqual(1)
  })
  for (const kind of ['user-approval', 'goal', 'schedule', 'im', 'webhook']) it(`${kind}：来自人或别的自动化，照样算接手，0 发送`, async () => {
    const b = await bridge()
    const w = await openWorker(b, `q4-${kind}`)
    await b.agentOf(w).session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '别处来的话' }], source: { kind } as never }) as never, { surfaceOp: 'append' } as never)
    const r = await b.attempt({ kind: 'submit', requestId: `q4-${kind}`, text: `应拒 ${tag('q4-' + kind)}`, sessionId: w })
    if (r.rejected === undefined) await b.settle([r.id])
    expect(b.sendsOf('q4-' + kind)).toEqual([])
  })
})

describe('Q4 停止没确认、名额放回之后', () => {
  it('旧任务迟到的收尾不删别人的会话锁：同一会话不会同时跑两笔', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-q4-')), store = new JobStore(join(dir, 'j.sqlite'))
    const release = Promise.withResolvers<void>()
    let on = 0, peak = 0
    const backend: Backend = {
      async acquire(s) { return s! }, busy: () => false,
      async run(_s, text) {
        if (text === 'stuck') { await release.promise; return { stopReason: 'end_turn', text: 'late' } }
        on++; peak = Math.max(peak, on); await sleep(text === 'j2' ? 900 : 100); on--
        return { stopReason: 'end_turn', text: 'ok' }
      },
    }
    const runner = new Runner(store, 'live:M', backend, { maxActive: 3, simulation: false, session: 'M', timeoutMs: 60_000, cancelMs: 50,
      releaseSlotOnUnconfirmed: true, workers: { slots: () => 2, maxQueued: 8 } } as never)
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => runner.stop())
    const until = async (fn: () => boolean, ms = 8000) => { const end = realNow() + ms; while (!fn()) { if (realNow() > end) throw Error('timeout'); await sleep(10) } }
    const state = (id: string) => store.get('live:M', id)?.state
    const j1 = runner.submit('q4-1', 'stuck', 't3-s')
    await until(() => state(j1.id) === 'running')
    runner.cancel(j1.id)
    await until(() => state(j1.id) === 'uncertain')
    await sleep(HOLD_IDLE_MS + 900)
    runner.acknowledge(j1.id)
    const j2 = runner.submit('q4-2', 'j2', 't3-s'), j3 = runner.submit('q4-3', 'j3', 't3-s')
    await until(() => on === 1)
    release.resolve()
    await until(() => state(j2.id) === 'completed' && state(j3.id) === 'completed')
    expect(peak).toBe(1)
  })
})
