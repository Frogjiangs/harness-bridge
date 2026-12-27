/**
 * S06 · 0.2.19 并行派发的攻击夹具。真实 DSH 运行时（tests/r6/agent/live-fixture.ts）+ 真实 live 宿主
 * （installLiveDesktop → createDesktopHost → Runner）+ 真实 SQLite 账本文件 + 真实命名管道（记住本机 / 临时配对）。
 * 不碰日用 DSH、不联网：管道名带随机后缀，DSH_HOME 指向临时目录。
 *
 * 契约依据：concurrency contract contract
 * 与实现相关的名字都集中在 C 和本文件的几个访问函数里；实现落盘后只改这里。
 *
 * 每笔任务的文本带标签 ⟦s06:<tag>⟧。两条订阅线路的脚本按「最后一条用户消息里的标签」选行为，
 * 所以不必预先知道工作会话编号；每次真正过了请求头一步（= 会到达线路）的发送都记进 sends，
 * 带标签、会话、时间、该会话此刻的权限模式与工作目录、主会话此刻的权限模式。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import * as liveDesktopModule from '../../../../src/live-desktop.ts'
import * as localLinkModule from '../../../../src/local-link.ts'
import type { LocalConnection } from '../../../../src/local-link.ts'
import * as rememberedClientModule from '../../../../src/remembered-client.ts'
import * as rememberedDeviceModule from '../../../../src/remembered-device.ts'
import * as storeModule from '../../../../src/store.ts'

// S06_SRC 可指向另一份 src（如 contract
const SRC = process.env.S06_SRC
const from = async <T>(name: string, fallback: T): Promise<T> => SRC ? await import(/* @vite-ignore */ `${SRC}/${name}`) as T : fallback
const { installLiveDesktop } = await from('live-desktop.ts', liveDesktopModule)
const { connectLocal } = await from('local-link.ts', localLinkModule)
export const { RememberedClient } = await from('remembered-client.ts', rememberedClientModule)
const { enrollDevice, forgetDevice, loadDevice } = await from('remembered-device.ts', rememberedDeviceModule)
export const { JobStore } = await from('store.ts', storeModule)
type JobStore = InstanceType<typeof JobStore>
type RememberedClient = InstanceType<typeof RememberedClient>
import { openLiveHost, type LiveHost, type WireAdapter } from '../../agent/live-fixture.ts'

/** 契约里的名字。实现若改名，只改这里。 */
export const C = {
  NEW: 'new',
  QUEUE: 16,
  MAX: 8,
  DEFAULT_MAX: 4,
  IDLE_MS: 1_800_000,
  codes: {
    off: 'PARALLEL_OFF', unavailable: 'WORKER_UNAVAILABLE', bound: 'BOUND_SESSION_ONLY', busy: 'SESSION_BUSY',
    elsewhere: 'REQUEST_USED_ELSEWHERE', full: 'QUEUE_FULL', owner: 'OWNER_JOINED', notSent: 'NOT_SENT',
    reconcile: 'SESSION_MUST_RECONCILE', notAllowed: 'ACTION_NOT_ALLOWED',
  },
  /** 面板动作（CONTRACT §5）。 */
  parallel: (enabled: boolean, max: number) => ({ kind: 'parallel', enabled, max }),
} as const

export const MODE_RANK: Record<string, number> = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
export const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'uncertain'])
export type Mode = 'read-only' | 'workspace-write' | 'danger-full-access'

export type Sent = {
  tag?: string; sessionId: string; at: number; purpose?: string; route: string
  mode?: string; mainMode?: string; cwd?: string; step: number
}
export type Behavior = (options: GenerateOptions, sent: Sent) => AsyncIterable<StreamChunk>
type Receipt = { id: string; requestId?: string; sessionId?: string; state: string; result?: string; error?: string; lastSeq?: number }

