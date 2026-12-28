/**
 * R3 · Harness Bridge 异步任务登记（JobStore）。纯本地持久层：不联网、不读凭据、不建定时器、不调度、不派发。
 *
 * - SQLite（node:sqlite）单文件落盘：WAL + synchronous=FULL + busy_timeout。所有写操作在 `BEGIN IMMEDIATE` 下
 *   读、判、写，COMMIT 后才返回；多个进程或连接共用同一文件时因此串行，CAS 不丢更新，seq 不重号。
 * - 幂等：(scope, requestId) 唯一。fingerprint 相同的重复 create 只返回同一任务（created=false，不论其状态）；
 *   fingerprint 不同报 conflict，什么也不写。fingerprint 由主控生成，这里只存其加域 SHA-256，不存原文。
 * - 状态机由主控驱动，这里只做合法边校验与 CAS：queued→running/cancelled/failed/uncertain；
 *   running→cancelling/completed/failed/cancelled/uncertain；cancelling→cancelled/completed/failed/uncertain。
 *   其余边（自环、离开终态、空 from）是调用方错误，报 invalid。当前状态不在 from 中（竞争失败、已终态）或任务
 *   不在该 scope 下，返回 undefined 且不写。completed/failed/cancelled/uncertain 为终态：不再迁移、不再追加事件，
 *   result/error/lastSeq 冻结。sessionId 一经写入不可改成别的值（conflict）。
 * - 重启不改任何任务：打开文件时不扫描、不把活跃任务置为 uncertain/failed；孤儿由主控用 listActive()、
 *   updatedAt、lastProgressAt 判断后自行 transition。同一 session 的并发派发约束也由主控负责。
 * - 隐私：只存本次公开结果与白名单类型事件。事件类型须在白名单（或其 `类型.子类型`）内，且不得是推理/提示词/凭据类名字；
 *   事件数据按键名删除凭据类字段，以及推理、提示词、用户输入、对话历史类字段（其值为数字/布尔计数时保留，如
 *   usage 的 input）；所有字符串（含 result、error）去掉 <think> 块并遮蔽
 *   常见令牌形态（sk-…、Bearer …、JWT、ghp_…、AKIA…、私钥块、key=value 形式）。错误信息从不回显字段值。
 * - 数据量：单条事件、result、error 有字节上限（事件超限存 {truncated,bytes}，result/error 截断）；每任务只保留最近
 *   maxEventsPerJob 条事件（seq 仍连续递增，被淘汰的前缀可从 events() 首条 seq 看出）；prune() 删除早于给定时间的
 *   终态任务及其事件，从不删活跃任务，也不删仍在等待本人核对的 uncertain 任务（它是会话暂停的唯一凭据）。
 *   compactTerminalEvents() 仅在显式调用时分批裁掉旧事件前缀，同时保留归属、阶段与续读依据。
 * - 阶段时刻：进入 running、cancelling 的时刻和第一条输出类事件（outputTypes，默认 text/message/tool）的时刻
 *   与该次写入同一事务落盘，只记第一次，之后不变；不存任何正文。timeline() 读回它们；旧版本写下、这些列为空的
 *   记录，只从仍保留的事件里取真实落库时间（running 取 seq=1 的 status:running；首次输出只在未淘汰过任何事件时取），
 *   取不到就不给。新增的列是可空列，schema 版本不变，旧版本仍能打开同一文件（可回退）。
 * - 主请求获准派发时，status.route 事件与该任务的最新端点代号一并落盘。事件滚出后仍可查代号；派发不是首输出。
 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, toNamespacedPath } from 'node:path'
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { safeEndpoint } from './protocol.ts'

// ———————————————————————————— 合同 ————————————————————————————

export type State = 'queued' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'uncertain'

export type Job = {
  id: string
  scope: string
  requestId: string
  state: State
  sessionId?: string
  /** 0.2.21: the session named when it was registered (own column; `sessionId` is still written only on the move to running). */
  boundSession?: string
  /** create 时刻（不随 running 改变）。 */
  startedAt: number
  /** 最后一次写入（迁移或追加任何事件）的时刻，单调不减。 */
  updatedAt: number
  /** 最后一次进展（迁移或 progress=true 的事件）的时刻，单调不减。 */
  lastProgressAt: number
  /** 进入终态的时刻。 */
  endedAt?: number
  result?: string
  error?: string
  /** 最后一条事件的 seq（0 表示没有）。终态后不再变化：读到 lastSeq 且任务已终态即事件流结束。 */
  lastSeq: number
}

export type JobEvent = { seq: number; at: number; type: string; data: unknown }

export type JobPatch = { sessionId?: string; result?: string; error?: string }

/** 阶段时刻（epoch 毫秒，均为落库值）。缺的键表示没有可信的落库时间，不表示 0。 */
export type JobPhases = {
  /** 第一次 → running。 */
  runningAt?: number
  /** 第一条输出类事件。 */
  firstOutputAt?: number
  /** 第一次 → cancelling。 */
  cancellingAt?: number
}

/** 第一条仍保留的等待事件（status.wait 且 state='waiting'）的落库时间与等待原因。 */
export type JobFirstWait = {
  at: number
  reason?: string
}

/** pendingReview 是 terminalJobs 的子集。文件大小和可复用页数属于整个库。 */
export type ScopeStats = {
  totalJobs: number
  activeJobs: number
  pendingReview: number
  terminalJobs: number
  eventRows: number
  resultBytes: number
  dbBytes: number
  walBytes: number
  freePages: number
}

/** olderThanMs 为不含边界的结束时间（epoch 毫秒）。只给 scope 时仅处理该 scope 的全部已核实终态。 */
export type CompactTerminalEventsOptions = (
  { olderThanMs: number; scope?: string } | { scope: string; olderThanMs?: number }
) & { keepTail?: number; batchSize?: number; dryRun?: boolean }

type EventSummary = {
  runningAt: number | null
  firstOutputAt: number | null
  endpoint: string | null
  waitingAt: number | null
  waitBeforeRun: number
}

export type JobStoreOptions = {
  /** 允许持久化的事件类型；`tool` 也放行 `tool.call` 等子类型。默认 DEFAULT_EVENT_TYPES。 */
  eventTypes?: readonly string[]
  /** 算作“首次输出”的事件类型（同样按 `类型.子类型` 前缀匹配）。默认 DEFAULT_OUTPUT_TYPES。 */
  outputTypes?: readonly string[]
  /** 每个任务保留的最近事件条数，默认 1000。 */
  maxEventsPerJob?: number
  /** 单条事件 data 序列化后的字节上限，默认 16 KiB；超出则存 `{ truncated: true, bytes }`。 */
  maxEventBytes?: number
  /** result 字节上限，默认 256 KiB；超出截断。 */
  maxResultBytes?: number
  /** error 字节上限，默认 4 KiB；超出截断。 */
  maxErrorBytes?: number
  /** SQLite busy_timeout，默认 5000 ms。 */
  busyTimeoutMs?: number
  /** 只读打开已有任务库（不迁移、不建文件、不写 WAL）；缺库或结构不完整时报错。 */
  readOnly?: boolean
}

export type JobStoreErrorCode = 'invalid' | 'conflict' | 'closed' | 'unavailable' | 'corrupt'

export class JobStoreError extends Error {
  readonly code: JobStoreErrorCode
  constructor(code: JobStoreErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'JobStoreError'
    this.code = code
  }
}

export const STATES: readonly State[] = Object.freeze([
  'queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'uncertain',
] as State[])
export const TERMINAL_STATES: readonly State[] = Object.freeze(['completed', 'failed', 'cancelled', 'uncertain'] as State[])

/** 允许的迁移边；没列出的（含自环、离开终态）一律拒绝。 */
export const TRANSITIONS: Readonly<Record<State, readonly State[]>> = Object.freeze({
  queued: Object.freeze(['running', 'cancelled', 'failed', 'uncertain'] as State[]),
  running: Object.freeze(['cancelling', 'completed', 'failed', 'cancelled', 'uncertain'] as State[]),
  cancelling: Object.freeze(['cancelled', 'completed', 'failed', 'uncertain'] as State[]),
  completed: Object.freeze([] as State[]),
  failed: Object.freeze([] as State[]),
  cancelled: Object.freeze([] as State[]),
  uncertain: Object.freeze([] as State[]),
})

export const DEFAULT_EVENT_TYPES: readonly string[] = Object.freeze([
  'state', 'status', 'progress', 'text', 'message', 'tool', 'usage', 'result', 'error', 'warning', 'log',
  'session', 'cancel', 'heartbeat',
])

/** 模型产出的内容：回答文字、消息、工具调用。状态、进度、用量、心跳都不算。 */
export const DEFAULT_OUTPUT_TYPES: readonly string[] = Object.freeze(['text', 'message', 'tool'])

export const isTerminal = (state: State): boolean => TERMINAL_STATES.includes(state)

const DEFAULTS = {
  maxEventsPerJob: 1000,
  maxEventBytes: 16 * 1024,
  maxResultBytes: 256 * 1024,
  maxErrorBytes: 4 * 1024,
  busyTimeoutMs: 5000,
}
const MAX_KEY = 256
const MAX_FINGERPRINT = 512
const LIST_LIMIT = { def: 50, max: 500 }
const ACTIVE_LIMIT = { def: 100, max: 1000 }
const EVENTS_LIMIT = { def: 100, max: 1000 }
const COMPACT_PAGE = 64
const COMPACT_BATCH = 500
const SCHEMA_VERSION = '1'
const JOB_LIST_COLUMNS = 'id, scope, request_id, state, session_id, bound_session, started_at, updated_at, last_progress_at, ended_at, error, last_seq'
const TIMELINE_COLUMNS = `n, ${JOB_LIST_COLUMNS}, running_at, first_output_at, cancelling_at, dispatch_endpoint`

// ———————————————————————————— 存储 ————————————————————————————

type Limits = Required<Omit<JobStoreOptions, 'eventTypes' | 'outputTypes' | 'readOnly'>>
type Row = Record<string, SQLOutputValue>
type Queries = {
  session: StatementSync
  workedIn: StatementSync
  completedInSession: StatementSync
  review: StatementSync
  mainReviews: StatementSync
  activeProfiles: StatementSync
  priorProfileRequest: StatementSync
  reviewed: StatementSync
  acknowledge: StatementSync
  byKey: StatementSync
  byKeyMeta: StatementSync
  requestElsewhere: StatementSync
  byId: StatementSync
  byIdMeta: StatementSync
  timelineJob: StatementSync
  insert: StatementSync
  update: StatementSync
  bump: StatementSync
  insertEvent: StatementSync
  evict: StatementSync
  evictCount: StatementSync
  list: StatementSync
  older: StatementSync
  listMeta: StatementSync
  olderMeta: StatementSync
  listOpenAll: StatementSync
  listOpenAfter: StatementSync
  listOpenLimit: StatementSync
  listOpenAfterLimit: StatementSync
  active: StatementSync
  events: StatementSync
  ordered: StatementSync
  waitEvents: StatementSync
  lastDispatch: StatementSync
  eventSummary: StatementSync
  saveSummary: StatementSync
  stats: StatementSync
  scopedStats: StatementSync
  lastJob: StatementSync
  compactPage: StatementSync
  scopedCompactPage: StatementSync
  firstSeq: StatementSync
  prune: StatementSync
  addWorker: StatementSync
  setWorkerState: StatementSync
  touchWorker: StatementSync
  workers: StatementSync
  worker: StatementSync
  setWorkerGiven: StatementSync
  workerGiven: StatementSync
  recordMessage: StatementSync
  bridgeMessages: StatementSync
  countSent: StatementSync
  pendingReviews: StatementSync
  countJobs: StatementSync
  setting: StatementSync
  setSetting: StatementSync
}

