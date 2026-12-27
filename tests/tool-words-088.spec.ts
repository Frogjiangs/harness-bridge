/**
 * 0.4.88 · 11 个 MCP 工具说明写准、写短，并且说明里提到的每个字段名都与真实回话一一对应。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it } from 'vitest'
import { assertCommand } from '../src/commands.ts'
import { DesktopClient } from '../src/desktop-client.ts'
import { createDesktopHealth, REMEMBERED_TIPS } from '../src/health-report.ts'
import { jobs } from '../src/job-api.ts'
import { installLiveDesktop } from '../src/live-desktop.ts'
import { SUBSCRIPTIONS_SERVICE } from '../src/live-service.ts'
import { createServer } from '../src/mcp.ts'
import type { Command, Handle } from '../src/protocol.ts'
import { RememberedClient } from '../src/remembered-client.ts'
import { enrollDevice } from '../src/remembered-device.ts'
import { Runner } from '../src/runner.ts'
import { JobStore } from '../src/store.ts'
import { dshWorkerHost } from '../src/workers.ts'
import { answer, held, openLiveHost } from './r6/agent/live-fixture.ts'
import { fakeLiveHost } from './r6/health/fake-host.ts'

/** 0.4.86 工具表基线字符数（JSON.stringify(tools).length）：普通 6125、记住本机 6139。 */
const BASELINE_PLAIN_CHARS = 6125
const BASELINE_REMEMBERED_CHARS = 6139
const MIN_REDUCTION = 400

type ToolInfo = Awaited<ReturnType<Client['listTools']>>['tools'][number]
type PropSchema = { description?: string; type?: string }
type ToolProps = Record<string, PropSchema>

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step()
})

async function connectMcp(handle: Handle, desktopOnly = true, remembered = false) {
  const [local, remote] = InMemoryTransport.createLinkedPair()
  const server = createServer(handle, desktopOnly, remembered ? { remembered: REMEMBERED_TIPS } : {})
  const client = new Client({ name: 'tool-words-088', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  await Promise.all([server.connect(remote), client.connect(local)])
  cleanups.push(async () => {
    await client.close()
    await server.close()
  })
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args }, { timeout: 25_000 }) as CallToolResult
    const raw = res.content[0]?.type === 'text' ? res.content[0].text : ''
    let json: unknown = raw
    try { json = JSON.parse(raw) } catch { /* schema error text */ }
    return { isError: res.isError === true, raw, json }
  }
  return { client, call }
}

function propsOf(tool: ToolInfo): ToolProps {
  return (tool.inputSchema.properties ?? {}) as ToolProps
}

/** 递归收集真实回话对象里实际出现过的字段名和点分路径（含 `a.*.b` 映射路径）。 */
function collectReplyFields(value: unknown, out: Set<string>, prefix = ''): void {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) collectReplyFields(item, out, prefix)
    return
  }
  const obj = value as Record<string, unknown>
  for (const [k, v] of Object.entries(obj)) {
    out.add(k)
    const dotted = prefix ? `${prefix}.${k}` : k
    out.add(dotted)
    if (prefix === 'meters') {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const sub of Object.keys(v as Record<string, unknown>)) {
          out.add(`meters.*.${sub}`)
        }
      }
    }
    collectReplyFields(v, out, dotted)
  }
}

