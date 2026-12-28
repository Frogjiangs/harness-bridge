// C06 · 第 2 项组合审查：0.2.16 连接器（DesktopClient + RememberedClient + MCP + health-report）
// × 0.2.15 语义插件（8000 字抛 BOUND_SESSION_ONLY、只读投影、无跨会话查重）完整走完：
// 1. 配对 → health（检查插件低版本升级提示）→ 提交 → 等待 → 断线 → 重连按原号查回执 → 批量查询 → 取消 → 超 8000 字被拒时请用户升级插件。
// 2. 只读连接 × 双侧投影（0.2.16 插件侧 + 连接器侧幂等性，以及 0.2.15 旧插件裸返回 + 0.2.16 连接器侧投影）：合法原号不丢、敏感号不漏。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { DesktopClient } from '../../../../src/desktop-client.ts'
import { createDesktopHealth, UPGRADE_PLUGIN } from '../../../../src/health-report.ts'
import { jobs } from '../../../../src/job-api.ts'
import { listenLocal } from '../../../../src/local-link.ts'
import { createServer } from '../../../../src/mcp.ts'
import { RememberedClient } from '../../../../src/remembered-client.ts'
import { devicePipe, enrollDevice, loadDevice } from '../../../../src/remembered-device.ts'
import { Runner, type Backend } from '../../../../src/runner.ts'
import { JobStore } from '../../../../src/store.ts'
import { fakeLiveHost } from '../../health/fake-host.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

/** 模拟 0.2.15 桌面插件的命令处理差异：submit 超 8000 字抛 BOUND_SESSION_ONLY，其余沿用 jobs()。 */
function handleAs0215(runner: Runner, body: unknown, canWrite: boolean, sessionId: string) {
  const c = body as { kind?: string; text?: string; sessionId?: string }
  if (c.kind === 'submit' && (c.sessionId !== undefined || (typeof c.text === 'string' && c.text.length > 8_000))) {
    throw Error('BOUND_SESSION_ONLY')
  }
  return jobs(runner, body, {
    canWrite, desktop: true, live: true, sessionId, route: async () => ({ mode: 'auto', simulation: false }),
  })
}

async function openMcp(handle: Parameters<typeof createServer>[0], health?: () => Promise<Record<string, unknown>>) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await createServer(c => (c.kind === 'health' && health ? health() : handle(c)), true).connect(serverSide)
  const client = new Client({ name: 'c06-compat', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  cleanups.push(() => client.close())
  await client.connect(clientSide)
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }, { timeout: 10_000 }) as CallToolResult
    return { isError: r.isError === true, json: JSON.parse((r.content[0] as { text: string }).text) }
  }
}

