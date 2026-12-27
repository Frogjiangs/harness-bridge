import type { Context } from '@deepseek-ai/cordis'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { expect, it, onTestFinished, vi } from 'vitest'
import { parseView } from '../../../src/client/remote.ts'
import { DesktopClient } from '../../../src/desktop-client.ts'
import { installLiveDesktop } from '../../../src/live-desktop.ts'
import { subscriptionsOf, type LiveProjection } from '../../../src/live-service.ts'
import { createServer } from '../../../src/mcp.ts'
import { JobStore } from '../../../src/store.ts'
import { openLiveHost, SERVICE } from './live-fixture.ts'

it('面板与只读 bridge_route 同步显示当前官方余额开关，换会话不沿用、不改选路、不发单', async () => {
  const db = new JobStore(':memory:')
  onTestFinished(() => db.close())
  const host = await openLiveHost({ panel: true })
  onTestFinished(() => host.close())
  const first = 's-official-a', next = 's-official-b'
  const flags = new Map([[first, true]])

  // Only extend the fixture's protocol-1 response. Keep its real per-session picks and counters.
  const original = Symbol.for('cordis.original')
  type Flash = { project(id: string): LiveProjection }
  const proxy = host.ctx.get(SERVICE) as Flash & { [original]?: Flash }
  const flash = proxy[original] ?? proxy
  const project = flash.project.bind(flash)
  const projection = vi.spyOn(flash, 'project').mockImplementation(id => ({
    ...project(id),
    ...(flags.has(id) ? { officialBalanceEnabled: flags.get(id) } : {}),
  }))
  onTestFinished(() => { projection.mockRestore() })
  host.knobs.slot = vi.fn(async () => {})

  let installed!: ReturnType<typeof installLiveDesktop>
  await host.ctx.plugin({
    name: 'harness-bridge-official-visibility(test)',
    inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
    apply(ctx: Context) { installed = installLiveDesktop(ctx, db) },
  })
  const { control } = installed
  const owner = async (id: string) => parseView(await control(id, { kind: 'read' }), id)
  const desktop = new DesktopClient('subscription')
  onTestFinished(() => desktop.close())
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await createServer(command => desktop.handle(command), true).connect(serverSide)
  const client = new Client({ name: 'official-visibility', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  onTestFinished(() => client.close())
  await client.connect(clientSide)

  async function pair(id: string) {
    const { alias } = await control(id, { kind: 'enable', alias: id })
    const offer = await desktop.handle({ kind: 'pair', alias }) as { code: string }
    const pending = await vi.waitFor(async () => {
      const { pending } = await owner(id)
      expect(pending).toMatchObject({ code: offer.code })
      return pending!
    }, { timeout: 5_000 })
    await control(id, { kind: 'pair', id: pending.id, accept: true, allowSend: false })
    await expect.poll(() => desktop.handle({ kind: 'connection' }), { timeout: 5_000 })
      .toMatchObject({ paired: true, allowSend: false })
  }

  async function check(id: string, mode: string, enabled?: boolean) {
    const view = await owner(id)
    expect(view).toMatchObject({ sessionId: id, connected: true, allowSend: false, jobs: [] })
    const reply = await client.callTool({ name: 'bridge_route', arguments: {} }) as CallToolResult
    expect(reply.isError).not.toBe(true)
    const block = reply.content[0]
    if (block?.type !== 'text') throw Error('bridge_route returned no JSON')
    for (const [source, result] of Object.entries({ owner: view.route, bridge_route: JSON.parse(block.text) })) {
      const label = `${id} · ${source}`
      expect(result, label).toMatchObject({ simulation: false, protocol: 1, mode })
      if (enabled === undefined) expect(result, label).not.toHaveProperty('officialBalanceEnabled')
      else expect(result, label).toHaveProperty('officialBalanceEnabled', enabled)
    }
  }

  await host.open(first)
  await host.open(next)
  subscriptionsOf(host.ctx)!.pick(next, 'ollama', 'user')
  const picksBeforeReads = host.knobs.calls.pick
  await pair(first)
  await check(first, 'auto', true)
  flags.set(first, false)
  await check(first, 'auto', false)
  flags.set(first, true)
  await check(first, 'auto', true)

  // Reuse the connector. The new session initially has no switch signal, then explicitly reports OFF.
  desktop.close()
  await control(first, { kind: 'disable' })
  await pair(next)
  await check(next, 'ollama')
  flags.set(next, false)
  await check(next, 'ollama', false)
  expect(host.knobs.calls.pick).toBe(picksBeforeReads)
  expect(host.knobs.slot).not.toHaveBeenCalled()
  expect(host.knobs.leases).toHaveLength(0)
  expect(host.sends()).toHaveLength(0)
})
