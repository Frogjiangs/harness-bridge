/**
 * 0.4.88 · bridge_list 工作会话短标题（去「T3 · 」前缀）、只读隐藏、工具说明长度不增、面板归档后保留标题。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it } from 'vitest'
import { REMEMBERED_TIPS } from '../src/health-report.ts'
import { jobs, type JobsOptions } from '../src/job-api.ts'
import { createServer } from '../src/mcp.ts'
import { RememberedClient } from '../src/remembered-client.ts'
import { Runner, type Backend } from '../src/runner.ts'
import { JobStore } from '../src/store.ts'
import { openBridge, hold, ok, tag } from './r6/audit/s06/kit.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

function textOf(reply: CallToolResult): string {
  const block = reply.content[0]
  if (block?.type !== 'text') throw new Error('expected text MCP reply')
  return block.text
}

async function connectMcp(handle: Parameters<typeof createServer>[0]) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const server = createServer(handle, true, { remembered: REMEMBERED_TIPS })
  const client = new Client({ name: 'list-titles-088', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  await Promise.all([server.connect(b), client.connect(a)])
  cleanups.push(async () => {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
  })
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await client.callTool({ name, arguments: args }, { timeout: 15_000 }) as CallToolResult
    const raw = textOf(reply)
    return { isError: reply.isError === true, raw, json: JSON.parse(raw) }
  }
  return { client, call }
}

async function waitForRunning(call: (name: string, args: Record<string, unknown>) => Promise<{ json: any }>, id: string) {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    const res = await call('bridge_status', { id })
    if (res.json?.state === 'running') return res.json
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`job ${id} did not reach running`)
}

describe('0.4.88 bridge_list 工作会话短标题与面板归档保标题', () => {
  it('真实全栈：工作会话带去前缀 title、主会话和未分配排队不带、归档与重启后仍保留', async () => {
    const bridge = await openBridge({ parallel: { enabled: true, max: 4 }, flashTotal: 6 })
    cleanups.push(() => bridge.close())

    const archivedIds: unknown[] = []
    const workspaces = new Map<string, { sessionIds: unknown[]; attachSession: (id: unknown) => Promise<void> }>()
    const ensureWs = (p: string) => {
      let ws = workspaces.get(p)
      if (!ws) {
        const sessionIds: unknown[] = []
        ws = {
          sessionIds,
          attachSession: async (id: unknown) => {
            if (!sessionIds.some(s => String(s) === String(id))) sessionIds.push(id)
          },
        }
        workspaces.set(p, ws)
      }
      return ws
    }
    ensureWs(bridge.host.work).sessionIds.push(bridge.main)
    await bridge.host.ctx.plugin({
      name: 'list-titles-088-workspace',
      apply(ctx: Context) {
        ctx.provide('workspaceRegistry' as never, {
          list: () => [...workspaces.values()],
          create: async (p: string) => ensureWs(p),
          get archivedSessionIds() { return archivedIds },
          archiveSession: async (id: unknown) => {
            if (!archivedIds.some(x => String(x) === String(id))) archivedIds.push(id)
          },
          unarchiveSession: async (id: unknown) => {
            const idx = archivedIds.findIndex(x => String(x) === String(id))
            if (idx >= 0) archivedIds.splice(idx, 1)
          },
        } as never)
      },
    })

    const projRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'hb-list-titles-')))
    const siteDir = join(projRoot, 'site')
    mkdirSync(siteDir, { recursive: true })
    cleanups.push(() => rmSync(projRoot, { recursive: true, force: true }))

    await bridge.control({ kind: 'folders', enabled: true })

    const gateMain = Promise.withResolvers<void>()
    const gateWork = Promise.withResolvers<void>()
    const gateSite = Promise.withResolvers<void>()
    const gateSec = Promise.withResolvers<void>()
    const gatePref = Promise.withResolvers<void>()
    bridge.on('main', hold('main', gateMain.promise))
    bridge.on('work', hold('work', gateWork.promise))
    bridge.on('site', hold('site', gateSite.promise))
    bridge.on('sec', hold('sec', gateSec.promise))
    bridge.on('pref', hold('pref', gatePref.promise))
    bridge.on('q5', ok('q5'))

    const { call } = await connectMcp(cmd => bridge.call(cmd as Record<string, unknown>))

    const reqMain = randomUUID()
    const reqWork = randomUUID()
    const reqSite = randomUUID()
    const reqSec = randomUUID()
    const reqPref = randomUUID()
    const reqQueued = randomUUID()

    const subMain = await call('bridge_submit', { requestId: reqMain, text: `主会话排查构建脚本问题不用带标题 ${tag('main')}` })
    const subWork = await call('bridge_submit', { requestId: reqWork, text: `【审计】核对路由切换和权限边界并输出清单 ${tag('work')}`, sessionId: 'new' })
    const subSite = await call('bridge_submit', { requestId: reqSite, text: `在项目目录里修登录页按钮样式与报错提示 ${tag('site')}`, sessionId: 'new', cwd: siteDir })
    const fakeToken = ['sk', 'fakeToken01234567890'].join('-')
    const subSec = await call('bridge_submit', { requestId: reqSec, text: `${fakeToken} 修鉴权逻辑 ${tag('sec')}`, sessionId: 'new' })
    const subPref = await call('bridge_submit', { requestId: reqPref, text: `T3 · 复现标题前缀只去掉一次不要多剥 ${tag('pref')}`, sessionId: 'new' })
    // 4 个工作会话占满 max=4 后，第 5 笔保持未分配的 queued 状态。
    const subQueued = await call('bridge_submit', { requestId: reqQueued, text: `排队等名额的新活还未建工作会话 ${tag('q5')}`, sessionId: 'new' })

    for (const r of [subMain, subWork, subSite, subSec, subPref, subQueued]) {
      expect(r.isError, r.raw).toBe(false)
    }

    const idMain: string = subMain.json.id
    const idWork: string = subWork.json.id
    const idSite: string = subSite.json.id
    const idSec: string = subSec.json.id
    const idPref: string = subPref.json.id
    const idQueued: string = subQueued.json.id

    await Promise.all([idMain, idWork, idSite, idSec, idPref].map(id => waitForRunning(call, id)))

    // 1) open:true 列表：4 笔在跑工作会话各带去「T3 · 」前缀的 title；主会话与未分配排队不带 title。
    const openRes = await call('bridge_list', { open: true, limit: 20 })
    expect(openRes.isError).toBe(false)
    const openById = new Map((openRes.json as Array<Record<string, unknown>>).map(row => [String(row.id), row]))
    expect(openById.get(idWork)?.title).toBe('【审计】核对路由切换和权限边界并')
    expect(openById.get(idSite)?.title).toBe('site · 在项目目录里修登录页按钮样式与报')
    expect(typeof openById.get(idSec)?.title).toBe('string')
    expect(String(openById.get(idSec)?.title)).not.toContain('fakeToken0123')
    expect(String(openById.get(idSec)?.title)).toContain('[redacted]')
    expect(String(openById.get(idSec)?.title)).not.toMatch(/^T3 · /)
    expect(openById.get(idPref)?.title).toBe('T3 · 复现标题前缀只去掉一次')
    expect(openById.get(idMain)).not.toHaveProperty('title')
    expect(openById.get(idQueued)).not.toHaveProperty('title')

    // 放行全部任务结束。
    gateMain.resolve()
    gateWork.resolve()
    gateSite.resolve()
    gateSec.resolve()
    gatePref.resolve()
    await bridge.settle([idMain, idWork, idSite, idSec, idPref, idQueued])

    // 2) 普通列表、beforeId 翻页、requestId 精查都带 title；bridge_status 形状不变。
    const allRes = await call('bridge_list', { limit: 20 })
    const allRows = allRes.json as Array<Record<string, unknown>>
    const allById = new Map(allRows.map(row => [String(row.id), row]))
    expect(allById.get(idWork)?.title).toBe('【审计】核对路由切换和权限边界并')
    expect(allById.get(idSite)?.title).toBe('site · 在项目目录里修登录页按钮样式与报')
    expect(allById.get(idPref)?.title).toBe('T3 · 复现标题前缀只去掉一次')
    expect(allById.get(idQueued)?.title).toBe('排队等名额的新活还未建工作会话')
    expect(allById.get(idMain)).not.toHaveProperty('title')

    const page1 = await call('bridge_list', { limit: 2 })
    const page2 = await call('bridge_list', { beforeId: (page1.json as Array<{ id: string }>).at(-1)!.id, limit: 10 })
    const pagedById = new Map([...page1.json, ...page2.json].map((row: Record<string, unknown>) => [String(row.id), row]))
    expect(pagedById.get(idSite)?.title).toBe('site · 在项目目录里修登录页按钮样式与报')
    expect(pagedById.get(idMain)).not.toHaveProperty('title')

    const byReq = await call('bridge_list', { requestId: reqSite })
    expect(byReq.json).toHaveLength(1)
    expect(byReq.json[0].title).toBe('site · 在项目目录里修登录页按钮样式与报')

    const stSite = await call('bridge_status', { id: idSite })
    expect(stSite.json).not.toHaveProperty('title')

    // 3) 清理归档工作会话后：面板 jobs 行仍保留「T3 · site · ...」，bridge_list 也仍带短标题。
    const beforeClean = await bridge.control({ kind: 'read' }) as {
      workers?: Array<{ sessionId: string; title: string }>
      jobs: Array<{ id: string; worker?: boolean; title?: string }>
    }
    expect(beforeClean.workers?.some(w => w.title === 'T3 · site · 在项目目录里修登录页按钮样式与报')).toBe(true)
    expect(beforeClean.jobs.find(j => j.id === idSite)?.title).toBe('T3 · site · 在项目目录里修登录页按钮样式与报')
    expect(beforeClean.jobs.find(j => j.id === idMain)).not.toHaveProperty('title')

    const cleaned = await bridge.control({ kind: 'workers-cleanup' }) as {
      cleanup?: { archived: number }
      workers?: Array<{ sessionId: string; title: string }>
      jobs: Array<{ id: string; worker?: boolean; title?: string }>
    }
    expect(cleaned.cleanup?.archived).toBeGreaterThanOrEqual(4)
    expect(cleaned.workers ?? []).toHaveLength(0)
    expect(cleaned.jobs.find(j => j.id === idSite)?.title).toBe('T3 · site · 在项目目录里修登录页按钮样式与报')
    expect(cleaned.jobs.find(j => j.id === idWork)?.title).toBe('T3 · 【审计】核对路由切换和权限边界并')
    expect(cleaned.jobs.find(j => j.id === idMain)).not.toHaveProperty('title')

    const afterCleanList = await call('bridge_list', { limit: 20 })
    const afterCleanById = new Map((afterCleanList.json as Array<Record<string, unknown>>).map(row => [String(row.id), row]))
    expect(afterCleanById.get(idSite)?.title).toBe('site · 在项目目录里修登录页按钮样式与报')

    // 4) 重启宿主后从账本读取，列表与面板仍保留标题；jobs 表结构未新增列。
    await bridge.restart()
    const afterRestartList = await call('bridge_list', { limit: 20 })
    const afterRestartById = new Map((afterRestartList.json as Array<Record<string, unknown>>).map(row => [String(row.id), row]))
    expect(afterRestartById.get(idSite)?.title).toBe('site · 在项目目录里修登录页按钮样式与报')
    expect(afterRestartById.get(idMain)).not.toHaveProperty('title')

    const afterRestartPanel = await bridge.control({ kind: 'read' }) as { jobs: Array<{ id: string; title?: string }> }
    expect(afterRestartPanel.jobs.find(j => j.id === idSite)?.title).toBe('T3 · site · 在项目目录里修登录页按钮样式与报')
    expect(afterRestartPanel.jobs.find(j => j.id === idMain)).not.toHaveProperty('title')

    const rawDb = new DatabaseSync(bridge.file, { readOnly: true })
    try {
      const cols = (rawDb.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>).map(c => c.name)
      expect(cols).not.toContain('title')
      expect(cols).not.toContain('text')
    } finally {
      rawDb.close()
    }
  }, 60_000)

  it('只读连接不给标题（普通列表、open:true 与安全原号精查均无 title）', async () => {
    const bridge = await openBridge({ parallel: { enabled: true, max: 4 }, flashTotal: 6 })
    cleanups.push(() => bridge.close())

    // 先在主会话完成 1 笔，使面板允许切记住权限到只读。
    const mainDone = await bridge.submit('ro-main-seed', 'main-seed')
    await bridge.settle([mainDone.id])

    const gateOpen = Promise.withResolvers<void>()
    bridge.on('ro-open', hold('ro-open', gateOpen.promise))

    const wDone = await bridge.submit('safe-ro-title-tag', 'ro-done', 'new', `秘密项目标题已完成任务 ${tag('ro-done')}`)
    await bridge.settle([wDone.id])

    // 可写连接先确认能看到短标题。
    const writableList = await bridge.call({ kind: 'list', requestId: 'safe-ro-title-tag' }) as Array<Record<string, unknown>>
    expect(writableList).toHaveLength(1)
    expect(writableList[0]?.title).toBe('秘密项目标题已完成任务 ⟦s06')

    // 切记住本机授权为只读，用真实只读客户端查询。
    const view = await bridge.control({ kind: 'read' }) as { rememberVersion: number }
    await bridge.control({ kind: 'remember', allowSend: false, version: view.rememberVersion })
    const roClient = new RememberedClient(bridge.dir)
    cleanups.push(() => roClient.close())

    const { call: roCall } = await connectMcp(cmd => roClient.handle(cmd))
    const roList = await roCall('bridge_list', { limit: 20 })
    const roExact = await roCall('bridge_list', { requestId: 'safe-ro-title-tag' })

    expect(roList.isError).toBe(false)
    expect(roExact.isError).toBe(false)
    expect(roExact.json).toHaveLength(1)
    expect(roExact.json[0].requestId).toBe('safe-ro-title-tag')
    for (const row of [...roList.json, ...roExact.json] as Array<Record<string, unknown>>) {
      expect(row).not.toHaveProperty('title')
    }
    expect(roList.raw).not.toContain('秘密项目标题')
    expect(roExact.raw).not.toContain('秘密项目标题')

    // open:true 场景下只读同样不给标题（直接通过 job-api 验证在跑工作会话）。
    const db = new JobStore(':memory:')
    cleanups.push(() => db.close())
    const scope = 'live:main'
    const gate = Promise.withResolvers<void>()
    const backend: Backend = {
      acquire: async s => s ?? 't3-ro-open',
      run: async () => { await gate.promise; return { stopReason: 'end_turn', text: 'ok' } },
    }
    const runner = new Runner(db, scope, backend, { maxActive: 4, simulation: false, session: 'main', workers: { slots: () => 2, maxQueued: 8 } })
    cleanups.push(() => { gate.resolve(); return runner.stop() })
    db.addWorker(scope, 't3-ro-open', Date.now(), 'T3 · 只读不可见进行中标题')
    runner.submit('ro-open-req', 'work', 't3-ro-open')
    await new Promise(resolve => setTimeout(resolve, 20))

    const baseOpts = (canWrite: boolean): JobsOptions => ({
      canWrite, desktop: true, live: true, sessionId: 'main', route: async () => ({}),
      workers: { owns: s => s === 't3-ro-open', target: s => s },
    })
    const writeOpen = await jobs(runner, { kind: 'list', open: true }, baseOpts(true)) as Array<Record<string, unknown>>
    const readOpen = await jobs(runner, { kind: 'list', open: true }, baseOpts(false)) as Array<Record<string, unknown>>
    expect(writeOpen[0]?.title).toBe('只读不可见进行中标题')
    expect(readOpen[0]).not.toHaveProperty('title')
    expect(JSON.stringify(readOpen)).not.toContain('只读不可见')
  }, 60_000)

  it('边界：已有工作会话上的排队追问带标题，空标题或仅「T3 · 」前缀不输出空字段', async () => {
    const db = new JobStore(':memory:')
    cleanups.push(() => db.close())
    const scope = 'live:main'
    const gate = Promise.withResolvers<void>()
    const backend: Backend = {
      acquire: async s => s!,
      run: async () => { await gate.promise; return { stopReason: 'end_turn', text: 'ok' } },
    }
    const runner = new Runner(db, scope, backend, { maxActive: 4, simulation: false, session: 'main', workers: { slots: () => 4, maxQueued: 8 } })
    cleanups.push(() => { gate.resolve(); return runner.stop() })

    db.addWorker(scope, 't3-busy', Date.now(), 'T3 · 已有会话排队追问')
    db.addWorker(scope, 't3-empty', Date.now(), 'T3 · ')
    db.addWorker(scope, 't3-null', Date.now())

    const first = runner.submit('q-first', 'first', 't3-busy')
    const follow = runner.submit('q-follow', 'follow', 't3-busy')
    const emptyTitle = runner.submit('q-empty', 'empty', 't3-empty')
    const nullTitle = runner.submit('q-null', 'null', 't3-null')
    await new Promise(resolve => setTimeout(resolve, 20))

    const opts: JobsOptions = {
      canWrite: true, desktop: true, live: true, sessionId: 'main', route: async () => ({}),
      workers: { owns: s => s.startsWith('t3-'), target: s => s },
    }
    const openRows = await jobs(runner, { kind: 'list', open: true, limit: 20 }, opts) as Array<Record<string, unknown>>
    const byId = new Map(openRows.map(r => [String(r.id), r]))
    expect(byId.get(first.id)?.title).toBe('已有会话排队追问')
    expect(byId.get(follow.id)?.state).toBe('queued')
    expect(byId.get(follow.id)?.title).toBe('已有会话排队追问')
    expect(byId.get(emptyTitle.id)).not.toHaveProperty('title')
    expect(byId.get(nullTitle.id)).not.toHaveProperty('title')
  })

  it('bridge_list 工具说明告知有 title 且总长不增', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair()
    const server = createServer(async () => [], true)
    const client = new Client({ name: 'list-titles-desc', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
    await Promise.all([server.connect(b), client.connect(a)])
    cleanups.push(async () => {
      await client.close().catch(() => {})
      await server.close().catch(() => {})
    })
    const { tools } = await client.listTools()
    const listTool = tools.find(t => t.name === 'bridge_list')!
    const desc = listTool.description!
    expect(desc).toContain('title')
    expect(desc).toContain('工作会话')
    // 只读的规矩只在 bridge_health 说一次。
    expect(tools.find(t => t.name === 'bridge_health')!.description).toContain('不给答案和标题')
    expect(desc).toContain('[] 只代表当前会话没有登记')
    expect(desc).toContain('换过会话或重新配对过')
    // 单条的上限由整张工具表的总长管（tool-words 那席已经把整张表缩短近 500 字）。
    expect(JSON.stringify(tools).length).toBeLessThanOrEqual(6127)
  })
})
