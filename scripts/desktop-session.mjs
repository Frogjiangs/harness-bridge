#!/usr/bin/env node
import { Client, SdkError, SdkErrorCode } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { diagnosticNextForCode, isDiagnosticId } from '../src/diagnostics.ts'
import { TERMINAL } from '../src/protocol.ts'

const programPath = fileURLToPath(new URL('./dsh-bridge.mjs', import.meta.url))
const recovery = '请核对同目录连接器文件是否完整，并使用 DSH 自带的 Node 24 重新运行或按 DEPLOY.md 重新同步连接器。'
const HELP = `DSH Desktop 桥接单次校验与长活诊断工具（Node 24）

用法：
  node desktop-session.mjs
    只检查本地连接器 MCP 握手、11 个工具清单与 Desktop 真实订阅模式（不配对、不发单）。
  node desktop-session.mjs <DSH 完整连接名>
    在交互式终端发起配对，核对读/写权限（不发单；不要输入配对码）。
  node desktop-session.mjs <DSH 完整连接名> --hold
    保持只读 MCP stdio 连接（stdin/stdout 走 MCP，stderr 显示配对码；关闭输入或按 Ctrl+C 断开）。
  node desktop-session.mjs <DSH 完整连接名> --send-once
    配对后发送一条真实校验任务并等待完成。
    注意：--send-once 会向真实模型发单并消耗订阅额度；若在 Smart Flash 中开启了「官方余额」，可能产生实际扣费！
  node desktop-session.mjs --help
    显示本帮助。

环境变量：
  DSH_HOME  DSH 用户数据目录（需与正在使用的 DSH 一致）。`
