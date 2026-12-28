import { accessSync, constants, statSync } from 'node:fs'
import { relative } from 'node:path'
import { AcpClient, type AcpPromptResult } from './acp-client.ts'
import { workFolder } from './folders.ts'
import { DEFAULT_CANCEL_MS, type Backend, type Readiness, type RuntimeAdapter, type TrustedRunContext } from './runtime-adapter.ts'
import { normalizeUpdate, publicAnswer } from './safe-event.ts'

type Ready = Extract<Readiness, { ok: true }>
type Policy = { mode: Ready['mode']; billing?: Ready['billing'] }

/** Local operator configuration only. The agent must enforce its own file, tool and billing limits.
 * readPolicy checks those effective limits; a successful ACP handshake cannot establish them. */
export interface StandaloneAcpOptions {
  root: string
  rootId: string
  command: string
  args: readonly string[]
  readPolicy: () => Policy | undefined
  timeoutMs?: number
  /** Shared with the standalone Runner. Does not shorten the handshake timeout. */
  cancelMs?: number
  onExit?: () => void
}

type Stop = Awaited<ReturnType<RuntimeAdapter['stopOwned']>>
type Turn = {
  jobId: string
  sessionId: string
  prompt: Promise<AcpPromptResult>
  emit: Parameters<Backend['run']>[3]
  allowed?: () => boolean
  revoked?: boolean
  stopping?: Promise<Stop>
}
type Session = {
  open: boolean
  closing?: Promise<void>
  blocked?: boolean
  turn?: Turn
}

function permitted(allowed?: () => boolean) {
  try { return !allowed || allowed() === true } catch { return false }
}

/** A single, fixed workspace and one private stdio connection per binding. No automatic replay. */
export class StandaloneAcpAdapter implements RuntimeAdapter {
  private readonly client: AcpClient
  private readonly root: string
  private readonly configuredRoot: string
  private readonly rootId: string
  private readonly identity: { dev: bigint; ino: bigint }
  private readonly readPolicy: StandaloneAcpOptions['readPolicy']
  private readonly sessions = new Map<string, Session>()
  private readonly jobs = new Map<string, Turn>()
  private policy?: Policy
  private closed = false

