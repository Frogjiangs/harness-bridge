/**
 * R6 · A02 live fixture: the real DSH 0.3.0-rc.2 runtime (AgentLoop, LLM
 * runtime, sessions, projections, system prompt, tools, sandbox policy) with
 * - the real Smart Flash subscription adapter
 *   (`dsh-smart-flash/subscription/adapter.ts`), which mints the
 *   `smart-flash-live` internal requests the bridge must let through;
 * - a router and a `smartFlashSubscriptions` service that mirror
 *   `dsh-smart-flash/subscription/index.ts` (apiVersion 1: view, pick, owns,
 *   project; a withdrawn provision throws `SMART_FLASH_SUBSCRIPTION_UNAVAILABLE`);
 * - scripted physical routes (`opencode-go`, `ollama-cloud`) that, like pi-ai,
 *   run the `llm-pi-ai/request-headers` waterfall as their last synchronous
 *   step and count a wire send only once it passed;
 * - the official pay-as-you-go route and a paid cloud whose every call is
 *   recorded, so a test can prove they stayed at 0.
 * Nothing opens a socket or reads the user's DSH home, settings or
 * credentials: DSH_HOME and the working directory point at a private temp
 * directory and `fetch` throws while a fixture is open.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import type { AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import {
  mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, LlmError, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installLiveAdapter } from '../../../../dsh-smart-flash/subscription/adapter.ts'

export const LIVE = { provider: 'smart-flash-live', model: 'flash-1214' } as const
export const PAID = { provider: 'paid-cloud', model: 'paid-model' } as const
export const OFFICIAL = { provider: 'deepseek', model: 'deepseek-chat' } as const
export const SERVICE = 'smartFlashSubscriptions'
export const UNAVAILABLE = 'SMART_FLASH_SUBSCRIPTION_UNAVAILABLE'

type Route = 'go' | 'ollama'
type Pick = 'auto' | Route
export interface Physical {
  readonly route: Route
  readonly provider: string
  readonly model: string
  readonly name: string
  readonly baseURL: string
}
export const GO: Physical = {
  route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', name: 'OpenCode Go',
  baseURL: 'https://opencode.ai/inference/go/openai/v1',
}
export const OLLAMA: Physical = {
  route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', name: 'Ollama Cloud',
  baseURL: 'https://ollama.com/v1',
}

export type Script = (options: GenerateOptions) => AsyncIterable<StreamChunk>
export type Send = { provider: string; model: string; sessionId?: string; purpose?: string }

export function answer(text: string, reasoning?: string): Script {
  return async function* () {
    let index = 0
    if (reasoning !== undefined) {
      yield { type: 'block-start', index, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index, text: reasoning }
      yield { type: 'block-end', index, block: { type: 'reasoning', text: reasoning } }
      index += 1
    }
    yield { type: 'block-start', index, blockType: 'text' }
    yield { type: 'text-delta', index, text }
    yield { type: 'block-end', index, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 3 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function untilAborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise(resolve => {
    if (signal === undefined) return
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

/** Streams a prefix, then holds the response open until `gate` opens or the request is cancelled. */
export function held(gate: Promise<void>, head = '进行中', tail = '·完成', during?: (options: GenerateOptions) => void): Script {
  return async function* (options) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: head }
    during?.(options)
    await Promise.race([gate, untilAborted(options.signal)])
    options.signal?.throwIfAborted()
    yield { type: 'text-delta', index: 0, text: tail }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: head + tail } }
    yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 3 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * A step that ends in a tool call to a tool the session does not have: DSH
 * answers it with an error result and the same turn goes on to a next step of
 * its own, with no new user message. Holds before the call until `gate` opens.
 */
export function toolStep(gate?: Promise<void>, head = '第一步'): Script {
  return async function* (options) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: head }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: head } }
    if (gate !== undefined) await Promise.race([gate, untilAborted(options.signal)])
    options.signal?.throwIfAborted()
    const call = { type: 'tool-call', id: 'call-1', name: 'no_such_tool', arguments: '{}' }
    yield { type: 'block-start', index: 1, blockType: 'tool-call' } as StreamChunk
    yield { type: 'block-end', index: 1, block: call } as unknown as StreamChunk
    yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 3 } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } } as StreamChunk
  }
}