export class JobStore {
  #db: DatabaseSync | null
  #q: Queries
  #limits: Limits
  #types: ReadonlySet<string>
  #outputs: ReadonlySet<string>
  #noBusyWait = false
  #writing = false
  #readOnly = false
  #syncMode: 'NORMAL' | 'FULL' = 'FULL'
  #startGuard: (() => boolean) | undefined
  // Retain the actual SQLite reservations even if the caller drops its release callback.
  #ownerLocks = new Map<string, DatabaseSync>()
  #sweepPending: string[] = []
  #sweepHandle: NodeJS.Immediate | undefined
  #sweepRetryTimer: NodeJS.Timeout | undefined
  #sweepAgain = false
  #sweepRetries = 0

  constructor(file: string, options: JobStoreOptions = {}) {
    if (typeof file !== 'string' || file.length === 0) throw new JobStoreError('invalid', 'file must be a non-empty path')
    if (options === null || typeof options !== 'object') throw new JobStoreError('invalid', 'options must be an object')
    this.#limits = {
      maxEventsPerJob: positiveInt(options.maxEventsPerJob, DEFAULTS.maxEventsPerJob, 'maxEventsPerJob'),
      maxEventBytes: positiveInt(options.maxEventBytes, DEFAULTS.maxEventBytes, 'maxEventBytes'),
      maxResultBytes: positiveInt(options.maxResultBytes, DEFAULTS.maxResultBytes, 'maxResultBytes'),
      maxErrorBytes: positiveInt(options.maxErrorBytes, DEFAULTS.maxErrorBytes, 'maxErrorBytes'),
      busyTimeoutMs: positiveInt(options.busyTimeoutMs, DEFAULTS.busyTimeoutMs, 'busyTimeoutMs', 0),
    }
    this.#types = eventTypes(options.eventTypes ?? DEFAULT_EVENT_TYPES)
    this.#outputs = eventTypes(options.outputTypes ?? DEFAULT_OUTPUT_TYPES, 'outputTypes')
    this.#readOnly = options.readOnly === true
    const db = open(file, this.#limits.busyTimeoutMs, this.#readOnly)
    try {
      this.#q = prepare(db)
    } catch (error) {
      try { db.close() } catch { /* 已关闭 */ }
      throw new JobStoreError('unavailable', `cannot open job store: ${messageOf(error)}`, { cause: error })
    }
    this.#db = db
    if (!this.#readOnly) this.#scheduleOwnerSweep()
  }

  /** One desktop writer per journal and scope, independent of the peer's pairing
   * name. Hold a separate SQLite reservation, not a write lock on the job journal:
   * other sessions can run, and a dead process leaves no stale owner to clear. */
  claimScope(scope: string, options?: { wait?: boolean }): () => void {
    checkKey('scope', scope)
    const db = this.#live(), path = db.location()
    // A scope need not be a filename. Independent in-memory journals get
    // different names; connections sharing one in-memory journal get the same.
    const key = createHash('sha256')
    if (path === null) {
      const instance = db.prepare("SELECT value FROM job_store_meta WHERE key = 'memory-instance'").get()!.value
      key.update(String(instance)).update('\0')
    }
    const tag = key.update(scope).digest('hex')
    const name = path === null ? 'file:hb-owner-' + tag + '?mode=memory&cache=shared' : path + '.owner-' + tag
    // A legacy POSIX sweeper can unlink the old name even after its probe has closed.
    // Reserve a second name unknown to it, while retaining the legacy lock for old claimants.
    const names = path !== null && process.platform !== 'win32' ? [path + '.owners-' + tag, name] : [name]
    const gateTimeoutMs = options?.wait === false || this.#noBusyWait
      ? 0
      : Math.max(this.#limits.busyTimeoutMs, OWNER_GATE_MIN_WAIT_MS)
    const locks = path === null ? [acquireMemoryOwnerLock(name)]
      : acquireDiskOwnerLocks(path, names, gateTimeoutMs)
    names.forEach((file, i) => this.#ownerLocks.set(file, locks[i]!))
    if (path !== null) this.#scheduleOwnerSweep()
    let released = false
    return () => {
      if (released) return
      released = true
      try { closeOwnerLocks(locks) }
      finally { for (const file of names) this.#ownerLocks.delete(file) }
    }
  }

  /** The existing SQLite budget also bounds cooperative recovery in a live host. */
  get busyTimeoutMs(): number { return this.#limits.busyTimeoutMs }

  /** Runtime calls take a zero-wait turn. Nested writes share that window;
   * startup, synchronous recovery and standalone store clients keep their configured budget. */
  withoutBusyWait<T>(run: () => T): T {
    const db = this.#db
    if (!db || this.#limits.busyTimeoutMs === 0 || this.#noBusyWait) return run()
    db.exec('PRAGMA busy_timeout = 0')
    this.#noBusyWait = true
    try { return run() }
    finally {
      this.#noBusyWait = false
      if (db.isOpen) db.exec('PRAGMA busy_timeout = ' + this.#limits.busyTimeoutMs)
    }
  }

  /**
   * 登记任务。(scope, requestId) 已存在时：fingerprint 相同返回原任务（created=false），不同报 conflict。
   * 给出 uniquePrefix 时，在同一写事务内校验该前缀下其他 scope 未登记同 requestId，否则回滚并抛 REQUEST_USED_ELSEWHERE。
   * 新任务通常为 queued；满队列的拒绝与登记一次提交，不留下未入队的 queued 记录。
   */
  create(
    scope: string,
    requestId: string,
    fingerprint: string,
    now?: number,
    queueFull = false,
    uniquePrefix?: string,
    boundSession?: string,
  ): { job: Job; created: boolean } {
    checkKey('scope', scope)
    checkKey('requestId', requestId)
    if (typeof fingerprint !== 'string' || fingerprint.length === 0 || fingerprint.length > MAX_FINGERPRINT) {
      throw new JobStoreError('invalid', `fingerprint must be a non-empty string of at most ${MAX_FINGERPRINT} characters`)
    }
    if (uniquePrefix !== undefined && (typeof uniquePrefix !== 'string' || uniquePrefix.length === 0)) {
      throw new JobStoreError('invalid', 'uniquePrefix must be a non-empty string')
    }
    const at = time(now)
    const digest = hashFingerprint(fingerprint)
    const existing = () => {
      const row = this.#q.byKey.get({ scope, requestId })
      if (!row) return
      if (row.fingerprint !== digest) throw new JobStoreError('conflict', 'requestId is already registered in this scope with different input')
      return { job: toJob(row), created: false }
    }
    const elsewhere = uniquePrefix === undefined ? undefined : () => {
      const end = prefixEnd(uniquePrefix)
      return !!this.#q.requestElsewhere.get({ scope, requestId, prefix: uniquePrefix, end })
    }
    // Replays only read the committed receipt, even while another connection writes.
    // Recheck (and enforce cross-scope uniqueness) after taking the write lock.
    const replay = this.#checked('find request', existing)
    if (replay) return replay
    let usedElsewhere = false
    try {
      return this.#write('create job', () => {
        const raced = existing()
        if (raced) return raced
        if (elsewhere?.()) {
          usedElsewhere = true
          throw REQUEST_ELSEWHERE
        }
        const row = this.#q.insert.get({ id: randomUUID(), scope, requestId, fingerprint: digest, now: at,
          state: queueFull ? 'failed' : 'queued', error: queueFull ? 'QUEUE_FULL' : null, end: queueFull ? at : null,
          bound: boundSession !== undefined && validKey(boundSession) ? boundSession : null })
        if (row === undefined) throw new JobStoreError('unavailable', 'insert returned no row')
        return { job: toJob(row), created: true }
      })
    } catch (error) {
      if (usedElsewhere) throw Error('REQUEST_USED_ELSEWHERE')
      throw error
    }
  }

  /** Scoped pre-commit guard for start(): if it returns false inside the write transaction,
   * start() rolls back and leaves the job queued. */
  withStartGuard<T>(allow: (() => boolean) | undefined, run: () => T): T {
    const prev = this.#startGuard
    this.#startGuard = allow
    try { return run() }
    finally { this.#startGuard = prev }
  }

  /** Run several validated writes in one durable SQLite transaction (re-entrant). */
  transaction<T>(run: () => T): T {
    return this.#writing ? run() : this.#transaction('batch write', run)
  }

  /** One pre-send commit: a busy writer cannot leave a running row without its
   * first marker, nor a marker for a turn that is still queued. If `allow`
   * returns false before COMMIT, roll back so the row stays queued. */
  start(scope: string, id: string, sessionId: string, allow = this.#startGuard): boolean {
    let refused = false
    try {
      return this.#transaction('start job', () => {
        if (!this.transition(scope, id, ['queued'], 'running', { sessionId })) return false
        this.append(scope, id, 'status', { status: 'running' }, true)
        if (allow && !allow()) {
          refused = true
          throw START_DENIED
        }
        return true
      })
    } catch (error) {
      if (refused && error === START_DENIED) return false
      throw error
    }
  }

  /** 该 scope 下的任务；不存在或属于别的 scope 时为 undefined。 */
  get(scope: string, id: string): Job | undefined {
    checkKey('scope', scope)
    if (!validKey(id)) return undefined
    return this.#checked('read job', () => {
      const row = this.#q.byId.get({ scope, id })
      return row === undefined ? undefined : toJob(row)
    })
  }

