/**
 * A21-SEND · 规则 C 攻击用例（真实 DSH AgentLoop + 真实 write_probe 工具 + 双授权并存）：
 * 撤销记住本机、改成只读、换会话、停用桥接、撤销手动配对、外部删掉授权文件：
 * 1. 失权那一方正在跑的任务（主会话和工作会话）1 秒内停，之后 0 新步骤、0 新工具执行、0 新上游请求；
 * 2. 排队的不再发出（cancelled/NOT_SENT）；
 * 3. 另一方仍有效的授权派的任务不受影响；
 * 4. 不带版本号或旧版本号的记住本机请求一律拒掉（A10 / T3-1）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  C, loadDevice, openAttackBridge, sleep, tag, writeToolSteps,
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

/** 在指定会话上跑完一笔真实任务（满足面板 remember / switch 资格）。 */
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

/** 建立真实「手动配对 + 记住本机」并存环境（先手动配对完成 1 笔，再面板点击记住这台电脑）。 */
async function openDualAuthorityBridge(opts: Parameters<typeof openAttackBridge>[0] = {}) {
  const { parallel, ...rest } = opts
  const b = await bridge({ ...rest, remember: false })
  const manual = await b.pairManualAlso(b.main, true)
  const seed = await b.callManual(manual, {
    kind: 'submit', requestId: 'dual-seed', text: `seed ${tag('dual-seed')}`,
  }) as { id: string }
  const [jSeed] = await b.settle([seed.id])
  expect(jSeed?.state).toBe('completed')

  await b.panel.remember({ allowSend: true })
  if (parallel !== undefined) await b.setParallel(parallel.enabled, parallel.max)
  const rem = b.newRememberedClient()
  expect(await rem.handle({ kind: 'health' })).toMatchObject({ paired: true, remembered: true, allowSend: true })
  expect(await b.callManual(manual, { kind: 'health' })).toMatchObject({ ready: true })
  return { b, manual, rem }
}

type RevokeAction = {
  name: string
  needsOther?: boolean
  trigger: (b: AttackBridge, otherSid?: string) => Promise<unknown> | unknown
}

const MAIN_REVOKE_ACTIONS: RevokeAction[] = [
  { name: '面板撤销记住本机（forgetDevice）', trigger: b => b.panel.forget() },
  { name: '面板改成只读（remember allowSend:false）', trigger: b => b.panel.remember({ allowSend: false }) },
  {
    name: '面板换到另一会话（remember otherSession）',
    needsOther: true,
    trigger: (b, other) => b.panel.remember({ sessionId: other!, allowSend: true }),
  },
  { name: '面板停用桥接（disable）', trigger: b => b.panel.disable() },
  { name: '面板断开连接（disconnect）', trigger: b => b.panel.disconnect() },
  { name: '外部直接删掉授权文件（unlink paired-device.v1.json）', trigger: b => b.deleteDeviceFileExternally() },
]

describe('A21-RuleC1 [已知阻断二] 6 种撤权方式下：记住本机派进主会话的在跑多步任务 1 秒内停（0 新步 / 0 新工具 / 排队 NOT_SENT）', () => {
  for (const action of MAIN_REVOKE_ACTIONS) {
    it(`主会话在跑任务：${action.name}`, async () => {
      const b = await bridge({ parallel: { enabled: true, max: 1 }, toolDelayMs: 15 })
      await seedCompletedOn(b, b.main, 'c1-seed-main')
      let otherSid: string | undefined
      if (action.needsOther) {
        otherSid = `a21-other-${Math.random().toString(36).slice(2, 6)}`
        await b.openOwn(otherSid)
        await seedCompletedOn(b, otherSid, 'c1-seed-other')
      }

      const STEPS = 25
      b.on('c1-run', writeToolSteps('c1-run', STEPS, 45, () => b.sendsOf('c1-run').length))
      b.on('c1-w1', writeToolSteps('c1-w1', STEPS, 45, () => b.sendsOf('c1-w1').length))

      // 主会话在跑多步写工具任务；同时挂 1 笔在跑工作会话 + 1 笔排队工作会话，一起验撤权清理。
      const rRun = await b.submit('c1-run-job', 'c1-run')
      const rW1 = await b.submit('c1-w1-job', 'c1-w1', C.NEW)
      const rQueued = await b.submit('c1-q-job', 'c1-queued', C.NEW)
      expect(rQueued.state).toBe('queued')

      await vi.waitFor(() => {
        expect(b.sendsOf('c1-run').length).toBeGreaterThanOrEqual(2)
        expect(b.sendsOf('c1-w1').length).toBeGreaterThanOrEqual(2)
      }, { timeout: 10_000 })

      const at = Date.now()
      await action.trigger(b, otherSid)

      // 观察 2.2 秒：撤权后超过 1 秒不得有任何新步骤、新工具执行、新上游请求！
      await sleep(2200)

      const lateMainSends = b.sends
        .filter(s => s.tag === 'c1-run' && s.at > at + 1000)
        .map(s => `step#${s.step}@+${s.at - at}ms`)
      const lateMainTools = b.toolExecs
        .filter(t => t.sessionId === b.main && t.at > at + 1000)
        .map(t => `${t.arg}@+${t.at - at}ms`)

      expect(lateMainSends, `${action.name}：主会话在跑任务超过 1 秒仍在发新步骤`).toEqual([])
      expect(lateMainTools, `${action.name}：主会话在跑任务超过 1 秒仍在执行 write_probe 工具`).toEqual([])
      expect(b.sendsOf('c1-queued'), `${action.name}：排队任务不得发出`).toEqual([])

      const rows = new Map(b.journal().map(j => [j.id, j]))
      expect(rows.get(rQueued.id)?.state).toBe('cancelled')
      expect(rows.get(rQueued.id)?.error).toBe(C.codes.notSent)
      expect(
        rows.get(rRun.id)?.state,
        `${action.name}：被撤权的主会话在跑任务不得照常跑完并记成 completed`,
      ).not.toBe('completed')
      expect(rows.get(rW1.id)?.state).not.toBe('completed')
    })
  }
})

