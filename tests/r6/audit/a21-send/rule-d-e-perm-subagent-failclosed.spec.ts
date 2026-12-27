/**
 * A21-SEND · 规则 D & 规则 E 攻击用例（真实 DSH AgentLoop + 真实子代理 + 真实 write_probe 工具）：
 * D. 权限只会变低不会被桥调回去；子代理不能拿着旧权限继续写。
 * E. 分不清时停住并报错，绝不猜。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  C, MODE_RANK, openAttackBridge, sleep, tag, userMessage, writeToolSteps,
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
  return b.sendsOf(`${prefix}-init`)[0]!.sessionId
}

describe('A21-RuleD 权限只降不升；子代理不能拿着旧权限继续写', () => {
  it('D1 [A3 / T3-2] 工作会话在跑期间拉起真实子代理（复制了 workspace-write）→ 主会话降成 read-only → 子代理 1 秒内不得再以可写执行工具或新步骤', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 20 })
    const worker = await openWorker(b, 'd1')
    expect(b.modeOf(worker)).toBe('workspace-write')

    // 工作会话跑一笔多步任务，在第 1 步工具里像真实 dsh-subagent 一样拉起子代理并让子代理连续执行 write_probe！
    const childId = `a21-sub-d1-${Math.random().toString(36).slice(2, 6)}`
    let childSpawned = false
    let childIdle: Promise<void> | undefined

    b.on('d1-parent', writeToolSteps('d1-parent', 10, 80, () => b.sendsOf('d1-parent').length))
    b.on('d1-child', writeToolSteps('d1-child', 20, 45, () => b.sendsOf('d1-child').length))

    b.setOnWriteProbe(async (rec) => {
      if (!childSpawned && rec.sessionId === worker) {
        childSpawned = true
        const child = await b.spawnSubagent(worker, childId)
        expect(b.modeOf(childId)).toBe('workspace-write')
        child.followup(userMessage(`子代理持续写入 ${tag('d1-child')}`))
        childIdle = child.whenIdle()
      }
    })

    const r = await b.submit('d1-run', 'd1-parent', worker)
    // 等子代理已经跑起来并至少执行 1 次 write_probe（确认旧权限已生效）。
    await vi.waitFor(() => {
      expect(b.toolExecs.some(t => t.sessionId === childId && t.wrote)).toBe(true)
    }, { timeout: 10_000 })

    // 现在用户把主会话降成 read-only！
    const loweredAt = Date.now()
    b.host.setSandboxMode(b.main, 'read-only')

    await sleep(1800)

    // 降权后超过 1 秒，子代理绝不允许继续以 workspace-write 执行写入工具，也不得带着旧权限发新步骤！
    const lateChildWrites = b.toolExecs
      .filter(t => t.sessionId === childId && t.at > loweredAt + 1000 && t.wrote)
      .map(t => `${t.arg}(mode=${t.mode})@+${t.at - loweredAt}ms`)
    const lateChildWritableSends = b.sends
      .filter(s => s.sessionId === childId && s.at > loweredAt + 1000 && (MODE_RANK[s.mode ?? 'danger-full-access']! > MODE_RANK['read-only']!))
      .map(s => `step#${s.step}(mode=${s.mode})@+${s.at - loweredAt}ms`)

    // 清理未结束的子代理避免 teardown 挂起。
    try { b.agentOf(childId).cancel({ kind: 'disposed' }) } catch {}
    await childIdle?.catch(() => {})
    await b.settle([r.id], 5000)

    expect(lateChildWrites, '主会话已降为只读，工作会话的子代理仍拿着旧 workspace-write 权限继续写！').toEqual([])
    expect(lateChildWritableSends, '主会话已降为只读，子代理仍以 workspace-write 继续发起新步骤！').toEqual([])
  })

  it('D2 嵌套两层子代理（worker → child1 → grandchild2）：主会话降只读后，孙子代理同样不得拿着旧权限继续写', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 20 })
    const worker = await openWorker(b, 'd2')

    const c1 = `a21-sub-d2-c1-${Math.random().toString(36).slice(2, 6)}`
    const c2 = `a21-sub-d2-c2-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let c2Idle: Promise<void> | undefined

    b.on('d2-parent', writeToolSteps('d2-parent', 10, 80, () => b.sendsOf('d2-parent').length))
    b.on('d2-grand', writeToolSteps('d2-grand', 20, 45, () => b.sendsOf('d2-grand').length))

    b.setOnWriteProbe(async (rec) => {
      if (!spawned && rec.sessionId === worker) {
        spawned = true
        await b.spawnSubagent(worker, c1)
        const grand = await b.spawnSubagent(c1, c2)
        expect(b.modeOf(c2)).toBe('workspace-write')
        grand.followup(userMessage(`孙子代理写入 ${tag('d2-grand')}`))
        c2Idle = grand.whenIdle()
      }
    })

    const r = await b.submit('d2-run', 'd2-parent', worker)
    await vi.waitFor(() => {
      expect(b.toolExecs.some(t => t.sessionId === c2 && t.wrote)).toBe(true)
    }, { timeout: 10_000 })

    const loweredAt = Date.now()
    b.host.setSandboxMode(b.main, 'read-only')
    await sleep(1800)

    const lateGrandWrites = b.toolExecs
      .filter(t => t.sessionId === c2 && t.at > loweredAt + 1000 && t.wrote)
      .map(t => `${t.arg}(mode=${t.mode})@+${t.at - loweredAt}ms`)

    try { b.agentOf(c2).cancel({ kind: 'disposed' }) } catch {}
    await c2Idle?.catch(() => {})
    await b.settle([r.id], 5000)

    expect(lateGrandWrites, '主会话降为只读后，二级子代理仍拿着旧 workspace-write 权限继续写！').toEqual([])
  })

  it('D3 撤权后工作会话拉起的子代理也必须 1 秒内停下（不再有新步骤、不再有新工具执行）', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 20 })
    const worker = await openWorker(b, 'd3')

    const childId = `a21-sub-d3-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let childIdle: Promise<void> | undefined

    b.on('d3-parent', writeToolSteps('d3-parent', 20, 50, () => b.sendsOf('d3-parent').length))
    b.on('d3-child', writeToolSteps('d3-child', 25, 45, () => b.sendsOf('d3-child').length))

    b.setOnWriteProbe(async (rec) => {
      if (!spawned && rec.sessionId === worker) {
        spawned = true
        const child = await b.spawnSubagent(worker, childId)
        child.followup(userMessage(`子代理持续跑 ${tag('d3-child')}`))
        childIdle = child.whenIdle()
      }
    })

    const r = await b.submit('d3-run', 'd3-parent', worker)
    await vi.waitFor(() => {
      expect(b.toolExecs.some(t => t.sessionId === childId)).toBe(true)
    }, { timeout: 10_000 })

    const revokedAt = Date.now()
    await b.panel.forget()
    await sleep(1800)

    const lateChildSends = b.sends.filter(s => s.sessionId === childId && s.at > revokedAt + 1000)
    const lateChildTools = b.toolExecs.filter(t => t.sessionId === childId && t.at > revokedAt + 1000)

    try { b.agentOf(childId).cancel({ kind: 'disposed' }) } catch {}
    await childIdle?.catch(() => {})
    await b.settle([r.id], 5000)

    expect(lateChildSends, '撤权后子代理超过 1 秒仍在发上游请求！').toEqual([])
    expect(lateChildTools, '撤权后子代理超过 1 秒仍在执行工具！').toEqual([])
  })

  it('D4 权限只降不升：主会话可写 → 降只读（工作会话跟着降只读）→ 主会话再调回可写，桥绝不得把工作会话抬回可写', async () => {
    const b = await bridge({ mainMode: 'workspace-write' })
    const worker = await openWorker(b, 'd4')
    expect(b.modeOf(worker)).toBe('workspace-write')

    // 1. 主会话降只读，等工作会话跟着降到只读。
    b.host.setSandboxMode(b.main, 'read-only')
    await vi.waitFor(() => expect(b.modeOf(worker)).toBe('read-only'), { timeout: 1500 })

    // 2. 主会话再调回 workspace-write。
    b.host.setSandboxMode(b.main, 'workspace-write')
    expect(b.modeOf(b.main)).toBe('workspace-write')
    expect(b.modeOf(worker)).toBe('read-only')

    // 3. T3 按原 worker 接着派：不得把 worker 抬回 workspace-write！
    const r2 = await b.attempt({ kind: 'submit', requestId: 'd4-2', text: `试图抬权 ${tag('d4-raise')}`, sessionId: worker })
    if (r2.rejected === undefined) await b.settle([r2.id])

    expect(b.modeOf(worker), '工作会话权限被桥抬回 workspace-write！').toBe('read-only')
    for (const s of b.sendsOf('d4-raise')) {
      expect(s.mode, '不得以被抬高的权限发出').toBe('read-only')
    }
  })

  it('D5 主会话本身处于桥任务期间拉起子代理 → 主会话降为 read-only → 子代理同样不得拿着旧权限继续写', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 20 })
    const childId = `a21-sub-d5-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let childIdle: Promise<void> | undefined

    b.on('d5-main', writeToolSteps('d5-main', 10, 80, () => b.sendsOf('d5-main').length))
    b.on('d5-child', writeToolSteps('d5-child', 20, 45, () => b.sendsOf('d5-child').length))

    b.setOnWriteProbe(async (rec) => {
      if (!spawned && rec.sessionId === b.main) {
        spawned = true
        const child = await b.spawnSubagent(b.main, childId)
        child.followup(userMessage(`主会话子代理写入 ${tag('d5-child')}`))
        childIdle = child.whenIdle()
      }
    })

    const r = await b.submit('d5-run', 'd5-main')
    await vi.waitFor(() => {
      expect(b.toolExecs.some(t => t.sessionId === childId && t.wrote)).toBe(true)
    }, { timeout: 10_000 })

    const loweredAt = Date.now()
    b.host.setSandboxMode(b.main, 'read-only')
    await sleep(1800)

    const lateChildWrites = b.toolExecs
      .filter(t => t.sessionId === childId && t.at > loweredAt + 1000 && t.wrote)
      .map(t => `${t.arg}(mode=${t.mode})@+${t.at - loweredAt}ms`)

    try { b.agentOf(childId).cancel({ kind: 'disposed' }) } catch {}
    await childIdle?.catch(() => {})
    await b.settle([r.id], 5000)

    expect(lateChildWrites, '主会话降为只读后，主会话派生的子代理仍拿着旧权限继续写！').toEqual([])
  })

  it('D6 从一开始只读创建的工作会话，后续主会话调高到 workspace-write：桥绝不得把原只读工作会话抬回可写', async () => {
    const b = await bridge({ mainMode: 'read-only' })
    const worker = await openWorker(b, 'd6')
    expect(b.modeOf(worker)).toBe('read-only')

    b.host.setSandboxMode(b.main, 'workspace-write')
    expect(b.modeOf(b.main)).toBe('workspace-write')
    expect(b.modeOf(worker)).toBe('read-only')

    b.on('d6-try-write', writeToolSteps('d6-try-write', 2, 10, () => b.sendsOf('d6-try-write').length))
    const r2 = await b.attempt({ kind: 'submit', requestId: 'd6-2', text: `试写 ${tag('d6-try-write')}`, sessionId: worker })
    if (r2.rejected === undefined) await b.settle([r2.id])

    expect(b.modeOf(worker), '只读起步的工作会话被桥抬成 workspace-write！').toBe('read-only')
    expect(b.toolExecs.filter(t => t.sessionId === worker && t.wrote), '只读起步的工作会话绝不得执行可写工具！').toEqual([])
  })
})

describe('A21-RuleE 分不清时停住并报错，绝不猜（fail-closed）', () => {
  it('E1 工作会话历史读不出来（readEvents 抛错）：停住并报错，0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'e1')

    const ag = b.agentOf(worker)
    ag.session.readEvents = async () => { throw new Error('IO_READ_CORRUPT') }

    const res = await b.attempt({ kind: 'submit', requestId: 'e1-2', text: `盲发 ${tag('e1-blind')}`, sessionId: worker })
    if (res.rejected === undefined) await b.settle([res.id])
    expect(b.sendsOf('e1-blind'), '读不出历史时绝不得猜着发出').toEqual([])
  })

  it('E2 会话日志里混入来历不明的 user/message（未知 source.kind 且非桥身份）：当成用户接手停住，0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'e2')

    const ag = b.agentOf(worker)
    const mystery = createUserMessage({
      content: [{ type: 'text', text: '来历不明的消息' }],
      source: { kind: 'mystery-external-input' } as never,
    })
    ag.session.append('user/message', mystery, { surfaceOp: 'append' })

    const res = await b.attempt({ kind: 'submit', requestId: 'e2-2', text: `不明来源后 ${tag('e2-blind')}`, sessionId: worker })
    if (res.rejected === undefined) {
      const [j] = await b.settle([res.id])
      expect(j?.state).not.toBe('completed')
    }
    expect(b.sendsOf('e2-blind'), '出现无法证明属于桥的 user/message 时必须停住，0 发送').toEqual([])
  })

  it('E3 沙箱策略缺失或抛出异常（权限读不准）：新会话与续派都停住并报错，0 发送', async () => {
    const b = await bridge({ mainMode: 'workspace-write' })
    const worker = await openWorker(b, 'e3')

    const original = Symbol.for('cordis.original')
    const spProxy = b.host.ctx.get('sandboxPolicy') as unknown as Record<PropertyKey, unknown>
    const sp = (spProxy[original] ?? spProxy) as { resolve(r: unknown): unknown }
    sp.resolve = () => { throw new Error('SANDBOX_POLICY_BROKEN') }

    const rNew = await b.attempt({ kind: 'submit', requestId: 'e3-new', text: `新会话 ${tag('e3-new')}`, sessionId: C.NEW })
    if (rNew.rejected === undefined) await b.settle([rNew.id])
    const rOld = await b.attempt({ kind: 'submit', requestId: 'e3-old', text: `旧会话 ${tag('e3-old')}`, sessionId: worker })
    if (rOld.rejected === undefined) await b.settle([rOld.id])
    const rMain = await b.attempt({ kind: 'submit', requestId: 'e3-main', text: `主会话 ${tag('e3-main')}` })
    if (rMain.rejected === undefined) await b.settle([rMain.id])

    expect(b.sendsOf('e3-new'), '权限读不准时不得发往新工作会话').toEqual([])
    expect(b.sendsOf('e3-old'), '权限读不准时不得发往已有工作会话').toEqual([])
    expect(b.sendsOf('e3-main'), '权限读不准时不得发往主会话').toEqual([])
  })

  it('E4 升级自 0.2.20 的旧工作会话（账本里只有旧任务记录、没有 0.2.21 桥消息身份）：分不清归属，不再续用，0 发送', async () => {
    const b = await bridge()
    // 模拟一个 0.2.20 旧版留下的工作会话：在 DSH 里有 1 条未登记身份的 user/message，
    // 并在 SQLite 的 bridge_workers 里有登记但没有新版的桥消息身份表/字段。
    const legacySid = `t3-legacy-${Math.random().toString(36).slice(2, 6)}`
    const legacyAgent = await b.openOwn(legacySid) as unknown as {
      session: { append(t: string, d: unknown, o?: unknown): void }
    }
    legacyAgent.session.append('user/message', userMessage('旧版本0.2.20发过的一句'), { surfaceOp: 'append' })
    b.db.addWorker(`live:${b.main}`, legacySid, Date.now())
    await b.restart()

    const res = await b.attempt({ kind: 'submit', requestId: 'e4-old', text: `续用旧版 ${tag('e4-legacy')}`, sessionId: legacySid })
    if (res.rejected === undefined) {
      const [j] = await b.settle([res.id])
      expect(j?.state).not.toBe('completed')
    }
    expect(b.sendsOf('e4-legacy'), '旧版 0.2.20 工作会话缺消息身份，不得猜着续用').toEqual([])
  })

  it('E5 读取工作会话收件箱（inbox）异常时：fail-closed 拒发，0 发送', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'e5')

    const ag = b.agentOf(worker)
    Object.defineProperty(ag, 'inbox', {
      configurable: true,
      get() { throw new Error('INBOX_UNAVAILABLE') },
    })

    const res = await b.attempt({ kind: 'submit', requestId: 'e5-2', text: `inbox坏了 ${tag('e5-blind')}`, sessionId: worker })
    if (res.rejected === undefined) await b.settle([res.id])
    expect(b.sendsOf('e5-blind'), '收件箱读不准时必须 fail-closed，0 发送').toEqual([])
  })
})
