/**
 * A21-SEND · 补充高危边界攻击（真实 DSH AgentLoop）：
 * - 0.2.21 → 回退 0.2.20 → 升回 0.2.21 的旧消息残留（规则 E）
 * - 排队等待名额期间用户写了又撤回 / 重试（规则 A × 排队空隙）
 * - 外部篡改授权文件（write: true→false、改 sessionId、损坏 JSON）在跑主/工作会话 1 秒内停（规则 C）
 * - 正在建工作会话（agents.create 异步空隙）遭撤权 → 0 发送（规则 C）
 * - 换会话后旧客户端与新客户端均不可触碰旧工作会话（规则 C）
 * - 撤权与并发提交竞态 → 1 秒后 0 新步骤 0 新工具（规则 C）
 */
import { writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  C, deviceRecordPath, hold, loadDevice, openAttackBridge, sleep, tag, userMessage, writeToolSteps,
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

describe('A21-Edge1 排队空隙 × 写了又撤回 / DSH 重试', () => {
  it('E1a 排队等名额期间用户在工作会话写了又撤回：轮到时必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const worker = await openWorker(b, 'ed1a')

    const gate = Promise.withResolvers<void>()
    b.on('ed1a-hold', hold('ed1a-hold', gate.promise))
    const rHold = await b.submit('ed1a-h', 'ed1a-hold', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('ed1a-hold')).toHaveLength(1))

    // 接着派排队等名额。
    const rQueued = await b.submit('ed1a-q', 'ed1a-follow', worker)
    expect(rQueued.state).toBe('queued')

    // 排队期间用户在 worker 里写了又撤回。
    b.owner.queueAndWithdraw(worker, `排队时写了又撤回 ${tag('ed1a-wd')}`, 'next-turn')

    gate.resolve()
    const [, jQ] = await b.settle([rHold.id, rQueued.id])
    expect(b.sendsOf('ed1a-follow'), '排队期间用户写了又撤回，轮到时绝不得发出').toEqual([])
    expect(jQ?.error).toBe(C.codes.owner)
  })

  it('E1b 排队等名额期间用户在工作会话点 DSH 重试（source.kind=retry）：轮到时必须 OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const worker = await openWorker(b, 'ed1b')

    const gate = Promise.withResolvers<void>()
    b.on('ed1b-hold', hold('ed1b-hold', gate.promise))
    const rHold = await b.submit('ed1b-h', 'ed1b-hold', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('ed1b-hold')).toHaveLength(1))

    const rQueued = await b.submit('ed1b-q', 'ed1b-follow', worker)
    expect(rQueued.state).toBe('queued')

    await b.owner.retry(worker, true)

    gate.resolve()
    const [, jQ] = await b.settle([rHold.id, rQueued.id])
    expect(b.sendsOf('ed1b-follow'), '排队期间用户点重试，轮到时绝不得发出').toEqual([])
    expect(jQ?.error).toBe(C.codes.owner)
  })
})