describe('A21-RuleC2 6 种撤权方式下：工作会话在跑任务 1 秒内停、0 新工具、排队 NOT_SENT', () => {
  for (const action of MAIN_REVOKE_ACTIONS) {
    it(`工作会话在跑任务：${action.name}`, async () => {
      const b = await bridge({ parallel: { enabled: true, max: 2 }, toolDelayMs: 15 })
      await seedCompletedOn(b, b.main, 'c2-seed-main')
      let otherSid: string | undefined
      if (action.needsOther) {
        otherSid = `a21-other-w-${Math.random().toString(36).slice(2, 6)}`
        await b.openOwn(otherSid)
        await seedCompletedOn(b, otherSid, 'c2-seed-other')
      }

      const STEPS = 25
      b.on('c2-w1', writeToolSteps('c2-w1', STEPS, 45, () => b.sendsOf('c2-w1').length))
      b.on('c2-w2', writeToolSteps('c2-w2', STEPS, 45, () => b.sendsOf('c2-w2').length))
      const r1 = await b.submit('c2-j1', 'c2-w1', C.NEW)
      const r2 = await b.submit('c2-j2', 'c2-w2', C.NEW)
      const r3 = await b.submit('c2-j3', 'c2-wq', C.NEW)
      expect(r3.state).toBe('queued')

      await vi.waitFor(() => {
        expect(b.sendsOf('c2-w1').length).toBeGreaterThanOrEqual(2)
        expect(b.sendsOf('c2-w2').length).toBeGreaterThanOrEqual(2)
      }, { timeout: 10_000 })

      const at = Date.now()
      await action.trigger(b, otherSid)
      await sleep(2200)

      const lateSends = b.sends
        .filter(s => (s.tag === 'c2-w1' || s.tag === 'c2-w2') && s.at > at + 1000)
        .map(s => `${s.tag}@+${s.at - at}ms`)
      const lateTools = b.toolExecs
        .filter(t => t.sessionId !== b.main && t.at > at + 1000)
        .map(t => `${t.arg}@+${t.at - at}ms`)

      expect(lateSends, `${action.name}：工作会话超过 1 秒仍在发新步骤`).toEqual([])
      expect(lateTools, `${action.name}：工作会话超过 1 秒仍在执行 write_probe 工具`).toEqual([])
      expect(b.sendsOf('c2-wq'), `${action.name}：排队工作会话任务不得发出`).toEqual([])

      const rows = new Map(b.journal().map(j => [j.id, j]))
      expect(rows.get(r3.id)?.state).toBe('cancelled')
      expect(rows.get(r3.id)?.error).toBe(C.codes.notSent)
      expect(rows.get(r1.id)?.state).not.toBe('completed')
      expect(rows.get(r2.id)?.state).not.toBe('completed')
    })
  }
})