/** 从一段工具/参数说明里提取所有提到的字段路径、调用示例参数和工具名。 */
function extractMentioned(text: string): {
  tools: string[]
  callArgs: Array<{ tool: string; keys: string[] }>
  fields: string[]
} {
  const tools: string[] = []
  const callArgs: Array<{ tool: string; keys: string[] }> = []
  const fields: string[] = []

  // 1. 提取类似 bridge_wait({id,until:"terminal"}) 或 bridge_list({requestId}) 的调用示例
  let rest = text.replace(/\b(bridge_[a-z]+)\(\{([^}]*)\}\)/g, (_, toolName: string, body: string) => {
    tools.push(toolName)
    const keys = [...body.matchAll(/\b([a-z][A-Za-z0-9]*)\b(?=\s*[:,}]|\s*$)/g)].map(m => m[1]!)
    callArgs.push({ tool: toolName, keys })
    return ' '
  })

  // 2. 提取类似 parallel:{enabled,max,running,queued,folders} 的花括号展开记法
  rest = rest.replace(/\b([a-z][A-Za-z0-9]*):\{([^}]+)\}/g, (_, parent: string, inner: string) => {
    fields.push(parent)
    for (const part of inner.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean)) {
      fields.push(`${parent}.${part}`)
    }
    return ' '
  })

  // 3. 剥掉引号内的枚举字面量值（如 "new"、"terminal"、"all"、"any"）
  rest = rest.replace(/"[^"]*"/g, ' ')

  // 4. 提取剩余标识符与点分路径（如 meters.*.eligible、diagnostics.next、job.result、subscriptionRoutes）
  const LITERALS = new Set([
    'DSH', 'T3', 'true', 'false', 'null', 'new', 'auto', 'ms',
    'event', 'terminal', 'any', 'all', 'cancelled', 'cancelling',
    'WAIT_UNCONFIRMED', 'TURN_FAILED',
  ])
  for (const match of rest.matchAll(/\b([A-Za-z][A-Za-z0-9_]*(?:\.(?:\*|[A-Za-z][A-Za-z0-9_]*))*)\b/g)) {
    const token = match[1]!
    if (token.startsWith('bridge_')) {
      tools.push(token)
      continue
    }
    if (LITERALS.has(token)) continue
    fields.push(token)
  }

  return { tools, callArgs, fields }
}

