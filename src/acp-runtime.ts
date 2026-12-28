/**
 * Isolated ACP runtime: the published `@deepseek-ai/dsh-acp@0.3.0-rc.2` server
 * mounted on a real AgentLoop with JSONL persistence, whose only model route is
 * the simulated `smart-flash/flash-1214`. No provider, tool, MCP client or
 * credential reader is mounted; a policy gate in front of the official server
 * pins the workspace, the route and the MCP surface before any request reaches it.
 */

import { mkdirSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'
import { Context } from '@deepseek-ai/cordis'
import * as Acp from '@deepseek-ai/dsh-acp'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Session } from '@deepseek-ai/dsh-session'
import * as CheckpointPolicy from '@deepseek-ai/dsh-session-checkpoint-policy'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SMART_MODEL, SMART_PROVIDER } from '../vendor/smart-flash/contracts.ts'
import { installSimulation } from '../vendor/smart-flash/host.ts'
import { Ledger } from '../vendor/smart-flash/ledger-store.ts'
import { installSidecar } from './route-sidecar.ts'

/** The one model route this host serves. */
export const SMART_ROUTE = Object.freeze({ provider: SMART_PROVIDER, model: SMART_MODEL })
/** dsh-acp's opaque `model` config value for {@link SMART_ROUTE}. */
export const SMART_ROUTE_VALUE = JSON.stringify([SMART_PROVIDER, SMART_MODEL])

/** What to do with client-declared MCP servers: never mount them, either way. */
export type McpPolicy = 'strip' | 'reject'

/** Methods the gate forwards to the official server. Everything else is answered "method not found". */
const ALLOWED_REQUESTS = new Set([
  'initialize',
  'authenticate',
  'session/new',
  'session/list',
  'session/resume',
  'session/close',
  'session/set_config_option',
  'session/prompt',
])
const ALLOWED_NOTIFICATIONS = new Set(['session/cancel', '$/cancel_request'])

const INVALID_PARAMS = -32602
const METHOD_NOT_FOUND = -32601

type Json = Record<string, unknown>
type RpcId = string | number | null

export interface GatePolicy {
  /** Canonical absolute workspace; the only cwd a session may use. */
  workspace: string
  mcp: McpPolicy
  log?: (line: string) => void
}

export interface PolicyGate {
  /** Stream handed to the official ACP server. */
  stream: Stream
  /** Settles when the client side of the transport ends (EOF or error). */
  ended: Promise<void>
}

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const idKey = (id: RpcId): string => `${typeof id}:${String(id)}`

/** Compare directories by physical identity; Windows paths compare case-insensitively. */
export async function sameDirectory(left: string, right: string): Promise<boolean> {
  const canon = async (path: string): Promise<string> => {
    let full = resolve(path)
    try { full = await realpath(full) } catch { /* missing path: lexical identity */ }
    return process.platform === 'win32' ? full.toLowerCase() : full
  }
  const [a, b] = await Promise.all([canon(left), canon(right)])
  return a === b
}

/** Resolve the explicit workspace (the process root) to its canonical path. */
export async function resolveWorkspace(cwd: string = process.cwd()): Promise<string> {
  return realpath(resolve(cwd))
}

/** Resolve junctions/symlinks in existing ancestors without creating the state directory. */
async function resolveFutureDirectory(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    const parent = dirname(path)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error
    return join(await resolveFutureDirectory(parent), basename(path))
  }
}

function containsDirectory(parent: string, child: string): boolean {
  const delta = relative(parent, child)
  return delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta)
}

/** Require `HB_STATE_DIR` to be an absolute path; state never defaults into a user profile. */
export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.HB_STATE_DIR
  if (dir === undefined || dir.trim() === '') throw new Error('HB_STATE_DIR must be set to an absolute state directory')
  if (!isAbsolute(dir)) throw new Error(`HB_STATE_DIR must be absolute: ${dir}`)
  return resolve(dir)
}

/** Read the MCP policy from `HB_ACP_MCP` (default `strip`). */
export function resolveMcpPolicy(env: NodeJS.ProcessEnv = process.env): McpPolicy {
  const value = env.HB_ACP_MCP ?? 'strip'
  if (value !== 'strip' && value !== 'reject') throw new Error(`HB_ACP_MCP must be strip or reject: ${value}`)
  return value
}

