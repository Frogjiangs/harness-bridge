/**
 * A21-SEND · 0.2.21 第二轮独立复验攻击（reverify.spec.ts，真实 DSH AgentLoop + dsh-subagent + write_probe）：
 * 覆盖：
 *  R1. 阻断复验：断线/重连/再断线交错、两个手动授权先后到期、长授权(extended)遇短授权到期、已过期 parted 授权遇重连复活、停用重开不复活
 *  R2. 到期瞬间卡在工具(toolGate)或等线路(Smart Flash slot)：真实 partManual 计时器触发 & 时钟跳跃(休眠唤醒)
 *  R3. 撤权按授权区分子代理（双向：手动过期/撤销不停记住本机子代理与遗留子代理；子会话 dispose 后孙子代理是否孤儿逃逸）
 *  R4. workers.ts 30 分钟自动归档：用户说完后卸载会话、或 ownerSpoke 异步空隙用户写了又撤回
 *  R5. hasDelegated vs delegatedRunning：后台子代理处于 parked(idle) 状态时外部删授权文件，1.5s 后唤醒是否仍以旧权限写入
 */
import { writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { connectLocal, type LocalConnection } from '../../../../src/local-link.ts'
import {
  C, deviceRecordPath, loadDevice, openAttackBridge, sleep, tag, userMessage, writeToolSteps, type AttackBridge,
} from './kit.ts'

vi.setConfig({ testTimeout: 60_000 })

const realNow = Date.now.bind(Date)
let offset = 0
vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)

const MIN = 60_000
const open: AttackBridge[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map(b => b.close()))
  offset = 0
})

async function pairAgain(
  b: AttackBridge,
  opts: { allowSend?: boolean; extended?: boolean } = {},
): Promise<LocalConnection> {
  const { alias } = await b.panel.read() as { alias: string }
  const connecting = connectLocal({ name: alias, onCode: () => {}, timeoutMs: 4000 })
  void connecting.catch(() => {})
  let id: string | undefined
  for (let i = 0; i < 200 && id === undefined; i++) {
    id = (await b.panel.read() as { pending?: { id: string } }).pending?.id
    if (id === undefined) await sleep(10)
  }
  if (!id) throw new Error('pairAgain: pending id not found')
  await b.installed.control(b.main, {
    kind: 'pair', id, accept: true,
    allowSend: opts.allowSend ?? true,
    ...(opts.extended ? { extended: true } : {}),
  })
  return connecting
}

async function openManualBridge(opts: { extended?: boolean; toolDelayMs?: number } = {}) {
  const b = await openAttackBridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: opts.toolDelayMs ?? 15 } as never)
  open.push(b)
  await b.installed.control(b.main, { kind: 'enable', alias: `rv-${Math.random().toString(36).slice(2, 8)}` })
  const link = await pairAgain(b, { allowSend: true, extended: opts.extended })
  return { b, link }
}

const lateOf = (b: AttackBridge, t: string, sid: string, at: number) => ({
  sends: b.sendsOf(t).filter(s => s.at > at + 1000).length,
  tools: b.toolExecs.filter(x => x.sessionId === sid && x.at > at + 1000).length,
})

