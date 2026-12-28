import { Client, SdkError, SdkErrorCode } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { localizeCliText } from '../src/cli-i18n.ts'
import { diagnosticNextForCode, isDiagnosticId } from '../src/diagnostics.ts'
import { TERMINAL } from '../src/protocol.ts'

const programPath = fileURLToPath(new URL('./dsh-bridge.mjs', import.meta.url))
const recovery = '请核对同目录连接器文件是否完整，并使用 DSH 自带的 Node 24 重新运行或按 DEPLOY.md 重新同步连接器。'
export const aliasPattern = /^(?=.{1,48}$)[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{24}$/
export const idPattern = /^[\w.:-]{1,100}$/
const pairAgain = '在 DSH「桥接」面板复制连接名后重新配对。'
const reconcile = '在 DSH 核对原任务的回执，不要重发。'
const pairWindowMs = 10 * 60_000 // DesktopClient's subscription pairing window, not an RPC timeout.
const holdToolTimeoutMs = 6000
const waitTransferMarginMs = 10_000
const waitDefaultMs = 55_000
const waitEventDefaultMs = 15_000
const waitMaxMs = 600_000
const realDesktop = value => value?.target === 'desktop' && value.mode === 'subscription' && value.simulation === false
const states = new Set(['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'uncertain'])
export const realJob = (job, id) => job?.simulation === false && job.id === id && states.has(job.state)

const names = [
  'bridge_submit', 'bridge_status', 'bridge_list', 'bridge_wait', 'bridge_cancel',
  'bridge_route', 'bridge_pair', 'bridge_connection', 'bridge_disconnect', 'bridge_health',
]
const holdTools = new Set(['bridge_connection', 'bridge_health', 'bridge_status',
  'bridge_list', 'bridge_wait', 'bridge_route'])

// --hold is a read-only MCP endpoint, even if the paired host granted the
// diagnostic process write access. Project the public metadata at this last
// hop: result, free text, session IDs, and arbitrary SDK fields never pass.
const holdJobFields = [
  'id', 'requestId', 'state', 'simulation', 'error', 'startedAt', 'updatedAt', 'lastSeq',
  'activity', 'kind', 'action', 'trace', 'steps', 'phase', 'at', 'endpoint', 'gap',
  'items', 'value', 'ok', 'job', 'events', 'cursor', 'more', 'from', 'to',
  'seq', 'type', 'data', 'chars', 'status', 'route',
]
const holdRouteFields = [
  'simulation', 'protocol', 'mode', 'active', 'lastUsed', 'inFlight', 'lastDispatch', 'lastReceipt',
  'auxiliary', 'purpose', 'route', 'endpointId', 'admittedAt', 'state', 'input', 'output',
  'meters', 'go', 'ollama', 'eligible', 'reason', 'checkedAt', 'stale', 'lastAttemptAt',
  'windows', 'key', 'percent', 'status', 'resetsAt', 'includedUsd', 'allowanceUsd',
]

const confirmedStop = job => job.state === 'uncertain' && job.reviewed === true

// Wait groups are top-level only. Never pass the upstream arrays themselves:
// even a field allowlist would let arbitrary strings inside an array through.
function holdWaitBatch(value, ids) {
  const reply = {}
  for (const group of ['done', 'running', 'errors']) {
    if (!Array.isArray(value?.[group])) continue
    const rows = []
    reply[group] = rows
    for (const row of value[group]) {
      if (typeof row?.id !== 'string' || !ids.includes(row.id)) continue
      const id = isDiagnosticId(row.id) ? row.id : null
      const { state, error } = row
      if (group === 'errors') {
        if (error === 'WAIT_UNCONFIRMED' || diagnosticNextForCode(error)) rows.push({ id, error })
      } else if (group === 'running') {
        if (states.has(state) && !TERMINAL.has(state)) rows.push({ id, state })
      } else if (TERMINAL.has(state)) {
        const job = { id, state }
        if ('requestId' in row) job.requestId = null
        if (diagnosticNextForCode(error)) job.error = error
        if (confirmedStop(row)) job.reviewed = true
        rows.push(job)
      }
    }
  }
  return reply
}

function holdJobFilter(name, args, value) {
  function isJob(row) {
    if (name === 'bridge_wait') return row === value?.job
    if (name === 'bridge_list') return Array.isArray(value) && value.includes(row)
    if (name !== 'bridge_status') return false
    if (!Array.isArray(value?.items)) return row === value
    return value.items.some(item => item?.ok === true && row === item.value)
  }
  return function (field, item) {
    if (field === 'requestId') {
      return name === 'bridge_list' && item === args?.requestId && isDiagnosticId(item) ? item : null
    }
    if (field === 'id') return isDiagnosticId(item) ? item : null
    if (field === 'reviewed') return confirmedStop(this) && isJob(this) ? true : undefined
    if (item === value || Array.isArray(this) || holdJobFields.includes(field)) return item
  }
}

/**
 * Upstream timeout for one forwarded --hold call. A bridge_wait may legitimately wait up to
 * 600 s, so its budget follows the same defaults as the connector (55 s terminal/batch,
 * 15 s progress/event, or the explicit timeoutMs) plus transport margin. A timeout only
 * ends this wait; it never cancels the task. Other tools keep their original timeout.
 */
export function holdUpstreamTimeout(name, args = {}) {
  if (name !== 'bridge_wait') return holdToolTimeoutMs
  const explicit = args?.timeoutMs
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    const budget = Math.min(waitMaxMs, Math.max(0, Math.trunc(explicit)))
    return budget + waitTransferMarginMs
  }
  const batch = Array.isArray(args?.ids)
  const terminal = args?.until === 'terminal' || (args?.until === undefined && args?.after === undefined)
  const budget = !batch && !terminal ? waitEventDefaultMs : waitDefaultMs
  return budget + waitTransferMarginMs
}

/** Forward one read-only --hold tool call with its computed timeout. */
export function callHoldUpstream(client, name, args = {}) {
  return client.callTool({ name, arguments: args }, { timeout: holdUpstreamTimeout(name, args) })
}

/**
 * What --hold passes on from one upstream reply, even when the upstream connection may write.
 * A submitter's request key never travels unless this reader looked it up by that exact key;
 * a reply that is not JSON (an SDK error may quote the arguments) becomes a bare failure.
 */
export function holdReply(name, args, upstream) {
  let value
  try {
    value = JSON.parse(upstream?.content?.[0]?.text)
  } catch {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'bridge_command_failed' } }) }] }
  }
  let text
  if (upstream.isError) text = JSON.stringify(value, ['error', 'reason', 'code'])
  else if (name === 'bridge_route') text = JSON.stringify(value, holdRouteFields)
  else if (name === 'bridge_wait' && Array.isArray(args?.ids)) text = JSON.stringify(holdWaitBatch(value, args.ids))
  else text = JSON.stringify(value, holdJobFilter(name, args, value))
  return { ...(upstream.isError ? { isError: true } : {}), content: [{ type: 'text', text }] }
}

