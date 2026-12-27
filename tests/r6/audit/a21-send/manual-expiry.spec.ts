/**
 * A21-SEND · 手动配对（临时授权）的期限：断线不等于撤权，也不等于延期。
 * 0.2.21 定稿评审 T3 席查出的阻断：断线后授权到期，在跑的主会话任务不停。M2 是它的探针，收作回归。
 * 真实 DSH AgentLoop + write_probe。时钟只拨快 Date.now，真实计时器不动，所以这里验的是每步前那道检查；
 * 卡在一步里时靠到期计时器停，见 M2b。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectLocal, type LocalConnection } from '../../../../src/local-link.ts'
import { openAttackBridge, sleep, tag, userMessage, writeToolSteps, type AttackBridge } from './kit.ts'

vi.setConfig({ testTimeout: 60_000 })
const realNow = Date.now.bind(Date)
let offset = 0
vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
const MIN = 60_000
const open: AttackBridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())); offset = 0 })

async function manual(label: string, opts: { remember?: boolean; steps?: number } = {}) {
  const b = await openAttackBridge({ remember: opts.remember ?? false, mainMode: 'workspace-write', toolDelayMs: 15 } as never)
  open.push(b)
  const link = await b.pairManualAlso(b.main, true)
  const t = `mx-${label}`
  b.on(t, writeToolSteps(t, opts.steps ?? 160, 45, () => b.sendsOf(t).length))
  const r = await b.callManual(link, { kind: 'submit', requestId: `${t}-1`, text: `run ${tag(t)}` }) as { id: string }
  await vi.waitFor(() => expect(b.sendsOf(t).length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
  return { b, link, t, id: r.id, job: () => b.journal().find(j => j.id === r.id) as { state: string; error?: string } | undefined }
}
/** T3 comes back by the same connection name and the owner approves it again. */
async function pairAgain(b: AttackBridge): Promise<LocalConnection> {
  const { alias } = await b.panel.read() as { alias: string }
  const connecting = connectLocal({ name: alias, onCode: () => {}, timeoutMs: 4000 })
  void connecting.catch(() => {})
  let id: string | undefined
  for (let i = 0; i < 200 && id === undefined; i++) { id = (await b.panel.read() as { pending?: { id: string } }).pending?.id; if (id === undefined) await sleep(10) }
  await b.installed.control(b.main, { kind: 'pair', id, accept: true, allowSend: true })
  return connecting
}
/** Sends and tool runs of the task more than a second after `at`. */
const late = (b: AttackBridge, t: string, sid: string, at: number) => ({
  sends: b.sendsOf(t).filter(s => s.at > at + 1000).length,
  tools: b.toolExecs.filter(x => x.sessionId === sid && x.at > at + 1000).length,
})