/** A physical route. Like pi-ai, it prepares headers last; a send is counted only once that passed. */
export class WireAdapter extends LlmAdapter {
  /** Requests that passed the header step: what would have reached the endpoint. */
  readonly wire: Send[] = []
  /** Requests refused at the header step: nothing left the host. */
  readonly refused: Send[] = []
  readonly scripts = new Map<string, Script[]>()
  /** Thinking levels this line declares, as DSH's catalog does for Go's Flash; none unless a test sets them. */
  levels: readonly string[] = []
  /** The level each request in `wire` carried, in the same order. */
  readonly efforts: (string | undefined)[] = []

  constructor(private readonly host: Context, readonly spec: Physical, private readonly fallback = '订阅回答') { super() }

  override providerInfo(provider: string) {
    return { id: provider, name: this.spec.name }
  }

  override async listModels(provider: string) {
    return [await this.resolveModel(provider, this.spec.model)]
  }

  override async resolveModel(provider: string, model: string) {
    if (model !== this.spec.model) throw new LlmError(`unexpected test model: ${model}`, 'UNKNOWN_MODEL')
    return {
      provider, id: model, name: model, inputModalities: ['text'] as const, context: { contextWindow: 131_072 },
      ...this.levels.length ? { reasoning: { efforts: this.levels.map(id => ({ id: id as never, name: id })) } } : {},
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const send: Send = {
      provider: options.provider, model: options.model,
      ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) },
      ...options.purpose === undefined ? {} : { purpose: String(options.purpose) },
    }
    try {
      const request = Object.freeze({
        provider: options.provider, model: options.model, baseURL: this.spec.baseURL,
        ...options.sessionId === undefined ? {} : { sessionId: options.sessionId },
        ...options.purpose === undefined ? {} : { purpose: options.purpose },
      })
      const headers = new Headers()
      this.host.waterfall('llm-pi-ai/request-headers', request, headers, () => headers)
    } catch (error) {
      this.refused.push(send)
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'REQUEST_HEADERS', message: String(error) } } }
      return
    }
    this.wire.push(send)
    this.efforts.push(options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort))
    const queue = this.scripts.get(String(options.sessionId)) ?? []
    yield* (queue.shift() ?? answer(this.fallback))(options)
  }

  script(sessionId: string, ...scripts: Script[]): void {
    this.scripts.set(sessionId, [...this.scripts.get(sessionId) ?? [], ...scripts])
  }

  sendsFor(sessionId: string): Send[] {
    return this.wire.filter(send => send.sessionId === sessionId)
  }
}

/** A billed route: every call counts, whatever happens next. */
export class BilledAdapter extends LlmAdapter {
  readonly calls: Send[] = []
  constructor(private readonly model: string, private readonly name: string) { super() }

  override providerInfo(provider: string) {
    return { id: provider, name: this.name }
  }

  override async resolveModel(provider: string, model: string) {
    if (model !== this.model) throw new LlmError(`unexpected test model: ${model}`, 'UNKNOWN_MODEL')
    return { provider, id: model, name: model, inputModalities: ['text'] as const, context: { contextWindow: 131_072 } }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push({ provider: options.provider, model: options.model, ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) } })
    yield* answer('PAID ANSWER')(options)
  }
}

type LeaseState = 'pending' | 'ok' | 'refused' | 'unknown' | 'cancelled' | 'unsent'
type Lease = {
  endpointId: string; provider: string; model: string; route: Route; baseURL: string
  state: LeaseState
  finish: (result: { state: Exclude<LeaseState, 'pending'> }) => void
  admit: () => boolean
}

