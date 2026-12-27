/**
 * ACP v1 client that drives an Agent Client Protocol agent, such as DeepSeek
 * Harness `dsh --profile acp` (`@deepseek-ai/dsh-acp`), over stdio.
 *
 * Wire format: newline-delimited JSON-RPC 2.0, one message per line, which is
 * exactly what `ndJsonStream` from `@agentclientprotocol/sdk@1.4.0` reads and
 * writes. PROTOCOL_VERSION is 1. This module has no runtime dependency beyond
 * Node built-ins.
 *
 * Safety contract:
 * - Spawns only `options.command` (an absolute path) with `options.args`, with
 *   `shell: false`, and passes `options.env` verbatim. `process.env` is never
 *   merged in. (On Windows, libuv itself still copies a fixed set of OS
 *   variables, such as SYSTEMROOT, PATH and TEMP, when the given env lacks them.)
 * - Advertises no client capabilities (no fs, no terminal). Agent requests for
 *   files, terminals, elicitation or any other client method get JSON-RPC
 *   -32601. `session/request_permission` is answered at once with a reject
 *   option, or `cancelled` when no reject option exists. Nothing is ever allowed.
 * - Thought/reasoning updates are dropped and reasoning-like fields are removed
 *   before an update reaches `onUpdate`. `prompt()` returns only agent message text.
 * - A dead connection is final. Pending calls are rejected, `onExit` fires once,
 *   and nothing is retried or respawned. Make a new AcpClient to reconnect.
 * - Only when `onChild` is given, the child gets a 4th stdio entry `'ipc'` and
 *   `onChild(child)` runs right after spawn; the IPC protocol belongs to the
 *   caller. dispose() disconnects that channel together with closing stdin.
 *
 * Timeouts: `timeoutMs` (default 30 s) bounds control requests (initialize,
 * session/new, session/resume, session/list, session/close) and how long
 * `cancel()` waits for the cancelled prompt to settle. A prompt has no timeout
 * of its own, because agent work can be long and silent. Bound it with
 * cancel(), close() or dispose().
 *
 * @module harness-bridge/acp-client
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import type { Readable, Writable } from 'node:stream'

/** The only ACP protocol version this client speaks. */
export const ACP_PROTOCOL_VERSION = 1

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_MESSAGE_CHARS = 64 * 1024 * 1024
const STDERR_TAIL_CHARS = 2_048
const MAX_LIST_PAGES = 1_000
const EXIT_GRACE_MS = 3_000
const KILL_WAIT_MS = 2_000
const OUTPUT_END_GRACE_MS = 250

const CLIENT_INFO = { name: 't3-harness-bridge', title: 'T3 Code Harness Bridge', version: '0.1.0' }

/** JSON-RPC error codes this client emits or interprets. */
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602
const INTERNAL_ERROR = -32603

export interface AcpClientOptions {
  /** Absolute path of the trusted agent executable. Never resolved through a shell. */
  command: string
  args: string[]
  /** Absolute working directory of the agent process. */
  cwd: string
  /** The complete environment of the agent process. Nothing is inherited. */
  env: Record<string, string>
  /** Control-request timeout and cancel settle bound in milliseconds (default 30000). */
  timeoutMs?: number
  /** Ordered, sanitized `session/update` payloads. Thought chunks are never delivered. */
  onUpdate?: (sessionId: string, update: Record<string, unknown>) => void
  /** Fires once when an established connection ends without dispose(). */
  onExit?: (error: Error) => void
  /**
   * Opt-in: spawn with stdio `['pipe', 'pipe', 'pipe', 'ipc']` and hand the
   * child to this hook right after spawn. The IPC protocol is the caller's.
   */
  onChild?: (child: ChildProcess) => void
}

/** Session operations the agent advertised during initialize. */
export interface AcpSessionCapabilities {
  list: boolean
  resume: boolean
  close: boolean
}

export interface AcpPromptResult {
  stopReason: string
  /** Concatenated agent message text of this prompt turn. Never contains thoughts. */
  text: string
}

/** Base class of every error this client produces. */
export class AcpClientError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AcpClientError'
  }
}

/** The agent answered a request with a JSON-RPC error. */
export class AcpRequestError extends AcpClientError {
  readonly method: string
  readonly code: number
  readonly data: unknown

