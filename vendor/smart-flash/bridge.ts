/** Flash 1214 · R3 T1 host bridge.
 *
 * Registers exactly one logical model, `smart-flash/flash-1214`, and serves it
 * from an `llm/stream` listener, before adapter projection. Per logical request:
 *
 * 1. Approve the controls against the logical model's static capability.
 * 2. Prove the checkpoint: a live session, a flush that a durability listener
 *    joined, and the persistence service observing the whole current log.
 *    Without that proof nothing is sent.
 * 3. Call the coordinator's `dispatch` exactly once. It alone chooses routes and
 *    any single safe handover. The bridge never retries.
 * 4. Each `invoke(route)` is one fresh `ctx.llm.prepareCall`, a capability
 *    re-check, a rebuilt inner request bound to this call by a one-time ticket,
 *    and one dispatch of that prepared call.
 *
 * Physical routes (`sf-mock-*`) admit only a request carrying a live ticket.
 * Cancellation of the outer request, early return by its consumer, and bridge
 * disposal all abort inner preparation and streams.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  LlmAdapter, LlmError, callConfigEquals, resolveRetryPolicy,
  type GenerateOptions, type LlmCallConfig, type LlmFailure, type LlmModelInfo, type LlmProviderInfo,
  type LlmResolvedModelInfo, type PreparedLlmCall, type RequestMessage, type ResolvedRetryPolicy, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { MODEL, ROUTES, SIM_PROVIDER, SMART_MODEL, SMART_PROVIDER, type Route } from './contracts.ts'
import { guardFinish, isSimProvider, projectHistory, wrapFinish, type FinishChunk } from './replay.ts'

/** One physical attempt on `route`; `signal` may cancel just this attempt. */
export type Invoke = (route: Route, signal?: AbortSignal, license?: () => boolean) => AsyncIterable<StreamChunk>
/** The coordinator. Called once per logical request; owns route choice and handover. */
export type Dispatch = (o: GenerateOptions, invoke: Invoke) => AsyncIterable<StreamChunk>

/** Codes the bridge puts on a terminal `finish` when it refuses to send. */
export const SMART_FLASH_CODES = {
  /** The logical adapter's own transport was reached. */
  DIRECT_STREAM: 'SMART_FLASH_DIRECT_STREAM',
  /** A physical route was called without a live bridge ticket. */
  UNLICENSED: 'SMART_FLASH_UNLICENSED',
  /** No sessionId, no session store, or the session is not live. */
  NO_SESSION: 'SMART_FLASH_NO_SESSION',
  /** Flush failed, no durability listener joined, or the stored prefix is not proven. */
  NOT_DURABLE: 'SMART_FLASH_NOT_DURABLE',
  /** Controls or the prepared route exceed the logical capability. */
  CAPABILITY: 'SMART_FLASH_CAPABILITY',
  /** History cannot migrate to the chosen route without guessing. */
  HISTORY: 'SMART_FLASH_HISTORY_INCOMPATIBLE',
  /** The logical call already ended or the bridge was disposed. */
  CLOSED: 'SMART_FLASH_CLOSED',
  /** A third physical send for one logical request. */
  SEND_LIMIT: 'SMART_FLASH_SEND_LIMIT',
  /** `invoke` named a route outside the contract. */
  UNKNOWN_ROUTE: 'SMART_FLASH_UNKNOWN_ROUTE',
} as const

/** Hard fuse: physical sends one logical request may make (first try plus one handover). */
export const MAX_SENDS_PER_CALL = 2

/** Logical route retry policy. The host never retries the logical model; handover belongs to `dispatch`. */
export const SMART_RETRY_POLICY: ResolvedRetryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'smart-flash')

/**
 * Static conservative capability of the logical model. It never changes
 * between steps because one route is briefly missing. Engineering initial
 * values for the isolated simulation:
 * - text input only;
 * - no reasoning effort, because no effort has been measured consistent on all three routes;
 * - the smallest context window any simulated route declares;
 * - an explicit output cap, so every send has a bounded cost.
 * Replace each value only with a three-route measurement.
 */
export const LOGICAL_MODEL: Readonly<LlmResolvedModelInfo> = Object.freeze({
  provider: SMART_PROVIDER,
  id: SMART_MODEL,
  name: 'Flash 1214 · 自动（隔离模拟）',
  description: '隔离模拟：只连接进程内模拟线路，不向任何真实服务发送推理请求，也不使用账户或凭据。',
  inputModalities: Object.freeze(['text' as const]),
  context: Object.freeze({ contextWindow: 16_384 }),
  defaultMaxTokens: 4_096,
})

