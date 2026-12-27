import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { expect, it } from 'vitest'
import { createServer } from '../src/mcp.ts'

it.each([true, false])('disconnect guidance matches remembered mode = %s', async saved => {
  const [local, remote] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'disconnect-guide', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
  const tips = { manualPair: '手动配对', required: '请授权', readOnly: '只读', unreachable: '未连接', notSent: '没提交' }
  const server = createServer(async () => { throw Error('listing tools cannot dispatch') }, true, saved ? { remembered: tips } : {})
  try {
    await Promise.all([server.connect(remote), client.connect(local)])
    const { tools } = await client.listTools()
    const text = tools.find(t => t.name === 'bridge_disconnect')!.description!
    expect(text).toContain('仅用户要求或 diagnostics.next 要求时调')
    expect(text).toContain('bridge_cancel')
    if (saved) {
      expect(text).toContain('保留本机授权')
      expect(text).toContain('不会取消任务')
      expect(text).not.toContain('需重新配对')
      expect(text).not.toContain('重新配对')
    } else expect(text).toContain('重新配对')
  } finally {
    await client.close()
    await server.close()
  }
})
