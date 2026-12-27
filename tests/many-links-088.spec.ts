/**
 * 0.4.88 · 记住本机多 T3 对话连接上限（8 → 32）与满位真实提示。
 * 真实 DSH 运行时 + 真实 live 宿主 + 真实 SQLite 账本 + 真实本地管道 + 真实 RememberedClient + 真实 MCP 层。
 */
import { mkdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopClient } from '../src/desktop-client.ts'
import { BRIDGE_ACTIVATION, createDesktopHealth, HealthProbeError, NEXT, REMEMBERED_TIPS, type Diagnostics } from '../src/health-report.ts'
import { connectLocal, listenLocal, LOCAL_LINK_LIMITS, LocalLinkError } from '../src/local-link.ts'
import { createServer } from '../src/mcp.ts'
import { devicePipe, enrollDevice, loadDevice } from '../src/remembered-device.ts'
import { RememberedClient } from '../src/remembered-client.ts'
import { ok, openBridge, sleep, tag } from './r6/audit/s06/kit.ts'

vi.setConfig({ testTimeout: 60_000 })

type ToolReply = { isError: boolean; rawText: string; value: Record<string, unknown> }
type T3Peer = {
  name: string
  raw: RememberedClient
  call: (tool: string, args?: Record<string, unknown>) => Promise<ToolReply>
  close: () => Promise<void>
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

function writeLiveActivation(home: string) {
  const file = join(home, ...BRIDGE_ACTIVATION)
  mkdirSync(join(home, 'state', 'harness-bridge'), { recursive: true })
  writeFileSync(file, JSON.stringify({
    bridgeVersion: '0.4.88',
    flashAvailable: true,
    capabilities: [{ id: 'smart-flash.subscriptions', available: true, version: '0.3.20' }],
    pid: process.pid,
    at: Date.now(),
    phase: 'ready',
  }))
}

function createHealth(raw: RememberedClient, home: string) {
  return createDesktopHealth(raw, {
    rememberedMode: true,
    home: () => home,
    // defaultProbes skips process.pid; treat our pid as the running DSH host.
    probes: {
      alive: pid => pid === process.pid,
      bootedAt: () => Date.now() - 60_000,
      read: (p: string) => {
        try { return readFileSync(p, 'utf8') } catch { return undefined }
      },
    },
  })
}

async function openT3(name: string, dir: string, home: string): Promise<T3Peer> {
  const raw = new RememberedClient(dir)
  const health = createHealth(raw, home)
  const server = createServer(
    command => command.kind === 'health' ? health() : raw.handle(command),
    true,
    {
      healthError: cause => cause instanceof HealthProbeError ? cause : undefined,
      remembered: REMEMBERED_TIPS,
    },
  )
  const [local, remote] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: `many-links-${name}`, version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  await Promise.all([server.connect(remote), client.connect(local)])
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    raw.close()
    await client.close().catch(() => {})
    await server.close().catch(() => {})
  }
  cleanups.push(close)
  return {
    name,
    raw,
    async call(tool: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
      const res = await client.callTool({ name: tool, arguments: args }, { timeout: 25_000 }) as {
        isError?: boolean
        content: Array<{ text?: string }>
      }
      const rawText = res.content[0]?.text ?? ''
      let value: Record<string, unknown> = {}
      try { value = JSON.parse(rawText) as Record<string, unknown> } catch { value = { rawText } }
      return { isError: res.isError === true, rawText, value }
    },
    close,
  }
}

function countTimeouts(): number {
  return process.getActiveResourcesInfo().filter(r => r === 'Timeout').length
}