describe('0.4.88 · 工具表字数与关键事实', () => {
  it('普通与记住本机两种模式的整张工具表均比基线短至少 400 个字符', async () => {
    const plain = await connectMcp(async () => ({}), true, false)
    const rem = await connectMcp(async () => ({}), true, true)
    const plainTools = (await plain.client.listTools()).tools
    const remTools = (await rem.client.listTools()).tools

    expect(plainTools).toHaveLength(11)
    expect(remTools).toHaveLength(11)
    for (const list of [plainTools, remTools]) {
      for (const t of list) expect(t.description).toMatch(/\p{Script=Han}/u)
    }

    expect(JSON.stringify(plainTools).length).toBeLessThanOrEqual(BASELINE_PLAIN_CHARS - MIN_REDUCTION)
    expect(JSON.stringify(remTools).length).toBeLessThanOrEqual(BASELINE_REMEMBERED_CHARS - MIN_REDUCTION)
  })

  it('各工具参数与说明准确、无重复，且去除了出错时才需给出的说明', async () => {
    const plain = await connectMcp(async () => ({}), true, false)
    const rem = await connectMcp(async () => ({}), true, true)
    const plainTools = (await plain.client.listTools()).tools
    const remTools = (await rem.client.listTools()).tools
    const byName = (list: ToolInfo[], name: string) => list.find(t => t.name === name)!

    // 1. bridge_submit：sessionId 三种去向、text 禁 /、cwd 条件与完整路径、超上限自动排队
    const submit = byName(remTools, 'bridge_submit')
    const submitProps = propsOf(submit)
    expect(submitProps.sessionId?.description).toContain('"new"')
    expect(submitProps.sessionId?.description).toMatch(/接着问|续问/)
    expect(submitProps.sessionId?.description).toMatch(/省略.*主对话|省略.*主会话/)
    expect(submitProps.text?.description).toContain('普通文本')
    expect(submitProps.text?.description).toMatch(/开头不能是\s*\//)
    expect(submitProps.cwd?.description).toContain('sessionId:"new"')
    expect(submitProps.cwd?.description).toContain('完整路径')
    expect(submitProps.cwd?.description).toContain('parallel.folders:true')
    expect(submit.description).toMatch(/超.*排队/)
    expect(submit.description).toContain('排队不丢')
    expect(submit.description).toContain('自动取消归档')

    // 2. bridge_route：pick 看 subscriptionRoutes、禁付费，桌面端不注册 sessionId
    const route = byName(remTools, 'bridge_route')
    const routeProps = propsOf(route)
    expect(routeProps.pick?.description).toContain('subscriptionRoutes')
    expect(routeProps.pick?.description).not.toContain('meters')
    expect(routeProps.pick?.description).toMatch(/付费|official/)
    expect(Object.keys(routeProps)).toEqual(['pick'])
    expect(route.description).not.toContain('sessionId')
    expect(route.description).toContain('并行工作会话')

    // 3. bridge_connection：手动配对不写并行配额；记住本机不写发码
    const plainConn = byName(plainTools, 'bridge_connection')
    const remConn = byName(remTools, 'bridge_connection')
    expect(plainConn.description).not.toContain('并行')
    expect(plainConn.description).toContain('发码')
    expect(remConn.description).toContain('并行配额')
    expect(remConn.description).not.toContain('发码')

    // 4. bridge_health：带 parallel.folders 且写明 running 已含等线路和正在停的
    const health = byName(remTools, 'bridge_health')
    expect(health.description).toContain('folders')
    expect(health.description).toMatch(/running.*等线路.*正在停/)

    // 5. bridge_list 与 bridge_cancel：写明本机所有 T3 对话共用任务表，只动自己派的
    const list = byName(remTools, 'bridge_list')
    const cancel = byName(remTools, 'bridge_cancel')
    for (const tool of [list, cancel]) {
      expect(tool.description).toMatch(/所有\s*T3\s*对话共用/)
      expect(tool.description).toMatch(/只.*自己派的/)
    }
    expect(list.description).not.toContain('安全原号')

    // 6. 去重（不动 bridge_wait）：NOT_SENT / QUEUE_FULL / ITEM_FAILED 不提前写；只读不重复；无任务号查回只留 bridge_list
    for (const t of remTools) {
      if (t.name === 'bridge_wait') continue
      const allText = `${t.description ?? ''} ${Object.values(propsOf(t)).map(p => p.description ?? '').join(' ')}`
      expect(allText, t.name).not.toMatch(/NOT_SENT|QUEUE_FULL|ITEM_FAILED/)
    }
    expect(submit.description).not.toContain('[] 只代表当前会话没有登记')
    expect(list.description).toContain('[] 只代表当前会话没有登记')
    expect(health.description).toContain('只读')
    for (const name of ['bridge_status', 'bridge_list', 'bridge_cancel', 'bridge_route']) {
      expect(byName(remTools, name).description, name).not.toContain('只读')
    }
  })

  it('桌面端去掉 bridge_route.sessionId 后，ACP 模式、旧连接器和旧插件均不受影响', async () => {
    // 1. 新连接器桌面端传 sessionId 在 schema 层被拒、不打到后端；只传 pick 发给旧插件不含 sessionId
    const seenDesktop: Command[] = []
    const desktop = await connectMcp(async cmd => {
      seenDesktop.push(cmd)
      return { mode: cmd.kind === 'route' ? (cmd.pick ?? 'auto') : 'auto' }
    }, true, true)
    const rejected = await desktop.call('bridge_route', { sessionId: 'other' })
    expect(rejected.isError).toBe(true)
    expect(seenDesktop).toEqual([])
    const okRoute = await desktop.call('bridge_route', { pick: 'go' })
    expect(okRoute.isError).toBe(false)
    expect(seenDesktop).toEqual([{ kind: 'route', pick: 'go' }])
    expect('sessionId' in seenDesktop[0]!).toBe(false)

    // 2. 旧连接器发来 { kind: 'route', sessionId: 'other' } 到新插件，命令校验与 jobs() 仍兼容并照旧拒为 BOUND_SESSION_ONLY
    expect(() => assertCommand({ kind: 'route', sessionId: 'other' })).not.toThrow()
    const store = new JobStore(':memory:')
    const runner = new Runner(store, 'live:main', { acquire: async s => s ?? 'main', run: async () => ({ stopReason: 'end_turn', text: 'ok' }) })
    cleanups.push(async () => { await runner.stop(); store.close() })
    await expect(jobs(runner, { kind: 'route', sessionId: 'other' }, {
      canWrite: true, desktop: true, live: true, sessionId: 'main', route: async () => ({ mode: 'auto' }),
    })).rejects.toThrow('BOUND_SESSION_ONLY')

    // 3. 非桌面端（ACP，desktopOnly=false）仍保留 bridge_route.sessionId
    const seenAcp: Command[] = []
    const acp = await connectMcp(async cmd => { seenAcp.push(cmd); return { ok: true } }, false, false)
    const acpRoute = (await acp.client.listTools()).tools.find(t => t.name === 'bridge_route')!
    expect(Object.keys(propsOf(acpRoute)).sort()).toEqual(['pick', 'sessionId'])
    expect((await acp.call('bridge_route', { sessionId: 's-1', pick: 'go' })).isError).toBe(false)
    expect(seenAcp).toEqual([{ kind: 'route', sessionId: 's-1', pick: 'go' }])
  })
})

describe('0.4.88 · 工具说明里提到的字段名与真实回话逐一核对', () => {
  it('手动配对与记住本机两种模式下，每个工具说明和参数说明里写的字段都真实存在于对应回话或参数表', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tw088-home-'))
    const main = 's-tw088-main'
    const host = await openLiveHost({ panel: true })
    const db = new JobStore(join(home, 'jobs.sqlite'))
    cleanups.push(async () => {
      await host.close()
      db.close()
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    })

    // 准备真实 live 宿主（带 subscriptionRoutes 与付费线路 deepseek-api、开启并行与选目录）
    enrollDevice(home, main, true)
    await host.open(main)
    let desktop!: ReturnType<typeof installLiveDesktop>
    await host.ctx.plugin({
      name: 'hb-tw088-live',
      inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
      async apply(ctx: Context) {
        const rawFlash = ctx.get(SUBSCRIPTIONS_SERVICE) as Record<PropertyKey, unknown>
        const targetFlash = (rawFlash[Symbol.for('cordis.original')] ?? rawFlash) as {
          project: (id: string) => Record<string, unknown>
        }
        const origProject = targetFlash.project.bind(targetFlash)
        // 仅在 project() 上补齐 Smart Flash 0.2.21+ 的 subscriptionRoutes 与付费线路键，验证真实 liveRoute() 投影
        targetFlash.project = (id: string) => {
          const proj = origProject(id) as { meters?: Record<string, unknown> }
          return {
            ...proj,
            meters: { ...(proj.meters ?? {}), 'deepseek-api': { eligible: true, checkedAt: 1 } },
            subscriptionRoutes: ['go', 'ollama'],
          }
        }
        const base = dshWorkerHost(ctx)
        desktop = installLiveDesktop(ctx, db, Date.now, home, {
          flashTotal: () => 1,
          workerHost: () => ({ ...base, setMode: (id, mode) => host.setSandboxMode(id, mode as Parameters<typeof host.setSandboxMode>[1]) }),
        })
        await desktop.restored
      },
    })
    cleanups.push(() => desktop?.close())

    // 开启并行和自选文件夹，使 bridge_health 真实返回 parallel.folders:true
    await desktop.control(main, { kind: 'parallel', enabled: true, max: 1 } as never)
    await desktop.control(main, { kind: 'folders', enabled: true } as never)

    // 1. 记住本机模式：真实 RememberedClient + createDesktopHealth + createServer
    const remClient = new RememberedClient(home)
    cleanups.push(() => remClient.close())
    const remHealth = createDesktopHealth(remClient, {
      home: () => home,
      rememberedMode: true,
      probes: { alive: () => false, bootedAt: () => 0, read: () => undefined },
    })
    const remMcp = await connectMcp(c => c.kind === 'health' ? remHealth() : remClient.handle(c), true, true)
    const remTools = (await remMcp.client.listTools()).tools

    // 记住本机未授权快照（验证 allowSend 字段）
    const emptyHome = mkdtempSync(join(tmpdir(), 'tw088-empty-'))
    cleanups.push(() => rmSync(emptyHome, { recursive: true, force: true, maxRetries: 3 }))
    const emptyRem = new RememberedClient(emptyHome)
    cleanups.push(() => emptyRem.close())
    const emptyRemHealth = createDesktopHealth(emptyRem, {
      home: () => emptyHome,
      rememberedMode: true,
      probes: { alive: () => false, bootedAt: () => 0, read: () => undefined },
    })

    // 2. 手动配对模式：真实 DesktopClient + fakeLiveHost + createDesktopHealth + createServer
    const manualClient = new DesktopClient('subscription')
    cleanups.push(() => manualClient.close())
    const manualHealth = createDesktopHealth(manualClient, {
      home: () => emptyHome,
      rememberedMode: false,
      probes: { alive: () => false, bootedAt: () => 0, read: () => undefined },
    })
    const manualMcp = await connectMcp(c => c.kind === 'health' ? manualHealth() : manualClient.handle(c), true, false)
    const manualTools = (await manualMcp.client.listTools()).tools

    const replyFields: Record<string, Set<string>> = Object.fromEntries(
      remTools.map(t => [t.name, new Set<string>()]),
    )
    const addReply = (tool: string, value: unknown) => collectReplyFields(value, replyFields[tool]!)

    // bridge_health 真回话（已连接 + 未连接）
    const healthConnected = await remMcp.call('bridge_health')
    expect(healthConnected.isError).toBe(false)
    expect(healthConnected.json).toMatchObject({ write: true, parallel: { enabled: true, max: 1, folders: true } })
    addReply('bridge_health', healthConnected.json)
    addReply('bridge_health', await emptyRemHealth())
    const manualHealthUnpaired = await manualMcp.call('bridge_health')
    expect(manualHealthUnpaired.json).toMatchObject({ allowSend: false })
    expect(manualHealthUnpaired.json).not.toHaveProperty('write')
    addReply('bridge_health', manualHealthUnpaired.json)

    // bridge_connection 真回话（记住本机有 parallel；手动配对无 parallel）
    const remConnReply = await remMcp.call('bridge_connection')
    expect(remConnReply.isError).toBe(false)
    expect(remConnReply.json).toHaveProperty('parallel')
    expect(remConnReply.json).not.toHaveProperty('code')
    addReply('bridge_connection', remConnReply.json)

    const manualHost = await fakeLiveHost({ write: true })
    cleanups.push(() => manualHost.close())
    const pairReply = await manualMcp.call('bridge_pair', { alias: manualHost.alias })
    expect(pairReply.isError).toBe(false)
    addReply('bridge_pair', pairReply.json)
    await expect.poll(async () => ((await manualMcp.call('bridge_connection')).json as { paired?: boolean }).paired, { timeout: 10_000 }).toBe(true)
    const manualConnReply = await manualMcp.call('bridge_connection')
    expect(manualConnReply.isError).toBe(false)
    expect(manualConnReply.json).not.toHaveProperty('parallel')
    addReply('bridge_connection', manualConnReply.json)
    const manualDisc = await manualMcp.call('bridge_disconnect')
    expect(manualDisc.isError).toBe(false)
    addReply('bridge_disconnect', manualDisc.json)

    // bridge_route 真回话（meters 与 subscriptionRoutes，且付费键 deepseek-api 被拒、订阅键 go 成功）
    const routeReply = await remMcp.call('bridge_route')
    expect(routeReply.isError).toBe(false)
    expect(routeReply.json).toMatchObject({
      subscriptionRoutes: ['go', 'ollama'],
      meters: { go: { eligible: true }, 'deepseek-api': { eligible: true } },
    })
    addReply('bridge_route', routeReply.json)
    expect((await remMcp.call('bridge_route', { pick: 'deepseek-api' })).isError).toBe(true)
    expect((await remMcp.call('bridge_route', { pick: 'go' })).isError).toBe(false)
    expect((await remMcp.call('bridge_route', { pick: 'auto' })).isError).toBe(false)

    // bridge_submit / bridge_status / bridge_list / bridge_events / bridge_wait / bridge_cancel 真回话
    // 1) 主会话快速完成 1 笔 + 11 笔长答案以触发真实批量 resultOmitted:true
    const longAnswer = '汉'.repeat(16_000)
    const completedIds: string[] = []
    for (let i = 0; i < 12; i++) {
      host.go.script(main, answer(longAnswer))
      const sub = await remMcp.call('bridge_submit', { requestId: `tw088-big-${i}`, text: `长任务 ${i}` })
      expect(sub.isError).toBe(false)
      addReply('bridge_submit', sub.json)
      const jobId = (sub.json as { id: string }).id
      const waited = await remMcp.call('bridge_wait', { id: jobId, until: 'terminal', timeoutMs: 10_000 })
      expect(waited.isError).toBe(false)
      addReply('bridge_wait', waited.json)
      completedIds.push(jobId)
    }
    const singleStatus = await remMcp.call('bridge_status', { id: completedIds[0]!, trace: true })
    expect(singleStatus.isError).toBe(false)
    addReply('bridge_status', singleStatus.json)

    const batchStatus = await remMcp.call('bridge_status', { ids: completedIds })
    expect(batchStatus.isError).toBe(false)
    const batchItems = (batchStatus.json as { items: Array<{ ok: boolean; value?: { resultOmitted?: boolean } }> }).items
    expect(batchItems.some(item => item.ok && item.value?.resultOmitted === true)).toBe(true)
    addReply('bridge_status', batchStatus.json)

    const listed = await remMcp.call('bridge_list', { limit: 20 })
    expect(listed.isError).toBe(false)
    addReply('bridge_list', listed.json)

    const events = await remMcp.call('bridge_events', { id: completedIds[0]!, after: 0, limit: 20 })
    expect(events.isError).toBe(false)
    addReply('bridge_events', events.json)

    // 2) 并行上限 1 下派 2 笔：第 1 笔在跑、第 2 笔排队触发真实 waiting:{reason:'worker_slot'}，再分别 cancel 得 cancelled & cancelling
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const origGet = host.go.scripts.get.bind(host.go.scripts)
    let holdFirstWorker = true
    host.go.scripts.get = (sid: string) => {
      if (holdFirstWorker && sid !== main) {
        holdFirstWorker = false
        return [held(gate.promise, '并行中', '·完', () => started.resolve())]
      }
      return origGet(sid)
    }
    const w1 = await remMcp.call('bridge_submit', { requestId: 'tw088-w1', text: '并行1', sessionId: 'new' })
    expect(w1.isError).toBe(false)
    const w1Id = (w1.json as { id: string }).id
    await started.promise
    const w2 = await remMcp.call('bridge_submit', { requestId: 'tw088-w2', text: '并行2', sessionId: 'new' })
    expect(w2.isError).toBe(false)
    const w2Id = (w2.json as { id: string }).id
    addReply('bridge_submit', w2.json)

    // 开过工作会话以后，列表里才有标题。
    const listedWork = await remMcp.call('bridge_list', { limit: 20 })
    expect(listedWork.isError).toBe(false)
    addReply('bridge_list', listedWork.json)

    const waitingStatus = await remMcp.call('bridge_status', { id: w2Id })
    expect(waitingStatus.isError).toBe(false)
    expect(waitingStatus.json).toMatchObject({ state: 'queued', waiting: { reason: 'worker_slot' } })
    addReply('bridge_status', waitingStatus.json)

    const waitMany = await remMcp.call('bridge_wait', { ids: [w1Id, 'missing-job-id'], until: 'any', timeoutMs: 2000 })
    expect(waitMany.isError).toBe(false)
    addReply('bridge_wait', waitMany.json)

    const cancelQueued = await remMcp.call('bridge_cancel', { id: w2Id })
    expect(cancelQueued.isError).toBe(false)
    expect(cancelQueued.json).toMatchObject({ state: 'cancelled' })
    addReply('bridge_cancel', cancelQueued.json)

    const cancelBatch = await remMcp.call('bridge_cancel', { ids: [w1Id, w2Id] })
    expect(cancelBatch.isError).toBe(false)
    addReply('bridge_cancel', cancelBatch.json)

    // 正在停的工作会话在 bridge_health 中已计入 parallel.running
    const healthStopping = await remMcp.call('bridge_health')
    expect(healthStopping.isError).toBe(false)
    addReply('bridge_health', healthStopping.json)

    gate.resolve()
    await remMcp.call('bridge_wait', { id: w1Id, until: 'terminal', timeoutMs: 10_000 })
    const remDisc = await remMcp.call('bridge_disconnect')
    expect(remDisc.isError).toBe(false)
    addReply('bridge_disconnect', remDisc.json)

    // 3. 自动逐一核对：普通模式与记住本机模式下，每个工具和参数的说明里提到的每个字段都必须真实存在
    const toolNameSet = new Set(remTools.map(t => t.name))
    const healthFields = replyFields.bridge_health!
    for (const [modeLabel, tools] of [['plain', manualTools], ['remembered', remTools]] as const) {
      const schemaByName = new Map(tools.map(t => [t.name, new Set(Object.keys(propsOf(t)))]))
      for (const tool of tools) {
        const ownParams = schemaByName.get(tool.name)!
        const ownReply = replyFields[tool.name]!
        const texts = [
          tool.description ?? '',
          ...Object.values(propsOf(tool)).map(p => p.description ?? ''),
        ]
        for (const text of texts) {
          const { tools: refTools, callArgs, fields } = extractMentioned(text)
          // 提到的每个 bridge_* 工具名必须真实注册
          for (const ref of refTools) {
            expect(toolNameSet.has(ref), `${modeLabel} ${tool.name} 提到不存在的工具 ${ref}`).toBe(true)
          }
          // 调用示例里写的每个参数名必须真实存在于目标工具的 schema 中
          for (const ex of callArgs) {
            const targetParams = schemaByName.get(ex.tool)
            expect(targetParams, `${modeLabel} ${tool.name} 示例指向不存在的工具 ${ex.tool}`).toBeDefined()
            for (const key of ex.keys) {
              expect(targetParams!.has(key), `${modeLabel} ${tool.name} 示例提到 ${ex.tool} 不存在的参数 ${key}`).toBe(true)
            }
          }
          // 提到的每个字段名必须属于本工具参数、本工具真回话字段，或已明确引用的 bridge_health 真回话字段
          for (const field of fields) {
            const inOwnParam = ownParams.has(field)
            const inOwnReply = ownReply.has(field)
            const inHealth = (field.startsWith('parallel.') || field.startsWith('diagnostics.')) && healthFields.has(field)
            expect(
              inOwnParam || inOwnReply || inHealth,
              `${modeLabel} ${tool.name} 说明提到字段 "${field}"，但既不是本工具参数，也不在真实回话字段中（回话字段: ${[...ownReply].sort().join(', ')}）`,
            ).toBe(true)
          }
        }
      }
    }
  }, 90_000)
})