  /** 不含 result 正文的轻量任务元数据，供列表锚点与权限校验使用。 */
  getMeta(scope: string, id: string): Job | undefined {
    checkKey('scope', scope)
    if (!validKey(id)) return undefined
    return this.#checked('read job', () => {
      const row = this.#q.byIdMeta.get({ scope, id })
      return row === undefined ? undefined : toJob(row)
    })
  }

  /** Exact receipt for this scope, including history outside the recent list. */
  getByRequest(scope: string, requestId: string): Job | undefined {
    checkKey('scope', scope)
    if (!validKey(requestId)) return undefined
    return this.#checked('find request', () => {
      const row = this.#q.byKey.get({ scope, requestId })
      return row === undefined ? undefined : toJob(row)
    })
  }

  /** Exact receipt metadata without loading large result text (for list lookup). */
  getByRequestMeta(scope: string, requestId: string): Job | undefined {
    checkKey('scope', scope)
    if (!validKey(requestId)) return undefined
    return this.#checked('find request', () => {
      const row = this.#q.byKeyMeta.get({ scope, requestId })
      return row === undefined ? undefined : toJob(row)
    })
  }

  hasRequest(scope: string, requestId: string): boolean {
    return this.#checked('find request', () => !!this.#q.byKey.get({scope,requestId}))
  }

  /** Whether another scope under the same prefix (e.g. another `live:` session) already registered this requestId. */
  hasRequestElsewhere(scope: string, requestId: string, prefix: string): boolean {
    checkKey('scope', scope)
    if (!validKey(requestId) || typeof prefix !== 'string' || prefix.length === 0) return false
    const end = prefixEnd(prefix)
    return this.#checked('find request', () => !!this.#q.requestElsewhere.get({ scope, requestId, prefix, end }))
  }

  ownsSession(scope: string, sessionId: string): boolean {
    return this.#checked('find session', () => !!this.#q.session.get({scope,sessionId}))
  }

  /** Whether any grant ever sent a job to this session. */
  workedIn(sessionId: string): boolean {
    return this.#checked('find session', () => !!this.#q.workedIn.get({ sessionId }))
  }

  /** Whether this scope + session already has at least one completed job (remembered-device eligibility). */
  hasCompletedJob(scope: string, sessionId: string): boolean {
    checkKey('scope', scope)
    if (!validKey(sessionId)) return false
    return this.#checked('find completed job', () => !!this.#q.completedInSession.get({ scope, sessionId }))
  }

  /** Acknowledgement is distinct from a result. The original receipt stays immutable. */
  /** 0.2.19：记下桥替这个主会话建的工作会话（只有编号和时间，没有标题和正文）。 */
  /** `cwd`：T3 指定的文件夹；没指定（跟主会话同一个文件夹）就不记。 */
  addWorker(scope: string, sessionId: string, at: number, title?: string, cwd?: string): void {
    checkKey('scope', scope)
    // Flushed durably together with the subsequent start() or refused transition.
    this.#write('record worker', () => {
      this.#q.addWorker.run(scope, sessionId, at, 'active', title ?? null, cwd ?? null)
    }, false)
  }

  setWorkerState(scope: string, sessionId: string, state: 'active' | 'owner' | 'released' | 'refused'): void {
    checkKey('scope', scope)
    const durable = state === 'refused' || state === 'owner'
    this.#write('update worker', () => {
      this.#q.setWorkerState.run(state, scope, sessionId)
    }, durable)
  }

  workers(scope: string): Array<{ sessionId: string; createdAt: number; state: 'active' | 'owner' | 'released' | 'refused'; title?: string | null; lastUsedAt?: number; cwd?: string }> {
    checkKey('scope', scope)
    return this.#checked('read workers', () => (this.#q.workers.all(scope) as Array<{
      sessionId: string; createdAt: number; state: 'active' | 'owner' | 'released' | 'refused'; title?: string | null; lastUsedAt: number | null; cwd: string | null
    }>).map(({ lastUsedAt, title, cwd, ...r }) => ({ ...r, ...(typeof cwd === 'string' ? { cwd } : {}), ...(typeof title === 'string' ? { title } : {}), ...(typeof lastUsedAt === 'number' ? { lastUsedAt } : {}) })))
  }

  worker(scope: string, sessionId: string): { sessionId: string; createdAt: number; state: 'active' | 'owner' | 'released' | 'refused'; title?: string | null; lastUsedAt?: number; cwd?: string } | undefined {
    checkKey('scope', scope)
    if (!validKey(sessionId)) return undefined
    return this.#checked('read worker', () => {
      const row = this.#q.worker.get(scope, sessionId) as {
        sessionId: string; createdAt: number; state: 'active' | 'owner' | 'released' | 'refused'; title?: string | null; lastUsedAt: number | null; cwd: string | null
      } | undefined
      if (!row) return undefined
      const { lastUsedAt, cwd, ...rest } = row
      return { ...rest, ...(typeof lastUsedAt === 'number' ? { lastUsedAt } : {}), ...(typeof cwd === 'string' ? { cwd } : {}) }
    })
  }

  /** 0.2.20：工作会话最后一次被桥使用的时间，落盘，重启后闲置照旧从这里算。 */
  touchWorker(scope: string, sessionId: string, at: number): void {
    checkKey('scope', scope)
    this.#write('touch worker', () => {
      this.#q.touchWorker.run(at, scope, sessionId)
    }, false)
  }

  /** 0.2.25：桥自己给这个工作会话设的权限（只记模式名），落盘，重启后照样分得清是桥设的还是用户自己调的。 */
  setWorkerGiven(scope: string, sessionId: string, mode: string): void {
    checkKey('scope', scope)
    this.#write('record worker mode', () => {
      this.#q.setWorkerGiven.run(mode, scope, sessionId)
    })
  }

  /** 0.2.25：桥给过的权限；旧账本没记过（或从没给过）就是 undefined。 */
  workerGiven(scope: string, sessionId: string): string | undefined {
    checkKey('scope', scope)
    if (!validKey(sessionId)) return undefined
    return this.#checked('read worker mode', () => {
      const row = this.#q.workerGiven.get(scope, sessionId) as { mode: unknown } | undefined
      return typeof row?.mode === 'string' ? row.mode : undefined
    })
  }

  /**
   * 0.2.21：桥要交给 DSH 的那句话的消息编号，在交出去之前登记（只加列 bridge_message_ids，旧版本不读它）。
   * 只有在跑的任务能登记；登记不上就不发（调用方抛错）。同一任务再登记会追加，不覆盖。
   */
  recordMessage(scope: string, id: string, messageId: string): boolean {
    checkKey('scope', scope)
    if (!validKey(id) || typeof messageId !== 'string' || !/^[A-Za-z0-9_.-]{1,160}$/.test(messageId)) return false
    return this.#write('record message', () => Number(this.#q.recordMessage.run({ scope, id, m: messageId }).changes) === 1)
  }

  /**
   * 0.2.21：桥登记过、发进这个会话的消息编号。用户接手按身份认：会话里任何一条来源是用户、却不在这里的消息，
   * 就是用户说的。0.2.19/0.2.20 发的句子没有登记，认不出，就当用户接手（不会误放行）。
   */
  bridgeMessages(scope: string, sessionId: string): Set<string> {
    checkKey('scope', scope)
    const out = new Set<string>()
    if (!validKey(sessionId)) return out
    return this.#checked('read bridge messages', () => {
      const rows = this.#q.bridgeMessages.all(scope, sessionId) as Array<{ ids: string }>
      for (const r of rows) for (const m of String(r.ids).split(' ')) if (m) out.add(m)
      return out
    })
  }

  /** 0.2.20：桥往这个会话发过几句。按会话直接计数，不受 list() 最多 500 条的限制；排队中、没发出的不算。 */
  countSent(scope: string, sessionId: string): number {
    checkKey('scope', scope)
    // 0.2.21: only for a worker host that cannot name messages (test doubles); DSH's own host is matched by
    // message identity (bridgeMessages). A claim is not proof the message entered the history: a first step
    // refused at pre-step, or a cancel right after the claim, journals `started` with no message in it.
    return this.#checked('count sent', () => Number(this.#q.countSent.get(scope, sessionId)?.n ?? 0))
  }

  /** 0.2.20：整个 scope 里每个会话最早一笔待核实的任务，一条查询（和 pendingReview 选的是同一笔）。 */
  pendingReviews(scope: string): Map<string, string> {
    checkKey('scope', scope)
    return this.#checked('read session holds', () => {
      const out = new Map<string, string>()
      const rows = this.#q.pendingReviews.all(scope) as Array<{ sessionId: string; id: string }>
      for (const r of rows) if (!out.has(r.sessionId)) out.set(r.sessionId, r.id)
      return out
    })
  }

  /** Anchor the page in the whole journal. A job closing between pages must not move the cursor. */
  listOpen(scope: string, afterId?: string, limit?: number): Job[] {
    checkKey('scope', scope)
    if (afterId !== undefined && !validKey(afterId)) return []
    const bounded = limit !== undefined ? clamp(limit, LIST_LIMIT.def, ACTIVE_LIMIT.max) : undefined
    return this.#checked('list open jobs', () => {
      const rows = afterId === undefined
        ? (bounded === undefined
          ? this.#q.listOpenAll.all({ scope })
          : this.#q.listOpenLimit.all({ scope, limit: bounded }))
        : (bounded === undefined
          ? this.#q.listOpenAfter.all({ scope, afterId })
          : this.#q.listOpenAfterLimit.all({ scope, afterId, limit: bounded }))
      return rows.map(toJob)
    })
  }

  /** 0.2.20：该 scope 一共登记过几笔，给面板写「另有 N 笔更早的」。 */
  countJobs(scope: string): number {
    checkKey('scope', scope)
    return this.#checked('count jobs', () => Number(this.#q.countJobs.get(scope)?.n ?? 0))
  }

  setting(scope: string, key: string): string | undefined {
    checkKey('scope', scope)
    return this.#checked('read setting', () => this.#q.setting.get(scope, key)?.value as string | undefined)
  }

  setSetting(scope: string, key: string, value: string): void {
    checkKey('scope', scope)
    this.#write('write setting', () => {
      this.#q.setSetting.run(scope, key, value)
    })
  }

  pendingReview(scope: string, sessionId: string): string | undefined {
    return this.#checked('read session hold', () => this.#q.review.get({scope,sessionId})?.id as string | undefined)
  }

  /** Local owner only. A grant rotation must not erase the main session's hold.
   * Never return these rows on a client link or match a work session in another scope. */
  mainReviews(sessionId: string) {
    return this.#checked('read main session holds', () => this.#q.mainReviews.all({sessionId}) as Array<{
      scope: string; id: string; startedAt: number; updatedAt: number; error: string | null
    }>)
  }

  activeProfileScopes(): string[] {
    return this.#checked('read active local profiles', () => this.#q.activeProfiles.all().map(row => String(row.scope)))
  }

  /** A profile name can veto a duplicate after rotation, never authorize access
   * to a previous grant. Remember just the name once per sending scope. */
  priorProfileRequest(scope: string, profile: string, sessionId: string, requestId: string): boolean {
    return this.withoutBusyWait(() => {
      if (this.setting(scope, 'desktop-profile') === undefined) this.setSetting(scope, 'desktop-profile', profile)
      return this.#checked('check previous enrollment', () =>
        !!this.#q.priorProfileRequest.get({scope, profile, sessionId, requestId}))
    })
  }

  isReviewed(scope: string, id: string): boolean {
    return this.#checked('read job review', () => !!this.#q.reviewed.get({scope,id}))
  }

  acknowledge(scope: string, id: string): boolean {
    return this.#write('acknowledge stopped session', () =>
      this.#q.acknowledge.run({scope,id,at:Date.now()}).changes === 1)
  }

  /** 该 scope 下最近登记的任务，按登记顺序（n）新→旧；limit 默认 50，最多 500。 */
  list(scope: string, limit?: number, beforeId?: string): Job[] {
    checkKey('scope', scope)
    const n = clamp(limit, LIST_LIMIT.def, LIST_LIMIT.max)
    if (beforeId !== undefined) checkKey('id', beforeId)
    return this.#checked('list jobs', () => (beforeId === undefined
      ? this.#q.list.all({ scope, limit: n })
      : this.#q.older.all({ scope, limit: n, beforeId })).map(toJob))
  }

  /** 与 list() 顺序和分页完全一致，但不读取大字段 result，供列表页和面板展示使用。 */
  listMeta(scope: string, limit?: number, beforeId?: string): Job[] {
    checkKey('scope', scope)
    const n = clamp(limit, LIST_LIMIT.def, LIST_LIMIT.max)
    if (beforeId !== undefined) checkKey('id', beforeId)
    return this.#checked('list jobs', () => (beforeId === undefined
      ? this.#q.listMeta.all({ scope, limit: n })
      : this.#q.olderMeta.all({ scope, limit: n, beforeId })).map(toJob))
  }

  /**
   * 活跃任务（queued/running/cancelling），按 updatedAt 旧→新；供主控重启后判断孤儿。给 scope 只列该 scope，
   * 不给列所有 scope。本类自己从不据此改状态。limit 默认 100，最多 1000。
   */
  listActive(limit?: number, scope?: string): Job[] {
    if (scope !== undefined) checkKey('scope', scope)
    const n = clamp(limit, ACTIVE_LIMIT.def, ACTIVE_LIMIT.max)
    return this.#checked('list active jobs', () => this.#q.active.all({ limit: n, scope: scope ?? null }).map(toJob))
  }

  /**
   * CAS 迁移：仅当任务当前状态在 from 中时迁到 to 并应用 patch，返回迁移后的任务；否则返回 undefined、什么也不写。
   * from 中任何一条到 to 的边不合法即报 invalid（调用方错误，与竞争无关）。patch 中未给的字段保持原值。
   */
  transition(scope: string, id: string, from: State[], to: State, patch?: JobPatch, now?: number): Job | undefined {
    checkKey('scope', scope)
    checkEdges(from, to)
    const clean = this.#patch(patch)
    const at = time(now)
    if (!validKey(id)) return undefined
    const durable = isTerminal(to) || to === 'running'
    return this.#write('transition job', () => {
      const row = this.#q.byId.get({ scope, id })
      if (row === undefined) return undefined
      const current = toJob(row)
      if (!from.includes(current.state)) return undefined
      if (clean.sessionId !== null && current.sessionId !== undefined && current.sessionId !== clean.sessionId) {
        throw new JobStoreError('conflict', 'job is already bound to a different session')
      }
      const updated = this.#q.update.get({
        n: Number(row.n), from: current.state, to, terminal: isTerminal(to) ? 1 : 0, now: at,
        sessionId: clean.sessionId, result: clean.result, error: clean.error,
      })
      return updated === undefined ? undefined : toJob(updated)
    }, durable)
  }

  /**
   * 给活跃任务追加一条白名单事件，返回其 seq（从 1 起，连续递增）。任务不存在、属于别的 scope 或已终态时返回 0、不写。
   * progress=true 时同时推进 lastProgressAt。类型不在白名单、data 不能序列化（循环、BigInt）报 invalid。
   */
  append(scope: string, id: string, type: string, data: unknown, progress?: boolean, now?: number): number {
    checkKey('scope', scope)
    this.#checkType(type)
    const at = time(now)
    const json = this.#encode(data)
    const dispatch = type === 'status.route'
    const output = !dispatch && listed(this.#outputs, type) ? 1 : 0
    if (!validKey(id)) return 0
    // Standalone progress/stream events use WAL NORMAL so they do not force per-event fsync;
    // when called inside start() or transaction(), they inherit the outer FULL transaction.
    return this.#write('append event', () => {
      const bumped = this.#q.bump.get({ scope, id, now: at, progress: progress === true ? 1 : 0, output,
        dispatch: dispatch ? 1 : 0, endpoint: dispatch ? dispatchEndpoint(json) ?? null : null })
      if (bumped === undefined) return 0
      const job = Number(bumped.n)
      const seq = Number(bumped.last_seq)
      this.#q.insertEvent.run({ job, seq, at, type, data: json })
      if (seq > this.#limits.maxEventsPerJob) this.#q.evict.run({ job, upto: seq - this.#limits.maxEventsPerJob })
      return seq
    }, false)
  }

  /** seq > after 的事件，按 seq 升序，最多 limit 条（默认 100，最多 1000）。任务不存在或属于别的 scope 时为空。 */
  events(scope: string, id: string, after?: number, limit?: number): JobEvent[] {
    checkKey('scope', scope)
    if (!validKey(id)) return []
    const from = typeof after === 'number' && Number.isFinite(after) && after > 0 ? Math.floor(after) : 0
    const n = clamp(limit, EVENTS_LIMIT.def, EVENTS_LIMIT.max)
    return this.#checked('read events', () => this.#q.events.all({ scope, id, after: from, limit: n }).map((row) => {
      let data: unknown
      try {
        data = JSON.parse(String(row.data)) as unknown
      } catch (error) {
        throw new JobStoreError('corrupt', 'stored event data is not valid JSON', { cause: error })
      }
      return { seq: Number(row.seq), at: Number(row.at), type: String(row.type), data }
    }))
  }

  /**
   * 任务及其阶段时刻，读自同一快照；不存在或属于别的 scope 时为 undefined。只有时间和状态，没有正文。
   * 列为空（旧版本写下的记录）时只从仍保留的事件取真实落库时间：running 取 seq=1 且为 status:running 的事件；
   * 首次输出取第一条输出类事件，但仅当该任务从未淘汰过事件（否则更早的输出可能已被淘汰，不能冒充第一条）。
   */
  timeline(scope: string, id: string): { job: Job; phases: JobPhases; endpoint?: string; firstWait?: JobFirstWait; wait?: { at: number; beforeRun: boolean } } | undefined {
    checkKey('scope', scope)
    if (!validKey(id)) return undefined
    return this.#snapshot('read timeline', () => {
      const row = this.#q.timelineJob.get({ scope, id })
      if (row === undefined) return undefined
      const saved = this.#q.eventSummary.get(Number(row.n)) as EventSummary | undefined
      // firstWait describes the retained log. The trace uses the original wait, even after compaction.
      const firstWait = this.#firstWaitByJob(Number(row.n))
      const info = saved ?? this.#eventSummary(row, firstWait)
      const phases: JobPhases = {}
      if (info.runningAt !== null) phases.runningAt = info.runningAt
      if (info.firstOutputAt !== null) phases.firstOutputAt = info.firstOutputAt
      if (row.cancelling_at !== null) phases.cancellingAt = Number(row.cancelling_at)
      return {
        job: toJob(row), phases,
        ...(firstWait !== undefined ? { firstWait } : {}),
        ...(safeEndpoint(info.endpoint) ? { endpoint: info.endpoint } : {}),
        ...(info.waitingAt !== null ? { wait: { at: info.waitingAt, beforeRun: !!info.waitBeforeRun } } : {}),
      }
    })
  }

  /** 同一读法用于展示和首次裁剪。旧版可能只在事件里留下阶段时间和派发端点。 */
  #eventSummary(row: Row, wait: JobFirstWait | undefined): EventSummary {
    const job = Number(row.n)
    const stamp = (value: SQLOutputValue | undefined) =>
      typeof value === 'number' || typeof value === 'bigint' ? Number(value) : undefined
    let runningAt = stamp(row.running_at)
    let firstOutputAt = stamp(row.first_output_at)
    // A running_at written here means this version ran the job, so an empty first_output_at is authoritative.
    // Without it the row predates these columns: fall back to what the retained events prove.
    if (runningAt === undefined && Number(row.last_seq) > 0) {
      let head = true
      for (const event of this.#q.ordered.iterate({ job })) {
        if (head) {
          head = false
          // Retention only ever drops a prefix: a first retained seq above 1 means earlier events are gone.
          if (Number(event.seq) !== 1) break
          if (String(event.type) === 'status' && runningMarker(event.data)) runningAt = Number(event.at)
        }
        if (firstOutputAt !== undefined) break
        if (event.type !== 'status.route' && listed(this.#outputs, String(event.type))) {
          firstOutputAt = Number(event.at)
          break
        }
      }
    }
    const last = this.#q.lastDispatch.get({ job })
    const endpoint = last ? dispatchEndpoint(last.data)
      : safeEndpoint(row.dispatch_endpoint) ? row.dispatch_endpoint : undefined
    return {
      runningAt: runningAt ?? null, firstOutputAt: firstOutputAt ?? null, endpoint: endpoint ?? null,
      waitingAt: wait?.at ?? null, waitBeforeRun: wait?.reason === 'session_busy' ? 1 : 0,
    }
  }

  /** 一条只读查询统计当前快照，不取出正文，不做 WAL 回写。内存库的文件大小为 0。 */
  scopeStats(scope?: string): ScopeStats {
    if (scope !== undefined) checkKey('scope', scope)
    return this.#checked('read journal statistics', () => {
      const row = (scope === undefined ? this.#q.stats.get() : this.#q.scopedStats.get(scope))!
      const file = this.#live().location()
      const size = (suffix: string) => file === null ? 0 : statSync(file + suffix, { throwIfNoEntry: false })?.size ?? 0
      return {
        totalJobs: Number(row.totalJobs), activeJobs: Number(row.activeJobs), pendingReview: Number(row.pendingReview),
        terminalJobs: Number(row.terminalJobs), eventRows: Number(row.eventRows), resultBytes: Number(row.resultBytes),
        freePages: Number(row.freePages), dbBytes: size(''), walBytes: size('-wal'),
      }
    })
  }

  #firstWaitByJob(job: number): JobFirstWait | undefined {
    for (const event of this.#q.waitEvents.iterate({ job })) {
      const marker = waitMarker(event.data)
      if (marker === undefined) continue
      const at = Number(event.at)
      if (!Number.isSafeInteger(at) || at < 0) continue
      return marker.reason === undefined ? { at } : { at, reason: marker.reason }
    }
    return undefined
  }

  /**
   * 仅供主动清理。每笔默认保留最后一条，每次提交最多 500 条，批间归还事件循环和写锁。
   * 遇忙只报告已提交的删除数，原参数重试即可。jobs、核实记录和序号都不改。
   */
  async compactTerminalEvents(options: CompactTerminalEventsOptions): Promise<{ deletedEvents: number; stoppedEarly: boolean }> {
    if (!options || (options.scope === undefined && options.olderThanMs === undefined)) {
      throw new JobStoreError('invalid', 'specify olderThanMs or scope')
    }
    if (this.#writing) throw new JobStoreError('invalid', 'compaction requires its own transactions')
    const { scope, olderThanMs } = options
    if (scope !== undefined) checkKey('scope', scope)
    const before = olderThanMs === undefined ? null : time(olderThanMs)
    const keepTail = positiveInt(options.keepTail, 1, 'keepTail')
    const batchSize = Math.min(COMPACT_BATCH, positiveInt(options.batchSize, COMPACT_BATCH, 'batchSize'))
    if (options.dryRun === true) {
      let estimated = 0, after = 0
      const end = this.withoutBusyWait(() => this.#checked('read last job', () => Number(this.#q.lastJob.get()!.n)))
      try {
        while (after < end) {
          const batch = this.withoutBusyWait(() => this.#checked('preview terminal events', () => {
            const params = { after, end, before, keepTail }
            const rows = scope === undefined ? this.#q.compactPage.all(params) : this.#q.scopedCompactPage.all({ ...params, scope })
            let count = 0, cursor = after
            for (const row of rows) {
              const job = Number(row.n)
              if (row.upto !== null) count += Number(this.#q.evictCount.get({ job, upto: Number(row.upto) })!.n)
              cursor = job
            }
            return { count, cursor: rows.length < COMPACT_PAGE ? end : cursor }
          }))
          estimated += batch.count
          after = batch.cursor
          if (after < end) await yieldTurn()
        }
      } catch (error) {
        if (journalBusy(error)) return { deletedEvents: estimated, stoppedEarly: true }
        throw error
      }
      return { deletedEvents: estimated, stoppedEarly: false }
    }
    if (this.#readOnly) throw new JobStoreError('invalid', 'cannot compact a read-only job store')
    let deletedEvents = 0, after = 0
    try {
      // Bound this pass even as new jobs arrive. Recheck every page under its own write reservation.
      const end = this.withoutBusyWait(() => this.#checked('read last job', () => Number(this.#q.lastJob.get()!.n)))
      while (after < end) {
        const batch = this.withoutBusyWait(() => this.#write('compact terminal events', () => {
          const params = { after, end, before, keepTail }
          const rows = scope === undefined ? this.#q.compactPage.all(params) : this.#q.scopedCompactPage.all({ ...params, scope })
          let removed = 0, cursor = after
          for (const row of rows) {
            const job = Number(row.n)
            if (row.upto !== null) {
              const first = Number(this.#q.firstSeq.get(job)!.seq)
              const upto = Math.min(Number(row.upto), first + batchSize - removed - 1)
              if (!this.#q.eventSummary.get(job)) this.#q.saveSummary.run({ job, ...this.#eventSummary(row, this.#firstWaitByJob(job)) })
              removed += Number(this.#q.evict.run({ job, upto }).changes)
              // Resume this same job if the budget cut its prefix in two.
              if (upto < Number(row.upto)) return { removed, cursor }
            }
            cursor = job
            if (removed === batchSize) return { removed, cursor }
          }
          return { removed, cursor: rows.length < COMPACT_PAGE ? end : cursor }
        }, false))
        deletedEvents += batch.removed
        after = batch.cursor
        if (after < end) await yieldTurn()
      }
    } catch (error) {
      if (journalBusy(error)) return { deletedEvents, stoppedEarly: true }
      throw error
    }
    return { deletedEvents, stoppedEarly: false }
  }

  /**
   * 删除 updatedAt < before 的终态任务及其事件（可限定 scope），返回删除的任务数。活跃任务从不删；绑定了会话、
   * 尚未经本人核对的 uncertain 任务也不删：删掉它会无声解除该会话的暂停。
   */
  prune(before: number, scope?: string): number {
    const cutoff = time(before)
    if (scope !== undefined) checkKey('scope', scope)
    return this.#write('prune jobs', () => Number(this.#q.prune.run({ before: cutoff, scope: scope ?? null }).changes), false)
  }

  /** 关闭连接；可重复调用。之后的其它调用报 closed。 */
  close(): void {
    if (this.#sweepHandle !== undefined) {
      clearImmediate(this.#sweepHandle)
      this.#sweepHandle = undefined
    }
    if (this.#sweepRetryTimer !== undefined) {
      clearTimeout(this.#sweepRetryTimer)
      this.#sweepRetryTimer = undefined
    }
    this.#sweepPending.length = 0
    this.#sweepAgain = false
    this.#sweepRetries = 0
    const db = this.#db
    if (db === null) return
    this.#db = null
    db.close()
  }

  /** Sweep stale `<db>.owner-<sha256>` reservation files in small idle slices so
   * startup and session enable never block. Any file held by another owner is kept. */
  #scheduleOwnerSweep(): void {
    const db = this.#db
    if (db === null || db.location() === null) return
    if (this.#sweepHandle !== undefined || this.#sweepRetryTimer !== undefined) {
      this.#sweepAgain = true
      return
    }
    this.#sweepRetries = 0
    this.#sweepHandle = setImmediate(() => {
      this.#sweepHandle = undefined
      this.#sweepOwnerBatch()
    })
    this.#sweepHandle.unref()
  }

  #sweepOwnerBatch(): void {
    const db = this.#db
    if (db === null) return
    const path = db.location()
    if (path === null) return
    if (this.#sweepPending.length === 0) {
      this.#sweepAgain = false
      const dir = dirname(path)
      const prefixes = [basename(path) + '.owner-', basename(path) + '.owners-']
      try {
        for (const entry of readdirSync(dir)) {
          if (!prefixes.some(prefix => entry.startsWith(prefix) && OWNER_SUFFIX.test(entry.slice(prefix.length)))) continue
          const full = join(dir, entry)
          if (!this.#ownerLocks.has(full)) this.#sweepPending.push(full)
        }
      } catch {
        return
      }
    }
    const budget = performance.now() + 4
    let done = 0
    let gateBusy = false
    while (this.#sweepPending.length > 0 && done < 8 && (done === 0 || performance.now() < budget)) {
      const candidate = this.#sweepPending.pop()!
      done++
      if (this.#ownerLocks.has(candidate)) continue
      if (sweepOwnerFile(path, candidate) === 'gate-busy') {
        this.#sweepPending.push(candidate)
        gateBusy = true
        break
      }
      this.#sweepRetries = 0
    }
    if (gateBusy && this.#db !== null) {
      if (this.#sweepRetries < SWEEP_GATE_RETRIES) {
        this.#sweepRetries++
        this.#sweepRetryTimer = setTimeout(() => {
          this.#sweepRetryTimer = undefined
          this.#sweepOwnerBatch()
        }, SWEEP_RETRY_DELAY_MS)
        this.#sweepRetryTimer.unref()
      } else {
        this.#sweepPending.length = 0
        this.#sweepAgain = false
        this.#sweepRetries = 0
      }
      return
    }
    if ((this.#sweepPending.length > 0 || this.#sweepAgain) && this.#db !== null) {
      this.#sweepHandle = setImmediate(() => {
        this.#sweepHandle = undefined
        this.#sweepOwnerBatch()
      })
      this.#sweepHandle.unref()
    }
  }

  #live(): DatabaseSync {
    if (this.#db === null) throw new JobStoreError('closed', 'job store is closed')
    return this.#db
  }

  #write<T>(what: string, fn: () => T, durable = true): T {
    const checked = () => this.#checked(what, fn)
    return this.#writing ? checked() : this.#transaction(what, checked, durable)
  }

  // start() composes the same validated transition and append in one transaction.
  // Nothing is published to the Runner until the outer COMMIT succeeds.
  // Boundary transitions (registered/sent/ended) force synchronous=FULL; standalone
  // progress/worker metadata writes use WAL synchronous=NORMAL to avoid per-event fsync stalls.
  #transaction<T>(what: string, run: () => T, durable = true): T {
    const db = this.#live()
    const target: 'NORMAL' | 'FULL' = durable ? 'FULL' : 'NORMAL'
    if (this.#syncMode !== target) {
      this.#checked(what, () => db.exec(`PRAGMA synchronous = ${target}`))
      this.#syncMode = target
    }
    this.#checked(what, () => db.exec('BEGIN IMMEDIATE'))
    this.#writing = true
    try {
      const out = run()
      this.#checked(what, () => db.exec('COMMIT'))
      return out
    } finally {
      this.#writing = false
      if (db.isOpen && db.isTransaction) {
        try { db.exec('ROLLBACK') } catch { /* 已由 SQLite 回滚 */ }
      }
    }
  }

  #checked<T>(what: string, fn: () => T): T {
    this.#live()
    try {
      return fn()
    } catch (error) {
      if (error instanceof JobStoreError) throw error
      const message = sqliteBusy(error) ? 'JOURNAL_BUSY' : `cannot ${what}: ${messageOf(error)}`
      throw new JobStoreError('unavailable', message, { cause: error })
    }
  }

  /** 多条 SELECT 读同一快照（WAL 下的延迟读事务，不阻塞写入者）。 */
  #snapshot<T>(what: string, fn: () => T): T {
    const db = this.#live()
    try {
      db.exec('BEGIN')
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (error) {
      if (db.isOpen && db.isTransaction) {
        try { db.exec('ROLLBACK') } catch { /* 已结束 */ }
      }
      if (error instanceof JobStoreError) throw error
      throw new JobStoreError('unavailable', `cannot ${what}: ${messageOf(error)}`, { cause: error })
    }
  }

  #checkType(type: string): void {
    if (!validType(type)) throw new JobStoreError('invalid', 'event type must look like `name` or `name.sub`, at most 64 characters')
    if (sensitiveType(type)) throw new JobStoreError('invalid', 'event type names private content and is never persisted')
    if (listed(this.#types, type)) return
    throw new JobStoreError('invalid', 'event type is not in the whitelist')
  }

  #encode(data: unknown): string {
    let clean: unknown
    try {
      clean = sanitize(data, 0, new Set())
    } catch (error) {
      throw new JobStoreError('invalid', 'event data must be JSON-serializable (no cycles, no BigInt)', { cause: error })
    }
    const json = JSON.stringify(clean === undefined ? null : clean)
    const bytes = Buffer.byteLength(json, 'utf8')
    return bytes > this.#limits.maxEventBytes ? JSON.stringify({ truncated: true, bytes }) : json
  }

  #patch(patch: JobPatch | undefined): { sessionId: string | null; result: string | null; error: string | null } {
    if (patch === undefined || patch === null) return { sessionId: null, result: null, error: null }
    if (typeof patch !== 'object') throw new JobStoreError('invalid', 'patch must be an object')
    const { sessionId, result, error } = patch
    if (sessionId !== undefined) checkKey('sessionId', sessionId)
    if (result !== undefined && typeof result !== 'string') throw new JobStoreError('invalid', 'result must be a string')
    if (error !== undefined && typeof error !== 'string') throw new JobStoreError('invalid', 'error must be a string')
    return {
      sessionId: sessionId ?? null,
      result: result === undefined ? null : truncateBytes(scrub(result), this.#limits.maxResultBytes),
      error: error === undefined ? null : truncateBytes(scrub(error), this.#limits.maxErrorBytes),
    }
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS job_store_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS jobs (
  n INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'uncertain')),
  session_id TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_progress_at INTEGER NOT NULL,
  ended_at INTEGER,
  result TEXT,
  error TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  UNIQUE (scope, request_id)
) STRICT;
CREATE INDEX IF NOT EXISTS jobs_by_scope ON jobs (scope, started_at DESC, n DESC);
CREATE INDEX IF NOT EXISTS jobs_by_scope_n ON jobs (scope, n DESC);
CREATE INDEX IF NOT EXISTS jobs_by_session ON jobs (scope, session_id, state);
CREATE INDEX IF NOT EXISTS jobs_by_request ON jobs (request_id, scope);
CREATE TABLE IF NOT EXISTS reviewed_jobs (
  job INTEGER PRIMARY KEY REFERENCES jobs (n) ON DELETE CASCADE,
  reviewed_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS jobs_active ON jobs (updated_at, n) WHERE state IN ('queued', 'running', 'cancelling');
CREATE INDEX IF NOT EXISTS jobs_ended ON jobs (updated_at) WHERE state IN ('completed', 'failed', 'cancelled', 'uncertain');
CREATE INDEX IF NOT EXISTS jobs_open_by_scope ON jobs (scope, n) WHERE state IN ('queued', 'running', 'cancelling', 'uncertain');
CREATE INDEX IF NOT EXISTS jobs_uncertain_by_scope ON jobs (scope, n, session_id, id) WHERE state = 'uncertain' AND session_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS job_events (
  job INTEGER NOT NULL REFERENCES jobs (n) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (job, seq)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS job_events_wait ON job_events (job, seq) WHERE type = 'status.wait';
CREATE INDEX IF NOT EXISTS job_events_route ON job_events (job, seq) WHERE type = 'status.route';
-- Only explicitly compacted jobs have a row. No message, result or event body is copied here.
CREATE TABLE IF NOT EXISTS job_event_summary (
  job INTEGER PRIMARY KEY REFERENCES jobs (n) ON DELETE CASCADE,
  started INTEGER NOT NULL,
  running_at INTEGER,
  first_output_at INTEGER,
  endpoint TEXT,
  waiting_at INTEGER,
  wait_before_run INTEGER NOT NULL
) STRICT;
-- 0.2.19：桥自己建的工作会话和并行开关。只加表；0.2.18 只认上面的表，照常打开。
CREATE TABLE IF NOT EXISTS bridge_workers (
  scope TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'owner', 'released', 'refused')),
  title TEXT,
  last_used_at INTEGER,
  given_mode TEXT,
  cwd TEXT,
  PRIMARY KEY (scope, session_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bridge_settings (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (scope, key)
) STRICT, WITHOUT ROWID;
INSERT OR IGNORE INTO job_store_meta (key, value) VALUES ('schema', '${SCHEMA_VERSION}');
`

/**
 * 阶段时刻列：可空、无默认值，按需补到已有的 jobs 表上。不改 schema 版本：旧版本按列名读写，看不到它们也照常工作，
 * 所以同一文件可以回退到旧版本再升回来（旧版本期间的迁移不记时刻，只会让对应阶段显示为缺失）。
 */
const PHASE_COLUMNS: readonly string[] = ['running_at', 'first_output_at', 'cancelling_at']

function receiptColumns(db: DatabaseSync): Set<string> {
  return new Set(db.prepare('PRAGMA table_info(jobs)').all().map(row => String(row.name)))
}

// A current file has nothing to initialize. Verify the objects the installer
// would create as well as the additive columns (old releases also say schema 1).
// prepare() still compiles the actual queries before the connection can be used.
const START_DENIED = Symbol('start-denied')
const REQUEST_ELSEWHERE = Symbol('request-elsewhere')
const OWNER_SUFFIX = /^[0-9a-f]{64}$/
const OWNER_GATE_SUFFIX = '.owners'
const OWNER_GATE_MIN_WAIT_MS = 5000
const CLAIM_INODE_RETRIES = 8
const GATE_IO_RETRIES = 8
const SWEEP_GATE_RETRIES = 8
const SWEEP_RETRY_DELAY_MS = 15

let gateWaitCell: Int32Array | undefined

function prefixEnd(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
}

function briefPause(ms: number): void {
  if (ms <= 0) return
  try {
    gateWaitCell ??= new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(gateWaitCell, 0, 0, ms)
  } catch {
    // Fallback if Atomics.wait is disallowed in the current realm.
  }
}

function statInode(fsPath: string): { dev: bigint; ino: bigint } | null {
  try {
    const st = statSync(fsPath, { bigint: true })
    return { dev: st.dev, ino: st.ino }
  } catch {
    return null
  }
}

function sameInode(a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

function sqliteLockTransient(error: unknown): boolean {
  const primary = ((error as { errcode?: number } | null)?.errcode ?? 0) & 0xff
  return primary === 10 || primary === 14 // SQLITE_IOERR / SQLITE_CANTOPEN during concurrent unlink
}

/** Serialize per-scope owner-file open/lock/unlink operations via a never-unlinked
 * per-journal SQLite gate file (`<db>.owners`). Because the gate file is never unlinked,
 * its inode stays immutable and POSIX unlink-vs-open split-brain / SQLITE_IOERR cannot occur. */
function withOwnerGate<T>(gatePath: string, timeoutMs: number, fn: () => T): T {
  const deadline = performance.now() + timeoutMs
  let ioAttempts = 0
  for (;;) {
    let gate: DatabaseSync | null = null
    let entered = false
    try {
      const remaining = timeoutMs > 0 ? Math.max(1, Math.ceil(deadline - performance.now())) : 0
      gate = new DatabaseSync(gatePath, { timeout: remaining })
      gate.exec('BEGIN IMMEDIATE')
      entered = true
      return fn()
    } catch (error) {
      if (entered) throw error
      const remaining = deadline - performance.now()
      if (timeoutMs > 0 && remaining > 0) {
        if (sqliteBusy(error)) {
          briefPause(Math.min(5, Math.ceil(remaining)))
          continue
        }
        if (sqliteTransient(error) && ++ioAttempts <= GATE_IO_RETRIES) {
          briefPause(Math.min(5, Math.ceil(remaining)))
          continue
        }
      }
      throw error
    } finally {
      if (gate !== null) {
        try { if (gate.isTransaction) gate.exec('ROLLBACK') } catch { /* closing */ }
        try { gate.close() } catch { /* already closed */ }
      }
    }
  }
}

function acquireMemoryOwnerLock(uri: string): DatabaseSync {
  const lock = new DatabaseSync(uri, { timeout: 0 })
  try {
    lock.exec('BEGIN IMMEDIATE')
    return lock
  } catch (error) {
    try { lock.close() } catch { /* already closed */ }
    if (sqliteBusy(error)) throw Error('ALREADY_ENABLED')
    throw error
  }
}

function closeOwnerLocks(locks: DatabaseSync[]): void {
  for (const lock of locks.reverse()) {
    try { if (lock.isTransaction) lock.exec('ROLLBACK') } catch { /* closing */ }
    try { lock.close() } catch { /* still release every other reservation */ }
  }
}

function acquireDiskOwnerLocks(journalPath: string, names: string[], gateTimeoutMs: number): DatabaseSync[] {
  try {
    return withOwnerGate(toNamespacedPath(journalPath + OWNER_GATE_SUFFIX), gateTimeoutMs, () => {
      const locks: DatabaseSync[] = []
      try {
        for (const name of names) locks.push(reserveOwnerFile(toNamespacedPath(name)))
        return locks
      } catch (error) {
        closeOwnerLocks(locks)
        throw error
      }
    })
  } catch (error) {
    if (sqliteBusy(error)) {
      throw new JobStoreError('unavailable', `job store owner gate is busy: ${messageOf(error)}`, { cause: error })
    }
    throw error
  }
}

function reserveOwnerFile(fsName: string): DatabaseSync {
  for (let attempt = 0; attempt < CLAIM_INODE_RETRIES; attempt++) {
    const before = statInode(fsName)
    let lock: DatabaseSync | null = null
    try {
      lock = new DatabaseSync(fsName, { timeout: 0 })
      lock.exec('BEGIN IMMEDIATE')
      const after = statInode(fsName)
      if (after !== null && (before === null || sameInode(before, after))) {
        return lock
      }
      // The file vanished or changed inode mid-open (e.g. mixed-version sweeper race): release and retry.
      try { if (lock.isTransaction) lock.exec('ROLLBACK') } catch { /* closing */ }
      lock.close()
      lock = null
    } catch (error) {
      if (lock !== null) {
        try { if (lock.isTransaction) lock.exec('ROLLBACK') } catch { /* closing */ }
        try { lock.close() } catch { /* already closed */ }
      }
      if (sqliteBusy(error)) throw Error('ALREADY_ENABLED')
      if (sqliteLockTransient(error) && attempt + 1 < CLAIM_INODE_RETRIES) continue
      throw error
    }
  }
  throw new JobStoreError('unavailable', 'cannot stabilize scope lock file')
}

function sweepOwnerFile(journalPath: string, candidate: string): 'done' | 'gate-busy' {
  const gatePath = toNamespacedPath(journalPath + OWNER_GATE_SUFFIX)
  const fsCandidate = toNamespacedPath(candidate)
  try {
    return withOwnerGate(gatePath, 0, () => {
      // Re-check under the gate so we never recreate an already-swept file.
      const before = statInode(fsCandidate)
      if (before === null) return 'done'
      let probe: DatabaseSync | null = null
      let removable = false
      let unlinked = false
      try {
        probe = new DatabaseSync(fsCandidate, { timeout: 0 })
        probe.exec('BEGIN IMMEDIATE')
        const after = statInode(fsCandidate)
        if (after !== null && sameInode(before, after)) {
          removable = true
          // POSIX: unlink while holding both `probe` (BEGIN IMMEDIATE) and `gate` so no live holder
          // or concurrent opener can ever observe two different inodes for the same scope.
          // Windows: open SQLite handle blocks unlink; fall through to post-close unlink while still holding `gate`.
          try {
            unlinkSync(fsCandidate)
            unlinked = true
          } catch {
            // Expected on Windows while `probe` is open; unlinked right after probe.close() under `gate`.
          }
        }
        if (probe.isTransaction) probe.exec('ROLLBACK')
      } catch {
        // Held by a live owner, already removed, or unreadable: leave it alone.
      } finally {
        try { probe?.close() } catch { /* already closed */ }
      }
      if (removable && !unlinked) {
        // Windows path (still inside `gate`; Windows share-mode also blocks unlinking any legacy live handle).
        try { unlinkSync(fsCandidate) } catch { /* taken by another owner or already removed */ }
      }
      return 'done'
    })
  } catch (error) {
    return sqliteBusy(error) ? 'gate-busy' : 'done'
  }
}

function currentFileSchema(db: DatabaseSync): boolean {
  if (db.location() === null) return false // private and shared-memory journals retain their instance initialization
  const count = db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE
    (type='table' AND name IN ('job_store_meta','jobs','reviewed_jobs','job_events','job_event_summary','bridge_workers','bridge_settings')) OR
    (type='index' AND name IN ('jobs_by_scope','jobs_by_scope_n','jobs_by_session','jobs_by_request','jobs_active','jobs_ended','jobs_open_by_scope','jobs_uncertain_by_scope','job_events_wait','job_events_route'))`).get()!.n
  if (count !== 17 || db.prepare("SELECT value FROM job_store_meta WHERE key='schema'").get()?.value !== SCHEMA_VERSION) return false
  const columns = receiptColumns(db)
  return columns.has('dispatch_endpoint') && columns.has('bridge_message_ids') && columns.has('bound_session') && PHASE_COLUMNS.every(column => columns.has(column)) && workerColumns(db).has('title') && workerColumns(db).has('last_used_at') && workerColumns(db).has('given_mode') && workerColumns(db).has('cwd')
}

