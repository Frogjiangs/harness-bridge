/**
 * 0.4.88 · 同请求号同正文跨不同具体 sessionId 报冲突、不破坏重试与旧指纹、且不借冲突探测别会话任务。
 * 真实 DSH 运行时 + 真实 live 宿主 + 真实 SQLite 账本 + 真实本地管道 + 真实 RememberedClient/临时配对 + 真实 MCP 层。
 */
import { createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDesktopHealth, HealthProbeError, REMEMBERED_TIPS } from '../src/health-report.ts'
import { createServer } from '../src/mcp.ts'
import type { Handle } from '../src/protocol.ts'
import { hold, JobStore, ok, openBridge, RememberedClient, sleep, tag, type Bridge } from './r6/audit/s06/kit.ts'

vi.setConfig({ testTimeout: 45_000 })

type ToolReply = { isError: boolean; rawText: string; value: Record<string, unknown> }
type McpPeer = {
  call: (tool: string, args?: Record<string, unknown>) => Promise<ToolReply>
  close: () => Promise<void>
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

async function openMcp(handle: Handle, remembered = false, home?: string): Promise<McpPeer> {
  const health = remembered && home
    ? createDesktopHealth({ handle }, { rememberedMode: true, home: () => home })
    : undefined
  const server = createServer(
    command => command.kind === 'health' && health ? health() : handle(command),
    true,
    remembered
      ? { healthError: cause => cause instanceof HealthProbeError ? cause : undefined, remembered: REMEMBERED_TIPS }
      : {},
  )
  const [local, remote] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'same-id-088', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  await Promise.all([server.connect(remote), client.connect(local)])
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await client.close().catch(() => {})
    await server.close().catch(() => {})
  }
  cleanups.push(close)
  return {
    async call(tool: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
      const res = await client.callTool({ name: tool, arguments: args }, { timeout: 25_000 }) as {
        isError?: boolean
        content: Array<{ text?: string }>
      }
      const rawText = res.content[0]?.text ?? ''
      let value: Record<string, unknown> = {}
      try { value = JSON.parse(rawText) as Record<string, unknown> } catch { value = { rawText } }
      return { isError: res.isError === true, rawText, value }
    },
    close,
  }
}

async function openT3(dir: string): Promise<McpPeer & { raw: InstanceType<typeof RememberedClient> }> {
  const raw = new RememberedClient(dir)
  cleanups.push(() => raw.close())
  const peer = await openMcp(cmd => raw.handle(cmd), true, dir)
  return { ...peer, raw }
}

async function waitState(bridge: Bridge, id: string, expected: string, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const job = bridge.journal().find(j => j.id === id)
    if (job?.state === expected) return job
    await sleep(20)
  }
  const got = bridge.journal().find(j => j.id === id)
  throw new Error(`job ${id} did not reach ${expected}, got ${got?.state ?? 'missing'}`)
}

async function openTwoWorkers(a: McpPeer, b: McpPeer, bridge: Bridge) {
  bridge.on('init-a', ok('甲会话已开'))
  bridge.on('init-b', ok('乙会话已开'))
  const aInit = await a.call('bridge_submit', { requestId: 'init-a', text: `开甲 ${tag('init-a')}`, sessionId: 'new' })
  const bInit = await b.call('bridge_submit', { requestId: 'init-b', text: `开乙 ${tag('init-b')}`, sessionId: 'new' })
  const aDone = await a.call('bridge_wait', { id: String(aInit.value.id), until: 'terminal', timeoutMs: 8000 })
  const bDone = await b.call('bridge_wait', { id: String(bInit.value.id), until: 'terminal', timeoutMs: 8000 })
  const workerA = String((aDone.value.job as { sessionId: string }).sessionId)
  const workerB = String((bDone.value.job as { sessionId: string }).sessionId)
  expect(workerA).not.toBe(workerB)
  return { workerA, workerB }
}

