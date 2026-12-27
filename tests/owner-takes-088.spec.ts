/**
 * 0.4.88 · 用户在工作会话里说过话后，读面板当场显示「已由你接手」且不计入可清理，
 * 不加载未打开的会话、重复读不变慢、写不进账本时面板照常打开并下次补写、不干扰正在跑的 T3 任务；
 * 补齐「已由你接手」不能交回提示与「规则」里的主会话共享上下文提示。
 */
import { createElement } from 'react'
import { DatabaseSync } from 'node:sqlite'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { BridgePanel, type BridgeView } from '../src/client/BridgePanel.tsx'
import { C, openBridge, tag, type Behavior, type Bridge } from './r6/audit/s06/kit.ts'
import { openAttackBridge, type AttackBridge } from './r6/audit/a21-send/kit.ts'
import { userMessage } from './r6/agent/live-fixture.ts'

vi.setConfig({ testTimeout: 60_000 })

const openBridges: Array<Bridge | AttackBridge> = []
const openDbs: DatabaseSync[] = []

afterEach(async () => {
  for (const conn of openDbs.splice(0)) {
    try { conn.exec('ROLLBACK') } catch { /* no active tx */ }
    try { conn.close() } catch { /* already closed */ }
  }
  await Promise.all(openBridges.splice(0).map(b => b.close()))
})

function untilAborted(signal: AbortSignal | undefined) {
  return new Promise<void>(resolve => {
    if (signal === undefined) return
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

function replyText(text: string, gate?: Promise<unknown>, head?: string, onStarted?: () => void): Behavior {
  return async function* (options) {
    onStarted?.()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    if (head) yield { type: 'text-delta', index: 0, text: head }
    if (gate) await Promise.race([gate, untilAborted(options.signal)])
    options.signal?.throwIfAborted()
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: (head ?? '') + text } }
    yield { type: 'usage', usage: { inputTokens: 90, outputTokens: 20 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function toolThenFinal(firstText: string, finalText: string, gate: Promise<unknown>, onStarted?: () => void): Behavior {
  let step = 0
  return async function* (options) {
    step++
    if (step === 1) {
      onStarted?.()
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: firstText }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: firstText } }
      await Promise.race([gate, untilAborted(options.signal)])
      options.signal?.throwIfAborted()
      const call = { type: 'tool-call', id: `call-${Math.random().toString(36).slice(2, 8)}`, name: 'no_such_tool', arguments: '{}' }
      yield { type: 'block-start', index: 1, blockType: 'tool-call' } as StreamChunk
      yield { type: 'block-end', index: 1, block: call } as unknown as StreamChunk
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } } as StreamChunk
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: finalText }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: finalText } }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function agentOf(b: Bridge, id: string) {
  const handle = (b.host.ctx.get('agents') as unknown as { get(id: unknown): unknown }).get(SessionId(id)) as
    { agent?: { steer(m: unknown): void; followup(m: unknown): void; whenIdle(): Promise<void> } } | undefined
  const agent = handle?.agent ?? (handle as unknown as { steer(m: unknown): void; followup(m: unknown): void; whenIdle(): Promise<void> })
  if (agent === undefined) throw new Error(`session ${id} is not loaded`)
  return agent
}

