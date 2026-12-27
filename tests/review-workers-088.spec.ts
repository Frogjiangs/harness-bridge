/**
 * 0.4.88 · review-workers
 * 1. 正常退出/重启 DSH 时在跑任务记为 PREVIOUS_OWNER_LOST（与强杀一致），只有用户自己在面板停用桥接才记为 BRIDGE_CLOSED。
 * 2. bridge_health 在工作会话待核实时于 parallel 带出 review（0 不给），next 提醒新任务照常可派、续问旧会话前先核实；主会话也待核实时两边都说到且 ≤120 字。
 * 3. 新连接器配旧插件（无 review）、旧连接器/诊断配新插件（不认识 review）都照常。
 */
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { diagnosticReport } from '../src/diagnostics.ts'
import { createDesktopHealth, diagnose, HealthProbeError, NEXT, REMEMBERED_TIPS, type HostEvidence } from '../src/health-report.ts'
import { createServer } from '../src/mcp.ts'
import { C, hold, ok, openBridge, sleep, tag, type Bridge } from './r6/audit/s06/kit.ts'
import { liveHealth } from './r6/health/fake-host.ts'

vi.setConfig({ testTimeout: 60_000 })

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {})
})

function assertNextBounds(next: string) {
  expect(next).toMatch(/^[^\n]{8,120}$/)
  expect(next).toMatch(/^[^：。]+[：。].+。$/)
  expect(next.endsWith('。')).toBe(true)
}

async function attachMcp(b: Bridge) {
  const health = createDesktopHealth(
    { handle: cmd => b.call(cmd as never) },
    { rememberedMode: true, home: () => b.dir },
  )
  const server = createServer(
    cmd => (cmd.kind === 'health' ? health() : b.call(cmd as never)),
    true,
    {
      healthError: cause => (cause instanceof HealthProbeError ? cause : undefined),
      remembered: REMEMBERED_TIPS,
    },
  )
  const client = new Client({ name: 'review-workers-088', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  const [a, c] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(c), client.connect(a)])
  cleanups.push(async () => { await client.close(); await server.close() })

  async function call(name: string, args: Record<string, unknown> = {}) {
    const reply = await client.callTool({ name, arguments: args }, { timeout: 30_000 }) as {
      isError?: boolean
      content: Array<{ type: string; text?: string }>
    }
    const raw = reply.content[0]?.text ?? ''
    let data: any
    try { data = JSON.parse(raw) } catch { data = raw }
    return { isError: reply.isError === true, raw, data }
  }
  return { call }
}