export const aliasPattern = /^(?=.{1,48}$)[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{24}$/
export const idPattern = /^[\w.:-]{1,100}$/
const pairAgain = '在 DSH「桥接」面板复制连接名后重新配对。'
const reconcile = '在 DSH 核对原任务的回执，不要重发。'
const pairWindowMs = 10 * 60_000 // DesktopClient's subscription pairing window, not an RPC timeout.
const realDesktop = value => value?.target === 'desktop' && value.mode === 'subscription' && value.simulation === false
const states = new Set(['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'uncertain'])
export const realJob = (job, id) => job?.simulation === false && job.id === id && states.has(job.state)

const names = [
  'bridge_submit', 'bridge_status', 'bridge_list', 'bridge_events', 'bridge_wait', 'bridge_cancel',
  'bridge_route', 'bridge_pair', 'bridge_connection', 'bridge_disconnect', 'bridge_health',
]
const holdTools = new Set(['bridge_connection', 'bridge_health', 'bridge_status', 'bridge_events',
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

export function sanitizeStderrTail(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  let text = raw
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer <redacted>')
    .replace(/["']?(?:authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|token|secret|password)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"`]+)/gi, m => m.replace(/[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"`]+)$/, '=<redacted>'))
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
  const suffix = stderrTail ? `（子进程输出：${stderrTail}）` : ''
  const issue = handshake
    ? new BridgeIssue('mcp_not_loaded', stage, `Bridge 未完成 MCP 握手${suffix}。`, recovery)
    : new BridgeIssue('mcp_tools_mismatch', stage, `未读到 Bridge 工具清单${suffix}。`, recovery)
  if (stderrTail) issue.stderrTail = stderrTail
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
  constructor(program = programPath, remembered = false) {
    this.program = program
    this.remembered = remembered
    this.client = new Client({ name: 'dsh-bridge-diagnostics', version: typeof __HB_VERSION__ === 'string' ? __HB_VERSION__ : '0.0.0-dev' },
      { versionNegotiation: { mode: 'legacy' } })
  }

  async open() {
    if (!await stat(this.program).then(s => s.isFile(), () => false)) {
      throw new BridgeIssue('mcp_not_loaded', 'launch', '未找到同目录的 dsh-bridge.mjs。', recovery)
    }
    // The SDK inherits neither the selected DSH home nor Electron's Node mode.
    const env = {}
    if (process.env.DSH_HOME) env.DSH_HOME = process.env.DSH_HOME
    if (process.versions.electron || process.env.ELECTRON_RUN_AS_NODE === '1') env.ELECTRON_RUN_AS_NODE = '1'
    const transport = new StdioClientTransport({
      command: process.execPath, args: this.remembered ? [this.program, '--remembered'] : [this.program],
      cwd: dirname(this.program), stderr: 'pipe', env,
    })
    let childStderr = ''
    transport.stderr?.on('data', chunk => {
      childStderr = (childStderr + String(chunk)).slice(-4096)
    })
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
      const tail = sanitizeStderrTail(childStderr)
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
      const tail = sanitizeStderrTail(childStderr)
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
    if (tools.length !== names.length || names.some(name => !this.tools.has(name))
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
        ['status', 'wait', 'submit'].includes(tool) ? reconcile : '重新运行检查，确认 Bridge 仍能响应。')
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
      if (tool === 'list' && args.requestId !== undefined && reason === 'BAD_COMMAND') {
        throw new BridgeIssue('lookup_unsupported', name, '该宿主只支持查看最近任务。', '从最近记录查原请求编号，不要重发。')
      }
      if (reason === 'JOURNAL_BUSY') {
        throw new BridgeIssue('journal_busy', name, '记录正忙，本次操作未登记。',
          tool === 'cancel' ? '用原任务号查状态，仍在运行或排队时再按原号取消。' : '稍后按原请求编号核对，不要换号重发。')
      }
      if (['PAIR_REQUIRED', 'E_LINK_REVOKED', 'E_LINK_CLOSED', 'E_LINK_DISCONNECTED', 'E_LINK_UNAVAILABLE',
        'ALREADY_PAIRING_OR_PAIRED'].includes(reason)) throw pairingIssue(reason, name)
      if (reason === 'READ_ONLY' || reason === 'ACTION_NOT_ALLOWED') {
        throw new BridgeIssue('not_authorized', name, '当前连接不允许此操作。', '在 DSH「桥接」面板核对授权。')
      }
      throw new BridgeIssue('rpc_failed', name, name + ' 未能完成。',
        ['status', 'wait', 'submit'].includes(tool) ? reconcile : '重新运行检查，确认 Bridge 仍能响应。')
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
      return { ...tool, description: '查询当前已绑定会话的线路。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
    })
    const server = new McpServer({ name: 'dsh-bridge-doctor', version: this.version }, { capabilities: { tools: {} } })
    server.server.setRequestHandler('tools/list', async () => ({ tools }))
    server.server.setRequestHandler('tools/call', async ({ params: { name, arguments: args = {} } }) => {
      if (!holdTools.has(name) || name === 'bridge_route' && Object.keys(args).length !== 0 ||
          name === 'bridge_list' && args.requestId !== undefined && !isDiagnosticId(args.requestId)) {
        return { isError: true, content: [{ type: 'text', text: '长活诊断连接只接受当前会话的只读查询。' }] }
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
        const { target, mode, simulation, paired, pending, ready, extended } = value
        const publicState = { target, mode, simulation, paired, pending, allowSend: false, ready, write: false,
          ...(extended === true ? { extended } : {}) }
        return { content: [{ type: 'text', text: JSON.stringify(publicState) }] }
      }
      const upstream = await this.client.callTool({ name, arguments: args }, { timeout: name === 'bridge_wait' ? 21_000 : 6000 })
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
      if (showCode) console.error('已配对 · MCP 只读 stdio 已开启；关闭输入或按 Ctrl+C 断开。')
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

function reportIssue(error) {
  const issue = error instanceof BridgeIssue ? error
    : new BridgeIssue('verification_failed', 'desktop-session', '单次校验未确认。', reconcile)
  console.error(issue.message + ' 下一步：' + issue.next)
}

async function desktopSession(args) {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(HELP)
    return 0
  }
  const modes = ['--send-once', '--hold']
  let alias, option
  if (args.length === 1) {
    alias = args[0]
  } else if (args.length === 2) {
    if (modes.includes(args[0]) && !modes.includes(args[1])) [option, alias] = args
    else [alias, option] = args
  }
  if (args.length > 2 || alias !== undefined && !aliasPattern.test(alias)
    || option !== undefined && !modes.includes(option)) {
    console.error('用法：node desktop-session.mjs [DSH 完整连接名 [--send-once | --hold]]（--send-once 会消耗额度/开官方余额可能扣费；运行 --help 查看完整说明）。不要输入配对码。')
    return 2
  }
  const bridge = new DesktopProbe()
  try {
    await bridge.open()
    if (option === '--hold') {
      await bridge.hold(alias, terminalPairCode())
      return 0
    }
    console.log('MCP 已启动 · ' + bridge.toolCount + ' 个工具 · Desktop 真实订阅模式')
    if (!alias) {
      console.log('未指定连接，不发送。下一步：从 DSH「桥接」面板复制完整连接名。')
      return 0
    }
    await bridge.bind(alias, terminalPairCode())
    const writable = bridge.connection.allowSend && bridge.health.write
    console.log('Desktop 配对成功 · ' + (writable ? '可发送' : '只读'))
    if (option !== '--send-once' || !writable) return 0
    if (bridge.health.ready !== true || bridge.health.diagnostics?.flashAvailable === false) {
      throw new BridgeIssue('not_ready', 'bridge_health', '当前执行能力未就绪。', '在 DSH「桥接」面板检查执行能力。')
    }
    if (bridge.health.canSendNow === false) {
      if (bridge.health.sessionState === 'review-required') {
        throw new BridgeIssue('review_required', 'bridge_health', '会话已暂停，未提交校验任务。', reconcile)
      }
      const busy = bridge.health.sessionState === 'busy'
      throw new BridgeIssue(busy ? 'session_busy' : 'session_unavailable', 'bridge_health',
        busy ? '会话忙，未提交校验任务。' : '会话暂不可用，未提交校验任务。',
        busy ? '等待当前回合结束；已有任务按原任务号核对。' : '查看 DSH「桥接」面板中的会话状态。')
    }

    const tag = 'SF-' + randomUUID().slice(0, 8)
    const text = 'Smart Flash 桌面桥接实测。不要调用工具，不读取文件。请计算 263 × 17，只答“校验码 ' + tag + '，结果 = 数字”。'
    console.log('提示：--send-once 会向真实模型发单并消耗订阅额度（若开启官方余额可能扣费）。')
    console.log('本次请求编号：' + tag)
    const matches = v => typeof v?.id === 'string' && idPattern.test(v.id) && realJob(v, v.id) && v.requestId === tag
    let ack
    try {
      ack = await bridge.call('submit', { requestId: tag, text }, 21_000)
    } catch (error) {
      if (!(error instanceof BridgeIssue) || error.state !== 'rpc_failed') throw error
    }
    if (!matches(ack)) {
      // Recover an acknowledgement, not a turn. Reusing the same bound link
      // rules out another account/session; never submit a second time.
      const byId = bridge.tools.get('bridge_list')?.properties?.requestId?.type === 'string'
      const recent = await bridge.call('list', byId ? { requestId: tag } : { limit: 100 }).catch(error =>
        error?.state === 'lookup_unsupported' ? bridge.call('list', { limit: 100 }).catch(() => null) : null)
      const candidates = Array.isArray(recent) ? recent.filter(v => v?.requestId === tag) : []
      if (candidates.length !== 1 || !matches(candidates[0])) {
        throw new BridgeIssue('unverified_ack', 'bridge_submit', '未核实本次任务回执。',
          '用 bridge_list 按原请求编号查找任务号，再用 bridge_status 核对；不要重发。')
      }
      ack = candidates[0]
    }
    console.log('任务编号：' + ack.id + ' · ' + ack.state)
    let cursor = 0
    const limit = Date.now() + 90_000
    while (Date.now() < limit) {
      const timeoutMs = Math.min(12_000, Math.max(0, limit - Date.now()))
      const reply = await bridge.call('wait',
        { id: ack.id, after: cursor, until: 'terminal', timeoutMs }, timeoutMs + 9000)
      // Since 0.4.89 a wait that ends before the job does answers only {job: {id, state}}.
      if (reply?.cursor === undefined && reply?.job?.id === ack.id && ['queued', 'running', 'cancelling'].includes(reply.job.state)) continue
      const { job, cursor: next } = reply
      if (!realJob(job, ack.id) || !Number.isSafeInteger(next) || next < cursor) break
      cursor = next
      if (['queued', 'running', 'cancelling'].includes(job.state)) continue
      if (job.state !== 'completed' || typeof job.result !== 'string'
        || !job.result.includes(tag) || !job.result.includes('4471')) break
      const route = await bridge.call('route')
      const active = /^[A-Za-z0-9._-]{1,64}$/.test(route?.active ?? '') ? route.active : null
      console.log(JSON.stringify({ id: ack.id, requestId: tag, state: job.state, result: '4471', active }))
      return 0
    }
    throw new BridgeIssue('verification_failed', 'bridge_wait', '单次校验未确认。', reconcile)
  } catch (error) {
    reportIssue(error)
    return 1
  } finally {
    await bridge.close()
  }
}

function canonicalPath(p) {
  try { return realpathSync(p) } catch { return resolve(p) }
}

function isMain(url) {
  if (!process.argv[1]) return false
  const a = canonicalPath(process.argv[1]), b = canonicalPath(fileURLToPath(url))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function checkNodeVersion(version = process.versions.node, platform = process.platform) {
  const major = Number.parseInt(String(version).split('.')[0], 10)
  if (Number.isFinite(major) && major >= 24) return null
  const nodePath = platform === 'win32'
    ? '<DSH 安装目录>\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'
    : '<DSH 安装目录>/resources/runtime/primary-runtime/dependencies/node/bin/node'
  return `当前 Node 版本为 v${version}，本脚本需要 Node 24 及以上版本。请改用 DSH 自带的 Node 24 运行（路径：${nodePath}）。`
}

// These helpers are also bundled into doctor.mjs; only the legacy entry can submit.
if (isMain(import.meta.url) && basename(fileURLToPath(import.meta.url)).toLowerCase() === 'desktop-session.mjs') {
  const nodeErr = checkNodeVersion()
  if (nodeErr) {
    console.error(nodeErr)
    process.exitCode = 1
  } else {
    process.exitCode = await desktopSession(process.argv.slice(2))
  }
}