export const tag = (t: string) => `⟦s06:${t}⟧`
/** 每个标签一个可辨认的用量，用来查「用量只记在自己名下」。 */
export function usageOf(t: string) {
  let h = 7
  for (const ch of t) h = (h * 31 + ch.codePointAt(0)!) % 9973
  return { inputTokens: 1000 + h, outputTokens: 10 + (h % 89) }
}

function untilAborted(signal: AbortSignal | undefined) {
  return new Promise<void>(resolve => {
    if (signal === undefined) return
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

/** 行为：立即答复（带本标签的答案与用量）。 */
export const ok = (t: string): Behavior => async function* () {
  const text = `答复 ${t}`
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: usageOf(t) }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
/** 行为：先吐一段，再等 gate（或被取消）后答复。 */
export const hold = (t: string, gate: Promise<unknown>): Behavior => async function* (options) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: '进行中' }
  await Promise.race([gate, untilAborted(options.signal)])
  options.signal?.throwIfAborted()
  const text = `答复 ${t}`
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: '进行中' + text } }
  yield { type: 'usage', usage: usageOf(t) }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
/** 行为：线路报错（已发出后失败）。 */
export const boom = (t: string, gate?: Promise<unknown>): Behavior => async function* (options) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: '半句' }
  if (gate) await Promise.race([gate, untilAborted(options.signal)])
  options.signal?.throwIfAborted()
  yield { type: 'usage', usage: usageOf(t) }
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UPSTREAM_500', message: `s06 ${t} upstream failed` } } } as StreamChunk
}
/** 行为：调一个不存在的工具，DSH 自己接着发下一步（同一轮、无新用户消息）；每步等 stepMs 毫秒。 */
export const loop = (t: string, stepMs = 40): Behavior => async function* (options) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: `步骤 ${t}` }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: `步骤 ${t}` } }
  await Promise.race([new Promise(r => setTimeout(r, stepMs)), untilAborted(options.signal)])
  options.signal?.throwIfAborted()
  const call = { type: 'tool-call', id: `call-${Math.random().toString(36).slice(2, 8)}`, name: 'no_such_tool', arguments: '{}' }
  yield { type: 'block-start', index: 1, blockType: 'tool-call' } as StreamChunk
  yield { type: 'block-end', index: 1, block: call } as unknown as StreamChunk
  yield { type: 'usage', usage: usageOf(t) }
  yield { type: 'finish', reason: { kind: 'tool-calls' } } as StreamChunk
}

/**
 * 行为：一笔有 n 次模型请求的长任务（前 n-1 次调不存在的工具，DSH 自己接着发下一步；第 n 次给答复），每次请求持续 stepMs。
 * count 返回这一笔到目前为止发出的次数（含本次），由夹具的 sendsOf 提供。
 */
export const steps = (t: string, n: number, stepMs: number, count: () => number): Behavior => async function* (options, sent) {
  if (count() < n) {
    yield* loop(t, stepMs)(options, sent)
    return
  }
  await Promise.race([new Promise(r => setTimeout(r, stepMs)), untilAborted(options.signal)])
  options.signal?.throwIfAborted()
  yield* ok(t)(options, sent)
}

function lastUserTag(options: GenerateOptions): string | undefined {
  const messages = (options as { messages?: Array<{ role?: string }> }).messages ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== 'user') continue
    return /⟦s06:([^⟧]+)⟧/.exec(JSON.stringify(messages[i]))?.[1]
  }
  return undefined
}