/** 0.2.20: the work session's title, kept for the owner's panel after a restart. Added in place; 0.2.19 names its columns. */
function workerColumns(db: DatabaseSync): Set<string> {
  return new Set((db.prepare('PRAGMA table_info(bridge_workers)').all() as Array<{ name: string }>).map(row => row.name))
}

function addReceiptColumns(db: DatabaseSync): void {
  const have = receiptColumns(db)
  for (const column of PHASE_COLUMNS) {
    if (!have.has(column)) db.exec(`ALTER TABLE jobs ADD COLUMN ${column} INTEGER`)
  }
  if (!have.has('dispatch_endpoint')) db.exec('ALTER TABLE jobs ADD COLUMN dispatch_endpoint TEXT')
  // 0.2.21: the bridge's own message ids, space-separated. Nullable, at the end; 0.2.19/0.2.20 name their columns.
  if (!have.has('bridge_message_ids')) db.exec('ALTER TABLE jobs ADD COLUMN bridge_message_ids TEXT')
  // 0.2.21: the session a main-session job named at registration (receipts carry it from the start).
  if (!have.has('bound_session')) db.exec('ALTER TABLE jobs ADD COLUMN bound_session TEXT')
  if (!workerColumns(db).has('title')) db.exec('ALTER TABLE bridge_workers ADD COLUMN title TEXT')
  // 0.2.20: last use, so idle time survives a restart. Nullable, at the end; 0.2.18/0.2.19 name their columns.
  if (!workerColumns(db).has('last_used_at')) db.exec('ALTER TABLE bridge_workers ADD COLUMN last_used_at INTEGER')
  // 0.2.25: the mode the bridge gave the work session, so a restart still tells it from the owner's. Nullable, at the end;
  // 0.2.19-0.2.24 name their columns, and a row they add reads as unknown.
  if (!workerColumns(db).has('given_mode')) db.exec('ALTER TABLE bridge_workers ADD COLUMN given_mode TEXT')
  // T3 指定的文件夹：旧版本不认识这列，会把这种会话当成目录对不上而不发，不会发错地方。
  if (!workerColumns(db).has('cwd')) db.exec('ALTER TABLE bridge_workers ADD COLUMN cwd TEXT')
}