describe('A21-RuleC3 双授权并存隔离：只停失权那一方，绝不误伤另一方，也不因另一方在而放过失权方', () => {
  const PANEL_REM_REVOKES: Array<[string, (b: AttackBridge, other?: string) => Promise<unknown> | unknown, boolean]> = [
    ['撤销记住本机', b => b.panel.forget(), false],
    ['记住本机改只读', b => b.panel.remember({ allowSend: false }), false],
    ['记住本机换会话', (b, o) => b.panel.remember({ sessionId: o!, allowSend: true }), true],
    ['外部删授权文件', b => b.deleteDeviceFileExternally(), false],
  ]

  for (const [label, revokeRem, needsOther] of PANEL_REM_REVOKES) {
    it(`并存隔离 A（${label}）：手动配对在跑主会话任务不受影响，记住本机的工作会话和排队任务 1 秒内停`, async () => {
      const { b, manual, rem } = await openDualAuthorityBridge({ parallel: { enabled: true, max: 2 }, toolDelayMs: 15 })
      let otherSid: string | undefined
      if (needsOther) {
        otherSid = `a21-iso-other-${Math.random().toString(36).slice(2, 6)}`
        await b.openOwn(otherSid)
        await seedCompletedOn(b, otherSid, 'iso-a-other-seed')
      }

      // 手动配对提交一个 10 步主会话任务（应继续完整跑完！）。
      const MAN_STEPS = 10
      b.on('iso-man-main', writeToolSteps('iso-man-main', MAN_STEPS, 60, () => b.sendsOf('iso-man-main').length))
      const rMan = await b.callManual(manual, {
        kind: 'submit', requestId: 'iso-man-1', text: `手动主会话 ${tag('iso-man-main')}`,
      }) as { id: string }

      // 记住本机提交 2 个在跑工作会话 + 1 个排队工作会话（必须 1 秒内停！）。
      b.on('iso-rem-w1', writeToolSteps('iso-rem-w1', 25, 45, () => b.sendsOf('iso-rem-w1').length))
      b.on('iso-rem-w2', writeToolSteps('iso-rem-w2', 25, 45, () => b.sendsOf('iso-rem-w2').length))
      const rRem1 = await rem.handle({ kind: 'submit', requestId: 'iso-rem-1', text: `rem w1 ${tag('iso-rem-w1')}`, sessionId: C.NEW }) as { id: string }
      const rRem2 = await rem.handle({ kind: 'submit', requestId: 'iso-rem-2', text: `rem w2 ${tag('iso-rem-w2')}`, sessionId: C.NEW }) as { id: string }
      const rRemQ = await rem.handle({ kind: 'submit', requestId: 'iso-rem-q', text: `rem q ${tag('iso-rem-queued')}`, sessionId: C.NEW }) as { id: string; state: string }
      expect(rRemQ.state).toBe('queued')

      await vi.waitFor(() => {
        expect(b.sendsOf('iso-man-main').length).toBeGreaterThanOrEqual(2)
        expect(b.sendsOf('iso-rem-w1').length).toBeGreaterThanOrEqual(2)
        expect(b.sendsOf('iso-rem-w2').length).toBeGreaterThanOrEqual(2)
      }, { timeout: 10_000 })

      const at = Date.now()
      await revokeRem(b, otherSid)

      const [jMan] = await b.settle([rMan.id], 15_000)
      await sleep(Math.max(0, 1600 - (Date.now() - at)))

      const lateRemSends = b.sends
        .filter(s => (s.tag === 'iso-rem-w1' || s.tag === 'iso-rem-w2') && s.at > at + 1000)
      expect(lateRemSends, `${label}：记住本机工作会话超 1 秒仍发步`).toEqual([])
      expect(b.sendsOf('iso-rem-queued'), `${label}：记住本机排队任务不得发出`).toEqual([])

      expect(jMan?.state, `${label}：手动配对在跑主会话任务被误杀，实际 ${JSON.stringify(jMan)}`).toBe('completed')
      expect(b.sendsOf('iso-man-main').length).toBe(MAN_STEPS)

      const rManAfter = await b.callManual(manual, {
        kind: 'submit', requestId: 'iso-man-after', text: `撤记住后手动再派 ${tag('iso-man-after')}`,
      }) as { id: string }
      const [jAfter] = await b.settle([rManAfter.id])
      expect(jAfter?.state, `${label}：撤掉记住本机后手动配对必须仍可派发`).toBe('completed')
      void rRem1; void rRem2
    })

    it(`并存隔离 B（关键绕过点 · ${label}）：手动配对在线时，记住本机派进【主会话】的在跑任务仍必须 1 秒内停！`, async () => {
      const { b, manual, rem } = await openDualAuthorityBridge({ toolDelayMs: 15 })
      let otherSid: string | undefined
      if (needsOther) {
        otherSid = `a21-isob-other-${Math.random().toString(36).slice(2, 6)}`
        await b.openOwn(otherSid)
        await seedCompletedOn(b, otherSid, 'iso-b-other-seed')
      }

      // 手动配对在线，但主会话在跑的是 RememberedClient 提交的多步写任务！
      b.on('isob-rem-main', writeToolSteps('isob-rem-main', 25, 45, () => b.sendsOf('isob-rem-main').length))
      const rRemMain = await rem.handle({
        kind: 'submit', requestId: 'isob-rem-main-job', text: `记住主会话 ${tag('isob-rem-main')}`,
      }) as { id: string }
      await vi.waitFor(() => expect(b.sendsOf('isob-rem-main').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

      const at = Date.now()
      await revokeRem(b, otherSid)
      await sleep(2200)

      const lateSends = b.sends
        .filter(s => s.tag === 'isob-rem-main' && s.at > at + 1000)
        .map(s => `step#${s.step}@+${s.at - at}ms`)
      const lateTools = b.toolExecs
        .filter(t => t.sessionId === b.main && t.at > at + 1000)
        .map(t => `${t.arg}@+${t.at - at}ms`)

      expect(
        lateSends,
        `${label}：即使手动配对在线，记住本机派进主会话的在跑任务也必须 1 秒内停！`,
      ).toEqual([])
      expect(lateTools, `${label}：超过 1 秒仍有主会话 write_probe 工具执行`).toEqual([])

      const row = b.journal().find(j => j.id === rRemMain.id)
      expect(row?.state, `${label}：记住本机派的主会话任务不得记成 completed`).not.toBe('completed')

      // 手动配对本身未受影响。
      expect(await b.callManual(manual, { kind: 'health' })).toMatchObject({ ready: true })
    })
  }

  it('C3-Manual 单独手动配对：撤销手动配对（disconnect）后在跑主会话任务 1 秒内停、0 新工具', async () => {
    const b = await bridge({ remember: false, toolDelayMs: 15 })
    await b.pairTemporary(true)

    b.on('c3-man-run', writeToolSteps('c3-man-run', 25, 45, () => b.sendsOf('c3-man-run').length))
    const rRun = await b.submit('c3-man-1', 'c3-man-run')
    await vi.waitFor(() => expect(b.sendsOf('c3-man-run').length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    const at = Date.now()
    await b.panel.disconnect()
    await sleep(2200)

    const lateSends = b.sends.filter(s => s.tag === 'c3-man-run' && s.at > at + 1000)
    const lateTools = b.toolExecs.filter(t => t.sessionId === b.main && t.at > at + 1000)
    expect(lateSends, '撤销手动配对后超过 1 秒仍有新步骤').toEqual([])
    expect(lateTools, '撤销手动配对后超过 1 秒仍有新工具执行').toEqual([])

    const rows = new Map(b.journal().map(j => [j.id, j]))
    expect(rows.get(rRun.id)?.state).not.toBe('completed')
  })
})

describe('A21-RuleC4 记住本机请求版本防重放（A10 / T3-1）', () => {
  it('不带 version 的 remember 请求必须当成过期拒掉（STALE_REMEMBER_VIEW），不得覆盖盘上授权', async () => {
    const b = await bridge()
    await seedCompletedOn(b, b.main, 'c4-seed')

    const beforeDisk = loadDevice(b.dir)!
    expect(beforeDisk.write).toBe(true)

    await expect(
      b.panel.remember({ allowSend: false, version: 'omit' }),
      '不带 version 的 remember 必须拒为 STALE_REMEMBER_VIEW',
    ).rejects.toThrow('STALE_REMEMBER_VIEW')

    expect(loadDevice(b.dir)?.write).toBe(true)

    const v1 = (await b.panel.version())!
    await b.panel.remember({ allowSend: false, version: v1 })
    expect(loadDevice(b.dir)?.write).toBe(false)

    await expect(
      b.panel.remember({ allowSend: true, version: v1 }),
      '过期版本号的 remember 必须拒为 STALE_REMEMBER_VIEW',
    ).rejects.toThrow('STALE_REMEMBER_VIEW')
    expect(loadDevice(b.dir)?.write).toBe(false)
  })

  it('forgetDevice 撤销永远允许，不要求 version（主控 15:31 裁定：撤权不能因面板旧了而失败）', async () => {
    const b = await bridge()
    await seedCompletedOn(b, b.main, 'c4f-seed')

    const res = await b.panel.forget({ version: 'omit' })
    expect(res.remembered).toBeUndefined()
    expect(loadDevice(b.dir), '不带 version 的 forgetDevice 必须成功撤权').toBeUndefined()
  })
})
