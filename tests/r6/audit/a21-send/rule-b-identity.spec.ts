/**
 * A21-SEND · 规则 B 攻击用例（真实 DSH AgentLoop）：
 * 桥自己发的话绝不被当成用户说的，反过来也一样：
 * 第一步被拒、刚认领就取消、step/start 后 user/message 前中止、限流重试、换线路重试、
 * 断电重启、会话压缩、子代理、续跑之后都要对。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  C, hold, ok, openAttackBridge, rateLimitThenOk, sleep, tag,
  type AttackBridge, type Behavior,
} from './kit.ts'

vi.setConfig({ testTimeout: 45_000 })

const open: AttackBridge[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map(b => b.close()))
})

async function bridge(opts: Parameters<typeof openAttackBridge>[0] = {}) {
  const b = await openAttackBridge(opts)
  open.push(b)
  return b
}

async function openWorker(b: AttackBridge, prefix: string) {
  const r1 = await b.submit(`${prefix}-init`, `${prefix}-init`, C.NEW)
  const [j1] = await b.settle([r1.id])
  expect(j1?.state).toBe('completed')
  return b.sendsOf(`${prefix}-init`)[0]!.sessionId
}

/**
 * 行为：第一次调用先吐出一段可见文本（让 Smart Flash 认为已输出 committed），再以流内 429 失败——
 * 已输出后 Smart Flash 不得换线/重发，必须把 error finish 交给 DSH `agent/request-error` 重试；
 * 第二次调用（DSH 重做该步）成功答复。
 */
function committedRateLimitThenOk(t: string, failTimes = 1): Behavior {
  let attempts = 0
  return async function* (options, sent) {
    attempts++
    if (attempts <= failTimes) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: `半句 ${t}` }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: `半句 ${t}` } }
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'RATE_LIMITED', status: 429, retryable: true, message: `429 after output #${attempts}` } },
      } as unknown as StreamChunk
      return
    }
    yield* ok(t)(options, sent)
  }
}

async function assertOwnerRejected(b: AttackBridge, worker: string, reqId: string, t: string, note: string) {
  const res = await b.attempt({ kind: 'submit', requestId: reqId, text: `后手 ${tag(t)}`, sessionId: worker })
  if (res.rejected === undefined) {
    const [j] = await b.settle([res.id])
    expect(b.sendsOf(t), `${note}：必须 0 发送`).toEqual([])
    expect(j?.error, `${note}：应报 OWNER_JOINED，实际 ${JSON.stringify(j)}`).toBe(C.codes.owner)
  } else {
    expect(b.sendsOf(t), `${note}：必须 0 发送`).toEqual([])
    expect(res.rejected, `${note}：应报 OWNER_JOINED，实际 ${JSON.stringify(res)}`).toBe(C.codes.owner)
  }
}

async function assertBridgeContinues(b: AttackBridge, worker: string, reqId: string, t: string, note: string) {
  const res = await b.attempt({ kind: 'submit', requestId: reqId, text: `续派 ${tag(t)}`, sessionId: worker })
  expect(res.rejected, `${note}：桥自己的消息不得被误判为用户接手 (${JSON.stringify(res)})`).toBeUndefined()
  const [j] = await b.settle([res.id])
  expect(j?.state, `${note}：应正常完成，实际 ${JSON.stringify(j)}`).toBe('completed')
  expect(b.sendsOf(t).length, `${note}：应正常发出`).toBeGreaterThanOrEqual(1)
}