/**
 * Wrap a client transport so the official server only sees requests inside the
 * bridge contract. Messages are judged strictly in arrival order.
 */
export function createPolicyGate(inner: Stream, policy: GatePolicy, ctx: Context): PolicyGate {
  const writer = inner.writable.getWriter()
  let writeTail: Promise<void> = Promise.resolve()
  const send = (message: AnyMessage): Promise<void> => {
    const next = writeTail.then(() => writer.write(message))
    writeTail = next.catch(() => undefined)
    return next
  }
  const ended = Promise.withResolvers<void>()
  /** Outgoing responses to decorate, keyed by request id. */
  const decorate = new Map<string, (result: Json) => Json>()
  type Prompt = {
    sessionId: string
    session?: Session
    messageId?: string
    turn?: number
    stopReason?: 'refusal' | 'cancelled'
  }
  const promptsById = new Map<string, Prompt>()
  const promptsBySession = new Map<string, Prompt>()
  const claimed = new WeakMap<Session, Set<string>>()

  // rc.2 collapses blocked and host-aborted turns to end_turn. Bind the sole
  // wire prompt in each session to its new user inbox item and then to the turn
  // that actually claims it. Other live turns and restored history cannot set its result.
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const session = agent.session
    let current = claimed.get(session)
    if (current === undefined) claimed.set(session, current = new Set())
    current.add(message.id)
    const prompt = promptsBySession.get(session.id)
    if (prompt?.session === session && prompt.messageId === message.id) prompt.turn = turn
  })
  ctx.on('session/event', (session, event) => {
    const prompt = promptsBySession.get(session.id)
    if (event.type === 'turn/end') {
      claimed.delete(session)
      if (prompt?.session !== session || prompt.turn !== event.data.turn) return
      if (event.data.reason.kind === 'blocked') prompt.stopReason ??= 'refusal'
      if (event.data.reason.kind === 'aborted') prompt.stopReason ??= 'cancelled'
      return
    }
    if (event.type !== 'agent/inbox/spliced' || prompt === undefined || prompt.messageId !== undefined) return
    if (ctx.agents.get(session.id)?.session !== session || event.data.target !== 'next-turn') return
    const [message] = event.data.inserted
    // ACP is the only producer of new user followups in this host. An old turn
    // may prepend previously claimed work on failure; that's not this prompt.
    if (event.data.removedCount === undefined && event.data.inserted.length === 1
      && message?.source.kind === 'user' && !claimed.get(session)?.has(message.id)) {
      prompt.session = session
      prompt.messageId = message.id
    }
  })

  const fail = (id: RpcId, code: number, message: string): Promise<void> => {
    policy.log?.(`acp-gate: refused ${message}`)
    return send({ jsonrpc: '2.0', id, error: { code, message } } as AnyMessage)
  }

  const checkCwd = async (cwd: unknown): Promise<string | undefined> => {
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) return 'cwd must be the absolute workspace path'
    if (!await sameDirectory(cwd, policy.workspace)) return `cwd is outside the bridge workspace: ${cwd}`
    return undefined
  }

  /** Returns the message to forward, or undefined when the gate answered or dropped it. */
  const judge = async (message: unknown): Promise<AnyMessage | undefined> => {
    if (!isRecord(message)) return undefined
    const method = message.method
    const hasId = 'id' in message
    const id = (hasId ? message.id : null) as RpcId
    if (typeof method !== 'string') {
      // A response to an agent-initiated request (e.g. session/request_permission).
      return message as AnyMessage
    }
    if (!hasId) return ALLOWED_NOTIFICATIONS.has(method) ? message as AnyMessage : undefined
    if (!ALLOWED_REQUESTS.has(method)) {
      await fail(id, METHOD_NOT_FOUND, `method not available in the bridge: ${method}`)
      return undefined
    }
    const params = isRecord(message.params) ? message.params : {}
    switch (method) {
      case 'initialize':
        decorate.set(idKey(id), (result) => {
          const caps = isRecord(result.agentCapabilities) ? result.agentCapabilities : {}
          return {
            ...result,
            agentCapabilities: { ...caps, mcpCapabilities: { http: false, sse: false } },
            _meta: {
              ...isRecord(result._meta) ? result._meta : {},
              'harness-bridge': { simulated: true, route: `${SMART_PROVIDER}/${SMART_MODEL}`, workspace: policy.workspace },
            },
          }
        })
        return message as AnyMessage
      case 'session/new':
      case 'session/resume': {
        const problem = await checkCwd(params.cwd)
        if (problem !== undefined) { await fail(id, INVALID_PARAMS, problem); return undefined }
        const extra = params.additionalDirectories
        if (Array.isArray(extra) && extra.length > 0) {
          await fail(id, INVALID_PARAMS, 'additionalDirectories is not supported')
          return undefined
        }
        const servers = Array.isArray(params.mcpServers) ? params.mcpServers : []
        if (servers.length > 0) {
          if (policy.mcp === 'reject') {
            await fail(id, INVALID_PARAMS, 'external MCP servers are not allowed in the bridge')
            return undefined
          }
          policy.log?.(`acp-gate: ignored ${servers.length} client MCP server(s) on ${method}`)
          decorate.set(idKey(id), result => ({
            ...result,
            _meta: { ...isRecord(result._meta) ? result._meta : {}, 'harness-bridge/ignoredMcpServers': servers.length },
          }))
        }
        return { ...message, params: { ...params, cwd: policy.workspace, mcpServers: [] } } as AnyMessage
      }
      case 'session/list': {
        if (params.cwd === undefined || params.cwd === null) {
          return { ...message, params: { ...params, cwd: policy.workspace } } as AnyMessage
        }
        const problem = await checkCwd(params.cwd)
        if (problem !== undefined) { await fail(id, INVALID_PARAMS, problem); return undefined }
        return { ...message, params: { ...params, cwd: policy.workspace } } as AnyMessage
      }
      case 'session/set_config_option':
        if (params.configId === 'model' && params.value !== SMART_ROUTE_VALUE) {
          await fail(id, INVALID_PARAMS, `only ${SMART_PROVIDER}/${SMART_MODEL} is available in the bridge`)
          return undefined
        }
        return message as AnyMessage
      case 'session/prompt': {
        const sessionId = params.sessionId
        if (typeof sessionId !== 'string') return message as AnyMessage
        if (promptsBySession.has(sessionId)) {
          await fail(id, INVALID_PARAMS, 'a prompt is already in flight for this session')
          return undefined
        }
        const prompt: Prompt = { sessionId }
        promptsBySession.set(sessionId, prompt)
        promptsById.set(idKey(id), prompt)
        return message as AnyMessage
      }
      default:
        return message as AnyMessage
    }
  }

  const readable = inner.readable.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
    async transform(message, controller) {
      // ndJsonStream also yields JSON-RPC batches; judge each member on its own.
      const members: unknown[] = Array.isArray(message) ? message : [message]
      for (const member of members) {
        const forwarded = await judge(member)
        if (forwarded !== undefined) controller.enqueue(forwarded)
      }
    },
    flush() { ended.resolve() },
  }))
  const writable = new WritableStream<AnyMessage>({
    async write(message) {
      const record: unknown = message
      if (isRecord(record) && !('method' in record) && 'id' in record) {
        const key = idKey(record.id as RpcId)
        const prompt = promptsById.get(key)
        if (prompt !== undefined) {
          promptsById.delete(key)
          promptsBySession.delete(prompt.sessionId)
          if (prompt.stopReason !== undefined && isRecord(record.result) && record.result.stopReason === 'end_turn') {
            await send({ ...record, result: { ...record.result, stopReason: prompt.stopReason } } as unknown as AnyMessage)
            return
          }
        }
        const patch = decorate.get(key)
        decorate.delete(key)
        if (patch !== undefined && isRecord(record.result)) {
          await send({ ...record, result: patch(record.result) } as unknown as AnyMessage)
          return
        }
      }
      await send(message)
    },
    async close() { await writeTail; await writer.close().catch(() => undefined) },
    async abort(reason) { await writer.abort(reason).catch(() => undefined) },
  })
  return { stream: { readable: watchEnd(readable, ended), writable }, ended: ended.promise }
}

