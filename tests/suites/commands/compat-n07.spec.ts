/**
 * N07 · backward compatibility & 32,000-char text ceiling:
 * 1. 32,000 Chinese characters traverse local link → desktop host → JobStore ledger → desktopAgent → DSH session without truncation; 32,001 fails with TEXT_TOO_LONG.
 * 2. Read-only DesktopClient and RememberedClient mask requestId (and result) client-side even against an older 0.2.15-like plugin that returns raw requestId.
 * 3. MCP over createServer(..., true) asks for a plugin upgrade when a 0.2.15 plugin refuses 8000+ characters with BOUND_SESSION_ONLY, without blaming sessionId.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { DesktopClient } from '../../../src/desktop-client.ts'
import { RememberedClient } from '../../../src/remembered-client.ts'
import { installDesktop } from '../../../src/desktop.ts'
import { createServer } from '../../../src/mcp.ts'
import { listenLocal } from '../../../src/local-link.ts'
import { devicePipe, enrollDevice, loadDevice } from '../../../src/remembered-device.ts'
import { DESKTOP_TEXT_MAX } from '../../../src/protocol.ts'
import { MAX_TEXT_LENGTH } from '../../../src/desktop-agent.ts'
import { JobStore } from '../../../src/store.ts'
import { parseView, request, type PanelAction } from '../../../src/client/remote.ts'
import { createDesktopFixture } from '../../desktop-fixture.ts'
import { fakeLiveHost } from '../health/fake-host.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

describe('N07 · 32,000 Chinese chars end-to-end (pipe, ledger, DSH session)', () => {
  it('delivers 32,000 Chinese chars intact without truncation and rejects 32,001 with TEXT_TOO_LONG', async () => {
    expect(DESKTOP_TEXT_MAX).toBe(32_000)
    expect(MAX_TEXT_LENGTH).toBe(32_000)

    const db = new JobStore(':memory:')
    const client = new DesktopClient()
    const fixture = await createDesktopFixture(async (host, studio) => {
      await host.plugin({
        inject: ['llm', 'agents', 'typert', 'typertGateway', 'connection', 'sessions'],
        apply(ctx) { installDesktop(ctx, studio, db) },
      })
    })
    cleanups.push(() => db.close(), () => fixture.close(), () => client.close())

    const panel = async (action: PanelAction = { kind: 'read' }) =>
      parseView(await request(fixture.client, fixture.sessionId, action), fixture.sessionId)
    const { alias } = await panel({ kind: 'enable', alias: 'n07-' + crypto.randomUUID().slice(0, 8) })
    const offer = await client.handle({ kind: 'pair', alias }) as { code: string }
    await expect.poll(async () => (await panel()).pending?.code, { timeout: 8_000 }).toBe(offer.code)
    const pending = (await panel()).pending!
    await panel({ kind: 'pair', id: pending.id, accept: true, allowSend: true })
    await expect.poll(async () => (await client.handle({ kind: 'connection' }) as { paired: boolean }).paired, { timeout: 8_000 }).toBe(true)

    const fullText = `首${'汉'.repeat(31_998)}尾`
    expect(fullText.length).toBe(32_000)
    expect(Buffer.byteLength(fullText, 'utf8')).toBe(96_000)

    // 32,001 chars is rejected before leaving the client with TEXT_TOO_LONG.
    await expect(client.handle({ kind: 'submit', requestId: 'n07-too-long', text: `${fullText}超` })).rejects.toThrow('TEXT_TOO_LONG')

    // 32,000 Chinese chars travels over the real named pipe, into JobStore, into desktopAgent, and into the DSH session.
    const ack = await client.handle({ kind: 'submit', requestId: 'n07-32k', text: fullText }) as { id: string }
    const waited = await client.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 15_000 }) as {
      job: { id: string; requestId: string; state: string; result?: string }
    }
    expect(waited.job.state).toBe('completed')
    expect(waited.job.requestId).toBe('n07-32k')
    expect(waited.job.result).toBeTypeOf('string')

    // The DSH session itself recorded every single one of the 32,000 Chinese characters.
    const userTexts = fixture.agent.session.deriveMessages()
      .filter(m => m.role === 'user')
      .map(m => m.content.filter(b => b.type === 'text').map(b => b.text).join(''))
    expect(userTexts).toEqual([fullText])
    expect(userTexts[0]!.length).toBe(32_000)
    expect(userTexts[0]!.startsWith('首')).toBe(true)
    expect(userTexts[0]!.endsWith('尾')).toBe(true)

    // The ledger fingerprinted the entire 32,000-char prompt (changing only the 32,000th char triggers conflict).
    const replay = await client.handle({ kind: 'submit', requestId: 'n07-32k', text: fullText }) as { id: string }
    expect(replay.id).toBe(ack.id)
    const lastCharChanged = `首${'汉'.repeat(31_998)}改`
    await expect(client.handle({ kind: 'submit', requestId: 'n07-32k', text: lastCharChanged })).rejects.toMatchObject({ remoteCode: 'conflict' })
  }, 30_000)
})

describe('N07 · connector-side read-only masking against older plugins', () => {
  const secretRow = {
    id: 'job-secret-1', requestId: 'code-A1B2C3', state: 'completed',
    result: 'private answer', simulation: false, lastSeq: 2, startedAt: 1, updatedAt: 2,
  }
  const pinRow = {
    id: 'job-pin-2', requestId: 'pin-246801', state: 'completed',
    result: 'pin answer', simulation: false, lastSeq: 2, startedAt: 3, updatedAt: 4,
  }
  const normalRow = {
    id: 'job-normal-3', requestId: 'ordinary-tag', state: 'completed',
    result: 'normal answer', simulation: false, lastSeq: 2, startedAt: 5, updatedAt: 6,
  }
  const allRows = [secretRow, pinRow, normalRow]

  /** Stand-in 0.2.15 plugin handler that returns raw requestId and result even on read-only connections. */
  function legacyHandle(body: unknown) {
    const c = body as { kind: string; id?: string; ids?: string[]; requestId?: string; trace?: boolean }
    if (c.kind === 'list') {
      if (c.requestId !== undefined) return allRows.filter(r => r.requestId === c.requestId)
      return allRows
    }
    if (c.kind === 'status') {
      if (c.ids !== undefined) {
        return {
          items: c.ids.map(id => {
            const row = allRows.find(r => r.id === id)
            return row ? { id, ok: true, value: row } : { id, ok: false, error: 'UNKNOWN_JOB' }
          }),
        }
      }
      const row = allRows.find(r => r.id === c.id)
      if (!row) throw Error('UNKNOWN_JOB')
      return c.trace ? { ...row, trace: { id: row.id, state: 'completed', steps: [] } } : row
    }
    if (c.kind === 'wait') {
      const row = allRows.find(r => r.id === c.id)
      if (!row) throw Error('UNKNOWN_JOB')
      return { job: row, events: [], cursor: 2 }
    }
    throw Error('LOCAL_CONTROL_ONLY')
  }

  async function assertReadOnlyMasking(handle: (c: any) => Promise<unknown>) {
    const listed = await handle({ kind: 'list' }) as Array<Record<string, unknown>>
    expect(listed.map(r => [r.id, r.requestId])).toEqual([
      ['job-secret-1', null], ['job-pin-2', null], ['job-normal-3', null],
    ])
    expect(listed.every(r => !Object.hasOwn(r, 'result'))).toBe(true)
    expect(JSON.stringify(listed)).not.toMatch(/code-A1B2C3|pin-246801|ordinary-tag|private answer/)

    // Exact lookup: non-shareable returns [], shareable echoes only the exact key supplied (still without result).
    expect(await handle({ kind: 'list', requestId: 'pin-246801' })).toEqual([])
    const exactNormal = await handle({ kind: 'list', requestId: 'ordinary-tag' }) as Array<Record<string, unknown>>
    expect(exactNormal).toMatchObject([{ id: 'job-normal-3', requestId: 'ordinary-tag' }])
    expect(exactNormal[0]).not.toHaveProperty('result')

    // Single status (with and without trace) masks requestId and result while keeping trace.
    const single = await handle({ kind: 'status', id: 'job-secret-1', trace: true }) as Record<string, unknown>
    expect(single).toMatchObject({ id: 'job-secret-1', requestId: null, trace: { id: 'job-secret-1', state: 'completed', steps: [] } })
    expect(single).not.toHaveProperty('result')

    // Batch status masks every ok item and keeps failed items intact.
    const batch = await handle({ kind: 'status', ids: ['job-secret-1', 'missing', 'job-normal-3'] }) as {
      items: Array<{ id: string; ok: boolean; value?: Record<string, unknown>; error?: string }>
    }
    expect(batch.items[0]).toMatchObject({ id: 'job-secret-1', ok: true, value: { id: 'job-secret-1', requestId: null } })
    expect(batch.items[0]!.value).not.toHaveProperty('result')
    expect(batch.items[1]).toEqual({ id: 'missing', ok: false, error: 'UNKNOWN_JOB' })
    expect(batch.items[2]).toMatchObject({ id: 'job-normal-3', ok: true, value: { id: 'job-normal-3', requestId: null } })
    expect(batch.items[2]!.value).not.toHaveProperty('result')

    // Wait masks job.requestId and job.result.
    const waited = await handle({ kind: 'wait', id: 'job-secret-1', timeoutMs: 0 }) as { job: Record<string, unknown> }
    expect(waited.job).toMatchObject({ id: 'job-secret-1', requestId: null })
    expect(waited.job).not.toHaveProperty('result')
  }

  it('DesktopClient masks list, status (single & ids), and wait when read-only, and leaves writable replies untouched', async () => {
    const roHost = await fakeLiveHost({ write: false, handle: legacyHandle })
    const roClient = new DesktopClient('subscription')
    cleanups.push(() => roHost.close(), () => roClient.close())
    await roClient.handle({ kind: 'pair', alias: roHost.alias })
    await expect.poll(async () => (await roClient.handle({ kind: 'connection' }) as { paired: boolean }).paired, { timeout: 8_000 }).toBe(true)
    await assertReadOnlyMasking(c => roClient.handle(c))

    const rwHost = await fakeLiveHost({ write: true, handle: legacyHandle })
    const rwClient = new DesktopClient('subscription')
    cleanups.push(() => rwHost.close(), () => rwClient.close())
    await rwClient.handle({ kind: 'pair', alias: rwHost.alias })
    await expect.poll(async () => (await rwClient.handle({ kind: 'connection' }) as { paired: boolean }).paired, { timeout: 8_000 }).toBe(true)
    expect(await rwClient.handle({ kind: 'status', id: 'job-secret-1' })).toMatchObject({ id: 'job-secret-1', requestId: 'code-A1B2C3', result: 'private answer' })
    expect(await rwClient.handle({ kind: 'list' })).toMatchObject([
      { id: 'job-secret-1', requestId: 'code-A1B2C3' },
      { id: 'job-pin-2', requestId: 'pin-246801' },
      { id: 'job-normal-3', requestId: 'ordinary-tag' },
    ])
  })

  it('RememberedClient masks list, status (single & ids), and wait when read-only, and leaves writable replies untouched', async () => {
    for (const write of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), 'n07-rem-'))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
      enrollDevice(dir, 'n07-session', write)
      const grant = loadDevice(dir)!
      const host = await listenLocal({
        name: devicePipe(grant),
        deviceKey: grant.key,
        onPair: async () => true,
        handle: async (_peer, body) => {
          if ((body as { kind?: string }).kind === 'health') {
            return { simulation: false, ready: true, target: 'desktop', write, mode: 'subscription', bridgeVersion: '0.2.15' }
          }
          return legacyHandle(body)
        },
      })
      const client = new RememberedClient(dir)
      cleanups.push(() => host.close(), () => client.close())
      if (!write) {
        await assertReadOnlyMasking(c => client.handle(c))
      } else {
        expect(await client.handle({ kind: 'status', id: 'job-secret-1' })).toMatchObject({ id: 'job-secret-1', requestId: 'code-A1B2C3', result: 'private answer' })
        expect(await client.handle({ kind: 'wait', id: 'job-secret-1', timeoutMs: 0 })).toMatchObject({ job: { requestId: 'code-A1B2C3', result: 'private answer' } })
      }
    }
  })

  it('MCP over DesktopClient reads a refusal the call does not earn as a plugin that is too old', async () => {
    const legacyHost = await fakeLiveHost({
      write: true,
      handle: body => {
        const c = body as { kind: string; text?: string; sessionId?: string }
        if (c.kind === 'submit' && (c.sessionId !== undefined || (c.text?.length ?? 0) > 8_000)) {
          throw Error('BOUND_SESSION_ONLY')
        }
        return { id: 'ok-1', state: 'queued' }
      },
    })
    const dc = new DesktopClient('subscription')
    cleanups.push(() => legacyHost.close(), () => dc.close())
    await dc.handle({ kind: 'pair', alias: legacyHost.alias })
    await expect.poll(async () => (await dc.handle({ kind: 'connection' }) as { paired: boolean }).paired, { timeout: 8_000 }).toBe(true)

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await createServer(c => dc.handle(c), true).connect(serverSide)
    const mcp = new Client({ name: 'n07-legacy', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
    cleanups.push(() => mcp.close())
    await mcp.connect(clientSide)

    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await mcp.callTool({ name, arguments: args }, { timeout: 10_000 }) as CallToolResult
      return { isError: r.isError === true, json: JSON.parse((r.content[0] as { text: string }).text) }
    }
    const longErr = await call('bridge_submit', { requestId: 'r-9k', text: '汉'.repeat(9_000) })
    expect(longErr.isError).toBe(true)
    expect(longErr.json).toMatchObject({ error: { code: 'bridge_command_failed', reason: 'BOUND_SESSION_ONLY' } })
    expect(longErr.json.error.message).toContain('请用户升级 DSH 里的 Bridge 插件')
    expect(longErr.json.error.message).not.toMatch(/sessionId/)

    // When the caller actually passed sessionId, BOUND_SESSION_ONLY means what it says.
    const sidErr = await call('bridge_submit', { requestId: 'r-sid', text: '短任务', sessionId: 'other' })
    expect(sidErr.isError).toBe(true)
    expect(sidErr.json).toMatchObject({ error: { code: 'bridge_command_failed', reason: 'BOUND_SESSION_ONLY' } })
    expect(sidErr.json.error.message).not.toContain('太旧')
  })
})
