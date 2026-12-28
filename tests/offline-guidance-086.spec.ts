/**
 * 0.4.86：DSH 没开时，已记住本机的连接该怎么说。
 * 实测（12-26，日用 DSH 关着）：bridge_list 叫人“在会话的桥接面板启用连接”。其实授权还在，打开 DSH 就会自动接上。
 */
import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { NEXT, REMEMBERED_TIPS } from '../src/health-report.ts'
import { LocalLinkError } from '../src/local-link.ts'
import { createServer } from '../src/mcp.ts'

const QUERIES: Array<[string, Record<string, unknown>]> = [
  ['bridge_status', { id: 'job-1' }],
  ['bridge_wait', { id: 'job-1', until: 'terminal', timeoutMs: 1000 }],
  ['bridge_wait', { id: 'job-1', after: 0, timeoutMs: 0 }],
  ['bridge_cancel', { id: 'job-1' }],
  ['bridge_list', { limit: 1 }],
  ['bridge_route', {}],
]
const SUBMITS: Array<[string, Record<string, unknown>]> = [
  ['主会话', { requestId: 'offline-1', text: '看一下' }],
  ['新会话', { requestId: 'offline-2', text: '看一下', sessionId: 'new' }],
]
const closed = () => new LocalLinkError('E_LINK_UNAVAILABLE', 'no harness is listening on this link', { cause: { code: 'ENOENT' } })
const lost = () => new LocalLinkError('E_LINK_CLOSED', 'the link failed', { reason: 'link-lost' })

async function refusal(tool: string, args: Record<string, unknown>, error: () => Error, remembered = true) {
  const [local, remote] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'offline-guide', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
  const server = createServer(async () => { throw error() }, true, remembered ? { remembered: REMEMBERED_TIPS } : {})
  try {
    await Promise.all([server.connect(remote), client.connect(local)])
    const reply = await client.callTool({ name: tool, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
    expect(reply.isError).toBe(true)
    return JSON.parse(reply.content[0]!.text).error as { reason: string; message: string }
  } finally {
    await client.close()
    await server.close()
  }
}

describe('已记住本机，DSH 没开', () => {
  it.each(QUERIES)('%s 说打开 DSH 就会接上，不叫人重新配对或启用', async (tool, args) => {
    const { reason, message } = await refusal(tool, args, closed)
    expect(reason).toBe('E_LINK_UNAVAILABLE')
    expect(message).toBe(NEXT.grantUnreachable)
    expect(message).toContain('打开 DSH Desktop')
    expect(message).toContain('不用重新配对')
    expect(message).toContain('不要重发')
    expect(message).not.toMatch(/启用连接|bridge_pair|本次没有提交/)
  })

  it.each(SUBMITS)('派活到%s：说清这次没有提交，接上后用原号再交', async (_, args) => {
    const { reason, message } = await refusal('bridge_submit', args, closed)
    expect(reason).toBe('E_LINK_UNAVAILABLE')
    expect(message).toBe(REMEMBERED_TIPS.notSent)
    expect(message).toContain('自动接上')
    expect(message).toContain('本次没有提交')
    expect(message).toContain('原 requestId')
    expect(message).not.toMatch(/启用连接|bridge_pair|bridge_list|不要重发/)
  })

  it('连上以后才断的不一样：结果可能已经登记，仍先查回', async () => {
    const { reason, message } = await refusal('bridge_submit', SUBMITS[0]![1], lost)
    expect(reason).toBe('E_LINK_CLOSED')
    expect(message).toContain('bridge_list({requestId})')
    expect(message).not.toContain('本次没有提交')
  })
})

describe('手工配对的连接', () => {
  it.each([...QUERIES, ['bridge_submit', SUBMITS[0]![1]] as [string, Record<string, unknown>]])('%s 仍按原来的说法，请用户启用连接', async (tool, args) => {
    const { reason, message } = await refusal(tool, args, closed, false)
    expect(reason).toBe('E_LINK_UNAVAILABLE')
    expect(message).toContain('启用连接')
    expect(message).not.toContain('自动接上')
  })
})

describe('照着报错做，不会走错', () => {
  const refuse = (reason: string) => () => Object.assign(new Error(reason), { code: 'E_LINK_REMOTE', remoteCode: reason })
  const NEW = SUBMITS[1]![1], MAIN = SUBMITS[0]![1]

  it('接着问时会话号不对：不叫人去掉 sessionId（那会发进用户的主对话）', async () => {
    const { message } = await refusal('bridge_submit', { ...MAIN, sessionId: 'job-1' }, refuse('BOUND_SESSION_ONLY'))
    expect(message).toContain('本次未提交')
    expect(message).toContain('不要只去掉 sessionId')
    expect(message).toContain('sessionId:"new"')
  })
  it('没开「自己选文件夹」：不叫人去掉 cwd（那会在主会话的文件夹里动手）', async () => {
    const { message } = await refusal('bridge_submit', { ...NEW, cwd: 'D:\\项目' }, refuse('FOLDERS_OFF'))
    expect(message).toContain('不要自己去掉 cwd')
    expect(message).not.toContain('不想等')
  })
  it('主会话正忙：记住本机的提醒可以另开；临时配对开不了，就不提', async () => {
    expect((await refusal('bridge_submit', MAIN, refuse('SESSION_BUSY'))).message).toContain('sessionId:"new"')
    expect((await refusal('bridge_submit', { ...MAIN, sessionId: 'w-1' }, refuse('SESSION_BUSY'))).message).not.toContain('sessionId:"new"')
    expect((await refusal('bridge_submit', MAIN, refuse('SESSION_BUSY'), false)).message).not.toContain('sessionId:"new"')
  })
  it('改线路时主会话正忙：说线路没改，不说重交任务', async () => {
    const { message } = await refusal('bridge_route', { pick: 'go' }, refuse('SESSION_BUSY'))
    expect(message).toContain('线路没有改')
    expect(message).not.toContain('requestId')
  })
  it.each([[true, '改权限'], [false, 'bridge_disconnect']] as const)('只能查看的连接派活（记住本机 %s）：说怎么放开', async (remembered, how) => {
    const { reason, message } = await refusal('bridge_submit', MAIN, refuse('READ_ONLY'), remembered)
    expect(reason).toBe('READ_ONLY')
    expect(message).toContain(how)
  })
  it('授权没有了：请用户在面板重新记住，连回来先查原任务，不要重发', async () => {
    const { message } = await refusal('bridge_status', { id: 'job-1' }, refuse('PAIR_REQUIRED'))
    expect(message).toContain('「记住这台电脑」')
    expect(message).toContain('不要重发')
  })
})

it('连接器入口用的就是这一套说法', () => {
  const cli = readFileSync(new URL('../src/subscription-cli.ts', import.meta.url), 'utf8')
  expect(cli).toMatch(/remembered:\s*remembered\s*\?\s*REMEMBERED_TIPS\s*:\s*undefined/)
})