export type BridgeOptions = {
  /** 记住本机（默认 true）；false 走临时配对（需调用 pairTemporary）。 */
  remember?: boolean
  /** 记住本机连接是否允许发送（默认 true）。 */
  write?: boolean
  /** DSH 部署的沙箱模式；false 表示不挂沙箱策略（主会话权限读不准）。 */
  sandbox?: false | Mode
  /** 主会话自己的模式（setSandboxMode）。 */
  mainMode?: Mode
  /** 开始时设置面板开关；省略用默认（契约：默认开、上限 4）。 */
  parallel?: { enabled: boolean; max: number }
  /**
   * Smart Flash 视图里的线路（裁定 6：宿主把启用的订阅线路当前上限相加，不含按量付费）。
   * 省略 = 一条启用的 go 订阅线路、上限 9（主会话加 8 个工作会话都有名额）；null = 视图里没有线路信息（读不到）。
   */
  flashLines?: FlashLine[] | null
  /** Smart Flash 实际的名额：按每次模型请求借还、先来先得（裁定 1）。省略 = flashLines 里启用的订阅线路合计；两者都没有 = 不限。 */
  capacity?: number
  /** 简写：一条启用的订阅线路（go），上限与名额都是 flashTotal。 */
  flashTotal?: number
  /** 宿主时钟。 */
  now?: () => number
}

/**
 * 真实宿主 + 账本 + 客户端。所有对外动作都走 T3 一侧的真实连接（RememberedClient 或临时配对的 LocalConnection）。
 */
