/**
 * 0.4.88 · 长答案上限提升（16,000 → 32,000 字）、截断提示三要素、全链路字节/帧上限与新旧兼容回归考题。
 */
import { randomUUID } from 'node:crypto'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { REMEMBERED_TIPS } from '../src/health-report.ts'
import { BATCH_RESULT_BYTES, jobs, type JobsOptions } from '../src/job-api.ts'
import { createServer } from '../src/mcp.ts'
import { Runner, type Backend } from '../src/runner.ts'
import {
  MAX_ANSWER_CHARS,
  MAX_SCAN_CHARS,
  appendMaxTokensNotice,
  publicAnswer,
  truncatedReasonOf,
  truncatedReasonsOf,
} from '../src/safe-event.ts'
import { JobStore } from '../src/store.ts'
import { openBridge, tag, usageOf, type Behavior } from './r6/audit/s06/kit.ts'

const LEGACY_16K_NOTICE =
  '\n\n…（输出已截断：超过 16,000 字回传上限，完整回答保留在对应 DSH 会话中，可到 DSH 打开该会话查看全文）'
const LEGACY_MAX_TOKENS_NOTICE =
  '\n\n…（输出已截断：模型达到单轮长度上限，可带同一 sessionId 续问获取后续内容）'
const LEGACY_16K_DUAL_NOTICE =
  '\n\n…（输出已截断：模型达到单轮长度上限，且超过 16,000 字回传上限；可到 DSH 会话查看已生成部分，并带同一 sessionId 续问获取后续内容）'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

const tick = (ms = 20) => new Promise<void>(resolve => setTimeout(resolve, ms))

function rawTextOf(reply: CallToolResult): string {
  const block = reply.content[0]
  if (block?.type === 'text') return block.text
  return JSON.stringify(reply.content)
}

function makeSizedText(head: string, mid: string, tail: string, totalChars: number, midAt = Math.floor(totalChars * 0.6)): string {
  const unit = '审计条目：核对桥接状态与账本记录无异常。'
  const beforeMid = Math.max(0, midAt - head.length)
  const pad1 = unit.repeat(Math.ceil(beforeMid / unit.length)).slice(0, beforeMid)
  const rest = Math.max(0, totalChars - head.length - pad1.length - mid.length - tail.length)
  const pad2 = unit.repeat(Math.ceil(rest / unit.length)).slice(0, rest)
  return `${head}${pad1}${mid}${pad2}${tail}`
}

