/** N11 · Harness Bridge extensible route support:
 * - 11 MCP tools unchanged; `bridge_route` accepts `'auto'`, `'go'`, `'ollama'` and new valid route names while rejecting `'official'` and secret prefixes.
 * - `liveRoute` projects 3rd/4th routes and `quotaUnknown: true` meters without leaking secrets or private config.
 * - `live-agent` does NOT report `subscription-exhausted` when `go` & `ollama` are exhausted if a 3rd route is eligible. */
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { createServer } from '../../../src/mcp.ts'
import { liveRoute } from '../../../src/live-service.ts'
import { isValidPick, isValidRouteName, type Command } from '../../../src/protocol.ts'
import { openLiveHost, type LiveHost } from '../agent/live-fixture.ts'

const clients: Client[] = []
const hosts: LiveHost[] = []

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close()
  for (const h of hosts.splice(0)) await h.close()
})

async function connectMcp() {
  const seen: Command[] = []
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await createServer(async cmd => {
    seen.push(cmd)
    return { ok: true, command: cmd }
  }).connect(serverSide)
  const client = new Client({ name: 'n11-bridge-test', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  clients.push(client)
  await client.connect(clientSide)
  return {
    client,
    seen,
    call: (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }, { timeout: 5_000 }),
  }
}

describe('N11 · Harness Bridge MCP & protocol extensible routes', () => {
  it('keeps the exact 11 tools and allows new route names in bridge_route while rejecting official and secrets', async () => {
    expect(isValidRouteName('go')).toBe(true)
    expect(isValidRouteName('ollama')).toBe(true)
    expect(isValidRouteName('qwen-token-plan-cn')).toBe(true)
    expect(isValidRouteName('acme-sub')).toBe(true)
    expect(isValidRouteName('official')).toBe(false)
    expect(isValidRouteName('auto')).toBe(false)
    expect(isValidRouteName('sk-secret-key')).toBe(false)
    expect(isValidPick('auto')).toBe(true)
    expect(isValidPick('qwen-token-plan-cn')).toBe(true)
    expect(isValidPick('official')).toBe(false)

    const { client, seen, call } = await connectMcp()
    const { tools } = await client.listTools()
    expect(tools.map(t => t.name).sort()).toEqual([
      'bridge_cancel', 'bridge_connection', 'bridge_disconnect', 'bridge_events',
      'bridge_health', 'bridge_list', 'bridge_pair', 'bridge_route',
      'bridge_status', 'bridge_submit', 'bridge_wait',
    ])

    // Legacy picks and new 3rd/4th route picks succeed.
    for (const pick of ['auto', 'go', 'ollama', 'qwen-token-plan-cn', 'acme-sub']) {
      const res = await call('bridge_route', { pick })
      expect(res.isError, pick).not.toBe(true)
    }
    expect(seen.map(c => c.kind === 'route' ? c.pick : undefined)).toEqual([
      'auto', 'go', 'ollama', 'qwen-token-plan-cn', 'acme-sub',
    ])

    // Official and secret-prefixed names are refused (by schema validation or handler).
    for (const bad of ['official', 'sk-123456', 'BAD ROUTE']) {
      const res = await call('bridge_route', { pick: bad })
      expect(res.isError, bad).toBe(true)
      const block = res.content[0]
      expect(block?.type === 'text' ? block.text : '').toBeTruthy()
    }
  })

  it('projects 3rd/4th routes and quotaUnknown meters through liveRoute with zero secret leaks', () => {
    const view = {
      apiVersion: 1,
      pick: 'qwen-token-plan-cn',
      active: { route: 'qwen-token-plan-cn', endpointId: 'qwen-1', startedAt: 1000 },
      meters: {
        go: { eligible: false, checkedAt: 1000, windows: [{ key: 'rolling', percent: 100, status: 'exhausted' }] },
        ollama: { eligible: false, checkedAt: 1000, includedUsd: 0, allowanceUsd: 20 },
        'qwen-token-plan-cn': { eligible: true, checkedAt: 1000, quotaUnknown: true },
        'acme-sub': { eligible: true, checkedAt: 1000, quotaUnknown: true },
        // Invalid / secret-like keys MUST be filtered out.
        'sk-leaked': { eligible: true, checkedAt: 1000 },
        official: { eligible: true, checkedAt: 1000 },
      },
      lastReceipt: { route: 'qwen-token-plan-cn', endpointId: 'qwen-1', state: 'ok', at: 1000 },
    }

    const r = liveRoute(view)
    expect(r.protocol).toBe(1)
    expect(r.mode).toBe('qwen-token-plan-cn')
    expect(r.active).toBe('qwen-1')
    expect(r.inFlight).toMatchObject({ route: 'qwen-token-plan-cn', endpointId: 'qwen-1' })
    expect(Object.keys(r.meters ?? {}).sort()).toEqual(['acme-sub', 'go', 'ollama', 'qwen-token-plan-cn'])
    expect(r.meters?.['qwen-token-plan-cn']).toEqual({ eligible: true, checkedAt: 1000, quotaUnknown: true })
    expect(r.meters?.['acme-sub']).toEqual({ eligible: true, checkedAt: 1000, quotaUnknown: true })
    expect(r.meters).not.toHaveProperty('sk-leaked')
    expect(r.meters).not.toHaveProperty('official')
  })

  it('does not block live-agent as subscription-exhausted when go & ollama are exhausted but a 3rd route is eligible', async () => {
    const host = await openLiveHost()
    hosts.push(host)
    await host.open('s-third')
    const now = Date.now()
    let meters: Record<string, { eligible: boolean; checkedAt: number; quotaUnknown?: boolean }> = {
      go: { eligible: false, checkedAt: now },
      ollama: { eligible: false, checkedAt: now },
    }
    const stub = {
      apiVersion: 1,
      view: () => ({ pick: 'auto', meters }),
      pick: () => {},
      owns: () => false,
      project: () => ({ apiVersion: 1, pick: 'auto', meters }),
    }
    const { liveDesktopAgent, LIVE_CODES } = await import('../../../src/live-agent.ts')
    const agent = liveDesktopAgent(host.ctx, () => stub)
    expect(agent.inspect('s-third')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })

    meters = {
      go: { eligible: false, checkedAt: now },
      ollama: { eligible: false, checkedAt: now },
      'qwen-token-plan-cn': { eligible: true, checkedAt: now, quotaUnknown: true },
    }
    const st = agent.inspect('s-third')
    expect(st.available).toBe(true)
    expect(st.reason).toBeUndefined()
  })
})