describe('C06-K1 0.2.16 连接器 × 0.2.15 插件完整提交/断线/查号/取消/只读流程', () => {
  it('可写流程：health 提示升级插件、提交、断线重连按原号找回、批量查询、取消、超 8000 字不误报 sessionId', async () => {
    const store = new JobStore(':memory:')
    const gate = Promise.withResolvers<void>()
    const backend: Backend = {
      async acquire(s) { return s ?? 'sess-1' },
      async run(_s, text, signal) {
        if (text.includes('挂起')) {
          await Promise.race([
            gate.promise,
            new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true })),
          ])
          if (signal.aborted) return { stopReason: 'cancelled', text: '' }
        }
        return { stopReason: 'end_turn', text: `回复:${text.slice(0, 10)}` }
      },
      async release() {},
    }
    const runner = new Runner(store, 'live:sess-1', backend, { maxActive: 1, maxQueued: 2, simulation: false })
    cleanups.push(async () => { gate.resolve(); await runner.stop(); store.close() })

    const makeHost = async () => {
      const h = await fakeLiveHost({
        write: true,
        handle: body => handleAs0215(runner, body, true, 'sess-1'),
      })
      // 真的 0.2.15 不报「官方余额不给 T3 用」，新连接器不会交给它；这里补上，好把旧命令格式的流程走完。
      h.answer(() => ({
        simulation: false, ready: true, target: 'desktop', write: true, officialBalanceServesT3: false, mode: 'subscription',
        bridgeVersion: '0.2.15', flashAvailable: true, canSendNow: true,
      }))
      return h
    }

    const host1 = await makeHost()
    const dc = new DesktopClient('subscription')
    cleanups.push(() => host1.close(), () => dc.close())
    const health = createDesktopHealth(dc, {
      home: () => '',
      probes: { alive: () => false, bootedAt: () => 0, read: () => undefined },
      connectorVersion: '0.2.16',
    })
    const call = await openMcp(c => dc.handle(c), health)

    await dc.handle({ kind: 'pair', alias: host1.alias })
    await expect.poll(async () => (await dc.handle({ kind: 'connection' }) as { paired: boolean }).paired).toBe(true)

    const h = await call('bridge_health')
    expect(h.isError).toBe(false)
    expect(h.json.diagnostics.next).toContain(UPGRADE_PLUGIN)

    const sub1 = await call('bridge_submit', { requestId: 'compat-1', text: '正常任务' })
    expect(sub1.isError).toBe(false)
    const w1 = await call('bridge_wait', { id: sub1.json.id, until: 'terminal', timeoutMs: 5000 })
    expect(w1.json.job).toMatchObject({ state: 'completed', requestId: 'compat-1', result: '回复:正常任务' })

    const sub2 = await call('bridge_submit', { requestId: 'compat-2', text: '挂起任务' })
    expect(sub2.isError).toBe(false)
    await host1.close()
    await expect.poll(async () => (await dc.handle({ kind: 'connection' }) as { paired: boolean }).paired).toBe(false)

    const host2 = await makeHost()
    cleanups.push(() => host2.close())
    await dc.handle({ kind: 'pair', alias: host2.alias })
    await expect.poll(async () => (await dc.handle({ kind: 'connection' }) as { paired: boolean }).paired).toBe(true)

    const found = await call('bridge_list', { requestId: 'compat-2' })
    expect(found.isError).toBe(false)
    expect(found.json).toMatchObject([{ id: sub2.json.id, requestId: 'compat-2' }])

    const batch = await call('bridge_status', { ids: [sub1.json.id, sub2.json.id] })
    expect(batch.isError).toBe(false)
    expect(batch.json.items.map((x: { ok: boolean }) => x.ok)).toEqual([true, true])

    const cancelled = await call('bridge_cancel', { id: sub2.json.id })
    expect(cancelled.isError).toBe(false)
    const w2 = await call('bridge_wait', { id: sub2.json.id, until: 'terminal', timeoutMs: 5000 })
    expect(w2.json.job.state).toBe('cancelled')

    const tooLong = await call('bridge_submit', { requestId: 'compat-long', text: '字'.repeat(8_001) })
    expect(tooLong.isError).toBe(true)
    expect(tooLong.json.error.message).toContain('请用户升级 DSH 里的 Bridge 插件')
    expect(tooLong.json.error.message).not.toContain('sessionId')
  })

  it('只读连接 × 插件与连接器双侧投影幂等：合法原号不丢、敏感号不漏', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-c06-ro-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
    enrollDevice(dir, 'sess-ro', false)
    const grant = loadDevice(dir)!
    const store = new JobStore(':memory:')
    const backend: Backend = {
      async acquire(s) { return s ?? 'sess-ro' },
      async run() { return { stopReason: 'end_turn', text: '私密答案' } },
      async release() {},
    }
    const runner = new Runner(store, 'live:sess-ro', backend, { maxActive: 1, simulation: false })
    cleanups.push(async () => { await runner.stop(); store.close() })
    const j1 = runner.submit('normal-tag-a', 'x', 'sess-ro')
    const j2 = runner.submit('pin-987654', 'y', 'sess-ro')
    await runner.wait(j1.id, 0, 5000, 'terminal')
    await runner.wait(j2.id, 0, 5000, 'terminal')

    const server = await listenLocal({
      name: devicePipe(grant),
      deviceKey: grant.key,
      onPair: async () => true,
      handle: async (_peer, body) => {
        const cmd = body as { kind: string }
        if (cmd.kind === 'health') {
          return { simulation: false, ready: true, target: 'desktop', write: false, mode: 'subscription', bridgeVersion: '0.2.15' }
        }
        return handleAs0215(runner, body, false, 'sess-ro')
      },
    })
    const client = new RememberedClient(dir)
    cleanups.push(() => server.close(), () => client.close())

    const exactOk = await client.handle({ kind: 'list', requestId: 'normal-tag-a' }) as Array<Record<string, unknown>>
    expect(exactOk).toMatchObject([{ id: j1.id, requestId: 'normal-tag-a' }])
    expect(exactOk[0]).not.toHaveProperty('result')

    expect(await client.handle({ kind: 'list', requestId: 'pin-987654' })).toEqual([])

    const listAll = await client.handle({ kind: 'list' }) as Array<Record<string, unknown>>
    expect(listAll.map(r => r.requestId)).toEqual([null, null])
    expect(JSON.stringify(listAll)).not.toMatch(/normal-tag-a|pin-987654|私密答案/)

    const st = await client.handle({ kind: 'status', ids: [j1.id, j2.id] }) as { items: Array<{ ok: boolean; value: Record<string, unknown> }> }
    expect(st.items.map(x => x.value.requestId)).toEqual([null, null])
    expect(JSON.stringify(st)).not.toMatch(/私密答案/)
  })
})