  constructor(method: string, code: number, message: string, data: unknown) {
    super(`${method} failed (${code}): ${message}`)
    this.name = 'AcpRequestError'
    this.method = method
    this.code = code
    this.data = data
  }
}

/** A control request got no answer within `timeoutMs`. */
export class AcpTimeoutError extends AcpClientError {
  readonly method: string
  readonly timeoutMs: number

  constructor(method: string, timeoutMs: number) {
    super(`${method} timed out after ${timeoutMs} ms`)
    this.name = 'AcpTimeoutError'
    this.method = method
    this.timeoutMs = timeoutMs
  }
}

/** The agent process or its stdio is gone, or the client was disposed. */
export class AcpConnectionError extends AcpClientError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AcpConnectionError'
  }
}

type JsonObject = Record<string, unknown>
type TurnOutcome = { result: AcpPromptResult } | { error: Error }

interface PendingRequest {
  readonly method: string
  readonly resolve: (result: unknown) => void
  readonly reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | undefined
  /** Runs if a success response arrives after this request timed out. */
  readonly onLate: ((result: unknown) => void) | undefined
}

interface Turn {
  requestId: number
  text: string
  lastMessageId: string | undefined
  cancelRequested: boolean
  settled: boolean
  readonly promise: Promise<AcpPromptResult>
  /** Resolves (never rejects) once the turn settles. */
  readonly done: Promise<void>
  readonly settle: (outcome: TurnOutcome) => void
}

interface SessionRecord {
  readonly id: string
  readonly cwd: string
  turn: Turn | undefined
  closing: Promise<void> | undefined
}

type State = 'idle' | 'connecting' | 'ready' | 'closed'

const REASONING_KEYS = new Set([
  'thought',
  'thoughts',
  'thinking',
  'reasoning',
  'reasoningContent',
  'reasoning_content',
  'reasoningText',
  'reasoning_text',
  'redactedThinking',
  'redacted_thinking',
])
const REASONING_PATTERN = /thought|thinking|reasoning/i
const ALLOW_PATTERN = /allow|approve|accept|grant/i

/** Stdio ACP v1 client. Single-use: one instance owns one agent process. */
export class AcpClient {
  readonly #command: string
  readonly #args: readonly string[]
  readonly #cwd: string
  readonly #env: Record<string, string>
  readonly #timeoutMs: number
  readonly #onUpdate: ((sessionId: string, update: Record<string, unknown>) => void) | undefined
  readonly #onExit: ((error: Error) => void) | undefined
  readonly #onChild: ((child: ChildProcess) => void) | undefined

  #state: State = 'idle'
  #child: ChildProcess | undefined
  #stdin: Writable | undefined
  #exited = false
  #exitPromise: Promise<void> = Promise.resolve()
  #connecting: Promise<void> | undefined
  #disposal: Promise<void> | undefined
  #disposing = false
  #terminalError: Error | undefined
  #capabilities: AcpSessionCapabilities = { list: false, resume: false, close: false }
  #agentInfo: unknown
  #nextId = 1
  #buffer = ''
  #stderrTail = ''
  readonly #pending = new Map<number, PendingRequest>()
  readonly #late = new Map<number, (result: unknown) => void>()
  readonly #sessions = new Map<string, SessionRecord>()
  readonly #resuming = new Map<string, Promise<void>>()
  readonly #closedIds = new Set<string>()