export async function openBridge(options: BridgeOptions = {}) {
  const host: LiveHost = await openLiveHost({ panel: true, sandbox: options.sandbox ?? 'workspace-write' })
  const suffix = Math.random().toString(36).slice(2, 8)
  const main = `s06-main-${suffix}`
  const dir = mkdtempSync(join(tmpdir(), 'hb-s06-'))
  const file = join(dir, 'live.sqlite')
  const behaviors = new Map<string, Behavior>()
  const sends: Sent[] = []
  let step = 0
  let lines: FlashLine[] | undefined = options.flashLines === null ? undefined : options.flashLines
    ?? (options.flashTotal === undefined ? DEFAULT_LINES : [{ route: 'go', limit: options.flashTotal, enabled: options.flashTotal > 0 }])
  let capacity: number | undefined = options.capacity ?? (lines === undefined ? undefined : subscriptionTotal(lines))
  /** 用户自己的会话（不经桥）里发出的请求。 */
  const ownSessions = new Set<string>()

  const sessionOf = (id: string) => (host.ctx.get('sessions') as unknown as { get(id: unknown): unknown } | undefined)?.get(SessionId(id))
  const modeOf = (id: string): string | undefined => {
    try {
      const policy = host.ctx.get('sandboxPolicy') as unknown as { resolve(r: { session: unknown }): { mode?: string } } | undefined
      const session = sessionOf(id)
      return session === undefined ? undefined : policy?.resolve({ session }).mode
    } catch { return undefined }
  }
  const cwdOf = (id: string): string | undefined => {
    const session = sessionOf(id) as { header?: { cwd?: unknown }; cwd?: unknown } | undefined
    const cwd = session?.header?.cwd ?? session?.cwd
    return typeof cwd === 'string' ? cwd : undefined
  }

  function route(adapter: WireAdapter, name: string) {
    const scripts = adapter.scripts
    const original = scripts.get.bind(scripts)
    scripts.get = (key: string) => {
      const own = original(key)
      if (own !== undefined && own.length > 0) return own
      return [(options: GenerateOptions) => {
        const sessionId = String(options.sessionId)
        const t = lastUserTag(options)
        const sent: Sent = {
          tag: t, sessionId, at: Date.now(), route: name, step: ++step,
          ...options.purpose === undefined ? {} : { purpose: String(options.purpose) },
          mode: modeOf(sessionId), mainMode: modeOf(main), cwd: cwdOf(sessionId),
        }
        sends.push(sent)
        const behavior = t === undefined ? undefined : behaviors.get(t)
        return (behavior ?? ok(t ?? 'untagged'))(options, sent)
      }]
    }
  }
  route(host.go, 'go')
  route(host.ollama, 'ollama')

  // Smart Flash 的名额（裁定 1）：每次模型请求借一个、请求结束就还；排队先来先得。每拍最多放行一个，
  // 放行后 acquire 在同一个微任务里登记租约，下一拍就数得到，不会多放。取消的等待者让出位置。
  const held = () => host.knobs.leases.filter(lease => lease.state === 'pending').length
  const waiting: Array<{ sessionId: string; since: number; resolve: () => void; reject: (e: unknown) => void; signal: AbortSignal }> = []
  /** 每次放行：哪个会话、何时开始等、何时轮到。 */
  const slotLog: Array<{ sessionId: string; since: number; at: number }> = []
  let ticking: ReturnType<typeof setTimeout> | undefined
  const tick = () => {
    ticking = undefined
    for (let i = waiting.length - 1; i >= 0; i--) {
      if (!waiting[i]!.signal.aborted) continue
      const [gone] = waiting.splice(i, 1)
      gone!.reject(gone!.signal.reason)
    }
    if (waiting.length > 0 && (capacity === undefined || held() < capacity)) {
      const next = waiting.shift()!
      slotLog.push({ sessionId: next.sessionId, since: next.since, at: Date.now() })
      next.resolve()
    }
    if (waiting.length > 0) ticking = setTimeout(tick, 2)
  }
  host.knobs.slot = (sessionId, signal) => new Promise<void>((resolve, reject) => {
    waiting.push({ sessionId, since: Date.now(), resolve, reject, signal })
    ticking ??= setTimeout(tick, 0)
  })
  enrichView(host, () => lines, held)

  await host.open(main)
  if (options.mainMode !== undefined) host.setSandboxMode(main, options.mainMode)
  // 真实 DSH 用 sessionController.resolveAgent 按编号重新打开一个已卸出内存的会话；夹具没有这个服务，补一个：
  // 已加载就直接给；否则按原编号重新建（同一工作目录、Flash 1214）。重新打开的会话权限是部署默认，宿主必须再核对。
  if (host.ctx.get('sessionController') === undefined) {
    const reopened: string[] = []
    await host.ctx.plugin({
      name: `s06-session-controller-${suffix}`,
      inject: ['agents'],
      apply(ctx: Context) {
        ctx.provide('sessionController' as never, {
          reopened,
          async resolveAgent(id: unknown) {
            const agents = ctx.get('agents') as unknown as { get(id: unknown): { agent?: unknown } | undefined }
            const live = agents.get(id)
            if (live !== undefined) return { agent: (live as { agent?: unknown }).agent ?? live }
            reopened.push(String(id))
            const agent = await host.open(String(id))
            return { agent }
          },
        } as never)
      },
    })
  }
  // DSH 里新建的每个会话（主会话之后）：桥建的工作会话必然经过 agents.create。
  const created: string[] = []
  /** 建会话前后的崩溃点钩子：phase='before' 在调用 DSH 之前，'after' 在 DSH 返回之后。 */
  let onCreate: ((phase: 'before' | 'after', sessionId: string) => void) | undefined
  {
    const original = Symbol.for('cordis.original')
    const proxy = host.ctx.get('agents') as unknown as Record<PropertyKey, unknown>
    const agents = (proxy[original] ?? proxy) as { create(o: { sessionId?: unknown }): Promise<unknown> }
    const create = agents.create
    agents.create = async function (this: unknown, o: { sessionId?: unknown }) {
      const id = String(o?.sessionId ?? '')
      onCreate?.('before', id)
      const out = await create.call(this, o)
      // 未指定编号时 DSH 自己起名：从返回的句柄里取。
      const got = id || String((out as { agent?: { session?: { id?: unknown } } })?.agent?.session?.id ?? '')
      created.push(got)
      onCreate?.('after', got)
      return out
    } as typeof agents.create
  }
  if (options.remember !== false) enrollDevice(dir, main, options.write ?? true)

  let db = new JobStore(file)
  let fiber: Fiber | undefined
  let installed: ReturnType<typeof installLiveDesktop> | undefined
  let dead = false

  async function install() {
    dead = false
    await (fiber = host.ctx.plugin({
      name: `harness-bridge-live(s06-${suffix})`,
      inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
      apply(ctx: Context) { installed = installLiveDesktop(ctx, db, options.now ?? Date.now, dir) },
    }))
    if (installed === undefined) throw new Error('live desktop did not install')
    await installed.restored
  }
  await install()

  let client = options.remember === false ? undefined : new RememberedClient(dir)
  let link: LocalConnection | undefined

  const bridge = {
    host, main, dir, file, sends, behaviors, ownSessions,
    /** 主会话之后 DSH 里新建的会话，去掉用户自己开的 = 桥建的工作会话（含没发出过请求的）。 */
    created() { return [...new Set(created)].filter(id => !ownSessions.has(id)) },
    setOnCreate(hook: typeof onCreate) { onCreate = hook },
    get db() { return db },
    get installed() { return installed! },
    modeOf, cwdOf,
    slotLog,
    /** 改 Smart Flash 视图里的线路与实际名额（名额省略 = 线路里启用的订阅合计）。 */
    setFlash(next: { lines?: FlashLine[]; capacity?: number }) {
      lines = next.lines
      capacity = next.capacity ?? (next.lines === undefined ? undefined : subscriptionTotal(next.lines))
      enrichView(host, () => lines, held)
    },
    on(t: string, behavior: Behavior) { behaviors.set(t, behavior) },
    /** 某个标签真正发出的步骤。 */
    sendsOf(t: string) { return sends.filter(send => send.tag === t) },
    /** 发往主会话以外、也不是用户自己会话的发送所在的会话 = 桥建的工作会话。 */
    workerSessions() { return [...new Set(sends.map(send => send.sessionId))].filter(id => id !== main && !ownSessions.has(id)) },
    /** T3 一侧的一次调用（记住本机或临时配对）。 */
    async call(command: Record<string, unknown>, deadlineMs = 8000): Promise<any> {
      if (link) return link.request(command, deadlineMs)
      if (!client) throw new Error('no client: pairTemporary() first')
      return client.handle(command as never)
    },
    /** 调用；被拒时返回 { rejected: 码 }（回执自己的 error 字段不算被拒）。 */
    async attempt(command: Record<string, unknown>): Promise<any> {
      try { return await bridge.call(command) } catch (error) {
        return { rejected: codeOf(error), message: (error as Error)?.message }
      }
    },
    submit(requestId: string, t: string, sessionId?: string, text?: string) {
      return bridge.call({ kind: 'submit', requestId, text: text ?? `做 ${tag(t)}`, ...sessionId === undefined ? {} : { sessionId } }) as Promise<Receipt>
    },
    status(id: string) { return bridge.call({ kind: 'status', id }) as Promise<Receipt> },
    list(limit = 50) { return bridge.call({ kind: 'list', limit }) as Promise<Receipt[]> },
    events(id: string, after = 0) { return bridge.call({ kind: 'events', id, after, limit: 100 }) as Promise<any> },
    health() { return bridge.call({ kind: 'health' }) as Promise<any> },
    cancel(id: string) { return bridge.call({ kind: 'cancel', id }) as Promise<Receipt> },
    /** 面板（只有本机主人能做）。 */
    control(input: Record<string, unknown>) { return installed!.control(main, input) as Promise<any> },
    setParallel(enabled: boolean, max: number) { return bridge.control(C.parallel(enabled, max)) },
    /** 账本里直接读（另开只读连接，不经宿主）。 */
    journal() {
      const reader = new JobStore(file, { busyTimeoutMs: 50 })
      try { return reader.list(`live:${main}`, 1000) } finally { reader.close() }
    },
    /** 等到这些任务都结束（读账本，不经连接，避免等待本身改变时序）。 */
    async settle(ids: string[], timeoutMs = 15_000) {
      const end = Date.now() + timeoutMs
      for (;;) {
        const rows = new Map(bridge.journal().map(job => [job.id, job]))
        if (ids.every(id => TERMINAL.has(rows.get(id)?.state ?? ''))) return ids.map(id => rows.get(id)!)
        if (Date.now() > end) return ids.map(id => rows.get(id))
        await new Promise(r => setTimeout(r, 20))
      }
    },
    /** 临时配对（不记住本机）。allowSend 决定能否发送。 */
    async pairTemporary(allowSend = true) {
      const enabled = await installed!.control(main, { kind: 'enable', alias: `s06-temp-${suffix}` })
      const connecting = connectLocal({ name: enabled.alias, onCode: () => {}, timeoutMs: 4000 })
      void connecting.catch(() => {})
      let pairing: string | undefined
      for (let i = 0; i < 200 && pairing === undefined; i++) {
        pairing = (await installed!.control(main, { kind: 'read' })).pending?.id
        if (pairing === undefined) await new Promise(r => setTimeout(r, 10))
      }
      await installed!.control(main, { kind: 'pair', id: pairing, accept: true, allowSend })
      link = await connecting
      client = undefined
    },
    /** 撤掉记住本机（用户在面板里撤权的效果：授权文件被撤回）。 */
    revokeDevice() {
      const device = loadDevice(dir)
      if (device) forgetDevice(dir, device)
    },
    /** 用户在 DSH 里自己开一个会话（不经桥）。 */
    async openOwn(id: string) { ownSessions.add(id); return host.open(id) },
    /** 正常关掉宿主再装回（同一账本文件、同一授权目录）。 */
    async restart() {
      await fiber?.dispose()
      try { db.close() } catch { /* 已被崩溃关掉 */ }
      db = new JobStore(file)
      await install()
      if (client) { client.close(); client = new RememberedClient(dir) }
    },
    /**
     * 让桥「当场消失」：同步关掉账本连接，此后旧宿主的任何写入都失败、也就无法在 start 之后发送；
     * 已提交的就是崩溃前的全部状态。随后关掉旧宿主的管道（它的收尾写入同样失败），再在同一文件上起新宿主。
     * DSH 里已在途的那一轮不会因此在测试里消失——由各用例自己用闸门控制它不再继续。
     */
    crashNow() {
      if (dead) return
      dead = true
      try { db.close() } catch { /* 已关 */ }
    },
    get dead() { return dead },
    async restartAfterCrash() {
      bridge.crashNow()
      await fiber?.dispose().catch(() => {})
      db = new JobStore(file)
      await install()
      if (client) { client.close(); client = new RememberedClient(dir) }
    },
    async close() {
      link?.close()
      client?.close()
      try { await fiber?.dispose() } catch { /* 崩溃后收尾 */ }
      try { db.close() } catch { /* 已关 */ }
      await host.close().catch(() => {})
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    },
  }
  if (options.parallel !== undefined) await bridge.setParallel(options.parallel.enabled, options.parallel.max)
  return bridge
}
export type Bridge = Awaited<ReturnType<typeof openBridge>>