describe('手动配对的期限', () => {
  it('M1 连线中到期：1 秒内停', async () => {
    const { b, t, job } = await manual('m1')
    offset = 6 * MIN
    const at = Date.now()
    await sleep(2200)
    expect(late(b, t, b.main, at)).toEqual({ sends: 0, tools: 0 })
    expect(job()?.state).not.toBe('completed')
  })

  it('M2 先断线再到期：同样 1 秒内停，不因为断线多给时间', async () => {
    const { b, link, t, job } = await manual('m2')
    link.close(); await sleep(250)
    expect(job()?.state).toBe('running')
    offset = 6 * MIN
    const at = Date.now()
    await sleep(2200)
    expect(late(b, t, b.main, at)).toEqual({ sends: 0, tools: 0 })
    expect(job()?.state).not.toBe('completed')
  })

  it('M3 断线但没到期：照常跑完，不误停', async () => {
    const { b, link, id, job } = await manual('m3', { steps: 14 })
    link.close()
    await b.settle([id], 20_000)
    expect(job()?.state).toBe('completed')
  })

  it('M4 断线后重新配对：T3 一直在用就不算闲置，旧任务继续；过了旧授权 30 分钟的总期限，照样停', async () => {
    const { b, link, t, job } = await manual('m4', { steps: 400 })
    link.close(); await sleep(250)
    const again = await pairAgain(b)
    for (let i = 1; i <= 3; i++) {
      offset = i * 4 * MIN
      await b.callManual(again, { kind: 'list' })
      await sleep(250)
    }
    const n = b.sendsOf(t).length
    await sleep(500)
    expect(b.sendsOf(t).length, '旧任务在 T3 重连并使用期间被误停').toBeGreaterThan(n)
    expect(job()?.state).toBe('running')
    for (const m of [16, 20, 24, 28]) { offset = m * MIN; await b.callManual(again, { kind: 'list' }); await sleep(60) }
    offset = 31 * MIN
    const at = Date.now()
    await sleep(2200)
    expect(late(b, t, b.main, at)).toEqual({ sends: 0, tools: 0 })
  })

  it('M5 断线后本人停用桥接：1 秒内停', async () => {
    const { b, link, t } = await manual('m5')
    link.close(); await sleep(250)
    const at = Date.now()
    await b.panel.disable()
    await sleep(1800)
    expect(late(b, t, b.main, at)).toEqual({ sends: 0, tools: 0 })
  })

  it('M6 记住本机派的活已做完、留了后台子代理；手动配对在线时撤销记住本机：那个子代理停，手动派的任务和子代理不停', async () => {
    // Manual pairing first, then this computer remembered: both grants hold the owner's session.
    const b = await openAttackBridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: 15 } as never)
    open.push(b)
    const link = await b.pairManualAlso(b.main, true)
    const seed = await b.callManual(link, { kind: 'submit', requestId: 'm6-seed', text: `seed ${tag('m6-seed')}` }) as { id: string }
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
        c.followup(userMessage(`子代理 ${tag(child)}`))
        idles.push(c.whenIdle())
      }
    })
    const own = `m6-dev-${Math.random().toString(36).slice(2, 6)}`, man = `m6-man-${Math.random().toString(36).slice(2, 6)}`
    b.on(own, writeToolSteps(own, 200, 45, () => b.sendsOf(own).length))
    b.on(man, writeToolSteps(man, 200, 45, () => b.sendsOf(man).length))
    b.on('m6-a', writeToolSteps('m6-a', 5, 45, () => b.sendsOf('m6-a').length))
    b.on('m6-b', writeToolSteps('m6-b', 200, 45, () => b.sendsOf('m6-b').length))
    spawnFor['m6-a'] = own
    const r1 = await rem.handle({ kind: 'submit', requestId: 'm6-1', text: `run ${tag('m6-a')}` }) as { id: string }
    await b.settle([r1.id], 20_000)
    expect(b.journal().find(j => j.id === r1.id)?.state).toBe('completed')
    await vi.waitFor(() => expect(b.sendsOf(own).length).toBeGreaterThan(3), { timeout: 10_000 })

    spawnFor['m6-b'] = man
    await b.callManual(link, { kind: 'submit', requestId: 'm6-2', text: `run ${tag('m6-b')}` })
    await vi.waitFor(() => expect(b.sendsOf(man).length).toBeGreaterThan(2), { timeout: 10_000 })

    const at = Date.now()
    await b.panel.forget()
    await sleep(2000)
    expect(b.sendsOf(own).filter(s => s.at > at + 1000), '撤权后，记住本机那笔留下的后台子代理还在跑').toEqual([])
    expect(b.sendsOf(man).filter(s => s.at > at + 1000).length, '手动配对派的子代理被误停').toBeGreaterThan(0)
    expect(b.sendsOf('m6-b').filter(s => s.at > at + 1000).length, '手动配对派的任务被误停').toBeGreaterThan(0)
    for (const c of [own, man]) try { b.agentOf(c).cancel({ kind: 'disposed' }) } catch {}
    await Promise.all(idles.map(p => p.catch(() => {})))
  })

  it('M7 只有临时配对：本人把主会话调成只读，T3 那一笔连同它派的子代理 1 秒内停、不再写', async () => {
    const b = await openAttackBridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: 15 } as never)
    open.push(b)
    const link = await b.pairManualAlso(b.main, true)
    await sleep(700)
    const child = `m7-sub-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false
    b.on('m7-main', writeToolSteps('m7-main', 80, 45, () => b.sendsOf('m7-main').length))
    b.on('m7-sub', writeToolSteps('m7-sub', 80, 45, () => b.sendsOf('m7-sub').length))
    b.setOnWriteProbe(async rec => {
      if (spawned || rec.sessionId !== b.main) return
      spawned = true
      const c = await b.spawnSubagent(b.main, child)
      c.followup(userMessage(`子代理 ${tag('m7-sub')}`))
    })
    await b.callManual(link, { kind: 'submit', requestId: 'm7-1', text: `run ${tag('m7-main')}` })
    await vi.waitFor(() => expect(b.toolExecs.some(t => t.sessionId === child && t.wrote)).toBe(true), { timeout: 10_000 })
    const at = Date.now()
    b.host.setSandboxMode(b.main, 'read-only')
    await sleep(2000)
    expect(b.toolExecs.filter(t => t.sessionId === child && t.at > at + 1000 && t.wrote)).toEqual([])
    expect(b.sends.filter(x => x.sessionId === child && x.at > at + 1000)).toEqual([])
    link.close()
  })
})