/** Resolve `ended` when the client stream errors or is cancelled, not only on EOF. */
function watchEnd(stream: ReadableStream<AnyMessage>, ended: PromiseWithResolvers<void>): ReadableStream<AnyMessage> {
  const reader = stream.getReader()
  return new ReadableStream<AnyMessage>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read()
        if (done) { ended.resolve(); controller.close(); return }
        controller.enqueue(value)
      } catch (error) {
        ended.resolve()
        controller.error(error)
      }
    },
    async cancel(reason) {
      ended.resolve()
      await reader.cancel(reason)
    },
  })
}

export interface AcpRuntimeOptions {
  /** Canonical absolute workspace (see {@link resolveWorkspace}). */
  workspace: string
  /** Absolute state directory for JSONL sessions and the simulation ledger. */
  stateDir: string
  /** Raw client transport; the runtime wraps it in the policy gate. */
  transport: Stream
  mcp?: McpPolicy
  /** Diagnostics sink; stdout belongs to ACP, so the CLI points this at stderr. */
  log?: (line: string) => void
  /** Test-only hook mounted after the simulation and before the AgentLoop. */
  install?: (ctx: Context) => void | Promise<void>
}

export interface AcpRuntime {
  ctx: Context
  studio: ReturnType<typeof installSimulation>
  /** Settles once the client transport has ended. */
  ended: Promise<void>
  /** Quiesce sessions, flush persistence and release the ledger. Idempotent. */
  close(): Promise<void>
}