function sqliteBusy(error: unknown): boolean {
  const primary = ((error as {errcode?:number}|null)?.errcode ?? 0) & 0xff
  return primary === 5 || primary === 6 // SQLITE_BUSY / SQLITE_LOCKED (including extended codes)
}

function sqliteTransient(error: unknown): boolean {
  const primary = ((error as {errcode?:number}|null)?.errcode ?? 0) & 0xff
  return primary === 5 || primary === 6 || primary === 10 // SQLITE_BUSY / SQLITE_LOCKED / SQLITE_IOERR
}

/** A competing SQLite writer prevents every journal write, not just this job's. */
export function journalBusy(error: unknown): boolean {
  return error instanceof JobStoreError && sqliteBusy(error.cause)
}

/** Transient file contention (competing writer or brief exclusive file hold such as antivirus). */
export function journalTransient(error: unknown): boolean {
  return error instanceof JobStoreError && sqliteTransient(error.cause)
}

/** Two first openers can both read the rollback journal mode. SQLite refuses
 * a lock upgrade immediately rather than deadlocking with the other writer.
 * Wait without that read lock, then select WAL within the original open budget. */
function enableWal(db: DatabaseSync, timeout: number): void {
  const deadline = performance.now() + timeout
  let wait = timeout
  try {
    for (;;) {
      try { db.exec('PRAGMA journal_mode = WAL'); return }
      catch (error) {
        wait = Math.floor(deadline - performance.now())
        if (!sqliteBusy(error) || wait <= 0) throw error
        db.exec('PRAGMA busy_timeout = ' + wait)
        db.exec('BEGIN EXCLUSIVE; COMMIT')
      }
    }
  } finally {
    if (wait !== timeout) db.exec('PRAGMA busy_timeout = ' + timeout)
  }
}

