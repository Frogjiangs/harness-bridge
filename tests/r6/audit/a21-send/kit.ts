/**
 * A21-SEND · 0.2.21 权限与误发攻击夹具。
 * 全程基于真实 DSH AgentLoop / SandboxPolicyService / ToolRuntime / SessionStore +
 * 真实 live 宿主（installLiveDesktop → createDesktopHost → Runner → Workers → SQLite）+
 * 真实命名管道（同时支持 RememberedClient 与手动配对 LocalConnection 并存）。
 */
import { unlinkSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { createUserMessage, freezeMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  appendDelegatedPolicyOverrides, captureDelegatedPolicyOverrides,
} from '@deepseek-ai/dsh-subagent'
import { connectLocal, type LocalConnection } from '../../../../src/local-link.ts'
import {
  clearDevice, deviceRecordPath, enrollDevice, forgetDevice, loadDevice,
} from '../../../../src/remembered-device.ts'
import {
  C, JobStore, MODE_RANK, RememberedClient, TERMINAL, boom, codeOf, hold, loop, ok, openBridge, sleep, steps, tag,
  type Behavior, type Bridge, type BridgeOptions, type Mode, type Sent,
} from '../s06/kit.ts'
import { LIVE, userMessage } from '../../agent/live-fixture.ts'

export {
  C, JobStore, LIVE, MODE_RANK, RememberedClient, TERMINAL, boom, codeOf, hold, loop, ok, sleep, steps, tag, userMessage,
  clearDevice, deviceRecordPath, enrollDevice, forgetDevice, loadDevice,
}
export type { Behavior, Bridge, BridgeOptions, Mode, Sent }

export type ToolExecRecord = {
  tool: string
  sessionId: string
  mode?: string
  mainMode?: string
  at: number
  arg?: string
  wrote: boolean
}

export type LiveAgent = {
  id: string
  status: string
  session: {
    id: string
    header: Record<string, unknown>
    seq: number
    surface: { nodes: number[] }
    snapshotEvents(from?: number): Array<Record<string, unknown>>
    readEvents(): Promise<Array<Record<string, unknown>>>
    append(type: string, data: unknown, options?: Record<string, unknown>): { seq: number }
  }
  inbox: {
    nextTurn: Array<{ id: string; role: string; content: unknown[]; source: Record<string, unknown> }>
    nextStep: Array<{ id: string; role: string; content: unknown[]; source: Record<string, unknown> }>
    hasPending: boolean
    append(target: 'next-turn' | 'next-step', message: unknown): void
    prepend(target: 'next-turn' | 'next-step', message: unknown): void
    replace(messageId: string, newMessage: unknown): boolean
    remove(messageId: string): boolean
    clear(): void
  }
  model: { current(): unknown; select(selection: unknown): void }
  ctx: unknown
  followup(message: unknown): void
  steer(message: unknown): void
  inject(message: unknown): void
  cancel(cause: { kind: 'user' | 'parent' | 'disposed' } | { kind: 'hook'; reason: string }, options?: { keepInbox?: boolean }): void
  whenIdle(): Promise<void>
  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T>
}

export function agentOf(b: Bridge, id: string): LiveAgent {
  const agents = b.host.ctx.get('agents') as unknown as { get(id: unknown): unknown }
  const handle = agents.get(SessionId(id)) as { agent?: LiveAgent } | LiveAgent | undefined
  const agent = (handle as { agent?: LiveAgent } | undefined)?.agent ?? (handle as LiveAgent | undefined)
  if (agent === undefined) throw new Error(`session ${id} is not loaded`)
  return agent
}

function untilAborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise(resolve => {
    if (signal === undefined) return
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

/**
 * 行为：多步调用真实已注册的 `write_probe` 工具（每步之间等 stepMs），
 * 可用来精确检验「撤权/降权后没有新的步骤、没有新的工具执行、没有以旧权限写」。
 */
export function writeToolSteps(
  t: string,
  n: number,
  stepMs: number,
  count: () => number,
  toolName = 'write_probe',
  extraArgs: Record<string, unknown> = {},
): Behavior {
  return async function* (options, sent) {
    const stepNo = count()
    if (stepNo < n) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: `写步骤#${stepNo} ${t}` }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: `写步骤#${stepNo} ${t}` } }
      await Promise.race([sleep(stepMs), untilAborted(options.signal)])
      options.signal?.throwIfAborted()
      const call = {
        type: 'tool-call',
        id: `wc-${t}-${stepNo}-${Math.random().toString(36).slice(2, 6)}`,
        name: toolName,
        arguments: JSON.stringify({ tag: `${t}#${stepNo}`, ...extraArgs }),
      }
      yield { type: 'block-start', index: 1, blockType: 'tool-call' } as StreamChunk
      yield { type: 'block-end', index: 1, block: call } as unknown as StreamChunk
      yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 20 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } } as StreamChunk
      return
    }
    await Promise.race([sleep(stepMs), untilAborted(options.signal)])
    options.signal?.throwIfAborted()
    yield* ok(t)(options, sent)
  }
}