/** Mount the isolated host and the official ACP server on one Cordis context. */
export async function startAcpRuntime(options: AcpRuntimeOptions): Promise<AcpRuntime> {
  if (!isAbsolute(options.stateDir)) throw new Error(`state directory must be absolute: ${options.stateDir}`)
  if (!isAbsolute(options.workspace)) throw new Error(`workspace must be absolute: ${options.workspace}`)
  const [workspace, stateDir] = await Promise.all([
    resolveWorkspace(options.workspace), resolveFutureDirectory(resolve(options.stateDir)),
  ])
  if (containsDirectory(workspace, stateDir) || containsDirectory(stateDir, workspace)) {
    throw new Error('HB_STATE_DIR and the ACP workspace must be separate directories; neither may contain the other')
  }
  const log = options.log
  const sessionsRoot = join(stateDir, 'sessions')
  mkdirSync(sessionsRoot, { recursive: true })

  const ctx = new Context()
  if (log !== undefined) {
    ctx.logger.exporter({
      colors: false,
      levels: { default: 2 },
      export: message => {
        log(`[${message.type}] ${message.name}: ${message.args.map(arg => arg instanceof Error ? arg.stack ?? arg.message : String(arg)).join(' ')}`)
      },
    })
  }

  let ledger: Ledger | undefined
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    closing ??= (async () => {
      try {
        await ctx.fiber.dispose()
      } finally {
        try { ledger?.close() } catch { /* already closed */ }
      }
    })()
    return closing
  }

  try {
    await ctx.plugin(JsonlPersistence, { root: sessionsRoot, compression: 'none' })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' },
    })
    await ctx.plugin(CheckpointPolicy)
    ledger = new Ledger(join(stateDir, 'attempts.sqlite'))
    const studio = installSimulation(ctx, ledger)
    // ACP session ids are the simulation's session keys: studio.get(acpSessionId).
    if (typeof process.send === 'function') {
      ctx.effect(() => installSidecar(studio,id=>ctx.sessions.list().some(s=>s.id===id)), 'harness-bridge: route sidecar')
    }
    // Defense in depth behind the gate: a step on any other route never starts.
    ctx.on('agent/pre-step', async (payload, next) => {
      const route = payload.modelSelection
      if (route.provider !== SMART_PROVIDER || route.model !== SMART_MODEL) {
        log?.(`acp-host: rejected step on ${route.provider}/${route.model}`)
        return { kind: 'reject' }
      }
      return next()
    }, { prepend: true })
    await options.install?.(ctx)
    await mountAgentLoopTestHarness(ctx)

    const gate = createPolicyGate(options.transport, { workspace, mcp: options.mcp ?? 'strip', log }, ctx)
    // Call the official apply directly: Cordis config schemas would drop the runtime-only stream.
    await ctx.plugin({
      name: 'harness-bridge-acp',
      inject: Acp.inject,
      apply: (scope: Context) => Acp.apply(scope, { ...SMART_ROUTE, stream: gate.stream }),
    })
    return { ctx, studio, ended: gate.ended, close }
  } catch (error) {
    await close().catch(() => undefined)
    throw error
  }
}