function open(file: string, busyTimeoutMs: number, readOnly = false): DatabaseSync {
  if (readOnly) {
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(file, { readOnly: true, timeout: busyTimeoutMs, enableForeignKeyConstraints: true })
      if (!currentFileSchema(db)) throw new Error('job store schema is not initialized')
      return db
    } catch (error) {
      try { db?.close() } catch { /* 已关闭 */ }
      throw new JobStoreError('unavailable', `cannot open job store: ${messageOf(error)}`, { cause: error })
    }
  }
  if (file !== ':memory:' && !file.startsWith('file:')) {
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      closeSync(openSync(file, 'a', 0o600)) // 先以 0600 建文件，SQLite 的 -wal/-shm 沿用同样权限
    } catch (error) {
      throw new JobStoreError('unavailable', `cannot open job store: ${messageOf(error)}`, { cause: error })
    }
  }
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file, { timeout: busyTimeoutMs, enableForeignKeyConstraints: true })
    enableWal(db, busyTimeoutMs)
    db.exec('PRAGMA synchronous = FULL')
    if (currentFileSchema(db)) return db
    db.exec('BEGIN IMMEDIATE')
    db.exec(SCHEMA)
    const schema = db.prepare("SELECT value FROM job_store_meta WHERE key = 'schema'").get()?.value
    if (schema !== SCHEMA_VERSION) throw new Error(`schema is ${String(schema)}, expected ${SCHEMA_VERSION}`)
    addReceiptColumns(db)
    if (db.location() === null) db.prepare(
      "INSERT OR IGNORE INTO job_store_meta (key,value) VALUES ('memory-instance',?)").run(randomUUID())
    db.exec('COMMIT')
    return db
  } catch (error) {
    try { if (db?.isTransaction) db.exec('ROLLBACK') } catch { /* 连接已不可用 */ }
    try { db?.close() } catch { /* 已关闭 */ }
    throw new JobStoreError('unavailable', `cannot open job store: ${messageOf(error)}`, { cause: error })
  }
}