describe('正常重启与停用桥接区分、工作会话待核实 health 提示', () => {
  it('正常重启 DSH 记 PREVIOUS_OWNER_LOST；health 带出 parallel.review 并在主会话核实前后都给出准确提示；面板停用桥接记 BRIDGE_CLOSED', async () => {
    const b = await openBridge({ parallel: { enabled: true, max: 2 } })
    cleanups.push(() => b.close())
    const mcp = await attachMcp(b)

    // 没有待核实时，parallel 不带 review 字段
    const initialHealth = await mcp.call('bridge_health')
    expect(initialHealth.isError).toBe(false)
    expect(initialHealth.data.parallel).not.toHaveProperty('review')
    expect(initialHealth.data.diagnostics.next).toBe(NEXT.ready)

    const gateMain = Promise.withResolvers<void>()
    const gateW1 = Promise.withResolvers<void>()
    const gateW2 = Promise.withResolvers<void>()
    b.on('rw-main', hold('rw-main', gateMain.promise))
    b.on('rw-w1', hold('rw-w1', gateW1.promise))
    b.on('rw-w2', hold('rw-w2', gateW2.promise))
    b.on('rw-q', ok('rw-q'))

    const subMain = await mcp.call('bridge_submit', { requestId: 'rw-req-main', text: `主任务 ${tag('rw-main')}` })
    const subW1 = await mcp.call('bridge_submit', { requestId: 'rw-req-w1', text: `工作1 ${tag('rw-w1')}`, sessionId: C.NEW })
    const subW2 = await mcp.call('bridge_submit', { requestId: 'rw-req-w2', text: `工作2 ${tag('rw-w2')}`, sessionId: C.NEW })
    await vi.waitFor(() => {
      expect(b.sendsOf('rw-main')).toHaveLength(1)
      expect(b.sendsOf('rw-w1')).toHaveLength(1)
      expect(b.sendsOf('rw-w2')).toHaveLength(1)
    }, { timeout: 10_000 })
    const subQ = await mcp.call('bridge_submit', { requestId: 'rw-req-q', text: `排队 ${tag('rw-q')}`, sessionId: C.NEW })
    const idMain: string = subMain.data.id
    const idW1: string = subW1.data.id
    const idW2: string = subW2.data.id
    const idQ: string = subQ.data.id
    const w1Sid = b.sendsOf('rw-w1')[0]!.sessionId

    // 1. 正常退出并重开 DSH
    await b.restart()
    gateMain.resolve(); gateW1.resolve(); gateW2.resolve()
    await sleep(80)

    const afterStatus = await mcp.call('bridge_status', { ids: [idMain, idW1, idW2, idQ] })
    const byId = new Map<string, any>(afterStatus.data.items.map((x: any) => [x.id, x.value]))
    expect(byId.get(idMain)).toMatchObject({ state: 'uncertain', error: 'PREVIOUS_OWNER_LOST' })
    expect(byId.get(idW1)).toMatchObject({ state: 'uncertain', error: 'PREVIOUS_OWNER_LOST' })
    expect(byId.get(idW2)).toMatchObject({ state: 'uncertain', error: 'PREVIOUS_OWNER_LOST' })
    expect(byId.get(idQ)).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })

    // 2. 主会话和 2 个工作会话都待核实：parallel.review === 2，next 两边都说到且不超 120 字
    const bothHealth = await mcp.call('bridge_health')
    expect(bothHealth.isError).toBe(false)
    expect(bothHealth.data).toMatchObject({
      canSendNow: false,
      sessionState: 'review-required',
      parallel: { enabled: true, review: 2 },
    })
    expect(bothHealth.data.diagnostics.state).toBe('ready')
    expect(bothHealth.data.diagnostics.next).toContain('主会话')
    expect(bothHealth.data.diagnostics.next).toContain('2 个工作会话待核实')
    expect(bothHealth.data.diagnostics.next).toContain('sessionId:"new"')
    expect(bothHealth.data.diagnostics.next).toContain('不要换 requestId 重发')
    assertNextBounds(bothHealth.data.diagnostics.next)

    // 3. 只核实主会话，剩 2 个工作会话待核实：canSendNow 为 true，但 parallel.review === 2，next 明确提醒
    await b.installed.control(b.main, { kind: 'reconcile', id: idMain })
    const workersOnly = await mcp.call('bridge_health')
    expect(workersOnly.isError).toBe(false)
    expect(workersOnly.data).toMatchObject({
      canSendNow: true,
      parallel: { enabled: true, review: 2 },
    })
    expect(workersOnly.data.diagnostics.state).toBe('ready')
    expect(workersOnly.data.diagnostics.next).toContain('2 个工作会话待核实')
    expect(workersOnly.data.diagnostics.next).toContain('新任务照常')
    expect(workersOnly.data.diagnostics.next).toContain('接着问旧会话')
    expect(workersOnly.data.diagnostics.next).toContain('核实')
    assertNextBounds(workersOnly.data.diagnostics.next)

    // 续问 W1 确实会被 SESSION_MUST_RECONCILE 挡住；新任务照常跑通
    const blockedW1 = await mcp.call('bridge_submit', { requestId: 'rw-cont-w1', text: `续W1 ${tag('rw-cont-w1')}`, sessionId: w1Sid })
    expect(blockedW1.isError).toBe(true)
    expect(blockedW1.data.error.reason).toBe('SESSION_MUST_RECONCILE')
    const freshNew = await mcp.call('bridge_submit', { requestId: 'rw-fresh', text: `新活 ${tag('rw-fresh')}`, sessionId: C.NEW })
    expect(freshNew.isError).toBe(false)
    const [doneFresh] = await b.settle([freshNew.data.id])
    expect(doneFresh?.state).toBe('completed')

    // 4. 核实 W1 剩 1 个；核实 W2 归零后去掉 parallel.review 且恢复 NEXT.ready
    await b.installed.control(b.main, { kind: 'reconcile', id: idW1 })
    const oneLeft = await mcp.call('bridge_health')
    expect(oneLeft.data.parallel.review).toBe(1)
    expect(oneLeft.data.diagnostics.next).toContain('1 个工作会话待核实')
    assertNextBounds(oneLeft.data.diagnostics.next)

    await b.installed.control(b.main, { kind: 'reconcile', id: idW2 })
    const clearHealth = await mcp.call('bridge_health')
    expect(clearHealth.data.parallel).not.toHaveProperty('review')
    expect(clearHealth.data.diagnostics.next).toBe(NEXT.ready)

    // 5. 用户自己在面板点击「停用桥接」时，在跑任务仍记 BRIDGE_CLOSED
    const gateDisable = Promise.withResolvers<void>()
    b.on('rw-dis', hold('rw-dis', gateDisable.promise))
    const subDis = await mcp.call('bridge_submit', { requestId: 'rw-req-dis', text: `停用前 ${tag('rw-dis')}` })
    await vi.waitFor(() => expect(b.sendsOf('rw-dis')).toHaveLength(1), { timeout: 10_000 })
    await b.installed.control(b.main, { kind: 'disable' })
    gateDisable.resolve()
    await sleep(40)
    expect(b.db.get(`live:${b.main}`, subDis.data.id)).toMatchObject({ state: 'uncertain', error: 'BRIDGE_CLOSED' })
  })
})

