/**
 * Public event normalization and answer sanitization for the local T3 <-> DSH bridge.
 *
 * Security boundary:
 * - Never expose implicit chain-of-thought / reasoning blocks.
 * - Never leak message bodies, tool names, raw tool inputs/outputs, commands, or local paths in logs.
 * - Redact credentials, Bearer/API tokens, private keys, and local absolute paths from public answers.
 * - Bound CPU and memory on adversarial or oversized inputs (linear-time scans + strict length caps).
 */

import type {
  ContentBlock,
  SessionNotification,
  SessionUpdate,
  ToolCallStatus,
} from '@agentclientprotocol/sdk'

export type SafeEventPrimitive = string | number | boolean
export type SafeEventData = Record<string, SafeEventPrimitive>

export interface SafeEvent {
  type: string
  data: SafeEventData
  progress: boolean
}

/** Maximum characters scanned from untrusted raw text to prevent memory/CPU DoS. */
export const MAX_SCAN_CHARS = 200_000

/** Maximum characters returned by {@link publicAnswer}. */
export const MAX_ANSWER_CHARS = 32_000

function formatChars(count: number): string {
  return String(Math.max(0, Math.floor(count))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export const NOTICE_PREFIX = '\n\n…（输出已截断：'
const CHARS_FOLLOWUP = '剩下的请用户到 DSH 那个会话看，或用同一个 sessionId 追问，让它分段发来或写进文件'
const DUAL_FOLLOWUP = '请用户到 DSH 那个会话看已生成部分，并用同一个 sessionId 追问后续内容，让它分段发来或写进文件'
const MAX_TOKENS_CORE = '模型达到单轮长度上限，可带同一 sessionId 续问获取后续内容'

function charsBody(maxTokens: boolean, originalChars?: number, shownChars?: number, limitChars = MAX_ANSWER_CHARS): string {
  const limit = formatChars(limitChars)
  const scope = originalChars !== undefined && shownChars !== undefined
    ? `原文约 ${formatChars(originalChars)} 字，这里给了 ${formatChars(shownChars)} 字，回传上限 ${limit} 字`
    : `超过 ${limit} 字回传上限`
  return maxTokens ? `模型达到单轮长度上限，且${scope}；${DUAL_FOLLOWUP}` : `${scope}；${CHARS_FOLLOWUP}`
}

export const MAX_TOKENS_NOTICE = `${NOTICE_PREFIX}${MAX_TOKENS_CORE}）`

// Legacy notices written by versions before 0.4.88 (16,000-char limit), kept so upgraded journals stay recognized.
const LEGACY_TRUNCATION_NOTICE = '\n\n…（输出已截断：超过 16,000 字回传上限，完整回答保留在对应 DSH 会话中，可到 DSH 打开该会话查看全文）'
const LEGACY_MAX_TOKENS_AND_CHARS_NOTICE = '\n\n…（输出已截断：模型达到单轮长度上限，且超过 16,000 字回传上限；可到 DSH 会话查看已生成部分，并带同一 sessionId 续问获取后续内容）'
const REDACTED = '[REDACTED]'
const REDACTED_PRIVATE_KEY = '[REDACTED_PRIVATE_KEY]'
const REDACTED_PATH = '[REDACTED_PATH]'

const TOOL_CALL_STATUSES: ReadonlySet<ToolCallStatus> = new Set([
  'pending',
  'in_progress',
  'completed',
  'failed',
])

const ISO_CURRENCY_RE = /^[A-Z]{3}$/

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function own(record: UnknownRecord, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

function isToolCallStatus(value: unknown): value is ToolCallStatus {
  return typeof value === 'string' && TOOL_CALL_STATUSES.has(value as ToolCallStatus)
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
}

/**
 * Unwrap either a bare ACP {@link SessionUpdate} or a 1-level {@link SessionNotification} envelope.
 * Never copies `sessionId` or unknown wrapper fields into normalized events.
 */
function extractUpdateRecord(input: unknown): UnknownRecord | undefined {
  if (!isRecord(input)) return undefined
  if (typeof own(input, 'sessionUpdate') === 'string') return input
  const sessionId = own(input, 'sessionId')
  const nested = own(input, 'update')
  if (typeof sessionId === 'string' && isRecord(nested) && typeof own(nested, 'sessionUpdate') === 'string') {
    return nested
  }
  return undefined
}

function normalizeMessageChunk(raw: UnknownRecord): SafeEvent | undefined {
  const content = own(raw, 'content')
  if (!isRecord(content)) return undefined
  const blockType = own(content, 'type') as ContentBlock['type'] | unknown
  switch (blockType) {
    case 'text': {
      const text = own(content, 'text')
      if (typeof text !== 'string') return undefined
      const chars = text.length
      return {
        type: 'agent_message_chunk',
        data: { contentType: 'text', chars },
        progress: chars > 0,
      }
    }
    case 'image':
    case 'audio': {
      const data = own(content, 'data')
      if (typeof data !== 'string') return undefined
      return {
        type: 'agent_message_chunk',
        data: { contentType: blockType, chars: 0 },
        progress: data.length > 0,
      }
    }
    case 'resource_link': {
      const uri = own(content, 'uri')
      const name = own(content, 'name')
      if (typeof uri !== 'string' || typeof name !== 'string') return undefined
      return {
        type: 'agent_message_chunk',
        data: { contentType: 'resource_link', chars: 0 },
        progress: true,
      }
    }
    case 'resource': {
      const resource = own(content, 'resource')
      if (!isRecord(resource)) return undefined
      return {
        type: 'agent_message_chunk',
        data: { contentType: 'resource', chars: 0 },
        progress: true,
      }
    }
    default:
      return undefined
  }
}

function normalizeToolCall(raw: UnknownRecord): SafeEvent | undefined {
  const toolCallId = own(raw, 'toolCallId')
  if (toolCallId !== undefined && typeof toolCallId !== 'string') return undefined
  const rawStatus = own(raw, 'status')
  let status: ToolCallStatus
  if (rawStatus === undefined || rawStatus === null) {
    status = 'pending'
  } else if (isToolCallStatus(rawStatus)) {
    status = rawStatus
  } else {
    return undefined
  }
  return {
    type: 'tool_call',
    data: { status },
    progress: true,
  }
}

function normalizeToolCallUpdate(raw: UnknownRecord): SafeEvent | undefined {
  const toolCallId = own(raw, 'toolCallId')
  if (toolCallId !== undefined && typeof toolCallId !== 'string') return undefined
  const rawStatus = own(raw, 'status')
  if (!isToolCallStatus(rawStatus)) return undefined
  return {
    type: 'tool_call_update',
    data: { status: rawStatus },
    progress: true,
  }
}

function normalizeUsageUpdate(raw: UnknownRecord): SafeEvent | undefined {
  const used = own(raw, 'used')
  const size = own(raw, 'size')
  if (!isNonNegativeFiniteNumber(used) || !isNonNegativeFiniteNumber(size)) return undefined
  const data: SafeEventData = { used, size }
  const cost = own(raw, 'cost')
  if (isRecord(cost)) {
    const amount = own(cost, 'amount')
    const currency = own(cost, 'currency')
    if (
      typeof amount === 'number'
      && Number.isFinite(amount)
      && amount >= 0
      && typeof currency === 'string'
      && ISO_CURRENCY_RE.test(currency)
    ) {
      data.costAmount = amount
      data.costCurrency = currency
    }
  }
  return {
    type: 'usage_update',
    data,
    progress: false,
  }
}

/**
 * Project an untrusted ACP session update into safe, public progress metadata.
 *
 * Retains only:
 * - `agent_message_chunk`: closed content type + text character count (never message text/URI/data).
 * - `tool_call` / `tool_call_update`: closed execution status (never tool name, title, path, rawInput, rawOutput, or command content).
 * - `usage_update`: numeric token occupancy and optional validated ISO cost (`progress: false`).
 *
 * Drops `agent_thought_chunk`, `user_message_chunk`, `available_commands_update`, `config_option_update`,
 * `plan*`, `session_info_update`, `compaction*`, malformed payloads, and any unknown event.
 */
export function normalizeUpdate(update: unknown): SafeEvent | undefined {
  const raw = extractUpdateRecord(update)
  if (raw === undefined) return undefined
  const kind = own(raw, 'sessionUpdate') as SessionUpdate['sessionUpdate'] | SessionNotification['update']['sessionUpdate'] | string
  switch (kind) {
    case 'agent_message_chunk':
      return normalizeMessageChunk(raw)
    case 'tool_call':
      return normalizeToolCall(raw)
    case 'tool_call_update':
      return normalizeToolCallUpdate(raw)
    case 'usage_update':
      return normalizeUsageUpdate(raw)
    case 'agent_thought_chunk':
    default:
      return undefined
  }
}

// ---------------------------------------------------------------------------
// Public answer sanitization
// ---------------------------------------------------------------------------

/** Strip ANSI escape codes and non-printable control characters while keeping `\t` and `\n`. */
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

/**
 * Single-pass token regex for XML-like and model-specific thinking/reasoning block delimiters.
 * Bounded attribute length (`{0,120}`) prevents catastrophic backtracking.
 */
const THINK_TAG_RE = /<(\/?)(think|thinking|thought|thoughts|reasoning|redacted_reasoning|antthinking|inner_monologue|reflection|scratchpad|chain_of_thought)(?:\s+[^>\n]{0,120})?\s*>|<\|(?:(begin_of_)|(\/|end_of_))?(thought|thinking)\|>|<｜(?:(begin▁of▁)|(\/|end▁of▁))?thought｜>|\[(\/?)THINK\]/gi

function isHighSurrogate(code: number): boolean {
  return code >= 0xD800 && code <= 0xDBFF
}

function isWrappedInInlineBackticks(source: string, start: number, end: number): boolean {
  return start > 0 && end < source.length && source[start - 1] === '`' && source[end] === '`'
}

/** Count Markdown fenced code block toggles (` ``` ` or `~~~`) in a slice. */
function toggleFenceState(slice: string, inFence: boolean): boolean {
  let state = inFence
  let pos = 0
  while (pos <= slice.length) {
    const nl = slice.indexOf('\n', pos)
    const lineEnd = nl === -1 ? slice.length : nl
    const trimmed = slice.slice(pos, lineEnd).trimStart()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      state = !state
    }
    if (nl === -1) break
    pos = nl + 1
  }
  return state
}

interface ParsedThinkToken {
  isClose: boolean
  family: string
}

function classifyThinkToken(match: RegExpExecArray): ParsedThinkToken {
  if (match[2] !== undefined) {
    return { isClose: match[1] === '/', family: match[2].toLowerCase() }
  }
  if (match[5] !== undefined) {
    return { isClose: match[4] !== undefined, family: `pipe:${match[5].toLowerCase()}` }
  }
  if (match[0].startsWith('<｜')) {
    return { isClose: match[7] !== undefined, family: 'fullwidth:thought' }
  }
  return { isClose: match[8] === '/', family: 'bracket:think' }
}

/**
 * Strip thinking/reasoning blocks in strict O(N) time.
 * - Handles paired, nested, and unclosed thinking blocks.
 * - Handles DeepSeek-R1 style prompt-prefixed output where a stray closing `</think>`
 *   terminates leading implicit reasoning.
 * - Preserves backtick-escaped literal mentions such as `` `<think>` ``.
 */
function stripThinkingBlocks(input: string): string {
  THINK_TAG_RE.lastIndex = 0
  const out: string[] = []
  const stack: string[] = []
  let lastEmit = 0
  let inFence = false
  let sawClosedBlock = false

  let match: RegExpExecArray | null
  while ((match = THINK_TAG_RE.exec(input)) !== null) {
    const start = match.index
    const end = start + match[0].length
    if (isWrappedInInlineBackticks(input, start, end)) continue

    const token = classifyThinkToken(match)

    if (stack.length === 0) {
      const before = input.slice(lastEmit, start)
      inFence = toggleFenceState(before, inFence)
      if (!token.isClose) {
        out.push(before)
        stack.push(token.family)
        lastEmit = end
      } else if (!inFence) {
        if (!sawClosedBlock) {
          // Leading implicit reasoning closed by a stray closing tag (e.g., prompt-prefixed <think>).
          out.length = 0
          sawClosedBlock = true
        } else {
          out.push(before)
        }
        lastEmit = end
      }
    } else if (!token.isClose) {
      stack.push(token.family)
    } else {
      const idx = stack.lastIndexOf(token.family)
      if (idx !== -1) {
        stack.length = idx
        if (stack.length === 0) {
          sawClosedBlock = true
          lastEmit = end
        }
      }
    }
  }

  if (stack.length === 0) {
    out.push(input.slice(lastEmit))
  }
  return out.join('')
}

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY(?: BLOCK)?-----/gi
const PEM_END_RE = /-----END [A-Z0-9 -]{0,40}PRIVATE KEY(?: BLOCK)?-----/gi
const PEM_BODY_LINE_RE = /^(?:[A-Za-z0-9+/=]{16,}|(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset):[^\n]*)$/
const MAX_PEM_SPAN_CHARS = 16_384

interface Span {
  start: number
  end: number
}

function findNextRegexSpan(re: RegExp, input: string, from: number): Span | null {
  re.lastIndex = from
  const match = re.exec(input)
  return match === null ? null : { start: match.index, end: match.index + match[0].length }
}

/**
 * Redact complete and truncated PEM / OpenSSH / PGP private key blocks in strict O(N) time.
 */
function redactPrivateKeys(input: string): string {
  PEM_BEGIN_RE.lastIndex = 0
  const out: string[] = []
  let cursor = 0
  let cachedEnd: Span | null | undefined = undefined
  let match: RegExpExecArray | null

  while ((match = PEM_BEGIN_RE.exec(input)) !== null) {
    const start = match.index
    if (start < cursor) continue
    out.push(input.slice(cursor, start))
    const afterBegin = start + match[0].length

    if (cachedEnd === undefined || (cachedEnd !== null && cachedEnd.start < afterBegin)) {
      cachedEnd = findNextRegexSpan(PEM_END_RE, input, afterBegin)
    }

    // Check if another BEGIN marker precedes the next END (meaning this first BEGIN was truncated).
    let nextBeginBeforeEnd = false
    if (cachedEnd !== null && cachedEnd.start - afterBegin <= MAX_PEM_SPAN_CHARS) {
      const savedIndex = PEM_BEGIN_RE.lastIndex
      const nextBegin = findNextRegexSpan(PEM_BEGIN_RE, input, afterBegin)
      PEM_BEGIN_RE.lastIndex = savedIndex
      nextBeginBeforeEnd = nextBegin !== null && nextBegin.start < cachedEnd.start
    }

    if (cachedEnd !== null && cachedEnd.start - afterBegin <= MAX_PEM_SPAN_CHARS && !nextBeginBeforeEnd) {
      out.push(REDACTED_PRIVATE_KEY)
      cursor = cachedEnd.end
      cachedEnd = undefined
      PEM_BEGIN_RE.lastIndex = cursor
      continue
    }

    // Truncated private key without a matching END marker: consume PEM metadata and base64 lines.
    let pos = afterBegin
    if (input.slice(pos, pos + 2) === '\\n') {
      const nextQuote = input.indexOf('"', pos)
      pos = nextQuote === -1 ? input.length : nextQuote
    } else {
      while (pos < input.length) {
        const nl = input.indexOf('\n', pos)
        const lineEnd = nl === -1 ? input.length : nl
        const line = input.slice(pos, lineEnd).trim()
        if (pos === afterBegin && line.length === 0) {
          pos = nl === -1 ? input.length : nl + 1
          continue
        }
        if (line.length === 0 || PEM_BODY_LINE_RE.test(line)) {
          if (line.length === 0 && pos > afterBegin + 1) {
            break
          }
          pos = nl === -1 ? input.length : nl + 1
          continue
        }
        break
      }
    }

    out.push(REDACTED_PRIVATE_KEY)
    cursor = pos
    PEM_BEGIN_RE.lastIndex = cursor
  }

  out.push(input.slice(cursor))
  return out.join('')
}

/** Placeholder/type words that must not be mistaken for actual secrets. */
const NON_SECRET_VALUES: ReadonlySet<string> = new Set([
  'string', 'number', 'boolean', 'unknown', 'undefined', 'null', 'true', 'false',
  'void', 'never', 'object', 'record', 'any',
  'token', 'tokens', 'secret', 'password', 'passwd', 'apikey', 'api_key', 'api-key',
  'header', 'scheme', 'schema', 'auth', 'authentication', 'authorization', 'format', 'prefix',
  'bearer', 'basic', 'digest', 'cookie', 'credential', 'credentials',
  'redacted', 'example', 'placeholder', 'changeme', 'your_api_key', 'your-api-key',
  'your_token', 'your-token', 'your_secret', 'your-secret', 'xxx', 'xxxx', '******', '...',
])

function isPlaceholderValue(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return true
  if (trimmed === REDACTED || trimmed === REDACTED_PRIVATE_KEY || trimmed === REDACTED_PATH) return true
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return true
  if (trimmed.startsWith('${') || trimmed.startsWith('$') || /^process\.env\b/i.test(trimmed)) return true
  if (/^\*+$/.test(trimmed) || /^\.+$/.test(trimmed)) return true
  return NON_SECRET_VALUES.has(trimmed.toLowerCase())
}

const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]{1,15}:\/\/)([^/\s:@"'`<>]{0,64}):([^/\s@"'`<>]{1,128})@/gi
const AUTH_HEADER_RE = /(["']?\b(?:Proxy-)?Authorization["']?\s*:\s*["']?)(Bearer|Basic|Token|ApiKey|API-Key|Digest)([ \t]+)([A-Za-z0-9._~+/=-]{4,})/gi
const API_KEY_HEADER_RE = /(["']?\b(?:X-(?:API|Auth|Access|Secret|Session)[-_]?(?:Key|Token)|API[-_]Key)["']?\s*:[ \t]*["']?)([A-Za-z0-9._~+/=-]{6,})/gi
const COOKIE_HEADER_RE = /(["']?\b(?:Set-)?Cookie["']?\s*:[ \t]*["']?)([A-Za-z0-9_.-]+=[^\n;`"']{4,}(?:;[ \t]*[^\n`"']+)?)/gi
const STANDALONE_BEARER_RE = /\b(Bearer)([ \t]+)([A-Za-z0-9._~+/=-]{6,})/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g
const VENDOR_KEY_RE = /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-|live-|test-)?[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|LTAI[A-Za-z0-9]{12,}|AKLT[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g

/**
 * Matches secret-bearing key-value pairs in env, JSON, YAML, TOML, query strings, and CLI flags.
 * Deliberately excludes token counters (`max_tokens`, `total_tokens`, `prompt_tokens`, etc.).
 */
const KV_SECRET_NAME = '(?:[A-Za-z0-9_.-]{0,32}?(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|session[_-]?key|signing[_-]?key|master[_-]?key|encryption[_-]?key|client[_-]?secret|app[_-]?secret|webhook[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|id[_-]?token|session[_-]?token|csrf[_-]?token|api[_-]?token|bot[_-]?token|pat[_-]?token|secret|password|passwd|apikey|accesstoken|refreshtoken|authtoken|clientsecret|privatekey))'
const KV_QUOTED_RE = new RegExp(`(?<![A-Za-z0-9_.-])(["'\`]?${KV_SECRET_NAME}["'\`]?[ \\t]*[:=][ \\t]*)(["'])([^"'\\n]{6,256})\\2`, 'gi')
const KV_UNQUOTED_RE = new RegExp(`(?<![A-Za-z0-9_.-])((?:--)?${KV_SECRET_NAME}[ \\t]*[:=][ \\t]*)([A-Za-z0-9._~+/!@#$%^*=-]{8,256})(?=$|[\\s,&;'"\`\\)\\]\\}])`, 'gi')
const CLI_SPACE_SECRET_RE = /(--(?:api-key|token|access-token|secret|password|passwd|auth-token)[ \t]+)(["']?)([A-Za-z0-9._~+/!@#$%^*=-]{8,256})\2(?=$|[\s,&;)])/gi

const NON_SECRET_KEY_RE = /(?:^|[_.-])(?:max|min|total|input|output|prompt|completion|cached|reasoning|used|context)[_-]?tokens?$|tokens?[_-]?(?:count|limit|used|meter|budget|window)$/i
const TRAILING_TOKEN_PUNCT_RE = /[.,;:!?]+$/

function redactTokenKeepingTrailingPunct(token: string): string {
  const punct = TRAILING_TOKEN_PUNCT_RE.exec(token)?.[0] ?? ''
  return `${REDACTED}${punct}`
}

function redactSecrets(input: string): string {
  let out = input
  out = out.replace(URL_CREDENTIALS_RE, (_m, scheme: string) => `${scheme}${REDACTED}@`)
  out = out.replace(AUTH_HEADER_RE, (full, prefix: string, scheme: string, sp: string, token: string) => {
    const clean = token.replace(TRAILING_TOKEN_PUNCT_RE, '')
    return clean.length < 4 || isPlaceholderValue(clean) ? full : `${prefix}${scheme}${sp}${redactTokenKeepingTrailingPunct(token)}`
  })
  out = out.replace(API_KEY_HEADER_RE, (full, prefix: string, value: string) => {
    const clean = value.replace(TRAILING_TOKEN_PUNCT_RE, '')
    return clean.length < 6 || isPlaceholderValue(clean) ? full : `${prefix}${redactTokenKeepingTrailingPunct(value)}`
  })
  out = out.replace(COOKIE_HEADER_RE, (_m, prefix: string) => `${prefix}${REDACTED}`)
  out = out.replace(STANDALONE_BEARER_RE, (full, bearer: string, sp: string, token: string) => {
    const clean = token.replace(TRAILING_TOKEN_PUNCT_RE, '')
    return clean.length < 6 || isPlaceholderValue(clean) ? full : `${bearer}${sp}${redactTokenKeepingTrailingPunct(token)}`
  })
  out = out.replace(JWT_RE, REDACTED)
  out = out.replace(VENDOR_KEY_RE, REDACTED)
  // Every KV/CLI secret name below contains at least one of these words; skip the costly
  // backtracking key-name patterns on Chinese prose and code that cannot possibly match.
  if (/key|secret|token|pass/i.test(out)) {
    out = out.replace(KV_QUOTED_RE, (full, prefix: string, quote: string, value: string) => {
      const keyPart = prefix.replace(/["'`:\s=]+/g, '')
      if (NON_SECRET_KEY_RE.test(keyPart) || isPlaceholderValue(value)) return full
      // Preserve Chinese prose inside quotes (e.g., `"password": "请输入管理员密码"`).
      if (/[\u4E00-\u9FFF]/.test(value)) return full
      return `${prefix}${quote}${REDACTED}${quote}`
    })
    out = out.replace(KV_UNQUOTED_RE, (full, prefix: string, value: string) => {
      const keyPart = prefix.replace(/^--/, '').replace(/[:\s=]+/g, '')
      const clean = value.replace(TRAILING_TOKEN_PUNCT_RE, '')
      if (NON_SECRET_KEY_RE.test(keyPart) || clean.length < 8 || isPlaceholderValue(clean)) return full
      return `${prefix}${redactTokenKeepingTrailingPunct(value)}`
    })
    out = out.replace(CLI_SPACE_SECRET_RE, (full, prefix: string, quote: string, value: string) => {
      const clean = value.replace(TRAILING_TOKEN_PUNCT_RE, '')
      return clean.length < 8 || isPlaceholderValue(clean) ? full : `${prefix}${quote}${redactTokenKeepingTrailingPunct(value)}${quote}`
    })
  }
  return out
}

/**
 * Truncate sanitized Markdown cleanly within {@link MAX_ANSWER_CHARS}, avoiding split
 * UTF-16 surrogate pairs and unclosed fenced code blocks.
 */
function truncatePublicAnswer(text: string, wasInputTruncated: boolean, originalChars?: number): string {
  if (text.length === 0) return ''
  if (!wasInputTruncated && text.length <= MAX_ANSWER_CHARS) return text
  // Only report approximate original length when it genuinely exceeds MAX_ANSWER_CHARS.
  const reportedOriginal = originalChars !== undefined && originalChars > MAX_ANSWER_CHARS ? originalChars : undefined
  return fitWithNotice(
    text,
    shown => `${NOTICE_PREFIX}${charsBody(false, reportedOriginal, reportedOriginal !== undefined ? shown : undefined)}）`,
  )
}

/**
 * Produce a safe public answer suitable for display across the T3 <-> DSH bridge.
 *
 * - Strips implicit chain-of-thought / thinking blocks (`<think>`, `<reasoning>`, DeepSeek thought tokens, etc.).
 * - Redacts PEM/OpenSSH/PGP private keys, Bearer/Authorization headers, JWTs, common API keys,
 *   URL credentials and key-value secret assignments.
 * - Keeps local paths (0.2.21): only a connection allowed to send work gets answers, it runs on this computer, and
 *   without them it cannot tell which files were changed.
 * - Preserves normal Chinese technical answers and Markdown formatting.
 * - Caps scan work and output length to resist adversarial oversized payloads.
 */
export function publicAnswer(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return ''

  let wasInputTruncated = false
  let unscannedChars = 0
  let working = text
  if (working.length > MAX_SCAN_CHARS) {
    let scanCut = MAX_SCAN_CHARS
    if (isHighSurrogate(working.charCodeAt(scanCut - 1))) scanCut -= 1
    unscannedChars = working.length - scanCut
    working = working.slice(0, scanCut)
    wasInputTruncated = true
  }

  working = working
    .replace(/\r\n?/g, '\n')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CONTROL_CHAR_RE, '')

  working = stripThinkingBlocks(working)
  working = redactPrivateKeys(working)
  working = redactSecrets(working)
  working = working.replace(/\n{3,}/g, '\n\n').trim()

  return truncatePublicAnswer(working, wasInputTruncated, working.length + unscannedChars)
}

interface ParsedTruncation {
  readonly reasons: readonly ('max_tokens' | 'max_chars')[]
  readonly index: number
  readonly originalChars?: number
  readonly shownChars?: number
  readonly limitChars?: number
}

const COUNT_NUM = '(\\d{1,3}(?:,\\d{3})*|\\d{1,12})'
const DYNAMIC_CHARS_RE = new RegExp(
  `^\\n\\n…（输出已截断：(?:原文约 ${COUNT_NUM} 字，这里给了 ${COUNT_NUM} 字，回传上限 ${COUNT_NUM} 字|超过 ${COUNT_NUM} 字回传上限)；${CHARS_FOLLOWUP}）$`,
)
const DYNAMIC_DUAL_RE = new RegExp(
  `^\\n\\n…（输出已截断：模型达到单轮长度上限，且(?:原文约 ${COUNT_NUM} 字，这里给了 ${COUNT_NUM} 字，回传上限 ${COUNT_NUM} 字|超过 ${COUNT_NUM} 字回传上限)；${DUAL_FOLLOWUP}）$`,
)

function parseCount(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw.replaceAll(',', ''))
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function parseTruncationNotice(text: string | undefined): ParsedTruncation | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined
  const index = text.lastIndexOf(NOTICE_PREFIX)
  if (index === -1 || text.length - index > 260) return undefined
  const tail = text.slice(index)

  if (tail === MAX_TOKENS_NOTICE) {
    return { reasons: ['max_tokens'], index }
  }
  if (tail === LEGACY_MAX_TOKENS_AND_CHARS_NOTICE) {
    return { reasons: ['max_tokens', 'max_chars'], index, limitChars: 16_000 }
  }
  if (tail === LEGACY_TRUNCATION_NOTICE) {
    return { reasons: ['max_chars'], index, limitChars: 16_000 }
  }
  const dual = DYNAMIC_DUAL_RE.exec(tail)
  if (dual) {
    return {
      reasons: ['max_tokens', 'max_chars'],
      index,
      originalChars: parseCount(dual[1]),
      shownChars: parseCount(dual[2]),
      limitChars: parseCount(dual[3] ?? dual[4]),
    }
  }
  const chars = DYNAMIC_CHARS_RE.exec(tail)
  if (chars) {
    return {
      reasons: ['max_chars'],
      index,
      originalChars: parseCount(chars[1]),
      shownChars: parseCount(chars[2]),
      limitChars: parseCount(chars[3] ?? chars[4]),
    }
  }
  return undefined
}

/** Detect all truncation reasons carried by a sanitized public answer (including legacy 16,000-char notices). */
export function truncatedReasonsOf(text: string | undefined): readonly ('max_tokens' | 'max_chars')[] {
  return parseTruncationNotice(text)?.reasons ?? []
}

/** Detect whether a sanitized public answer carries a known truncation notice (including legacy 16,000-char notices). */
export function truncatedReasonOf(text: string | undefined): 'max_tokens' | 'max_chars' | undefined {
  const reasons = parseTruncationNotice(text)?.reasons
  if (!reasons || reasons.length === 0) return undefined
  return reasons.includes('max_tokens') ? 'max_tokens' : 'max_chars'
}

/** Single source of truth for `fullResultHint` across Runner (`status`/`wait`) and job-api (`batch_limit`). */
export function fullResultHintOf(text: string | undefined, batchOmitted = false): string | undefined {
  const parsed = parseTruncationNotice(text)
  if (!batchOmitted) {
    if (!parsed) return undefined
    const hasTokens = parsed.reasons.includes('max_tokens')
    if (parsed.reasons.includes('max_chars')) {
      return `输出已截断：${charsBody(hasTokens, parsed.originalChars, parsed.shownChars, parsed.limitChars ?? MAX_ANSWER_CHARS)}。`
    }
    return `输出已截断：${MAX_TOKENS_CORE}。`
  }
  if (!parsed) {
    return '批量回执超过 512 KiB 回传上限已省略，请用 bridge_status({id}) 按单任务号取回完整结果。'
  }
  const hasTokens = parsed.reasons.includes('max_tokens')
  if (!parsed.reasons.includes('max_chars')) {
    return `批量回执超过 512 KiB 回传上限已省略，且模型达到单轮长度上限；请用 bridge_status({id}) 单查已生成部分，可带同一 sessionId 续问获取后续内容。`
  }
  const limit = formatChars(parsed.limitChars ?? MAX_ANSWER_CHARS)
  const detail = parsed.originalChars !== undefined
    ? `原文约 ${formatChars(parsed.originalChars)} 字、回传上限 ${limit} 字`
    : `超过 ${limit} 字回传上限`
  const singlePart = parsed.shownChars !== undefined ? `前 ${formatChars(parsed.shownChars)} 字` : '截断后的部分'
  if (hasTokens) {
    return `批量回执超过 512 KiB 回传上限已省略，且模型达到单轮长度上限、${detail}；用 bridge_status({id}) 单查只能取回${singlePart}，${DUAL_FOLLOWUP}。`
  }
  return `批量回执超过 512 KiB 回传上限已省略，且${detail}；用 bridge_status({id}) 单查只能取回${singlePart}，${CHARS_FOLLOWUP}。`
}

function fitWithNotice(body: string, buildNotice: (shown: number) => string): string {
  const fenceClose = '\n```'
  let source = body
  if (source.endsWith(fenceClose)) {
    const withoutClose = source.slice(0, -fenceClose.length)
    if (toggleFenceState(withoutClose, false)) source = withoutClose
  }

  const fullFence = toggleFenceState(source, false) ? fenceClose : ''
  const fullNotice = buildNotice(source.length)
  if (source.length + fullFence.length + fullNotice.length <= MAX_ANSWER_CHARS) {
    return `${source}${fullFence}${fullNotice}`
  }

  // Use MAX_ANSWER_CHARS to bound formatted digit width so pass 2 never grows past MAX_ANSWER_CHARS.
  const maxNoticeLen = buildNotice(MAX_ANSWER_CHARS).length
  let maxBody = MAX_ANSWER_CHARS - maxNoticeLen
  if (maxBody <= 0) return buildNotice(0).slice(0, MAX_ANSWER_CHARS)

  let cut = Math.min(source.length, maxBody)
  if (cut > 0 && isHighSurrogate(source.charCodeAt(cut - 1))) cut -= 1
  let head = source.slice(0, cut).trimEnd()

  if (toggleFenceState(head, false)) {
    maxBody = MAX_ANSWER_CHARS - maxNoticeLen - fenceClose.length
    cut = Math.min(head.length, maxBody)
    if (cut > 0 && isHighSurrogate(head.charCodeAt(cut - 1))) cut -= 1
    head = head.slice(0, cut).trimEnd()
    return toggleFenceState(head, false)
      ? `${head}${fenceClose}${buildNotice(head.length)}`
      : `${head}${buildNotice(head.length)}`
  }
  return `${head}${buildNotice(head.length)}`
}

/** Append the max-tokens truncation notice to a sanitized answer while staying within MAX_ANSWER_CHARS. */
export function appendMaxTokensNotice(sanitized: string): string {
  if (typeof sanitized !== 'string' || sanitized.length === 0) return ''
  const parsed = parseTruncationNotice(sanitized)
  if (parsed?.reasons.includes('max_tokens')) return sanitized
  if (parsed?.reasons.includes('max_chars')) {
    const base = sanitized.slice(0, parsed.index)
    const orig = parsed.originalChars
    return fitWithNotice(base, shown => `${NOTICE_PREFIX}${charsBody(true, orig, orig !== undefined ? shown : undefined)}）`)
  }
  if (sanitized.length + MAX_TOKENS_NOTICE.length <= MAX_ANSWER_CHARS) {
    return `${sanitized}${MAX_TOKENS_NOTICE}`
  }
  const orig = sanitized.length
  return fitWithNotice(sanitized, shown => `${NOTICE_PREFIX}${charsBody(true, orig, shown)}）`)
}
