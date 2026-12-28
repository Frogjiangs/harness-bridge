/**
 * 0.4.108 · ADAPT-2 Node 环境回归考题（从 dsh040-worker-waiting-nav-108.spec.tsx 拆分以避免 jsdom 加载 esbuild）：
 *
 * 1. 独立工作会话（sessionId:"new"）等待审批/提问/其他弹窗时：
 *    - bridge_status（单笔与批量）、bridge_wait（单笔 terminal/event、多笔 any/all 与 progress 通知）、
 *      diagnosticReport 均按该任务实际 sessionId 精准回报 waitingForUser（含子智能体树），
 *      而主会话空闲不被污染、无关工作会话不因全局 dshBusy 被误报，且严禁读取审批/提问正文；
 *    - 未获权连接（手工配对）查询工作会话任务仍拒绝为 UNKNOWN_JOB，零越权泄露。
 * 2. typertGateway.hasLiveClient() === false：
 *    - 任务或主会话正在等待用户确认但无任何前端窗口在线时，在 bridge_status / bridge_wait / bridge_health /
 *      diagnostics / doctor.mjs（含中英文）标明「等待确认（当前无前端窗口）」，避免调度方盲等；
 *    - 旧版 DSH 0.3 无 hasLiveClient()、抛错或返回 true 时平滑省略 waitingNoClient，零破坏。
 * 3. scripts/doctor.mjs 清理脆弱的整句中文相等判断，改为读取结构化并行能力字段（supportsNewWork + flashAvailable）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { localizeCliText } from '../src/cli-i18n.ts'
import { createDesktopAgent } from '../src/desktop-agent.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { DIAGNOSTIC_TEXTS, diagnosticReport } from '../src/diagnostics.ts'
import {
  BRIDGE_ACTIVATION,
  NEXT,
  createDesktopHealth,
  diagnose,
  supportsNewWork,
  type HostEvidence,
} from '../src/health-report.ts'
import { liveDesktopAgent } from '../src/live-agent.ts'
import { listenLocal, type ListenLocalOptions } from '../src/local-link.ts'
import { createServer } from '../src/mcp.ts'
import type { Command, Handle } from '../src/protocol.ts'
import { devicePipe, enrollDevice, saveDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { resetTrees } from '../src/task-tree.ts'
import type { WorkerHost } from '../src/workers.ts'
import { closeAll, journal } from './suites/tasks/kit.ts'

// 命令行默认跟随系统语言。下面核对的是中文，所以在这里写明，不看机器碰巧用什么语言。
process.env.HB_LANG = 'zh'

vi.mock('../src/desktop-remote.ts', () => ({ registerRemote() {} }))
vi.setConfig({ testTimeout: 60_000 })

function resolveRoot(): string {
  if (typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')) {
    const candidate = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    if (existsSync(resolve(candidate, 'scripts/doctor.mjs'))) return candidate
  }
  const cwd = process.cwd()
  if (existsSync(resolve(cwd, 'scripts/doctor.mjs'))) return cwd
  return resolve(cwd, 'harness-bridge')
}

const ROOT = resolveRoot()
const T0 = Date.UTC(2026, 11, 16, 2, 0, 0)
const BANNER = "import { createRequire as __make } from 'node:module'; const require=__make(import.meta.url);"
const CJK_RE = /[\u4e00-\u9fff]/

const cleanups: Array<() => Promise<unknown> | unknown> = []
let bundleDir = ''
let doctorBundle = ''

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), 'hb-w108-'))
  await build({
    absWorkingDir: ROOT,
    outdir: bundleDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outExtension: { '.js': '.mjs' },
    charset: 'utf8',
    logLevel: 'silent',
    banner: { js: BANNER },
    define: { __HB_VERSION__: JSON.stringify('0.4.108') },
    entryPoints: {
      'dsh-bridge': 'src/subscription-cli.ts',
      doctor: 'scripts/doctor.mjs',
    },
  })
  doctorBundle = join(bundleDir, 'doctor.mjs')
}, 120_000)

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()?.() } catch { /* ignore */ }
  }
  resetTrees()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
  await closeAll()
})