/** Test knobs of one Smart Flash provision. */
export interface FlashKnobs {
  /** Awaited inside `acquire` (a lease waiting for a slot); the signal still cancels it. */
  slot?: (sessionId: string, signal: AbortSignal, purpose?: string) => Promise<void>
  /** The service no longer vouches for any lease (`owns` answers false). */
  disown?: boolean
  /** Simulate legacy Smart Flash that ignores the optional 4th `purpose` parameter of `owns`. */
  ignoreOwnsPurpose?: boolean
  /** Call log of the subscription service, by method. */
  readonly calls: { owns: number; view: number; project: number; pick: number }
  /** Leases taken, in order. */
  readonly leases: Array<{ sessionId: string; provider: string; state: LeaseState }>
}

/**
 * One Smart Flash provision: the real live adapter, a router and the service,
 * as dsh-smart-flash/subscription/index.ts wires them.
 */
export function smartFlashPlugin(knobs: FlashKnobs) {
  return {
    name: 'smart-flash-subscriptions(test)',
    inject: ['llm', 'sessions'],
    apply(ctx: Context) {
      const picks = new Map<string, Pick>()
      const last = new Map<string, Lease>()
      const active = new Map<string, Lease>()
      const auxActive = new Map<string, Map<Lease, string>>()
      let ended = false
      ctx.effect(() => () => { ended = true; active.clear(); auxActive.clear() }, 'smart-flash(test): stop routing')
      const unavailable = () => Object.assign(Error(UNAVAILABLE), { code: UNAVAILABLE })
      // Cordis hides a withdrawing service before the plugin's effects finish.
      const current = () => !ended && ctx.get(SERVICE) === access
      const requireCurrent = () => { if (!current()) throw unavailable() }
      const physical = (sessionId: string, required?: string): Physical => {
        if (required !== undefined) return required === OLLAMA.provider ? OLLAMA : GO
        return picks.get(sessionId) === 'ollama' ? OLLAMA : GO
      }
      const dispatchOf = (lease: Lease) => ({
        route: lease.route, endpointId: lease.endpointId, provider: lease.provider, model: lease.model, admittedAt: 1,
      })
      const access = {
        apiVersion: 1 as const,
        view(id: string) {
          knobs.calls.view++
          requireCurrent()
          const used = last.get(id)
          return {
            endpointPlan: {}, endpoints: [], pick: picks.get(id) ?? 'auto', receipts: [],
            ...used === undefined ? {} : { active: used.endpointId },
            meters: { go: { eligible: true, checkedAt: 1 }, ollama: { eligible: true, checkedAt: 1 } },
          }
        },
        pick(id: string, value: Pick) {
          knobs.calls.pick++
          requireCurrent()
          picks.set(id, value)
        },
        owns(provider: string, model: string, id: string, purpose?: string) {
          knobs.calls.owns++
          if (!current() || knobs.disown === true) return false
          if (purpose !== undefined && knobs.ignoreOwnsPurpose !== true) {
            if (!purpose) return false
            const map = auxActive.get(`${id}\0auxiliary`)
            if (map === undefined) return false
            for (const [lease, heldPurpose] of map) {
              if (heldPurpose === purpose && lease.provider === provider && lease.model === model && lease.state === 'pending') return true
            }
            return false
          }
          const lease = active.get(id)
          return lease !== undefined && lease.provider === provider && lease.model === model && lease.state === 'pending'
        },
        project(id: string) {
          knobs.calls.project++
          requireCurrent()
          const running = active.get(id)
          const used = last.get(id)
          return {
            pick: picks.get(id) ?? 'auto',
            meters: { go: { eligible: true, checkedAt: 1 }, ollama: { eligible: true, checkedAt: 1 } },
            ...running !== undefined && running.state === 'pending' ? { active: dispatchOf(running) } : {},
            ...used === undefined ? {} : { lastDispatch: dispatchOf(used) },
          }
        },
      }
      installLiveAdapter(ctx as never, {
        async acquire(id: string, signal: AbortSignal, required?: string, purpose?: string) {
          requireCurrent()
          await knobs.slot?.(id, signal, purpose)
          signal.throwIfAborted()
          if (!current()) throw unavailable()
          const isAux = purpose !== undefined
          if (!isAux && active.has(id)) throw Error('请求已取消或此会话仍在处理中')
          const target = physical(id, required)
          const auxKey = `${id}\0auxiliary`
          const lease: Lease = {
            endpointId: `${target.route}-1`, provider: target.provider, model: target.model, route: target.route,
            baseURL: target.baseURL, state: 'pending',
            admit: () => current() && lease.state === 'pending'
              && (isAux ? auxActive.get(auxKey)?.has(lease) === true : active.get(id) === lease),
            finish: result => {
              if (isAux) {
                const map = auxActive.get(auxKey)
                if (map !== undefined) { map.delete(lease); if (!map.size) auxActive.delete(auxKey) }
              } else if (active.get(id) === lease) {
                active.delete(id)
              }
              if (lease.state === 'pending') lease.state = result.state
              record.state = lease.state
              if (!isAux) last.set(id, lease)
            },
          }
          const record = { sessionId: id, provider: lease.provider, state: lease.state as LeaseState }
          knobs.leases.push(record)
          if (isAux) {
            let map = auxActive.get(auxKey)
            if (map === undefined) { map = new Map(); auxActive.set(auxKey, map) }
            map.set(lease, purpose)
          } else {
            active.set(id, lease)
          }
          return lease
        },
      } as never)
      ctx.provide(SERVICE, access)
    },
  }
}

