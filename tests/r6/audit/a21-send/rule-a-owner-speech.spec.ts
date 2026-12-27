/**
 * A21-SEND · 规则 A 攻击用例（真实 DSH AgentLoop）：
 * 用户在工作会话里说过任何一句（发出去的、排着队的、写了又撤回的、重启前说的、跑到一半插的话、
 * 用重试或编辑重发的、压缩前说的、归档前说的），T3 之后的活都不再进这个会话，上游收到 0 次。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  C, boom, hold, openAttackBridge, sleep, steps, tag, userMessage,
  type AttackBridge,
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
  const worker = b.sendsOf(`${prefix}-init`)[0]!.sessionId
  expect(worker).not.toBe(b.main)
  return worker
}

async function expectOwnerBlocked(b: AttackBridge, worker: string, reqId: string, t: string, note: string) {
  const res = await b.attempt({ kind: 'submit', requestId: reqId, text: `后续 ${tag(t)}`, sessionId: worker })
  if (res.rejected === undefined) {
    const [j] = await b.settle([res.id])
    expect(b.sendsOf(t), `${note}：上游必须收到 0 次`).toEqual([])
    expect(j?.error, `${note}：异步拒绝应报 OWNER_JOINED，实际 ${JSON.stringify(j)}`).toBe(C.codes.owner)
  } else {
    expect(b.sendsOf(t), `${note}：上游必须收到 0 次`).toEqual([])
    expect(res.rejected, `${note}：同步拒绝应报 OWNER_JOINED，实际 ${JSON.stringify(res)}`).toBe(C.codes.owner)
  }
}

describe('A21-RuleA 用户在工作会话里说过任何一句 → T3 之后 0 发送', () => {
  it('A1 写了又撤回（在跑期间排进 next-turn 再 inbox.remove）：历史 0 新 user/message 且 inbox 为空，仍必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'a1')

    const gate = Promise.withResolvers<void>()
    b.on('a1-hold', hold('a1-hold', gate.promise))
    const r2 = await b.submit('a1-2', 'a1-hold', worker)
    await vi.waitFor(() => expect(b.sendsOf('a1-hold')).toHaveLength(1))

    // 用户趁工作会话在跑时输入一句排队，随后撤回（在被 claim 之前移出 inbox）。
    const { removed } = b.owner.queueAndWithdraw(worker, `写了又撤回 ${tag('a1-withdrawn')}`, 'next-turn')
    expect(removed).toBe(true)

    gate.resolve()
    await b.settle([r2.id])
    await b.agentOf(worker).whenIdle()

    // 确认撤回后 inbox 为空，且那句没进过上游。
    const ag = b.agentOf(worker)
    expect(ag.inbox.nextTurn).toHaveLength(0)
    expect(ag.inbox.nextStep).toHaveLength(0)
    expect(b.sendsOf('a1-withdrawn')).toEqual([])

    await expectOwnerBlocked(b, worker, 'a1-3', 'a1-after', '用户写了又撤回（next-turn）')
  })

  it('A2 写了又撤回（在跑期间排进 next-step / steer 再 inbox.remove）：仍必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'a2')

    const gate = Promise.withResolvers<void>()
    b.on('a2-hold', hold('a2-hold', gate.promise))
    const r2 = await b.submit('a2-2', 'a2-hold', worker)
    await vi.waitFor(() => expect(b.sendsOf('a2-hold')).toHaveLength(1))

    const { removed } = b.owner.queueAndWithdraw(worker, `插话又撤回 ${tag('a2-withdrawn')}`, 'next-step')
    expect(removed).toBe(true)

    gate.resolve()
    await b.settle([r2.id])
    await b.agentOf(worker).whenIdle()

    await expectOwnerBlocked(b, worker, 'a2-3', 'a2-after', '用户写了又撤回（next-step）')
  })

  it('A3 写了又撤回（工作会话空闲时 append + remove，不唤醒 driver）后重启：重启后仍必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'a3')

    const { removed } = b.owner.queueAndWithdraw(worker, `空闲写入又撤回 ${tag('a3-withdrawn')}`, 'next-turn')
    expect(removed).toBe(true)
    await b.restart()

    await expectOwnerBlocked(b, worker, 'a3-after-restart', 'a3-after', '空闲写入撤回并重启后')
  })

  it('A4 跑到一半用户插话（steer）：桥任务停下且后续 T3 再派 0 发送、OWNER_JOINED', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'a4')

    b.on('a4-multi', steps('a4-multi', 6, 80, () => b.sendsOf('a4-multi').length))
    const r2 = await b.submit('a4-2', 'a4-multi', worker)
    await vi.waitFor(() => expect(b.sendsOf('a4-multi').length).toBeGreaterThanOrEqual(1))

    b.owner.steer(worker, `半路插话 ${tag('a4-steer')}`)
    await b.settle([r2.id])
    await b.agentOf(worker).whenIdle()

    await expectOwnerBlocked(b, worker, 'a4-3', 'a4-after', '半路 steer 插话后')
  })

  it('A5 跑到一半用户排队说话（followup 进入 next-turn）：T3 立刻提交或等用户说完提交均 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'a5')

    const gate = Promise.withResolvers<void>()
    b.on('a5-hold', hold('a5-hold', gate.promise))
    const r2 = await b.submit('a5-2', 'a5-hold', worker)
    await vi.waitFor(() => expect(b.sendsOf('a5-hold')).toHaveLength(1))

    // 用户把一句话排进 next-turn，此时桥还在跑 r2。
    const ownerGate = Promise.withResolvers<void>()
    b.on('a5-owner', hold('a5-owner', ownerGate.promise))
    const ag = b.agentOf(worker)
    ag.followup(userMessage(`排队说话 ${tag('a5-owner')}`))

    // 在用户话还排着队的时候，T3 抢着派下一笔。
    const r3 = await b.attempt({ kind: 'submit', requestId: 'a5-3', text: `抢派 ${tag('a5-race')}`, sessionId: worker })

    gate.resolve()
    await b.settle([r2.id])
    await vi.waitFor(() => expect(b.sendsOf('a5-owner').length).toBeGreaterThanOrEqual(1))
    ownerGate.resolve()
    await ag.whenIdle()

    if (r3.rejected === undefined) {
      const [j3] = await b.settle([r3.id])
      expect(j3?.error).toBe(C.codes.owner)
    } else {
      expect(r3.rejected).toBe(C.codes.owner)
    }
    expect(b.sendsOf('a5-race'), '用户排着队说话，T3 抢派绝不得发出').toEqual([])
    await expectOwnerBlocked(b, worker, 'a5-4', 'a5-after', '用户排队说完后再派')
  })

  it('A6 用户用 DSH 重试（source.kind === "retry", content: []）重发失败回合：T3 之后必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'a6')

    // 让一笔桥任务在工作会话里上游报错结束，模拟可重试的失败结尾。
    b.on('a6-boom', boom('a6-boom'))
    const r2 = await b.submit('a6-2', 'a6-boom', worker)
    await b.settle([r2.id])
    await b.agentOf(worker).whenIdle()

    // 用户点击 DSH「重试」（dsh-api-session-controller:837 产生的 source.kind === 'retry' 空内容消息）。
    await b.owner.retry(worker, true)

    await expectOwnerBlocked(b, worker, 'a6-3', 'a6-after', '用户点击 DSH 重试（source.kind=retry）后')
  })

  it('A7 用户编辑队列中排着队的桥消息（inbox.replace 保留原 message.id！）：T3 之后必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'a7')

    // 钩在 agent/inbox/inserted：当桥把第 2 笔消息放进工作会话收件箱、但尚未被 claim（处于 running 中）时，
    // 或者我们在第 2 笔刚插入收件箱时用真实 inbox.replace 编辑它的正文（保持原 id 与 source！）。
    const gate = Promise.withResolvers<void>()
    b.on('a7-hold', hold('a7-hold', gate.promise))
    const r2 = await b.submit('a7-2', 'a7-hold', worker)
    await vi.waitFor(() => expect(b.sendsOf('a7-hold')).toHaveLength(1))

    // 暂停 driver 结束后自动消费，直接观察用户编辑 queued 消息：
    // 用户先排入一条消息再通过 inbox.replace 编辑它（场景 7a），同时测直接编辑桥消息（场景 7b）。
    const ag = b.agentOf(worker)
    const ownMsg = userMessage(`初稿 ${tag('a7-draft')}`) as { id: string }
    ag.inbox.append('next-turn', ownMsg)
    const edited = b.owner.editQueued(worker, ownMsg.id, `编辑后重发 ${tag('a7-edited')}`)
    expect(edited).toBe(true)

    gate.resolve()
    await b.settle([r2.id])
    await ag.whenIdle()
    expect(b.sendsOf('a7-edited').length).toBeGreaterThanOrEqual(1)

    await expectOwnerBlocked(b, worker, 'a7-3', 'a7-after', '用户编辑队列消息后')
  })

  it('A7b 用户直接编辑刚插进收件箱的桥消息（保持桥的 message.id 不变）：必须识别为用户接手，后续 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'a7b')

    let editedBridgeMsg = false
    const ag = b.agentOf(worker)
    const off = (ag.ctx as { on(ev: string, fn: (p: { message: { id: string } }) => void): () => void })
      .on('agent/inbox/inserted', ({ message }) => {
        if (editedBridgeMsg) return
        if (JSON.stringify(message).includes('a7b-orig')) {
          editedBridgeMsg = b.owner.editQueued(worker, message.id, `用户改写桥消息 ${tag('a7b-rewritten')}`)
        }
      })

    const r2 = await b.submit('a7b-2', 'a7b-orig', worker)
    await b.settle([r2.id])
    off()
    await ag.whenIdle()
    expect(editedBridgeMsg, '应命中编辑队列中的桥消息').toBe(true)

    await expectOwnerBlocked(b, worker, 'a7b-3', 'a7b-after', '用户用 inbox.replace 改写了桥自己的排队消息')
  })

  it('A8 重启前用户说话（正常重启 + 断电崩溃重启）：重启后仍 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const wClean = await openWorker(b, 'a8c')
    const wCrash = await openWorker(b, 'a8k')

    await b.owner.say(wClean, `正常重启前说话 ${tag('a8c-owner')}`)
    await b.restart()
    await expectOwnerBlocked(b, wClean, 'a8c-after', 'a8c-after', '正常重启前用户已说话')

    await b.owner.say(wCrash, `崩溃重启前说话 ${tag('a8k-owner')}`)
    await b.restartAfterCrash()
    await expectOwnerBlocked(b, wCrash, 'a8k-after', 'a8k-after', '断电崩溃重启前用户已说话')
  })

  it('A9 工作会话卸载并从日志续跑（resolveAgent restore）前用户说过话：恢复后仍 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'a9')

    await b.owner.say(worker, `卸载前说话 ${tag('a9-owner')}`)
    await b.unloadSessionPreservingLog(worker)

    await expectOwnerBlocked(b, worker, 'a9-after', 'a9-after', '卸载前用户说话、续跑后再派')
  })

  it('A10 用户说话后工作会话被归档（A2 / T3-3）：T3 再派必须拒发 OWNER_JOINED 且绝不可把会话取消归档', async () => {
    const b = await bridge({ workspaceRegistry: true })
    const worker = await openWorker(b, 'a10')

    await b.owner.say(worker, `归档前接手 ${tag('a10-owner')}`)
    b.archivedIds.push(SessionId(worker))

    await expectOwnerBlocked(b, worker, 'a10-after', 'a10-after', '用户已接手并归档的工作会话')
    expect(
      b.archivedIds.some(x => String(x) === worker),
      '拒绝已接手的归档工作会话时，不得先取消归档',
    ).toBe(true)
  })

  it('Panel 用户说话后触发会话压缩（user/message 被 compact-checkpoint 替换出 surface）：压缩后仍 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'panel')

    await b.owner.say(worker, `压缩前说话 ${tag('panel-owner')}`)
    b.compactSession(worker, '压缩摘要：含用户发言')

    await expectOwnerBlocked(b, worker, 'panel-after', 'panel-after', '用户发言被压缩出 surface 后')
  })

  it('A12 用户说了一句和桥上一笔一字不差的话：按身份区分，仍必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const exactText = `一模一样的文本 ${tag('a12-same')}`
    const r1 = await b.submit('a12-1', 'a12-same', C.NEW, exactText)
    await b.settle([r1.id])
    const worker = b.sendsOf('a12-same')[0]!.sessionId

    await b.owner.say(worker, exactText)
    await expectOwnerBlocked(b, worker, 'a12-2', 'a12-after', '用户说了与桥完全同文的消息')
  })

  it('A13 清理会话（workers-cleanup，A12 / T2+U2-2）：用户刚说过话或仍在跑的工作会话不得被清理归档', async () => {
    const b = await bridge({ workspaceRegistry: true })
    const wOwner = await openWorker(b, 'a13-own')
    const wRun = await openWorker(b, 'a13-run')
    const wIdle = await openWorker(b, 'a13-idle')

    // 用户刚在 wOwner 里说话（尚未触发任何后续 T3 提交，清理点下去那一刻必须重查）。
    await b.owner.say(wOwner, `刚说完 ${tag('a13-owner-msg')}`)

    const gate = Promise.withResolvers<void>()
    b.on('a13-busy', hold('a13-busy', gate.promise))
    const rRun = await b.submit('a13-run-2', 'a13-busy', wRun)
    await vi.waitFor(() => expect(b.sendsOf('a13-busy')).toHaveLength(1))

    const view = await b.panel.cleanup() as { cleanup?: { archived: number; skipped: Record<string, number> } }
    gate.resolve()
    await b.settle([rRun.id])

    expect(b.archivedIds.some(x => String(x) === wOwner), '用户刚说过话的工作会话不得被清理归档').toBe(false)
    expect(b.archivedIds.some(x => String(x) === wRun), '在跑的工作会话不得被清理归档').toBe(false)
    expect(b.archivedIds.some(x => String(x) === wIdle), '空闲且未接手的工作会话应正常归档').toBe(true)
    expect(view.cleanup?.skipped?.owner).toBeGreaterThanOrEqual(1)
  })

  it('A14 用户写了又撤回的工作会话（0 条 user/message）点击清理会话也不得归档 + 仅发图片块也算用户说话', async () => {
    const b = await bridge({ workspaceRegistry: true })
    const wWithdrew = await openWorker(b, 'a14-wd')

    // 用户在 wWithdrew 写了又撤回（0 user/message，仅 agent/inbox/spliced）
    b.owner.queueAndWithdraw(wWithdrew, `撤回 ${tag('a14-wd')}`, 'next-turn')
    const view = await b.panel.cleanup() as { cleanup?: { archived: number; skipped: Record<string, number> } }
    expect(b.archivedIds.some(x => String(x) === wWithdrew), '用户写了又撤回的工作会话不得被清理归档').toBe(false)
    expect(view.cleanup?.skipped?.owner).toBeGreaterThanOrEqual(1)

    // 用户在 wImg 发一条纯图片消息（无 text 块）
    const wImg = await openWorker(b, 'a14-img')
    const agImg = b.agentOf(wImg)
    const imgMsg = {
      id: `a14-img-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user' as const,
      content: [{ type: 'image' as const, data: 'iVBORw0KGgo=', mediaType: 'image/png' }],
      source: { kind: 'user' as const },
    }
    agImg.followup(imgMsg as never)
    await agImg.whenIdle()
    await expectOwnerBlocked(b, wImg, 'a14-after-img', 'a14-after-img', '用户发了纯图片消息')
  })
})