afterAll(() => {
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true, maxRetries: 4 })
})

function parseToolReply(reply: CallToolResult) {
  const block = reply.content[0]
  const raw = block?.type === 'text' ? block.text : ''
  return { isError: reply.isError === true, raw, json: JSON.parse(raw) }
}

async function openMcp(handle: Handle) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const server = createServer(handle, true)
  const client = new Client({ name: 'adapt2-108', version: '0.4.108' }, { versionNegotiation: { mode: 'legacy' } })
  await Promise.all([server.connect(b), client.connect(a)])
  cleanups.push(async () => {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
  })
  const call = async (
    name: string,
    args: Record<string, unknown> = {},
    opts: { timeout?: number; onprogress?: (ev: unknown) => void } = {},
  ) => parseToolReply(
    await client.callTool(
      { name, arguments: args },
      { timeout: opts.timeout ?? 20_000, ...(opts.onprogress ? { onprogress: opts.onprogress } : {}) },
    ) as CallToolResult,
  )
  return { client, call }
}

function childEnv(home: string): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'XDG_RUNTIME_DIR', 'NODE_OPTIONS', 'HB_LANG']
      .filter(key => process.env[key])
      .map(key => [key, process.env[key]!]),
  )
  return {
    ...base,
    DSH_HOME: home,
    HOME: platform() === 'win32' ? bundleDir : homedir(),
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
  }
}

function runDoctor(home: string, args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, reject) => {
    const child = spawn(process.execPath, [doctorBundle, ...args], {
      cwd: home,
      env: childEnv(home),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 20_000,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', s => { stdout += s })
    child.stderr.setEncoding('utf8').on('data', s => { stderr += s })
    child.once('error', reject)
    child.once('close', code => resolveRun({ code, stdout, stderr }))
  })
}

/**
 * 搭建带真实 createDesktopHost + JobStore + createDesktopAgent/liveDesktopAgent + 独立工作会话的宿主环境。
 * 支持精确控制 typertGateway.getPendingRemoteEvents() 与 hasLiveClient()（含 DSH 0.3 缺失态）。
 */