/** Largest output cap the logical route will send. */
export const LOGICAL_MAX_OUTPUT = 8_192

function failure(code: string, message: string): LlmError {
  return LlmError.fromFailure({ code, message })
}

/** The logical adapter: a catalog entry with no transport of its own. */
export class SmartFlashAdapter extends LlmAdapter {
  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: LOGICAL_MODEL.name }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return SMART_RETRY_POLICY
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{
      provider,
      id: SMART_MODEL,
      name: LOGICAL_MODEL.name,
      ...LOGICAL_MODEL.description === undefined ? {} : { description: LOGICAL_MODEL.description },
      inputModalities: [...LOGICAL_MODEL.inputModalities ?? []],
    }])
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (model !== SMART_MODEL) {
      return Promise.reject(new LlmError(`provider "${provider}" serves only "${SMART_MODEL}"`, 'UNKNOWN_MODEL'))
    }
    const reasoning = LOGICAL_MODEL.reasoning
    return Promise.resolve({
      ...LOGICAL_MODEL,
      provider,
      inputModalities: [...LOGICAL_MODEL.inputModalities ?? []],
      ...LOGICAL_MODEL.context === undefined ? {} : { context: { ...LOGICAL_MODEL.context } },
      ...reasoning === undefined ? {} : {
        reasoning: {
          efforts: reasoning.efforts.map(effort => ({ ...effort })),
          ...reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort },
        },
      },
    })
  }

  /** Never a transport: reaching this means the bridge listener was bypassed. */
  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw failure(SMART_FLASH_CODES.DIRECT_STREAM,
      'smart-flash has no transport of its own; it is served only through the bridge listener')
  }
}

/** Minimal live-session surface the checkpoint gate reads. */
interface SessionLike { readonly id: string; readonly seq: number }
interface SessionStoreLike {
  get(id: string): SessionLike | undefined
  flush(session: SessionLike): Promise<boolean>
}
interface PersistenceLike {
  stat(id: string, options?: { signal?: AbortSignal }): Promise<{ readonly eventCount?: number } | undefined>
  open(id: string, access: 'read', options?: { signal?: AbortSignal }): Promise<{
    read(offset?: number, length?: number, options?: { signal?: AbortSignal }): Promise<{ readonly events: readonly { readonly seq: number }[] }>
    close(): Promise<void>
  }>
}

type Controls = Omit<LlmCallConfig, 'provider' | 'model'>

/** One logical request's lifetime: its abort signal, send count and live state. */
class CallScope {
  private readonly controller = new AbortController()
  private readonly unlink: () => void
  sends = 0
  closed = false

