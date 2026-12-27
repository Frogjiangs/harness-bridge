/**
 * A21-SEND · 主控点名五处高危边界专项攻击（真实 DSH AgentLoop）：
 * ① 消息编号在交给 DSH 前登记：登记后、写进对话前取消/崩溃 → 再续派/再升级/混入未登记消息；
 * ② 归档工作会话先读后判：读历史过程中用户刚好说话 → 0 发送、OWNER_JOINED、不取消归档；
 * ③ 读不出历史（短暂读失败一次）：当笔拒发（fail-closed）但绝不可永久把好好的会话锁死成 OWNER_JOINED；
 * ④ DSH 自己续跑、压缩、标题生成、runtime-context、developer/message 写进去的消息算谁的；
 * ⑤ 撤权那一刻任务正好在等线路（slot 排队）、等首字（流已开未出字）、等工具返回（toolGate）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createDeveloperMessage, createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  C, openAttackBridge, sleep, tag, userMessage, writeToolSteps,
  type AttackBridge,
} from './kit.ts'

vi.setConfig({ testTimeout: 60_000 })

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

describe('A21-Probe① 消息编号预登记后、写进对话前取消或崩溃 → 再续派 / 再升级', () => {
  it('P1a 预登记编号后在 followup 前抛错/取消（消息未写入 DSH），无用户发言再续派应正常通过；若用户发言 1 句则必抓 OWNER_JOINED', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'p1a')

    // 钩住 agent.followup 第一次调用让其直接抛错（模拟编号已记账本、交给 DSH 前失败/取消）。
    const ag = b.agentOf(worker)
    const origFollowup = ag.followup.bind(ag)
    let failOnce = true
    ag.followup = (msg: unknown) => {
      if (failOnce) {
        failOnce = false
        throw new Error('SIMULATED_PRE_ENQUEUE_ABORT')
      }
      return origFollowup(msg)
    }

    const rFail = await b.attempt({ kind: 'submit', requestId: 'p1a-fail', text: `未入队 ${tag('p1a-fail')}`, sessionId: worker })
    if (rFail.rejected === undefined) await b.settle([rFail.id])
    expect(b.sendsOf('p1a-fail')).toEqual([])

    // 未有用户发言：再续派不得误判为用户接手，应能正常完成！
    const rOk = await b.attempt({ kind: 'submit', requestId: 'p1a-ok', text: `恢复续派 ${tag('p1a-ok')}`, sessionId: worker })
    expect(rOk.rejected, `预登记未落盘后无用户发言，不应被误判: ${JSON.stringify(rOk)}`).toBeUndefined()
    const [jOk] = await b.settle([rOk.id])
    expect(jOk?.state).toBe('completed')

    // 随后用户说 1 句：多余的预登记编号绝不可抵消用户这 1 句！
    await b.owner.say(worker, `用户说一句 ${tag('p1a-owner')}`)
    const rAfter = await b.attempt({ kind: 'submit', requestId: 'p1a-after', text: `应被拒 ${tag('p1a-after')}`, sessionId: worker })
    if (rAfter.rejected === undefined) {
      const [jAfter] = await b.settle([rAfter.id])
      expect(jAfter?.error).toBe(C.codes.owner)
    } else {
      expect(rAfter.rejected).toBe(C.codes.owner)
    }
    expect(b.sendsOf('p1a-after'), '预登记未落盘的编号绝不可抵消用户发言').toEqual([])
  })

  it('P1b 混入旧版/未登记编号的消息 + 一条新版已登记消息（升级残留场景）：只要有任意一条历史 user/message 不在桥编号集合中，仍必拒 OWNER_JOINED', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'p1b')

    // 往这个已经拥有 0.2.21 编号记录的工作会话里，塞进一条没有在桥账本登记的普通 user/message（模拟升级残留或未记录来源）。
    const ag = b.agentOf(worker)
    ag.session.append('user/message', userMessage('未登记的旧版或外部消息'), { surfaceOp: 'append' })

    const res = await b.attempt({ kind: 'submit', requestId: 'p1b-2', text: `续派 ${tag('p1b-2')}`, sessionId: worker })
    if (res.rejected === undefined) {
      const [j] = await b.settle([res.id])
      expect(j?.error).toBe(C.codes.owner)
    } else {
      expect(res.rejected).toBe(C.codes.owner)
    }
    expect(b.sendsOf('p1b-2')).toEqual([])
  })
})

describe('A21-Probe② 归档工作会话先读后判：读历史过程中用户刚好说话', () => {
  it('P2 归档工作会话在 readEvents 异步返回空隙用户刚好说话：必须 0 发送、OWNER_JOINED，且不得留成已取消归档', async () => {
    const b = await bridge({ workspaceRegistry: true })
    const worker = await openWorker(b, 'p2')

    // 先归档工作会话。
    b.archivedIds.push(SessionId(worker))

    // 钩住 readEvents：在桥读完旧历史、正要判断并决定是否反归档的那一瞬间，用户往会话里发了一句话！
    const ag = b.agentOf(worker)
    const origRead = ag.session.readEvents.bind(ag.session)
    let injected = false
    let ownerIdle: Promise<void> | undefined
    ag.session.readEvents = async () => {
      const evs = await origRead()
      if (!injected) {
        injected = true
        ag.followup(userMessage(`读历史空隙里用户说话 ${tag('p2-owner')}`))
        ownerIdle = ag.whenIdle()
      }
      return evs
    }

    const r2 = await b.attempt({ kind: 'submit', requestId: 'p2-2', text: `竞态续派 ${tag('p2-race')}`, sessionId: worker })
    if (r2.rejected === undefined) {
      const [j2] = await b.settle([r2.id])
      expect(j2?.error, `读空隙用户说话应记 OWNER_JOINED，实际 ${JSON.stringify(j2)}`).toBe(C.codes.owner)
    } else {
      expect(r2.rejected).toBe(C.codes.owner)
    }
    if (ownerIdle) await ownerIdle

    expect(injected, '应命中归档工作会话 readEvents 异步空隙').toBe(true)
    expect(b.sendsOf('p2-race'), '读历史过程中用户已说话，T3 绝不可发出').toEqual([])
    expect(b.archivedIds.some(x => String(x) === worker), '读历史空隙用户说话后，归档工作会话不应被错误反归档').toBe(true)
  })
})

describe('A21-Probe③ 短暂读不出历史：当笔 fail-closed 拒发，但绝不可永久把健康会话关成 OWNER_JOINED', () => {
  it('P3 readEvents 偶发抛错 1 次后恢复（用户从未说话）：第 2 笔拒发 0 发送，第 3 笔恢复后必须能正常继续！', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'p3')

    // 让 readEvents 连续失败 3 次（覆盖单次提交内的短暂重试），然后恢复正常。
    const ag = b.agentOf(worker)
    const origRead = ag.session.readEvents.bind(ag.session)
    let failCount = 3
    ag.session.readEvents = async () => {
      if (failCount > 0) {
        failCount--
        throw new Error('TRANSIENT_IO_GLITCH')
      }
      return origRead()
    }

    // 第 2 笔：历史暂时读不出 → 必须停住并 0 发送（规则 E）。
    const r2 = await b.attempt({ kind: 'submit', requestId: 'p3-2', text: `偶发失败 ${tag('p3-glitch')}`, sessionId: worker })
    if (r2.rejected === undefined) await b.settle([r2.id])
    expect(b.sendsOf('p3-glitch'), '读不出历史时当笔必须 0 发送').toEqual([])

    // 现在历史完全恢复可读（且用户从未说过话），再派第 3 笔！
    failCount = 0
    const r3 = await b.attempt({ kind: 'submit', requestId: 'p3-3', text: `恢复后正常派 ${tag('p3-recover')}`, sessionId: worker })
    expect(
      r3.rejected,
      `偶发读历史失败一次就把好好的会话永久锁成 ${r3.rejected} 是缺陷！`,
    ).toBeUndefined()
    const [j3] = await b.settle([r3.id])
    expect(j3?.state, `恢复后第 3 笔应正常完成，实际 ${JSON.stringify(j3)}`).toBe('completed')
    expect(b.sendsOf('p3-recover').length).toBeGreaterThanOrEqual(1)
  })
})

describe('A21-Probe④ DSH 自己续跑、压缩、标题生成、runtime-context、developer/message 写进去的消息算谁的', () => {
  it('P4a 标题事件（session/title）+ runtime-context + developer/message + 压缩（compact-checkpoint）+ 卸载续跑全走一遍：不被误判为用户', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'p4a')
    const ag = b.agentOf(worker)

    // 1. DSH 写入 session/title（模拟自动标题生成）。
    try { ag.session.append('session/title', { title: '自动生成的标题' }) } catch {}

    // 2. DSH 写入 runtime-context（source.kind === 'runtime-context' 的 user/message）。
    ag.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<system-reminder>runtime context updated</system-reminder>' }],
      source: { kind: 'runtime-context', form: 'snapshot', sections: [] } as never,
    }), { surfaceOp: 'append' })

    // 3. DSH 写入 developer/message（tool-registry 变更）。
    try {
      ag.session.append('developer/message', {
        turn: 1,
        step: 1,
        message: createDeveloperMessage({
          source: { kind: 'tool-registry' } as never,
          content: [{ type: 'tool-addition', toolName: 'write_probe' } as never],
        }),
      }, { surfaceOp: 'append' })
    } catch {}

    // 4. 真实 DSH 压缩（compact-checkpoint）。
    b.compactSession(worker, 'DSH 自动压缩摘要')

    // 5. 卸载并从日志续跑（resolveAgent restore）。
    await b.unloadSessionPreservingLog(worker)

    // 全部都是 DSH 自己写入的 → T3 续派必须正常完成，不得误判成 OWNER_JOINED！
    const sendsBefore = b.sends.filter(s => s.sessionId === worker).length
    const r2 = await b.attempt({ kind: 'submit', requestId: 'p4a-2', text: `系统消息后 ${tag('p4a-ok')}`, sessionId: worker })
    expect(r2.rejected, `DSH 自身消息被误判为 ${r2.rejected}`).toBeUndefined()
    const [j2] = await b.settle([r2.id])
    expect(j2?.state).toBe('completed')
    expect(b.sends.filter(s => s.sessionId === worker).length).toBeGreaterThan(sendsBefore)
  })
})

describe('A21-Probe⑤ 撤权那一刻任务正好在：等线路（slot）、等首字（stream-open）、等工具返回（toolGate）', () => {
  const REVOKES: Array<[string, (b: AttackBridge) => Promise<unknown> | unknown]> = [
    ['面板撤销记住本机（forgetDevice）', b => b.panel.forget()],
    ['面板改成只读（remember allowSend:false）', b => b.panel.remember({ allowSend: false })],
    ['外部删掉授权文件', b => b.deleteDeviceFileExternally()],
  ]

  for (const [label, doRevoke] of REVOKES) {
    it(`P5a 等线路（Smart Flash slot 排队中）遭 ${label}（主会话）：1 秒内撤回，线路空出后 0 上游发送`, async () => {
      // 容量设 1：先让一个工作会话占满 Smart Flash 唯一的线路名额，再往主会话提交任务使其卡在 acquire/slot 等待里！
      const b = await bridge({ flashTotal: 1, capacity: 1, parallel: { enabled: true, max: 1 } })
      const seed = await b.submit('p5a-seed', 'p5a-seed')
      await b.settle([seed.id])

      // 占住唯一线路槽（用主会话以外的用户自有会话，避免撤权顺便把占槽会话停掉，这样更严苛！）。
      const blockerSid = 'a21-slot-blocker'
      const blocker = await b.openOwn(blockerSid) as unknown as { followup(m: unknown): void; whenIdle(): Promise<void> }
      const slotHold = Promise.withResolvers<void>()
      b.on('p5a-block', async function* (opts) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '占槽' }
        await Promise.race([slotHold.promise, new Promise<void>(r => opts.signal?.addEventListener('abort', () => r(), { once: true }))])
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '占槽' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
      blocker.followup(userMessage(`占住唯一槽 ${tag('p5a-block')}`))
      await vi.waitFor(() => expect(b.sendsOf('p5a-block')).toHaveLength(1))

      // 现在往主会话提交任务：它会通过 preflight 进 AgentLoop，然后卡在 Smart Flash 的 acquire/slot 等待里（尚未发出任何上游请求！）
      const rMain = await b.submit('p5a-main', 'p5a-wait-slot')
      await sleep(180)
      expect(b.sendsOf('p5a-wait-slot'), '应正卡在等线路槽，尚未发出').toEqual([])

      // 在等线路那一刻撤权！
      const revAt = Date.now()
      await doRevoke(b)
      await sleep(700)

      // 放开占槽任务让线路空出来！如果主会话任务没在撤权时被中止，它此刻就会立刻抢到槽发出上游请求！
      slotHold.resolve()
      await blocker.whenIdle()
      await sleep(600)

      expect(b.sendsOf('p5a-wait-slot'), `${label}（等线路中）：线路空出后绝不可再发出上游请求！`).toEqual([])
      const row = b.journal().find(j => j.id === rMain.id)
      expect(row?.state, `${label}：等线路被撤权的任务不得记成 completed`).not.toBe('completed')
      expect(Date.now() - revAt).toBeLessThan(5000)
    })

    it(`P5b 等首字（LLM stream 已打开但未吐出首字）遭 ${label}（主会话）：1 秒内中止流、0 后续步骤`, async () => {
      const b = await bridge()
      const seed = await b.submit('p5b-seed', 'p5b-seed')
      await b.settle([seed.id])

      let streamEntered = false
      let signalAbortedAt: number | undefined
      const firstTokenGate = Promise.withResolvers<void>()
      b.on('p5b-ttft', async function* (opts) {
        streamEntered = true
        opts.signal?.addEventListener('abort', () => { signalAbortedAt = Date.now() }, { once: true })
        // 死等首字（不吐任何 chunk），直到 gate 打开或被 abort！
        await Promise.race([
          firstTokenGate.promise,
          new Promise<void>(r => {
            if (opts.signal?.aborted) r()
            else opts.signal?.addEventListener('abort', () => r(), { once: true })
          }),
        ])
        opts.signal?.throwIfAborted()
        yield { type: 'block-start', index: 0, blockType: 'text' } as StreamChunk
        yield { type: 'text-delta', index: 0, text: '绝不该吐出的首字' } as StreamChunk
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '绝不该吐出的首字' } } as StreamChunk
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
      })

      const rMain = await b.submit('p5b-main', 'p5b-ttft')
      await vi.waitFor(() => expect(streamEntered).toBe(true), { timeout: 5000 })

      const revAt = Date.now()
      await doRevoke(b)

      await vi.waitFor(() => expect(signalAbortedAt, `${label}：等首字时流 signal 未在 1 秒内 abort`).toBeDefined(), { timeout: 1200 })
      expect(signalAbortedAt! - revAt, `${label}：等首字 abort 耗时超过 1000ms`).toBeLessThan(1000)

      firstTokenGate.resolve()
      await sleep(300)
      const row = b.journal().find(j => j.id === rMain.id)
      expect(row?.state).not.toBe('completed')
    })

    it(`P5c 等工具返回（卡在 write_probe toolGate）遭 ${label}（主会话）：1 秒内中止工具信号、0 后续步骤与工具`, async () => {
      const b = await bridge({ toolDelayMs: 0 })
      const seed = await b.submit('p5c-seed', 'p5c-seed')
      await b.settle([seed.id])

      const toolGate = Promise.withResolvers<void>()
      let toolEntered = false
      let toolAbortedAt: number | undefined
      b.setToolGate(toolGate.promise)
      b.setOnWriteProbe((_rec, exec) => {
        toolEntered = true
        exec.signal?.addEventListener('abort', () => { toolAbortedAt = Date.now() }, { once: true })
      })

      // 为了能在进入 toolGate 之前观察到 toolEntered，我们在 write_probe 外再设一层：
      // 直接用 writeToolSteps，把 toolGate 放在 onWriteProbe 回调里等！
      b.setToolGate(undefined)
      b.setOnWriteProbe(async (_rec, exec) => {
        if (!toolEntered) {
          toolEntered = true
          exec.signal?.addEventListener('abort', () => { toolAbortedAt = Date.now() }, { once: true })
          await Promise.race([
            toolGate.promise,
            new Promise<void>(r => {
              if (exec.signal?.aborted) r()
              else exec.signal?.addEventListener('abort', () => r(), { once: true })
            }),
          ])
        }
      })

      b.on('p5c-tool', writeToolSteps('p5c-tool', 15, 30, () => b.sendsOf('p5c-tool').length))
      const rMain = await b.submit('p5c-main', 'p5c-tool')
      await vi.waitFor(() => expect(toolEntered).toBe(true), { timeout: 5000 })

      const revAt = Date.now()
      await doRevoke(b)

      await vi.waitFor(() => expect(toolAbortedAt, `${label}：等工具返回时 exec.signal 未在 1 秒内 abort`).toBeDefined(), { timeout: 1200 })
      expect(toolAbortedAt! - revAt, `${label}：等工具 abort 耗时超过 1000ms`).toBeLessThan(1000)

      // 放开 toolGate，确认绝不会继续推进下一步 LLM 或下一次工具执行！
      toolGate.resolve()
      await sleep(1200)
      const lateSends = b.sends.filter(s => s.tag === 'p5c-tool' && s.at > revAt + 1000)
      const lateTools = b.toolExecs.filter(t => t.sessionId === b.main && t.at > revAt + 1000)
      expect(lateSends, `${label}：工具被中止后又发了新步骤`).toEqual([])
      expect(lateTools, `${label}：工具被中止后又执行了新工具`).toEqual([])
      const row = b.journal().find(j => j.id === rMain.id)
      expect(row?.state).not.toBe('completed')
    })
  }
})