function renderPanelText(view: BridgeView) {
  const html = renderToStaticMarkup(createElement(BridgePanel, {
    view,
    send: async () => view,
    close: () => {},
    openSession: () => true,
  }))
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

async function readPanel(b: Bridge, sessionId: string) {
  const view = await b.installed.control(sessionId, { kind: 'read' }) as BridgeView
  return { view, text: renderPanelText(view) }
}

const TAKEOVER_NOTE = '你已在这里发过消息，T3 不会再往里派活。这个会话不能再交回 T3，要派新活让 T3 另开一个会话就行。'
const SHARED_CONTEXT_RULE = '主会话里 T3 和你看到的是同一份上下文，私事另开对话说。'

describe('0.4.88 · 用户在工作会话发话后面板即时接手', () => {
  it('场景 3（完成后用户聊天）与 2B/2C（单步 steer / 排队 followup）：不等 T3 续派，读面板当场显示「已由你接手」且不计可清理，在跑任务不受影响', async () => {
    const b = await openBridge({ parallel: { enabled: true, max: 4 } })
    openBridges.push(b)

    // ---- 场景 3：工作会话做完一笔活，用户进去说了一句，T3 未续派 ----
    b.on('ot-s3-init', replyText('首笔完成_S3'))
    b.on('ot-s3-owner', replyText('回复用户_S3'))

    const r3 = await b.submit('ot-s3-init', 'ot-s3-init', C.NEW)
    const [done3] = await b.settle([r3.id])
    expect(done3?.state).toBe('completed')
    const w3 = done3!.sessionId!

    // 用户说话前：可清理、显示 T3 工作会话
    const mainBefore3 = await readPanel(b, b.main)
    const workerBefore3 = await readPanel(b, w3)
    expect(mainBefore3.view.workers?.find(w => w.sessionId === w3)?.state).toBe('idle')
    expect(mainBefore3.text).toContain('清理已完成的会话')
    expect(workerBefore3.view.workerOf?.state).toBe('active')
    expect(workerBefore3.text).toContain('T3 工作会话')

    // 用户在 w3 发话并等本轮完成（T3 不续派）
    const ag3 = agentOf(b, w3)
    ag3.followup(userMessage(`用户接手聊天 ${tag('ot-s3-owner')}`))
    await vi.waitFor(() => expect(b.sendsOf('ot-s3-owner')).toHaveLength(1))
    await ag3.whenIdle()

    // 不等 T3 续派，读工作会话面板与主面板：当场翻成 owner，不再算可清理
    const workerAfter3 = await readPanel(b, w3)
    const mainAfter3 = await readPanel(b, b.main)
    expect(workerAfter3.view.workerOf?.state).toBe('owner')
    expect(workerAfter3.text).toContain('已由你接手')
    expect(workerAfter3.text).toContain(TAKEOVER_NOTE)
    expect(workerAfter3.text).not.toContain('T3 工作会话')
    expect(mainAfter3.view.workers?.find(w => w.sessionId === w3)?.state).toBe('owner')
    expect(mainAfter3.text).not.toContain('清理已完成的会话')
    expect(b.db.worker(`live:${b.main}`, w3)?.state).toBe('owner')

    // ---- 场景 2B：工作会话单步纯文本流式中用户 steer 插话，流式中读面板即显接手且不打断/不改任务结果 ----
    const s2bStarted = Promise.withResolvers<void>()
    const s2bGate = Promise.withResolvers<void>()
    const HEAD_2B = '单步前半_2B_'
    const TAIL_2B = '单步后半_2B'
    const SECRET_2B = '用户插话私密_2B'
    const REPLY_2B = '用户插话回复_2B'
    b.on('ot-2b-task', replyText(TAIL_2B, s2bGate.promise, HEAD_2B, () => s2bStarted.resolve()))
    b.on('ot-2b-owner', replyText(REPLY_2B))

    const r2b = await b.submit('ot-2b-task', 'ot-2b-task', C.NEW)
    await s2bStarted.promise
    const w2b = b.sendsOf('ot-2b-task')[0]!.sessionId

    agentOf(b, w2b).steer(userMessage(`${SECRET_2B} ${tag('ot-2b-owner')}`))

    // 在 T3 任务仍未结束时只读看一眼面板：应立即看出已接手，且不能让正在跑的 T3 任务停下来或改变结果
    const workerMid2b = await readPanel(b, w2b)
    const mainMid2b = await readPanel(b, b.main)
    expect(workerMid2b.view.workerOf?.state).toBe('owner')
    expect(mainMid2b.view.workers?.find(w => w.sessionId === w2b)?.state).toBe('owner')

    s2bGate.resolve()
    const [done2b] = await b.settle([r2b.id])
    await agentOf(b, w2b).whenIdle()

    expect(done2b?.state).toBe('completed')
    expect(done2b?.result).toBe(HEAD_2B + TAIL_2B)
    expect(done2b?.result).not.toContain(SECRET_2B)
    expect(done2b?.result).not.toContain(REPLY_2B)

    const workerAfter2b = await readPanel(b, w2b)
    const mainAfter2b = await readPanel(b, b.main)
    expect(workerAfter2b.view.workerOf?.state).toBe('owner')
    expect(workerAfter2b.text).toContain('已由你接手')
    expect(mainAfter2b.view.workers?.find(w => w.sessionId === w2b)?.state).toBe('owner')
    expect(mainAfter2b.text).not.toContain('清理已完成的会话')

    // ---- 场景 2C：工作会话在跑期间用户 followup 排队发话，不等 T3 续派即显接手且在跑任务照常完成 ----
    const s2cStarted = Promise.withResolvers<void>()
    const s2cGate = Promise.withResolvers<void>()
    const HEAD_2C = '排队前半_2C_'
    const TAIL_2C = '排队后半_2C'
    b.on('ot-2c-task', replyText(TAIL_2C, s2cGate.promise, HEAD_2C, () => s2cStarted.resolve()))
    b.on('ot-2c-owner', replyText('用户排队回复_2C'))

    const r2c = await b.submit('ot-2c-task', 'ot-2c-task', C.NEW)
    await s2cStarted.promise
    const w2c = b.sendsOf('ot-2c-task')[0]!.sessionId

    agentOf(b, w2c).followup(userMessage(`用户排队发话 ${tag('ot-2c-owner')}`))

    // 在跑期间读面板：不干扰原任务完成
    const workerMid2c = await readPanel(b, w2c)
    expect(workerMid2c.view.workerOf?.state).toBe('owner')

    s2cGate.resolve()
    const [done2c] = await b.settle([r2c.id])
    await agentOf(b, w2c).whenIdle()

    expect(done2c?.state).toBe('completed')
    expect(done2c?.result).toBe(HEAD_2C + TAIL_2C)

    const workerAfter2c = await readPanel(b, w2c)
    const mainAfter2c = await readPanel(b, b.main)
    expect(workerAfter2c.view.workerOf?.state).toBe('owner')
    expect(workerAfter2c.text).toContain('已由你接手')
    expect(mainAfter2c.view.workers?.find(w => w.sessionId === w2c)?.state).toBe('owner')
    expect(mainAfter2c.text).not.toContain('清理已完成的会话')
  })

  it('正在跑的正常 T3 多步任务（用户没插话）：反复读面板既不误标接手，也不中断或改变任务结果', async () => {
    const b = await openBridge({ parallel: { enabled: true, max: 4 } })
    openBridges.push(b)

    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    b.on('ot-run-ok', toolThenFinal('第一步输出', '最终正确结果_RUN_OK', gate.promise, () => started.resolve()))
    b.on('ot-run-next', replyText('续派成功_RUN_NEXT'))

    const r1 = await b.submit('ot-run-ok', 'ot-run-ok', C.NEW)
    await started.promise
    const w = b.sendsOf('ot-run-ok')[0]!.sessionId

    // 反复读取工作会话面板与主面板
    for (let i = 0; i < 3; i++) {
      const wp = await readPanel(b, w)
      const mp = await readPanel(b, b.main)
      expect(wp.view.workerOf?.state).toBe('active')
      expect(mp.view.workers?.find(row => row.sessionId === w)?.state).toBe('running')
    }

    gate.resolve()
    const [done1] = await b.settle([r1.id])
    expect(done1?.state).toBe('completed')
    expect(done1?.result).toBe('第一步输出最终正确结果_RUN_OK')

    // 完成后仍归 T3，主面板可清理且 T3 续派照常成功
    const mainIdle = await readPanel(b, b.main)
    expect(mainIdle.view.workers?.find(row => row.sessionId === w)?.state).toBe('idle')
    expect(mainIdle.text).toContain('清理已完成的会话')

    const r2 = await b.submit('ot-run-next', 'ot-run-next', w)
    const [done2] = await b.settle([r2.id])
    expect(done2?.state).toBe('completed')
    expect(done2?.result).toBe('续派成功_RUN_NEXT')
  })

  it('不加载未打开的工作会话，且已加载会话无新事件时重复读面板不反复全量读历史', async () => {
    const b = await openAttackBridge({ parallel: { enabled: true, max: 4 } })
    openBridges.push(b)

    b.on('ot-perf-1', replyText('完成1'))
    b.on('ot-perf-2', replyText('完成2'))
    b.on('ot-perf-owner', replyText('用户回复'))

    const r1 = await b.submit('ot-perf-1', 'ot-perf-1', C.NEW)
    const r2 = await b.submit('ot-perf-2', 'ot-perf-2', C.NEW)
    await b.settle([r1.id, r2.id])
    const wLoaded = b.sendsOf('ot-perf-1')[0]!.sessionId
    const wUnloaded = b.sendsOf('ot-perf-2')[0]!.sessionId

    // 卸载 wUnloaded，并监视 sessionController.resolveAgent 不得被读面板触发
    await b.unloadSessionPreservingLog(wUnloaded)
    const sc = b.host.ctx.get('sessionController') as unknown as { resolveAgent: (id: unknown) => Promise<unknown> }
    const resolveSpy = vi.spyOn(sc, 'resolveAgent')

    // 监视已加载会话 wLoaded 的 readEvents 次数
    const agLoaded = b.agentOf(wLoaded)
    const origRead = agLoaded.session.readEvents.bind(agLoaded.session)
    let readCalls = 0
    agLoaded.session.readEvents = async (...args: Parameters<typeof origRead>) => {
      readCalls++
      return origRead(...args)
    }

    // 首次读主面板（缓存当前干净 seq），随后连续再读 5 次：不应反复扫描历史，也绝不加载未打开的会话
    await b.panel.read(b.main)
    const afterFirst = readCalls
    for (let i = 0; i < 5; i++) await b.panel.read(b.main)

    expect(resolveSpy).not.toHaveBeenCalled()
    expect(readCalls).toBe(afterFirst)
    expect(afterFirst).toBeLessThanOrEqual(1)

    // 用户现在在已加载的 wLoaded 里发话 -> 下一次读面板立刻感知并标记 owner
    await b.owner.say(wLoaded, `用户发话 ${tag('ot-perf-owner')}`)
    const viewAfter = await b.panel.read(b.main) as BridgeView
    expect(viewAfter.workers?.find(w => w.sessionId === wLoaded)?.state).toBe('owner')
    expect(resolveSpy).not.toHaveBeenCalled()
  })

  it('账本写不进去时不拦住面板打开（仍显示已由你接手且不计可清理），锁释放后下次读面板补写入账本', async () => {
    const b = await openBridge({ parallel: { enabled: true, max: 4 } })
    openBridges.push(b)

    b.on('ot-lock-init', replyText('首笔完成_LOCK'))
    b.on('ot-lock-owner', replyText('用户接手_LOCK'))

    const r = await b.submit('ot-lock-init', 'ot-lock-init', C.NEW)
    const [done] = await b.settle([r.id])
    const w = done!.sessionId!

    const ag = agentOf(b, w)
    ag.followup(userMessage(`用户说话 ${tag('ot-lock-owner')}`))
    await vi.waitFor(() => expect(b.sendsOf('ot-lock-owner')).toHaveLength(1))
    await ag.whenIdle()

    // 用另一个真实 SQLite 连接占住写锁（WAL 下读照常成功，写立即遇 SQLITE_BUSY）
    const blocker = new DatabaseSync(b.file)
    openDbs.push(blocker)
    blocker.exec('BEGIN IMMEDIATE')

    const t0 = Date.now()
    const workerViewWhileLocked = await readPanel(b, w)
    const mainViewWhileLocked = await readPanel(b, b.main)
    const elapsed = Date.now() - t0

    // 写不进账本时：面板正常打开、不卡 5 秒 busy_timeout、当场显示已由你接手、不算可清理
    expect(elapsed).toBeLessThan(2500)
    expect(workerViewWhileLocked.view.workerOf?.state).toBe('owner')
    expect(workerViewWhileLocked.text).toContain('已由你接手')
    expect(mainViewWhileLocked.view.workers?.find(row => row.sessionId === w)?.state).toBe('owner')
    expect(mainViewWhileLocked.text).not.toContain('清理已完成的会话')

    // 确认此时账本文件里确实还没写进去（仍是 active）
    const persistedBefore = blocker.prepare('SELECT state FROM bridge_workers WHERE scope = ? AND session_id = ?').get(`live:${b.main}`, w) as { state: string } | undefined
    expect(persistedBefore?.state).toBe('active')

    // 释放写锁后，再读一次面板 -> 补写入账本，重启后仍保持 owner
    blocker.exec('ROLLBACK')
    blocker.close()
    openDbs.splice(openDbs.indexOf(blocker), 1)

    await readPanel(b, b.main)
    expect(b.db.worker(`live:${b.main}`, w)?.state).toBe('owner')

    await b.restart()
    const afterRestart = await readPanel(b, w)
    expect(afterRestart.view.workerOf?.state).toBe('owner')
    expect(afterRestart.text).toContain('已由你接手')
  })

  it('面板文案：「已由你接手」说明不能交回 T3 且让另开会话；「规则」在记住本机与手动配对下都有主会话共享上下文提醒', () => {
    const base: BridgeView = {
      sessionId: 'main-088',
      simulation: false,
      available: true,
      busy: false,
      model: 'flash-1214',
      provider: 'smart-flash-live',
      enabled: true,
      alias: 'dev-088',
      connected: true,
      allowSend: true,
      jobs: [],
    }

    const rememberedText = renderPanelText({ ...base, remembered: true })
    const manualText = renderPanelText({ ...base, remembered: false })
    expect(rememberedText.split(SHARED_CONTEXT_RULE).length - 1).toBe(1)
    expect(manualText.split(SHARED_CONTEXT_RULE).length - 1).toBe(1)

    const ownerWorkerView: BridgeView = {
      ...base,
      sessionId: 'worker-088',
      enabled: false,
      connected: false,
      allowSend: false,
      workerOf: { mainSessionId: 'main-088', mainTitle: '日常工作', state: 'owner' },
    }
    const ownerWorkerHtml = renderToStaticMarkup(createElement(BridgePanel, {
      view: ownerWorkerView, send: async () => ownerWorkerView, close: () => {}, openSession: () => true,
    }))
    const ownerWorkerText = renderPanelText(ownerWorkerView)
    expect(ownerWorkerText).toContain('已由你接手')
    expect(ownerWorkerText).toContain(TAKEOVER_NOTE)
    expect(ownerWorkerHtml).not.toMatch(/<button[^>]*>[^<]*(?:交回|归还)/)

    const activeWorkerText = renderPanelText({
      ...base,
      sessionId: 'worker-088-active',
      enabled: false,
      connected: false,
      allowSend: false,
      workerOf: { mainSessionId: 'main-088', mainTitle: '日常工作', state: 'active' },
    })
    expect(activeWorkerText).toContain('T3 工作会话')
    expect(activeWorkerText).toContain('你在这里发消息后，会话归你使用，T3 不再派入。')
    expect(activeWorkerText).not.toContain('不能再交回 T3')
  })
})
