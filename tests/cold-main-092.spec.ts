/** DSH 重开后，主会话要等有人用到才载入。T3 的第一笔不管派到哪，桥都得自己先把主会话载入：工作会话的权限和文件夹是照着它定的。 */
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { C, openAttackBridge, tag, type AttackBridge } from './r6/audit/a21-send/kit.ts'

vi.setConfig({ testTimeout: 60_000 })
const opened: AttackBridge[] = []
afterEach(async () => { await Promise.all(opened.splice(0).map(b => b.close())) })

const loaded = (b: AttackBridge, id: string) => b.host.ctx.agents.get(SessionId(id)) !== undefined

describe('DSH 重开后的第一笔任务', () => {
  for (const where of ['旧工作会话', '新工作会话', '主会话'] as const) it(`派到${where}：主会话还没载入，也照收、照做`, async () => {
    const b = await openAttackBridge()
    opened.push(b)
    const first = await b.submit('cold-first', 'cold-first', C.NEW)
    expect((await b.settle([first.id]))[0]?.state).toBe('completed')
    const worker = b.sendsOf('cold-first')[0]!.sessionId
    await b.unloadSessionPreservingLog(worker)
    await b.unloadSessionPreservingLog(b.main)
    await b.restart()
    expect([loaded(b, b.main), loaded(b, worker)]).toEqual([false, false])

    const target = { 旧工作会话: worker, 新工作会话: 'new', 主会话: undefined }[where]
    const again = await b.attempt({ kind: 'submit', requestId: 'cold-again', text: `重开后 ${tag('cold-again')}`, ...(target === undefined ? {} : { sessionId: target }) })
    expect(again.rejected, again.message).toBeUndefined()
    expect((await b.settle([again.id]))[0]?.state).toBe('completed')
    const sent = b.sendsOf('cold-again')[0]!.sessionId
    if (where === '旧工作会话') expect(sent).toBe(worker)
    else if (where === '主会话') expect(sent).toBe(b.main)
    else expect([b.main, worker]).not.toContain(sent)
    expect(loaded(b, b.main)).toBe(true)
  })
})