function answerBehavior(t: string, finalText: string): Behavior {
  return async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: finalText }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: finalText } } as StreamChunk
    yield { type: 'usage', usage: usageOf(t) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function runnerKit(cfg: { maxActive?: number; maxQueued?: number } = {}) {
  const db = new JobStore(':memory:')
  cleanups.push(() => db.close())
  type Turn = {
    session: string
    finish: (out: { stopReason: string; text: string; sent?: boolean }) => void
  }
  const turns: Turn[] = []
  let seq = 0
  const backend: Backend = {
    acquire: async sid => sid ?? `ws-${++seq}`,
    run: session => new Promise(resolve => {
      turns.push({ session, finish: resolve })
    }),
  }
  const runner = new Runner(db, 'live:main', backend, {
    maxActive: cfg.maxActive ?? 8,
    maxQueued: cfg.maxQueued ?? 64,
    simulation: false,
    session: 'main',
  })
  cleanups.push(() => runner.stop())
  return { db, runner, turns }
}

describe('0.4.88 · 长答案上限与全链路实测（真实全栈）', () => {
  it('3 万字与 32,000 字边界答案完整取回不截断，面板与事件不泄正文、管道不断线；超 32,000 字和 22 万字报清三要素', async () => {
    expect(MAX_ANSWER_CHARS).toBe(32_000)

    const bridge = await openBridge({ parallel: { enabled: true, max: 4 }, flashTotal: 6 })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const server = createServer(command => bridge.call(command), true, { remembered: REMEMBERED_TIPS })
    const client = new Client({ name: 't3-answer-length', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
    cleanups.push(async () => {
      await client.close().catch(() => {})
      await server.close().catch(() => {})
      await bridge.close().catch(() => {})
    })
    await Promise.all([server.connect(b), client.connect(a)])

    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args }, { timeout: 20_000 }) as CallToolResult
      return { isError: reply.isError === true, raw: rawTextOf(reply), data: JSON.parse(rawTextOf(reply)) }
    }

    const text30k = makeSizedText('【三万字头部】', '【第17000字中段】', '【三万字尾部】', 30_000)
    const text32k = makeSizedText('【三万二头部】', '【中段标记】', '【三万二尾部】', 32_000)
    const text45k = makeSizedText('【四万五头部】', '【中段标记】', '【四万五尾部】', 45_000)
    const text220k = makeSizedText('【22万字头部】', '【11万字中段】', '【22万字尾部】', 220_000)
    expect(text30k.length).toBe(30_000)
    expect(text32k.length).toBe(32_000)
    expect(text45k.length).toBe(45_000)
    expect(text220k.length).toBe(220_000)
    expect(text220k.length).toBeGreaterThan(MAX_SCAN_CHARS)

    bridge.on('ans-30k', answerBehavior('ans-30k', text30k))
    bridge.on('ans-32k', answerBehavior('ans-32k', text32k))
    bridge.on('ans-45k', answerBehavior('ans-45k', text45k))
    bridge.on('ans-220k', answerBehavior('ans-220k', text220k))

    // 1. 30,000 字中文答案完整取回
    const sub30 = await call('bridge_submit', { requestId: randomUUID(), text: `输出三万字报告 ${tag('ans-30k')}`, sessionId: 'new' })
    expect(sub30.isError).toBe(false)
    const w30 = await call('bridge_wait', { id: sub30.data.id, until: 'terminal', timeoutMs: 8_000 })
    expect(w30.isError).toBe(false)
    expect(w30.data.job.state).toBe('completed')
    expect(w30.data.job.result).toBe(text30k)
    expect(w30.data.job.truncated).toBeUndefined()
    expect(w30.data.job.truncatedReason).toBeUndefined()
    expect(w30.data.job.fullResultHint).toBeUndefined()

    const st30 = await call('bridge_status', { id: sub30.data.id })
    expect(st30.isError).toBe(false)
    expect(st30.data.result).toBe(text30k)

    // 2. 32,000 字满上限中文答案（约 96 KiB UTF-8）经真实 SQLite + 真实 local-link 完整取回
    const sub32 = await call('bridge_submit', { requestId: randomUUID(), text: `输出满上限报告 ${tag('ans-32k')}`, sessionId: 'new' })
    const w32 = await call('bridge_wait', { id: sub32.data.id, until: 'terminal', timeoutMs: 8_000 })
    expect(w32.isError).toBe(false)
    expect(w32.data.job.state).toBe('completed')
    expect(w32.data.job.result).toBe(text32k)
    expect(w32.data.job.truncated).toBeUndefined()

    // 面板与事件明细不带正文，且管道在收完 96 KiB 后保持正常连接
    const ev32 = await call('bridge_events', { id: sub32.data.id, after: 0, limit: 50 })
    expect(ev32.isError).toBe(false)
    expect(ev32.raw).not.toContain('【三万二头部】')
    expect(ev32.raw).not.toContain('【三万二尾部】')
    const panel = await bridge.control({ kind: 'read' })
    expect(JSON.stringify(panel)).not.toContain('【三万二头部】')
    expect(JSON.stringify(panel)).not.toContain('【三万字头部】')
    const health = await call('bridge_health', {})
    expect(health.isError).toBe(false)
    expect(health.data.ready).toBe(true)

    // 3. 45,000 字与 220,000 字触发截断：写清原文约多少字、这里给了多少字、剩下的怎么拿，且 fullResultHint 对上
    for (const [label, tagName, expectedOrig] of [
      ['45k', 'ans-45k', '45,000'],
      ['220k', 'ans-220k', '220,000'],
    ] as const) {
      const sub = await call('bridge_submit', { requestId: randomUUID(), text: `超长报告 ${label} ${tag(tagName)}`, sessionId: 'new' })
      const waited = await call('bridge_wait', { id: sub.data.id, until: 'terminal', timeoutMs: 8_000 })
      expect(waited.isError, label).toBe(false)
      const job = waited.data.job as {
        state: string; result: string; truncated?: boolean; truncatedReason?: string; fullResultHint?: string
      }
      expect(job.state, label).toBe('completed')
      expect(job.result.length, label).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
      expect(job.result.length, label).toBeGreaterThan(31_000)
      expect(job.truncated, label).toBe(true)
      expect(job.truncatedReason, label).toBe('max_chars')

      const noticeIdx = job.result.lastIndexOf('\n\n…（输出已截断：')
      expect(noticeIdx, label).toBeGreaterThan(31_000)
      const bodyLen = noticeIdx
      const expectedShown = String(bodyLen).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
      const notice = job.result.slice(noticeIdx)

      for (const text of [notice, job.fullResultHint ?? '']) {
        expect(text, label).toContain(expectedOrig)
        expect(text, label).toContain(expectedShown)
        expect(text, label).toContain('32,000')
        expect(text, label).toContain('DSH')
        expect(text, label).toContain('sessionId')
        expect(text, label).toContain('分段')
        expect(text, label).toContain('写进文件')
      }

      const st = await call('bridge_status', { id: sub.data.id })
      expect(st.data.result, label).toBe(job.result)
      expect(st.data.fullResultHint, label).toBe(job.fullResultHint)
    }
  }, 60_000)
})