const STARTED_EVENT = `e.type = 'progress' AND e.data LIKE '%"status":"started"%'`
const UNREVIEWED = `j.state = 'uncertain' AND NOT EXISTS (SELECT 1 FROM reviewed_jobs WHERE job = j.n)`

function prepare(db: DatabaseSync): Queries {
  const stats = `SELECT count(*) AS totalJobs,
    count(*) FILTER (WHERE j.state IN ('queued','running','cancelling')) AS activeJobs,
    count(*) FILTER (WHERE ${UNREVIEWED}) AS pendingReview,
    count(*) FILTER (WHERE j.state IN ('completed','failed','cancelled','uncertain')) AS terminalJobs,
    coalesce(sum((SELECT count(*) FROM job_events WHERE job = j.n)), 0) AS eventRows,
    coalesce(sum(octet_length(j.result)), 0) AS resultBytes,
    (SELECT freelist_count FROM pragma_freelist_count) AS freePages FROM jobs j`
  // Page by rowid (or jobs_by_scope_n), including ineligible rows so an all-active
  // journal cannot cause an unbounded scan under the writer lock. Count from the
  // actual tail of (job, seq); the per-job retention policy may have run already.
  const compactPage = (scoped: boolean) => db.prepare(`
    SELECT j.n, j.last_seq, j.running_at, j.first_output_at, j.dispatch_endpoint,
      CASE WHEN j.state IN ('completed','failed','cancelled','uncertain') AND NOT (${UNREVIEWED})
        AND (:before IS NULL OR j.updated_at < :before) AND j.last_seq > :keepTail
        THEN (SELECT seq FROM job_events WHERE job = j.n ORDER BY seq DESC LIMIT 1 OFFSET :keepTail)
      END AS upto
    FROM jobs j WHERE j.n > :after AND j.n <= :end ${scoped ? 'AND j.scope = :scope' : ''}
    ORDER BY j.n LIMIT ${COMPACT_PAGE}`)
  return {
    session: db.prepare('SELECT 1 FROM jobs WHERE scope=:scope AND session_id=:sessionId LIMIT 1'),
    workedIn: db.prepare('SELECT 1 FROM jobs WHERE session_id=:sessionId LIMIT 1'),
    completedInSession: db.prepare("SELECT 1 FROM jobs WHERE scope=:scope AND session_id=:sessionId AND state='completed' LIMIT 1"),
    review: db.prepare(`SELECT id FROM jobs j WHERE scope=:scope AND session_id=:sessionId
      AND state='uncertain' AND NOT EXISTS (SELECT 1 FROM reviewed_jobs WHERE job=j.n)
      ORDER BY n LIMIT 1`),
    mainReviews: db.prepare(`SELECT scope, id, started_at AS startedAt, updated_at AS updatedAt, error FROM jobs j
      WHERE session_id=:sessionId AND ${UNREVIEWED}
      AND (scope='live:'||:sessionId OR (scope GLOB 'v2/local/in/?*/?*' AND scope NOT GLOB 'v2/local/in/*/*/*'
        AND substr(scope, -length(:sessionId)-1)='/'||:sessionId)) ORDER BY n`),
    activeProfiles: db.prepare(`SELECT DISTINCT scope FROM jobs
      WHERE state IN ('queued','running','cancelling') AND scope GLOB 'v2/local/in/?*/?*'
      AND scope NOT GLOB 'v2/local/in/*/*/*'`),
    priorProfileRequest: db.prepare(`SELECT 1 FROM jobs j JOIN bridge_settings s ON s.scope=j.scope
      WHERE j.request_id=:requestId AND j.session_id=:sessionId AND j.scope<>:scope
        AND s.key='desktop-profile' AND s.value=:profile LIMIT 1`),
    reviewed: db.prepare(`SELECT 1 FROM jobs j JOIN reviewed_jobs r ON r.job=j.n
      WHERE j.scope=:scope AND j.id=:id`),
    acknowledge: db.prepare(`INSERT OR IGNORE INTO reviewed_jobs(job, reviewed_at)
      SELECT n, :at FROM jobs WHERE id=:id AND scope=:scope AND state='uncertain' AND session_id IS NOT NULL`),
    byKey: db.prepare('SELECT * FROM jobs WHERE scope = :scope AND request_id = :requestId'),
    byKeyMeta: db.prepare(`SELECT ${JOB_LIST_COLUMNS} FROM jobs WHERE scope = :scope AND request_id = :requestId`),
    requestElsewhere: db.prepare(
      'SELECT 1 FROM jobs WHERE request_id = :requestId AND scope >= :prefix AND scope < :end AND scope <> :scope LIMIT 1',
    ),
    byId: db.prepare('SELECT * FROM jobs WHERE id = :id AND scope = :scope'),
    byIdMeta: db.prepare(`SELECT ${JOB_LIST_COLUMNS} FROM jobs WHERE id = :id AND scope = :scope`),
    timelineJob: db.prepare(`SELECT ${TIMELINE_COLUMNS} FROM jobs WHERE id = :id AND scope = :scope`),
    insert: db.prepare(`
      INSERT INTO jobs (id, scope, request_id, fingerprint, state, started_at, updated_at, last_progress_at, last_seq, error, ended_at, bound_session)
      VALUES (:id, :scope, :requestId, :fingerprint, :state, :now, :now, :now, 0, :error, :end, :bound)
      RETURNING *`),
    update: db.prepare(`
      UPDATE jobs SET
        state = :to,
        session_id = COALESCE(:sessionId, session_id),
        result = COALESCE(:result, result),
        error = COALESCE(:error, error),
        updated_at = MAX(updated_at, :now),
        last_progress_at = MAX(last_progress_at, :now),
        ended_at = CASE WHEN :terminal = 1 THEN MAX(updated_at, :now) ELSE ended_at END,
        running_at = CASE WHEN :to = 'running' THEN COALESCE(running_at, MAX(updated_at, :now)) ELSE running_at END,
        cancelling_at = CASE WHEN :to = 'cancelling' THEN COALESCE(cancelling_at, MAX(updated_at, :now)) ELSE cancelling_at END
      WHERE n = :n AND state = :from
      RETURNING *`),
    bump: db.prepare(`
      UPDATE jobs SET
        last_seq = last_seq + 1,
        updated_at = MAX(updated_at, :now),
        last_progress_at = CASE WHEN :progress = 1 THEN MAX(last_progress_at, :now) ELSE last_progress_at END,
        first_output_at = CASE WHEN :output = 1 THEN COALESCE(first_output_at, MAX(updated_at, :now)) ELSE first_output_at END,
        dispatch_endpoint = CASE WHEN :dispatch = 1 THEN :endpoint ELSE dispatch_endpoint END
      WHERE id = :id AND scope = :scope AND state IN ('queued', 'running', 'cancelling')
      RETURNING n, last_seq`),
    insertEvent: db.prepare('INSERT INTO job_events (job, seq, at, type, data) VALUES (:job, :seq, :at, :type, :data)'),
    evict: db.prepare('DELETE FROM job_events WHERE job = :job AND seq <= :upto'),
    evictCount: db.prepare('SELECT count(*) AS n FROM job_events WHERE job = :job AND seq <= :upto'),
    list: db.prepare('SELECT * FROM jobs WHERE scope = :scope ORDER BY n DESC LIMIT :limit'),
    older: db.prepare(`SELECT * FROM jobs WHERE scope = :scope
      AND n < (SELECT n FROM jobs WHERE scope = :scope AND id = :beforeId) ORDER BY n DESC LIMIT :limit`),
    listMeta: db.prepare(`SELECT ${JOB_LIST_COLUMNS} FROM jobs WHERE scope = :scope ORDER BY n DESC LIMIT :limit`),
    olderMeta: db.prepare(`SELECT ${JOB_LIST_COLUMNS} FROM jobs WHERE scope = :scope
      AND n < (SELECT n FROM jobs WHERE scope = :scope AND id = :beforeId) ORDER BY n DESC LIMIT :limit`),
    listOpenAll: db.prepare(`SELECT ${JOB_LIST_COLUMNS} FROM jobs j WHERE scope = :scope
      AND state IN ('queued', 'running', 'cancelling', 'uncertain')
      AND (state <> 'uncertain' OR NOT EXISTS (SELECT 1 FROM reviewed_jobs WHERE job = j.n))
      ORDER BY n`),
    listOpenAfter: db.prepare(`SELECT ${JOB_LIST_COLUMNS} FROM jobs j WHERE scope = :scope
      AND n > (SELECT n FROM jobs WHERE scope = :scope AND id = :afterId)
      AND state IN ('queued', 'running', 'cancelling', 'uncertain')
      AND (state <> 'uncertain' OR NOT EXISTS (SELECT 1 FROM reviewed_jobs WHERE job = j.n))
      ORDER BY n`),
    listOpenLimit: db.prepare(`SELECT ${JOB_LIST_COLUMNS} FROM jobs j WHERE scope = :scope
      AND state IN ('queued', 'running', 'cancelling', 'uncertain')
      AND (state <> 'uncertain' OR NOT EXISTS (SELECT 1 FROM reviewed_jobs WHERE job = j.n))
      ORDER BY n LIMIT :limit`),
    listOpenAfterLimit: db.prepare(`SELECT ${JOB_LIST_COLUMNS} FROM jobs j WHERE scope = :scope
      AND n > (SELECT n FROM jobs WHERE scope = :scope AND id = :afterId)
      AND state IN ('queued', 'running', 'cancelling', 'uncertain')
      AND (state <> 'uncertain' OR NOT EXISTS (SELECT 1 FROM reviewed_jobs WHERE job = j.n))
      ORDER BY n LIMIT :limit`),
    active: db.prepare(`
      SELECT * FROM jobs WHERE state IN ('queued', 'running', 'cancelling') AND (:scope IS NULL OR scope = :scope)
      ORDER BY updated_at ASC, n ASC LIMIT :limit`),
    events: db.prepare(`
      SELECT e.seq AS seq, e.at AS at, e.type AS type, e.data AS data
      FROM job_events e JOIN jobs j ON j.n = e.job
      WHERE j.id = :id AND j.scope = :scope AND e.seq > :after
      ORDER BY e.seq ASC LIMIT :limit`),
    ordered: db.prepare('SELECT seq, at, type, data FROM job_events WHERE job = :job ORDER BY seq ASC'),
    waitEvents: db.prepare("SELECT seq, at, data FROM job_events INDEXED BY job_events_wait WHERE job = :job AND type = 'status.wait' ORDER BY seq ASC"),
    lastDispatch: db.prepare("SELECT data FROM job_events WHERE job=:job AND type='status.route' ORDER BY seq DESC LIMIT 1"),
    eventSummary: db.prepare(`SELECT running_at AS runningAt, first_output_at AS firstOutputAt, endpoint,
      waiting_at AS waitingAt, wait_before_run AS waitBeforeRun FROM job_event_summary WHERE job = ?`),
    saveSummary: db.prepare(`INSERT INTO job_event_summary
      (job, started, running_at, first_output_at, endpoint, waiting_at, wait_before_run)
      VALUES (:job, EXISTS (SELECT 1 FROM job_events e WHERE e.job = :job AND ${STARTED_EVENT}),
        :runningAt, :firstOutputAt, :endpoint, :waitingAt, :waitBeforeRun)`),
    stats: db.prepare(stats),
    scopedStats: db.prepare(stats + ' WHERE j.scope = ?'),
    lastJob: db.prepare('SELECT max(n) AS n FROM jobs'),
    compactPage: compactPage(false),
    scopedCompactPage: compactPage(true),
    firstSeq: db.prepare('SELECT seq FROM job_events WHERE job = ? ORDER BY seq LIMIT 1'),
    prune: db.prepare(`
      DELETE FROM jobs
      WHERE state IN ('completed', 'failed', 'cancelled', 'uncertain') AND updated_at < :before
        AND (:scope IS NULL OR scope = :scope)
        AND NOT (state = 'uncertain' AND session_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM reviewed_jobs WHERE job = jobs.n))`),
    addWorker: db.prepare('INSERT OR IGNORE INTO bridge_workers (scope, session_id, created_at, state, title, cwd) VALUES (?, ?, ?, ?, ?, ?)'),
    setWorkerState: db.prepare('UPDATE bridge_workers SET state = ? WHERE scope = ? AND session_id = ?'),
    touchWorker: db.prepare('UPDATE bridge_workers SET last_used_at = ? WHERE scope = ? AND session_id = ?'),
    workers: db.prepare('SELECT session_id AS sessionId, created_at AS createdAt, state, title, last_used_at AS lastUsedAt, cwd FROM bridge_workers WHERE scope = ? ORDER BY created_at, session_id'),
    worker: db.prepare('SELECT session_id AS sessionId, created_at AS createdAt, state, title, last_used_at AS lastUsedAt, cwd FROM bridge_workers WHERE scope = ? AND session_id = ?'),
    setWorkerGiven: db.prepare('UPDATE bridge_workers SET given_mode = ? WHERE scope = ? AND session_id = ?'),
    workerGiven: db.prepare('SELECT given_mode AS mode FROM bridge_workers WHERE scope = ? AND session_id = ?'),
    recordMessage: db.prepare(`UPDATE jobs SET bridge_message_ids =
      CASE WHEN bridge_message_ids IS NULL THEN :m ELSE bridge_message_ids || ' ' || :m END
      WHERE scope = :scope AND id = :id AND state IN ('running', 'cancelling')`),
    bridgeMessages: db.prepare(`SELECT bridge_message_ids AS ids FROM jobs
      WHERE scope = ? AND session_id = ? AND bridge_message_ids IS NOT NULL`),
    countSent: db.prepare(`SELECT count(*) AS n FROM jobs j WHERE j.scope = ? AND j.session_id = ?
      AND COALESCE((SELECT started FROM job_event_summary WHERE job = j.n),
        EXISTS (SELECT 1 FROM job_events e WHERE e.job = j.n AND ${STARTED_EVENT}))`),
    pendingReviews: db.prepare(`SELECT session_id AS sessionId, id FROM jobs j WHERE scope = ? AND session_id IS NOT NULL
      AND state = 'uncertain' AND NOT EXISTS (SELECT 1 FROM reviewed_jobs WHERE job = j.n) ORDER BY n`),
    countJobs: db.prepare('SELECT count(*) AS n FROM jobs WHERE scope = ?'),
    setting: db.prepare('SELECT value FROM bridge_settings WHERE scope = ? AND key = ?'),
    setSetting: db.prepare('INSERT INTO bridge_settings (scope, key, value) VALUES (?, ?, ?) ON CONFLICT (scope, key) DO UPDATE SET value = excluded.value'),
  }
}