export function flashKnobs(): FlashKnobs {
  return { calls: { owns: 0, view: 0, project: 0, pick: 0 }, leases: [] }
}

let networkGuards = 0
let realFetch: typeof globalThis.fetch | undefined

/** Any `fetch` while a fixture is open is a test failure, never a request. */
function blockNetwork(): () => void {
  if (networkGuards++ === 0) {
    realFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input)
      throw new TypeError(`r6 agent fixture forbids network access (${url})`)
    }) as typeof globalThis.fetch
  }
  let released = false
  return () => {
    if (released) return
    released = true
    if (--networkGuards === 0 && realFetch !== undefined) {
      globalThis.fetch = realFetch
      realFetch = undefined
    }
  }
}

type SandboxModule = {
  SandboxPolicyService: unknown
  setSandboxMode: (session: unknown, mode: 'read-only' | 'workspace-write' | 'danger-full-access') => void
}
/** DSH's own sandbox policy service, as installed beside the bridge's dependencies. */
const SANDBOX_POLICY = new URL('../../../node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js', import.meta.url).href

export interface LiveHostOptions {
  /** Mount DSH's sandbox policy (default true) with this deployment mode (default `workspace-write`). */
  sandbox?: false | 'read-only' | 'workspace-write' | 'danger-full-access'
  /** Load one Smart Flash provision at start (default true). */
  flash?: boolean
  /** Mount the typert/connection services the desktop host's panel needs. */
  panel?: boolean
}

type Meta = CreateAgentOptions['meta']