async function openWorkerHost(opts: {
  liveClientMode?: 'true' | 'false' | 'missing' | 'throw'
} = {}) {
  const mainId = 'adapt2-main-s1'
  const file = journal()
  const dir = dirname(file)
  const db = new JobStore(file)
  cleanups.push(() => { try { db.close() } catch { /* ignore */ } })

  const sessions = new Map<string, { id: string; header: Record<string, unknown> }>([
    [mainId, { id: mainId, header: { delegationDepth: 0, cwd: dir } }],
  ])
  const agentsMap = new Map<string, { session: { id: string; header: Record<string, unknown> }; status: 'idle' | 'running' }>([
    [mainId, { session: sessions.get(mainId)!, status: 'idle' }],
  ])

  let pendingEvents: unknown[] = []
  let liveClientMode = opts.liveClientMode ?? 'true'

  const typertGateway: Record<string, unknown> = {
    getPendingRemoteEvents: () => pendingEvents,
  }
  const updateLiveClient = (mode: 'true' | 'false' | 'missing' | 'throw') => {
    liveClientMode = mode
    if (mode === 'missing') {
      delete typertGateway.hasLiveClient
    } else if (mode === 'throw') {
      typertGateway.hasLiveClient = () => { throw new Error('gateway closing') }
    } else {
      typertGateway.hasLiveClient = () => liveClientMode === 'true'
    }
  }
  updateLiveClient(liveClientMode)

  const services: Record<string, unknown> = {
    connection: { allowsRemoteAuthorities: false },
    agents: {
      get: (id: unknown) => agentsMap.get(String(id)),
      list: () => [...agentsMap.values()],
      turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: null }),
      currentInitiator: () => undefined,
    },
    sessions: {
      get: (id: unknown) => sessions.get(String(id)),
    },
    llm: {
      listProviders: () => [{ id: 'smart-flash-live', name: '智能订阅' }],
    },
    smartFlashSubscriptions: {
      apiVersion: 1,
      project: () => ({ mode: 'auto', meters: {}, officialBalanceServesT3: false }),
      pick: () => {},
      owns: () => true,
    },
    typertGateway,
  }
  const ctx = {
    agents: services.agents,
    sessions: services.sessions,
    llm: services.llm,
    get: (name: string) => services[name],
    on: () => () => {},
    effect() {},
    logger: { warn() {} },
  } as unknown as Context

  // 用真实 createDesktopAgent + liveDesktopAgent 的 pendingInput / hasLiveClient / working 能力
  const probeAgent = createDesktopAgent(ctx, {
    admits: () => true,
    wrongRoute: 'not-live',
    verify: () => undefined,
    step: () => undefined,
    request: () => true,
    blockedMessage: 'blocked',
  })
  const liveProbe = liveDesktopAgent(ctx, () => undefined)

  const runGates = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>()
  let nextWorker = 0
  const createdWorkers: string[] = []
  const workerHost: WorkerHost = {
    async create(input) {
      const wid = `adapt2-worker-${++nextWorker}`
      createdWorkers.push(wid)
      const s = { id: wid, header: { delegationDepth: 0, cwd: input.cwd || dir, title: input.title } }
      sessions.set(wid, s)
      agentsMap.set(wid, { session: s, status: 'idle' })
      return wid
    },
    live: id => sessions.has(id),
    async load() {},
    async reopen() {},
    modeOf: () => 'workspace-write',
    setMode() {},
    cwdOf: () => dir,
    async userMessageIds() { return [] },
    async archive() {},
    titleOf: id => String(sessions.get(id)?.header?.title ?? ''),
  }

  const port: DesktopPort = {
    live: true,
    scope: 'live:',
    flashTotal: () => 5,
    workerHost: () => workerHost,
    route: async () => ({ simulation: false, mode: 'auto', protocol: 1, meters: {} }),
    snapshot: async () => ({ simulation: false, mode: 'auto', protocol: 1, meters: {} }),
    agent: {
      inspect: id => ({
        available: !runGates.has(id),
        busy: runGates.has(id),
        provider: 'smart-flash-live',
        model: 'flash-1214',
        ...(runGates.has(id) ? { reason: 'busy' } : {}),
      }),
      working: () => probeAgent.working?.(),
      pendingInput: id => liveProbe.pendingInput?.(id),
      hasLiveClient: () => liveProbe.hasLiveClient?.(),
      async run(sid, _text, signal, emit) {
        const ag = agentsMap.get(sid)
        if (ag) ag.status = 'running'
        const gate = Promise.withResolvers<string>()
        runGates.set(sid, gate)
        emit('progress', { phase: 'started' })
        const onAbort = () => gate.resolve('__ABORTED__')
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          const answer = await gate.promise
          if (signal.aborted || answer === '__ABORTED__') return { stopReason: 'cancelled', text: '' }
          return { stopReason: 'end_turn', text: answer }
        } finally {
          signal.removeEventListener('abort', onAbort)
          runGates.delete(sid)
          if (ag) ag.status = 'idle'
        }
      },
    },
  }

  // 预种一笔已完成主会话任务并写入记住本机授权
  const scope = port.scope + mainId
  const seeded = db.create(scope, 'seed-108', 'f'.repeat(64))
  db.start(scope, seeded.job.id, mainId)
  db.transition(scope, seeded.job.id, ['running'], 'completed', { result: 'seeded' })
  saveDevice(dir, mainId, true, { replace: true })

  let deviceLink!: ListenLocalOptions
  const host = createDesktopHost(ctx, port, db, Date.now, dir, {
    listenDevice: async options => {
      deviceLink = options
      return { disconnect() {}, async close() {} }
    },
  })
  cleanups.push(async () => {
    for (const gate of runGates.values()) gate.resolve('done')
    await host.close()
  })
  await host.restored
  expect(await deviceLink.onPair({ id: 'peer-rem', code: '' })).toBe(true)
  await host.control(mainId, { kind: 'parallel', enabled: true, max: 4 })

  const callRemembered: Handle = (cmd: Command) => deviceLink.handle('peer-rem', cmd)
  return {
    mainId,
    dir,
    db,
    host,
    sessions,
    agentsMap,
    createdWorkers,
    runGates,
    probeAgent,
    liveProbe,
    callRemembered,
    setPending: (events: unknown[]) => { pendingEvents = events },
    setLiveClient: updateLiveClient,
    releaseAll: () => { for (const gate of runGates.values()) gate.resolve('done') },
  }
}

