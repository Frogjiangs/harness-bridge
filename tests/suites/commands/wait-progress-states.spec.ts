import { expect, it } from 'vitest'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { createServer } from '../../../src/mcp.ts'
import type { WaitAnyReply } from '../../../src/protocol.ts'

it.each([
  { state: 'completed', result: 'B', label: '已完成' },
  { state: 'cancelled', label: '已结束' },
  { state: 'failed', error: 'TURN_FAILED', label: '已结束' },
  // Unreviewed uncertainty returns immediately, before the next progress notification.
  { state: 'uncertain', reviewed: true, activity: { action: 'none' }, label: '已结束' },
])('bridge_wait all keeps the cumulative progress label after $state', async ({ label, ...outcome }) => {
  const a = { id: 'a', state: 'completed', result: 'A' }
  const b = { id: 'b', ...outcome }
  const c = { id: 'c', state: 'completed', result: 'C' }
  const d = { id: 'd', state: 'completed', result: 'D' }
  const queued = { id: 'd', state: 'queued', waiting: { reason: 'worker_slot' as const, since: Date.now() }, position: 2, ahead: 1 }
  const rounds: WaitAnyReply[] = [
    { done: [a], running: [{ id: 'b', state: 'running' }, { id: 'c', state: 'running' }, queued] },
    { done: [b], running: [{ id: 'c', state: 'running' }, queued] },
    { done: [c], running: [queued] },
    { done: [d], running: [] },
  ]
  const [local, remote] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'wait-progress-states', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
  const server = createServer(async () => structuredClone(rounds.shift()), true)
  const progress: unknown[] = []
  try {
    await Promise.all([server.connect(remote), client.connect(local)])
    const reply = await client.callTool(
      { name: 'bridge_wait', arguments: { ids: ['b', 'a', 'c', 'd'], until: 'all' } },
      { timeout: 5000, onprogress: event => { progress.push(event) } },
    ) as CallToolResult
    expect(reply.isError).not.toBe(true)
    const block = reply.content[0]
    if (block?.type !== 'text') throw Error('expected MCP text')
    expect(JSON.parse(block.text)).toEqual({ done: [b, a, c, d], running: [] })
    expect(progress).toMatchObject(['已完成', label, label].map((prefix, i) => ({
      progress: i + 1,
      message: expect.stringMatching(new RegExp(`^${prefix} ${i + 1}/4 笔，已等 [0-9]+ 秒（排队等名额、排第 2）$`)),
    })))
  } finally {
    await client.close()
  }
})
