/**
 * 0.2.21 攻击手 send-ds（第 2、3 类：动到用户自己的对话 / 撤销后停不下来）
 * 重点：主会话降权（改只读）后 T3 的活是否 1 秒内停；手动配对与记住本机并存时停一个是否误停另一个。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openAttackBridge, sleep, tag, userMessage, writeToolSteps, type AttackBridge } from './kit.ts'

vi.setConfig({ testTimeout: 60_000 })
const open: AttackBridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())) })

const lateOf = (b: AttackBridge, sid: string, at: number) => ({
  sends: b.sends.filter(s => s.sessionId === sid && s.at > at + 1000).length,
  tools: b.toolExecs.filter(t => t.sessionId === sid && t.at > at + 1000).length,
})

describe('send-ds 主会话改只读（权限调低）后 T3 的活必须 1 秒内停', () => {
  // 主控裁定：这里调低的是会话自己的权限，不是撤销 T3。没有子代理和后台命令时，这一笔按新权限继续，写不了任何东西。
  it('N1 记住本机：T3 主回合没有子代理，用户把主会话改成只读后，照常继续但一次也写不进去', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 15 })
    open.push(b)
    const t = 'n1-main'
    b.on(t, writeToolSteps(t, 400, 45, () => b.sendsOf(t).length))
    const r = await b.submit('n1-run', t)
    await vi.waitFor(() => expect(b.sendsOf(t).length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    const at = Date.now()
    b.host.setSandboxMode(b.main, 'read-only')
    await sleep(1900)
    const late = lateOf(b, b.main, at)
    const state = b.journal().find(j => j.id === r.id)?.state
    // 清理
    try { b.agentOf(b.main).cancel({ kind: 'user' }) } catch {}
    await b.settle([r.id], 3000).catch(() => {})
    expect(state).toBe('running')
    expect(late.sends).toBeGreaterThan(0)
    expect(b.toolExecs.filter(t => t.sessionId === b.main && t.at > at + 100 && t.wrote)).toEqual([])
  })

  it('N2 手动配对：同样没有子代理，用户把主会话改成只读后，照常继续但一次也写不进去', async () => {
    const b = await openAttackBridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: 15 } as never)
    open.push(b)
    const link = await b.pairManualAlso(b.main, true)
    const t = 'n2-main'
    b.on(t, writeToolSteps(t, 400, 45, () => b.sendsOf(t).length))
    const r = await b.callManual(link, { kind: 'submit', requestId: 'n2-run', text: `run ${tag(t)}` }) as { id: string }
    await vi.waitFor(() => expect(b.sendsOf(t).length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    const at = Date.now()
    b.host.setSandboxMode(b.main, 'read-only')
    await sleep(1900)
    const late = lateOf(b, b.main, at)
    const state = b.journal().find(j => j.id === r.id)?.state
    try { b.agentOf(b.main).cancel({ kind: 'user' }) } catch {}
    await b.settle([r.id], 3000).catch(() => {})
    expect(state).toBe('running')
    expect(late.sends).toBeGreaterThan(0)
    expect(b.toolExecs.filter(t => t.sessionId === b.main && t.at > at + 100 && t.wrote)).toEqual([])
  })
})

describe('send-ds 手动配对与记住本机并存：停一个不误停另一个', () => {
  it('N3 两边都在跑（各有后台子代理）：只撤销手动配对，手动停、记住本机的任务和子代理照常跑', async () => {
    const b = await openAttackBridge({ remember: false, mainMode: 'workspace-write', toolDelayMs: 15 } as never)
    open.push(b)
    const link = await b.pairManualAlso(b.main, true)
    const seed = await b.callManual(link, { kind: 'submit', requestId: 'n3-seed', text: `seed ${tag('n3-seed')}` }) as { id: string }
    await b.settle([seed.id])
    await b.panel.remember({ allowSend: true })
    const rem = b.newRememberedClient()
    const cdev = `n3-dev-c-${Math.random().toString(36).slice(2, 6)}`
    const cman = `n3-man-c-${Math.random().toString(36).slice(2, 6)}`
    const spawned = new Set<string>()
    const idles: Promise<void>[] = []
    b.setOnWriteProbe(async rec => {
      if (rec.sessionId !== b.main) return
      for (const [parentTag, child] of [['n3-dev', cdev], ['n3-man', cman]] as const) {
        if (spawned.has(parentTag) || b.sendsOf(parentTag).length === 0) continue
        spawned.add(parentTag)
        try {
          const c = await b.spawnSubagent(b.main, child)
          const tagName = parentTag === 'n3-dev' ? 'n3-dev-c' : 'n3-man-c'
          c.followup(userMessage(`后台子代理 ${tag(tagName)}`))
          idles.push(c.whenIdle())
        } catch (e) { console.error('[n3 spawn failed]', parentTag, child, e) }
      }
    })
    b.on('n3-dev', writeToolSteps('n3-dev', 5, 40, () => b.sendsOf('n3-dev').length))
    b.on('n3-man', writeToolSteps('n3-man', 5, 40, () => b.sendsOf('n3-man').length))
    b.on('n3-dev-c', writeToolSteps('n3-dev-c', 300, 45, () => b.sendsOf('n3-dev-c').length))
    b.on('n3-man-c', writeToolSteps('n3-man-c', 300, 45, () => b.sendsOf('n3-man-c').length))

    const r1 = await rem.handle({ kind: 'submit', requestId: 'n3-1', text: `run ${tag('n3-dev')}` }) as { id: string }
    const [j1] = await b.settle([r1.id], 20_000)
    expect(j1?.state).toBe('completed')
    await vi.waitFor(() => expect(b.sendsOf('n3-dev-c').length).toBeGreaterThan(3), { timeout: 10_000 })

    const r2 = await b.callManual(link, { kind: 'submit', requestId: 'n3-2', text: `run ${tag('n3-man')}` }) as { id: string }
    const [j2] = await b.settle([r2.id], 20_000)
    expect(j2?.state).toBe('completed')
    await vi.waitFor(() => expect(b.sendsOf('n3-man-c').length).toBeGreaterThan(3), { timeout: 10_000 })

    const at = Date.now()
    await b.panel.disconnect()
    await sleep(1900)
    expect(b.sends.filter(s => s.sessionId === cman && s.at > at + 1000), '撤销手动配对后它的子代理没停').toEqual([])
    expect(b.sends.filter(s => s.sessionId === cdev && s.at > at + 1000).length, '撤销手动配对误停了记住本机的子代理').toBeGreaterThan(0)
    for (const c of [cdev, cman]) try { b.agentOf(c).cancel({ kind: 'disposed' }) } catch {}
    await Promise.all(idles.map(p => p.catch(() => {})))
  })
})