/** Smart Flash 视图里的一条线路。route 为 official 的默认按量付费。 */
export type FlashLine = { route: 'go' | 'ollama' | 'official'; limit: number; enabled: boolean; billing?: 'subscription' | 'payg' | 'unknown' }
/** 默认线路：名额足够主会话加 8 个工作会话同时发，免得「读不到按 1」把用例都压成串行。 */
export const DEFAULT_LINES: FlashLine[] = [{ route: 'go', limit: 9, enabled: true }]
const billingOf = (line: FlashLine) => line.billing ?? (line.route === 'official' ? 'payg' : 'subscription')
/** 裁定 6 的总并发：启用的订阅线路当前上限相加，不含按量付费、不含停用的。 */
export const subscriptionTotal = (lines: FlashLine[]) =>
  lines.filter(line => line.enabled && billingOf(line) === 'subscription').reduce((sum, line) => sum + line.limit, 0)

const enriched = new WeakSet<object>()
/**
 * 按 Smart Flash 的 LiveView 形状（dsh-smart-flash/subscription/contracts.ts）给夹具的视图补上线路信息：
 * endpointPlan（groups / endpoints）、endpoints 状态、groups 状态、channels（billing / enabled / limit）、capacity。
 * 宿主不论读哪一处，都应得出「启用的订阅线路上限之和」；读成别的数就是缺陷。
 */