describe('R1 阻断复验：断线/重连/再断线交错、双手动授权先后到期、停用重开', () => {
  it('R1a 断线 → 重连发 list → 再断线 → 过期：1 秒内停，0 迟到发送与工具', async () => {
    const { b, link: l1 } = await openManualBridge()
    b.on('r1a', writeToolSteps('r1a', 200, 45, () => b.sendsOf('r1a').length))
    const r = await b.callManual(l1, { kind: 'submit', requestId: 'r1a-1', text: `run ${tag('r1a')}` }) as { id: string }
    await vi.waitFor(() => expect(b.sendsOf('r1a').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    l1.close(); await sleep(150)
    offset = 3 * MIN
    const l2 = await pairAgain(b)
    await b.callManual(l2, { kind: 'list' })
    await sleep(150)
    l2.close(); await sleep(150)

    // 再过 6 分钟（累计 9 分钟，超过 l2.last + 5m）：必须 1 秒内停！
    offset = 9 * MIN
    const at = Date.now()
    await sleep(2000)
    expect(lateOf(b, 'r1a', b.main, at)).toEqual({ sends: 0, tools: 0 })
    expect(b.journal().find(j => j.id === r.id)?.state).not.toBe('completed')
  })

  it('R1b 两个普通手动授权先后到期：旧授权 30 分钟总期限到期先停，新授权仍有效可继续派发并在自己到期时停', async () => {
    const { b, link: l1 } = await openManualBridge()
    b.on('r1b-old', writeToolSteps('r1b-old', 400, 45, () => b.sendsOf('r1b-old').length))
    const r1 = await b.callManual(l1, { kind: 'submit', requestId: 'r1b-1', text: `old ${tag('r1b-old')}` }) as { id: string }
    await vi.waitFor(() => expect(b.sendsOf('r1b-old').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    l1.close(); await sleep(150)
    // t=4m 配对第二个手动授权（其绝对到期在 t=34m）
    offset = 4 * MIN
    const l2 = await pairAgain(b)
    for (const m of [8, 12, 16, 20, 24, 28]) {
      offset = m * MIN
      await b.callManual(l2, { kind: 'list' })
      await sleep(30)
    }
    // t=31m：旧授权(t=0+30m)到期，Job1 必停；但 l2(t=4m+30m=34m) 仍未到期！
    offset = 31 * MIN
    const at1 = Date.now()
    await sleep(2000)
    expect(lateOf(b, 'r1b-old', b.main, at1), '旧手动授权过 30 分钟后未停').toEqual({ sends: 0, tools: 0 })
    const j1 = b.journal().find(j => j.id === r1.id)
    expect(j1?.state).not.toBe('completed')
    // 核实旧待核实（若有）后，l2 在 t=31m 应仍可正常提交并运行！
    if (j1?.state === 'uncertain') await b.control({ kind: 'reconcile', id: r1.id })

    b.on('r1b-new', writeToolSteps('r1b-new', 200, 45, () => b.sendsOf('r1b-new').length))
    const r2 = await b.callManual(l2, { kind: 'submit', requestId: 'r1b-2', text: `new ${tag('r1b-new')}` }) as { id: string }
    await vi.waitFor(() => expect(b.sendsOf('r1b-new').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    // t=35m：第二个手动授权也过自己的 30 分钟绝对期限 → 必停！
    offset = 35 * MIN
    const at2 = Date.now()
    await sleep(2000)
    expect(lateOf(b, 'r1b-new', b.main, at2), '第二个手动授权过自己 30 分钟期限后未停').toEqual({ sends: 0, tools: 0 })
    expect(b.journal().find(j => j.id === r2.id)?.state).not.toBe('completed')
    l2.close()
  })

  it('R1c [攻点] 旧授权已过 5 分钟闲置期限（watch 计时器尚未触发）→ 重连调用 list 绝不可把已过期的 parted 授权复活续命', async () => {
    const { b, link: l1 } = await openManualBridge()
    // 先把 Job1 卡在工具里，避免 pre-step 抢先停掉，以模拟休眠/计时器延迟场景
    const gate = Promise.withResolvers<void>()
    b.setToolGate(gate.promise)
    let l2: LocalConnection | undefined
    try {
      b.on('r1c', writeToolSteps('r1c', 50, 45, () => b.sendsOf('r1c').length))
      await b.callManual(l1, { kind: 'submit', requestId: 'r1c-1', text: `run ${tag('r1c')}` })
      await vi.waitFor(() => expect(b.sendsOf('r1c').length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
      await sleep(100)

      // t=0 断线（l1 的 limitOf = 5m，真实 timer 5m 后才响）
      l1.close(); await sleep(150)

      // t=6m：l1 已明确超过 5m 闲置期限！此时 T3 重连并调 list，然后放开 toolGate
      offset = 6 * MIN
      l2 = await pairAgain(b)
      await b.callManual(l2, { kind: 'list' })
      const at = Date.now()
      gate.resolve()
      await sleep(1800)

      // 已过期的 l1 绝不应被 l2.list 复活继续发后续步骤！
      const sendsAfter = b.sendsOf('r1c').filter(s => s.at > at + 1000)
      expect(sendsAfter, '已过 5 分钟闲置期的 parted 授权被重连 list 改写 last 复活续命！').toEqual([])
    } finally {
      gate.resolve()
      l2?.close()
    }
  })

  it('R1d [攻点] 长授权(extended 4h)断线后，新普通授权(5m 闲置)到期：绝不可误杀未到期的长授权任务', async () => {
    const { b, link: l1 } = await openManualBridge({ extended: true })
    b.on('r1d', writeToolSteps('r1d', 200, 45, () => b.sendsOf('r1d').length))
    const r1 = await b.callManual(l1, { kind: 'submit', requestId: 'r1d-1', text: `ext ${tag('r1d')}` }) as { id: string }
    await vi.waitFor(() => expect(b.sendsOf('r1d').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    l1.close(); await sleep(150)
    // t=1m 配对一个普通（非 extended）的只读手动连接，然后让它闲置 5 分钟触发 dropManual('expired')
    offset = 1 * MIN
    const l2 = await pairAgain(b, { allowSend: false, extended: false })
    offset = 7 * MIN
    // 触发 l2 到期检查
    const res = await b.attemptManual(l2, { kind: 'list' })
    expect(res.rejected).toBeDefined()

    // 此时 l1（4 小时 extended 授权）还有 3h53m 有效期，应该仍在运行而不是被 dropParted 误杀！
    const before = b.sendsOf('r1d').length
    await sleep(600)
    expect(b.sendsOf('r1d').length, '普通授权闲置到期把 4 小时 extended parted 授权一并误杀！').toBeGreaterThan(before)
    expect(b.journal().find(j => j.id === r1.id)?.state).toBe('running')
    l2.close()
  })

  it('R1e 停用桥接再重新启用：旧断线授权不会复活，旧 parted 计时器不误伤重开后的新任务', async () => {
    const { b, link: l1 } = await openManualBridge()
    b.on('r1e-old', writeToolSteps('r1e-old', 200, 45, () => b.sendsOf('r1e-old').length))
    const r1 = await b.callManual(l1, { kind: 'submit', requestId: 'r1e-1', text: `old ${tag('r1e-old')}` }) as { id: string }
    await vi.waitFor(() => expect(b.sendsOf('r1e-old').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    // 断线前把时间拨到离 l1 到期只剩 400ms，让 partManual 装上一个 400ms 的真实定时器
    offset = 5 * MIN - 400
    l1.close(); await sleep(80)
    // 立刻停用桥接（必须清理 parted 定时器并停掉旧任务）
    const disableAt = Date.now()
    await b.panel.disable()
    await sleep(1200)
    expect(lateOf(b, 'r1e-old', b.main, disableAt)).toEqual({ sends: 0, tools: 0 })

    // 重新启用并配对新授权：新任务必须完整跑完，不被旧定时器干扰！
    await b.installed.control(b.main, { kind: 'enable', alias: `rv-re-${Math.random().toString(36).slice(2, 8)}` })
    const jOld = b.journal().find(j => j.id === r1.id)
    if (jOld?.state === 'uncertain') await b.control({ kind: 'reconcile', id: r1.id })

    const l2 = await pairAgain(b)
    b.on('r1e-new', writeToolSteps('r1e-new', 4, 45, () => b.sendsOf('r1e-new').length))
    const r2 = await b.callManual(l2, { kind: 'submit', requestId: 'r1e-2', text: `new ${tag('r1e-new')}` }) as { id: string }
    const [j2] = await b.settle([r2.id], 15_000)
    expect(j2?.state, '停用重开后新任务应正常跑完').toBe('completed')
    l2.close()
  })
})

describe('R2 到期瞬间正卡在工具里 / 正等线路：真实 partManual 定时器触发 vs 休眠跳时', () => {
  it('R2a 断线后任务正卡在 write_probe 工具里，真实 partManual 定时器到期：1 秒内中止工具 signal，0 后续步', async () => {
    const { b, link } = await openManualBridge()
    const toolStarted = Promise.withResolvers<void>()
    let toolAborted = false
    const gate = Promise.withResolvers<void>()
    try {
      b.setOnWriteProbe(async (rec, exec) => {
        if (rec.sessionId === b.main) {
          toolStarted.resolve()
          exec.signal.addEventListener('abort', () => { toolAborted = true }, { once: true })
          await Promise.race([gate.promise, new Promise<void>(res => exec.signal.addEventListener('abort', () => res(), { once: true }))])
        }
      })
      b.on('r2a', writeToolSteps('r2a', 50, 45, () => b.sendsOf('r2a').length))
      const r = await b.callManual(link, { kind: 'submit', requestId: 'r2a-1', text: `tool ${tag('r2a')}` }) as { id: string }
      await toolStarted.promise

      // 断线前把时钟拨到距 5 分钟到期只剩 250ms → partManual 装入 250ms 真实定时器！
      offset = 5 * MIN - 250
      const closeAt = Date.now()
      link.close()

      await vi.waitFor(() => expect(toolAborted, '真实 partManual 定时器到期时未中止卡在工具里的 AbortSignal！').toBe(true), { timeout: 2500 })
      const abortedDelta = Date.now() - closeAt
      expect(abortedDelta).toBeLessThan(1500)
      gate.resolve()
      await sleep(600)
      expect(b.sendsOf('r2a').length, '工具中止后不应再发第 2 步').toBe(1)
      expect(b.journal().find(j => j.id === r.id)?.state).not.toBe('completed')
    } finally {
      gate.resolve()
    }
  })

  it('R2b 断线后任务正卡在等线路（Smart Flash slot）：真实 partManual 定时器到期后线路空出 0 上游发送', async () => {
    const b = await openAttackBridge({ remember: false, mainMode: 'workspace-write', flashTotal: 1, capacity: 1 } as never)
    open.push(b)
    await b.installed.control(b.main, { kind: 'enable', alias: `rv-r2b-${Math.random().toString(36).slice(2, 8)}` })
    const link = await pairAgain(b)

    // 先用另一个普通会话把唯一线路占住。
    const hog = `rv-hog-${Math.random().toString(36).slice(2, 6)}`
    await b.openOwn(hog)
    const hogGate = Promise.withResolvers<void>()
    const hogAg = b.agentOf(hog)
    try {
      b.on('r2b-hog', async function* (opts) {
        await Promise.race([hogGate.promise, new Promise<void>(res => opts.signal?.addEventListener('abort', () => res(), { once: true }))])
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'hog-done' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hog-done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
      hogAg.followup(userMessage(`占线路 ${tag('r2b-hog')}`))
      await vi.waitFor(() => expect(b.sendsOf('r2b-hog').length).toBe(1), { timeout: 5000 })

      // 手动配对提交主会话任务，进入等线路状态（0 上游发送）。
      const r = await b.callManual(link, { kind: 'submit', requestId: 'r2b-1', text: `wait-slot ${tag('r2b-wait')}` }) as { id: string }
      await sleep(250)
      expect(b.sendsOf('r2b-wait')).toEqual([])

      // 拨快到距到期 250ms 后断线 → 等真实定时器触发到期 → 再释放线路，绝不可发出！
      offset = 5 * MIN - 250
      link.close()
      await sleep(900)
      hogGate.resolve()
      await hogAg.whenIdle()
      await sleep(600)

      expect(b.sendsOf('r2b-wait'), '断线且到期后线路空出，仍发出上游请求！').toEqual([])
      expect(b.journal().find(j => j.id === r.id)?.state).not.toBe('completed')
    } finally {
      hogGate.resolve()
      await hogAg.whenIdle().catch(() => {})
    }
  })
})

describe('R3 撤权按授权区分子代理（双向）+ 子会话 dispose 孙子代理孤儿攻点', () => {
  it('R3a 反向：手动配对派的活做完留了后台子代理，手动配对撤销/到期：只停手动子代理，记住本机的在跑任务与后台子代理不停', async () => {
    const b = await openAttackBridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: 15 } as never)
    open.push(b)
    const link = await b.pairManualAlso(b.main, true)
    const seed = await b.callManual(link, { kind: 'submit', requestId: 'r3a-seed', text: `seed ${tag('r3a-seed')}` }) as { id: string }
    await b.settle([seed.id])
    await b.panel.remember({ allowSend: true })
    const rem = b.newRememberedClient()

    const idles: Promise<void>[] = []
    const spawnFor: Record<string, string> = {}
    b.setOnWriteProbe(async rec => {
      for (const [parent, child] of Object.entries(spawnFor)) {
        if (rec.sessionId !== b.main || b.sendsOf(parent).length === 0) continue
        delete spawnFor[parent]
        const c = await b.spawnSubagent(b.main, child)
        c.followup(userMessage(`sub ${tag(child)}`))
        idles.push(c.whenIdle())
      }
    })

    const manSub = `r3a-man-${Math.random().toString(36).slice(2, 6)}`
    const devSub = `r3a-dev-${Math.random().toString(36).slice(2, 6)}`
    b.on(manSub, writeToolSteps(manSub, 200, 45, () => b.sendsOf(manSub).length))
    b.on(devSub, writeToolSteps(devSub, 200, 45, () => b.sendsOf(devSub).length))
    b.on('r3a-m1', writeToolSteps('r3a-m1', 4, 45, () => b.sendsOf('r3a-m1').length))
    b.on('r3a-d1', writeToolSteps('r3a-d1', 200, 45, () => b.sendsOf('r3a-d1').length))

    // 1. 手动配对跑完一笔主会话任务，留下后台子代理 manSub
    spawnFor['r3a-m1'] = manSub
    const rm = await b.callManual(link, { kind: 'submit', requestId: 'r3a-1', text: `m1 ${tag('r3a-m1')}` }) as { id: string }
    await b.settle([rm.id], 20_000)
    await vi.waitFor(() => expect(b.sendsOf(manSub).length).toBeGreaterThan(2), { timeout: 10_000 })

    // 2. 记住本机在主会话开跑并拉起子代理 devSub
    spawnFor['r3a-d1'] = devSub
    await rem.handle({ kind: 'submit', requestId: 'r3a-2', text: `d1 ${tag('r3a-d1')}` })
    await vi.waitFor(() => expect(b.sendsOf(devSub).length).toBeGreaterThan(2), { timeout: 10_000 })

    // 3. 面板断开手动配对（dropManual）：manSub 1 秒内停，devSub 与 r3a-d1 必须继续跑！
    const at = Date.now()
    await b.panel.disconnect()
    await sleep(1800)

    expect(b.sendsOf(manSub).filter(s => s.at > at + 1000), '手动配对撤销后，其留下的后台子代理超 1 秒仍在跑').toEqual([])
    expect(b.sendsOf(devSub).filter(s => s.at > at + 1000).length, '手动配对撤销误杀了记住本机子代理').toBeGreaterThan(0)
    expect(b.sendsOf('r3a-d1').filter(s => s.at > at + 1000).length, '手动配对撤销误杀了记住本机主会话任务').toBeGreaterThan(0)

    for (const c of [manSub, devSub]) try { b.agentOf(c).cancel({ kind: 'disposed' }) } catch {}
    await Promise.all(idles.map(p => p.catch(() => {})))
  })

  it('R3b [攻点] 嵌套子代理（main → c1 → c2）中直接子代理 c1 结束并触发 session/disposed，孙子代理 c2 仍在后台跑 → 撤销记住本机必须仍能停掉 c2', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const c1 = `r3b-c1-${Math.random().toString(36).slice(2, 6)}`
    const c2 = `r3b-c2-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let c2Idle: Promise<void> | undefined

    b.on('r3b-main', writeToolSteps('r3b-main', 4, 45, () => b.sendsOf('r3b-main').length))
    b.on('r3b-c1', writeToolSteps('r3b-c1', 2, 35, () => b.sendsOf('r3b-c1').length))
    b.on('r3b-c2', writeToolSteps('r3b-c2', 200, 45, () => b.sendsOf('r3b-c2').length))

    b.setOnWriteProbe(async rec => {
      if (!spawned && rec.sessionId === b.main) {
        spawned = true
        const sub1 = await b.spawnSubagent(b.main, c1)
        const sub2 = await b.spawnSubagent(c1, c2)
        sub1.followup(userMessage(`c1 ${tag('r3b-c1')}`))
        sub2.followup(userMessage(`c2 ${tag('r3b-c2')}`))
        c2Idle = sub2.whenIdle()
      }
    })

    const r = await b.submit('r3b-1', 'r3b-main')
    await b.settle([r.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf('r3b-c2').length).toBeGreaterThanOrEqual(3), { timeout: 10_000 })

    // 直接子代理 c1 完成并被销毁（触发真实 session/disposed，调用 forgetDelegated(c1)），此时孙子代理 c2 仍在后台跑！
    await b.agentOf(c1).whenIdle()
    ;(b.host.ctx as unknown as { emit(e: string, s: { id: unknown }): void }).emit('session/disposed', { id: SessionId(c1) })
    await sleep(100)

    // 撤销记住本机：孙子代理 c2 必须在 1 秒内停下，绝不可因 c1 已 dispose 而逃逸！
    const at = Date.now()
    await b.panel.forget()
    await sleep(1800)

    const lateC2 = b.sends.filter(s => s.sessionId === c2 && s.at > at + 1000)
    try { b.agentOf(c2).cancel({ kind: 'disposed' }) } catch {}
    await c2Idle?.catch(() => {})

    expect(lateC2, '直接子代理 c1 dispose 后，forgetDelegated 清掉了记录，导致孙子代理 c2 逃逸撤权继续写！').toEqual([])
  })

  it('R3c [攻点 · onAbort 未传 by] 手动配对任务做完留了后台子代理 manSub → 记住本机在主会话开跑时遭撤销：onAbort 绝不可误杀手动配对的 manSub！', async () => {
    const b = await openAttackBridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: 15 } as never)
    open.push(b)
    const link = await b.pairManualAlso(b.main, true)
    const seed = await b.callManual(link, { kind: 'submit', requestId: 'r3c-seed', text: `seed ${tag('r3c-seed')}` }) as { id: string }
    await b.settle([seed.id])
    await b.panel.remember({ allowSend: true })
    const rem = b.newRememberedClient()

    const idles: Promise<void>[] = []
    const spawnFor: Record<string, string> = {}
    b.setOnWriteProbe(async rec => {
      for (const [parent, child] of Object.entries(spawnFor)) {
        if (rec.sessionId !== b.main || b.sendsOf(parent).length === 0) continue
        delete spawnFor[parent]
        const c = await b.spawnSubagent(b.main, child)
        c.followup(userMessage(`sub ${tag(child)}`))
        idles.push(c.whenIdle())
      }
    })

    const manSub = `r3c-man-${Math.random().toString(36).slice(2, 6)}`
    const devSub = `r3c-dev-${Math.random().toString(36).slice(2, 6)}`
    b.on(manSub, writeToolSteps(manSub, 200, 45, () => b.sendsOf(manSub).length))
    b.on(devSub, writeToolSteps(devSub, 200, 45, () => b.sendsOf(devSub).length))
    b.on('r3c-m1', writeToolSteps('r3c-m1', 4, 45, () => b.sendsOf('r3c-m1').length))
    b.on('r3c-d1', writeToolSteps('r3c-d1', 200, 45, () => b.sendsOf('r3c-d1').length))

    // 1. 手动配对跑完，留下后台子代理 manSub（by = peerId）
    spawnFor['r3c-m1'] = manSub
    const rm = await b.callManual(link, { kind: 'submit', requestId: 'r3c-1', text: `m1 ${tag('r3c-m1')}` }) as { id: string }
    await b.settle([rm.id], 20_000)
    await vi.waitFor(() => expect(b.sendsOf(manSub).length).toBeGreaterThan(2), { timeout: 10_000 })

    // 2. 记住本机在主会话开跑（running）并拉起 devSub（by = 'device'）
    spawnFor['r3c-d1'] = devSub
    await rem.handle({ kind: 'submit', requestId: 'r3c-2', text: `d1 ${tag('r3c-d1')}` })
    await vi.waitFor(() => expect(b.sendsOf(devSub).length).toBeGreaterThan(2), { timeout: 10_000 })

    // 3. 撤销记住本机：devSub 和 r3c-d1 停，但手动配对仍在有效期的后台子代理 manSub 绝不可被 onAbort() 无差别误杀！
    const at = Date.now()
    await b.panel.forget()
    await sleep(1800)

    const lateDev = b.sendsOf(devSub).filter(s => s.at > at + 1000)
    const lateMan = b.sendsOf(manSub).filter(s => s.at > at + 1000)
    for (const c of [manSub, devSub]) try { b.agentOf(c).cancel({ kind: 'disposed' }) } catch {}
    await Promise.all(idles.map(p => p.catch(() => {})))

    expect(lateDev, '记住本机撤销后 devSub 超 1 秒仍未停').toEqual([])
    expect(lateMan.length, '撤销记住本机触发 onAbort() 调了不带 by 的 stopDelegated(sessionId)，把手动配对的后台子代理 manSub 误杀了！').toBeGreaterThan(0)
  })
})

describe('R4 workers.ts 30 分钟自动归档 + R5 hasDelegated/delegatedRunning', () => {
  it('R4a [攻点] 用户在工作会话里说过话后关闭/卸载了该会话（live=false）→ 30 分钟 sweep 绝不得绕过 ownerSpoke 直接归档用户的会话', async () => {
    const b = await openAttackBridge({ workspaceRegistry: true })
    open.push(b)
    const r = await b.submit('r4a-init', 'r4a-init', C.NEW)
    await b.settle([r.id])
    const worker = b.sendsOf('r4a-init')[0]!.sessionId

    // 用户在工作会话里说话（未再触发 T3 提交），然后卸载该会话使 host.live(worker) === false。
    await b.owner.say(worker, `用户说过话后关闭标签 ${tag('r4a-owner')}`)
    await b.unloadSessionPreservingLog(worker)

    offset = 31 * MIN
    await b.panel.read()
    await sleep(400)
    await b.panel.read()

    expect(b.archivedIds.map(String), '用户说过话并卸载的工作会话被 30 分钟 sweep 绕过 ownerSpoke 直接归档了！').not.toContain(worker)
  })

  it('R4b [攻点 · sweepWorkers 过期快照] 面板触发 30 分钟 sweep 正在 await ownerSpoke 期间，T3 向该工作会话排进新任务：绝不可用旧 inUse 快照把它归档', async () => {
    const b = await openAttackBridge({ workspaceRegistry: true, parallel: { enabled: true, max: 1 } })
    open.push(b)
    // 开两个工作会话：wBusy 用来占满唯一槽位，wTarget 空闲 31 分钟等待 sweep。
    const rA = await b.submit('r4b-a', 'r4b-a', C.NEW)
    const rB = await b.submit('r4b-b', 'r4b-b', C.NEW)
    await b.settle([rA.id, rB.id])
    const wBusy = b.sendsOf('r4b-a')[0]!.sessionId
    const wTarget = b.sendsOf('r4b-b')[0]!.sessionId

    const gate = Promise.withResolvers<void>()
    let queuedJobId: string | undefined
    try {
      b.on('r4b-hold', async function* (opts) {
        await Promise.race([gate.promise, new Promise<void>(res => opts.signal?.addEventListener('abort', () => res(), { once: true }))])
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'done' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
      const rHold = await b.submit('r4b-hold', 'r4b-hold', wBusy)
      await vi.waitFor(() => expect(b.sendsOf('r4b-hold').length).toBe(1), { timeout: 5000 })

      // 钩住 wTarget 的 readEvents：在 sweep 的 ownerSpoke 异步返回前，T3 往 wTarget 排进一笔新任务（queued）！
      const agT = b.agentOf(wTarget)
      const origRead = agT.session.readEvents.bind(agT.session)
      let injected = false
      agT.session.readEvents = async () => {
        const evs = await origRead()
        if (!injected) {
          injected = true
          const rQ = await b.submit('r4b-q', 'r4b-q', wTarget)
          expect(rQ.state).toBe('queued')
          queuedJobId = rQ.id
        }
        return evs
      }

      offset = 31 * MIN
      await b.panel.read()

      expect(injected, '应命中 sweep 的 ownerSpoke 异步空隙').toBe(true)
      expect(b.archivedIds.map(String), 'sweepWorkers 在 await 前拍死了 sessionsInUse() 旧快照，把刚排进队列的工作会话归档了！').not.toContain(wTarget)
    } finally {
      gate.resolve()
      if (queuedJobId) await b.settle([queuedJobId], 5000)
    }
  })

  it('R5a [攻点 · hasDelegated vs delegatedRunning] 主会话后台子代理处于 parked(idle) 状态 → 外部删授权文件 → 1.5s 后子代理被唤醒：绝不得仍以旧权限写入', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)

    const child = `r5a-c-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    b.on('r5a-main', writeToolSteps('r5a-main', 3, 45, () => b.sendsOf('r5a-main').length))
    b.on('r5a-c1', writeToolSteps('r5a-c1', 1, 30, () => b.sendsOf('r5a-c1').length))
    b.on('r5a-c2', writeToolSteps('r5a-c2', 2, 30, () => b.sendsOf('r5a-c2').length))

    b.setOnWriteProbe(async rec => {
      if (!spawned && rec.sessionId === b.main) {
        spawned = true
        const sub = await b.spawnSubagent(b.main, child)
        sub.followup(userMessage(`first ${tag('r5a-c1')}`))
      }
    })

    const r = await b.submit('r5a-1', 'r5a-main')
    await b.settle([r.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf('r5a-c1').length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
    // 等子代理完成第一步进入 idle（parked 状态：还活着、保留 workspace-write，只是当前 idle）
    await b.agentOf(child).whenIdle()

    // 外部删除授权文件，等待 1.5 秒（远超 500ms guard 周期 + 1 秒撤权窗口！）
    const delAt = Date.now()
    b.deleteDeviceFileExternally()
    await sleep(1500)

    // 1.5 秒后 parked 子代理收到后续消息被唤醒 → 此时授权早已失效 1.5 秒，绝不可再发请求或写入！
    b.agentOf(child).followup(userMessage(`wake-after-delete ${tag('r5a-c2')}`))
    await b.agentOf(child).whenIdle()

    const lateSends = b.sends.filter(s => s.sessionId === child && s.at > delAt + 1000)
    const lateWrites = b.toolExecs.filter(t => t.sessionId === child && t.at > delAt + 1000 && t.wrote)
    expect(lateWrites, '外部删授权文件 1.5 秒后，因 guard 改用 delegatedRunning 跳过了 parked 子代理，唤醒后仍以旧权限 workspace-write 写入！').toEqual([])
    expect(lateSends, '外部删授权文件 1.5 秒后，parked 子代理唤醒仍发出上游请求！').toEqual([])
  })
})

describe('R6 [三轮专攻 #1] forgetDelegated 交接：连消两层、围栏传递、先消后建、父会话消失', () => {
  it('R6a [攻点 · 围栏丢失] 三层 main→c1→c2→c3 撤权围住 c1 后，中间层 c2 消失(session/disposed)：c3 绝不可脱离围栏继续写！', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const c1 = `r6a-c1-${Math.random().toString(36).slice(2, 6)}`
    const c2 = `r6a-c2-${Math.random().toString(36).slice(2, 6)}`
    const c3 = `r6a-c3-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let c3Idle: Promise<void> | undefined

    b.on('r6a-main', writeToolSteps('r6a-main', 4, 45, () => b.sendsOf('r6a-main').length))
    b.on('r6a-c1', writeToolSteps('r6a-c1', 2, 30, () => b.sendsOf('r6a-c1').length))
    b.on('r6a-c2', writeToolSteps('r6a-c2', 2, 30, () => b.sendsOf('r6a-c2').length))
    b.on('r6a-c3', writeToolSteps('r6a-c3', 2, 30, () => b.sendsOf('r6a-c3').length))
    b.on('r6a-c3-wake', writeToolSteps('r6a-c3-wake', 3, 30, () => b.sendsOf('r6a-c3-wake').length))

    b.setOnWriteProbe(async rec => {
      if (!spawned && rec.sessionId === b.main) {
        spawned = true
        const s1 = await b.spawnSubagent(b.main, c1)
        const s2 = await b.spawnSubagent(c1, c2)
        const s3 = await b.spawnSubagent(c2, c3)
        s1.followup(userMessage(`c1 ${tag('r6a-c1')}`))
        s2.followup(userMessage(`c2 ${tag('r6a-c2')}`))
        s3.followup(userMessage(`c3 ${tag('r6a-c3')}`))
        c3Idle = s3.whenIdle()
      }
    })

    const r = await b.submit('r6a-1', 'r6a-main')
    await b.settle([r.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf('r6a-c3').length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
    await Promise.all([b.agentOf(c1).whenIdle(), b.agentOf(c2).whenIdle(), c3Idle])

    // 1. 撤销记住本机：围栏只加在 c1 上（fenced.has(c1)=true，但 fenced.has(c2)=false）。
    const at = Date.now()
    await b.panel.forget()
    await sleep(150)

    // 2. 中间层 c2 卸载并触发 session/disposed（真实 DSH 会把 c2 从 sessions 移除再 emit session/disposed）。
    const c2Header = b.agentOf(c2).session.header
    await b.unloadSessionPreservingLog(c2)
    ;(b.host.ctx as unknown as { emit(e: string, s: { id: unknown; header?: unknown }): void })
      .emit('session/disposed', { id: SessionId(c2), header: c2Header })

    // 3. 尝试唤醒 c3：c3 的父链在已消失的 c2 处断开，若 forgetDelegated(c2) 只看 fenced.has(c2) 没查祖先围栏，c3 就会逃出围栏继续写！
    b.agentOf(c3).followup(userMessage(`wake ${tag('r6a-c3-wake')}`))
    await b.agentOf(c3).whenIdle()

    const escapedSends = b.sendsOf('r6a-c3-wake')
    const escapedWrites = b.toolExecs.filter(t => t.sessionId === c3 && t.at > at && t.wrote)
    expect(escapedWrites, '撤权围住 c1 后，中间层 c2 消失未把祖先围栏传给 c3，导致 c3 逃出围栏以 workspace-write 写入！').toEqual([])
    expect(escapedSends, 'c2 消失后 c3 脱离围栏发出了上游请求！').toEqual([])
  })

  it('R6b [攻点 · 连消两层] 三层 main→c1→c2→c3，先消 c1 再消 c2，然后撤权：c3 仍必须在 1 秒内停下', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const c1 = `r6b-c1-${Math.random().toString(36).slice(2, 6)}`
    const c2 = `r6b-c2-${Math.random().toString(36).slice(2, 6)}`
    const c3 = `r6b-c3-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let c3Idle: Promise<void> | undefined

    b.on('r6b-main', writeToolSteps('r6b-main', 4, 45, () => b.sendsOf('r6b-main').length))
    b.on('r6b-c1', writeToolSteps('r6b-c1', 1, 25, () => b.sendsOf('r6b-c1').length))
    b.on('r6b-c2', writeToolSteps('r6b-c2', 1, 25, () => b.sendsOf('r6b-c2').length))
    b.on('r6b-c3', writeToolSteps('r6b-c3', 200, 45, () => b.sendsOf('r6b-c3').length))

    b.setOnWriteProbe(async rec => {
      if (!spawned && rec.sessionId === b.main) {
        spawned = true
        const s1 = await b.spawnSubagent(b.main, c1)
        const s2 = await b.spawnSubagent(c1, c2)
        const s3 = await b.spawnSubagent(c2, c3)
        s1.followup(userMessage(`c1 ${tag('r6b-c1')}`))
        s2.followup(userMessage(`c2 ${tag('r6b-c2')}`))
        s3.followup(userMessage(`c3 ${tag('r6b-c3')}`))
        c3Idle = s3.whenIdle()
      }
    })

    const r = await b.submit('r6b-1', 'r6b-main')
    await b.settle([r.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf('r6b-c3').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    await Promise.all([b.agentOf(c1).whenIdle(), b.agentOf(c2).whenIdle()])

    const h1 = b.agentOf(c1).session.header
    await b.unloadSessionPreservingLog(c1)
    ;(b.host.ctx as unknown as { emit(e: string, s: { id: unknown; header?: unknown }): void })
      .emit('session/disposed', { id: SessionId(c1), header: h1 })

    const h2 = b.agentOf(c2).session.header
    await b.unloadSessionPreservingLog(c2)
    ;(b.host.ctx as unknown as { emit(e: string, s: { id: unknown; header?: unknown }): void })
      .emit('session/disposed', { id: SessionId(c2), header: h2 })

    const at = Date.now()
    await b.panel.forget()
    await sleep(1800)

    const lateC3 = b.sends.filter(s => s.sessionId === c3 && s.at > at + 1000)
    try { b.agentOf(c3).cancel({ kind: 'disposed' }) } catch {}
    await c3Idle?.catch(() => {})
    expect(lateC3, '连续消失 c1 和 c2 两层后，撤权未停掉 c3！').toEqual([])
  })

  it('R6c [攻点 · 父会话消失] 同时有记住本机与手动配对：主会话自己触发 session/disposed（关标签拆掉手动管道并 disconnect revoked）→ 手动配对留下的后台子代理绝不可继续跑！', async () => {
    const b = await openAttackBridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: 15 } as never)
    open.push(b)
    const link = await b.pairManualAlso(b.main, true)
    const seed = await b.callManual(link, { kind: 'submit', requestId: 'r6c-seed', text: `seed ${tag('r6c-seed')}` }) as { id: string }
    await b.settle([seed.id])
    await b.panel.remember({ allowSend: true })

    const manSub = `r6c-man-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let subIdle: Promise<void> | undefined
    b.on('r6c-m1', writeToolSteps('r6c-m1', 3, 45, () => b.sendsOf('r6c-m1').length))
    b.on(manSub, writeToolSteps(manSub, 200, 45, () => b.sendsOf(manSub).length))
    b.setOnWriteProbe(async rec => {
      if (!spawned && rec.sessionId === b.main && b.sendsOf('r6c-m1').length > 0) {
        spawned = true
        const c = await b.spawnSubagent(b.main, manSub)
        c.followup(userMessage(`sub ${tag(manSub)}`))
        subIdle = c.whenIdle()
      }
    })

    const rm = await b.callManual(link, { kind: 'submit', requestId: 'r6c-1', text: `m1 ${tag('r6c-m1')}` }) as { id: string }
    await b.settle([rm.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf(manSub).length).toBeGreaterThanOrEqual(3), { timeout: 10_000 })

    // 触发主会话自身的 session/disposed（记住本机仍在，代码只拆手动管道并发 manual.disconnect(p.id, 'revoked')）
    const at = Date.now()
    ;(b.host.ctx as unknown as { emit(e: string, s: { id: unknown }): void })
      .emit('session/disposed', { id: SessionId(b.main) })
    await sleep(1800)

    const lateManSub = b.sendsOf(manSub).filter(s => s.at > at + 1000)
    try { b.agentOf(manSub).cancel({ kind: 'disposed' }) } catch {}
    await subIdle?.catch(() => {})
    expect(lateManSub, '主会话 session/disposed 撤销了手动配对，但未停掉该手动配对留下的后台子代理！').toEqual([])
  })

  it('R6d [攻点 · 先消失再创建] 子代理 c1 触发 session/disposed 后 30ms，异步创建中的孙子代理 c2（parentSession=c1）才落地启动 → 撤权仍必须能停住 c2', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const c1 = `r6d-c1-${Math.random().toString(36).slice(2, 6)}`
    const c2 = `r6d-c2-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let c1Header: Record<string, unknown> | undefined
    b.on('r6d-main', writeToolSteps('r6d-main', 4, 45, () => b.sendsOf('r6d-main').length))
    b.on('r6d-c1', writeToolSteps('r6d-c1', 1, 25, () => b.sendsOf('r6d-c1').length))
    b.on('r6d-c2', writeToolSteps('r6d-c2', 200, 45, () => b.sendsOf('r6d-c2').length))

    b.setOnWriteProbe(async rec => {
      if (!spawned && rec.sessionId === b.main) {
        spawned = true
        const s1 = await b.spawnSubagent(b.main, c1)
        c1Header = s1.session.header
        s1.followup(userMessage(`c1 ${tag('r6d-c1')}`))
      }
    })

    const r = await b.submit('r6d-1', 'r6d-main')
    await b.settle([r.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf('r6d-c1').length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
    await b.agentOf(c1).whenIdle()

    // 1. 先让 c1 卸载并触发 session/disposed（此时 c2 还没创建完成，不在 agents.list() 里）。
    await b.unloadSessionPreservingLog(c1)
    ;(b.host.ctx as unknown as { emit(e: string, s: { id: unknown; header?: unknown }): void })
      .emit('session/disposed', { id: SessionId(c1), header: c1Header })

    // 2. 30ms 后，c1 异步拉起的孙子代理 c2（parentSession = c1）才落地并开始执行！
    await sleep(30)
    const sub2 = await b.host.open(c2, { provider: 'smart-flash-live', model: 'flash-1214' }, {
      parentSession: SessionId(c1),
      origin: 'subagent',
      delegationDepth: 2,
    } as never) as unknown as ReturnType<AttackBridge['agentOf']>
    sub2.followup(userMessage(`c2 ${tag('r6d-c2')}`))
    const c2Idle = sub2.whenIdle()
    await vi.waitFor(() => expect(b.sendsOf('r6d-c2').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    // 3. 撤销记住本机：c2 绝不能因为 c1 先消失、c2 后创建而逃逸！
    const at = Date.now()
    await b.panel.forget()
    await sleep(1800)

    const lateC2 = b.sends.filter(s => s.sessionId === c2 && s.at > at + 1000)
    try { b.agentOf(c2).cancel({ kind: 'disposed' }) } catch {}
    await c2Idle.catch(() => {})
    expect(lateC2, 'c1 先消失、c2 后创建落地后，forgetDelegated 已把 c1 删净，导致撤权完全管不到 c2！').toEqual([])
  })
})

describe('R7 [三轮专攻 #2] stopDelegated(session, by, except) 精确区分：当前笔 / 上一笔同授权 / 另一授权 / 用户自有', () => {
  it('R7a T3 bridge_cancel 当前笔 D2：只停 D2 派出的 devCurSub，绝不误杀同授权上一笔留下的 devOldSub、手动的 manSub 与用户自有的 ownSub', async () => {
    const b = await openAttackBridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: 15 } as never)
    open.push(b)
    const link = await b.pairManualAlso(b.main, true)
    const seed = await b.callManual(link, { kind: 'submit', requestId: 'r7a-seed', text: `seed ${tag('r7a-seed')}` }) as { id: string }
    await b.settle([seed.id])
    await b.panel.remember({ allowSend: true })
    const rem = b.newRememberedClient()

    const idles: Promise<void>[] = []
    const ownSub = `r7a-own-${Math.random().toString(36).slice(2, 6)}`
    const manSub = `r7a-man-${Math.random().toString(36).slice(2, 6)}`
    const devOldSub = `r7a-old-${Math.random().toString(36).slice(2, 6)}`
    const devCurSub = `r7a-cur-${Math.random().toString(36).slice(2, 6)}`
    for (const s of [ownSub, manSub, devOldSub, devCurSub]) {
      b.on(s, writeToolSteps(s, 200, 50, () => b.sendsOf(s).length))
    }
    b.on('r7a-m1', writeToolSteps('r7a-m1', 3, 40, () => b.sendsOf('r7a-m1').length))
    b.on('r7a-d1', writeToolSteps('r7a-d1', 3, 40, () => b.sendsOf('r7a-d1').length))
    b.on('r7a-d2', writeToolSteps('r7a-d2', 200, 45, () => b.sendsOf('r7a-d2').length))

    // 1. 用户自己的后台子代理（在 T3 之前就活着）
    const ownAg = await b.spawnSubagent(b.main, ownSub)
    ownAg.followup(userMessage(`own ${tag(ownSub)}`))
    idles.push(ownAg.whenIdle())
    await vi.waitFor(() => expect(b.sendsOf(ownSub).length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    const spawnFor: Record<string, string> = {}
    b.setOnWriteProbe(async rec => {
      for (const [parent, child] of Object.entries(spawnFor)) {
        if (rec.sessionId !== b.main || b.sendsOf(parent).length === 0) continue
        delete spawnFor[parent]
        const c = await b.spawnSubagent(b.main, child)
        c.followup(userMessage(`sub ${tag(child)}`))
        idles.push(c.whenIdle())
      }
    })

    // 2. 手动配对任务完成，留下 manSub
    spawnFor['r7a-m1'] = manSub
    const rm = await b.callManual(link, { kind: 'submit', requestId: 'r7a-1', text: `m1 ${tag('r7a-m1')}` }) as { id: string }
    await b.settle([rm.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf(manSub).length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    // 3. 记住本机第一笔 D1 完成，留下 devOldSub
    spawnFor['r7a-d1'] = devOldSub
    const rd1 = await rem.handle({ kind: 'submit', requestId: 'r7a-2', text: `d1 ${tag('r7a-d1')}` }) as { id: string }
    await b.settle([rd1.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf(devOldSub).length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    // 4. 记住本机第二笔 D2 在跑并拉起 devCurSub，随后 T3 bridge_cancel(D2)
    spawnFor['r7a-d2'] = devCurSub
    const rd2 = await rem.handle({ kind: 'submit', requestId: 'r7a-3', text: `d2 ${tag('r7a-d2')}` }) as { id: string }
    await vi.waitFor(() => expect(b.sendsOf(devCurSub).length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    const cancelAt = Date.now()
    await rem.handle({ kind: 'cancel', id: rd2.id })
    await sleep(1800)

    const lateCur = b.sendsOf(devCurSub).filter(s => s.at > cancelAt + 1000)
    const lateOld = b.sendsOf(devOldSub).filter(s => s.at > cancelAt + 1000)
    const lateMan = b.sendsOf(manSub).filter(s => s.at > cancelAt + 1000)
    const lateOwn = b.sendsOf(ownSub).filter(s => s.at > cancelAt + 1000)

    // 5. 紧接着撤销记住本机（forget）：这次 devOldSub 也必须 1 秒内停，而 manSub 和 ownSub 仍不停！
    const forgetAt = Date.now()
    await b.panel.forget()
    await sleep(1800)
    const afterForgetOld = b.sendsOf(devOldSub).filter(s => s.at > forgetAt + 1000)
    const afterForgetMan = b.sendsOf(manSub).filter(s => s.at > forgetAt + 1000)
    const afterForgetOwn = b.sendsOf(ownSub).filter(s => s.at > forgetAt + 1000)

    for (const s of [ownSub, manSub, devOldSub, devCurSub]) try { b.agentOf(s).cancel({ kind: 'disposed' }) } catch {}
    await Promise.all(idles.map(p => p.catch(() => {})))

    const dbg = () => JSON.stringify({
      cur: [b.sendsOf(devCurSub).length, lateCur.length],
      old: [b.sendsOf(devOldSub).length, lateOld.length, afterForgetOld.length],
      man: [b.sendsOf(manSub).length, lateMan.length, afterForgetMan.length],
      own: [b.sendsOf(ownSub).length, lateOwn.length, afterForgetOwn.length],
    })
    expect(lateCur, `bridge_cancel(D2) 未停掉 D2 自己派的 devCurSub ${dbg()}`).toEqual([])
    expect(lateOld.length, `bridge_cancel(D2) 误杀了同授权上一笔留下的 devOldSub ${dbg()}`).toBeGreaterThan(0)
    expect(lateMan.length, `bridge_cancel(D2) 误杀了手动配对的 manSub ${dbg()}`).toBeGreaterThan(0)
    expect(lateOwn.length, `bridge_cancel(D2) 误杀了用户自有的 ownSub ${dbg()}`).toBeGreaterThan(0)
    expect(afterForgetOld, `forgetDevice 未停掉记住本机上一笔留下的 devOldSub ${dbg()}`).toEqual([])
    expect(afterForgetMan.length, `forgetDevice 误杀了手动配对的 manSub ${dbg()}`).toBeGreaterThan(0)
    expect(afterForgetOwn.length, `forgetDevice 误杀了用户自有的 ownSub ${dbg()}`).toBeGreaterThan(0)
  })
})

describe('R8 [三轮专攻 #3] endParted / permit / dropManual：休眠唤醒首请求(health、双过期) + 撤销与到期碰撞', () => {
  it('R8a [攻点 · 休眠唤醒首请求是 health] 旧授权 p1 已过 5m 闲置期（任务留了后台子代理），新 extended 授权 p2 在线，休眠唤醒首条发 health(touch=false)：过期 p1 的子代理必须被清理停掉！', async () => {
    const { b, link: l1 } = await openManualBridge()
    const sub1 = `r8a-sub-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let subIdle: Promise<void> | undefined
    b.on('r8a-p1', writeToolSteps('r8a-p1', 3, 45, () => b.sendsOf('r8a-p1').length))
    b.on(sub1, writeToolSteps(sub1, 200, 45, () => b.sendsOf(sub1).length))
    b.setOnWriteProbe(async rec => {
      if (!spawned && rec.sessionId === b.main) {
        spawned = true
        const c = await b.spawnSubagent(b.main, sub1)
        c.followup(userMessage(`sub1 ${tag(sub1)}`))
        subIdle = c.whenIdle()
      }
    })
    const r1 = await b.callManual(l1, { kind: 'submit', requestId: 'r8a-1', text: `p1 ${tag('r8a-p1')}` }) as { id: string }
    await b.settle([r1.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf(sub1).length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    // p1 断线（limitOf = 5m），t=1m 配对 extended 长授权 p2
    l1.close(); await sleep(150)
    offset = 1 * MIN
    const l2 = await pairAgain(b, { extended: true })

    // 模拟电脑休眠到 t=7m（p1 已过期 2 分钟，p2 仍有效），唤醒后第一条请求是 health（touch=false）！
    offset = 7 * MIN
    const at = Date.now()
    await b.callManual(l2, { kind: 'health' })
    await sleep(1800)

    const lateSub1 = b.sendsOf(sub1).filter(s => s.at > at + 1000)
    try { b.agentOf(sub1).cancel({ kind: 'disposed' }) } catch {}
    await subIdle?.catch(() => {})
    l2.close()

    expect(lateSub1, '休眠唤醒首请求为 health(touch=false) 时，permit 跳过 parted 清理，已过期 p1 的后台子代理继续跑！').toEqual([])
  })

  it('R8b [攻点 · 休眠后新旧两个手动授权同时过期] 唤醒后首条请求触发 dropManual(expired)：已过期的旧 parted 授权留下的后台子代理也必须停下！', async () => {
    const { b, link: l1 } = await openManualBridge()
    const sub1 = `r8b-sub-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    let subIdle: Promise<void> | undefined
    b.on('r8b-p1', writeToolSteps('r8b-p1', 3, 45, () => b.sendsOf('r8b-p1').length))
    b.on(sub1, writeToolSteps(sub1, 200, 45, () => b.sendsOf(sub1).length))
    b.setOnWriteProbe(async rec => {
      if (!spawned && rec.sessionId === b.main) {
        spawned = true
        const c = await b.spawnSubagent(b.main, sub1)
        c.followup(userMessage(`sub1 ${tag(sub1)}`))
        subIdle = c.whenIdle()
      }
    })
    const r1 = await b.callManual(l1, { kind: 'submit', requestId: 'r8b-1', text: `p1 ${tag('r8b-p1')}` }) as { id: string }
    await b.settle([r1.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf(sub1).length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    // p1 断线（limitOf = 5m），t=1m 配对普通授权 p2（limitOf = 6m）
    l1.close(); await sleep(150)
    offset = 1 * MIN
    const l2 = await pairAgain(b, { extended: false })

    // 模拟休眠到 t=8m（p1 与 p2 都已过期！），唤醒后 p2 发任意请求 list 触发 dropManual('expired')
    offset = 8 * MIN
    const at = Date.now()
    const res = await b.attemptManual(l2, { kind: 'list' })
    expect(res.rejected).toBeDefined()
    await sleep(1800)

    const lateSub1 = b.sendsOf(sub1).filter(s => s.at > at + 1000)
    try { b.agentOf(sub1).cancel({ kind: 'disposed' }) } catch {}
    await subIdle?.catch(() => {})
    l2.close()

    expect(lateSub1, 'dropManual(expired) 没顺手清理 b.parted 中也已过期的授权，导致过期 p1 的后台子代理继续跑！').toEqual([])
  })

  it('R8c 12h 长授权断线后新普通授权在线，主人主动点撤销(disconnect)：两个授权的任务与子代理 1 秒内全部停', async () => {
    const { b, link: l1 } = await openManualBridge({ extended: true })
    b.on('r8c-ext', writeToolSteps('r8c-ext', 200, 45, () => b.sendsOf('r8c-ext').length))
    await b.callManual(l1, { kind: 'submit', requestId: 'r8c-1', text: `ext ${tag('r8c-ext')}` })
    await vi.waitFor(() => expect(b.sendsOf('r8c-ext').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    l1.close(); await sleep(150)

    const l2 = await pairAgain(b, { allowSend: false, extended: false })
    const at = Date.now()
    await b.panel.disconnect()
    await sleep(1800)
    expect(lateOf(b, 'r8c-ext', b.main, at), '主动撤销手动配对必须停掉 extended parted 任务').toEqual({ sends: 0, tools: 0 })
    l2.close()
  })
})

describe('R9 [三轮专攻 #4] workers.ts sweep：加载到一半用户碰它、加载慢不卡死、失败不重试、一次只载一个', () => {
  it('R9a [攻点 · ownerSpoke 异步空隙用户写了又撤回] sweep 正在读历史时用户写了又撤回（busy=false、fresh=false）：绝不可把用户刚碰过的会话归档', async () => {
    const b = await openAttackBridge({ workspaceRegistry: true })
    open.push(b)
    const r = await b.submit('r9a-init', 'r9a-init', C.NEW)
    await b.settle([r.id])
    const worker = b.sendsOf('r9a-init')[0]!.sessionId

    const ag = b.agentOf(worker)
    const origRead = ag.session.readEvents.bind(ag.session)
    let withdrew = false
    ag.session.readEvents = async () => {
      const evs = await origRead()
      if (!withdrew) {
        withdrew = true
        // 在 readEvents 返回旧历史后、retire() 之前，用户写了又撤回（0 live busy，0 T3 queued）
        b.owner.queueAndWithdraw(worker, `空隙撤回 ${tag('r9a-wd')}`, 'next-turn')
      }
      return evs
    }

    offset = 31 * MIN
    await b.panel.read()

    expect(withdrew).toBe(true)
    expect(b.archivedIds.map(String), 'sweep 的 ownerSpoke 空隙里用户写了又撤回，仍被归档了！').not.toContain(worker)
  })

  it('R9b [攻点 · 加载失败 + 一次只载一个 + 100 个未加载闲置会话] sweep 每次只加载 1 个未加载会话，加载失败记入 unreadable 后续不再重复尝试', async () => {
    const b = await openAttackBridge({ workspaceRegistry: true })
    open.push(b)
    // 开 3 个工作会话并全部卸载；让第 1 个加载失败，第 2、3 个记录同时在途加载数。
    const workers: string[] = []
    for (let i = 0; i < 3; i++) {
      const r = await b.submit(`r9b-${i}`, `r9b-${i}`, C.NEW)
      await b.settle([r.id])
      const w = b.sendsOf(`r9b-${i}`)[0]!.sessionId
      workers.push(w)
      await b.unloadSessionPreservingLog(w)
    }

    const sc = (b.host.ctx as unknown as {
      get(k: string): { resolveAgent(id: unknown): Promise<unknown> }
    }).get('sessionController')
    const origResolve = sc.resolveAgent.bind(sc)
    let activeLoads = 0, peakLoads = 0, failAttempts = 0
    sc.resolveAgent = async (id: unknown) => {
      const sid = String(id)
      activeLoads++; peakLoads = Math.max(peakLoads, activeLoads)
      try {
        await sleep(80)
        if (sid === workers[0]) { failAttempts++; throw new Error('DISK_LOAD_BROKEN') }
        return await origResolve(id)
      } finally {
        activeLoads--
      }
    }

    offset = 31 * MIN
    // 连续 4 次 sweep（panel.read）：第 1 次试 w0 失败并拉黑，第 2 次载 w1 并归档，第 3 次载 w2 并归档，第 4 次不再重试 w0！
    await b.panel.read()
    await b.panel.read()
    await b.panel.read()
    await b.panel.read()

    expect(peakLoads, '未加载会话一次同时加载了超过 1 个！').toBe(1)
    expect(failAttempts, '加载失败的会话在同一次运行里被反复重试！').toBe(1)
    expect(b.archivedIds.map(String)).not.toContain(workers[0])
    expect(b.archivedIds.map(String)).toContain(workers[1])
    expect(b.archivedIds.map(String)).toContain(workers[2])
  })

  it('R9c [攻点 · 慢加载阻塞面板/撤权] 未加载闲置会话 resolveAgent 耗时 1.5s 时，panel.forgetDevice（或 panel.read）不应被 30 分钟旧会话的慢加载拖死超过 1 秒', async () => {
    const b = await openAttackBridge({ workspaceRegistry: true })
    open.push(b)
    const r = await b.submit('r9c-init', 'r9c-init', C.NEW)
    await b.settle([r.id])
    const worker = b.sendsOf('r9c-init')[0]!.sessionId
    await b.unloadSessionPreservingLog(worker)

    const sc = (b.host.ctx as unknown as {
      get(k: string): { resolveAgent(id: unknown): Promise<unknown> }
    }).get('sessionController')
    const origResolve = sc.resolveAgent.bind(sc)
    const slowGate = Promise.withResolvers<void>()
    let loadStarted = false
    sc.resolveAgent = async (id: unknown) => {
      if (String(id) === worker) {
        loadStarted = true
        await slowGate.promise
      }
      return origResolve(id)
    }

    offset = 31 * MIN
    const t0 = realNow()
    const forgetPromise = b.panel.forget()
    // 等 800ms 看 forgetDevice 是否被 control() 末尾的 await sweepWorkers() 卡住！
    const settledIn800ms = await Promise.race([
      forgetPromise.then(() => true),
      sleep(800).then(() => false),
    ])
    slowGate.resolve()
    await forgetPromise
    const elapsed = realNow() - t0

    expect(loadStarted).toBe(true)
    expect(settledIn800ms, `panel.forget() 被 30 分钟旧工作会话的慢 load 卡住了 ${elapsed}ms（control() 末尾无上限 await sweepWorkers）！`).toBe(true)
  })
})

describe('R10 [三轮专攻 #5] 换回 hasDelegated：parked 子代理遇外部改只读（write: true→false）', () => {
  it('R10a parked(idle) 子代理在外部把 paired-device.v1.json 改成 write:false 后 1.5 秒被唤醒：必须 0 写入、0 上游请求', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)

    const child = `r10a-c-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    b.on('r10a-main', writeToolSteps('r10a-main', 3, 45, () => b.sendsOf('r10a-main').length))
    b.on('r10a-c1', writeToolSteps('r10a-c1', 1, 30, () => b.sendsOf('r10a-c1').length))
    b.on('r10a-c2', writeToolSteps('r10a-c2', 2, 30, () => b.sendsOf('r10a-c2').length))

    b.setOnWriteProbe(async rec => {
      if (!spawned && rec.sessionId === b.main) {
        spawned = true
        const sub = await b.spawnSubagent(b.main, child)
        sub.followup(userMessage(`first ${tag('r10a-c1')}`))
      }
    })

    const r = await b.submit('r10a-1', 'r10a-main')
    await b.settle([r.id], 15_000)
    await vi.waitFor(() => expect(b.sendsOf('r10a-c1').length).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
    await b.agentOf(child).whenIdle()

    // 外部直接改写授权文件为只读（write: true → false），等 1.5 秒再唤醒 parked 子代理！
    const editAt = Date.now()
    const d = loadDevice(b.dir)!
    writeFileSync(deviceRecordPath(b.dir), JSON.stringify({
      format: 1, id: d.id, sessionId: d.sessionId, write: false,
      key: d.key.toString('base64url'), rememberedAt: d.rememberedAt,
    }))
    await sleep(1500)

    b.agentOf(child).followup(userMessage(`wake-after-ro ${tag('r10a-c2')}`))
    await b.agentOf(child).whenIdle()

    const lateWrites = b.toolExecs.filter(t => t.sessionId === child && t.at > editAt + 1000 && t.wrote)
    const lateSends = b.sends.filter(s => s.sessionId === child && s.at > editAt + 1000)
    expect(lateWrites, '外部把授权文件改只读 1.5 秒后，parked 子代理唤醒仍以 workspace-write 写入！').toEqual([])
    expect(lateSends, '外部把授权文件改只读 1.5 秒后，parked 子代理唤醒仍发上游请求！').toEqual([])
  })
})
