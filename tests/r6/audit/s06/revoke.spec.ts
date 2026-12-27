// S06-R · 停下来。裁定 3：撤权、断开、停用（含卸载插件）——在跑的 1 秒内停步，不再发新步骤；
// 关掉并行或上限设 0——没发出的立即撤回记 cancelled/NOT_SENT，在跑的让它跑完，此后不再新建、不再派。
// 两类都要求：没发出的记 NOT_SENT，已发出的不许说成没发出。每笔在跑的任务都是「调工具 → DSH 自己接着发下一步」的长循环。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { C, openBridge, sleep, steps, type Bridge } from './kit.ts'

vi.setConfig({ testTimeout: 60_000 })
const open: Bridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())) })

type Stop = (b: Bridge) => Promise<unknown> | unknown
/** halt：在跑的 1 秒内停步；finish：在跑的跑完、主会话不受影响。 */
const stops: Array<[string, Stop, 'halt' | 'finish']> = [
  ['撤掉记住本机', b => { b.revokeDevice() }, 'halt'],
  ['面板断开', b => b.control({ kind: 'disconnect' }), 'halt'],
  ['停用桥接', b => b.control({ kind: 'disable' }), 'halt'],
  ['卸载插件（退出）', b => b.installed.close(), 'halt'],
  ['关掉并行开关', b => b.setParallel(false, 4), 'finish'],
  ['上限改成 0', b => b.setParallel(true, 0), 'finish'],
]
const STEPS = 30, STEP_MS = 40

describe('S06-R 停下来：按裁定 3 停步或跑完，记账不说谎', () => {
  for (const [name, stop, kind] of stops) {
    it(`${name}（${kind === 'halt' ? '1 秒内停步' : '在跑的跑完'}）`, async () => {
      const b = await openBridge({ parallel: { enabled: true, max: 4 } })
      open.push(b)
      const tags = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5']
      for (const t of [...tags, 'r-main']) b.on(t, steps(t, STEPS, STEP_MS, () => b.sendsOf(t).length))
      await b.submit('s06-r-main', 'r-main')
      for (const t of tags) await b.submit(`s06-${t}`, t, C.NEW)
      // 前 4 笔在跑、循环出步骤；后 2 笔排在桥里。
      await vi.waitFor(() => expect(tags.slice(0, 4).every(t => b.sendsOf(t).length >= 2)).toBe(true), { timeout: 10_000 })
      const running = new Set(tags.filter(t => b.sendsOf(t).length > 0))
      const createdBefore = b.created().length
      const at = Date.now()
      await stop(b)
      // 没发出的：立即撤回。
      await sleep(300)
      const early = new Map(b.journal().map(j => [j.requestId, j]))
      for (const t of tags.filter(t => !running.has(t))) {
        expect(`${early.get(`s06-${t}`)?.state}/${early.get(`s06-${t}`)?.error}`, `${t} 没发出，应立即撤回`).toBe('cancelled/NOT_SENT')
      }
      if (kind === 'halt') {
        await sleep(2500)
        const late = b.sends.filter(s => s.at > at + 1000).map(s => `${s.tag}@${s.at - at}ms`)
        expect(late, '停下后超过 1 秒仍有新步骤').toEqual([])
      } else {
        // 在跑的跑完（主会话那笔也照常），之后不再新建、不再派。
        await b.settle(b.journal().filter(j => running.has(j.requestId.slice(4)) || j.requestId === 's06-r-main').map(j => j.id), 30_000)
        for (const t of [...running, 'r-main']) expect(b.sendsOf(t).length, `${t} 应跑完全部 ${STEPS} 步`).toBe(STEPS)
        expect(b.created().length, '关掉后又建了工作会话').toBe(createdBefore)
      }
      const rows = new Map(b.journal().map(j => [j.requestId, j]))
      for (const t of tags) {
        const job = rows.get(`s06-${t}`)!
        const sent = b.sendsOf(t).length > 0
        if (sent) expect(job.error, `${t} 已发出却记成没发出`).not.toBe(C.codes.notSent)
        else expect(`${job.state}/${job.error}`, `${t} 没发出`).toBe('cancelled/NOT_SENT')
        if (kind === 'finish' && sent) expect(job.state, t).toBe('completed')
      }
      expect(tags.filter(t => !running.has(t)).every(t => b.sendsOf(t).length === 0), '撤回的又发出了').toBe(true)
      if (kind === 'finish') expect(rows.get('s06-r-main')?.state).toBe('completed')
    })
  }
})
