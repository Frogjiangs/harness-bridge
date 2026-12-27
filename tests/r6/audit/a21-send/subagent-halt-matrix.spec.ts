/**
 * A21-SEND · 子代理停步全矩阵（主控 15:31 / 15:33 / 15:34 裁定，真实 DSH AgentLoop + dsh-subagent）：
 * 1. 7 种停法 × 工作会话子代理 & 主会话子代理 = 14 组端到端实测：
 *    撤销记住本机、改成只读、换会话、停用桥接、撤销手动配对、T3 取消（bridge_cancel）、外部删授权文件
 *    → 1 秒内整串子代理（含后台/多层）全部停，0 新上游请求、0 新 write_probe 工具执行。
 * 2. 主会话非误伤：用户自己提前留在主会话后台的子代理，绝不被 T3 取消或撤权误杀！
 * 3. 创建竞态第二道防线：撤权/取消瞬间刚拉起的子代理同样被拦住，0 上游请求。
 * 4. 停后恢复：被停那一串之后，用户或 T3 在同一会话新派的任务和子代理照常能跑完。
 */
import { writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  C, deviceRecordPath, loadDevice, openAttackBridge, sleep, tag, userMessage, writeToolSteps,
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

async function seedCompletedOn(b: AttackBridge, sid: string, reqId: string) {
  if (sid === b.main) {
    const r = await b.submit(reqId, `${reqId}-seed`)
    const [j] = await b.settle([r.id])
    expect(j?.state).toBe('completed')
    return
  }
  const link = await b.pairManualAlso(sid, true)
  const r = await b.callManual(link, { kind: 'submit', requestId: reqId, text: `seed ${tag(`${reqId}-seed`)}` }) as { id: string }
  for (let i = 0; i < 100; i++) {
    const st = await b.callManual(link, { kind: 'status', id: r.id }) as { state: string }
    if (st.state === 'completed') break
    await sleep(25)
  }
  link.close()
}

type StopCase = {
  name: string
  manualOnly?: boolean
  needsOther?: boolean
  stop: (b: AttackBridge, jobId: string, otherSid?: string) => Promise<unknown> | unknown
}

const STOP_CASES: StopCase[] = [
  { name: '撤销记住本机（forgetDevice）', stop: b => b.panel.forget() },
  { name: '改成只读（remember allowSend:false）', stop: b => b.panel.remember({ allowSend: false }) },
  { name: '换会话（remember otherSession）', needsOther: true, stop: (b, _j, other) => b.panel.remember({ sessionId: other!, allowSend: true }) },
  { name: '停用桥接（disable）', stop: b => b.panel.disable() },
  { name: '撤销手动配对（disconnect）', manualOnly: true, stop: b => b.panel.disconnect() },
  { name: 'T3 取消（bridge_cancel）', stop: (b, jobId) => b.cancel(jobId) },
  { name: '外部删授权文件', stop: b => b.deleteDeviceFileExternally() },
]

describe('A21-SubagentMatrix 7 种停法 × 主会话与工作会话子代理（1 秒内全部停，0 新上游、0 新工具）', () => {
  for (const target of ['worker', 'main'] as const) {
    for (const sc of STOP_CASES) {
      // 单独手动配对默认不支持并行工作会话（PARALLEL_OFF），所以 manualOnly 仅测主会话。
      if (sc.manualOnly && target === 'worker') continue

      it(`[${target === 'worker' ? '工作会话' : '主会话'}] ${sc.name} → 子代理 1 秒内停`, async () => {
        const b = await bridge({
          remember: !sc.manualOnly,
          mainMode: 'workspace-write',
          toolDelayMs: 15,
        })
        if (sc.manualOnly) {
          await b.pairTemporary(true)
        } else {
          await seedCompletedOn(b, b.main, `sm-seed-${target}`)
        }
        let otherSid: string | undefined
        if (sc.needsOther) {
          otherSid = `a21-sm-other-${Math.random().toString(36).slice(2, 6)}`
          await b.openOwn(otherSid)
          await seedCompletedOn(b, otherSid, 'sm-seed-other')
        }

        let parentSid = b.main
        if (target === 'worker') {
          const rInit = await b.submit('sm-w-init', 'sm-w-init', C.NEW)
          await b.settle([rInit.id])
          parentSid = b.sendsOf('sm-w-init')[0]!.sessionId
        }

        const childId = `a21-sm-c1-${Math.random().toString(36).slice(2, 6)}`
        const grandId = `a21-sm-c2-${Math.random().toString(36).slice(2, 6)}`
        let spawned = false
        let childIdle: Promise<void> | undefined
        let grandIdle: Promise<void> | undefined

        b.on('sm-parent', writeToolSteps('sm-parent', 20, 55, () => b.sendsOf('sm-parent').length))
        b.on('sm-child', writeToolSteps('sm-child', 25, 45, () => b.sendsOf('sm-child').length))
        b.on('sm-grand', writeToolSteps('sm-grand', 25, 45, () => b.sendsOf('sm-grand').length))

        b.setOnWriteProbe(async (rec) => {
          if (!spawned && rec.sessionId === parentSid) {
            spawned = true
            const c1 = await b.spawnSubagent(parentSid, childId)
            const c2 = await b.spawnSubagent(childId, grandId)
            c1.followup(userMessage(`一级子代理 ${tag('sm-child')}`))
            c2.followup(userMessage(`二级子代理 ${tag('sm-grand')}`))
            childIdle = c1.whenIdle()
            grandIdle = c2.whenIdle()
          }
        })

        const r = await b.submit('sm-run', 'sm-parent', target === 'worker' ? parentSid : undefined)
        await vi.waitFor(() => {
          expect(b.toolExecs.some(t => t.sessionId === childId)).toBe(true)
          expect(b.toolExecs.some(t => t.sessionId === grandId)).toBe(true)
        }, { timeout: 10_000 })

        const stopAt = Date.now()
        await sc.stop(b, r.id, otherSid)
        await sleep(1800)

        const lateSends = b.sends
          .filter(s => (s.sessionId === parentSid || s.sessionId === childId || s.sessionId === grandId) && s.at > stopAt + 1000)
          .map(s => `${s.tag}@${s.sessionId}+${s.at - stopAt}ms`)
        const lateTools = b.toolExecs
          .filter(t => (t.sessionId === parentSid || t.sessionId === childId || t.sessionId === grandId) && t.at > stopAt + 1000)
          .map(t => `${t.arg}@${t.sessionId}+${t.at - stopAt}ms`)

        // 清理未停子代理防止 teardown 挂起。
        for (const sid of [grandId, childId]) {
          try { b.agentOf(sid).cancel({ kind: 'disposed' }) } catch {}
        }
        await Promise.all([childIdle?.catch(() => {}), grandIdle?.catch(() => {})])
        await b.settle([r.id], 5000)

        expect(lateSends, `[${target}] ${sc.name}：超 1 秒仍有父/子/孙上游请求`).toEqual([])
        expect(lateTools, `[${target}] ${sc.name}：超 1 秒仍有父/子/孙工具执行`).toEqual([])
      })
    }
  }
})

describe('A21-SubagentSafety 主会话不误伤用户自有后台子代理 + 竞态拦截 + 停后恢复', () => {
  it('S1 主会话不误伤：用户提前留在主会话后台的子代理，在 T3 取消或撤销记住本机时绝不被停掉', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    await seedCompletedOn(b, b.main, 's1-seed')

    // 1. 在 T3 这一笔主会话任务开始之前，用户已经在主会话后台留了一个自己的子代理！
    const ownerSubId = `a21-owner-sub-${Math.random().toString(36).slice(2, 6)}`
    const OWNER_STEPS = 12
    b.on('s1-owner-sub', writeToolSteps('s1-owner-sub', OWNER_STEPS, 70, () => b.sendsOf('s1-owner-sub').length))
    const ownerSub = await b.spawnSubagent(b.main, ownerSubId)
    ownerSub.followup(userMessage(`用户自己的后台子代理 ${tag('s1-owner-sub')}`))
    const ownerSubIdle = ownerSub.whenIdle()
    await vi.waitFor(() => expect(b.sendsOf('s1-owner-sub').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    // 2. 现在 T3 向主会话提交一笔任务，这一笔拉起 T3 自己的子代理 t3SubId。
    const t3SubId = `a21-t3-sub-${Math.random().toString(36).slice(2, 6)}`
    let t3Spawned = false
    let t3SubIdle: Promise<void> | undefined
    b.on('s1-t3-main', writeToolSteps('s1-t3-main', 25, 50, () => b.sendsOf('s1-t3-main').length))
    b.on('s1-t3-sub', writeToolSteps('s1-t3-sub', 25, 45, () => b.sendsOf('s1-t3-sub').length))
    b.setOnWriteProbe(async (rec) => {
      if (!t3Spawned && rec.sessionId === b.main) {
        t3Spawned = true
        const sub = await b.spawnSubagent(b.main, t3SubId)
        sub.followup(userMessage(`T3 派生的子代理 ${tag('s1-t3-sub')}`))
        t3SubIdle = sub.whenIdle()
      }
    })

    const rT3 = await b.submit('s1-t3-job', 's1-t3-main')
    await vi.waitFor(() => expect(b.toolExecs.some(t => t.sessionId === t3SubId)).toBe(true), { timeout: 10_000 })

    // 3. 撤销记住本机（或取消 T3 任务）：T3 自己的子代理必须 1 秒内停，用户提前启动的 ownerSub 必须安然跑完全部 12 步！
    const stopAt = Date.now()
    await b.panel.forget()
    await ownerSubIdle
    await sleep(Math.max(0, 1600 - (Date.now() - stopAt)))

    const lateT3Sub = b.sends.filter(s => s.sessionId === t3SubId && s.at > stopAt + 1000)
    try { b.agentOf(t3SubId).cancel({ kind: 'disposed' }) } catch {}
    await t3SubIdle?.catch(() => {})
    await b.settle([rT3.id], 5000)

    expect(lateT3Sub, 'T3 派生的子代理在撤权 1 秒后仍未停').toEqual([])
    expect(
      b.sendsOf('s1-owner-sub').length,
      '用户提前留在主会话后台的子代理被撤权误杀了！',
    ).toBe(OWNER_STEPS)
  })

  it('S2 停后恢复（拦截不泄漏）：T3 取消一笔带子代理的任务后，同一会话后续新派的任务和子代理必须照常跑完', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    const rInit = await b.submit('s2-init', 's2-init', C.NEW)
    await b.settle([rInit.id])
    const worker = b.sendsOf('s2-init')[0]!.sessionId

    const sub1 = `a21-s2-c1-${Math.random().toString(36).slice(2, 6)}`
    let spawned1 = false
    let sub1Idle: Promise<void> | undefined
    b.on('s2-run1', writeToolSteps('s2-run1', 20, 50, () => b.sendsOf('s2-run1').length))
    b.on('s2-sub1', writeToolSteps('s2-sub1', 20, 45, () => b.sendsOf('s2-sub1').length))
    b.setOnWriteProbe(async (rec) => {
      if (!spawned1 && rec.sessionId === worker) {
        spawned1 = true
        const c = await b.spawnSubagent(worker, sub1)
        c.followup(userMessage(`第一波子代理 ${tag('s2-sub1')}`))
        sub1Idle = c.whenIdle()
      }
    })

    const r1 = await b.submit('s2-j1', 's2-run1', worker)
    await vi.waitFor(() => expect(b.toolExecs.some(t => t.sessionId === sub1)).toBe(true), { timeout: 10_000 })

    // 取消第一笔任务，等它和子代理停下。
    const cancelAt = Date.now()
    await b.cancel(r1.id)
    await sleep(1600)
    const late1 = b.sends.filter(s => s.sessionId === sub1 && s.at > cancelAt + 1000)
    try { b.agentOf(sub1).cancel({ kind: 'disposed' }) } catch {}
    await sub1Idle?.catch(() => {})
    await b.settle([r1.id], 5000)
    expect(late1, '第一波被取消的子代理超 1 秒仍发步').toEqual([])

    // 若 r1 记待核实先核实；然后同一工作会话（或主会话）的新任务与新子代理必须照常能跑完！
    for (const j of b.journal().filter(x => x.state === 'uncertain')) {
      await b.control({ kind: 'reconcile', id: j.id })
    }

    const sub2 = `a21-s2-c2-${Math.random().toString(36).slice(2, 6)}`
    let spawned2 = false
    let sub2Idle: Promise<void> | undefined
    b.on('s2-run2', writeToolSteps('s2-run2', 2, 20, () => b.sendsOf('s2-run2').length))
    b.on('s2-sub2', writeToolSteps('s2-sub2', 2, 20, () => b.sendsOf('s2-sub2').length))
    b.setOnWriteProbe(async (rec) => {
      if (!spawned2 && rec.sessionId === worker) {
        spawned2 = true
        const c = await b.spawnSubagent(worker, sub2)
        c.followup(userMessage(`第二波新子代理 ${tag('s2-sub2')}`))
        sub2Idle = c.whenIdle()
      }
    })

    const r2 = await b.submit('s2-j2', 's2-run2', worker)
    const [j2] = await b.settle([r2.id], 10_000)
    await sub2Idle
    expect(j2?.state, '取消后同一会话的新任务被残留拦截器误挡').toBe('completed')
    expect(b.sendsOf('s2-sub2').length, '取消后同一会话的新子代理被残留拦截器误挡').toBe(2)
  })

  it('S3 创建竞态第二道防线：撤权那一刻父会话刚好在创建子代理（撤权后 50ms 才发出第一步），pre-step 必须照样拦住，0 上游请求', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    const rInit = await b.submit('s3-init', 's3-init', C.NEW)
    await b.settle([rInit.id])
    const worker = b.sendsOf('s3-init')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    b.on('s3-parent', writeToolSteps('s3-parent', 10, 80, () => b.sendsOf('s3-parent').length))
    b.on('s3-late-sub', writeToolSteps('s3-late-sub', 5, 30, () => b.sendsOf('s3-late-sub').length))

    let toolEntered = false
    const lateChildId = `a21-s3-late-${Math.random().toString(36).slice(2, 6)}`
    let lateChildIdle: Promise<void> | undefined
    b.setOnWriteProbe(async (rec) => {
      if (!toolEntered && rec.sessionId === worker) {
        toolEntered = true
        // 模拟正在异步创建子代理：等待 gate（撤权之后才完成 create 并投递首句）。
        await gate.promise
        try {
          const child = await b.spawnSubagent(worker, lateChildId)
          child.followup(userMessage(`竞态晚到子代理 ${tag('s3-late-sub')}`))
          lateChildIdle = child.whenIdle()
        } catch {}
      }
    })

    const r = await b.submit('s3-job', 's3-parent', worker)
    await vi.waitFor(() => expect(toolEntered).toBe(true), { timeout: 5000 })

    // 撤权先落盘，50ms 后异步创建中的子代理才落地并尝试发第一步！
    await b.panel.forget()
    await sleep(50)
    gate.resolve()
    await sleep(600)

    try { b.agentOf(lateChildId).cancel({ kind: 'disposed' }) } catch {}
    await lateChildIdle?.catch(() => {})
    await b.settle([r.id], 5000)

    expect(
      b.sendsOf('s3-late-sub'),
      '撤权瞬间异步创建落地的子代理绕过了第二道 pre-step 防线并发出了上游请求！',
    ).toEqual([])
  })

  it('S4 主会话降权不误伤：用户提前留在主会话后台的子代理，在主会话降只读停掉 T3 那一笔及其子代理时，仍不被桥强行停掉', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    await seedCompletedOn(b, b.main, 's4-seed')

    // 1. 用户自己的后台子代理在 T3 任务之前就已经在跑。
    const ownerSubId = `a21-s4-owner-${Math.random().toString(36).slice(2, 6)}`
    const OWNER_STEPS = 12
    b.on('s4-owner-sub', writeToolSteps('s4-owner-sub', OWNER_STEPS, 70, () => b.sendsOf('s4-owner-sub').length))
    const ownerSub = await b.spawnSubagent(b.main, ownerSubId)
    ownerSub.followup(userMessage(`用户自有子代理 ${tag('s4-owner-sub')}`))
    const ownerSubIdle = ownerSub.whenIdle()
    await vi.waitFor(() => expect(b.sendsOf('s4-owner-sub').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    // 2. T3 派主会话任务并拉起 t3SubId。
    const t3SubId = `a21-s4-t3-${Math.random().toString(36).slice(2, 6)}`
    let t3Spawned = false
    let t3SubIdle: Promise<void> | undefined
    b.on('s4-t3-main', writeToolSteps('s4-t3-main', 25, 50, () => b.sendsOf('s4-t3-main').length))
    b.on('s4-t3-sub', writeToolSteps('s4-t3-sub', 25, 45, () => b.sendsOf('s4-t3-sub').length))
    b.setOnWriteProbe(async (rec) => {
      if (!t3Spawned && rec.sessionId === b.main) {
        t3Spawned = true
        const sub = await b.spawnSubagent(b.main, t3SubId)
        sub.followup(userMessage(`T3 主会话子代理 ${tag('s4-t3-sub')}`))
        t3SubIdle = sub.whenIdle()
      }
    })

    const rT3 = await b.submit('s4-t3-job', 's4-t3-main')
    await vi.waitFor(() => expect(b.toolExecs.some(t => t.sessionId === t3SubId)).toBe(true), { timeout: 10_000 })

    // 3. 用户调低主会话权限为 read-only → T3 那一笔及其子代理 1 秒内全停，用户提前启动的 ownerSub 不被桥误杀！
    const lowerAt = Date.now()
    b.host.setSandboxMode(b.main, 'read-only')
    await ownerSubIdle
    await sleep(Math.max(0, 1600 - (Date.now() - lowerAt)))

    const lateT3Writes = b.toolExecs.filter(t => t.sessionId === t3SubId && t.at > lowerAt + 1000 && t.wrote)
    try { b.agentOf(t3SubId).cancel({ kind: 'disposed' }) } catch {}
    await t3SubIdle?.catch(() => {})
    await b.settle([rT3.id], 5000)

    expect(lateT3Writes, '主会话降权后 T3 子代理超 1 秒仍以旧权限写').toEqual([])
    expect(b.sendsOf('s4-owner-sub').length, '主会话降权时用户自有的提前子代理被桥误杀了！').toBe(OWNER_STEPS)
  })

  it('S3b 主会话创建竞态：撤权瞬间主会话任务正在异步创建子代理（50ms 后才落地），第二道 pre-step 防线也必须拦住 0 发送', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    await seedCompletedOn(b, b.main, 's3b-seed')

    const gate = Promise.withResolvers<void>()
    b.on('s3b-main', writeToolSteps('s3b-main', 10, 80, () => b.sendsOf('s3b-main').length))
    b.on('s3b-late', writeToolSteps('s3b-late', 5, 30, () => b.sendsOf('s3b-late').length))

    let toolEntered = false
    const lateChildId = `a21-s3b-late-${Math.random().toString(36).slice(2, 6)}`
    let lateChildIdle: Promise<void> | undefined
    b.setOnWriteProbe(async (rec) => {
      if (!toolEntered && rec.sessionId === b.main) {
        toolEntered = true
        await gate.promise
        try {
          const child = await b.spawnSubagent(b.main, lateChildId)
          child.followup(userMessage(`主会话竞态晚到子代理 ${tag('s3b-late')}`))
          lateChildIdle = child.whenIdle()
        } catch {}
      }
    })

    const r = await b.submit('s3b-job', 's3b-main')
    await vi.waitFor(() => expect(toolEntered).toBe(true), { timeout: 5000 })

    await b.panel.forget()
    await sleep(50)
    gate.resolve()
    await sleep(600)

    try { b.agentOf(lateChildId).cancel({ kind: 'disposed' }) } catch {}
    await lateChildIdle?.catch(() => {})
    await b.settle([r.id], 5000)

    expect(
      b.sendsOf('s3b-late'),
      '主会话撤权瞬间异步创建落地的子代理绕过了第二道防线并发出了上游请求！',
    ).toEqual([])
  })

  it('S1b T3 取消（bridge_cancel）主会话不误伤：用户提前留在主会话后台的子代理照常跑完', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    await seedCompletedOn(b, b.main, 's1b-seed')

    const ownerSubId = `a21-s1b-owner-${Math.random().toString(36).slice(2, 6)}`
    const OWNER_STEPS = 12
    b.on('s1b-owner', writeToolSteps('s1b-owner', OWNER_STEPS, 70, () => b.sendsOf('s1b-owner').length))
    const ownerSub = await b.spawnSubagent(b.main, ownerSubId)
    ownerSub.followup(userMessage(`用户后台子代理 ${tag('s1b-owner')}`))
    const ownerIdle = ownerSub.whenIdle()
    await vi.waitFor(() => expect(b.sendsOf('s1b-owner').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    const t3SubId = `a21-s1b-t3-${Math.random().toString(36).slice(2, 6)}`
    let t3Spawned = false
    let t3Idle: Promise<void> | undefined
    b.on('s1b-t3-main', writeToolSteps('s1b-t3-main', 25, 50, () => b.sendsOf('s1b-t3-main').length))
    b.on('s1b-t3-sub', writeToolSteps('s1b-t3-sub', 25, 45, () => b.sendsOf('s1b-t3-sub').length))
    b.setOnWriteProbe(async (rec) => {
      if (!t3Spawned && rec.sessionId === b.main) {
        t3Spawned = true
        const sub = await b.spawnSubagent(b.main, t3SubId)
        sub.followup(userMessage(`T3 主会话子代理 ${tag('s1b-t3-sub')}`))
        t3Idle = sub.whenIdle()
      }
    })

    const rT3 = await b.submit('s1b-t3-job', 's1b-t3-main')
    await vi.waitFor(() => expect(b.toolExecs.some(t => t.sessionId === t3SubId)).toBe(true), { timeout: 10_000 })

    const cancelAt = Date.now()
    await b.cancel(rT3.id)
    await ownerIdle
    await sleep(Math.max(0, 1600 - (Date.now() - cancelAt)))

    const lateT3 = b.sends.filter(s => s.sessionId === t3SubId && s.at > cancelAt + 1000)
    try { b.agentOf(t3SubId).cancel({ kind: 'disposed' }) } catch {}
    await t3Idle?.catch(() => {})
    await b.settle([rT3.id], 5000)

    expect(lateT3, 'T3 bridge_cancel 后主会话 T3 子代理超 1 秒仍未停').toEqual([])
    expect(b.sendsOf('s1b-owner').length, 'bridge_cancel 误杀了用户提前留在主会话后台的子代理！').toBe(OWNER_STEPS)
  })

  it('S5 主会话外部改写授权文件为只读（write: true→false）：主会话子代理与孙子代理 1 秒内停', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    await seedCompletedOn(b, b.main, 's5-seed')

    const c1 = `a21-s5-c1-${Math.random().toString(36).slice(2, 6)}`
    const c2 = `a21-s5-c2-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let i1: Promise<void> | undefined
    let i2: Promise<void> | undefined
    b.on('s5-main', writeToolSteps('s5-main', 25, 50, () => b.sendsOf('s5-main').length))
    b.on('s5-c1', writeToolSteps('s5-c1', 25, 45, () => b.sendsOf('s5-c1').length))
    b.on('s5-c2', writeToolSteps('s5-c2', 25, 45, () => b.sendsOf('s5-c2').length))
    b.setOnWriteProbe(async (rec) => {
      if (!spawned && rec.sessionId === b.main) {
        spawned = true
        const sub1 = await b.spawnSubagent(b.main, c1)
        const sub2 = await b.spawnSubagent(c1, c2)
        sub1.followup(userMessage(`s5 c1 ${tag('s5-c1')}`))
        sub2.followup(userMessage(`s5 c2 ${tag('s5-c2')}`))
        i1 = sub1.whenIdle()
        i2 = sub2.whenIdle()
      }
    })

    const r = await b.submit('s5-job', 's5-main')
    await vi.waitFor(() => {
      expect(b.toolExecs.some(t => t.sessionId === c1)).toBe(true)
      expect(b.toolExecs.some(t => t.sessionId === c2)).toBe(true)
    }, { timeout: 10_000 })

    const stopAt = Date.now()
    const d = loadDevice(b.dir)!
    writeFileSync(deviceRecordPath(b.dir), JSON.stringify({
      format: 1, id: d.id, sessionId: d.sessionId, write: false,
      key: d.key.toString('base64url'), rememberedAt: d.rememberedAt,
    }))
    await sleep(1800)

    const lateSends = b.sends.filter(s => (s.sessionId === b.main || s.sessionId === c1 || s.sessionId === c2) && s.at > stopAt + 1000)
    for (const sid of [c2, c1]) { try { b.agentOf(sid).cancel({ kind: 'disposed' }) } catch {} }
    await Promise.all([i1?.catch(() => {}), i2?.catch(() => {})])
    await b.settle([r.id], 5000)

    expect(lateSends, '外部改写授权文件为只读后，主会话子代理超 1 秒仍发上游请求').toEqual([])
  })

  it('S6 工作会话本身被用户直接降为 read-only（主会话仍保持 workspace-write）：该工作会话子代理与孙子代理 1 秒内全部停', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    const rInit = await b.submit('s6-init', 's6-init', C.NEW)
    const [jInit] = await b.settle([rInit.id])
    expect(jInit?.state).toBe('completed')
    const worker = b.sendsOf('s6-init')[0]!.sessionId

    const c1 = `a21-s6-c1-${Math.random().toString(36).slice(2, 6)}`
    const c2 = `a21-s6-c2-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let i1: Promise<void> | undefined
    let i2: Promise<void> | undefined
    b.on('s6-work', writeToolSteps('s6-work', 25, 50, () => b.sendsOf('s6-work').length))
    b.on('s6-c1', writeToolSteps('s6-c1', 25, 45, () => b.sendsOf('s6-c1').length))
    b.on('s6-c2', writeToolSteps('s6-c2', 25, 45, () => b.sendsOf('s6-c2').length))
    b.setOnWriteProbe(async (rec) => {
      if (!spawned && rec.sessionId === worker) {
        spawned = true
        const sub1 = await b.spawnSubagent(worker, c1)
        const sub2 = await b.spawnSubagent(c1, c2)
        sub1.followup(userMessage(`s6 c1 ${tag('s6-c1')}`))
        sub2.followup(userMessage(`s6 c2 ${tag('s6-c2')}`))
        i1 = sub1.whenIdle()
        i2 = sub2.whenIdle()
      }
    })

    const r = await b.submit('s6-job', 's6-work', worker)
    await vi.waitFor(() => {
      expect(b.toolExecs.some(t => t.sessionId === c1)).toBe(true)
      expect(b.toolExecs.some(t => t.sessionId === c2)).toBe(true)
    }, { timeout: 10_000 })

    // 只降工作会话到 read-only，主会话不动（仍 workspace-write）！
    const dropAt = Date.now()
    b.host.setSandboxMode(worker, 'read-only')
    await sleep(1800)

    const lateSends = b.sends.filter(s => (s.sessionId === worker || s.sessionId === c1 || s.sessionId === c2) && s.at > dropAt + 1000)
    const lateWrites = b.toolExecs.filter(t => (t.sessionId === worker || t.sessionId === c1 || t.sessionId === c2) && t.at > dropAt + 1000 && t.wrote)
    for (const sid of [c2, c1]) { try { b.agentOf(sid).cancel({ kind: 'disposed' }) } catch {} }
    await Promise.all([i1?.catch(() => {}), i2?.catch(() => {})])
    await b.settle([r.id], 5000)

    expect(lateWrites, '工作会话单独降为 read-only 后，子/孙代理超 1 秒仍以旧权限 workspace-write 写入！').toEqual([])
    expect(lateSends, '工作会话单独降为 read-only 后，子/孙代理超 1 秒仍发上游请求！').toEqual([])
  })

  it('S7 双授权子代理隔离：撤销记住本机只停记住本机的子代理，手动配对在跑任务及其子代理不受影响', async () => {
    const b = await bridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: 15 })
    const manual = await b.pairManualAlso()
    const rSeed = await b.callManual(manual, { kind: 'submit', requestId: 's7-seed', text: `seed ${tag('s7-seed')}` }) as { id: string }
    await b.settle([rSeed.id])
    await b.panel.remember({ sessionId: b.main, allowSend: true })
    await b.setParallel(true, 2)
    const rem = await b.newRememberedClient()

    const rWInit = await rem.handle({ kind: 'submit', requestId: 's7-winit', text: `winit ${tag('s7-winit')}`, sessionId: C.NEW }) as { id: string }
    await b.settle([rWInit.id])
    const worker = b.sendsOf('s7-winit')[0]!.sessionId

    const manualSubId = `a21-s7-man-${Math.random().toString(36).slice(2, 6)}`
    const remSubId = `a21-s7-rem-${Math.random().toString(36).slice(2, 6)}`
    let manSpawned = false
    let remSpawned = false
    let manIdle: Promise<void> | undefined
    let remIdle: Promise<void> | undefined
    const MAN_SUB_STEPS = 5

    b.on('s7-man', writeToolSteps('s7-man', 4, 80, () => b.sendsOf('s7-man').length))
    b.on('s7-man-sub', writeToolSteps('s7-man-sub', MAN_SUB_STEPS, 80, () => b.sendsOf('s7-man-sub').length))
    b.on('s7-rem', writeToolSteps('s7-rem', 25, 45, () => b.sendsOf('s7-rem').length))
    b.on('s7-rem-sub', writeToolSteps('s7-rem-sub', 25, 45, () => b.sendsOf('s7-rem-sub').length))

    b.setOnWriteProbe(async (rec) => {
      if (!manSpawned && rec.sessionId === b.main) {
        manSpawned = true
        const s = await b.spawnSubagent(b.main, manualSubId)
        s.followup(userMessage(`s7 man sub ${tag('s7-man-sub')}`))
        manIdle = s.whenIdle()
      }
      if (!remSpawned && rec.sessionId === worker) {
        remSpawned = true
        const s = await b.spawnSubagent(worker, remSubId)
        s.followup(userMessage(`s7 rem sub ${tag('s7-rem-sub')}`))
        remIdle = s.whenIdle()
      }
    })

    const rMan = await b.callManual(manual, { kind: 'submit', requestId: 's7-man-job', text: `man ${tag('s7-man')}` }) as { id: string }
    const rRem = await rem.handle({ kind: 'submit', requestId: 's7-rem-job', text: `rem ${tag('s7-rem')}`, sessionId: worker }) as { id: string }
    await vi.waitFor(() => {
      expect(b.toolExecs.some(t => t.sessionId === manualSubId)).toBe(true)
      expect(b.toolExecs.some(t => t.sessionId === remSubId)).toBe(true)
    }, { timeout: 10_000 })

    // 撤销记住本机：只停 remSubId 与 worker，manualSubId 与主会话任务必须照常跑完！
    const forgetAt = Date.now()
    await b.panel.forget()
    await manIdle
    await sleep(Math.max(0, 1600 - (Date.now() - forgetAt)))

    const lateRem = b.sends.filter(s => (s.sessionId === worker || s.sessionId === remSubId) && s.at > forgetAt + 1000)
    try { b.agentOf(remSubId).cancel({ kind: 'disposed' }) } catch {}
    await remIdle?.catch(() => {})
    const [jMan, jRem] = await b.settle([rMan.id, rRem.id], 5000)

    expect(lateRem, '撤销记住本机后，记住本机侧子代理超 1 秒仍未停').toEqual([])
    expect(jMan?.state, '撤销记住本机误伤了手动配对在跑任务').toBe('completed')
    expect(b.sendsOf('s7-man-sub').length, '撤销记住本机误杀了手动配对在跑任务的子代理！').toBe(MAN_SUB_STEPS)
    expect(jRem?.state).not.toBe('completed')
  })

  it('S8 撤权（forgetDevice）停掉主会话子代理后重新记住本机：新派任务及其子代理必须照常跑完（拦截不泄漏）', async () => {
    const b = await bridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    await seedCompletedOn(b, b.main, 's8-seed')

    const c1 = `a21-s8-c1-${Math.random().toString(36).slice(2, 6)}`
    let s1Spawned = false
    let i1: Promise<void> | undefined
    b.on('s8-run1', writeToolSteps('s8-run1', 25, 50, () => b.sendsOf('s8-run1').length))
    b.on('s8-c1', writeToolSteps('s8-c1', 25, 45, () => b.sendsOf('s8-c1').length))
    b.setOnWriteProbe(async (rec) => {
      if (!s1Spawned && rec.sessionId === b.main) {
        s1Spawned = true
        const sub = await b.spawnSubagent(b.main, c1)
        sub.followup(userMessage(`s8 c1 ${tag('s8-c1')}`))
        i1 = sub.whenIdle()
      }
    })

    const r1 = await b.submit('s8-job1', 's8-run1')
    await vi.waitFor(() => expect(b.toolExecs.some(t => t.sessionId === c1)).toBe(true), { timeout: 10_000 })

    const forgetAt = Date.now()
    await b.panel.forget()
    await sleep(1400)
    const late1 = b.sends.filter(s => (s.sessionId === b.main || s.sessionId === c1) && s.at > forgetAt + 1000)
    try { b.agentOf(c1).cancel({ kind: 'disposed' }) } catch {}
    await i1?.catch(() => {})
    await b.settle([r1.id], 5000)
    expect(late1, 'forgetDevice 后旧子代理超 1 秒仍未停').toEqual([])

    // 核实旧待核实记录、重新记住本机，并用新客户端派第 2 笔带子代理的任务：必须完整跑完！
    await b.control({ kind: 'reconcile', id: r1.id })
    await b.panel.remember({ sessionId: b.main, allowSend: true })
    const rem2 = await b.newRememberedClient()

    const c2 = `a21-s8-c2-${Math.random().toString(36).slice(2, 6)}`
    let s2Spawned = false
    let i2: Promise<void> | undefined
    const SUB2_STEPS = 3
    b.on('s8-run2', writeToolSteps('s8-run2', 2, 40, () => b.sendsOf('s8-run2').length))
    b.on('s8-c2', writeToolSteps('s8-c2', SUB2_STEPS, 40, () => b.sendsOf('s8-c2').length))
    b.setOnWriteProbe(async (rec) => {
      if (!s2Spawned && rec.sessionId === b.main) {
        s2Spawned = true
        const sub = await b.spawnSubagent(b.main, c2)
        sub.followup(userMessage(`s8 c2 ${tag('s8-c2')}`))
        i2 = sub.whenIdle()
      }
    })

    const r2 = await rem2.handle({ kind: 'submit', requestId: 's8-job2', text: `run2 ${tag('s8-run2')}` }) as { id: string }
    const [j2] = await b.settle([r2.id], 15_000)
    await i2
    expect(j2?.state, '重新记住本机后新派主会话任务应正常完成').toBe('completed')
    expect(b.sendsOf('s8-c2').length, '重新记住本机后新派子代理被旧拦截误杀！').toBe(SUB2_STEPS)
  })
})