function enrichView(host: LiveHost, lines: () => FlashLine[] | undefined, held: () => number) {
  const original = Symbol.for('cordis.original')
  const proxy = host.ctx.get('smartFlashSubscriptions') as unknown as Record<PropertyKey, unknown> | undefined
  const target = (proxy?.[original] ?? proxy) as {
    view?: (id: string) => Record<string, unknown>; project?: (id: string) => Record<string, unknown>
  } | undefined
  if (target?.view === undefined || enriched.has(target)) return
  enriched.add(target)
  // apiVersion 1 的宿主读 project()：Smart Flash 0.2.19 在投影里给 lines（bridge-port.ts project()：启用的订阅线路上限之和，为 0 时不给）。
  if (target.project !== undefined) {
    const project = target.project.bind(target)
    target.project = (id: string) => {
      const base = project(id)
      const list = lines()
      const total = list === undefined ? 0 : subscriptionTotal(list)
      return total > 0 ? { ...base, lines: total } : base
    }
  }
  const view = target.view.bind(target)
  target.view = (id: string) => {
    const base = view(id)
    const list = lines()
    if (list === undefined) return base
    const total = subscriptionTotal(list)
    const endpoint = (line: FlashLine) => ({ id: `${line.route}-1`, route: line.route, group: `${line.route}-main`, label: '接入点 1', limit: line.limit, enabled: line.enabled })
    return {
      ...base,
      endpointPlan: {
        revision: 1,
        groups: list.map(line => ({ id: `${line.route}-main`, route: line.route, label: '默认额度组', limit: line.limit })),
        endpoints: list.map(endpoint),
      },
      endpoints: list.map(line => ({ ...endpoint(line), inFlight: 0, groupInFlight: 0, groupLimit: line.limit, state: line.enabled ? 'ready' : 'disabled' })),
      groups: list.map(line => ({ id: `${line.route}-main`, route: line.route, label: '默认额度组', limit: line.limit, limitSource: 'default', limitMode: 'fixed', inFlight: 0 })),
      channels: list.map(line => ({
        id: line.route, name: line.route, shortName: line.route, billing: billingOf(line), quota: billingOf(line) === 'payg' ? 'metered' : 'plan',
        enabled: line.enabled, autoEnrolled: billingOf(line) === 'subscription', limit: line.limit, limitSource: 'default',
      })),
      // 每条线路此刻的上限（RouteCapacityHint.effectiveLimit）：停用的为 0。按量付费线路也照样列出，宿主必须按 channels 的 billing 排除它。
      capacity: {
        totalLimit: total, totalEffectiveLimit: total, totalInFlight: held(),
        routes: Object.fromEntries(list.map(line => [line.route, {
          effectiveLimit: line.enabled ? line.limit : 0, configuredLimit: line.enabled ? line.limit : 0, safetyLimit: line.limit, inFlight: 0,
        }])),
      },
    }
  }
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** 远端拒绝经管道回来是 LocalLinkError(E_LINK_REMOTE, <码>)；宿主内直接抛的是 Error(<码>) 或带 code。 */
export function codeOf(error: unknown): string | undefined {
  const e = error as { message?: string; code?: string } | undefined
  if (e?.code === 'E_LINK_REMOTE' || e?.code === undefined) return e?.message
  return /^[A-Z][A-Z0-9_]+$/.test(e.message ?? '') && e.code.startsWith('E_LINK_REMOTE') ? e.message : e.code
}