/**
 * 行为：先返回 failTimes 次 429 限流错误（触发真实 DSH `agent/request-error` 重试），
 * 随后成功答复。用于检验限流重试和换线路重试下的消息身份识别。
 */
export function rateLimitThenOk(
  t: string,
  failTimes: number,
  onAttempt?: (attempt: number, sent: Sent) => void,
): Behavior {
  let attempts = 0
  return async function* (options, sent) {
    attempts++
    onAttempt?.(attempts, sent)
    if (attempts <= failTimes) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { code: 'RATE_LIMITED', status: 429, retryable: true, message: `429 retry #${attempts}` },
        },
      } as unknown as StreamChunk
      return
    }
    yield* ok(t)(options, sent)
  }
}

export type AttackBridgeOptions = BridgeOptions & {
  /** 是否挂载真实 workspaceRegistry（用于归档/反归档/清理测试）。 */
  workspaceRegistry?: boolean
  /** 是否挂载 429 自动重试钩子（模拟真实 dsh-llm-retry）。 */
  enableRetryHook?: boolean
  /** 429 重试等待毫秒数（默认 15ms）。 */
  retryDelayMs?: number
  /** 每次 `write_probe` 工具执行时的等待毫秒数（默认 15ms）。 */
  toolDelayMs?: number
}

/** 把手里存着的日志当成 DSH 存下的会话重新打开。0.4.0 只有 agents.resume 算重新打开，数据由它自己去取：取到的换成这份日志。0.3.0 直接交数据。 */
export function reopener(ctx: Context) {
  const original = Symbol.for('cordis.original')
  const raw = (name: string): unknown => {
    const proxy = ctx.get(name as never) as unknown as Record<PropertyKey, unknown> | undefined
    return proxy?.[original] ?? proxy
  }
  type Handle = { agent: LiveAgent; dispose(): Promise<void> }
  type Acquire = (this: unknown, owner: unknown, request: { kind: string; sessionId: unknown }) => Promise<unknown>
  const agentLoop = raw('agentLoop') as { acquireSessionData?: Acquire } | undefined
  const acquire = agentLoop?.acquireSessionData
  const held = new Map<string, unknown>()
  if (agentLoop && acquire) agentLoop.acquireSessionData = function (owner, request) {
    const data = request.kind === 'resume' ? held.get(String(request.sessionId)) : undefined
    return data === undefined ? acquire.call(this, owner, request) : Promise.resolve(data)
  }
  return async (sid: string, saved: { header: Record<string, unknown>; events: Array<Record<string, unknown>> }): Promise<Handle> => {
    const agents = ctx.get('agents') as unknown as {
      createFromData(data: unknown, o: Record<string, unknown>): Promise<Handle>
      resume(o: Record<string, unknown>): Promise<Handle>
    }
    const log = checkSessionLog(SessionId(sid), structuredClone(saved.header) as never, structuredClone(saved.events) as never, undefined, 'snapshot')
    const data = new ArraySessionData(log, raw('sessionData') as never)
    if (!acquire) return agents.createFromData(data, { mode: 'restore', agentOptions: LIVE })
    held.set(sid, data)
    try { return await agents.resume({ resumeSessionId: SessionId(sid), agentOptions: LIVE }) } finally { held.delete(sid) }
  }
}