  constructor({ root, rootId, command, args, readPolicy, timeoutMs, cancelMs = DEFAULT_CANCEL_MS, onExit }: StandaloneAcpOptions) {
    if (typeof rootId !== 'string' || !/^[\w.:-]{1,100}$/.test(rootId)) throw Error('INVALID_ROOT_ID')
    if (!Array.isArray(args)) throw Error('INVALID_ARGUMENTS')
    if (/^[\\/]{2}/.test(command) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(command))) {
      throw Error('LOCAL_COMMAND_REQUIRED')
    }
    this.configuredRoot = root
    this.root = workFolder(root)
    this.identity = statSync(this.root, { bigint: true })
    this.rootId = rootId
    this.readPolicy = readPolicy
    // AcpClient copies argv, requires an absolute executable, disables shell and sends mcpServers: [].
    this.client = new AcpClient({
      command, args: [...args], cwd: this.root, env: { PATH: '' }, timeoutMs, cancelMs,
      onExit: () => { this.closed = true; onExit?.() },
      onUpdate: (id, update) => {
        const turn = this.sessions.get(id)?.turn
        if (!turn || turn.revoked || this.closed) return
        if (!permitted(turn.allowed)) {
          turn.revoked = true // A later grant cannot authorize the original turn.
          void this.stopOwned(turn.jobId)
          return
        }
        if (turn.stopping) return
        const event = normalizeUpdate(update)
        if (event) turn.emit(event.type, event.data, event.progress)
      },
    })
  }

  readiness(busy = this.jobs.size > 0): Readiness {
    if (this.closed) return { ok: false, code: 'WORKER_DISCONNECTED' }
    let current: Policy | undefined
    try { current = this.readPolicy() } catch { return { ok: false, code: 'BILLING_UNVERIFIED' } }
    const { mode, billing } = current ?? {}
    if ((billing !== 'local' && billing !== 'subscription') || (this.policy && billing !== this.policy.billing)) {
      return { ok: false, code: 'BILLING_UNVERIFIED' }
    }
    if ((mode !== 'read-only' && mode !== 'workspace-write') || (this.policy && mode !== this.policy.mode)) {
      return { ok: false, code: 'PERMISSION_UNVERIFIED' }
    }
    try {
      const path = workFolder(this.configuredRoot)
      const { dev, ino } = statSync(path, { bigint: true })
      if (relative(this.root, path) || dev !== this.identity.dev || ino !== this.identity.ino) {
        return { ok: false, code: 'FOLDER_NOT_ALLOWED' }
      }
      accessSync(path, constants.R_OK | constants.X_OK | (mode === 'workspace-write' ? constants.W_OK : 0))
    } catch {
      return { ok: false, code: 'FOLDER_NOT_ALLOWED' }
    }
    return { ok: true, mode, billing, rootId: this.rootId, busy }
  }

  inspect(sessionId: string): Readiness {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, code: 'UNKNOWN_SESSION' }
    if (session.blocked) return { ok: false, code: 'SESSION_MUST_RECONCILE' }
    if (!session.open) return { ok: false, code: 'SESSION_CLOSED' }
    return this.readiness(!!session.turn)
  }

  busy(sessionId: string) { return !!this.sessions.get(sessionId)?.turn }

  async preflight(sessionId: string) {
    const ready = this.inspect(sessionId)
    return ready.ok ? undefined : ready.code
  }

  private checkRoot(cwd?: string) {
    const ready = this.readiness(false)
    if (!ready.ok) throw Error(ready.code)
    if (cwd !== undefined && relative(this.root, workFolder(cwd))) throw Error('FOLDER_NOT_ALLOWED')
    this.policy ??= { mode: ready.mode, billing: ready.billing }
  }

  async acquire(id?: string, job?: { text: string; cwd?: string }) {
    const previous = id === undefined ? undefined : this.sessions.get(id)
    if (id !== undefined && !previous) throw Error('UNKNOWN_SESSION')
    this.checkRoot(job?.cwd)
    try { await this.client.connect() } catch { throw Error('ACP_HANDSHAKE_FAILED') }
    if (previous?.closing) await previous.closing
    this.checkRoot(job?.cwd)
    if (previous && id !== undefined) {
      if (previous.blocked) throw Error('SESSION_MUST_RECONCILE')
      if (!previous.open) {
        await this.client.resume(id, this.root)
        previous.open = true
      }
      return id
    }
    const created = await this.client.open(this.root)
    if (!/^[\w.:-]{1,100}$/.test(created) || this.sessions.has(created)) throw Error('SESSION_MISMATCH')
    this.sessions.set(created, { open: true })
    return created
  }

  async run(sessionId: string, text: string, signal: AbortSignal, emit: Turn['emit'],
    allowed?: () => boolean, context?: TrustedRunContext) {
    const ready = this.inspect(sessionId)
    if (!ready.ok) return { stopReason: 'refusal', text: '', code: ready.code }
    if (ready.busy) return { stopReason: 'refusal', text: '', code: 'SESSION_BUSY' }
    if (!context?.jobId || this.jobs.has(context.jobId) || !permitted(allowed)) {
      return { stopReason: 'refusal', text: '', code: 'PERMISSION_UNVERIFIED' }
    }
    if (signal.aborted) return { stopReason: 'cancelled', text: '' }

    // JobStore.start has already committed the job/session pair. Bind cancellation to this exact prompt.
    const { jobId } = context
    const session = this.sessions.get(sessionId)!
    const turn: Turn = { jobId, sessionId, emit, allowed, prompt: this.client.prompt(sessionId, text) }
    this.jobs.set(jobId, turn)
    session.turn = turn
    const cancel = () => { void this.stopOwned(jobId) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const result = await turn.prompt
      // A close acknowledgement can synthesize "cancelled" in AcpClient. It says
      // nothing about work already performed. Revocation also wins over a late answer.
      if (turn.revoked || !permitted(allowed)) {
        session.blocked = true
        return { stopReason: 'cancel_unconfirmed', text: '', code: 'PAIR_REVOKED' }
      }
      if (!this.closed && result.stopReason === 'cancelled') return { stopReason: 'cancelled', text: '' }
      const finished = result.stopReason === 'end_turn' || result.stopReason === 'max_tokens'
      if (this.closed || result.stopReason === 'cancel_unconfirmed' || (turn.stopping && !finished)) {
        session.blocked = true
        return { stopReason: 'cancel_unconfirmed', text: '' }
      }
      return { stopReason: result.stopReason, text: publicAnswer(result.text), sent: true }
    } catch {
      session.blocked = true
      if (turn.revoked) return { stopReason: 'cancel_unconfirmed', text: '', code: 'PAIR_REVOKED' }
      return turn.stopping ? { stopReason: 'cancel_unconfirmed', text: '' }
        : { stopReason: 'error', text: '', sent: true, code: 'STREAM_CLOSED' }
    } finally {
      signal.removeEventListener('abort', cancel)
      this.jobs.delete(jobId)
      session.turn = undefined
    }
  }

  async stopOwned(jobId: string): Promise<Stop> {
    const turn = this.jobs.get(jobId)
    if (!turn || this.closed) return 'unknown'
    // cancel() also resolves on timeout or a dead connection. Only the owned prompt can confirm.
    return turn.stopping ??= this.client.cancel(turn.sessionId).then(() => turn.prompt)
      .then<Stop, Stop>(result => !this.closed && result.stopReason === 'cancelled' ? 'stopped' : 'unknown', () => 'unknown')
  }

  async release(id: string) {
    const session = this.sessions.get(id)
    if (!session?.open || session.turn || this.closed) return
    const { close, resume } = this.client.sessionCapabilities
    if (!close || !resume) return
    session.open = false
    session.closing = this.client.close(id).then(
      () => { session.blocked = false }, // Runner still fences any unreviewed receipt.
      () => { session.blocked = true },
    )
    await session.closing
  }

  dispose() {
    this.closed = true
    return this.client.dispose()
  }
}