describe('记住本机多 T3 对话连接上限（32）与满位真实提示', () => {
  it('1. 记住本机最多同时连 32 个对话：闲着也占连接位；32 并发连接、内存、定时器与关 DSH 收尾正常', async () => {
    const bridge = await openBridge({ parallel: { enabled: true, max: 4 }, flashTotal: 6 })
    let bridgeClosed = false
    cleanups.push(async () => { if (!bridgeClosed) await bridge.close() })
    writeLiveActivation(bridge.dir)

    // Opening 32 connectors without calling any tool holds 0 links.
    const peers = await Promise.all(Array.from({ length: 32 }, (_, i) => openT3(`c${i + 1}`, bridge.dir, bridge.dir)))
    const panelBefore = await bridge.control({ kind: 'read' })
    expect(panelBefore.connected).toBe(false)

    const heapBefore = process.memoryUsage().heapUsed
    const timersBefore = countTimeouts()

    // 32 T3 conversations cold-connect simultaneously.
    const healths = await Promise.all(peers.map(p => p.call('bridge_health')))
    const failed = healths.filter(h => h.isError || h.value.paired !== true)
    expect(failed, JSON.stringify(failed.slice(0, 3))).toHaveLength(0)

    const panelAll = await bridge.control({ kind: 'read' })
    expect(panelAll.connected).toBe(true)

    // Idle connectors stay connected and keep holding their slots (no auto-disconnect).
    await sleep(250)
    const timersIdle = countTimeouts()
    const heapIdle = process.memoryUsage().heapUsed
    const heapDeltaMb = (heapIdle - heapBefore) / (1024 * 1024)
    // No per-peer idle timers left running on either side.
    expect(timersIdle - timersBefore).toBeLessThanOrEqual(4)
    expect(heapDeltaMb).toBeLessThan(80)

    // Spot-check first, middle, and 32nd peers can still dispatch and query cleanly.
    bridge.on('p1', ok('p1-done'))
    bridge.on('p16', ok('p16-done'))
    bridge.on('p32', ok('p32-done'))
    for (const [idx, label] of [[0, 'p1'], [15, 'p16'], [31, 'p32']] as const) {
      const sub = await peers[idx]!.call('bridge_submit', { requestId: `req-${label}`, text: `活 ${tag(label)}`, sessionId: 'new' })
      expect(sub.isError).toBe(false)
      const done = await peers[idx]!.call('bridge_wait', { id: String(sub.value.id), until: 'terminal', timeoutMs: 5000 })
      expect((done.value.job as { state: string }).state).toBe('completed')
    }

    // Closing DSH tears down all 32 links cleanly and promptly with no leaked timers.
    const closeStart = Date.now()
    bridgeClosed = true
    await bridge.close()
    const closeMs = Date.now() - closeStart
    const timersAfterBridgeClose = countTimeouts()
    expect(closeMs).toBeLessThan(3000)

    const afterClose = await peers[31]!.call('bridge_connection')
    expect(afterClose.isError).toBe(false)
    expect(afterClose.value.paired).toBe(false)

    await Promise.all(peers.map(p => p.close()))
    await sleep(50)
    const timersAfterAllClose = countTimeouts()
    writeSync(1, `[many-links-32] ${JSON.stringify({
      heapDeltaMb: Math.round(heapDeltaMb * 100) / 100,
      timersBefore,
      timersIdle,
      timersAfterBridgeClose,
      timersAfterAllClose,
      closeMs,
    })}\n`)
    expect(timersAfterAllClose).toBeLessThanOrEqual(timersBefore + 2)
  })

  it('2. 32 个全占满后第 33 个对话：health、connection、查询与发单都照实说连接位满且未提交，关掉 1 个后恢复', async () => {
    const bridge = await openBridge({ parallel: { enabled: true, max: 4 }, flashTotal: 6 })
    cleanups.push(() => bridge.close())
    writeLiveActivation(bridge.dir)

    const peers = await Promise.all(Array.from({ length: 32 }, (_, i) => openT3(`s${i + 1}`, bridge.dir, bridge.dir)))
    const connected = await Promise.all(peers.map(p => p.call('bridge_health')))
    expect(connected.every(h => !h.isError && h.value.paired === true)).toBe(true)

    // Seed one real job via peer 1 so peer 33 queries an existing job id.
    bridge.on('seed-32', ok('seed-ok'))
    const seed = await peers[0]!.call('bridge_submit', { requestId: 'seed-32', text: `种子 ${tag('seed-32')}`, sessionId: 'new' })
    const jobId = String(seed.value.id)
    await peers[0]!.call('bridge_wait', { id: jobId, until: 'terminal', timeoutMs: 5000 })

    // 33rd conversation hits the 32-peer limit.
    const p33 = await openT3('s33', bridge.dir, bridge.dir)

    // bridge_health: truthful peer-slots-full guidance (never blames bridge_wait / request lane).
    const h33 = await p33.call('bridge_health')
    expect(h33.isError).toBe(true)
    const hErr = h33.value.error as { reason: string; message: string }
    const hDiag = h33.value.diagnostics as Diagnostics
    expect(hErr.reason).toBe('E_LINK_BUSY')
    expect(hDiag.state).toBe('disconnected')
    expect(hDiag.next).toBe(hErr.message)
    expect(hErr.message).toContain('连接位已满')
    expect(hErr.message).toContain('关掉几个不用的 T3 对话')
    expect(hErr.message).not.toMatch(/请求位|bridge_wait|bridge_pair|打开 DSH/)

    // bridge_connection: reports E_LINK_BUSY and the exact same plain guidance (never swallowed into LINK_UNAVAILABLE).
    const c33 = await p33.call('bridge_connection')
    expect(c33.isError).toBe(false)
    expect(c33.value).toMatchObject({
      paired: false,
      remembered: true,
      ready: false,
      allowSend: false,
      error: 'E_LINK_BUSY',
      message: hErr.message,
    })

    // All query / control tools say the exact same thing.
    const queries: Array<[string, Record<string, unknown>]> = [
      ['bridge_status', { id: jobId }],
      ['bridge_list', { limit: 5 }],
      ['bridge_events', { id: jobId }],
      ['bridge_wait', { id: jobId, until: 'terminal', timeoutMs: 1000 }],
      ['bridge_cancel', { id: jobId }],
      ['bridge_route', {}],
    ]
    for (const [tool, args] of queries) {
      const reply = await p33.call(tool, args)
      expect(reply.isError, tool).toBe(true)
      const err = reply.value.error as { reason: string; message: string }
      expect(err.reason, tool).toBe('E_LINK_BUSY')
      expect(err.message, tool).toBe(hErr.message)
      expect(err.message, tool).not.toMatch(/请求位|bridge_wait|bridge_pair|取消请求可单独提交/)
    }

    // Submit (both main session and new work session) uses the same sentence and clearly says not submitted.
    bridge.on('p33-main', ok('main-ok'))
    bridge.on('p33-new', ok('new-ok'))
    for (const [reqId, args] of [
      ['full-main-1', { requestId: 'full-main-1', text: `主会话 ${tag('p33-main')}` }],
      ['full-new-1', { requestId: 'full-new-1', text: `新会话 ${tag('p33-new')}`, sessionId: 'new' }],
    ] as const) {
      const reply = await p33.call('bridge_submit', args)
      expect(reply.isError, reqId).toBe(true)
      const err = reply.value.error as { reason: string; message: string }
      expect(err.reason, reqId).toBe('E_LINK_BUSY')
      expect(err.message, reqId).toContain(hErr.message)
      expect(err.message, reqId).toContain('本次没有提交')
      expect(err.message, reqId).toContain('原 requestId')
      expect(err.message, reqId).not.toMatch(/请求位|bridge_wait|bridge_list|bridge_pair/)
    }
    expect(bridge.sendsOf('p33-main')).toHaveLength(0)
    expect(bridge.sendsOf('p33-new')).toHaveLength(0)
    expect(bridge.journal().some(j => j.requestId === 'full-main-1' || j.requestId === 'full-new-1')).toBe(false)

    // User closes one unused T3 dialog -> 33rd connects immediately and submits with the original requestId.
    await peers[0]!.close()
    await sleep(50)
    const h33Ok = await p33.call('bridge_health')
    expect(h33Ok.isError).toBe(false)
    expect(h33Ok.value.paired).toBe(true)
    const c33Ok = await p33.call('bridge_connection')
    expect(c33Ok.value).toMatchObject({ paired: true, remembered: true, allowSend: true })

    const retry = await p33.call('bridge_submit', { requestId: 'full-new-1', text: `新会话 ${tag('p33-new')}`, sessionId: 'new' })
    expect(retry.isError).toBe(false)
    const retryDone = await p33.call('bridge_wait', { id: String(retry.value.id), until: 'terminal', timeoutMs: 5000 })
    expect((retryDone.value.job as { state: string; result?: string }).state).toBe('completed')
    expect((retryDone.value.job as { result?: string }).result).toContain('答复 new-ok')
  })

  it('3. 满位直接触发的文案核对（1 槽 listener，不依赖上限值）：区分连接位满与请求位满', async () => {
    // Use an isolated remembered device + 1-slot real local-link listener to verify wording independently of the 32 cap.
    const bridge = await openBridge({ remember: false })
    cleanups.push(() => bridge.close())
    writeLiveActivation(bridge.dir)
    enrollDevice(bridge.dir, 's-1cap', true)
    const device = loadDevice(bridge.dir)!

    const listener = await listenLocal({
      name: devicePipe(device),
      deviceKey: device.key,
      onPair: async () => true,
      handle: async (_peer, body) => {
        const cmd = body as { kind?: string }
        if (cmd.kind === 'health') return { target: 'desktop', simulation: false, mode: 'subscription', write: true, ready: true, flashAvailable: true }
        return { ok: true }
      },
    }, { maxPeers: 1 })
    cleanups.push(() => listener.close())

    const holder = await openT3('holder', bridge.dir, bridge.dir)
    expect((await holder.call('bridge_health')).value.paired).toBe(true)

    const blocked = await openT3('blocked', bridge.dir, bridge.dir)
    const h = await blocked.call('bridge_health')
    expect(h.isError).toBe(true)
    expect((h.value.error as { reason: string; message: string })).toMatchObject({
      reason: 'E_LINK_BUSY',
      message: expect.stringContaining('关掉几个不用的 T3 对话'),
    })
    expect((h.value.error as { message: string }).message).not.toMatch(/请求位|bridge_wait/)

    const c = await blocked.call('bridge_connection')
    expect(c.value).toMatchObject({
      paired: false,
      remembered: true,
      error: 'E_LINK_BUSY',
      message: (h.value.error as { message: string }).message,
    })

    const sub = await blocked.call('bridge_submit', { requestId: 'blocked-1', text: '测试' })
    expect(sub.isError).toBe(true)
    expect((sub.value.error as { reason: string; message: string }).reason).toBe('E_LINK_BUSY')
    expect((sub.value.error as { message: string }).message).toContain('本次没有提交')
    expect((sub.value.error as { message: string }).message).toContain('关掉几个不用的 T3 对话')
    expect((sub.value.error as { message: string }).message).not.toMatch(/bridge_list|请求位/)

    // Contrast: an already-connected peer hitting control-lane-full still reports probeBusy (request lane full).
    const laneFullHealth = createDesktopHealth(
      { handle: async () => { throw new LocalLinkError('E_LINK_BUSY', 'too many concurrent requests', { reason: 'control-lane-full' }) } },
      { rememberedMode: true, home: () => bridge.dir },
    )
    const laneErr = await laneFullHealth().catch(e => e)
    expect(laneErr).toBeInstanceOf(HealthProbeError)
    expect((laneErr as HealthProbeError).diagnostics.next).toBe(NEXT.probeBusy)
  })

  it('4. 手动配对上限不动：local-link 默认 maxPeers 仍为 8，手动配对仍只允许 1 个活跃连接', async () => {
    expect(LOCAL_LINK_LIMITS.maxPeers).toBe(8)

    // Default listenLocal (no maxPeers override) still caps at 8 peers.
    const name = `hb-cap8-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    const server = await listenLocal({ name, onPair: async () => true, handle: async () => 'ok' })
    cleanups.push(() => server.close())
    const conns = await Promise.all(Array.from({ length: 8 }, () => connectLocal({ name, onCode: () => {}, timeoutMs: 5000 })))
    for (const c of conns) cleanups.push(() => c.close())
    const ninth = await connectLocal({ name, onCode: () => {}, timeoutMs: 3000 }).then(() => null, e => e)
    expect(ninth).toBeInstanceOf(LocalLinkError)
    expect((ninth as LocalLinkError).code).toBe('E_LINK_BUSY')
    expect((ninth as LocalLinkError).reason).toBe('busy')

    // Manual desktop pairing still rejects a second T3 dialog with already-paired.
    const bridge = await openBridge({ remember: false })
    cleanups.push(() => bridge.close())
    const enabled = await bridge.control({ kind: 'enable', alias: 'manual-keep' })
    const c1 = new DesktopClient('subscription')
    const c2 = new DesktopClient('subscription')
    cleanups.push(() => c1.close(), () => c2.close())
    await c1.handle({ kind: 'pair', alias: enabled.alias })
    let pendingId = ''
    for (let i = 0; i < 100 && !pendingId; i++) {
      pendingId = (await bridge.control({ kind: 'read' })).pending?.id ?? ''
      if (!pendingId) await sleep(10)
    }
    await bridge.control({ kind: 'pair', id: pendingId, accept: true, allowSend: true })
    await vi.waitFor(async () => expect((await c1.handle({ kind: 'connection' }) as { paired: boolean }).paired).toBe(true))

    const second = await c2.handle({ kind: 'pair', alias: enabled.alias }) as { paired: boolean; error?: string; message?: string }
    expect(second).toMatchObject({ paired: false, error: 'E_LINK_BUSY', message: '这个会话已经连着另一个 T3，请先断开。' })
  })
})