// ---------------------------------------------------------------------------
// 1. 独立工作会话 waitingForUser 下钻 + 主会话隔离 + 严禁读正文
// ---------------------------------------------------------------------------
describe('1. 独立工作会话 waitingForUser 下钻（bridge_status / bridge_wait / diagnostics）', () => {
  it('工作会话等审批/提问时 bridge_status 与 bridge_wait 精准回报，主会话空闲与无关工作会话绝不被污染，且零读取正文', async () => {
    const h = await openWorkerHost({ liveClientMode: 'true' })
    const { call } = await openMcp(h.callRemembered)

    // 派发两笔独立工作会话任务（sessionId:"new"），主会话保持空闲
    const subA = await call('bridge_submit', { requestId: 'req-w-a', text: '工作任务 A', sessionId: 'new' })
    const subB = await call('bridge_submit', { requestId: 'req-w-b', text: '工作任务 B', sessionId: 'new' })
    expect(subA.isError).toBe(false)
    expect(subB.isError).toBe(false)
    const jobA = subA.json.id as string
    const jobB = subB.json.id as string

    await vi.waitFor(() => {
      expect(h.createdWorkers.length).toBe(2)
      expect(h.runGates.size).toBe(2)
    }, { timeout: 5_000 })

    const statusA0 = await call('bridge_status', { id: jobA })
    const statusB0 = await call('bridge_status', { id: jobB })
    const workerA = statusA0.json.sessionId as string
    const workerB = statusB0.json.sessionId as string
    expect(workerA).not.toBe(h.mainId)
    expect(workerB).not.toBe(h.mainId)
    expect(workerA).not.toBe(workerB)

    // 1a. 无弹窗时：status / wait / health 均不含 waitingForUser / waitingNoClient
    expect(statusA0.json).not.toHaveProperty('waitingForUser')
    expect(statusA0.json).not.toHaveProperty('waitingNoClient')
    const health0 = await call('bridge_health')
    expect(health0.json).toMatchObject({ canSendNow: true, dshBusy: true })
    expect(health0.json).not.toHaveProperty('waitingForUser')

    // 1b. workerA 挂起 approval/request（带敏感字段 getter 陷阱验证绝不读取正文）
    let secretReads = 0
    const approvalEv: Record<string, unknown> = { event: 'approval/request', agentId: workerA }
    Object.defineProperty(approvalEv, 'arguments', {
      enumerable: true,
      get() { secretReads++; throw new Error('must never read approval arguments') },
    })
    Object.defineProperty(approvalEv, 'prompt', {
      enumerable: true,
      get() { secretReads++; return 'SUPER_SECRET_PROMPT_BODY' },
    })
    h.setPending([approvalEv])

    // 主会话依然空闲且绝不被工作会话的弹窗污染！
    const healthWhileWorkerWaits = await call('bridge_health')
    expect(healthWhileWorkerWaits.json).toMatchObject({ canSendNow: true, dshBusy: true })
    expect(healthWhileWorkerWaits.json).not.toHaveProperty('waitingForUser')
    expect(healthWhileWorkerWaits.json).not.toHaveProperty('waitingNoClient')

    // jobA 单笔 bridge_status 精准回报 waitingForUser: 'approval'（有前端窗口 -> 无 waitingNoClient）
    const stA = await call('bridge_status', { id: jobA })
    expect(stA.isError).toBe(false)
    expect(stA.json).toMatchObject({
      id: jobA,
      state: 'running',
      waitingForUser: 'approval',
      activity: { kind: 'waiting', action: 'report' },
    })
    expect(stA.json).not.toHaveProperty('waitingNoClient')
    expect(stA.raw).not.toContain('SUPER_SECRET')

    // jobB 在另一工作会话正常运行（尽管全局 dshBusy === true），绝不误报 waitingForUser！
    const stB = await call('bridge_status', { id: jobB })
    expect(stB.json).toMatchObject({ id: jobB, state: 'running' })
    expect(stB.json).not.toHaveProperty('waitingForUser')
    expect(stB.json).not.toHaveProperty('waitingNoClient')

    // 批量 bridge_status：仅 jobA 携带 waitingForUser
    const batch = await call('bridge_status', { ids: [jobA, jobB] })
    expect(batch.json.items[0].value.waitingForUser).toBe('approval')
    expect(batch.json.items[1].value).not.toHaveProperty('waitingForUser')

    // 单笔 bridge_wait (terminal, timeoutMs: 0)：精简运行项保留 waitingForUser
    const waitSingle = await call('bridge_wait', { id: jobA, timeoutMs: 0 })
    expect(waitSingle.json.job).toEqual({ id: jobA, state: 'running', waitingForUser: 'approval' })

    // 单笔 bridge_wait (event, after: 0, timeoutMs: 0)：保留完整 job.waitingForUser 与 activity
    const waitEvent = await call('bridge_wait', { id: jobA, until: 'event', after: 0, timeoutMs: 0 })
    expect(waitEvent.json.job).toMatchObject({
      id: jobA,
      state: 'running',
      waitingForUser: 'approval',
      activity: { kind: 'waiting', action: 'report' },
    })

    // 多笔 bridge_wait (ids, until: 'any', timeoutMs: 0)：running[] 仅 jobA 带 waitingForUser
    const waitMany = await call('bridge_wait', { ids: [jobA, jobB], until: 'any', timeoutMs: 0 })
    expect(waitMany.json.running).toEqual([
      { id: jobA, state: 'running', waitingForUser: 'approval' },
      { id: jobB, state: 'running' },
    ])

    // 脱敏诊断 diagnosticReport：主会话 connection 无 waitingForUser，job 精准识别 waiting-human
    const diagA = diagnosticReport({ health: healthWhileWorkerWaits.json, job: stA.json })
    expect(diagA.connection).not.toHaveProperty('waitingForUser')
    expect(diagA.job?.waitingForUser).toBe('approval')
    expect(diagA.job).not.toHaveProperty('waitingNoClient')
    expect(diagA.stage).toBe('waiting-human')
    expect(diagA.breakpoint).toBe('job')
    expect(diagA.next.action).toBe('check-dsh')
    expect(DIAGNOSTIC_TEXTS).toContain(diagA.next.text)
    expect(diagA.next.text).toContain('批准或拒绝工具调用')
    expect(JSON.stringify(diagA)).not.toContain('SUPER_SECRET')

    // 1c. 工作会话的子智能体（parentSession === workerA）等提问 -> 准确命中 workerA 且仍不污染主会话与 workerB
    const workerSub = 'adapt2-worker-a-subagent'
    h.sessions.set(workerSub, { id: workerSub, header: { parentSession: workerA, origin: 'subagent', delegationDepth: 1 } })
    h.setPending([{ event: 'user-questions/request', agentId: workerSub }])

    expect((await call('bridge_status', { id: jobA })).json).toMatchObject({ waitingForUser: 'question' })
    expect((await call('bridge_wait', { id: jobA, timeoutMs: 0 })).json.job).toEqual({
      id: jobA, state: 'running', waitingForUser: 'question',
    })
    expect((await call('bridge_status', { id: jobB })).json).not.toHaveProperty('waitingForUser')
    expect((await call('bridge_health')).json).not.toHaveProperty('waitingForUser')

    // 1d. 其他未知交互弹窗 -> waitingForUser: 'other'
    h.setPending([{ event: 'custom/confirm-action', agentId: workerA }])
    expect((await call('bridge_status', { id: jobA })).json).toMatchObject({ waitingForUser: 'other' })
    expect(secretReads).toBe(0)

    // 释放所有任务后终态不再携带 waitingForUser
    h.releaseAll()
    await vi.waitFor(async () => {
      const done = await call('bridge_status', { id: jobA })
      expect(done.json.state).toBe('completed')
      expect(done.json).not.toHaveProperty('waitingForUser')
    }, { timeout: 5_000 })
  })
})