  constructor(options: AcpClientOptions) {
    if (typeof options !== 'object' || options === null) throw new TypeError('AcpClient options are required')
    const { command, args, cwd, env, timeoutMs, onUpdate, onExit, onChild } = options
    if (typeof command !== 'string' || command.length === 0 || command.includes('\0')) {
      throw new TypeError('command must be a non-empty string')
    }
    if (!isAbsolute(command)) throw new TypeError(`command must be an absolute path: ${command}`)
    if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string' && !arg.includes('\0'))) {
      throw new TypeError('args must be an array of strings')
    }
    assertAbsolutePath(cwd, 'cwd')
    if (typeof env !== 'object' || env === null || Array.isArray(env)) throw new TypeError('env must be an object')
    const ownEnv: Record<string, string> = {}
    for (const [key, value] of Object.entries(env)) {
      if (key.length === 0 || key.includes('=') || key.includes('\0') || key === '__proto__') {
        throw new TypeError(`invalid env name: ${JSON.stringify(key)}`)
      }
      if (typeof value !== 'string' || value.includes('\0')) throw new TypeError(`env ${key} must be a string`)
      ownEnv[key] = value
    }
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new TypeError('timeoutMs must be a positive number')
    }
    if (onUpdate !== undefined && typeof onUpdate !== 'function') throw new TypeError('onUpdate must be a function')
    if (onExit !== undefined && typeof onExit !== 'function') throw new TypeError('onExit must be a function')
    if (onChild !== undefined && typeof onChild !== 'function') throw new TypeError('onChild must be a function')
    this.#command = command
    this.#args = Object.freeze([...args])
    this.#cwd = cwd
    this.#env = ownEnv
    this.#timeoutMs = timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.#onUpdate = onUpdate
    this.#onExit = onExit
    this.#onChild = onChild
  }

  /** `agentInfo` from the initialize response, for diagnostics. */
  get agentInfo(): unknown {
    return this.#agentInfo
  }

  /** Session operations the agent advertised during initialize. */
  get sessionCapabilities(): Readonly<AcpSessionCapabilities> {
    return { ...this.#capabilities }
  }

  /** Spawn the agent and run the ACP v1 handshake. Idempotent; never reconnects. */
  connect(): Promise<void> {
    if (this.#disposing) return Promise.reject(new AcpConnectionError('client disposed'))
    if (this.#connecting === undefined) {
      this.#connecting = this.#establish()
      return this.#connecting
    }
    if (this.#terminalError !== undefined && this.#state === 'closed') {
      return Promise.reject(new AcpConnectionError(
        `connection is closed; create a new AcpClient to reconnect: ${this.#terminalError.message}`,
        { cause: this.#terminalError },
      ))
    }
    return this.#connecting
  }

  /** Create a session (`session/new`) rooted at an absolute workspace path. */
  async open(cwd: string): Promise<string> {
    this.#assertReady('open')
    assertAbsolutePath(cwd, 'cwd')
    const value = await this.#request('session/new', { cwd, mcpServers: [] }, this.#timeoutMs, (late) => {
      this.#closeOrphan(late)
    }).result
    const sessionId = isRecord(value) ? value['sessionId'] : undefined
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new AcpClientError('session/new returned no sessionId')
    }
    if (this.#disposing || this.#terminalError !== undefined) {
      this.#closeOrphan(value)
      throw new AcpConnectionError('client disposed while session/new was in flight')
    }
    this.#register(sessionId, cwd)
    return sessionId
  }

  /** Reactivate a persisted session (`session/resume`). A no-op if it is already open here. */
  async resume(sessionId: string, cwd: string): Promise<void> {
    this.#assertReady('resume')
    assertSessionId(sessionId)
    assertAbsolutePath(cwd, 'cwd')
    if (!this.#capabilities.resume) throw new AcpClientError('agent does not advertise session/resume')
    const existing = this.#sessions.get(sessionId)
    if (existing !== undefined) {
      if (existing.closing === undefined) {
        if (sameDirectory(existing.cwd, cwd)) return
        throw new AcpClientError(`session ${sessionId} is already open with cwd ${existing.cwd}`)
      }
      await existing.closing.catch(() => undefined)
      this.#assertReady('resume')
    }
    const inFlight = this.#resuming.get(sessionId)
    if (inFlight !== undefined) return inFlight
    const attempt = this.#resume(sessionId, cwd).finally(() => {
      this.#resuming.delete(sessionId)
    })
    this.#resuming.set(sessionId, attempt)
    return attempt
  }

  /** List every resumable session (`session/list`), following all pages. */
  async list(): Promise<unknown> {
    this.#assertReady('list')
    if (!this.#capabilities.list) throw new AcpClientError('agent does not advertise session/list')
    const sessions: unknown[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const params: JsonObject = cursor === undefined ? {} : { cursor }
      const value = await this.#request('session/list', params, this.#timeoutMs).result
      const entries = isRecord(value) ? value['sessions'] : undefined
      if (!Array.isArray(entries)) throw new AcpClientError('session/list returned a malformed result')
      sessions.push(...entries)
      const next = isRecord(value) ? value['nextCursor'] : undefined
      if (typeof next !== 'string' || next.length === 0) return { sessions }
      if (seen.has(next)) throw new AcpClientError('session/list repeated a cursor')
      seen.add(next)
      cursor = next
    }
    throw new AcpClientError(`session/list exceeded ${MAX_LIST_PAGES} pages`)
  }

  /** Run one prompt turn. Only one prompt per session may be in flight. */
  prompt(id: string, text: string): Promise<AcpPromptResult> {
    try {
      this.#assertReady('prompt')
      assertSessionId(id)
      if (typeof text !== 'string') throw new TypeError('prompt text must be a string')
    } catch (error: unknown) {
      return Promise.reject(toError(error))
    }
    const session = this.#sessions.get(id)
    if (session === undefined) {
      return Promise.reject(new AcpClientError(`session is not open on this connection: ${id}`))
    }
    if (session.closing !== undefined) return Promise.reject(new AcpClientError(`session is closing: ${id}`))
    if (session.turn !== undefined) {
      return Promise.reject(new AcpClientError(`a prompt is already in flight for session ${id}`))
    }
    const turn = createTurn(() => {
      if (session.turn === turn) session.turn = undefined
    })
    session.turn = turn
    const { id: requestId, result } = this.#request(
      'session/prompt',
      { sessionId: id, prompt: [{ type: 'text', text }] },
      undefined,
    )
    turn.requestId = requestId
    result.then(
      (value: unknown) => {
        const stopReason = isRecord(value) ? value['stopReason'] : undefined
        if (typeof stopReason !== 'string' || stopReason.length === 0) {
          turn.settle({ error: new AcpClientError('session/prompt returned no stopReason') })
          return
        }
        turn.settle({ result: { stopReason, text: turn.text } })
      },
      (error: Error) => {
        // Failure after a cancellation request is not proof that work stopped.
        if (turn.cancelRequested && error instanceof AcpRequestError) {
          turn.settle({ result: { stopReason: 'cancel_unconfirmed', text: '' } })
          return
        }
        turn.settle({ error })
      },
    )
    return turn.promise
  }

  /**
   * Send `session/cancel` and wait, up to `timeoutMs`, for the prompt in flight
   * to settle. A local timeout is not a remote acknowledgement.
   * A no-op for sessions not open here or a closed connection.
   */
  async cancel(id: string): Promise<void> {
    assertSessionId(id)
    const session = this.#sessions.get(id)
    if (session === undefined || this.#state !== 'ready' || this.#terminalError !== undefined) return
    await this.#cancelSession(session)
  }

  /** Close a session (`session/close`). Idempotent; concurrent calls share one request. */
  close(id: string): Promise<void> {
    try {
      assertSessionId(id)
    } catch (error: unknown) {
      return Promise.reject(toError(error))
    }
    const session = this.#sessions.get(id)
    if (session === undefined) return Promise.resolve()
    session.closing ??= this.#closeSession(session)
    return session.closing
  }

  /** Close every open session, stop the agent process, and release everything. Idempotent. */
  dispose(): Promise<void> {
    this.#disposal ??= this.#shutdown()
    return this.#disposal
  }

  // ---------------------------------------------------------------- lifecycle

  async #establish(): Promise<void> {
    this.#state = 'connecting'
    const onChild = this.#onChild
    let child: ChildProcess
    try {
      child = spawn(this.#command, [...this.#args], {
        cwd: this.#cwd,
        env: { ...this.#env },
        shell: false,
        stdio: onChild === undefined ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      })
    } catch (error: unknown) {
      const failure = new AcpConnectionError(`failed to start agent: ${toError(error).message}`, { cause: error })
      this.#terminate(failure, true)
      throw failure
    }
    const { stdin, stdout, stderr } = child
    this.#child = child
    if (stdin === null || stdout === null || stderr === null) {
      const failure = new AcpConnectionError('agent process has no stdio pipes')
      this.#terminate(failure, true)
      child.kill()
      throw failure
    }
    this.#stdin = stdin
    this.#wire(child, stdin, stdout, stderr)
    try {
      if (onChild !== undefined) onChild(child)
      const value = await this.#request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: CLIENT_INFO,
      }, this.#timeoutMs).result
      if (!isRecord(value)) throw new AcpClientError('initialize returned a malformed result')
      if (value['protocolVersion'] !== ACP_PROTOCOL_VERSION) {
        throw new AcpClientError(
          `agent negotiated unsupported ACP protocol version ${JSON.stringify(value['protocolVersion'])}`,
        )
      }
      const agentCapabilities = isRecord(value['agentCapabilities']) ? value['agentCapabilities'] : {}
      const session = isRecord(agentCapabilities['sessionCapabilities'])
        ? agentCapabilities['sessionCapabilities']
        : {}
      this.#capabilities = {
        list: isRecord(session['list']),
        resume: isRecord(session['resume']),
        close: isRecord(session['close']),
      }
      this.#agentInfo = value['agentInfo']
      if (this.#terminalError !== undefined) throw this.#terminalError
      if (this.#disposing) throw new AcpConnectionError('client disposed during connect')
      this.#state = 'ready'
    } catch (error: unknown) {
      const failure = toError(error)
      this.#terminate(failure, true)
      await this.#stopChild()
      throw failure
    }
  }

  #wire(child: ChildProcess, stdin: Writable, stdout: Readable, stderr: Readable): void {
    let markExited: () => void = () => undefined
    this.#exitPromise = new Promise<void>((resolve) => {
      markExited = resolve
    })
    stdout.setEncoding('utf8')
    stdout.on('data', (chunk: string) => {
      this.#onStdout(chunk)
    })
    stdout.on('end', () => {
      this.#onOutputEnd()
    })
    stdout.on('error', () => undefined)
    stderr.setEncoding('utf8')
    stderr.on('data', (chunk: string) => {
      this.#stderrTail = (this.#stderrTail + chunk).slice(-STDERR_TAIL_CHARS)
    })
    stderr.on('error', () => undefined)
    stdin.on('error', (error: Error) => {
      this.#fail(new AcpConnectionError(`agent stdin failed: ${error.message}`, { cause: error }))
    })
    const exitError = (code: number | null, signal: string | null): AcpConnectionError => {
      const how = signal !== null ? `signal ${signal}` : `code ${String(code)}`
      return new AcpConnectionError(`agent process exited (${how})${this.#stderrSuffix()}`)
    }
    let exitTimer: ReturnType<typeof setTimeout> | undefined
    child.on('error', (error: Error) => {
      if (child.pid === undefined) {
        this.#exited = true
        markExited()
      }
      this.#fail(new AcpConnectionError(`agent process error: ${error.message}`, { cause: error }))
    })
    // 'exit' can precede the last stdout bytes; settle on 'close' (stdio drained)
    // or, if a grandchild keeps a pipe open, shortly after 'exit'.
    child.on('exit', (code: number | null, signal: string | null) => {
      this.#exited = true
      markExited()
      exitTimer = setTimeout(() => {
        this.#fail(exitError(code, signal))
      }, OUTPUT_END_GRACE_MS)
    })
    child.on('close', (code: number | null, signal: string | null) => {
      if (exitTimer !== undefined) clearTimeout(exitTimer)
      this.#exited = true
      markExited()
      this.#fail(exitError(code, signal))
    })
  }

  #onOutputEnd(): void {
    const tail = this.#buffer
    this.#buffer = ''
    if (tail.trim().length > 0) this.#onLine(tail)
    if (this.#exited || this.#terminalError !== undefined) return
    setTimeout(() => {
      if (!this.#exited) this.#fail(new AcpConnectionError(`agent closed its output stream${this.#stderrSuffix()}`))
    }, OUTPUT_END_GRACE_MS)
  }

  #stderrSuffix(): string {
    const tail = this.#stderrTail.trim()
    return tail.length === 0 ? '' : `; stderr: ${tail.slice(-512)}`
  }

  /** Abnormal end of the connection: settle everything and stop the process. */
  #fail(error: Error): void {
    this.#terminate(error, this.#disposing)
    if (!this.#exited) this.#child?.kill()
  }

  #terminate(error: Error, expected: boolean): void {
    if (this.#terminalError !== undefined) return
    const wasReady = this.#state === 'ready'
    this.#terminalError = error
    this.#state = 'closed'
    const pending = [...this.#pending.values()]
    this.#pending.clear()
    this.#late.clear()
    for (const request of pending) {
      if (request.timer !== undefined) clearTimeout(request.timer)
      request.reject(error)
    }
    for (const session of this.#sessions.values()) session.turn?.settle({ error })
    this.#sessions.clear()
    this.#buffer = ''
    if (!expected && wasReady && this.#onExit !== undefined) {
      try {
        this.#onExit(error)
      } catch {
        // A controller callback must not break teardown.
      }
    }
  }

  async #shutdown(): Promise<void> {
    this.#disposing = true
    if (this.#state === 'ready' && this.#terminalError === undefined) {
      const open = [...this.#sessions.values()]
      await Promise.allSettled(open.map((session) => this.close(session.id)))
    } else if (this.#state === 'connecting') {
      this.#terminate(new AcpConnectionError('client disposed during connect'), true)
    }
    await this.#stopChild()
    this.#terminate(new AcpConnectionError('client disposed'), true)
    await this.#connecting?.catch(() => undefined)
  }

  /** End stdin, wait for a graceful exit, then kill. Never rejects. */
  async #stopChild(): Promise<void> {
    const child = this.#child
    if (child === undefined || this.#exited) return
    try {
      this.#stdin?.end()
      if (child.connected) child.disconnect()
    } catch {
      // Already destroyed.
    }
    if (await settlesWithin(this.#exitPromise, Math.min(this.#timeoutMs, EXIT_GRACE_MS))) return
    child.kill()
    if (await settlesWithin(this.#exitPromise, KILL_WAIT_MS)) return
    child.kill('SIGKILL')
    await settlesWithin(this.#exitPromise, KILL_WAIT_MS)
  }

  // ------------------------------------------------------------- sessions

  #register(sessionId: string, cwd: string): void {
    this.#sessions.set(sessionId, { id: sessionId, cwd, turn: undefined, closing: undefined })
    this.#closedIds.delete(sessionId)
  }

  async #resume(sessionId: string, cwd: string): Promise<void> {
    await this.#request('session/resume', { sessionId, cwd, mcpServers: [] }, this.#timeoutMs, () => {
      this.#closeOrphan({ sessionId })
    }).result
    if (this.#disposing || this.#terminalError !== undefined) {
      this.#closeOrphan({ sessionId })
      throw new AcpConnectionError('client disposed while session/resume was in flight')
    }
    this.#register(sessionId, cwd)
  }

  async #cancelSession(session: SessionRecord): Promise<void> {
    const turn = session.turn
    if (turn !== undefined) turn.cancelRequested = true
    this.#notify('session/cancel', { sessionId: session.id })
    if (turn === undefined) return
    if (await settlesWithin(turn.done, this.#timeoutMs)) return
    this.#abandon(turn.requestId)
    turn.settle({ result: { stopReason: 'cancel_unconfirmed', text: '' } })
  }

  async #closeSession(session: SessionRecord): Promise<void> {
    let confirmed = false
    try {
      if (this.#terminalError !== undefined || this.#state !== 'ready') return
      if (!this.#capabilities.close) {
        await this.#cancelSession(session)
        return
      }
      try {
        await this.#request('session/close', { sessionId: session.id }, this.#timeoutMs).result
        confirmed = true
      } catch (error: unknown) {
        // The agent no longer knows the session: it is closed either way.
        if (error instanceof AcpRequestError && error.code === INVALID_PARAMS) return
        throw error
      }
    } finally {
      const turn = session.turn
      if (turn !== undefined && !turn.settled) {
        this.#abandon(turn.requestId)
        turn.settle({ result: confirmed
          ? { stopReason: 'cancelled', text: turn.text }
          : { stopReason: 'cancel_unconfirmed', text: '' } })
      }
      if (this.#sessions.get(session.id) === session) this.#sessions.delete(session.id)
      this.#closedIds.add(session.id)
    }
  }

  /** Best-effort close of a session the agent activated after we stopped waiting. */
  #closeOrphan(result: unknown): void {
    const sessionId = isRecord(result) ? result['sessionId'] : undefined
    if (typeof sessionId !== 'string' || !this.#capabilities.close) return
    if (this.#terminalError !== undefined || this.#sessions.has(sessionId)) return
    this.#closedIds.add(sessionId)
    this.#request('session/close', { sessionId }, this.#timeoutMs).result.catch(() => undefined)
  }

  // ---------------------------------------------------------------- JSON-RPC

  #assertReady(operation: string): void {
    if (this.#disposing) throw new AcpConnectionError(`${operation}: client disposed`)
    if (this.#terminalError !== undefined) {
      throw new AcpConnectionError(`${operation}: connection closed: ${this.#terminalError.message}`, {
        cause: this.#terminalError,
      })
    }
    if (this.#state !== 'ready') throw new AcpClientError(`${operation}: not connected; await connect() first`)
  }

  #request(
    method: string,
    params: JsonObject,
    timeoutMs: number | undefined,
    onLate?: (result: unknown) => void,
  ): { id: number; result: Promise<unknown> } {
    const unusable = this.#terminalError
      ?? (this.#stdin === undefined ? new AcpConnectionError('not connected') : undefined)
    if (unusable !== undefined) return { id: -1, result: Promise.reject(unusable) }
    const id = this.#nextId
    this.#nextId += 1
    const result = new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = { method, resolve, reject, timer: undefined, onLate }
      if (timeoutMs !== undefined) {
        pending.timer = setTimeout(() => {
          if (this.#pending.get(id) !== pending) return
          this.#pending.delete(id)
          if (pending.onLate !== undefined) this.#late.set(id, pending.onLate)
          reject(new AcpTimeoutError(method, timeoutMs))
        }, timeoutMs)
      }
      this.#pending.set(id, pending)
    })
    this.#write({ jsonrpc: '2.0', id, method, params })
    return { id, result }
  }

  #notify(method: string, params: JsonObject): void {
    this.#write({ jsonrpc: '2.0', method, params })
  }

  #respond(id: string | number, result: JsonObject): void {
    this.#write({ jsonrpc: '2.0', id, result })
  }

  #respondError(id: string | number, code: number, message: string): void {
    this.#write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  /** Stop waiting for a request; a late response is then ignored. */
  #abandon(id: number): void {
    const pending = this.#pending.get(id)
    if (pending === undefined) return
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    this.#pending.delete(id)
  }

  #write(message: JsonObject): void {
    const stdin = this.#stdin
    if (stdin === undefined || this.#terminalError !== undefined) return
    try {
      stdin.write(`${JSON.stringify(message)}\n`)
    } catch (error: unknown) {
      this.#fail(new AcpConnectionError(`failed to write to agent: ${toError(error).message}`, { cause: error }))
    }
  }

  #onStdout(chunk: string): void {
    if (this.#terminalError !== undefined) return
    const lines = (this.#buffer + chunk).split('\n')
    this.#buffer = lines.pop() ?? ''
    for (const line of lines) {
      this.#onLine(line)
      if (this.#terminalError !== undefined) return
    }
    if (this.#buffer.length > MAX_MESSAGE_CHARS) {
      this.#fail(new AcpConnectionError(`agent sent a message larger than ${MAX_MESSAGE_CHARS} characters`))
    }
  }

  #onLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let message: unknown
    try {
      message = JSON.parse(trimmed)
    } catch {
      // Not protocol traffic (the SDK's ndJsonStream skips such lines too).
      return
    }
    if (!isRecord(message)) return
    const method = message['method']
    const id = message['id']
    if (typeof method === 'string') {
      if (typeof id === 'string' || typeof id === 'number') this.#onAgentRequest(id, method, message['params'])
      else this.#onAgentNotification(method, message['params'])
      return
    }
    if (typeof id === 'number') this.#onResponse(id, message)
  }

  #onResponse(id: number, message: JsonObject): void {
    const pending = this.#pending.get(id)
    if (pending === undefined) {
      const late = this.#late.get(id)
      if (late === undefined) return
      this.#late.delete(id)
      if (message['error'] === undefined && 'result' in message) {
        try {
          late(message['result'])
        } catch {
          // Best effort.
        }
      }
      return
    }
    this.#pending.delete(id)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    const error = message['error']
    if (error !== undefined && error !== null) {
      const details = isRecord(error) ? error : {}
      const code = typeof details['code'] === 'number' ? details['code'] : INTERNAL_ERROR
      const text = typeof details['message'] === 'string' ? details['message'] : 'unknown error'
      pending.reject(new AcpRequestError(pending.method, code, text, details['data']))
      return
    }
    pending.resolve(message['result'])
  }

  #onAgentRequest(id: string | number, method: string, params: unknown): void {
    if (method === 'session/request_permission') {
      this.#respond(id, { outcome: this.#denyPermission(params) })
      return
    }
    // fs/*, terminal/*, elicitation/* and everything else: not offered by this client.
    this.#respondError(id, METHOD_NOT_FOUND, `Method not found: ${method} is not offered by this client`)
  }

  /** Never allow: pick a reject option, else answer `cancelled`. */
  #denyPermission(params: unknown): JsonObject {
    const request = isRecord(params) ? params : {}
    const sessionId = request['sessionId']
    const session = typeof sessionId === 'string' ? this.#sessions.get(sessionId) : undefined
    if (session?.turn?.cancelRequested === true) return { outcome: 'cancelled' }
    const options = Array.isArray(request['options']) ? request['options'] : []
    for (const kind of ['reject_once', 'reject_always']) {
      for (const option of options) {
        if (!isRecord(option) || option['kind'] !== kind) continue
        const optionId = option['optionId']
        if (typeof optionId !== 'string' || optionId.length === 0 || ALLOW_PATTERN.test(optionId)) continue
        return { outcome: 'selected', optionId }
      }
    }
    return { outcome: 'cancelled' }
  }

  #onAgentNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || !isRecord(params)) return
    const sessionId = params['sessionId']
    const update = params['update']
    if (typeof sessionId !== 'string' || !isRecord(update)) return
    if (this.#closedIds.has(sessionId)) return
    const kind = update['sessionUpdate']
    if (typeof kind !== 'string' || REASONING_PATTERN.test(kind)) return
    const turn = this.#sessions.get(sessionId)?.turn
    if (kind === 'agent_message_chunk' && turn !== undefined && !turn.settled) appendMessageText(turn, update)
    if (this.#onUpdate === undefined) return
    const sanitized = stripReasoning(update, 0)
    if (!isRecord(sanitized)) return
    try {
      this.#onUpdate(sessionId, sanitized)
    } catch {
      // A controller callback must not break the protocol reader.
    }
  }
}

// ------------------------------------------------------------------ helpers

function createTurn(onSettled: () => void): Turn {
  let resolvePromise: (result: AcpPromptResult) => void = () => undefined
  let rejectPromise: (error: Error) => void = () => undefined
  let resolveDone: () => void = () => undefined
  const promise = new Promise<AcpPromptResult>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const turn: Turn = {
    requestId: -1,
    text: '',
    lastMessageId: undefined,
    cancelRequested: false,
    settled: false,
    promise,
    done,
    settle(outcome: TurnOutcome): void {
      if (turn.settled) return
      turn.settled = true
      onSettled()
      if ('result' in outcome) resolvePromise(outcome.result)
      else rejectPromise(outcome.error)
      resolveDone()
    },
  }
  return turn
}

function appendMessageText(turn: Turn, update: JsonObject): void {
  const content = update['content']
  if (!isRecord(content) || content['type'] !== 'text') return
  const text = content['text']
  if (typeof text !== 'string') return
  const messageId = typeof update['messageId'] === 'string' ? update['messageId'] : undefined
  if (
    messageId !== undefined
    && turn.lastMessageId !== undefined
    && messageId !== turn.lastMessageId
    && turn.text.length > 0
  ) {
    turn.text += '\n\n'
  }
  if (messageId !== undefined) turn.lastMessageId = messageId
  turn.text += text
}

/** Copy JSON, dropping reasoning fields and reasoning content blocks at any depth. */
function stripReasoning(value: unknown, depth: number): unknown {
  if (depth > 64) return null
  if (Array.isArray(value)) {
    return value.filter((item) => !isReasoningBlock(item)).map((item) => stripReasoning(item, depth + 1))
  }
  if (!isRecord(value)) return value
  const copy: JsonObject = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === '__proto__' || REASONING_KEYS.has(key)) continue
    if (isReasoningBlock(child)) continue
    copy[key] = stripReasoning(child, depth + 1)
  }
  return copy
}

function isReasoningBlock(value: unknown): boolean {
  if (!isRecord(value)) return false
  const type = value['type']
  return typeof type === 'string' && REASONING_PATTERN.test(type)
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function assertAbsolutePath(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || !isAbsolute(value)) {
    throw new TypeError(`${name} must be an absolute path`)
  }
}

function assertSessionId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('sessionId must be a non-empty string')
}

function sameDirectory(left: string, right: string): boolean {
  const a = resolvePath(left)
  const b = resolvePath(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Resolve true if `promise` settles within `ms`, else false. Never rejects. */
function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false)
    }, ms)
    promise.then(
      () => {
        clearTimeout(timer)
        resolve(true)
      },
      () => {
        clearTimeout(timer)
        resolve(true)
      },
    )
  })
}