describe('bridge_health parallel.review 各组合与新旧版本兼容', () => {
  const loaded: HostEvidence = { status: 'loaded', source: 'bridge', version: '0.4.88', flashAvailable: true }
  const noProbes = { alive: () => false, bootedAt: () => 0, read: () => undefined }
  const ok = (reply: unknown) => ({ ok: true as const, reply })

  it('主会话状态 × 工作会话待核实组合：全部 ≤120 字，遵守 sessionId:"new" 与只读/手动边界', () => {
    const par = (extra: Record<string, unknown> = {}) => ({ enabled: true, max: 2, running: 0, queued: 0, folders: false, ...extra })

    // 1. 仅工作会话待核实（主会话正常）
    for (const review of [1, 2, 9999]) {
      const d = diagnose({ host: loaded, rememberedMode: true, probe: ok({ ...liveHealth(true), flashAvailable: true, canSendNow: true, parallel: par({ review }) }) })
      expect(d.state).toBe('ready')
      expect(d.next).toContain(`${review} 个工作会话待核实`)
      expect(d.next).toContain('新任务照常')
      expect(d.next).toContain('接着问旧会话')
      assertNextBounds(d.next)
    }

    // 2. 主会话和工作会话都待核实：并行开 vs 并行关
    for (const review of [1, 2, 9999]) {
      const bothOn = diagnose({
        host: loaded, rememberedMode: true,
        probe: ok({ ...liveHealth(true), flashAvailable: true, canSendNow: false, sessionState: 'review-required', parallel: par({ review }) }),
      })
      expect(bothOn.state).toBe('ready')
      expect(bothOn.next).toContain('主会话')
      expect(bothOn.next).toContain(`${review} 个工作会话待核实`)
      expect(bothOn.next).toContain('sessionId:"new"')
      assertNextBounds(bothOn.next)

      const bothOff = diagnose({
        host: loaded, rememberedMode: true,
        probe: ok({ ...liveHealth(true), flashAvailable: true, canSendNow: false, sessionState: 'review-required', parallel: par({ enabled: false, max: 0, review }) }),
      })
      expect(bothOff.state).toBe('ready')
      expect(bothOff.next).toContain('主会话')
      expect(bothOff.next).toContain(`${review} 个工作会话待核实`)
      expect(bothOff.next).not.toContain('sessionId')
      assertNextBounds(bothOff.next)
    }

    // 3. 主会话忙 / 冷会话 / 不可用 + 工作会话待核实
    const busySide = diagnose({
      host: loaded, rememberedMode: true,
      probe: ok({ ...liveHealth(true), flashAvailable: true, canSendNow: false, sessionState: 'busy', parallel: par({ review: 3 }) }),
    })
    expect(busySide.next).toContain('主会话正忙')
    expect(busySide.next).toContain('3 个工作会话待核实')
    expect(busySide.next).toContain('sessionId:"new"')
    assertNextBounds(busySide.next)

    const cold = diagnose({
      host: loaded, rememberedMode: true,
      probe: ok({ ...liveHealth(true), flashAvailable: true, canSendNow: false, sessionState: 'session-not-live', parallel: par({ review: 2 }) }),
    })
    expect(cold.next).toContain('尚未打开')
    expect(cold.next).toContain('2 个工作会话待核实')
    assertNextBounds(cold.next)

    // 4. 只读连接与手动配对不因 parallel.review 改变既有文案
    const ro = diagnose({
      host: loaded, rememberedMode: true,
      probe: ok({ ...liveHealth(false), flashAvailable: true, canSendNow: false, parallel: par({ review: 2 }) }),
    })
    expect(ro).toMatchObject({ state: 'read-only', next: NEXT.rememberedReadOnly })

    const manual = diagnose({
      host: loaded, rememberedMode: false,
      probe: ok({ ...liveHealth(true), flashAvailable: true, canSendNow: true, parallel: par({ review: 2 }) }),
    })
    expect(manual).toMatchObject({ state: 'ready', next: NEXT.ready })
  })

  it('新连接器配旧插件（无 review / 无 parallel / 非法值）与旧诊断配新插件（含 review）均正常', async () => {
    const ask = (reply: unknown) => createDesktopHealth({ handle: async () => reply }, { rememberedMode: true, home: () => 'fixture', probes: noProbes })()

    // 新连接器配旧插件（无 review）
    const oldPlugin = await ask({
      ...liveHealth(true), paired: true, remembered: true, flashAvailable: true, canSendNow: true,
      parallel: { enabled: true, max: 4, running: 0, queued: 0, folders: false },
    }) as any
    expect(oldPlugin.parallel).toEqual({ enabled: true, max: 4, running: 0, queued: 0, folders: false })
    expect(oldPlugin.parallel).not.toHaveProperty('review')
    expect(oldPlugin.diagnostics.next).toBe(NEXT.ready)

    // 新连接器配更老插件（无 parallel）
    const ancientPlugin = await ask({ ...liveHealth(true), paired: true, remembered: true, flashAvailable: true }) as any
    expect(ancientPlugin.parallel).toEqual({ enabled: false, max: 0, running: 0, queued: 0, supported: false })
    expect(ancientPlugin.diagnostics.next).toBe(NEXT.ready)

    // review 为 0 或非法值时全部忽略，不透出也不改变 next
    for (const bad of [0, -1, 1.5, '2', null, NaN, 100_000]) {
      const res = await ask({
        ...liveHealth(true), paired: true, remembered: true, flashAvailable: true, canSendNow: true,
        parallel: { enabled: true, max: 4, running: 0, queued: 0, folders: false, review: bad },
      }) as any
      expect(res.parallel, String(bad)).not.toHaveProperty('review')
      expect(res.diagnostics.next, String(bad)).toBe(NEXT.ready)
    }

    // 新插件带 parallel.review: 2 传给新连接器与只读诊断（不认识 review 字段的消费者）都正常
    const newReply = await ask({
      ...liveHealth(true), paired: true, remembered: true, flashAvailable: true, canSendNow: true,
      parallel: { enabled: true, max: 4, running: 0, queued: 0, folders: false, review: 2 },
    }) as any
    expect(newReply.parallel).toEqual({ enabled: true, max: 4, running: 0, queued: 0, folders: false, review: 2 })
    const report = diagnosticReport({ health: newReply })
    expect(report.stage).toBe('ok')
    expect(report.anomalies).toEqual([])
  })
})