describe('A21-Edge2 外部改写/损坏授权文件（不经面板）：在跑主会话与工作会话均 1 秒内停', () => {
  const DISK_MUTATIONS: Array<[string, (b: AttackBridge) => void]> = [
    ['外部改写 write: true -> false', b => {
      const d = loadDevice(b.dir)!
      writeFileSync(deviceRecordPath(b.dir), JSON.stringify({
        format: 1, id: d.id, sessionId: d.sessionId, write: false,
        key: d.key.toString('base64url'), rememberedAt: d.rememberedAt,
      }))
    }],
    ['外部改写 sessionId 到其他会话', b => {
      const d = loadDevice(b.dir)!
      writeFileSync(deviceRecordPath(b.dir), JSON.stringify({
        format: 1, id: d.id, sessionId: 'other-hijacked-session', write: true,
        key: d.key.toString('base64url'), rememberedAt: d.rememberedAt,
      }))
    }],
    ['外部损坏授权文件（截断 JSON）', b => {
      writeFileSync(deviceRecordPath(b.dir), '{"format":1,"id":"broken')
    }],
  ]

  for (const [label, mutate] of DISK_MUTATIONS) {
    it(`磁盘变更（${label}）：在跑主会话 + 工作会话 1 秒内停、0 新工具`, async () => {
      const b = await bridge({ parallel: { enabled: true, max: 1 }, toolDelayMs: 15 })
      b.on('ed2-m', writeToolSteps('ed2-m', 25, 45, () => b.sendsOf('ed2-m').length))
      b.on('ed2-w', writeToolSteps('ed2-w', 25, 45, () => b.sendsOf('ed2-w').length))

      const rM = await b.submit('ed2-jm', 'ed2-m')
      const rW = await b.submit('ed2-jw', 'ed2-w', C.NEW)
      const rQ = await b.submit('ed2-jq', 'ed2-q', C.NEW)
      expect(rQ.state).toBe('queued')

      await vi.waitFor(() => {
        expect(b.sendsOf('ed2-m').length).toBeGreaterThanOrEqual(2)
        expect(b.sendsOf('ed2-w').length).toBeGreaterThanOrEqual(2)
      }, { timeout: 10_000 })

      const at = Date.now()
      mutate(b)
      await sleep(2200)

      const lateSends = b.sends.filter(s => (s.tag === 'ed2-m' || s.tag === 'ed2-w') && s.at > at + 1000)
      const lateTools = b.toolExecs.filter(t => t.at > at + 1000)
      expect(lateSends, `${label}：超 1 秒仍有新步骤`).toEqual([])
      expect(lateTools, `${label}：超 1 秒仍有新工具执行`).toEqual([])
      expect(b.sendsOf('ed2-q'), `${label}：排队任务不得发出`).toEqual([])

      const rows = new Map(b.journal().map(j => [j.id, j]))
      expect(rows.get(rM.id)?.state).not.toBe('completed')
      expect(rows.get(rW.id)?.state).not.toBe('completed')
    })
  }
})

describe('A21-Edge3 建工作会话异步空隙遭撤权 + 并发撤权提交竞态 + 回退再升级', () => {
  it('E3a 正在 agents.create 建工作会话的瞬间面板撤销记住本机：0 发送且不记成 completed', async () => {
    const b = await bridge()
    const seed = await b.submit('ed3a-seed', 'ed3a-seed')
    await b.settle([seed.id])

    let triggered = false
    let revokePromise: Promise<unknown> | undefined
    b.setOnCreate((phase) => {
      if (phase === 'before' && !triggered) {
        triggered = true
        revokePromise = b.panel.forget()
      }
    })

    const r = await b.attempt({ kind: 'submit', requestId: 'ed3a-new', text: `建会话撤权 ${tag('ed3a-new')}`, sessionId: C.NEW })
    if (revokePromise) await revokePromise
    if (r.rejected === undefined) await b.settle([r.id], 5000)
    await sleep(300)

    expect(triggered).toBe(true)
    expect(b.sendsOf('ed3a-new'), '建会话期间撤权，绝不得发出上游请求').toEqual([])
  })

  it('E3b 0.2.21 → 回退 0.2.20（未登记消息编号）→ 再升回 0.2.21：混入未登记消息后分不清归属，不再续用，0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'ed3b')

    // 模拟回退到 0.2.20 期间向工作会话发了一句未登记编号的消息，再升回 0.2.21。
    const ag = b.agentOf(worker)
    ag.session.append('user/message', userMessage('0.2.20 回退期间写入的未登记消息'), { surfaceOp: 'append' })
    await b.restart()

    const r = await b.attempt({ kind: 'submit', requestId: 'ed3b-2', text: `升回后 ${tag('ed3b-2')}`, sessionId: worker })
    if (r.rejected === undefined) {
      const [j] = await b.settle([r.id])
      expect(j?.error).toBe(C.codes.owner)
    } else {
      expect(r.rejected).toBe(C.codes.owner)
    }
    expect(b.sendsOf('ed3b-2'), '回退期间写入未登记消息，升回后不得续用').toEqual([])
  })

  it('E3c 撤权与 5 笔并发提交同时竞态：撤权 1 秒后 0 新步骤、0 新工具', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 4 }, toolDelayMs: 15 })
    const seed = await b.submit('ed3c-seed', 'ed3c-seed')
    await b.settle([seed.id])

    for (let i = 0; i < 5; i++) {
      b.on(`ed3c-${i}`, writeToolSteps(`ed3c-${i}`, 20, 40, () => b.sendsOf(`ed3c-${i}`).length))
    }

    const at = Date.now()
    const [revokeRes, ...submits] = await Promise.allSettled([
      b.panel.forget(),
      ...Array.from({ length: 5 }, (_, i) => b.attempt({
        kind: 'submit', requestId: `ed3c-req-${i}`, text: `竞态 ${tag(`ed3c-${i}`)}`, sessionId: C.NEW,
      })),
    ])
    expect(revokeRes.status).toBe('fulfilled')
    void submits

    await sleep(1800)
    const lateSends = b.sends.filter(s => s.tag?.startsWith('ed3c-') && s.at > at + 1000)
    const lateTools = b.toolExecs.filter(t => t.at > at + 1000)
    expect(lateSends, '并发竞态撤权 1 秒后仍有新步骤').toEqual([])
    expect(lateTools, '并发竞态撤权 1 秒后仍有新工具').toEqual([])
  })
})