// ---------------------------------------------------------------------------
// 2. hasLiveClient() === false 无窗盲等提示 + DSH 0.3 平滑省略 + doctor.mjs 结构化并行判定
// ---------------------------------------------------------------------------
describe('2. hasLiveClient() 无窗盲等提示、DSH 0.3 兼容与 doctor.mjs 结构化判定', () => {
  it('hasLiveClient() === false 时在 status / wait / progress / health / diagnostics 明确标出「等待确认（当前无前端窗口）」，DSH 0.3 缺失或抛错平滑省略', async () => {
    const h = await openWorkerHost({ liveClientMode: 'false' })
    const { call } = await openMcp(h.callRemembered)

    const sub = await call('bridge_submit', { requestId: 'req-noclient-1', text: '无窗盲等任务', sessionId: 'new' })
    const jobId = sub.json.id as string
    await vi.waitFor(() => expect(h.runGates.size).toBe(1), { timeout: 5_000 })
    const workerId = (await call('bridge_status', { id: jobId })).json.sessionId as string

    h.setPending([{ event: 'approval/request', agentId: workerId }])

    // 2a. hasLiveClient() === false -> status & wait & diagnostics 全部标明无前端窗口
    const stNoWin = await call('bridge_status', { id: jobId })
    expect(stNoWin.json).toMatchObject({
      id: jobId,
      state: 'running',
      waitingForUser: 'approval',
      waitingNoClient: true,
      activity: { kind: 'waiting', action: 'report' },
    })
    expect(stNoWin.json.activity.message).toContain('等待确认（当前无前端窗口）')

    const waitSingle = await call('bridge_wait', { id: jobId, timeoutMs: 0 })
    expect(waitSingle.json.job).toEqual({
      id: jobId,
      state: 'running',
      waitingForUser: 'approval',
      waitingNoClient: true,
    })

    const waitMany = await call('bridge_wait', { ids: [jobId], until: 'any', timeoutMs: 0 })
    expect(waitMany.json.running).toEqual([
      { id: jobId, state: 'running', waitingForUser: 'approval', waitingNoClient: true },
    ])

    const diag = diagnosticReport({ job: stNoWin.json })
    expect(diag.job).toMatchObject({ waitingForUser: 'approval', waitingNoClient: true })
    expect(diag.stage).toBe('waiting-human')
    expect(diag.next.action).toBe('check-dsh')
    expect(diag.next.text).toContain('等待确认（当前无前端窗口）')
    expect(DIAGNOSTIC_TEXTS).toContain(diag.next.text)
    expect(localizeCliText(diag.next.text, 'en')).not.toMatch(CJK_RE)

    // 2b. DSH 0.3（无 hasLiveClient 方法）或抛错时：平滑省略 waitingNoClient，保留 waitingForUser 且零报错
    for (const mode of ['missing', 'throw', 'true'] as const) {
      h.setLiveClient(mode)
      expect(h.probeAgent.hasLiveClient?.()).toBe(mode === 'true' ? true : undefined)
      const st = await call('bridge_status', { id: jobId })
      expect(st.json.waitingForUser, mode).toBe('approval')
      expect(st.json, mode).not.toHaveProperty('waitingNoClient')
      expect(st.json.activity.message, mode).not.toContain('当前无前端窗口')
      const w = await call('bridge_wait', { id: jobId, timeoutMs: 0 })
      expect(w.json.job, mode).toEqual({ id: jobId, state: 'running', waitingForUser: 'approval' })
    }

    h.releaseAll()
  })

  it('bridge_wait 多轮进度通知准确透传等审批与「等待确认（当前无前端窗口）」提示', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-27T07:00:00.000Z'))
    const snapshots = [
      { job: { id: 'jw-1', state: 'running', waitingForUser: 'approval' }, events: [], cursor: 1 },
      { job: { id: 'jw-1', state: 'running', waitingForUser: 'question', waitingNoClient: true }, events: [], cursor: 1 },
      { job: { id: 'jw-1', state: 'completed', result: 'ok' }, events: [], cursor: 2 },
    ]
    let idx = 0
    const { call } = await openMcp(async cmd => {
      const wait = cmd.kind === 'wait' ? (cmd.timeoutMs ?? 15_000) : 0
      const snap = snapshots[Math.min(idx++, snapshots.length - 1)]!
      if (snap.job.state !== 'completed') await new Promise(r => setTimeout(r, wait))
      return structuredClone(snap)
    })
    const progress: Array<{ message?: string }> = []
    const req = call('bridge_wait', { id: 'jw-1', timeoutMs: 60_000 }, {
      timeout: 120_000,
      onprogress: ev => { progress.push(ev as { message?: string }) },
    })
    await vi.advanceTimersByTimeAsync(40_000)
    const res = await req
    expect(res.isError).toBe(false)
    expect(progress.map(p => p.message)).toEqual([
      '任务还没结束，已等 15 秒（等用户审批）',
      '任务还没结束，已等 30 秒（等待确认（当前无前端窗口））',
    ])
  })

  it('health-report / diagnostics / doctor.mjs 完整支持无前端窗口提示与结构化并行能力判断（无脆弱整句中文相等）', async () => {
    // 静态核查：scripts/doctor.mjs 已移除脆弱的 baseNext === waitingParallelText / reviewParallelText / suggested === NEXT.mainBusyParallel 判断
    const doctorSrc = readFileSync(join(ROOT, 'scripts', 'doctor.mjs'), 'utf8')
    expect(doctorSrc).toContain('supportsNewWork')
    expect(doctorSrc).not.toContain('baseNext === waitingParallelText')
    expect(doctorSrc).not.toContain('baseNext === reviewParallelText')
    expect(doctorSrc).not.toContain('suggested === NEXT.mainBusyParallel')

    // supportsNewWork 结构化判断单测
    expect(supportsNewWork({ enabled: true, max: 4, running: 0, queued: 0 })).toBe(true)
    expect(supportsNewWork({ enabled: false, max: 4, running: 0, queued: 0 })).toBe(false)
    expect(supportsNewWork({ enabled: true, max: 0, running: 0, queued: 0 })).toBe(false)
    expect(supportsNewWork(undefined)).toBe(false)

    // health-report diagnose & createDesktopHealth: waitingNoClient=true
    const loadedHost: HostEvidence = { status: 'loaded', version: '0.4.108', flashAvailable: true }
    const baseBusy = {
      simulation: false, subscriptionOnly: true, mode: 'subscription', target: 'desktop', ready: true, write: true,
      flashAvailable: true, bridgeVersion: '0.4.108', canSendNow: false, sessionState: 'busy',
    }
    for (const [kind, needle] of [
      ['approval', '批准或拒绝工具调用'],
      ['question', '回答问题'],
      ['other', '待用户确认的弹窗'],
    ] as const) {
      const d = diagnose({ host: loadedHost, probe: { ok: true, reply: { ...baseBusy, waitingForUser: kind, waitingNoClient: true } } })
      expect(d.next, kind).toContain('等待确认（当前无前端窗口）')
      expect(d.next, kind).toContain(needle)
      expect(localizeCliText(d.next, 'en'), kind).not.toMatch(CJK_RE)

      const dPar = diagnose({
        host: loadedHost,
        rememberedMode: true,
        probe: {
          ok: true,
          reply: { ...baseBusy, waitingForUser: kind, waitingNoClient: true, parallel: { enabled: true, max: 4, running: 0, queued: 0 } },
        },
      })
      expect(dPar.next, `par-${kind}`).toContain('等待确认（当前无前端窗口）')
      expect(dPar.next, `par-${kind}`).toContain(needle)
      expect(dPar.next, `par-${kind}`).toContain('sessionId:"new"')
      expect(localizeCliText(dPar.next, 'en'), `par-${kind}`).not.toMatch(CJK_RE)
    }

    // 仅有 waitingNoClient: true 但无 waitingForUser 时必须忽略（防伪造）
    const hSpurious = createDesktopHealth(
      { handle: async () => ({ ...baseBusy, waitingNoClient: true }) },
      { home: () => tmpdir() },
    )
    const spuriousOut = await hSpurious()
    expect(spuriousOut).not.toHaveProperty('waitingForUser')
    expect(spuriousOut).not.toHaveProperty('waitingNoClient')

    // 真实 doctor.mjs 子进程验证：工作会话 --status 无前端窗口 + 主会话 --remembered 并行无前端窗口（中英文）
    const home = mkdtempSync(join(tmpdir(), 'hb-w108-doc-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }))
    const bridgeDir = join(home, ...BRIDGE_ACTIVATION.slice(0, -1))
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(home, ...BRIDGE_ACTIVATION),
      JSON.stringify({ bridgeVersion: '0.4.108', flashAvailable: true, capabilities: [], pid: process.pid, at: Date.now(), phase: 'ready' }),
      'utf8',
    )
    const grant = enrollDevice(bridgeDir, 'w108-doc-sess', true)
    const port = await listenLocal({
      name: devicePipe(grant),
      deviceKey: grant.key,
      onPair: async () => true,
      async handle(_peer, body) {
        const cmd = body as { kind: string; id?: string }
        if (cmd.kind === 'health') {
          return {
            ...baseBusy,
            waitingForUser: 'approval',
            waitingNoClient: true,
            parallel: { enabled: true, max: 4, running: 1, queued: 0 },
          }
        }
        if (cmd.kind === 'status' && cmd.id === 'job-worker-wait-1') {
          return {
            simulation: false,
            id: 'job-worker-wait-1',
            requestId: 'req-w108',
            state: 'running',
            startedAt: T0,
            updatedAt: T0 + 2_000,
            waitingForUser: 'approval',
            waitingNoClient: true,
            activity: { kind: 'waiting', action: 'report', message: '等待确认（当前无前端窗口）' },
            trace: { id: 'job-worker-wait-1', state: 'running', steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 100 }] },
          }
        }
        if (cmd.kind === 'route') return { simulation: false, mode: 'auto', protocol: 1, meters: {} }
        throw Error('UNEXPECTED')
      },
    })
    cleanups.push(() => port.close())

    const zhHealth = await runDoctor(home, ['--remembered', '--json'])
    expect(zhHealth.code, zhHealth.stderr).toBe(0)
    const zhReport = JSON.parse(zhHealth.stdout)
    expect(zhReport).toMatchObject({
      state: 'session_busy',
      waitingForUser: 'approval',
      waitingNoClient: true,
      diagnostics: { stage: 'waiting-human', connection: { waitingForUser: 'approval', waitingNoClient: true } },
    })
    expect(zhReport.summary).toContain('等待确认（当前无前端窗口）')
    expect(zhReport.next).toContain('等待确认（当前无前端窗口）')
    expect(zhReport.next).toContain('sessionId:"new"')

    const enHealth = await runDoctor(home, ['--remembered', '--json', '--lang', 'en'])
    expect(enHealth.code, enHealth.stderr).toBe(0)
    expect(enHealth.stdout).not.toMatch(CJK_RE)
    expect(JSON.parse(enHealth.stdout).next).toContain('no live UI window')

    const zhStatus = await runDoctor(home, ['--remembered', '--status', 'job-worker-wait-1', '--json'])
    expect(zhStatus.code, zhStatus.stderr).toBe(0)
    const stReport = JSON.parse(zhStatus.stdout)
    expect(stReport.state).toBe('waiting')
    expect(stReport.summary).toContain('等待确认（当前无前端窗口）')
    expect(stReport.diagnostics.job).toMatchObject({ waitingForUser: 'approval', waitingNoClient: true })
    expect(stReport.diagnostics.stage).toBe('waiting-human')

    const enStatus = await runDoctor(home, ['--remembered', '--status', 'job-worker-wait-1', '--json', '--lang', 'en'])
    expect(enStatus.code, enStatus.stderr).toBe(0)
    expect(enStatus.stdout).not.toMatch(CJK_RE)

    // NEXT 全部文案均保持英译无残留汉字
    for (const [key, value] of Object.entries(NEXT)) {
      expect(localizeCliText(value, 'en'), `NEXT.${key}`).not.toMatch(CJK_RE)
    }
  })
})