  constructor(outer: AbortSignal | undefined) {
    if (outer === undefined) {
      this.unlink = () => {}
    } else if (outer.aborted) {
      this.controller.abort(outer.reason)
      this.unlink = () => {}
    } else {
      const forward = (): void => this.controller.abort(outer.reason)
      outer.addEventListener('abort', forward, { once: true })
      this.unlink = () => outer.removeEventListener('abort', forward)
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  close(reason: unknown): void {
    if (this.closed) return
    this.closed = true
    this.unlink()
    if (!this.controller.signal.aborted) this.controller.abort(reason)
  }
}

interface Ticket {
  readonly scope: CallScope
  readonly provider: string
  readonly model: string
  readonly signal: AbortSignal
  readonly license: (() => boolean) | undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Serializable facts of any thrown value, preferring an attached LlmFailure. */
function failureOf(error: unknown): LlmFailure {
  if (typeof error === 'object' && error !== null) {
    const carried = (error as { failure?: unknown }).failure
    if (typeof carried === 'object' && carried !== null) {
      const { message, code } = carried as { message?: unknown; code?: unknown }
      if (typeof message === 'string' && message.length > 0 && typeof code === 'string' && code.length > 0) {
        return carried as LlmFailure
      }
    }
    if (error instanceof Error) {
      const code = (error as { code?: unknown }).code
      return {
        message: error.message.length > 0 ? error.message : 'smart-flash call failed',
        code: typeof code === 'string' && code.length > 0 ? code : error.name === 'AbortError' ? 'ABORTED' : 'UNKNOWN',
      }
    }
  }
  const text = String(error)
  return { message: text.length > 0 ? text : 'smart-flash call failed', code: 'UNKNOWN' }
}

function terminal(fact: LlmFailure, signal?: AbortSignal): FinishChunk {
  return {
    type: 'finish',
    reason: signal?.aborted === true || fact.code === 'ABORTED'
      ? { kind: 'aborted', failure: fact }
      : { kind: 'error', failure: fact },
  }
}

function refusal(code: string, message: string): FinishChunk {
  return terminal({ code, message })
}

function aborted(signal: AbortSignal): FinishChunk {
  const reason: unknown = signal.reason
  return terminal({ code: 'ABORTED', message: reason instanceof Error ? reason.message : 'smart-flash call aborted' }, signal)
}

async function* single(chunk: StreamChunk): AsyncGenerator<StreamChunk> {
  yield chunk
}

/**
 * Approve a logical request's controls: materialize the logical defaults and
 * refuse anything outside the static capability.
 * @returns the approved controls, or a refusal reason.
 */
function approve(outer: GenerateOptions): Controls | string {
  const reasoning = LOGICAL_MODEL.reasoning
  const reasoningEffort = outer.reasoningEffort ?? reasoning?.defaultEffort
  if (reasoningEffort !== undefined && reasoning?.efforts.some(effort => effort.id === reasoningEffort) !== true) {
    return `reasoning effort "${reasoningEffort}" is not a verified common Flash 1214 effort`
  }
  const maxTokens = outer.maxTokens ?? LOGICAL_MODEL.defaultMaxTokens
  if (maxTokens === undefined || !Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > LOGICAL_MAX_OUTPUT) {
    return `output cap ${String(maxTokens)} is outside 1..${LOGICAL_MAX_OUTPUT}`
  }
  return {
    maxTokens,
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
    ...outer.temperature === undefined ? {} : { temperature: outer.temperature },
    ...outer.stop === undefined ? {} : { stop: [...outer.stop] },
  }
}

/** Why a prepared physical call exceeds what the logical call approved, if it does. */
function capabilityProblem(prepared: PreparedLlmCall, requested: LlmCallConfig): string | undefined {
  if (!callConfigEquals(prepared.config, requested)) {
    return 'the route materialized controls the logical call did not approve'
  }
  const promised = LOGICAL_MODEL.context?.contextWindow
  if (promised !== undefined && prepared.context !== undefined && prepared.context.contextWindow < promised) {
    return `context window ${prepared.context.contextWindow} is below the logical ${promised}`
  }
  const modalities = prepared.inputModalities
  if (modalities !== undefined && !(LOGICAL_MODEL.inputModalities ?? []).every(m => modalities.includes(m))) {
    return 'the route lacks an input modality the logical model promises'
  }
  return undefined
}

/** The inner request: the logical request minus routing and controls, plus the prepared config. */
function innerRequest(
  outer: GenerateOptions,
  config: LlmCallConfig,
  messages: readonly RequestMessage[],
  signal: AbortSignal,
): GenerateOptions {
  const rest: Partial<GenerateOptions> = { ...outer }
  for (const key of ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop', 'signal', 'messages'] as const) {
    delete rest[key]
  }
  return Object.freeze({
    ...rest,
    ...config,
    messages: messages as RequestMessage[],
    signal,
  })
}

/**
 * Register the logical model and its `llm/stream` bridge on `ctx`. Both are
 * released with `ctx`'s fiber; release also aborts every live logical call.
 * @param ctx - the plugin context that owns the registration.
 * @param dispatch - the coordinator, called once per logical request.
 */
export function registerBridge(ctx: Context, dispatch: Dispatch): void {
  const tickets = new WeakMap<GenerateOptions, Ticket>()
  const live = new Set<CallScope>()
  let disposed = false

  ctx.llm.registerAdapter([SMART_PROVIDER], new SmartFlashAdapter())
  ctx.effect(() => () => {
    disposed = true
    const reason = failure(SMART_FLASH_CODES.CLOSED, 'smart-flash bridge disposed')
    for (const scope of live) scope.close(reason)
    live.clear()
  }, 'smart-flash bridge calls')

  /** Final license check at the real dispatch point of one minted inner request. */
  function admit(ticket: Ticket, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    if (disposed || ticket.scope.closed) {
      return single(refusal(SMART_FLASH_CODES.CLOSED, 'the logical call ended before this physical send'))
    }
    if (ticket.signal.aborted) return single(aborted(ticket.signal))
    if (options.provider !== ticket.provider || options.model !== ticket.model) {
      return single(refusal(SMART_FLASH_CODES.UNLICENSED, 'the ticket is bound to another route'))
    }
    if (ticket.license !== undefined && ticket.license() !== true) {
      return single(refusal(SMART_FLASH_CODES.UNLICENSED, 'authorization changed before this physical send'))
    }
    return next()
  }

  /** Prove the logged request prefix is stored before anything is sent. */
  async function checkpoint(outer: GenerateOptions, signal: AbortSignal): Promise<FinishChunk | undefined> {
    const id = outer.sessionId
    if (id === undefined) {
      return refusal(SMART_FLASH_CODES.NO_SESSION, 'the request names no session, so no checkpoint can be proven')
    }
    const sessions = ctx.get('sessions') as SessionStoreLike | undefined
    const session = sessions?.get(id)
    if (sessions === undefined || session === undefined) {
      return refusal(SMART_FLASH_CODES.NO_SESSION, `session "${id}" is not live in a session store`)
    }
    let joined: boolean
    try {
      joined = await sessions.flush(session)
    } catch (error: unknown) {
      return signal.aborted
        ? aborted(signal)
        : refusal(SMART_FLASH_CODES.NOT_DURABLE, `session "${id}" checkpoint flush failed: ${messageOf(error)}`)
    }
    if (signal.aborted) return aborted(signal)
    if (joined !== true) {
      return refusal(SMART_FLASH_CODES.NOT_DURABLE, `session "${id}" has no durability listener`)
    }
    const persistence = ctx.get('sessionPersistence') as PersistenceLike | undefined
    if (persistence === undefined) {
      return refusal(SMART_FLASH_CODES.NOT_DURABLE, 'no session persistence service can confirm the stored prefix')
    }
    const need = Number(session.seq)
    let stored: number
    try {
      const stat = await persistence.stat(id, { signal })
      if (stat === undefined) {
        stored = -1
      } else if (typeof stat.eventCount === 'number') {
        stored = stat.eventCount
      } else if (need === 0) {
        stored = 0
      } else {
        const handle = await persistence.open(id, 'read', { signal })
        try {
          const { events } = await handle.read(need - 1, 1, { signal })
          stored = events.length === 1 && Number(events[0]?.seq) === need - 1 ? need : 0
        } finally {
          await handle.close()
        }
      }
    } catch (error: unknown) {
      return signal.aborted
        ? aborted(signal)
        : refusal(SMART_FLASH_CODES.NOT_DURABLE, `session "${id}" stored prefix could not be read: ${messageOf(error)}`)
    }
    if (signal.aborted) return aborted(signal)
    if (stored < need) {
      return refusal(SMART_FLASH_CODES.NOT_DURABLE,
        stored < 0 ? `session "${id}" is not stored` : `session "${id}" stored ${stored} of ${need} logged events`)
    }
    return undefined
  }

  /**
   * One physical attempt: history check, fresh prepared call, capability
   * re-check, one ticketed send. Refusals before the send are one terminal
   * `finish` and zero wires. After the send the physical stream passes through
   * as the runtime emits it, except that a successful finish carries the
   * logical replay record. A bare end of stream stays bare, and a middleware
   * throw stays thrown, so `dispatch` can classify them.
   */
  async function* attempt(
    scope: CallScope,
    outer: GenerateOptions,
    approved: Controls,
    route: Route,
    own: AbortSignal | undefined,
    license: (() => boolean) | undefined,
  ): AsyncGenerator<StreamChunk> {
    if (!(ROUTES as readonly unknown[]).includes(route)) {
      yield refusal(SMART_FLASH_CODES.UNKNOWN_ROUTE, `unknown route "${String(route)}"`)
      return
    }
    if (disposed || scope.closed) {
      yield refusal(SMART_FLASH_CODES.CLOSED, 'the logical call has ended; invoke is no longer licensed')
      return
    }
    if (scope.sends >= MAX_SENDS_PER_CALL) {
      yield refusal(SMART_FLASH_CODES.SEND_LIMIT, `one logical request may send at most ${MAX_SENDS_PER_CALL} times`)
      return
    }
    scope.sends++
    let sent = false
    const signal = own === undefined ? scope.signal : AbortSignal.any([scope.signal, own])
    try {
      if (signal.aborted) {
        yield aborted(signal)
        return
      }
      const history = projectHistory(outer.messages, route)
      if (history.blocked !== undefined) {
        yield refusal(SMART_FLASH_CODES.HISTORY, `${route}: ${history.blocked}`)
        return
      }
      const requested: LlmCallConfig = { provider: SIM_PROVIDER(route), model: MODEL[route], ...approved }
      let prepared: PreparedLlmCall
      try {
        prepared = await ctx.llm.prepareCall(requested, signal)
      } catch (error: unknown) {
        yield terminal(failureOf(error), signal)
        return
      }
      const problem = capabilityProblem(prepared, requested)
      if (problem !== undefined) {
        yield refusal(SMART_FLASH_CODES.CAPABILITY, `${route}: ${problem}`)
        return
      }
      if (signal.aborted) {
        yield aborted(signal)
        return
      }
      if (disposed || scope.closed) {
        yield refusal(SMART_FLASH_CODES.CLOSED, 'the logical call ended before this physical send')
        return
      }
      const inner = innerRequest(outer, prepared.config, history.messages, signal)
      tickets.set(inner, { scope, provider: requested.provider, model: requested.model, signal, license })
      sent = true
      let iterator: AsyncIterator<StreamChunk>
      try {
        iterator = prepared.stream(inner)[Symbol.asyncIterator]()
      } catch (error: unknown) {
        tickets.delete(inner)
        yield terminal(failureOf(error), signal)
        return
      }
      let exhausted = false
      try {
        while (true) {
          let step: IteratorResult<StreamChunk>
          try {
            step = await iterator.next()
          } catch (error: unknown) {
            // The inner stream itself failed (middleware throw): it is finished; keep the throw.
            exhausted = true
            throw error
          }
          if (step.done === true) {
            exhausted = true
            return
          }
          if (step.value.type === 'finish') {
            // Finalize the physical adapter (sockets, settle hooks) before anyone sees the terminal chunk.
            exhausted = true
            await iterator.return?.()
            yield wrapFinish(step.value, route)
            return
          }
          yield step.value
        }
      } finally {
        tickets.delete(inner)
        if (!exhausted) await iterator.return?.()
      }
    } finally {
      if (!sent) scope.sends--
    }
  }

  /** Serve one logical request. */
  async function* serve(outer: GenerateOptions): AsyncGenerator<StreamChunk> {
    if (disposed) {
      yield refusal(SMART_FLASH_CODES.CLOSED, 'smart-flash bridge disposed')
      return
    }
    if (outer.model !== SMART_MODEL) {
      yield refusal('UNKNOWN_MODEL', `provider "${SMART_PROVIDER}" serves only "${SMART_MODEL}"`)
      return
    }
    const approved = approve(outer)
    if (typeof approved === 'string') {
      yield refusal(SMART_FLASH_CODES.CAPABILITY, approved)
      return
    }
    const scope = new CallScope(outer.signal)
    live.add(scope)
    try {
      if (scope.signal.aborted) {
        yield aborted(scope.signal)
        return
      }
      const refused = await checkpoint(outer, scope.signal)
      if (refused !== undefined) {
        yield refused
        return
      }
      const invoke: Invoke = (route, signal, license) => attempt(scope, outer, approved, route, signal, license)
      let iterator: AsyncIterator<StreamChunk>
      try {
        iterator = dispatch(outer, invoke)[Symbol.asyncIterator]()
      } catch (error: unknown) {
        yield terminal(failureOf(error), scope.signal)
        return
      }
      let exhausted = false
      try {
        while (true) {
          let step: IteratorResult<StreamChunk>
          try {
            step = await iterator.next()
          } catch (error: unknown) {
            exhausted = true
            yield terminal(failureOf(error), scope.signal)
            return
          }
          if (step.done === true) {
            exhausted = true
            yield terminal({ code: 'STREAM_CLOSED', message: 'dispatch ended without a terminal finish' }, scope.signal)
            return
          }
          if (step.value.type === 'finish') {
            // Close dispatch before the consumer moves on, so its cleanup runs first.
            exhausted = true
            await iterator.return?.()
            yield guardFinish(step.value)
            return
          }
          yield step.value
        }
      } finally {
        if (!exhausted) await iterator.return?.()
      }
    } finally {
      scope.close(failure(SMART_FLASH_CODES.CLOSED, 'logical call ended'))
      live.delete(scope)
    }
  }

  ctx.on('llm/stream', (options, next) => {
    const ticket = tickets.get(options)
    if (ticket !== undefined) {
      tickets.delete(options)
      return admit(ticket, options, next)
    }
    if (isSimProvider(options.provider)) {
      return single(refusal(SMART_FLASH_CODES.UNLICENSED,
        `direct request to "${options.provider}" without a bridge ticket`))
    }
    if (options.provider !== SMART_PROVIDER) return next()
    return serve(options)
  })
}