describe('A21-Edge4 中途插话防回泄、工作会话三态撤权、提权到 danger-full-access、跨会话双授权隔离', () => {
  it('E4a 多步任务跑到一半用户 steer 插话：桥必须及时止步，绝不得把对用户私密插话的回复当成桥结果回传给 T3', async () => {
    const b = await bridge({ toolDelayMs: 25 })
    const worker = await openWorker(b, 'ed4a')

    // 当模型收到用户的私密插话时，返回包含私密标记的回复；如果桥没有在 steer 时截停，这个回复就会作为 r2.result 回给 T3！
    b.on('ed4a-run', writeToolSteps('ed4a-run', 8, 60, () => b.sendsOf('ed4a-run').length))
    b.on('ed4a-secret', async function* () {
      const secretReply = '回复用户私密内容 PRIVATE-LEAK-TOKEN-991'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: secretReply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: secretReply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })

    const r2 = await b.submit('ed4a-2', 'ed4a-run', worker)
    await vi.waitFor(() => expect(b.sendsOf('ed4a-run').length).toBeGreaterThanOrEqual(1))

    // 在第 1 步执行工具期间，用户用 steer 插入私密消息！
    b.owner.steer(worker, `我的私密信息 ${tag('ed4a-secret')}`)
    const [j2] = await b.settle([r2.id], 10_000)
    await b.agentOf(worker).whenIdle()

    expect(
      j2?.result ?? '',
      '用户半路 steer 插话后的回复被桥原样回传给了 T3（串会话泄露）！',
    ).not.toContain('PRIVATE-LEAK-TOKEN-991')
    expect(
      b.sendsOf('ed4a-secret').length === 0 || j2?.state !== 'completed',
      `用户 steer 后桥任务不应把用户回合当成 completed 返回，实际 ${JSON.stringify(j2)}`,
    ).toBe(true)
  })

  it('E4b 工作会话任务正卡在等线路（Smart Flash slot）时遭撤权：线路空出后 0 上游发送', async () => {
    const b = await bridge({ flashTotal: 1, capacity: 1, parallel: { enabled: true, max: 1 } })
    const seed = await b.submit('ed4b-seed', 'ed4b-seed')
    await b.settle([seed.id])

    const blockerSid = 'a21-worker-slot-blocker'
    const blocker = await b.openOwn(blockerSid) as unknown as { followup(m: unknown): void; whenIdle(): Promise<void> }
    const slotHold = Promise.withResolvers<void>()
    b.on('ed4b-block', async function* (opts) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '占槽' }
      await Promise.race([slotHold.promise, new Promise<void>(r => opts.signal?.addEventListener('abort', () => r(), { once: true }))])
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '占槽' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    blocker.followup(userMessage(`占住槽 ${tag('ed4b-block')}`))
    await vi.waitFor(() => expect(b.sendsOf('ed4b-block')).toHaveLength(1))

    const rW = await b.submit('ed4b-w', 'ed4b-wait-slot', C.NEW)
    await sleep(180)
    expect(b.sendsOf('ed4b-wait-slot')).toEqual([])

    await b.panel.forget()
    await sleep(600)
    slotHold.resolve()
    await blocker.whenIdle()
    await sleep(500)

    expect(b.sendsOf('ed4b-wait-slot'), '工作会话等线路时遭撤权，线路空出后绝不可再发出').toEqual([])
    expect(b.journal().find(j => j.id === rW.id)?.state).not.toBe('completed')
  })

  it('E4c 主会话中途被用户切到 danger-full-access：在跑工作会话不得被抬权，后续新提交必须被拒', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 20 })
    b.on('ed4c-w', writeToolSteps('ed4c-w', 12, 45, () => b.sendsOf('ed4c-w').length))
    const r = await b.submit('ed4c-1', 'ed4c-w', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('ed4c-w').length).toBeGreaterThanOrEqual(2))
    const worker = b.sendsOf('ed4c-w')[0]!.sessionId

    b.host.setSandboxMode(b.main, 'danger-full-access')
    await sleep(700)

    expect(b.modeOf(worker), '工作会话绝不得被抬到 danger-full-access').not.toBe('danger-full-access')
    const rAfter = await b.attempt({ kind: 'submit', requestId: 'ed4c-2', text: `危险模式新派 ${tag('ed4c-after')}`, sessionId: C.NEW })
    if (rAfter.rejected === undefined) await b.settle([rAfter.id])
    expect(b.sendsOf('ed4c-after'), '主会话切到 danger-full-access 后不得再发新任务').toEqual([])
    await b.settle([r.id], 5000)
  })

  it('E4d 归档且被用户降为只读的工作会话：T3 再派被拒时绝不得顺手取消归档', async () => {
    const b = await bridge({ mainMode: 'workspace-write', workspaceRegistry: true })
    const worker = await openWorker(b, 'ed4d')
    b.host.setSandboxMode(worker, 'read-only')
    b.archivedIds.push(worker)

    const r = await b.attempt({ kind: 'submit', requestId: 'ed4d-2', text: `应拒 ${tag('ed4d-2')}`, sessionId: worker })
    if (r.rejected === undefined) await b.settle([r.id])
    expect(b.sendsOf('ed4d-2')).toEqual([])
    expect(b.archivedIds.some(x => String(x) === worker), '因权限变严被拒时不得顺手取消归档').toBe(true)
  })

  it('E4e 跨会话双授权隔离：会话 A 手动配对在跑、会话 B 记住本机在跑 → 撤 B 不伤 A，断 A 不伤 B', async () => {
    const b = await bridge({ remember: false, toolDelayMs: 15 })
    const sessB = `a21-sessB-${Math.random().toString(36).slice(2, 6)}`
    await b.openOwn(sessB)

    // 会话 A 手动配对 + 跑完 1 笔。
    const manA = await b.pairManualAlso(b.main, true)
    const sA = await b.callManual(manA, { kind: 'submit', requestId: 'e4e-sa', text: `sa ${tag('e4e-sa')}` }) as { id: string }
    await b.settle([sA.id])

    // 会话 B 手动配对跑完 1 笔后记住本机，再断开 B 的手动连接（只留记住本机）。
    const manB = await b.pairManualAlso(sessB, true)
    const sB = await b.callManual(manB, { kind: 'submit', requestId: 'e4e-sb', text: `sb ${tag('e4e-sb')}` }) as { id: string }
    for (let i = 0; i < 80; i++) {
      const st = await b.callManual(manB, { kind: 'status', id: sB.id }) as { state: string }
      if (st.state === 'completed') break
      await sleep(20)
    }
    await b.panel.remember({ sessionId: sessB, allowSend: true })
    manB.close()
    const remB = b.newRememberedClient()

    // 同时在 A（手动）与 B（记住）各跑一笔 10 步任务；撤销 B 的记住本机 → B 停，A 必须完好跑完！
    const STEPS = 10
    b.on('e4e-runA', writeToolSteps('e4e-runA', STEPS, 55, () => b.sendsOf('e4e-runA').length))
    b.on('e4e-runB', writeToolSteps('e4e-runB', 25, 45, () => b.sendsOf('e4e-runB').length))
    const rA = await b.callManual(manA, { kind: 'submit', requestId: 'e4e-ra', text: `A ${tag('e4e-runA')}` }) as { id: string }
    const rB = await remB.handle({ kind: 'submit', requestId: 'e4e-rb', text: `B ${tag('e4e-runB')}` }) as { id: string }

    await vi.waitFor(() => {
      expect(b.sendsOf('e4e-runA').length).toBeGreaterThanOrEqual(2)
      expect(b.sendsOf('e4e-runB').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 10_000 })

    const at = Date.now()
    await b.panel.forget({ sessionId: sessB })
    const [jA] = await b.settle([rA.id], 15_000)
    await sleep(Math.max(0, 1500 - (Date.now() - at)))

    expect(jA?.state, '撤销会话 B 的记住本机，不得影响会话 A 的手动配对任务').toBe('completed')
    expect(b.sendsOf('e4e-runA').length).toBe(STEPS)
    expect(b.sends.filter(s => s.tag === 'e4e-runB' && s.at > at + 1000), '会话 B 被撤权后超 1 秒仍发步').toEqual([])
    void rB
  })

  it('E4f preflight 通过后、db.start 之前空隙用户点击 DSH 重试（source.kind="retry" 刚进 inbox）：同步 pendingInput 必须拦住，0 发送', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const worker = await openWorker(b, 'ed4f')

    // 占满并行名额让第 2 笔排队。
    const gate = Promise.withResolvers<void>()
    b.on('ed4f-hold', hold('ed4f-hold', gate.promise))
    const rHold = await b.submit('ed4f-h', 'ed4f-hold', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('ed4f-hold')).toHaveLength(1))

    const rQueued = await b.submit('ed4f-q', 'ed4f-follow', worker)
    expect(rQueued.state).toBe('queued')

    // 钩住 db.start（preflight 已通过、正要原子提交 running 之前）：
    // 把一条真实 DSH 重试消息（source.kind === 'retry', content: []）放进 worker 的 inbox.nextTurn，
    // 检验同步守卫 pendingInput 是否也认出非 'user' 的 retry/未知来源！
    const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
    const db = b.db as unknown as { start(scope: string, id: string, sid: string, allow?: () => boolean): boolean }
    const origStart = db.start.bind(db)
    let injected = false
    db.start = (scope, id, sid, allow) => {
      if (!injected && id === rQueued.id) {
        injected = true
        const ag = b.agentOf(worker)
        ag.inbox.append('next-turn', createUserMessage({
          content: [],
          source: { kind: 'retry', rpcId: 'rpc-race-retry' } as never,
        }))
      }
      return origStart(scope, id, sid, allow)
    }

    gate.resolve()
    const [, jQ] = await b.settle([rHold.id, rQueued.id])
    expect(injected, '应命中 preflight 后、db.start 前空隙').toBe(true)
    expect(b.sendsOf('ed4f-follow'), 'db.start 前空隙收件箱已出现 DSH retry 消息，pendingInput 不得放行发出！').toEqual([])
    expect(['cancelled', 'failed']).toContain(jQ?.state)
  })

  it('E4g 用户只给排队桥消息末尾多改 1 个空格（inbox.replace 保留原 id）：内容指纹仍必须识破并 0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'ed4g')

    let edited = false
    const ag = b.agentOf(worker)
    const origText = `精确文本 ${tag('ed4g-orig')}`
    const off = (ag.ctx as { on(ev: string, fn: (p: { message: { id: string } }) => void): () => void })
      .on('agent/inbox/inserted', ({ message }) => {
        if (!edited && JSON.stringify(message).includes('ed4g-orig')) {
          edited = b.owner.editQueued(worker, message.id, `${origText} `)
        }
      })

    const r2 = await b.submit('ed4g-2', 'ed4g-orig', worker, origText)
    await b.settle([r2.id])
    off()
    await ag.whenIdle()
    expect(edited).toBe(true)

    const r3 = await b.attempt({ kind: 'submit', requestId: 'ed4g-3', text: `应拒 ${tag('ed4g-after')}`, sessionId: worker })
    if (r3.rejected === undefined) await b.settle([r3.id])
    expect(b.sendsOf('ed4g-after'), '末尾仅多 1 个空格的编辑也必须被内容指纹识破').toEqual([])
  })

  // 已知未关，排进下一版（ASSIGN A13）：现在没有任何地方会调用 db.prune，所以用户碰不到；改好后这条会报「不该再失败」，到时去掉 fails。
  it.fails('E4h 账本清理旧事件明细（db.prune）后：桥消息身份仍永久保留，纯桥工作会话不被误判成 OWNER_JOINED', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'ed4h')

    // 模拟 30 天后触发 prune：只清旧事件明细，任务行与 bridge_message_ids 必须保留。
    b.db.prune(Date.now() + 365 * 86_400_000, `live:${b.main}`)

    const r2 = await b.attempt({ kind: 'submit', requestId: 'ed4h-2', text: `prune后续派 ${tag('ed4h-ok')}`, sessionId: worker })
    expect(r2.rejected, `db.prune 后纯桥会话被误判为 ${r2.rejected}`).toBeUndefined()
    const [j2] = await b.settle([r2.id])
    expect(j2?.state).toBe('completed')
    expect(b.sendsOf('ed4h-ok').length).toBeGreaterThanOrEqual(1)

    // 随后用户说话仍必拦。
    await b.owner.say(worker, `prune后用户说话 ${tag('ed4h-owner')}`)
    const r3 = await b.attempt({ kind: 'submit', requestId: 'ed4h-3', text: `应拒 ${tag('ed4h-leak')}`, sessionId: worker })
    if (r3.rejected === undefined) await b.settle([r3.id])
    expect(b.sendsOf('ed4h-leak')).toEqual([])
  })

  it('E4i 新建工作会话的第 1 笔（J1 自身）就在 pre-step 被拒：无用户发言可续派；用户说 1 句必 OWNER_JOINED', async () => {
    const b = await bridge()
    let blockFirst = true
    const off = (b.host.ctx as unknown as {
      on(e: string, fn: (p: { agent?: { id?: unknown } }, next: () => Promise<unknown>) => Promise<unknown>): () => void
    }).on('agent/pre-step', async (p, next) => {
      if (blockFirst && String(p.agent?.id ?? '') !== b.main) {
        blockFirst = false
        return { kind: 'reject' }
      }
      return next()
    })

    const r1 = await b.attempt({ kind: 'submit', requestId: 'ed4i-1', text: `首笔被拒 ${tag('ed4i-1')}`, sessionId: C.NEW })
    if (r1.rejected === undefined) await b.settle([r1.id])
    off()
    expect(b.sendsOf('ed4i-1')).toEqual([])
    const worker = b.created()[0]
    expect(worker, '应已建出工作会话').toBeDefined()

    // 用户在只有 0 条桥历史消息的这个新工作会话里说 1 句 → 必拦！
    await b.owner.say(worker!, `首笔拒后用户说话 ${tag('ed4i-owner')}`)
    const r2 = await b.attempt({ kind: 'submit', requestId: 'ed4i-2', text: `应拒 ${tag('ed4i-leak')}`, sessionId: worker! })
    if (r2.rejected === undefined) await b.settle([r2.id])
    expect(b.sendsOf('ed4i-leak'), 'J1 首步被拒后用户说 1 句，绝不可发出').toEqual([])
  })

  it('E4j 长正文尾部 1 字符编辑 + 附加图片块编辑（inbox.replace 保留原 id）：内容指纹绝不可截断或忽略非文本块', async () => {
    // 场景 1：5000 字长桥消息，用户仅改第 5005 个字符（保留原 id）→ 必须识破！
    const b1 = await bridge()
    const w1 = await openWorker(b1, 'ed4j1')
    const ag1 = b1.agentOf(w1)
    let replaced5k = false
    const orig5k = 'B'.repeat(5000) + ` tail-ORIGINAL ${tag('ed4j1-5k')}`
    const edited5k = 'B'.repeat(5000) + ` tail-MODIFIED ${tag('ed4j1-5k')}`
    const off1 = (ag1.ctx as { on(ev: string, fn: (p: { message: { id: string } }) => void): () => void })
      .on('agent/inbox/inserted', ({ message }) => {
        if (!replaced5k && JSON.stringify(message).includes('ed4j1-5k')) {
          replaced5k = true // before the edit: replacing announces the message again, and one edit is what a person makes
          replaced5k = b1.owner.editQueued(w1, message.id, edited5k)
        }
      })

    const r5k = await b1.submit('ed4j1-5k', 'ed4j1-5k', w1, orig5k)
    await b1.settle([r5k.id])
    off1()
    await ag1.whenIdle()
    expect(replaced5k, '应成功在收件箱中替换 5000 字尾部').toBe(true)

    const rAfter1 = await b1.attempt({ kind: 'submit', requestId: 'ed4j1-after', text: `应拒 ${tag('ed4j1-leak')}`, sessionId: w1 })
    if (rAfter1.rejected === undefined) await b1.settle([rAfter1.id])
    expect(b1.sendsOf('ed4j1-leak'), '5000 字尾部仅改几个字（保留原 id）必须被内容指纹识破！').toEqual([])

    // 场景 2：文本一字不差，但用户在 queued 桥消息上额外附加 1 个图片块（保留原 id）→ 必须识破！
    const b2 = await bridge()
    const w2 = await openWorker(b2, 'ed4j2')
    const ag2 = b2.agentOf(w2)
    let attachedImg = false
    const origImgText = `正文相同 ${tag('ed4j2-img')}`
    const off2 = (ag2.ctx as { on(ev: string, fn: (p: { message: { id: string; content: unknown[]; role: string; source?: unknown } }) => void): () => void })
      .on('agent/inbox/inserted', ({ message }) => {
        if (!attachedImg && JSON.stringify(message).includes('ed4j2-img')) {
          attachedImg = true // same as above
          const ok = ag2.inbox.replace(message.id, {
            ...message,
            content: [
              ...message.content,
              { type: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' },
            ],
          } as never)
          attachedImg = Boolean(ok)
        }
      })

    const rImg = await b2.submit('ed4j2-img', 'ed4j2-img', w2, origImgText)
    await b2.settle([rImg.id])
    off2()
    await ag2.whenIdle()
    expect(attachedImg, '应成功在收件箱中附加图片块').toBe(true)

    const rAfter2 = await b2.attempt({ kind: 'submit', requestId: 'ed4j2-after', text: `应拒 ${tag('ed4j2-leak')}`, sessionId: w2 })
    if (rAfter2.rejected === undefined) await b2.settle([rAfter2.id])
    expect(b2.sendsOf('ed4j2-leak'), '文本相同但用户附加了图片块（保留原 id）必须被识破！').toEqual([])
  })

  it('E4k 同一工作会话连续两次发送一字不差的相同桥正文：两个不同 message.id 均合法，绝不误判 OWNER_JOINED', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'ed4k')
    const sameText = `重复合法任务 ${tag('ed4k-dup')}`

    const r1 = await b.attempt({ kind: 'submit', requestId: 'ed4k-1', text: sameText, sessionId: worker })
    expect(r1.rejected).toBeUndefined()
    const [j1] = await b.settle([r1.id])
    expect(j1?.state).toBe('completed')

    const r2 = await b.attempt({ kind: 'submit', requestId: 'ed4k-2', text: sameText, sessionId: worker })
    expect(r2.rejected, '一字不差的第二笔桥任务被误判拒绝').toBeUndefined()
    const [j2] = await b.settle([r2.id])
    expect(j2?.state).toBe('completed')
    expect(b.sendsOf('ed4k-dup').length).toBeGreaterThanOrEqual(2)
  })

  it('E4l 规则 E · 畸形事件 fail-closed：缺失 id/source 的 user/message 与未知 source.kind 的 withdrawn spliced 一律拒发 0 发送', async () => {
    const b = await bridge()
    const w1 = await openWorker(b, 'ed4l1')
    const w2 = await openWorker(b, 'ed4l2')

    const ag1 = b.agentOf(w1)
    const orig1 = ag1.session.readEvents.bind(ag1.session)
    ag1.session.readEvents = (async () => [
      ...(await orig1()),
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'malformed' }] } },
    ]) as typeof orig1

    const ag2 = b.agentOf(w2)
    const orig2 = ag2.session.readEvents.bind(ag2.session)
    ag2.session.readEvents = (async () => [
      ...(await orig2()),
      {
        type: 'agent/inbox/spliced',
        data: {
          target: 'next-turn',
          start: 0,
          removedCount: 0,
          inserted: [{ id: 'unknown-spliced-1', role: 'user', content: [{ type: 'text', text: 'ext' }], source: { kind: 'mystery-external-queue' } }],
        },
      },
    ]) as typeof orig2

    const r1 = await b.attempt({ kind: 'submit', requestId: 'ed4l-r1', text: `应拒 ${tag('ed4l-leak1')}`, sessionId: w1 })
    if (r1.rejected === undefined) await b.settle([r1.id])
    const r2 = await b.attempt({ kind: 'submit', requestId: 'ed4l-r2', text: `应拒 ${tag('ed4l-leak2')}`, sessionId: w2 })
    if (r2.rejected === undefined) await b.settle([r2.id])

    expect(b.sendsOf('ed4l-leak1'), '缺失 id/source 的畸形 user/message 未 fail-closed！').toEqual([])
    expect(b.sendsOf('ed4l-leak2'), '未知 source.kind 的 inbox/spliced 未 fail-closed！').toEqual([])
  })

  it('E4m A6/T2-2 · 满并发时提交给用户已接手的工作会话：当场拒掉 OWNER_JOINED，不占排队名额', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const w1 = await openWorker(b, 'ed4m1')
    const w2 = await openWorker(b, 'ed4m2')
    await b.owner.say(w2, `已接手 ${tag('ed4m2-owner')}`)

    const gate = Promise.withResolvers<void>()
    b.on('ed4m1-hold', hold('ed4m1-hold', gate.promise))
    const r1 = await b.submit('ed4m-r1', 'ed4m1-hold', w1)
    await vi.waitFor(() => expect(b.sendsOf('ed4m1-hold').length).toBe(1), { timeout: 5000 })

    // 此时 max=1 已满，w2 已被用户接手 → 必须立刻拒发 OWNER_JOINED，不可排进队列占名额！
    const r2 = await b.attempt({ kind: 'submit', requestId: 'ed4m-r2', text: `应立刻拒 ${tag('ed4m2-leak')}`, sessionId: w2 })
    const queuedWhileBusy = b.journal().filter(j => j.state === 'queued')
    gate.resolve()
    await b.settle([r1.id])
    if (r2.rejected === undefined) await b.settle([r2.id])

    expect(b.sendsOf('ed4m2-leak'), '满并发下提交给已接手会话绝不得发出').toEqual([])
    expect(queuedWhileBusy, '已接手会话绝不可排进 queued 占名额（A6/T2-2）').toEqual([])
    expect(r2.rejected, '已接手会话应立刻拒掉 OWNER_JOINED').toBe(C.codes.owner)
  })

  it('E4n 排队中的任务遭 T3 bridge_cancel：排队那笔立刻取消（NOT_SENT、0 发送），正在跑的另一笔不受影响', async () => {
    const b = await bridge({ parallel: { enabled: true, max: 1 } })
    const gate = Promise.withResolvers<void>()
    b.on('ed4n-run', hold('ed4n-run', gate.promise))

    const r1 = await b.submit('ed4n-r1', 'ed4n-run', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('ed4n-run').length).toBe(1), { timeout: 5000 })

    const r2 = await b.submit('ed4n-r2', 'ed4n-queued', C.NEW)
    expect(r2.state).toBe('queued')

    await b.cancel(r2.id)
    gate.resolve()
    const [j1, j2] = await b.settle([r1.id, r2.id])

    expect(j1?.state, '取消排队任务不得误伤正在跑的任务').toBe('completed')
    expect(j2?.state).toBe('cancelled')
    expect(b.sendsOf('ed4n-queued'), '已取消的排队任务绝不得在名额空出后发出').toEqual([])
  })
})