export class BridgeIssue extends Error {
  constructor(state, stage, message, next) {
    super(message)
    this.state = state
    this.stage = stage
    this.next = next
  }
}

const STDERR_TAIL_LIMIT = 4096
// Keep only the newest stderr window. Once the window slides past a line start, the first
// retained line may have lost its field name (e.g. `authorization: Basic ...`). Track that
// cut and drop the partial leading line before sanitizing so a long credential line cannot
// reappear as an unlabeled token in the tail.
export function createStderrTailCollector(limit = STDERR_TAIL_LIMIT) {
  let tail = ''
  let partialFirstLine = false
  return {
    push(chunk) {
      if (chunk === undefined || chunk === null) return
      const text = String(chunk)
      if (!text) return
      const combined = tail + text
      if (combined.length > limit) {
        const cut = combined.length - limit
        partialFirstLine = combined[cut - 1] !== '\n'
        tail = combined.slice(cut)
      } else {
        tail = combined
      }
    },
    read() {
      if (!partialFirstLine) return tail
      const newline = tail.indexOf('\n')
      return newline === -1 ? '' : tail.slice(newline + 1)
    },
  }
}

const authHeaderPattern = /((?:\\?["'])?(?:proxy[_-]?authorization|authorization|set[_-]?cookie|cookie)(?:\\?["'])?)\s*[:=]\s*([^\r\n]*)/gi
const diagnosticToken = /^(?:err|error|errno|status|code|reason|message|msg|signal|cause|exitCode|syscall|requestId|jobId)=[a-z0-9_.:+-]+$/i

// Only restore a trailing run of standalone diagnostic tokens. A comma or semicolon
// continues Digest parameters or Cookie pairs. An open quote keeps the rest private.
function diagnosticSuffix(value) {
  let quote = '', previousEnd = 0, start
  for (const { 0: word, index } of value.matchAll(/[^ \t]+/g)) {
    if (!quote && previousEnd && !/[,;=]/.test(value[previousEnd - 1]) && diagnosticToken.test(word)) {
      start ??= previousEnd
    } else {
      start = undefined
      for (let i = 0; i < word.length; i++) {
        const ch = word[i]
        if (ch === '\\') {
          if (!quote) return '' // Escaped outer quotes make the boundary ambiguous.
          i++
        } else if (quote) {
          if (ch === quote) {
            // An inner, unescaped Digest quote can look like the end of an outer string.
            if (i + 1 < word.length && !/[,;]/.test(word[i + 1])) return ''
            quote = ''
          }
        } else if (ch === '"' || ch === "'") {
          quote = ch
        }
      }
    }
    previousEnd = index + word.length
  }
  return start === undefined ? '' : value.slice(start)
}

function redactAuthHeaders(text) {
  return text.replace(authHeaderPattern, (_, name, value) => name + '=<redacted>' + diagnosticSuffix(value))
}

export function sanitizeStderrTail(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const stripped = raw
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer <redacted>')
  let text = redactAuthHeaders(stripped)
    .replace(
      // Closed quoted values swallow the whole value. Unclosed (truncated) quoted values keep
      // consuming whitespace-separated words (e.g. `authorization: "Basic dXNlcjpwYXNz`) until a
      // structural delimiter or a following `key=value` diagnostic token (e.g. `err=ECONNRESET`).
      /((?:\\?["'])?(?:authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|token|secret|password)(?:\\?["'])?)\s*[:=]\s*(?:\\"(?:[^"\\\r\n]|\\[^"\r\n])*\\"|\\"[^\s,;}\]"\r\n]*(?:[ \t]+(?![^\s,;}\]"\r\n]*=[^\s=])[^\s,;}\]"\r\n]+)*|\\'(?:[^'\\\r\n]|\\[^'\r\n])*\\'|\\'[^\s,;}\]'\r\n]*(?:[ \t]+(?![^\s,;}\]'\r\n]*=[^\s=])[^\s,;}\]'\r\n]+)*|"(?:[^"\\\r\n]|\\[^\r\n])*"|"[^\s,;}\]"'\r\n]*(?:[ \t]+(?![^\s,;}\]"'\r\n]*=[^\s=])[^\s,;}\]"'\r\n]+)*|'(?:[^'\\\r\n]|\\[^\r\n])*'|'[^\s,;}\]"'\r\n]*(?:[ \t]+(?![^\s,;}\]"'\r\n]*=[^\s=])[^\s,;}\]"'\r\n]+)*|[^\s,;'"`}\]]+)/gi,
      '$1=<redacted>',
    )
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '<redacted>')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_\w{10,}|glpat-[A-Za-z0-9_-]{10,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, '<redacted>')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '<redacted>')
    .replace(/file:\/\/\/[^\s"'`<>|]+/gi, '<path>')
    .replace(/[A-Za-z]:\\(?:Users|Documents and Settings)\\[^\s"'`<>|]+/gi, '<path>')
    .replace(/[A-Za-z]:\/(?:Users|Documents and Settings)\/[^\s"'`<>|]+/gi, '<path>')
    .replace(/\/(?:Users|home)\/[^\s"'`<>|]+/g, '<path>')
    .replace(/(配对码[：:\s]*)\d{6}/g, '$1<redacted>')
  const tailLines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(-2)
  const joined = tailLines.join(' | ')
  return joined.length > 240 ? joined.slice(-240) : joined
}

function startupIssue(error, stage, stderrTail = '') {
  const handshake = stage === 'initialize'
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
    const step = handshake ? 'MCP 握手' : '读取工具清单'
    return new BridgeIssue('mcp_no_reply', stage, `${step}时，连接器没按时回应。还没检查 DSH 和授权。`, '请稍后重查。')
  }
  const state = handshake ? 'mcp_not_loaded' : 'mcp_tools_mismatch'
  const summary = handshake ? 'Bridge 未完成 MCP 握手' : '未读到 Bridge 工具清单'
  const suffix = stderrTail ? '（子进程输出：' + stderrTail + '）' : ''
  const issue = new BridgeIssue(state, stage, summary + suffix + '。', recovery)
  if (stderrTail) {
    // A sanitized stderr tail can still contain free text. Keep it local.
    issue.stderrTail = stderrTail
    issue.reportMessage = summary + '。'
  }
  return issue
}

function pairingIssue(reason, stage) {
  if (['E_LINK_UNAVAILABLE', 'unreachable', 'host-closed'].includes(reason)) {
    return new BridgeIssue('host_unreachable', stage, '连接名对应的 DSH Host 不可达。', pairAgain)
  }
  if (reason === 'expired' || reason === 'revoked') {
    return new BridgeIssue('pair_expired', stage, reason === 'expired' ? '配对授权已过期。' : '配对授权已撤回。', pairAgain)
  }
  if (['LINK_LOST', 'E_LINK_REVOKED', 'E_LINK_CLOSED', 'E_LINK_DISCONNECTED', 'PAIR_EXPIRED', 'link-lost'].includes(reason)) {
    return new BridgeIssue('pair_expired', stage, '配对已断开或失效。', pairAgain)
  }
  if (['E_LINK_BUSY', 'ALREADY_PAIRING_OR_PAIRED', 'busy'].includes(reason)) {
    return new BridgeIssue('pair_busy', stage, '该连接已有配对或正在等待确认。', '在 DSH「桥接」面板核对当前连接。')
  }
  if (['E_LINK_TIMEOUT', 'E_LINK_REJECTED', 'pair-timeout', 'rejected'].includes(reason)) {
    return new BridgeIssue('pair_unconfirmed', stage, '配对未获确认。', pairAgain)
  }
  if (['E_LINK_PROTOCOL', 'protocol', 'unverified', 'unexpected-peer', 'device-key'].includes(reason)) {
    return new BridgeIssue('pair_unverified', stage, '对端未通过 DSH 身份核对。', pairAgain)
  }
  return new BridgeIssue('unpaired', stage, '未与 DSH 完成配对。', pairAgain)
}

/** One real subscription connector per invocation. Closing it releases its pairing. */
export class DesktopProbe {
  constructor(program = programPath, remembered = false, home = process.env.DSH_HOME, locale = 'zh') {
    this.locale = locale
    this.home = home
    this.program = program
    this.remembered = remembered
    this.client = new Client({ name: 'dsh-bridge-diagnostics', version: typeof __HB_VERSION__ === 'string' ? __HB_VERSION__ : '0.0.0-dev' },
      { versionNegotiation: { mode: 'legacy' } })
  }

  async open() {
    if (!await stat(this.program).then(s => s.isFile(), () => false)) {
      throw new BridgeIssue('mcp_not_loaded', 'launch', '未找到同目录的 dsh-bridge.mjs。', recovery)
    }
    // The SDK inherits neither the selected DSH home, XDG_RUNTIME_DIR, nor Electron's Node mode.
    // Chinese unless a client reads the connector through --hold: doctor.mjs recognizes the Chinese sentences and translates them itself.
    const env = { HB_LANG: this.locale }
    if (this.home) env.DSH_HOME = this.home
    if (typeof process.env.XDG_RUNTIME_DIR === 'string' && process.env.XDG_RUNTIME_DIR.length > 0) {
      env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR
    }
    if (process.versions.electron || process.env.ELECTRON_RUN_AS_NODE === '1') env.ELECTRON_RUN_AS_NODE = '1'
    const transport = new StdioClientTransport({
      command: process.execPath, args: this.remembered ? [this.program, '--remembered'] : [this.program],
      cwd: dirname(this.program), stderr: 'pipe', env,
    })
    const stderrCollector = createStderrTailCollector()
    transport.stderr?.on('data', chunk => { stderrCollector.push(chunk) })
    transport.stderr?.on('error', () => {})
    const drainStderr = () => new Promise(res => {
      const stream = transport.stderr
      if (!stream || stream.readableEnded || stream.destroyed) { res(); return }
      const done = () => { clearTimeout(timer); stream.off('end', done); stream.off('close', done); res() }
      const timer = setTimeout(done, 80)
      stream.once('end', done)
      stream.once('close', done)
    })
    try {
      await this.client.connect(transport, { timeout: 6000 })
    } catch (error) {
      if (!(error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)) await drainStderr()
      const tail = sanitizeStderrTail(stderrCollector.read())
      if (tail) this.stderrTail = tail
      throw startupIssue(error, 'initialize', tail)
    }
    this.version = this.client.getServerVersion()?.version
    let tools
    try {
      const listed = await this.client.listTools(undefined, { timeout: 5000 })
      tools = listed.tools
    } catch (error) {
      if (!(error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)) await drainStderr()
      const tail = sanitizeStderrTail(stderrCollector.read())
      if (tail) this.stderrTail = tail
      throw startupIssue(error, 'tools/list', tail)
    }
    this.toolCount = tools.length
    this.definitions = tools
    this.tools = new Map(tools.map(t => [t.name, t.inputSchema]))
    const empty = name => {
      const schema = this.tools.get(name)
      return schema?.type === 'object' && !(schema.required?.length)
    }
    if (tools.length !== names.length + Number(this.tools.has('bridge_events')) || names.some(name => !this.tools.has(name))
      || !empty('bridge_health') || !empty('bridge_connection')
      || this.tools.get('bridge_pair')?.properties?.alias?.type !== 'string'
      || !this.tools.get('bridge_pair')?.required?.includes('alias')
      || this.tools.get('bridge_status')?.properties?.id?.type !== 'string') {
      throw new BridgeIssue('mcp_tools_mismatch', 'tools/list', 'Bridge 工具数量、名称或必要参数与本版本不符。', recovery)
    }
    this.mcpLoaded = true
    await this.readConnection()
    await this.readHealth()
  }

  async call(tool, args = {}, timeout = 6000) {
    const name = 'bridge_' + tool
    let value, response
    try {
      response = await this.client.callTool({ name, arguments: args }, { timeout })
      value = JSON.parse(response.content[0].text)
    } catch {
      throw new BridgeIssue('rpc_failed', name, name + ' 未返回有效响应。',
        tool === 'status' ? reconcile : '重新运行检查，确认 Bridge 仍能响应。')
    }
    if (response.isError) {
      const reason = value?.error?.reason ?? value?.error?.code
      if (tool === 'health' && value?.diagnostics) {
        // A failed health probe is still an MCP error. Retain the structured
        // diagnosis for doctor without crediting an older successful probe.
        this.health = { ready: false, write: false, diagnostics: value.diagnostics }
        if (['disconnected', 'unavailable'].includes(value.diagnostics.state)) {
          this.connection = { ...this.connection, paired: false, pending: false, allowSend: false }
        }
        const issue = new BridgeIssue('probe_failed', name, 'DSH 健康查询未成功。', '稍后重查 bridge_health，不要重发任务。')
        issue.failure = value
        throw issue
      }
      if (['UNKNOWN_JOB', 'NOT_FOUND', 'not_found'].includes(reason)) {
        throw new BridgeIssue('job_not_found', name, '此连接下查不到该任务。', '在 DSH 核对原任务编号和绑定会话。')
      }
      if (reason === 'JOURNAL_BUSY') {
        throw new BridgeIssue('journal_busy', name, '记录正忙，本次操作未登记。',
          '稍后按原请求编号核对，不要换号重发。')
      }
      if (['PAIR_REQUIRED', 'E_LINK_REVOKED', 'E_LINK_CLOSED', 'E_LINK_DISCONNECTED', 'E_LINK_UNAVAILABLE',
        'ALREADY_PAIRING_OR_PAIRED'].includes(reason)) throw pairingIssue(reason, name)
      if (reason === 'READ_ONLY' || reason === 'ACTION_NOT_ALLOWED') {
        throw new BridgeIssue('not_authorized', name, '当前连接不允许此操作。', '在 DSH「桥接」面板核对授权。')
      }
      throw new BridgeIssue('rpc_failed', name, name + ' 未能完成。',
        tool === 'status' ? reconcile : '重新运行检查，确认 Bridge 仍能响应。')
    }
    return value
  }

  checkDesktop(value, stage) {
    if (!realDesktop(value)) {
      throw new BridgeIssue('wrong_mode', stage, '接到的不是 DSH Desktop 真实订阅连接器。', recovery)
    }
  }

  setConnection(value, stage) {
    this.checkDesktop(value, stage)
    if (['paired', 'pending', 'allowSend'].some(key => typeof value[key] !== 'boolean')
      || value.paired && value.pending) {
      throw new BridgeIssue('connection_fields_invalid', stage, '连接状态缺少必需字段或互相矛盾。', recovery)
    }
    this.connection = value
  }

  async readConnection(timeout) {
    this.setConnection(await this.call('connection', {}, timeout), 'bridge_connection')
  }

  async readHealth() {
    const health = await this.call('health')
    this.checkDesktop(health, 'bridge_health')
    if (this.connection.paired && health.paired === false
      && ['disconnected', 'unavailable'].includes(health.diagnostics?.state)) {
      this.connection = { ...this.connection, paired: false, pending: false, allowSend: false }
    }
    if (this.connection.paired && (typeof health.ready !== 'boolean'
      || health.ready && typeof health.write !== 'boolean')) {
      throw new BridgeIssue('health_fields_invalid', 'bridge_health', '已配对，但健康响应缺少就绪或授权字段。', recovery)
    }
    this.health = health
  }

  async bind(alias, showCode, signal) {
    if (this.connection.paired || this.connection.pending) {
      if (this.connection.alias !== alias) {
        throw new BridgeIssue('pair_mismatch', 'bridge_connection', '当前连接与指定连接名不一致。', '在 DSH 核对要检查的连接名。')
      }
      if (this.connection.paired) return
    }
    if (!showCode) {
      throw new BridgeIssue('pair_interactive', 'bridge_pair', '需要在交互式终端核对配对码。', '在终端重新运行带连接名的命令。')
    }
    if (!this.connection.pending) this.setConnection(await this.call('pair', { alias }), 'bridge_pair')
    const end = Date.now() + pairWindowMs
    let shown = false
    while (this.connection.pending && Date.now() < end) {
      if (!shown && /^\d{6}$/.test(this.connection.code ?? '')) {
        shown = true
        showCode(this.connection.code)
      }
      await delay(Math.min(750, Math.max(0, end - Date.now())), undefined, { signal })
      const remaining = end - Date.now()
      if (remaining <= 0) break
      await this.readConnection(Math.min(5000, remaining))
    }
    if (!this.connection.paired) {
      throw pairingIssue(this.connection.ended?.reason ?? this.connection.error
        ?? (this.connection.pending ? 'E_LINK_TIMEOUT' : undefined), 'bridge_pair')
    }
    if (this.connection.alias !== alias) {
      throw new BridgeIssue('pair_mismatch', 'bridge_pair', '完成配对的不是指定连接。', '在 DSH 核对要检查的连接名。')
    }
    await this.readHealth()
    if (!this.connection.paired) throw pairingIssue('LINK_LOST', 'bridge_health')
  }

  /** A client can initialize immediately; business reads need the verified pairing. */
  async hold(alias, showCode) {
    if (!this.connection.paired && !showCode) {
      throw new BridgeIssue('pair_interactive', 'bridge_pair', '需要在交互式终端核对配对码。', '在终端重新运行带连接名的命令。')
    }
    const transport = new StdioServerTransport()
    const tools = this.definitions.filter(tool => holdTools.has(tool.name)).map(tool => {
      if (tool.name !== 'bridge_route') return tool
      return { ...tool, description: localizeCliText('查询当前已绑定会话的线路。', this.locale), inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
    })
    const server = new McpServer({ name: 'dsh-bridge-doctor', version: this.version }, { capabilities: { tools: {} } })
    server.server.setRequestHandler('tools/list', async () => ({ tools }))
    server.server.setRequestHandler('tools/call', async ({ params: { name, arguments: args = {} } }) => {
      if (!holdTools.has(name) || name === 'bridge_route' && Object.keys(args).length !== 0 ||
          name === 'bridge_list' && args.requestId !== undefined && !isDiagnosticId(args.requestId)) {
        return { isError: true, content: [{ type: 'text', text: localizeCliText('长活诊断连接只接受当前会话的只读查询。', this.locale) }] }
      }
      if (name === 'bridge_connection' || name === 'bridge_health') {
        let value
        try {
          value = await this.call(name.slice(7), args)
        } catch (error) {
          if (!(error instanceof BridgeIssue) || error.state !== 'probe_failed') throw error
          const fields = ['error', 'code', 'reason', 'message', 'diagnostics', 'state', 'next', 'version', 'flashAvailable', 'capabilities', 'id', 'available']
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(error.failure, fields) }] }
        }
        this.checkDesktop(value, name)
        // Both replies may be DesktopClient.state() while pairing is pending.
        const { target, mode, simulation, paired, pending, ready, extended, waitingForUser } = value
        const safeWaiting = ['approval', 'question', 'other'].includes(waitingForUser) ? waitingForUser : undefined
        const publicState = { target, mode, simulation, paired, pending, allowSend: false, ready, write: false,
          ...(extended === true ? { extended } : {}),
          ...(safeWaiting === undefined ? {} : { waitingForUser: safeWaiting }) }
        return { content: [{ type: 'text', text: JSON.stringify(publicState) }] }
      }
      const upstream = await callHoldUpstream(this.client, name, args)
      return holdReply(name, args, upstream)
    })
    const opened = serveStdio(() => server, { transport })
    const closed = Promise.withResolvers()
    const onclose = transport.onclose
    transport.onclose = () => {
      try { onclose?.() } finally { closed.resolve() }
    }
    const stop = new AbortController()
    const observePeer = async () => {
      await this.bind(alias, showCode, stop.signal)
      if (showCode) console.error(localizeCliText('已配对 · MCP 只读 stdio 已开启；关闭输入或按 Ctrl+C 断开。', this.locale))
      while (!stop.signal.aborted) {
        await delay(3000, undefined, { signal: stop.signal })
        // The host treats the health RPC behind connection as a non-touch read.
        await this.readConnection()
        if (!this.connection.paired) throw pairingIssue(this.connection.ended?.reason ?? 'LINK_LOST', 'bridge_connection')
      }
    }
    try {
      await Promise.race([closed.promise, observePeer()])
    } finally {
      stop.abort()
      await opened.close()
    }
  }

  close() { return this.client.close() }
}

export function terminalPairCode() {
  // stdin/stdout can be reserved for MCP; only a real interactive stderr sees the code.
  if (!process.stderr.isTTY) return undefined
  return code => console.error('请本人在 ' + pairWindowMs / 60_000 + ' 分钟内到 DSH「桥接」面板核对并确认配对码：' + code)
}