describe('同号同文跨具体 sessionId 冲突与重试保护（0.4.88）', () => {
  it('两个 T3 对话用同号同文点名不同具体会话（工作会话间、工作会话与主会话间、在途与排队）：报 conflict 且不发请求', async () => {
    const bridge = await openBridge({ parallel: { enabled: true, max: 4 }, flashTotal: 6 })
    cleanups.push(() => bridge.close())

    const a = await openT3(bridge.dir)
    const b = await openT3(bridge.dir)
    const { workerA, workerB } = await openTwoWorkers(a, b, bridge)

    // 1. Q2C：甲在 workerA 跑完 "继续"，乙显式传 workerB 交同号同文 -> conflict，不发请求
    let contCalls = 0
    bridge.on('cont-done', (opts, sent) => {
      contCalls++
      return ok(`在 ${sent.sessionId} 第${contCalls}次`)(opts, sent)
    })
    const contText = `继续 ${tag('cont-done')}`
    const aCont = await a.call('bridge_submit', { requestId: 'task-3', text: contText, sessionId: workerA })
    expect(aCont.isError).toBe(false)
    await a.call('bridge_wait', { id: String(aCont.value.id), until: 'terminal', timeoutMs: 8000 })
    const beforeRow = bridge.journal().find(j => j.id === aCont.value.id)

    const bOtherWorker = await b.call('bridge_submit', { requestId: 'task-3', text: contText, sessionId: workerB })
    expect(bOtherWorker.isError).toBe(true)
    const errW = bOtherWorker.value.error as { reason: string; message: string }
    expect(errW.reason).toBe('conflict')
    expect(errW.message).toContain('另一个会话')
    expect(errW.message).toContain('换一个新的 requestId')
    expect(contCalls).toBe(1)

    // 2. 原任务在 workerA，乙显式传主会话编号 -> 同样报 conflict，不发请求
    const bMainExplicit = await b.call('bridge_submit', { requestId: 'task-3', text: contText, sessionId: bridge.main })
    expect(bMainExplicit.isError).toBe(true)
    expect((bMainExplicit.value.error as { reason: string }).reason).toBe('conflict')
    expect(contCalls).toBe(1)
    expect(bridge.journal().find(j => j.id === aCont.value.id)).toEqual(beforeRow)

    // 3. 原任务在主会话，乙显式传 workerB -> 同样报 conflict，不发请求
    let mainCalls = 0
    bridge.on('main-done', (opts, sent) => {
      mainCalls++
      return ok(`主会话 ${sent.sessionId}`)(opts, sent)
    })
    const mainText = `继续 ${tag('main-done')}`
    const aMain = await a.call('bridge_submit', { requestId: 'main-3', text: mainText })
    await a.call('bridge_wait', { id: String(aMain.value.id), until: 'terminal', timeoutMs: 8000 })
    const bWorkerOnMain = await b.call('bridge_submit', { requestId: 'main-3', text: mainText, sessionId: workerB })
    expect(bWorkerOnMain.isError).toBe(true)
    expect((bWorkerOnMain.value.error as { reason: string }).reason).toBe('conflict')
    expect(mainCalls).toBe(1)

    // 4. 原任务在 workerA 在途（running）时，乙显式传 workerB -> 报 conflict，不发请求
    const gRun = Promise.withResolvers<void>()
    let liveCalls = 0
    bridge.on('cont-live', (opts, sent) => {
      liveCalls++
      return hold('cont-live', gRun.promise)(opts, sent)
    })
    const liveText = `继续 ${tag('cont-live')}`
    const aLive = await a.call('bridge_submit', { requestId: 'task-live', text: liveText, sessionId: workerA })
    await waitState(bridge, String(aLive.value.id), 'running')
    const bLiveOther = await b.call('bridge_submit', { requestId: 'task-live', text: liveText, sessionId: workerB })
    expect(bLiveOther.isError).toBe(true)
    expect((bLiveOther.value.error as { reason: string }).reason).toBe('conflict')
    expect(liveCalls).toBe(1)

    // 5. 原任务已指定 workerA 但因并发槽满在排队（queued，尚未 start）时，点名 workerB 仍报 conflict
    await bridge.setParallel(true, 1)
    let queuedWorkerCalls = 0
    bridge.on('cont-queued-w', (opts, sent) => {
      queuedWorkerCalls++
      return ok(`排队后 ${sent.sessionId}`)(opts, sent)
    })
    const qWorkerText = `继续 ${tag('cont-queued-w')}`
    // 此时 workerA 在跑 task-live（占满 max=1）；先在 workerA 排一笔前需用空闲的 workerB 排队，这里用 workerB 占主槽不合适，改为再开或直接放行 task-live 后用另一槽占满
    gRun.resolve()
    await bridge.settle([String(aLive.value.id)])
    expect(liveCalls).toBe(1)

    const gSlot = Promise.withResolvers<void>()
    bridge.on('slot-block', hold('slot-block', gSlot.promise))
    const blocker = await a.call('bridge_submit', { requestId: 'slot-block-1', text: `占槽 ${tag('slot-block')}`, sessionId: 'new' })
    await waitState(bridge, String(blocker.value.id), 'running')

    const aQueuedW = await a.call('bridge_submit', { requestId: 'task-queued-w', text: qWorkerText, sessionId: workerA })
    expect(aQueuedW.isError).toBe(false)
    expect(aQueuedW.value.state).toBe('queued')
    const bQueuedOther = await b.call('bridge_submit', { requestId: 'task-queued-w', text: qWorkerText, sessionId: workerB })
    expect(bQueuedOther.isError).toBe(true)
    expect((bQueuedOther.value.error as { reason: string }).reason).toBe('conflict')
    // 用原会话 workerA / "new" / 省略重试仍返回原排队回执
    const aQueuedRetry = await a.call('bridge_submit', { requestId: 'task-queued-w', text: qWorkerText, sessionId: workerA })
    expect(aQueuedRetry.isError).toBe(false)
    expect(aQueuedRetry.value.id).toBe(aQueuedW.value.id)
    gSlot.resolve()
    await bridge.settle([String(blocker.value.id), String(aQueuedW.value.id)])
    expect(queuedWorkerCalls).toBe(1)
  })

  it('省略 sessionId、写 "new"、写原会话、以及原任务还在排队未分到会话：照旧返回原回执不误拒', async () => {
    const bridge = await openBridge({ parallel: { enabled: true, max: 1 }, flashTotal: 3 })
    cleanups.push(() => bridge.close())

    const a = await openT3(bridge.dir)
    const b = await openT3(bridge.dir)
    const { workerA } = await openTwoWorkers(a, b, bridge)

    // 1. 原任务在 workerA 完成：省略 / "new" / workerA 均返回原回执，不再执行
    let wCalls = 0
    bridge.on('retry-w', (opts, sent) => {
      wCalls++
      return ok(`w-${wCalls}`)(opts, sent)
    })
    const wText = `检查状态 ${tag('retry-w')}`
    const wJob = await a.call('bridge_submit', { requestId: 'retry-w-1', text: wText, sessionId: workerA })
    await a.call('bridge_wait', { id: String(wJob.value.id), until: 'terminal', timeoutMs: 8000 })
    for (const args of [
      { requestId: 'retry-w-1', text: wText },
      { requestId: 'retry-w-1', text: wText, sessionId: 'new' },
      { requestId: 'retry-w-1', text: wText, sessionId: workerA },
    ]) {
      const replay = await b.call('bridge_submit', args)
      expect(replay.isError, JSON.stringify(args)).toBe(false)
      expect(replay.value.id).toBe(wJob.value.id)
      expect(replay.value.sessionId).toBe(workerA)
      expect(replay.value.result).toBe('答复 w-1')
    }
    expect(wCalls).toBe(1)

    // 2. 原任务在主会话完成：省略 / "new" / 主会话编号 均返回原回执
    let mCalls = 0
    bridge.on('retry-m', (opts, sent) => {
      mCalls++
      return ok(`m-${mCalls}`)(opts, sent)
    })
    const mText = `主会话检查 ${tag('retry-m')}`
    const mJob = await a.call('bridge_submit', { requestId: 'retry-m-1', text: mText })
    await a.call('bridge_wait', { id: String(mJob.value.id), until: 'terminal', timeoutMs: 8000 })
    for (const args of [
      { requestId: 'retry-m-1', text: mText },
      { requestId: 'retry-m-1', text: mText, sessionId: 'new' },
      { requestId: 'retry-m-1', text: mText, sessionId: bridge.main },
    ]) {
      const replay = await b.call('bridge_submit', args)
      expect(replay.isError, JSON.stringify(args)).toBe(false)
      expect(replay.value.id).toBe(mJob.value.id)
      expect(replay.value.sessionId).toBe(bridge.main)
    }
    expect(mCalls).toBe(1)

    // 3. 原任务以 "new" 排队（max=1 被前笔占满），尚未分配会话 -> 不误拒重试
    const gate = Promise.withResolvers<void>()
    bridge.on('slot-hold', hold('slot-hold', gate.promise))
    bridge.on('queued-new', ok('queued-new'))
    const blocker = await a.call('bridge_submit', { requestId: 'blocker-1', text: `占槽 ${tag('slot-hold')}`, sessionId: 'new' })
    await waitState(bridge, String(blocker.value.id), 'running')

    const qText = `排队重试 ${tag('queued-new')}`
    const queued = await a.call('bridge_submit', { requestId: 'queued-1', text: qText, sessionId: 'new' })
    expect(queued.value.state).toBe('queued')
    expect(queued.value.sessionId).toBeUndefined()

    for (const args of [
      { requestId: 'queued-1', text: qText },
      { requestId: 'queued-1', text: qText, sessionId: 'new' },
      { requestId: 'queued-1', text: qText, sessionId: workerA },
      { requestId: 'queued-1', text: qText, sessionId: bridge.main },
    ]) {
      const replay = await b.call('bridge_submit', args)
      expect(replay.isError, JSON.stringify(args)).toBe(false)
      expect(replay.value.id).toBe(queued.value.id)
      expect(replay.value.state).toBe('queued')
    }
    gate.resolve()
    await bridge.settle([String(blocker.value.id), String(queued.value.id)])
    expect(bridge.sendsOf('queued-new')).toHaveLength(1)
  })

  it('指纹算法不变：旧版本写入 SQLite 的历史任务升级重启后仍可原号重试，指到别会话报 conflict', async () => {
    const bridge = await openBridge({ parallel: { enabled: true, max: 4 }, flashTotal: 6 })
    cleanups.push(() => bridge.close())

    const scope = `live:${bridge.main}`
    const legacyWorkerA = 't3-legacy-worker-a'
    const legacyWorkerB = 't3-legacy-worker-b'
    const textW = `旧版任务 ${tag('legacy-w')}`
    const textM = `旧版主任务 ${tag('legacy-m')}`
    const oldFp = (reqId: string, text: string) =>
      createHash('sha256').update(JSON.stringify([scope, reqId, bridge.main, text])).digest('hex')

    // 模拟旧版写入：工作会话记录 + 旧版指纹的任务（不带新字段）
    const writer = new JobStore(bridge.file)
    try {
      writer.addWorker(scope, legacyWorkerA, Date.now() - 60_000, 'T3 · 旧工作A')
      writer.addWorker(scope, legacyWorkerB, Date.now() - 60_000, 'T3 · 旧工作B')
      const jW = writer.create(scope, 'legacy-req-w', oldFp('legacy-req-w', textW), Date.now() - 50_000, false, 'live:').job
      writer.transition(scope, jW.id, ['queued'], 'running', { sessionId: legacyWorkerA })
      writer.transition(scope, jW.id, ['running'], 'completed', { result: '旧版工作答案' })

      // 模拟更早版本（无 boundSession）已落库的主会话任务
      const jM = writer.create(scope, 'legacy-req-m', oldFp('legacy-req-m', textM), Date.now() - 40_000, false, 'live:').job
      writer.transition(scope, jM.id, ['queued'], 'running', { sessionId: bridge.main })
      writer.transition(scope, jM.id, ['running'], 'completed', { result: '旧版主答案' })
    } finally {
      writer.close()
    }

    await bridge.restart()
    const t3 = await openT3(bridge.dir)

    // 旧版工作任务：省略 / "new" / 原工作会话均可原号重试
    for (const args of [
      { requestId: 'legacy-req-w', text: textW },
      { requestId: 'legacy-req-w', text: textW, sessionId: 'new' },
      { requestId: 'legacy-req-w', text: textW, sessionId: legacyWorkerA },
    ]) {
      const r = await t3.call('bridge_submit', args)
      expect(r.isError, JSON.stringify(args)).toBe(false)
      expect(r.value.result).toBe('旧版工作答案')
      expect(r.value.sessionId).toBe(legacyWorkerA)
    }
    // 指到另一个具体工作会话或显式指到主会话 -> conflict
    for (const sid of [legacyWorkerB, bridge.main]) {
      const r = await t3.call('bridge_submit', { requestId: 'legacy-req-w', text: textW, sessionId: sid })
      expect(r.isError, sid).toBe(true)
      expect((r.value.error as { reason: string }).reason).toBe('conflict')
    }
    // 旧版主会话任务：省略 / "new" / 主会话编号均可重试；指到工作会话报 conflict
    for (const args of [
      { requestId: 'legacy-req-m', text: textM },
      { requestId: 'legacy-req-m', text: textM, sessionId: 'new' },
      { requestId: 'legacy-req-m', text: textM, sessionId: bridge.main },
    ]) {
      const r = await t3.call('bridge_submit', args)
      expect(r.isError, JSON.stringify(args)).toBe(false)
      expect(r.value.result).toBe('旧版主答案')
    }
    const rMainOther = await t3.call('bridge_submit', { requestId: 'legacy-req-m', text: textM, sessionId: legacyWorkerB })
    expect(rMainOther.isError).toBe(true)
    expect((rMainOther.value.error as { reason: string }).reason).toBe('conflict')
    expect(bridge.sendsOf('legacy-w')).toHaveLength(0)
    expect(bridge.sendsOf('legacy-m')).toHaveLength(0)
  })

  it('核实会话号前先确认任务归属本连接：临时配对、陌生会话号、别的主会话、同 scope 外来行、只读连接都不能借 conflict 探测', async () => {
    // 同一个主会话同时开临时配对和记住本机（两者共用同一个 Runner / live:<main>）
    const bridge = await openBridge({ remember: false, flashTotal: 6 })
    cleanups.push(() => bridge.close())

    await bridge.pairTemporary(true)
    const manual = await openMcp(cmd => bridge.call(cmd), false)

    // 先经临时配对在主会话完成 1 笔，满足记住本机前提
    bridge.on('seed-main', ok('主会话种子'))
    const seedText = `主种子 ${tag('seed-main')}`
    const seed = await manual.call('bridge_submit', { requestId: 'manual-own-1', text: seedText })
    expect(seed.isError).toBe(false)
    await manual.call('bridge_wait', { id: String(seed.value.id), until: 'terminal', timeoutMs: 8000 })

    // 面板启用记住本机（临时配对保持并存）
    const view = await bridge.control({ kind: 'read' }) as { rememberVersion?: number }
    await bridge.control({ kind: 'remember', allowSend: true, version: view.rememberVersion })
    const rem = await openT3(bridge.dir)

    // 记住本机在工作会话跑一笔机密任务（临时配对无权看到该工作会话任务）
    bridge.on('worker-secret', ok('机密工作答案'))
    const secretText = `继续 ${tag('worker-secret')}`
    const secretJob = await rem.call('bridge_submit', { requestId: 'secret-worker-req', text: secretText, sessionId: 'new' })
    const secretDone = await rem.call('bridge_wait', { id: String(secretJob.value.id), until: 'terminal', timeoutMs: 8000 })
    const workerA = String((secretDone.value.job as { sessionId: string }).sessionId)

    // 4a. 临时配对 list 看不到这笔工作会话任务；用它来 submit 不得返回旧回执、不得报 conflict、不得泄露任何信息
    const manualList = await manual.call('bridge_list', { requestId: 'secret-worker-req' })
    expect(manualList.value).toEqual([])

    for (const sid of ['new', workerA, 'guessed-worker']) {
      const probe = await manual.call('bridge_submit', { requestId: 'secret-worker-req', text: secretText, sessionId: sid })
      expect(probe.isError, `manual sid=${sid}`).toBe(true)
      expect((probe.value.error as { reason: string }).reason).toBe('PARALLEL_OFF')
      expect(probe.rawText).not.toContain(workerA)
      expect(probe.rawText).not.toContain(String(secretJob.value.id))
      expect(probe.rawText).not.toContain('机密工作答案')
    }
    for (const args of [
      { requestId: 'secret-worker-req', text: secretText },
      { requestId: 'secret-worker-req', text: '不同正文探测' },
      { requestId: 'secret-worker-req', text: secretText, sessionId: bridge.main },
    ]) {
      const probe = await manual.call('bridge_submit', args)
      expect(probe.isError, JSON.stringify(args)).toBe(true)
      expect((probe.value.error as { reason: string }).reason).toBe('REQUEST_USED_ELSEWHERE')
      expect(probe.rawText).not.toContain(workerA)
      expect(probe.rawText).not.toContain(String(secretJob.value.id))
      expect(probe.rawText).not.toContain('机密工作答案')
    }
    // 临时配对自己的主会话任务仍可原号重试（含省略、主会话号、"new"），带陌生具体 sessionId 则报 PARALLEL_OFF
    for (const args of [
      { requestId: 'manual-own-1', text: seedText },
      { requestId: 'manual-own-1', text: seedText, sessionId: bridge.main },
      { requestId: 'manual-own-1', text: seedText, sessionId: 'new' },
    ]) {
      const ownRetry = await manual.call('bridge_submit', args)
      expect(ownRetry.isError, JSON.stringify(args)).toBe(false)
      expect(ownRetry.value.id).toBe(seed.value.id)
    }
    const manualForeignSid = await manual.call('bridge_submit', { requestId: 'manual-own-1', text: seedText, sessionId: workerA })
    expect(manualForeignSid.isError).toBe(true)
    expect((manualForeignSid.value.error as { reason: string }).reason).toBe('PARALLEL_OFF')

    // 4b. 记住本机传用户自开会话号（非本连接的工作会话）：先报 BOUND_SESSION_ONLY，不报 conflict
    await bridge.openOwn('s088-users-own')
    const ownProbe = await rem.call('bridge_submit', { requestId: 'secret-worker-req', text: secretText, sessionId: 's088-users-own' })
    expect(ownProbe.isError).toBe(true)
    expect((ownProbe.value.error as { reason: string }).reason).toBe('BOUND_SESSION_ONLY')

    // 4c. 另一个主会话（live:other-main）的任务：报 REQUEST_USED_ELSEWHERE，不报 conflict，不泄露对方会话号
    const writer = new JobStore(bridge.file)
    try {
      const otherJob = writer.create('live:other-main-secret', 'other-main-req', 'f'.repeat(64)).job
      writer.transition('live:other-main-secret', otherJob.id, ['queued'], 'running', { sessionId: 'other-main-secret' })
      writer.transition('live:other-main-secret', otherJob.id, ['running'], 'completed', { result: '别主会话机密' })

      // 4e. 同 scope 下不归本连接的陌生会话行：也不能返回或报 conflict
      const foreignText = '同scope外来任务'
      const foreignFp = createHash('sha256').update(JSON.stringify([`live:${bridge.main}`, 'foreign-row-req', bridge.main, foreignText])).digest('hex')
      const foreignRow = writer.create(`live:${bridge.main}`, 'foreign-row-req', foreignFp).job
      writer.transition(`live:${bridge.main}`, foreignRow.id, ['queued'], 'running', { sessionId: 'foreign-unowned-sess' })
      writer.transition(`live:${bridge.main}`, foreignRow.id, ['running'], 'completed', { result: '外来行机密' })
    } finally {
      writer.close()
    }

    for (const sid of [workerA, bridge.main, 'new', undefined]) {
      const rOther = await rem.call('bridge_submit', {
        requestId: 'other-main-req', text: '继续', ...(sid ? { sessionId: sid } : {}),
      })
      expect(rOther.isError, `other-main sid=${String(sid)}`).toBe(true)
      expect((rOther.value.error as { reason: string }).reason).toBe('REQUEST_USED_ELSEWHERE')
      expect(rOther.rawText).not.toContain('other-main-secret')
      expect(rOther.rawText).not.toContain('别主会话机密')

      const rForeign = await rem.call('bridge_submit', {
        requestId: 'foreign-row-req', text: '同scope外来任务', ...(sid ? { sessionId: sid } : {}),
      })
      expect(rForeign.isError, `foreign-row sid=${String(sid)}`).toBe(true)
      expect((rForeign.value.error as { reason: string }).reason).toBe('REQUEST_USED_ELSEWHERE')
      expect(rForeign.rawText).not.toContain('foreign-unowned-sess')
      expect(rForeign.rawText).not.toContain('外来行机密')
    }
    expect(bridge.sendsOf('worker-secret')).toHaveLength(1)
  })

  it('只读连接用已有请求号与不同 sessionId 提交：先报 READ_ONLY，不报 conflict', async () => {
    const bridge = await openBridge({ write: true, parallel: { enabled: true, max: 4 }, flashTotal: 6 })
    cleanups.push(() => bridge.close())
    const writer = await openT3(bridge.dir)
    // 先在主会话完成 1 笔，满足 remember 改权限的 CONFIRMED_LIVE_JOB_REQUIRED 前提
    bridge.on('ro-seed', ok('主种子'))
    const roSeed = await writer.call('bridge_submit', { requestId: 'ro-seed-1', text: `种子 ${tag('ro-seed')}` })
    await writer.call('bridge_wait', { id: String(roSeed.value.id), until: 'terminal', timeoutMs: 8000 })
    const { workerA, workerB } = await openTwoWorkers(writer, writer, bridge)

    bridge.on('ro-task', ok('只读对照'))
    const txt = `继续 ${tag('ro-task')}`
    const j = await writer.call('bridge_submit', { requestId: 'ro-req-1', text: txt, sessionId: workerA })
    await writer.call('bridge_wait', { id: String(j.value.id), until: 'terminal', timeoutMs: 8000 })

    // 切为只读
    const v = await bridge.control({ kind: 'read' }) as { rememberVersion?: number }
    await bridge.control({ kind: 'remember', allowSend: false, version: v.rememberVersion })
    const ro = await openT3(bridge.dir)

    const r = await ro.call('bridge_submit', { requestId: 'ro-req-1', text: txt, sessionId: workerB })
    expect(r.isError).toBe(true)
    expect((r.value.error as { reason: string }).reason).toBe('READ_ONLY')
    expect(bridge.sendsOf('ro-task')).toHaveLength(1)
  })
})