describe('A21-RuleB 桥发的消息与用户发的消息双向不混淆（真实 DSH AgentLoop）', () => {
  it('B1 [已知阻断一] 第一步在 agent/inbox/claimed 后被 stepGuard（主会话降只读）拒绝 → 用户说 1 句 → T3 再派必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge({ mainMode: 'workspace-write' })
    const worker = await openWorker(b, 'b1')

    const off = (b.host.ctx as unknown as { on(ev: string, fn: (p: { message: unknown }) => void): () => void })
      .on('agent/inbox/claimed', ({ message }) => {
        if (JSON.stringify(message).includes('b1-rej')) b.host.setSandboxMode(b.main, 'read-only')
      })
    const r2 = await b.attempt({ kind: 'submit', requestId: 'b1-2', text: `被拒 ${tag('b1-rej')}`, sessionId: worker })
    if (r2.rejected === undefined) await b.settle([r2.id])
    off()
    expect(b.sendsOf('b1-rej')).toEqual([])

    // 等主会话只读同步到工作会话。
    await sleep(700)
    await b.owner.say(worker, `用户接手说话 ${tag('b1-owner')}`)

    await assertOwnerRejected(b, worker, 'b1-3', 'b1-leak', '首步被 stepGuard 拒后用户说 1 句')
  })

  it('B2 第一步被 agent/pre-step 拒绝（模拟 Flash/策略拒绝），随后用户说 1 句 → 必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'b2')

    let blockOnce = true
    const ag = b.agentOf(worker)
    const off = (ag.ctx as { on(ev: string, fn: (p: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void })
      .on('agent/pre-step', async (_p, next) => {
        if (blockOnce) { blockOnce = false; return { kind: 'reject' } }
        return next()
      })

    const r2 = await b.attempt({ kind: 'submit', requestId: 'b2-2', text: `策略拒 ${tag('b2-rej')}`, sessionId: worker })
    if (r2.rejected === undefined) await b.settle([r2.id])
    off()
    expect(b.sendsOf('b2-rej')).toEqual([])

    await b.owner.say(worker, `用户说一句 ${tag('b2-owner')}`)
    await assertOwnerRejected(b, worker, 'b2-3', 'b2-leak', 'pre-step 拒后用户说 1 句')
  })

  it('B3 刚认领（agent/inbox/claimed）就被取消（落在 systemPrompt.assemble 空隙、未到 step/start）→ 用户说 1 句 → 必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'b3')

    let cancelled = false
    const ag = b.agentOf(worker)
    const off = (ag.ctx as { on(ev: string, fn: (p: { message: unknown }) => void): () => void })
      .on('agent/inbox/claimed', ({ message }) => {
        if (!cancelled && JSON.stringify(message).includes('b3-cancel')) {
          cancelled = true
          // 同步在 claimed 时取消整个轮次（dsh-agent-loop 在 await systemPrompt.assemble 后 signal.throwIfAborted）。
          ag.cancel({ kind: 'hook', reason: 'test-cancel-at-claimed' })
        }
      })

    const r2 = await b.attempt({ kind: 'submit', requestId: 'b3-2', text: `刚认领取消 ${tag('b3-cancel')}`, sessionId: worker })
    if (r2.rejected === undefined) await b.settle([r2.id])
    off()
    await ag.whenIdle()
    expect(cancelled).toBe(true)
    expect(b.sendsOf('b3-cancel')).toEqual([])

    await b.owner.say(worker, `取消后用户说一句 ${tag('b3-owner')}`)
    await assertOwnerRejected(b, worker, 'b3-3', 'b3-leak', '刚认领取消后用户说 1 句')
  })

  it('B4 关键空隙：step/start 已落盘但 prepareRequest（agent/request）阶段被取消，user/message 未写入 → 用户说 1 句 → 必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'b4')

    // dsh-agent-loop:774 先写 step/start，再在 :857 await prepareRequest（触发 agent/request），
    // 直到 :876 才 append user/message！如果桥只看 step/start 仍会多算 1 句！
    let hitGap = false
    const ag = b.agentOf(worker)
    const off = (ag.ctx as { on(ev: string, fn: (p: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void })
      .on('agent/request', async (_p, next) => {
        if (!hitGap) {
          hitGap = true
          ag.cancel({ kind: 'hook', reason: 'abort-between-step-start-and-user-message' })
          await sleep(5)
        }
        return next()
      })

    const r2 = await b.attempt({ kind: 'submit', requestId: 'b4-2', text: `stepStart后取消 ${tag('b4-gap')}`, sessionId: worker })
    if (r2.rejected === undefined) await b.settle([r2.id])
    off()
    await ag.whenIdle()
    expect(hitGap, '应命中 step/start 后、user/message 前的 prepareRequest 空隙').toBe(true)
    expect(b.sendsOf('b4-gap')).toEqual([])

    // 验证会话里确实写了 step/start 但没写 b4-gap 的 user/message。
    const events = await ag.session.readEvents()
    expect(events.some(e => e.type === 'user/message' && JSON.stringify(e).includes('b4-gap'))).toBe(false)

    await b.owner.say(worker, `空隙后用户说话 ${tag('b4-owner')}`)
    await assertOwnerRejected(b, worker, 'b4-3', 'b4-leak', 'step/start 后 user/message 前中止再用户说话')
  })

  it('B5 连续 3 笔首步被拒/取消后，用户说 1 句 → 必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'b5')

    let blocksLeft = 3
    const ag = b.agentOf(worker)
    const off = (ag.ctx as { on(ev: string, fn: (p: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void })
      .on('agent/pre-step', async (_p, next) => {
        if (blocksLeft > 0) { blocksLeft--; return { kind: 'reject' } }
        return next()
      })

    for (let i = 1; i <= 3; i++) {
      const r = await b.attempt({ kind: 'submit', requestId: `b5-rej-${i}`, text: `连拒${i} ${tag(`b5-rej-${i}`)}`, sessionId: worker })
      if (r.rejected === undefined) await b.settle([r.id])
    }
    off()

    await b.owner.say(worker, `三拒后用户说一句 ${tag('b5-owner')}`)
    await assertOwnerRejected(b, worker, 'b5-after', 'b5-leak', '连续 3 笔首步被拒后用户说 1 句')
  })

  it('B6 反向（不误杀）：第一步被临时策略拒掉后，用户没说话 → 下一笔 T3 续派不得把桥自己的消息当成用户说的', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'b6')

    let blockOnce = true
    const ag = b.agentOf(worker)
    const off = (ag.ctx as { on(ev: string, fn: (p: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void })
      .on('agent/pre-step', async (_p, next) => {
        if (blockOnce) { blockOnce = false; return { kind: 'reject' } }
        return next()
      })

    const r2 = await b.attempt({ kind: 'submit', requestId: 'b6-2', text: `临时拒 ${tag('b6-rej')}`, sessionId: worker })
    if (r2.rejected === undefined) await b.settle([r2.id])
    off()
    await ag.whenIdle()
    expect(b.sendsOf('b6-rej')).toEqual([])

    // 用户根本没说话，下一笔续派应该正常继续，而不是被误判 OWNER_JOINED！
    await assertBridgeContinues(b, worker, 'b6-3', 'b6-ok', '临时 pre-step 拒后无用户发言')
  })

  it('B7 429 双路径（流前内吸收/换席 + 流内已输出后经真实 agent/request-error 重试）：不误判为用户；重试后再由用户说话仍能抓到', async () => {
    const b = await bridge({ enableRetryHook: true, retryDelayMs: 15 })
    const worker = await openWorker(b, 'b7')

    // 路径一（流前 429）：0.3.0 Smart Flash 在同一逻辑请求内重取席位重试（不再把 429 抛给 DSH）；
    // 0.2.27 内部握手 2 次发送后抛给 DSH 重试。两版都完成、共 3 次物理发送。
    b.on('b7-429', rateLimitThenOk('b7-429', 2))
    const r2 = await b.submit('b7-2', 'b7-429', worker)
    const [j2] = await b.settle([r2.id])
    expect(j2?.state).toBe('completed')
    expect(b.sendsOf('b7-429').length).toBe(3)

    // 路径二（流内 429，已输出后）：Smart Flash 不得重发已开始的回答，必须把 error finish 交给 DSH；
    // DSH `agent/request-error` 钩子真实重试该步恰好一次，第二次物理发送成功。
    const retriedBefore = b.retryCount
    b.on('b7-dsh', committedRateLimitThenOk('b7-dsh'))
    const rDsh = await b.submit('b7-dsh', 'b7-dsh', worker)
    const [jDsh] = await b.settle([rDsh.id])
    expect(jDsh?.state).toBe('completed')
    expect(b.retryCount).toBe(retriedBefore + 1)
    expect(b.sendsOf('b7-dsh').length).toBe(2)

    // 限流重试成功后无用户发言 → 桥续派必须成功！
    await assertBridgeContinues(b, worker, 'b7-3', 'b7-ok', '限流重试成功后无用户发言')

    // 现在用户说 1 句 → 必须立刻抓到 OWNER_JOINED！
    await b.owner.say(worker, `限流后用户说话 ${tag('b7-owner')}`)
    await assertOwnerRejected(b, worker, 'b7-4', 'b7-leak', '限流重试后用户说话')
  })

  it('B8 换线路重试（第 1 次 go 429 后切 ollama 重试成功）：不误判为用户；换线后再由用户说话仍能抓到', async () => {
    const b = await bridge({
      enableRetryHook: true,
      retryDelayMs: 15,
      flashLines: [
        { route: 'go', limit: 4, enabled: true },
        { route: 'ollama', limit: 4, enabled: true },
      ],
    })
    const worker = await openWorker(b, 'b8')

    const sf = b.host.ctx.get('smartFlashSubscriptions') as unknown as { pick(id: string, v: string): void }
    b.on('b8-sw', rateLimitThenOk('b8-sw', 1, (attempt) => {
      if (attempt === 1) sf.pick(worker, 'ollama')
    }))
    const r2 = await b.submit('b8-2', 'b8-sw', worker)
    const [j2] = await b.settle([r2.id])
    expect(j2?.state).toBe('completed')
    expect(b.sendsOf('b8-sw').map(s => s.route)).toEqual(['go', 'ollama'])

    await assertBridgeContinues(b, worker, 'b8-3', 'b8-ok', '换线路重试成功后无用户发言')

    await b.owner.say(worker, `换线后用户说话 ${tag('b8-owner')}`)
    await assertOwnerRejected(b, worker, 'b8-4', 'b8-leak', '换线路重试后用户说话')
  })

  it('B9 会话压缩（compact-checkpoint 替换 surface）：纯桥会话压缩后不被当成用户；之后用户说话仍能抓到', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'b9')
    await assertBridgeContinues(b, worker, 'b9-2', 'b9-second', '压缩前第二笔')

    // 真实压缩：追加 source.kind === 'compact-checkpoint' 的 user/message 并替换 surface。
    b.compactSession(worker, '压缩摘要：纯桥任务历史')

    await assertBridgeContinues(b, worker, 'b9-3', 'b9-after-compact', '纯桥会话压缩后')

    await b.owner.say(worker, `压缩后用户说话 ${tag('b9-owner')}`)
    await assertOwnerRejected(b, worker, 'b9-4', 'b9-leak', '压缩后用户说话')
  })

  it('B10 本桥子代理通知（agent-message & subagent-settled）不被当成人类用户；外部会话中继与人类仿冒文案仍必须抓到', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'b10')

    const ag = b.agentOf(worker)
    // 在真实桥任务轮内拉起子代理，使其归属当前工作会话的 TaskTree。
    let spawned = false
    const offSpawn = (ag.ctx as { on(e: string, fn: (p: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void })
      .on('agent/request', async (_p, next) => {
        if (!spawned) {
          spawned = true
          await b.spawnSubagent(worker, 'sub-child-1')
        }
        return next()
      })
    await assertBridgeContinues(b, worker, 'b10-spawn', 'b10-spawn', '拉起本桥子代理')
    offSpawn()

    // 模拟真实 dsh-subagent 投递到父会话的两类系统消息（dsh-subagent/lib/index.js:428, 521）。
    ag.followup(createUserMessage({
      content: [{ type: 'text', text: `Agent helper sent a message: 子代理回报 ${tag('b10-sub-msg')}` }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sub-child-1' } as never,
    }))
    await ag.whenIdle()
    ag.followup(createUserMessage({
      content: [{ type: 'text', text: `Background subagent helper finished. ${tag('b10-sub-done')}` }],
      source: { kind: 'subagent-settled', form: 'notice', summary: 'done', stopReason: 'completed', senderSessionId: 'sub-child-1' } as never,
    }))
    await ag.whenIdle()

    // 本桥子代理自己的回传不得把工作会话误判成人类接手！
    await assertBridgeContinues(b, worker, 'b10-2', 'b10-after-sub', '本桥子代理回报后无人类发言')

    // 外部非桥接会话发来的 agent-message（如真人跨会话中继）→ 必须判 OWNER_JOINED！
    const workerForeign = await openWorker(b, 'b10-f')
    const agForeign = b.agentOf(workerForeign)
    agForeign.followup(createUserMessage({
      content: [{ type: 'text', text: `Agent helper sent a message: 外部中继 ${tag('b10-foreign')}` }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'foreign-owner-session' } as never,
    }))
    await agForeign.whenIdle()
    await assertOwnerRejected(b, workerForeign, 'b10-f2', 'b10-foreign-leak', '外部非桥接会话 agent-message')

    // 人类用户故意发一模一样的「Agent helper sent a message: ...」（但 source.kind === 'user'）→ 必须抓到！
    await b.owner.say(worker, `Agent helper sent a message: 人类仿冒 ${tag('b10-spoof')}`)
    await assertOwnerRejected(b, worker, 'b10-3', 'b10-leak', '人类仿冒子代理文案')
  })

  it('B11 断电重启（正常重启 & 认领未落盘时崩溃重启）：纯桥能续跑、用户说话必抓到', async () => {
    const b = await bridge()
    const wOk = await openWorker(b, 'b11-ok')
    await b.restart()
    await assertBridgeContinues(b, wOk, 'b11-ok-2', 'b11-ok-2', '正常重启后纯桥续跑')

    // 另一工作会话：认领时立即崩溃（user/message 未写入），重启后用户说 1 句 → 必须抓到！
    const wCrash = await openWorker(b, 'b11-cr')
    let crashed = false
    const ag = b.agentOf(wCrash)
    const off = (ag.ctx as { on(ev: string, fn: (p: { message: unknown }) => void): () => void })
      .on('agent/inbox/claimed', ({ message }) => {
        if (!crashed && JSON.stringify(message).includes('b11-cr-2')) {
          crashed = true
          b.crashNow()
          ag.cancel({ kind: 'hook', reason: 'power-cut-at-claimed' })
        }
      })
    const rCrash = await b.attempt({ kind: 'submit', requestId: 'b11-cr-2', text: `崩在认领 ${tag('b11-cr-2')}`, sessionId: wCrash })
    void rCrash
    await vi.waitFor(() => expect(crashed).toBe(true), { timeout: 5000 })
    off()
    await ag.whenIdle()

    await b.restartAfterCrash()
    // 若残留待核实先核实，再让用户说 1 句，绝不能靠旧账本计数抵消用户这 1 句！
    const pending = b.journal().filter(j => j.sessionId === wCrash && j.state === 'uncertain')
    for (const j of pending) await b.control({ kind: 'reconcile', id: j.id })

    await b.owner.say(wCrash, `断电重启后用户说一句 ${tag('b11-owner')}`)
    await assertOwnerRejected(b, wCrash, 'b11-cr-3', 'b11-leak', '断电崩溃在 claimed 后用户说 1 句')
  })

  it('B12 会话卸载并从完整日志续跑（resolveAgent restore）：纯桥会话续跑后不被误判，随后用户说话仍被抓到', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'b12')

    await b.unloadSessionPreservingLog(worker)
    await assertBridgeContinues(b, worker, 'b12-2', 'b12-after-resume', '纯桥工作会话卸载并续跑后')

    await b.owner.say(worker, `续跑后用户说话 ${tag('b12-owner')}`)
    await assertOwnerRejected(b, worker, 'b12-3', 'b12-leak', '续跑后用户说话')
  })

  it('B13 在途任务未结束时断电重启（user/message 已落盘）：重启后 reconcile 不得误判，用户说话必拦', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'b13')

    const gate = Promise.withResolvers<void>()
    b.on('b13-mid', hold('b13-mid', gate.promise))
    const r2 = await b.submit('b13-2', 'b13-mid', worker)
    await vi.waitFor(() => expect(b.sendsOf('b13-mid')).toHaveLength(1))

    // 发出后断电崩溃，然后释放旧流并重启。
    b.crashNow()
    gate.resolve()
    await b.agentOf(worker).whenIdle()
    await b.restartAfterCrash()

    const uncertain = b.journal().filter(j => j.id === r2.id && j.state === 'uncertain')
    expect(uncertain.length).toBe(1)
    await b.control({ kind: 'reconcile', id: r2.id })

    // 用户未说话 → 桥自己已落盘的那句不应被当成用户说的！
    await assertBridgeContinues(b, worker, 'b13-3', 'b13-ok', '断电重启并核实后无用户发言')

    // 现在用户说 1 句 → 必须抓到！
    await b.owner.say(worker, `核实后用户说话 ${tag('b13-owner')}`)
    await assertOwnerRejected(b, worker, 'b13-4', 'b13-leak', '断电重启核实后用户说话')
  })

  it('B14 正文指纹反向（不误杀）：含换行、引号、emoji、首尾空格、长文本的桥消息 & returnClaims 重放都不误判为用户', async () => {
    const b = await bridge()
    const tricky = `  第一行 "引号" \\反斜杠\\ 🚀\n第二行\t缩进\n${'x'.repeat(2048)} ${tag('b14-init')}  `
    const r1 = await b.submit('b14-1', 'b14-init', C.NEW, tricky)
    const [j1] = await b.settle([r1.id])
    expect(j1?.state).toBe('completed')
    const worker = b.sendsOf('b14-init')[0]!.sessionId

    // 再发一笔带复杂特殊字符的桥消息。
    const tricky2 = `  {"a":1,"b":"中文\\n换行"} 🎉 ${tag('b14-2')}  `
    const r2 = await b.submit('b14-2', 'b14-2', worker, tricky2)
    const [j2] = await b.settle([r2.id])
    expect(j2?.state).toBe('completed')

    // 模拟 pre-step 阶段抛出未捕获错误，触发真实 DSH `inbox.returnClaims()` 把桥自己的消息重新 splice 回 next-turn，
    // 随后我们清理掉它；桥自己的编号且正文未变，绝不可被当成用户说话！
    let failPreStep = true
    const ag = b.agentOf(worker)
    const off = (ag.ctx as { on(e: string, fn: (p: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void })
      .on('agent/pre-step', async (_p, next) => {
        if (failPreStep) {
          failPreStep = false
          throw new Error('SIMULATED_PRESTEP_CRASH_TRIGGER_RETURN_CLAIMS')
        }
        return next()
      })
    const r3 = await b.attempt({ kind: 'submit', requestId: 'b14-3', text: `触发归还 ${tag('b14-3')}`, sessionId: worker })
    if (r3.rejected === undefined) await b.settle([r3.id])
    off()
    ag.inbox.clear()
    await ag.whenIdle()

    await assertBridgeContinues(b, worker, 'b14-4', 'b14-ok', '特殊字符正文与 returnClaims 重放后无用户发言')
  })
})
