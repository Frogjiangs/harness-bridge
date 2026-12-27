import { expect, it, vi } from 'vitest'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { LocalLinkError } from '../../../src/local-link.ts'
import { createServer } from '../../../src/mcp.ts'
import type { Command, Handle, WaitAnyReply } from '../../../src/protocol.ts'

// Replay with -t 'seed=2026122675'. Each case owns its random stream and its MCP connection.
const modes = ['complete', 'timeout', 'reviewed', 'unreviewed', 'revoked'] as const
const cases = modes.flatMap((mode, m) => Array.from({ length: 64 }, (_, i) => ({
  mode, n: i % 32 + 1, singles: i < 32, seed: 2026122600 + m * 64 + i,
})).filter(c => c.n > 1 || mode === 'complete'))

const answer = (id: string) => ({ id, state: 'completed', result: `body/${id}` })
const running = (ids: string[]) => ids.map(id => ({ id, state: 'running' }))
const getId = (item: { id: string }) => item.id
type Step = { ids: string[], reply: WaitAnyReply | 'timeout' | 'revoked', ms?: number }

it.each(cases)('bridge_wait all $mode n=$n singles=$singles seed=$seed', async ({ mode, n, singles, seed }) => {
  let x = seed
  const draw = () => {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5
    return (x >>> 0) / 2 ** 32
  }
  const shuffle = (ids: string[]) => ids.map(id => ({ id, key: draw() })).sort((a, b) => a.key - b.key).map(r => r.id)
  const ids = shuffle(Array.from({ length: n }, (_, i) => `job-${i}`))
  const arrival = shuffle(ids)
  // Decide the outcome before the first call. A reviewed job must have at least one later batch.
  const cut = mode === 'complete' ? n : 1 + Math.floor(draw() * (n - 1))
  const count = mode === 'reviewed' ? n : cut
  const outcome = (id: string) => {
    if (id !== arrival[cut - 1]) return answer(id)
    if (mode === 'reviewed') return { id, state: 'uncertain', reviewed: true, activity: { action: 'none' } }
    if (mode === 'unreviewed') return singles ? { id, state: 'uncertain' }
      : { id, state: 'uncertain', activity: { action: 'reconcile' } }
    return answer(id)
  }
  const remaining = (at: number) => ids.filter(id => arrival.indexOf(id) >= at)
  const rest = remaining(count)
  const done = ids.filter(id => !rest.includes(id)).map(outcome)
  const steps: Step[] = []
  for (let from = 0, to = 1; to <= count; to++) {
    if (!singles && to !== cut && to !== count && draw() < 0.5) continue
    steps.push({ ids: remaining(from), reply: { done: arrival.slice(from, to).map(outcome), running: running(remaining(to)) } })
    from = to
  }
  // The first link timeout costs 18 s of a 20 s budget. The second exhausts the remaining 2 s.
  if (mode === 'timeout') steps.push({ ids: rest, reply: 'timeout' }, { ids: rest, reply: 'timeout', ms: 2000 })
  if (mode === 'revoked') steps.push({ ids: rest, reply: 'revoked' })

  const seen: Command[] = []
  const handle: Handle = async command => {
    const step = steps[seen.length]
    seen.push(structuredClone(command))
    if (!step) throw Error('unexpected command')
    if (step.reply === 'revoked') throw new LocalLinkError('E_LINK_REVOKED', 'revoked')
    if (step.reply === 'timeout') {
      await new Promise(resolve => setTimeout(resolve, (step.ms ?? 15_000) + 3000))
      throw new LocalLinkError('E_LINK_TIMEOUT', 'late')
    }
    return step.reply
  }
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'wait-all-sweep', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
  const progress: unknown[] = []
  async function wait(batch: string[]) {
    const request = client.callTool({ name: 'bridge_wait', arguments: { ids: batch, until: 'all', timeoutMs: 20_000 } },
      { timeout: 30_000, onprogress: event => { progress.push(event) } }) as Promise<CallToolResult>
    const [reply] = await Promise.all([request, vi.advanceTimersByTimeAsync(24_000)])
    expect(seen).toEqual(steps.map(({ ids, ms }) => ({ kind: 'wait', ids, until: 'any', timeoutMs: ms ?? 15_000 })))
    expect(reply.content).toHaveLength(1)
    const block = reply.content[0]
    if (block?.type !== 'text') throw Error('expected MCP text')
    return { reply, value: JSON.parse(block.text) }
  }

  vi.useFakeTimers()
  try {
    await Promise.all([createServer(handle, true).connect(b), client.connect(a)])
    const { reply, value } = await wait(ids)
    if (mode === 'revoked') {
      expect(reply.isError).toBe(true)
      expect(value).toEqual({ error: { code: 'bridge_command_failed', reason: 'E_LINK_REVOKED', message: expect.any(String) } })
      expect(JSON.stringify([reply, progress])).not.toContain('body/')
      return
    }
    expect(reply.isError).not.toBe(true)
    const errors = rest.map(id => ({ id, error: 'WAIT_UNCONFIRMED', message: expect.stringMatching(/原任务号.*bridge_wait.*查询.*不要重发/) }))
    expect(value).toEqual(mode === 'timeout' ? { done, running: [], errors } : { done, running: running(rest) })
    const explained = [...value.done, ...value.running, ...(value.errors ?? [])].map(getId)
    expect(explained.sort()).toEqual([...ids].sort())
    if (rest.length) {
      steps.push({ ids: rest, reply: { done: rest.map(answer), running: [] } })
      const resumed = await wait((value.errors ?? value.running).map(getId))
      expect(resumed.reply.isError).not.toBe(true)
      expect(resumed.value).toEqual({ done: rest.map(answer), running: [] })
    }
  } finally {
    vi.useRealTimers()
    await client.close()
  }
})
