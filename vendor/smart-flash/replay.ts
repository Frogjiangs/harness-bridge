/** Flash 1214 · R3 T1 replay record.
 *
 * The session log only ever sees the logical route `smart-flash/flash-1214`.
 * Each successful physical response is stored as one logical envelope that
 * names its real source (route, physical provider, physical model, model
 * generation) and carries the physical adapter's own replay state untouched.
 * The per-block half stays at the envelope's top level, so the host assembler
 * keeps it aligned with the stored blocks.
 *
 * On the next request the bridge restores the physical state only for the same
 * route, provider, model and generation. Every other assistant message keeps
 * its provider-neutral content and loses its provider-private state. Cross-route
 * history may contain only block types already proven portable; anything else
 * blocks the migration instead of being guessed at or silently dropped.
 */
import type { FinishReason, ReplayEnvelope, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { MODEL, ROUTES, SIM_PROVIDER, SMART_PROVIDER, type Route } from './contracts.ts'

export const REPLAY_KIND = 'smart-flash'
export const REPLAY_VERSION = 1
/** Model generation (代次) a record is bound to; a record from another generation never restores. */
export const REPLAY_SNAPSHOT = '1214'

/** Response half of the logical envelope. Lossless JSON. */
export interface SmartReplayResponse {
  readonly kind: typeof REPLAY_KIND
  readonly version: typeof REPLAY_VERSION
  readonly snapshot: typeof REPLAY_SNAPSHOT
  readonly route: Route
  /** Physical provider route that produced the message. */
  readonly provider: string
  /** Physical model id that produced the message. */
  readonly model: string
  /** Response half of the physical envelope; present only when the physical route emitted replay state. */
  readonly inner?: { readonly response: unknown }
}

/** A validated logical envelope read back from history. */
export interface SmartReplay {
  readonly response: SmartReplayResponse
  readonly blocks?: readonly unknown[]
}

/**
 * Assistant block types that may migrate to another route without their
 * provider-private state. Only plain text has passed a full-history test.
 * Reasoning echo-back and tool-call ids stay on their own route until a
 * full-history test proves them portable; then add them here.
 */
export const PORTABLE_ASSISTANT_BLOCKS: ReadonlySet<string> = new Set(['text'])

export type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

const SUCCESS: ReadonlySet<string> = new Set(['stop', 'tool-calls', 'max-tokens'])

/** Whether a finish reason is a completed response that may carry replay state. */
export function isSuccess(reason: FinishReason): boolean {
  return SUCCESS.has(reason.kind)
}

/** The route whose simulated physical provider is `provider`, if any. */
export function routeOfProvider(provider: string): Route | undefined {
  return ROUTES.find(route => SIM_PROVIDER(route) === provider)
}

/** Whether `provider` is one of the managed physical routes. */
export function isSimProvider(provider: string): boolean {
  return routeOfProvider(provider) !== undefined
}

/**
 * Wrap the physical replay state of one successful response.
 * @param route - the physical route that answered.
 * @param state - the physical finish chunk's replay state, if any.
 * @returns the logical envelope stored on the logical assistant message.
 */
export function wrapReplay(route: Route, state: ReplayEnvelope | undefined): ReplayEnvelope {
  const response: SmartReplayResponse = {
    kind: REPLAY_KIND,
    version: REPLAY_VERSION,
    snapshot: REPLAY_SNAPSHOT,
    route,
    provider: SIM_PROVIDER(route),
    model: MODEL[route],
    ...state === undefined ? {} : { inner: { response: state.response } },
  }
  return state?.blocks === undefined ? { response } : { response, blocks: state.blocks }
}

/**
 * Rewrite one physical terminal chunk for the logical stream: a successful
 * finish carries the logical envelope, a failed or aborted one carries none.
 */
export function wrapFinish(chunk: FinishChunk, route: Route): FinishChunk {
  const { replayState, ...rest } = chunk
  return isSuccess(chunk.reason) ? { ...rest, replayState: wrapReplay(route, replayState) } : rest
}

/**
 * Last check at the logical boundary: only a valid logical envelope on a
 * successful finish reaches the session log.
 */
export function guardFinish(chunk: FinishChunk): FinishChunk {
  if (chunk.replayState === undefined) return chunk
  const { replayState, ...rest } = chunk
  return isSuccess(chunk.reason) && readReplay(replayState) !== undefined ? chunk : rest
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate a stored logical envelope. Anything malformed, from another
 * version, or naming an unknown route reads as `undefined`.
 */
export function readReplay(value: unknown): SmartReplay | undefined {
  if (!isRecord(value)) return undefined
  const response = value['response']
  const blocks = value['blocks']
  if (!isRecord(response)) return undefined
  if (response['kind'] !== REPLAY_KIND || response['version'] !== REPLAY_VERSION) return undefined
  if (typeof response['snapshot'] !== 'string') return undefined
  const route = response['route']
  if (typeof route !== 'string' || !(ROUTES as readonly string[]).includes(route)) return undefined
  if (typeof response['provider'] !== 'string' || typeof response['model'] !== 'string') return undefined
  if (response['inner'] !== undefined && !isRecord(response['inner'])) return undefined
  if (blocks !== undefined && !Array.isArray(blocks)) return undefined
  const read = response as unknown as SmartReplayResponse
  return blocks === undefined ? { response: read } : { response: read, blocks: blocks as readonly unknown[] }
}

/** Whether a record may restore its physical state on `route`. */
export function restoresOn(record: SmartReplayResponse, route: Route): boolean {
  return record.route === route
    && record.provider === SIM_PROVIDER(route)
    && record.model === MODEL[route]
    && record.snapshot === REPLAY_SNAPSHOT
}

/** The first reason an assistant message cannot migrate without its replay state, if any. */
function unportable(content: readonly { readonly type: string }[], index: number): string | undefined {
  for (const [at, block] of content.entries()) {
    if (!PORTABLE_ASSISTANT_BLOCKS.has(block.type)) {
      return `message ${index} block ${at} has type "${block.type}", not yet proven portable across routes`
    }
  }
  return undefined
}

/** History rewritten for one physical route. */
export interface HistoryProjection {
  readonly messages: readonly RequestMessage[]
  /** Assistant messages whose physical replay state was restored for this route. */
  readonly restored: number
  /** Assistant messages whose replay state was removed. */
  readonly stripped: number
  /** Why this history cannot migrate to the route; absent when it can. */
  readonly blocked?: string
}

/**
 * Rewrite the logical history for one physical route without touching content.
 * Same route: the physical source and replay state come back exactly. Any
 * other assistant message keeps its content and real source, never its
 * provider-private state, and must be portable.
 * @param messages - the logical request's messages (never mutated).
 * @param route - the physical route about to be sent.
 */
export function projectHistory(messages: readonly RequestMessage[], route: Route): HistoryProjection {
  let restored = 0
  let stripped = 0
  let blocked: string | undefined
  const projected = messages.map((message, index): RequestMessage => {
    if (message.role !== 'assistant') return message
    const source = message.source
    if (source.provider === SMART_PROVIDER) {
      const record = readReplay(source.replayState)
      if (record !== undefined && restoresOn(record.response, route)) {
        restored++
        const inner = record.response.inner
        const replayState: ReplayEnvelope | undefined = inner === undefined
          ? undefined
          : record.blocks === undefined ? { response: inner.response } : { response: inner.response, blocks: record.blocks }
        return Object.freeze({
          ...message,
          source: Object.freeze({
            kind: 'model' as const,
            provider: record.response.provider,
            model: record.response.model,
            ...replayState === undefined ? {} : { replayState },
          }),
        })
      }
      blocked ??= unportable(message.content, index)
      if (source.replayState !== undefined) stripped++
      return Object.freeze({
        ...message,
        source: Object.freeze({
          kind: 'model' as const,
          provider: record?.response.provider ?? source.provider,
          model: record?.response.model ?? source.model,
        }),
      })
    }
    blocked ??= unportable(message.content, index)
    // Physical history outside a logical record is never trusted for replay.
    if (isSimProvider(source.provider) && source.replayState !== undefined) {
      stripped++
      return Object.freeze({
        ...message,
        source: Object.freeze({ kind: 'model' as const, provider: source.provider, model: source.model }),
      })
    }
    // Native history: the runtime's adapter-ownership filter decides its replay state.
    return message
  })
  return {
    messages: Object.freeze(projected),
    restored,
    stripped,
    ...blocked === undefined ? {} : { blocked },
  }
}