export async function openAttackBridge(options: AttackBridgeOptions = {}) {
  const base = await openBridge(options)
  const toolExecs: ToolExecRecord[] = []
  const archivedIds: unknown[] = []
  const savedLogs = new Map<string, { header: Record<string, unknown>; events: Array<Record<string, unknown>> }>()
  const agentHandles = new Map<string, { dispose(): Promise<void>; agent?: LiveAgent }>()
  const manualLinks = new Map<string, LocalConnection>()
  const extraRemClients: Array<InstanceType<typeof RememberedClient>> = []
  let retryDelayMs = options.retryDelayMs ?? 15
  let toolDelayMs = options.toolDelayMs ?? 15
  let toolGate: Promise<void> | undefined
  let onWriteProbe: ((rec: ToolExecRecord, exec: { agent: LiveAgent; signal: AbortSignal }) => Promise<void> | void) | undefined

  // 1. 捕获后续所有 agents.create / createFromData 句柄，支持真实 unload + log 恢复。
  {
    const original = Symbol.for('cordis.original')
    const agProxy = base.host.ctx.get('agents') as unknown as Record<PropertyKey, unknown>
    const agents = (agProxy[original] ?? agProxy) as {
      create(o: unknown): Promise<{ agent?: LiveAgent; dispose(): Promise<void> }>
      createFromData(data: unknown, o: unknown): Promise<{ agent?: LiveAgent; dispose(): Promise<void> }>
    }
    const origCreate = agents.create
    agents.create = async function (this: unknown, o: unknown) {
      const h = await origCreate.call(this, o)
      const sid = String(h.agent?.session?.id ?? (o as { sessionId?: unknown })?.sessionId ?? '')
      if (sid) agentHandles.set(sid, h)
      return h
    }
    const origCreateFromData = agents.createFromData
    if (origCreateFromData) {
      agents.createFromData = async function (this: unknown, data: unknown, o: unknown) {
        const h = await origCreateFromData.call(this, data, o)
        const sid = String(h.agent?.session?.id ?? '')
        if (sid) agentHandles.set(sid, h)
        return h
      }
    }
  }

  // 2. 增强 sessionController.resolveAgent：若 savedLogs 里有卸载前保存的完整日志，用 DSH 自己的重新打开恢复！
  {
    const original = Symbol.for('cordis.original')
    const reopen = reopener(base.host.ctx)
    const scProxy = base.host.ctx.get('sessionController') as unknown as Record<PropertyKey, unknown> | undefined
    const sc = (scProxy?.[original] ?? scProxy) as {
      resolveAgent?: (id: unknown) => Promise<{ agent: unknown }>
    } | undefined
    if (sc?.resolveAgent) {
      const origResolve = sc.resolveAgent.bind(sc)
      sc.resolveAgent = async (id: unknown) => {
        const sid = String(id)
        const existing = (base.host.ctx.get('agents') as unknown as { get(x: unknown): unknown }).get(SessionId(sid)) as { agent?: unknown } | undefined
        if (existing !== undefined) return { agent: existing.agent ?? existing }
        const saved = savedLogs.get(sid)
        if (saved !== undefined) {
          try {
            const h = await reopen(sid, saved)
            agentHandles.set(sid, h)
            return { agent: h.agent }
          } catch (err) {
            console.error('[a21-kit resolveAgent restore failed]', sid, err)
            throw err
          }
        }
        return origResolve(id)
      }
    }
  }

  // 3. 注册真实 DSH 工具 `write_probe`：每次执行都真实走 sandboxPolicy.resolve 并记录当时权限。
  {
    const tools = base.host.ctx.get('tools') as unknown as { register(t: unknown): () => void }
    tools.register(defineTool({
      name: 'write_probe',
      description: 'Probe tool that checks sandbox policy and records write attempts.',
      parameters: {
        tag: { type: 'string' },
        spawnChild: { type: 'string' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            mode: { type: 'string' },
          },
        },
        render: (_args: unknown, value: { ok: boolean; mode: string }) => [{ type: 'text', text: `probe:${value.ok}:${value.mode}` }],
      },
      async execute(args: { tag?: string; spawnChild?: string }, exec: { agent: LiveAgent; signal: AbortSignal }) {
        exec.signal?.throwIfAborted()
        const sid = String(exec.agent.session.id)
        if (toolGate !== undefined) {
          await Promise.race([toolGate, untilAborted(exec.signal)])
          exec.signal?.throwIfAborted()
        }
        if (toolDelayMs > 0) {
          await Promise.race([sleep(toolDelayMs), untilAborted(exec.signal)])
          exec.signal?.throwIfAborted()
        }
        const mode = base.modeOf(sid)
        const mainMode = base.modeOf(base.main)
        const rec: ToolExecRecord = {
          tool: 'write_probe',
          sessionId: sid,
          mode,
          mainMode,
          at: Date.now(),
          arg: args?.tag,
          wrote: mode !== 'read-only',
        }
        toolExecs.push(rec)
        await onWriteProbe?.(rec, exec)
        exec.signal?.throwIfAborted()
        return { ok: rec.wrote, mode: mode ?? 'unknown' }
      },
    } as never))
  }

  // 4. 可选：挂载真实 workspaceRegistry（归档/反归档/清理）。
  if (options.workspaceRegistry) {
    await base.host.ctx.plugin({
      name: `a21-ws-${Math.random().toString(36).slice(2, 8)}`,
      apply(ctx) {
        ctx.provide('workspaceRegistry' as never, {
          list: () => [{ sessionIds: [SessionId(base.main)], attachSession: async () => {} }],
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
  }

  // 5. 可选：挂载真实 DSH `agent/request-error` 限流重试钩子（模拟 dsh-llm-retry）。
  let retryCount = 0
  if (options.enableRetryHook) {
    type Failure = { code?: string; retryable?: boolean }
    type Attempt = { failure?: Failure; reason?: { kind: string; failure?: Failure }; signal?: AbortSignal }
    // DSH 0.4.0 把 request-error 改名 request-finish，成功的请求也会来（没有 failure）。每一版只派发其中一个。
    for (const event of ['agent/request-error', 'agent/request-finish']) (base.host.ctx as unknown as {
      on(ev: string, fn: (payload: Attempt, next: () => Promise<unknown>) => Promise<unknown>): () => void
    }).on(event, async (payload, next) => {
      const failure = payload.failure ?? payload.reason?.failure
      if (failure?.code === 'RATE_LIMITED' || failure?.retryable) {
        retryCount++
        await Promise.race([sleep(retryDelayMs), untilAborted(payload.signal)])
        payload.signal?.throwIfAborted()
        return { kind: 'retry' }
      }
      return next()
    })
  }

  /** 读取当前 rememberVersion（用于通过 A10 版本检查的面板操作）。 */
  async function rememberVersion(sessionId = base.main): Promise<number | undefined> {
    const view = await base.installed.control(sessionId, { kind: 'read' }) as { rememberVersion?: number }
    return view.rememberVersion
  }

  /** 同时建立一条手动配对连接（不覆盖 RememberedClient！用于双授权独立隔离测试）。 */
  async function pairManualAlso(sessionId = base.main, allowSend = true): Promise<LocalConnection> {
    const alias = `a21-man-${Math.random().toString(36).slice(2, 8)}`
    const enabled = await base.installed.control(sessionId, { kind: 'enable', alias }) as { alias: string }
    const connecting = connectLocal({ name: enabled.alias, onCode: () => {}, timeoutMs: 4000 })
    void connecting.catch(() => {})
    let pairing: string | undefined
    for (let i = 0; i < 200 && pairing === undefined; i++) {
      const view = await base.installed.control(sessionId, { kind: 'read' }) as { pending?: { id: string } }
      pairing = view.pending?.id
      if (pairing === undefined) await sleep(10)
    }
    if (pairing === undefined) throw new Error('manual pairing did not surface pending id')
    await base.installed.control(sessionId, { kind: 'pair', id: pairing, accept: true, allowSend })
    const link = await connecting
    manualLinks.set(sessionId, link)
    return link
  }

  /** 新建一个独立的 RememberedClient（用于模拟多客户端或重连）。 */
  function newRememberedClient(): InstanceType<typeof RememberedClient> {
    const c = new RememberedClient(base.dir)
    extraRemClients.push(c)
    return c
  }

  /** 按真实 DSH `dsh-subagent` 的方式为 parentSid 创建子代理会话（复制父会话 sandbox/mode 覆盖！）。 */
  async function spawnSubagent(parentSid: string, childSid: string) {
    const parent = agentOf(base, parentSid)
    const overrides = captureDelegatedPolicyOverrides(parent as never)
    const child = await base.host.open(childSid, LIVE, {
      parentSession: SessionId(parentSid),
      origin: 'subagent',
      delegationDepth: 1,
    } as never) as unknown as LiveAgent
    // DSH 0.4.0 起，第一个参数是子会话的 ctx。
    const append = appendDelegatedPolicyOverrides as unknown as (...args: unknown[]) => void
    append(...(append.length === 3 ? [(child as unknown as { ctx: unknown }).ctx] : []), child.session, overrides)
    return child
  }

  /** 在真实 DSH 会话中执行一次真实的表面压缩（compact-checkpoint，跳过首位 system prompt 节点）。 */
  function compactSession(sid: string, summary = '压缩摘要：此前讨论已合并。') {
    const ag = agentOf(base, sid)
    const nodes = ag.session.surface.nodes.slice(1)
    if (nodes.length === 0) throw new Error(`cannot compact empty non-system surface on ${sid}`)
    const startSeq = nodes[0]!
    const endSeq = nodes[nodes.length - 1]!
    const msg = createUserMessage({
      content: [{ type: 'text', text: summary }],
      source: { kind: 'compact-checkpoint', compactionId: `cmp-${Math.random().toString(36).slice(2, 8)}` } as never,
    })
    return ag.session.append('user/message', msg, {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: nodes,
    })
  }

  /** 将当前所有存活工作会话的完整事件日志快照到 savedLogs（模拟真实 DSH 磁盘持久化）。 */
  function snapshotLiveWorkers() {
    for (const [sid, h] of agentHandles.entries()) {
      const ag = h.agent
      if (!ag) continue
      try {
        savedLogs.set(sid, {
          header: structuredClone(ag.session.header),
          events: structuredClone(ag.session.snapshotEvents()),
        })
      } catch {}
    }
  }

  /** 按需从 savedLogs 恢复已卸载的会话（用于测试在重启/卸载后直接模拟用户说话）。 */
  async function ensureLoaded(sid: string): Promise<LiveAgent> {
    try { return agentOf(base, sid) } catch {}
    const sc = base.host.ctx.get('sessionController') as unknown as { resolveAgent(id: unknown): Promise<{ agent: LiveAgent }> }
    const res = await sc.resolveAgent(SessionId(sid))
    return res.agent
  }

  /** 真实卸载一个会话（工作会话或主会话）并保存完整事件日志，供后续 resolveAgent 原样恢复。 */
  async function unloadSessionPreservingLog(sid: string) {
    const ag = agentOf(base, sid)
    savedLogs.set(sid, {
      header: structuredClone(ag.session.header),
      events: structuredClone(ag.session.snapshotEvents()),
    })
    const h = agentHandles.get(sid)
    if (h === undefined && sid !== base.main) throw new Error(`no AgentHandle captured for ${sid}`)
    await (h ? h.dispose() : base.host.dispose(sid))
    agentHandles.delete(sid)
  }

  /** 用户行为集合（全部走真实 DSH AgentLoop / Inbox / Session）。 */
  const owner = {
    /** 普通发言（followup）并等待该轮结束。 */
    async say(sid: string, text: string, waitIdle = true) {
      const ag = await ensureLoaded(sid)
      const msg = userMessage(text)
      ag.followup(msg)
      if (waitIdle) await ag.whenIdle()
      return msg
    },
    /** 跑到一半插话（steer -> next-step）。 */
    steer(sid: string, text: string) {
      const ag = agentOf(base, sid)
      const msg = userMessage(text)
      ag.steer(msg)
      return msg
    },
    /** 排进队列然后撤回（不进入 user/message，也不留在 inbox，仅留 agent/inbox/spliced 痕迹）。 */
    queueAndWithdraw(sid: string, text: string, target: 'next-turn' | 'next-step' = 'next-turn') {
      const ag = agentOf(base, sid)
      const msg = userMessage(text) as { id: string }
      ag.inbox.append(target, msg)
      const removed = ag.inbox.remove(msg.id)
      return { msg, removed }
    },
    /** 真实 DSH 重试（dsh-api-session-controller:837 的 source.kind === 'retry', content: []）。 */
    async retry(sid: string, waitIdle = true) {
      const ag = agentOf(base, sid)
      const msg = createUserMessage({
        content: [],
        source: { kind: 'retry', rpcId: `rpc-retry-${Math.random().toString(36).slice(2, 8)}` } as never,
      })
      ag.followup(msg)
      if (waitIdle) await ag.whenIdle()
      return msg
    },
    /** 真实 DSH 编辑队列中的消息（保持原 id 和 source，仅改 content）。 */
    editQueued(sid: string, itemId: string, newText: string) {
      const ag = agentOf(base, sid)
      const target = [...ag.inbox.nextTurn, ...ag.inbox.nextStep].find(m => m.id === itemId)
      if (!target) return false
      return ag.inbox.replace(itemId, freezeMessage({
        ...target,
        content: [{ type: 'text', text: newText }],
      } as never))
    },
    /** 真实 DSH 用户取消并保留收件箱（dsh-api-session-controller:1012）。 */
    cancelKeepInbox(sid: string) {
      agentOf(base, sid).cancel({ kind: 'user' }, { keepInbox: true })
    },
  }

  /** 面板操作（自动带当前 version，除非显式传 omit / 指定旧版本）。 */
  const panel = {
    version: rememberVersion,
    async remember(opts: { sessionId?: string; allowSend: boolean; version?: number | 'current' | 'omit' }) {
      const sid = opts.sessionId ?? base.main
      const v = opts.version === 'omit'
        ? undefined
        : opts.version === undefined || opts.version === 'current'
          ? await rememberVersion(sid)
          : opts.version
      return base.installed.control(sid, {
        kind: 'remember',
        allowSend: opts.allowSend,
        ...(v === undefined ? {} : { version: v }),
      })
    },
    async forget(opts: { sessionId?: string; version?: number | 'current' | 'omit' } = {}) {
      const sid = opts.sessionId ?? base.main
      const v = opts.version === 'omit'
        ? undefined
        : opts.version === undefined || opts.version === 'current'
          ? await rememberVersion(sid)
          : opts.version
      return base.installed.control(sid, {
        kind: 'forgetDevice',
        ...(v === undefined ? {} : { version: v }),
      })
    },
    disable(sid = base.main) { return base.installed.control(sid, { kind: 'disable' }) },
    disconnect(sid = base.main) { return base.installed.control(sid, { kind: 'disconnect' }) },
    cleanup(sid = base.main) { return base.installed.control(sid, { kind: 'workers-cleanup' }) },
    read(sid = base.main) { return base.installed.control(sid, { kind: 'read' }) },
  }

  /** 外部直接删掉授权文件（模拟用户/脚本 rm paired-device.v1.json）。 */
  function deleteDeviceFileExternally() {
    const p = deviceRecordPath(base.dir)
    unlinkSync(p)
    return p
  }

  return {
    ...base,
    toolExecs,
    archivedIds,
    get retryCount() { return retryCount },
    setToolDelay(ms: number) { toolDelayMs = ms },
    setToolGate(g: Promise<void> | undefined) { toolGate = g },
    setOnWriteProbe(fn: typeof onWriteProbe) { onWriteProbe = fn },
    setRetryDelay(ms: number) { retryDelayMs = ms },
    agentOf: (sid: string) => agentOf(base, sid),
    pairManualAlso,
    newRememberedClient,
    spawnSubagent,
    compactSession,
    unloadSessionPreservingLog,
    ensureLoaded,
    deleteDeviceFileExternally,
    owner,
    panel,
    /** 重启前自动保存所有工作会话完整日志（真实 DSH 磁盘持久化语义）。 */
    async restart() {
      snapshotLiveWorkers()
      await base.restart()
    },
    async restartAfterCrash() {
      snapshotLiveWorkers()
      await base.restartAfterCrash()
    },
    async callManual(link: LocalConnection, cmd: Record<string, unknown>, deadlineMs = 8000): Promise<any> {
      return link.request(cmd, deadlineMs)
    },
    async attemptManual(link: LocalConnection, cmd: Record<string, unknown>): Promise<any> {
      try { return await link.request(cmd, 8000) } catch (e) {
        return { rejected: codeOf(e), message: (e as Error)?.message }
      }
    },
    async close() {
      for (const link of manualLinks.values()) link.close()
      manualLinks.clear()
      for (const c of extraRemClients.splice(0)) c.close()
      await base.close()
    },
  }
}

export type AttackBridge = Awaited<ReturnType<typeof openAttackBridge>>