function toJob(row: Row): Job {
  const state = row.state
  if (typeof state !== 'string' || !STATES.includes(state as State)) {
    throw new JobStoreError('corrupt', 'stored job has an unknown state')
  }
  const job: Job = {
    id: String(row.id),
    scope: String(row.scope),
    requestId: String(row.request_id),
    state: state as State,
    startedAt: Number(row.started_at),
    updatedAt: Number(row.updated_at),
    lastProgressAt: Number(row.last_progress_at),
    lastSeq: Number(row.last_seq),
  }
  if (row.session_id !== null && row.session_id !== undefined) job.sessionId = String(row.session_id)
  if (row.bound_session !== null && row.bound_session !== undefined) job.boundSession = String(row.bound_session)
  if (row.ended_at !== null && row.ended_at !== undefined) job.endedAt = Number(row.ended_at)
  if (row.result !== null && row.result !== undefined) job.result = String(row.result)
  if (row.error !== null && row.error !== undefined) job.error = String(row.error)
  return job
}

// ———————————————————————————— 校验 ————————————————————————————

const CONTROL = /[\u0000-\u001f\u007f]/
const TYPE_SHAPE = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const validKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY && !CONTROL.test(value)

function checkKey(name: string, value: unknown): asserts value is string {
  if (!validKey(value)) throw new JobStoreError('invalid', `${name} must be 1–${MAX_KEY} characters without control characters`)
}

const validType = (type: unknown): type is string => typeof type === 'string' && type.length <= 64 && TYPE_SHAPE.test(type)

function checkEdges(from: unknown, to: unknown): void {
  if (typeof to !== 'string' || !STATES.includes(to as State)) throw new JobStoreError('invalid', 'unknown target state')
  if (!Array.isArray(from) || from.length === 0) throw new JobStoreError('invalid', 'from must be a non-empty array of states')
  for (const state of from as unknown[]) {
    if (typeof state !== 'string' || !STATES.includes(state as State)) throw new JobStoreError('invalid', 'unknown source state')
    if (!TRANSITIONS[state as State].includes(to as State)) {
      throw new JobStoreError('invalid', `transition ${state} → ${to} is not allowed`)
    }
  }
}

function time(now: number | undefined): number {
  const value = now === undefined ? Date.now() : now
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new JobStoreError('invalid', 'time must be a finite number')
  const ms = Math.floor(value)
  if (!Number.isSafeInteger(ms) || ms < 0) throw new JobStoreError('invalid', 'time must be a non-negative millisecond timestamp')
  return ms
}

function clamp(limit: number | undefined, def: number, max: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return def
  return Math.min(max, Math.max(1, Math.floor(limit)))
}

function positiveInt(value: number | undefined, def: number, name: string, min = 1): number {
  if (value === undefined) return def
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new JobStoreError('invalid', `${name} must be an integer ≥ ${min}`)
  }
  return value
}

function eventTypes(types: readonly string[], name = 'eventTypes'): ReadonlySet<string> {
  if (!Array.isArray(types)) throw new JobStoreError('invalid', `${name} must be an array`)
  for (const type of types as unknown[]) {
    if (!validType(type)) throw new JobStoreError('invalid', `${name} entries must look like \`name\` or \`name.sub\``)
    if (sensitiveType(type)) throw new JobStoreError('invalid', `${name} must not whitelist reasoning, prompt or credential events`)
  }
  return new Set(types)
}

/** 旧版 Runner 进入 running 后写下的第一条事件：`status` 且 `{ status: 'running' }`。 */
function runningMarker(data: SQLOutputValue): boolean {
  try {
    const value = JSON.parse(String(data)) as unknown
    return value !== null && typeof value === 'object' && (value as { status?: unknown }).status === 'running'
  } catch {
    return false
  }
}

function dispatchEndpoint(data: SQLOutputValue | undefined): string | undefined {
  if (typeof data !== 'string') return
  try {
    const endpoint: unknown = JSON.parse(data)?.endpoint
    if (safeEndpoint(endpoint)) return endpoint
  } catch { /* A malformed optional event is not evidence of a dispatch. */ }
}

function waitMarker(data: SQLOutputValue | undefined): { reason?: string } | undefined {
  if (typeof data !== 'string') return undefined
  try {
    const value = JSON.parse(data) as { state?: unknown; reason?: unknown } | null
    if (!value || typeof value !== 'object' || value.state !== 'waiting') return undefined
    return typeof value.reason === 'string' ? { reason: value.reason } : {}
  } catch {
    return undefined
  }
}

/** `type` 或其任一 `.` 前缀在集合中。 */
function listed(set: ReadonlySet<string>, type: string): boolean {
  for (let end = type.length; end > 0; end = type.lastIndexOf('.', end - 1)) {
    if (set.has(type.slice(0, end))) return true
  }
  return false
}

function hashFingerprint(fingerprint: string): string {
  return createHash('sha256').update('harness-bridge/job-fingerprint/v1\u0000').update(fingerprint, 'utf8').digest('hex')
}

// ———————————————————————————— 隐私 ————————————————————————————

/** 规整后（小写、去掉非字母数字）的键名。凭据类：不论值是什么都删（数字 PIN 也是秘密）。 */
const CREDENTIAL_NAME = new RegExp(
  '^(?:token|accesstoken|refreshtoken|idtoken|authtoken|sessiontoken|bearer|authorization|proxyauthorization|'
  + 'passphrase|credential|credentials)$|password|passwd|secret|apikey|privatekey|cookie',
)
/** 内容类：提示词、用户输入、对话历史、推理。值是数字/布尔/null（如 input、reasoning_tokens 计数）时保留，其余删。 */
const CONTENT_NAME = new RegExp(
  '^(?:prompt|prompts|systemprompt|userprompt|userinput|input|inputs|messages|history|cot|signature|encryptedcontent)$'
  + '|^(?:reasoning|thinking|thought|chainofthought|redactedthinking)',
)

const normalize = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '')
const sensitiveName = (name: string): boolean => CREDENTIAL_NAME.test(name) || CONTENT_NAME.test(name)

function sensitiveType(type: string): boolean {
  if (sensitiveName(normalize(type))) return true
  return type.toLowerCase().split(/[._-]/).some((part) => part.length > 0 && sensitiveName(part))
}

function dropKey(key: string, value: unknown): boolean {
  const name = normalize(key)
  if (CREDENTIAL_NAME.test(name)) return true
  if (CONTENT_NAME.test(name)) return !(value === null || typeof value === 'number' || typeof value === 'boolean')
  return false
}

const MAX_DEPTH = 32

/** 复制出只含可持久化内容的 JSON 值；循环与 BigInt 抛错。 */
function sanitize(value: unknown, depth: number, stack: Set<object>): unknown {
  switch (typeof value) {
    case 'string': return scrub(value)
    case 'number': return Number.isFinite(value) ? value : null
    case 'boolean': return value
    case 'bigint': throw new TypeError('BigInt is not serializable')
    case 'undefined': case 'function': case 'symbol': return undefined
  }
  if (value === null) return null
  const object = value as object
  if (depth >= MAX_DEPTH) return '[truncated]'
  const toJSON = (object as { toJSON?: unknown }).toJSON
  if (typeof toJSON === 'function') return sanitize((toJSON as () => unknown).call(object), depth + 1, stack)
  if (stack.has(object)) throw new TypeError('cyclic data')
  stack.add(object)
  try {
    if (Array.isArray(object)) return object.map((item: unknown) => sanitize(item, depth + 1, stack) ?? null)
    const out = Object.create(null) as Record<string, unknown>
    for (const [key, item] of Object.entries(object)) {
      if (dropKey(key, item)) continue
      const clean = sanitize(item, depth + 1, stack)
      if (clean !== undefined) out[key] = clean
    }
    return out
  } finally {
    stack.delete(object)
  }
}

const SECRET_VALUES: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]'],
  // 要求含数字，免得把 “Token consumption …” 之类的普通文字当成令牌
  [/\b(Bearer|Basic|Token)\s+(?=[A-Za-z._~+/-]*\d)[A-Za-z0-9._~+/-]{8,}=*/gi, '$1 [redacted]'],
  [/\b(?:sk|rk|pk)-(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[redacted]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[redacted]'],
  [
    /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|token|password|passwd|pwd)["']?\s*[:=]\s*["']?)(?!\[redacted\]|Bearer\b|Basic\b)[^\s"'&,;]{4,}/gi,
    '$1[redacted]',
  ],
]

/** 去掉 <think>/<thinking>/<reasoning> 块（未闭合的从开头删到结尾），再遮蔽常见令牌形态。线性时间。 */
export function scrub(text: string): string {
  let out = stripThinking(text)
  for (const [pattern, replacement] of SECRET_VALUES) out = out.replace(pattern, replacement)
  return out
}

function stripThinking(text: string): string {
  const open = /<(think|thinking|reasoning)(?:\s[^<>]{0,200})?>/gi
  let out = ''
  let at = 0
  for (;;) {
    open.lastIndex = at
    const start = open.exec(text)
    if (start === null) return out + text.slice(at)
    out += text.slice(at, start.index)
    const close = new RegExp(`</${start[1]}\\s*>`, 'gi')
    close.lastIndex = open.lastIndex
    if (close.exec(text) === null) return out
    at = close.lastIndex
  }
}

const TRUNCATED = '…[truncated]'

function truncateBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= max) return text
  const keep = Math.max(0, max - Buffer.byteLength(TRUNCATED, 'utf8'))
  return bytes.subarray(0, keep).toString('utf8').replace(/\uFFFD+$/, '') + TRUNCATED
}
