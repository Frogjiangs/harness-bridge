import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { createServer } from '../../../src/mcp.ts'
import { LocalLinkError } from '../../../src/local-link.ts'
import type { Command, Handle } from '../../../src/protocol.ts'

// 12-18 02:13：同时派 11 笔，DSH 忙着开会话，等结果的回复晚了几秒，11 笔全报「连接未按时回复」，其实都在跑。
const late = () => new LocalLinkError('E_LINK_TIMEOUT', 'no response within 18000 ms')
const running = (ids: readonly string[]) => ({ done: [], running: ids.map(id => ({ id, state: 'running' })) })
const finished = (ids: readonly string[]) => ({ done: ids.map(id => ({ id, state: 'completed', result: 'ok' })), running: [] })

let client: Client | undefined
beforeEach(() => { vi.useFakeTimers() })
afterEach(async () => { vi.useRealTimers(); await client?.close(); client = undefined })

/** Each wait is answered by the next step: a value after the full wait, or the link's own timeout 3 s later. */
async function open(steps: Array<unknown | 'late' | 'early'>) {
  const asked: Array<Command & { kind: 'wait' }> = []
  const handle: Handle = async command => {
    if (command.kind !== 'wait') return {}
    asked.push(command)
    const step = steps[Math.min(asked.length, steps.length) - 1]
    if (step === 'early') throw late()
    await new Promise(r => setTimeout(r, (command.timeoutMs ?? 15_000) + (step === 'late' ? 3000 : 0)))
    if (step === 'late') throw late()
    if (step instanceof Error) throw step
    return step
  }
  const [a, b] = InMemoryTransport.createLinkedPair()
  client = new Client({ name: 'test', version: '1' })
  await Promise.all([createServer(handle, true).connect(b), client.connect(a)])
  const call = async (args: Record<string, unknown>) => {
    const reply = client!.callTool({ name: 'bridge_wait', arguments: args }) as Promise<CallToolResult>
    reply.catch(() => {})
    await vi.advanceTimersByTimeAsync(59_000)
    const { isError, content } = await reply
    return { isError: !!isError, value: JSON.parse((content[0] as { text: string }).text) }
  }
  return { asked, call }
}

describe('等结果时 DSH 回得太晚', () => {
  const ids = Array.from({ length: 11 }, (_, i) => `job-${i + 1}`)

  it('11 笔一起等，头一轮没按时回：接着问，照样拿到结果，不报错', async () => {
    for (const until of ['any', 'all']) {
      const { asked, call } = await open(['late', finished(ids)])
      const { isError, value } = await call({ ids, until })
      expect(isError).toBe(false)
      expect(value.done).toHaveLength(11)
      expect(asked).toHaveLength(2)
      expect(asked[1]!.ids).toEqual(ids)
    }
  })

  it('单笔等到结束也一样，而且从原来的位置接着看', async () => {
    const { asked, call } = await open([{ job: { id: 'j', state: 'running' }, events: [], cursor: 7 }, 'late',
      { job: { id: 'j', state: 'completed', result: 'ok' }, events: [], cursor: 9 }])
    const { isError, value } = await call({ id: 'j', until: 'terminal', timeoutMs: 55_000 })
    expect(isError).toBe(false)
    expect(value.job.state).toBe('completed')
    expect(asked.map(c => c.after)).toEqual([undefined, 7, 7])
  })

  it('all 分两轮拿到结果后等满超时，按原顺序保留正文，未确认的逐笔提示原号续查', async () => {
    const { asked, call } = await open([
      { ...running(['a', 'b', 'd']), done: finished(['c']).done },
      { ...running(['b', 'd']), done: finished(['a']).done },
      'late',
    ])
    const { isError, value } = await call({ ids: ['a', 'b', 'c', 'd'], until: 'all' })
    expect(isError).toBe(false)
    expect(value).toEqual({
      done: finished(['a', 'c']).done,
      running: [],
      errors: ['b', 'd'].map(id => ({
        id, error: 'WAIT_UNCONFIRMED', message: expect.stringMatching(/原任务号.*bridge_wait.*查询.*不要重发/),
      })),
    })
    expect(asked.map(c => [c.ids, c.timeoutMs])).toEqual([
      [['a', 'b', 'c', 'd'], 15_000], [['a', 'b', 'd'], 15_000], [['b', 'd'], 15_000], [['b', 'd'], 7_000],
    ])
  })

  it.each([
    ['提早超时', 'early', 'E_LINK_TIMEOUT'],
    ['撤权', new LocalLinkError('E_LINK_REVOKED', 'revoked'), 'E_LINK_REVOKED'],
    ['断连', new LocalLinkError('E_LINK_CLOSED', 'closed'), 'E_LINK_CLOSED'],
    ['配对超时', new LocalLinkError('E_LINK_TIMEOUT', 'pairing', { reason: 'pair-timeout' }), 'E_LINK_TIMEOUT'],
  ])('all 已有结果后%s仍报错，不返回先前正文', async (_, failure, reason) => {
    const { asked, call } = await open([{ ...running(['b']), done: finished(['a']).done }, failure])
    const { isError, value } = await call({ ids: ['a', 'b'], until: 'all', timeoutMs: 30_000 })
    expect(isError).toBe(true)
    expect(value).toEqual({ error: expect.objectContaining({ reason }) })
    expect(asked).toHaveLength(2)
  })

  it.each(['超时', '回复'])('all 收到终止信号后遇到%s也不返回先前正文', async outcome => {
    const controller = new AbortController()
    const register = vi.spyOn(McpServer.prototype, 'registerTool')
    let calls = 0
    createServer(async () => {
      if (++calls === 1) return { ...running(['b']), done: finished(['a']).done }
      await new Promise(r => setTimeout(r, 15_000))
      controller.abort()
      if (outcome === '回复') return running(['b'])
      throw late()
    }, true)
    // 客户端取消后会丢弃回包，直接检查工具是否返回了正文。
    const wait = register.mock.calls.find(([name]) => name === 'bridge_wait')![2]
    register.mockRestore()
    const reply = Reflect.apply(wait, undefined, [{ ids: ['a', 'b'], until: 'all', timeoutMs: 15_000 },
      { mcpReq: { signal: controller.signal } }])
    await vi.advanceTimersByTimeAsync(15_000)
    const response = await reply
    expect(response).toMatchObject({ isError: true })
    expect(JSON.stringify(response)).not.toContain('result')
    expect(calls).toBe(2)
  })

  it.each(['any', 'all'])('%s 一直没回：到了说好的时间就报错，不会没完没了地问', async until => {
    const { asked, call } = await open(['late'])
    const { isError, value } = await call({ ids, until })
    expect(isError).toBe(true)
    expect(value.error.reason).toBe('E_LINK_TIMEOUT')
    expect(asked).toHaveLength(4)
  })

  it('立刻就失败的不重问；还没等满时间就答「在跑」的也照旧', async () => {
    const early = await open(['early'])
    expect((await early.call({ ids, until: 'any' })).isError).toBe(true)
    expect(early.asked).toHaveLength(1)
    const quiet = await open([running(ids)])
    expect((await quiet.call({ ids, until: 'any' })).value.running).toHaveLength(11)
  })
})