/** The host: open sessions, load and unload Smart Flash, and read what each route was sent. */
export async function openLiveHost(options: LiveHostOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hb-r6-agent-'))
  const home = join(root, 'dsh-home')
  const work = join(root, 'work')
  await Promise.all([home, work].map(dir => mkdir(dir, { recursive: true })))
  const hadHome = Object.hasOwn(process.env, 'DSH_HOME')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const releaseNetwork = blockNetwork()
  const ctx = new Context()
  const handles = new Map<string, AgentHandle>()
  const knobs = flashKnobs()
  let flash: Fiber | undefined
  let sandbox: SandboxModule | undefined

  async function close(): Promise<void> {
    const errors: unknown[] = []
    for (const step of [
      () => Promise.all([...handles.values()].map(handle => handle.dispose())),
      () => ctx.fiber.dispose(),
      () => rm(root, { recursive: true, force: true, maxRetries: 3 }),
    ]) {
      try { await step() } catch (error) { errors.push(error) }
    }
    releaseNetwork()
    if (hadHome && previousHome !== undefined) process.env.DSH_HOME = previousHome
    else delete process.env.DSH_HOME
    if (errors.length > 0) throw new AggregateError(errors, 'r6 live fixture teardown failed')
  }

  try {
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' },
    })
    provideWorkingDirectoryFixture(ctx, work)
    const go = new WireAdapter(ctx, GO, 'Go 订阅回答')
    const ollama = new WireAdapter(ctx, OLLAMA, 'Ollama 订阅回答')
    const paid = new BilledAdapter(PAID.model, 'Paid Cloud')
    const official = new BilledAdapter(OFFICIAL.model, 'DeepSeek 官方')
    ctx.llm.registerAdapter([GO.provider], go)
    ctx.llm.registerAdapter([OLLAMA.provider], ollama)
    ctx.llm.registerAdapter([PAID.provider], paid)
    ctx.llm.registerAdapter([OFFICIAL.provider], official)
    if (options.sandbox !== false) {
      sandbox = await import(/* @vite-ignore */ SANDBOX_POLICY) as SandboxModule
      await ctx.plugin(sandbox.SandboxPolicyService as never, { mode: options.sandbox ?? 'workspace-write', workspaceRoot: work } as never)
    }
    if (options.panel === true) {
      const [TypertRegistry, RemoteAccess, TypertGateway, connection] = await Promise.all([
        import('@deepseek-ai/dsh-typert-registry'), import('@deepseek-ai/dsh-api-remote-access'),
        import('@deepseek-ai/dsh-api-gateway'), import('@deepseek-ai/dsh-client-connection'),
      ])
      await ctx.plugin(TypertRegistry.default)
      await ctx.plugin((inner: Context) => connection.apply(inner, { trustedHosts: [], maxRequestBodyBytes: 1024 * 1024 }))
      await ctx.plugin(RemoteAccess.default)
      await ctx.plugin(TypertGateway.default)
    }
    await mountAgentLoopTestHarness(ctx)

    const host = {
      ctx, go, ollama, paid, official, knobs, work, close,
      /** Every physical send the fixture saw, on any route. */
      sends(): Send[] {
        return [...go.wire, ...ollama.wire, ...paid.calls, ...official.calls]
      },
      async loadFlash(): Promise<void> {
        if (flash !== undefined) throw new Error('smart flash already loaded')
        flash = ctx.plugin(smartFlashPlugin(knobs))
        await flash
      },
      async unloadFlash(): Promise<void> {
        const fiber = flash
        flash = undefined
        await fiber?.dispose()
      },
      async open(id: string, agentOptions: { provider: string; model: string; reasoningEffort?: string } = LIVE, meta?: Meta) {
        const handle = await ctx.agents.create({
          sessionId: SessionId(id), agentOptions: agentOptions as never, meta: { cwd: work, ...meta },
        })
        handles.set(id, handle)
        return handle.agent
      },
      async dispose(id: string): Promise<void> {
        await handles.get(id)?.dispose()
        handles.delete(id)
      },
      setSandboxMode(id: string, mode: 'read-only' | 'workspace-write' | 'danger-full-access'): void {
        if (sandbox === undefined) throw new Error('no sandbox policy mounted')
        const session = ctx.sessions.get(SessionId(id))
        if (session === undefined) throw new Error(`session ${id} is not live`)
        sandbox.setSandboxMode(session, mode)
      },
    }
    if (options.flash !== false) await host.loadFlash()
    return host
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}

export type LiveHost = Awaited<ReturnType<typeof openLiveHost>>

export function recorder() {
  const events: Array<{ type: string; data: unknown }> = []
  return {
    events,
    emit: (type: string, data: unknown) => { events.push({ type, data }) },
    text: () => events.filter(event => event.type === 'text').map(event => (event.data as { delta: string }).delta).join(''),
    of: (type: string) => events.filter(event => event.type === type).map(event => event.data),
  }
}

export function userMessage(text: string) {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

export async function drain(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

export const never = () => new AbortController().signal