describe('0.4.88 · 截断组合、批量上限、隐私与新旧版本兼容', () => {
  it('双重截断（max_tokens + 超长/贴近上限/代码块）保留原字数与给出字数，且不泄露 think 块字数', async () => {
    const { runner, turns } = runnerKit()
    const writeOpts: JobsOptions = { canWrite: true, desktop: false, route: async () => ({}) }

    // 隐私：think 块不计入原文字数；公开部分 <= 32,000 不截断
    const hiddenOnly = `<think>${'隐'.repeat(20_000)}</think>${'公'.repeat(25_000)}`
    expect(publicAnswer(hiddenOnly)).toBe('公'.repeat(25_000))
    const hiddenPlusLong = `<think>${'隐'.repeat(20_000)}</think>${'公'.repeat(35_000)}`
    const cutWithThink = publicAnswer(hiddenPlusLong)
    expect(cutWithThink.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(cutWithThink).toContain('35,000')
    expect(cutWithThink).not.toContain('55,000')

    // max_tokens + 45,000 字
    const j1 = runner.submit('dual-45k', 'task 1', 'main')
    await tick()
    turns[0]!.finish({ stopReason: 'max_tokens', text: '分析段落。'.repeat(9_000), sent: true })
    await tick()
    const s1 = await jobs(runner, { kind: 'status', id: j1.id }, writeOpts) as {
      result: string; truncated?: boolean; truncatedReason?: string; truncatedReasons?: string[]; fullResultHint?: string
    }
    expect(s1.result.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(s1.truncated).toBe(true)
    expect(s1.truncatedReason).toBe('max_tokens_and_chars')
    expect(s1.truncatedReasons).toEqual(['max_tokens', 'max_chars'])
    for (const txt of [s1.result, s1.fullResultHint ?? '']) {
      expect(txt).toContain('单轮长度上限')
      expect(txt).toContain('45,000')
      expect(txt).toContain('32,000')
      expect(txt).toContain('DSH')
      expect(txt).toContain('sessionId')
      expect(txt).toContain('分段')
      expect(txt).toContain('写进文件')
    }

    // max_tokens + 31,990 字（加尾注后超 32,000，触发双重截断）
    const near = '甲'.repeat(31_990)
    const nearDual = appendMaxTokensNotice(publicAnswer(near))
    expect(nearDual.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(truncatedReasonsOf(nearDual)).toEqual(['max_tokens', 'max_chars'])
    expect(nearDual).toContain('31,990')

    // max_tokens + 45,000 字未闭合代码块：正确闭合围栏且保留原字数
    const code45k = `说明：\n\`\`\`ts\n${'const x = 1;\n'.repeat(3_500)}\`\`\``
    const codeDual = appendMaxTokensNotice(publicAnswer(code45k))
    expect(codeDual.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(codeDual.isWellFormed()).toBe(true)
    expect(truncatedReasonsOf(codeDual)).toEqual(['max_tokens', 'max_chars'])
    const fences = codeDual.split('\n').filter(line => line.trimStart().startsWith('```'))
    expect(fences.length % 2).toBe(0)
  })

  it('批量取回维持 512 KiB 上限：3 万字单查取全，4 万字省略时写清原字数且不误称完整结果', async () => {
    expect(BATCH_RESULT_BYTES).toBe(512 * 1024)
    const { runner, turns } = runnerKit({ maxActive: 8, maxQueued: 64 })
    const writeOpts: JobsOptions = { canWrite: true, desktop: false, route: async () => ({}) }

    // 25 笔 30,000 字中文（每笔 ~90 KiB UTF-8，总量远超 512 KiB）
    const ids30: string[] = []
    for (let i = 0; i < 25; i++) ids30.push(runner.submit(`b30-${i}`, `t30-${i}`, `s30-${i}`).id)
    let done30 = 0
    while (done30 < 25) {
      await tick(10)
      for (const t of turns.splice(0)) {
        t.finish({ stopReason: 'end_turn', text: '甲'.repeat(30_000), sent: true })
        done30++
      }
    }
    await tick()
    const batch30 = await jobs(runner, { kind: 'wait', ids: ids30, until: 'any', timeoutMs: 0 }, writeOpts) as {
      done: Array<{ id: string; result?: string; resultOmitted?: boolean; truncated?: boolean; truncatedReason?: string; truncatedReasons?: string[]; fullResultHint?: string }>
    }
    const kept30 = batch30.done.filter(item => item.resultOmitted !== true)
    const omitted30 = batch30.done.filter(item => item.resultOmitted === true)
    expect(kept30.length).toBeGreaterThan(0)
    expect(omitted30.length).toBeGreaterThan(0)
    expect(kept30[0]!.result).toHaveLength(30_000)
    expect(kept30[0]!.truncated).toBeUndefined()
    expect(omitted30[0]!.truncatedReason).toBe('batch_limit')
    expect(omitted30[0]!.truncatedReasons).toBeUndefined()
    expect(omitted30[0]!.fullResultHint).toContain('bridge_status')
    expect(omitted30[0]!.fullResultHint).toContain('完整结果')
    const single30 = await jobs(runner, { kind: 'status', id: omitted30[0]!.id }, writeOpts) as { result?: string; truncated?: boolean }
    expect(single30.result).toHaveLength(30_000)
    expect(single30.truncated).toBeUndefined()

    // 25 笔 40,000 字中文（既超 32,000 字又超 512 KiB）
    const ids40: string[] = []
    for (let i = 0; i < 25; i++) ids40.push(runner.submit(`b40-${i}`, `t40-${i}`, `s40-${i}`).id)
    let done40 = 0
    while (done40 < 25) {
      await tick(10)
      for (const t of turns.splice(0)) {
        t.finish({ stopReason: 'end_turn', text: '乙'.repeat(40_000), sent: true })
        done40++
      }
    }
    await tick()
    const batch40 = await jobs(runner, { kind: 'status', ids: ids40 }, writeOpts) as {
      items: Array<{ ok: boolean; value?: { id: string; resultOmitted?: boolean; truncatedReason?: string; truncatedReasons?: string[]; fullResultHint?: string } }>
    }
    const omitted40 = batch40.items.map(x => x.value!).filter(v => v.resultOmitted === true)
    expect(omitted40.length).toBeGreaterThan(0)
    for (const item of omitted40) {
      expect(item.truncatedReason).toBe('batch_limit')
      expect(item.truncatedReasons).toEqual(['max_chars', 'batch_limit'])
      expect(item.fullResultHint).toContain('bridge_status')
      expect(item.fullResultHint).toContain('40,000')
      expect(item.fullResultHint).toContain('32,000')
      expect(item.fullResultHint).toContain('DSH')
      expect(item.fullResultHint).toContain('sessionId')
      expect(item.fullResultHint).toContain('分段')
      expect(item.fullResultHint).toContain('写进文件')
      expect(item.fullResultHint).not.toContain('完整结果')
    }
  })

  it('升级后仍认得旧版 16,000 字截断记录，新连接器接旧插件回复也能照常取回', async () => {
    const legacyCharsResult = `${'旧'.repeat(15_900)}${LEGACY_16K_NOTICE}`
    const legacyTokensResult = `${'旧'.repeat(500)}${LEGACY_MAX_TOKENS_NOTICE}`
    const legacyDualResult = `${'旧'.repeat(15_850)}${LEGACY_16K_DUAL_NOTICE}`

    // 1. truncatedReasonOf / truncatedReasonsOf 认得全部旧提示
    expect(truncatedReasonOf(legacyCharsResult)).toBe('max_chars')
    expect(truncatedReasonsOf(legacyCharsResult)).toEqual(['max_chars'])
    expect(truncatedReasonOf(legacyTokensResult)).toBe('max_tokens')
    expect(truncatedReasonsOf(legacyTokensResult)).toEqual(['max_tokens'])
    expect(truncatedReasonOf(legacyDualResult)).toBe('max_tokens')
    expect(truncatedReasonsOf(legacyDualResult)).toEqual(['max_tokens', 'max_chars'])

    // 2. 账本里存着旧版写下的 16,000 字截断结果，新版插件读取后仍标截断且给出合理提示
    const { db, runner } = runnerKit()
    const writeOpts: JobsOptions = { canWrite: true, desktop: false, route: async () => ({}) }
    const seedLegacy = (reqId: string, result: string) => {
      const { job } = db.create('live:main', reqId, `fp-${reqId}`)
      db.transition('live:main', job.id, ['queued'], 'running', { sessionId: 'main' })
      db.transition('live:main', job.id, ['running'], 'completed', { result })
      return job.id
    }
    const idLegacyChars = seedLegacy('legacy-chars', legacyCharsResult)
    const idLegacyDual = seedLegacy('legacy-dual', legacyDualResult)

    const stChars = await jobs(runner, { kind: 'status', id: idLegacyChars }, writeOpts) as {
      truncated?: boolean; truncatedReason?: string; fullResultHint?: string; result?: string
    }
    expect(stChars.truncated).toBe(true)
    expect(stChars.truncatedReason).toBe('max_chars')
    expect(stChars.result).toBe(legacyCharsResult)
    expect(stChars.fullResultHint).toContain('16,000')
    expect(stChars.fullResultHint).toContain('DSH')
    expect(stChars.fullResultHint).toContain('sessionId')

    const stDual = await jobs(runner, { kind: 'status', id: idLegacyDual }, writeOpts) as {
      truncated?: boolean; truncatedReason?: string; truncatedReasons?: string[]; fullResultHint?: string
    }
    expect(stDual.truncated).toBe(true)
    expect(stDual.truncatedReason).toBe('max_tokens_and_chars')
    expect(stDual.truncatedReasons).toEqual(['max_tokens', 'max_chars'])
    expect(stDual.fullResultHint).toContain('16,000')
    expect(stDual.fullResultHint).toContain('单轮长度上限')

    // 旧提示经 appendMaxTokensNotice 叠加后仍保持双重截断且不超上限
    const upgradedDual = appendMaxTokensNotice(legacyCharsResult)
    expect(upgradedDual.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(truncatedReasonsOf(upgradedDual)).toEqual(['max_tokens', 'max_chars'])

    // 批量查旧版 16,000 字截断记录超 512 KiB 省略时，仍保留 max_chars + batch_limit 与 16,000 提示
    const legacyBatchIds: string[] = []
    for (let i = 0; i < 16; i++) legacyBatchIds.push(seedLegacy(`legacy-b-${i}`, legacyCharsResult))
    const legacyBatch = await jobs(runner, { kind: 'status', ids: legacyBatchIds }, writeOpts) as {
      items: Array<{ ok: boolean; value?: { resultOmitted?: boolean; truncatedReasons?: string[]; fullResultHint?: string } }>
    }
    const legacyOmitted = legacyBatch.items.map(x => x.value!).filter(v => v.resultOmitted === true)
    expect(legacyOmitted.length).toBeGreaterThan(0)
    expect(legacyOmitted[0]!.truncatedReasons).toEqual(['max_chars', 'batch_limit'])
    expect(legacyOmitted[0]!.fullResultHint).toContain('16,000')
    expect(legacyOmitted[0]!.fullResultHint).toContain('DSH')

    // 3. 新连接器配旧插件：旧插件返回 16,000 字截断回执，新 MCP 连接器原样放行不报错
    const [a, b] = InMemoryTransport.createLinkedPair()
    const oldPluginReply = {
      id: 'old-job-1',
      requestId: 'old-req-1',
      sessionId: 'main',
      state: 'completed',
      startedAt: 1000,
      updatedAt: 2000,
      lastSeq: 3,
      simulation: false,
      result: legacyCharsResult,
      truncated: true,
      truncatedReason: 'max_chars',
      fullResultHint: '结果超过 16,000 字回传上限已截断，完整回答保留在对应 DSH 会话中，可到 DSH 打开该会话查看全文。',
      activity: { kind: 'ended', action: 'none', message: '任务已完成。' },
    }
    const server = createServer(async command => {
      if (command.kind === 'status') return oldPluginReply
      if (command.kind === 'wait') return { job: oldPluginReply, events: [], cursor: 3 }
      return {}
    }, true, { remembered: REMEMBERED_TIPS })
    const client = new Client({ name: 'new-conn-old-plugin', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
    cleanups.push(async () => {
      await client.close().catch(() => {})
      await server.close().catch(() => {})
    })
    await Promise.all([server.connect(b), client.connect(a)])

    const viaStatus = await client.callTool({ name: 'bridge_status', arguments: { id: 'old-job-1' } }) as CallToolResult
    expect(viaStatus.isError).not.toBe(true)
    expect(JSON.parse(rawTextOf(viaStatus)).result).toBe(legacyCharsResult)
    const viaWait = await client.callTool({ name: 'bridge_wait', arguments: { id: 'old-job-1', until: 'terminal', timeoutMs: 1_000 } }) as CallToolResult
    expect(viaWait.isError).not.toBe(true)
    expect(JSON.parse(rawTextOf(viaWait)).job.truncatedReason).toBe('max_chars')
  })
})
