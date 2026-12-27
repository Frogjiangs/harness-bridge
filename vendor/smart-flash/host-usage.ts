/** What the native host records as the token usage of one simulated request.
 *
 * The in-process routes report one fixed metering sample, `SIM_USAGE`: 10,000 uncached plus
 * 40,000 cache-read input and 3,000 output. The session router accounts that sample (receipts,
 * list prices, the off-peak official ¥0.0228) before it lets the attempt's terminal chunk go.
 * Passed to the host unchanged, the sample reads as a 50,000-token prompt against the logical
 * model's 16,384-token window: the rc.2 token meter takes provider usage as context pressure,
 * occupancy and compaction baseline. The host therefore receives a projection of the request
 * that was actually sent: prompt = the logical request's messages and tool declarations,
 * output = the content actually streamed, both at the host meter's fixed density of four
 * characters per token, and no cache buckets (the cache split belongs to the receipt only).
 *
 * Only an exact copy of the fixed sample is projected, and only once the router has passed the
 * attempt's terminal chunk, i.e. after it settled the sample. Any other usage, such as an external
 * test adapter's metering or metering the router keeps as unknown, passes through untouched.
 */
import type { ContentBlock, GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { SIM_USAGE } from './mock.ts'

/** Fixed text density of the rc.2 host token meter (`dsh-token-meter` estimate.ts). */
export const CHARS_PER_TOKEN = 4

type Request = Pick<GenerateOptions, 'messages' | 'tools'>

const sampleKeys = Object.keys(SIM_USAGE).sort().join()
const tokens = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN)

/** True only for an exact copy of the in-process fixed sample, never for other metering. */
export function isSimSample(usage: TokenUsage): boolean {
  return Object.keys(usage).sort().join() === sampleKeys
    && (Object.keys(SIM_USAGE) as (keyof TokenUsage)[]).every(key => usage[key] === SIM_USAGE[key])
}

/** Characters of one streamed block as the model emitted it. */
function blockChars(block: ContentBlock): number {
  switch (block.type) {
    case 'text':
    case 'reasoning':
      return block.text.length
    case 'tool-call':
      return block.name.length + block.arguments.length
    default:
      return JSON.stringify(block).length
  }
}

/** Prompt tokens of the logical request as sent: its messages and tool declarations. */
export function projectedPromptTokens(request: Request): number {
  return tokens(JSON.stringify([request.messages, request.tools ?? []]).length)
}

/**
 * Pass `source` to the host, replacing the fixed sample by the host projection. The projection
 * goes out right before the terminal chunk, or at the end of a stream without one; a stream that
 * throws keeps it back. A later usage that is not the sample replaces it, as it does in the router.
 * @param request - the logical request the host sent.
 * @param source - the coordinator's stream for that request.
 */
export async function* projectHostUsage(request: Request, source: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
  let outputChars = 0
  let held = false
  const projection = (): StreamChunk => ({
    type: 'usage',
    usage: { inputTokens: projectedPromptTokens(request), outputTokens: tokens(outputChars) },
  })
  for await (const chunk of source) {
    if (chunk.type === 'usage') {
      held = isSimSample(chunk.usage)
      if (held) continue
    }
    if (chunk.type === 'block-end') outputChars += blockChars(chunk.block)
    if (chunk.type === 'finish' && held) {
      held = false
      yield projection()
    }
    yield chunk
  }
  if (held) yield projection()
}
