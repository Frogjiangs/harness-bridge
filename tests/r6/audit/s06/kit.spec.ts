// S06 · 夹具自检：0.2.18 的主会话路径在本夹具上照常（记住本机 → 提交 → 答复 → 只发一次、权限与目录可读）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openBridge, type Bridge } from './kit.ts'

vi.setConfig({ testTimeout: 30_000 })
const open: Bridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())) })

describe('S06 夹具自检', () => {
  it('主会话：一笔任务只发一次，答复和用量记在它名下，权限与目录读得到', async () => {
    const b = await openBridge()
    open.push(b)
    const r = await b.submit('s06-kit-1', 'kit-1')
    const [job] = await b.settle([r.id])
    expect(job?.state, JSON.stringify(job)).toBe('completed')
    expect(job?.result).toContain('kit-1')
    expect(b.sendsOf('kit-1')).toHaveLength(1)
    expect(b.sendsOf('kit-1')[0]).toMatchObject({ sessionId: b.main, mode: 'workspace-write' })
    expect(b.sendsOf('kit-1')[0]!.cwd ?? b.host.work).toBe(b.host.work)
    expect(b.workerSessions()).toEqual([])
  })
})
