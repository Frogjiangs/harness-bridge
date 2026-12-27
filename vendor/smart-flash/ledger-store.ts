/**
 * T4 · 官方人民币任务账本（R3）。
 *
 * - 一个根 taskId 一个总上限，金额为整数微元（bigint）。已结、在途、待核跨授权版本、撤回、重批、重启累计，
 *   授权变化只改许可，从不清账；批准的是新总额，不是追加包。
 * - 所有改钱操作都在 SQLite `BEGIN IMMEDIATE` 下读、判、写，`synchronous=FULL` 提交后才返回放行。
 *   多个连接、窗口或进程共用同一文件时因此串行，不能一起花掉最后一元。本模块不在内存缓存余额。
 * - 只有官方 CNY 池。Go 超额、Ollama 外购等额外池不在本账本中，即默认禁用。
 * - 鉴权、任务归属和派发串行由主控负责：这里只信任调用方给出的 taskId、版本和尝试号。
 * - 打开第二个连接或重启不改动任何已有尝试：旧的 held 继续保守占用，直到有人以 finish 对账。
 */
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import type { Currency, Outcome } from './contracts.ts'

export const LEDGER_POOL = 'official'
export const LEDGER_CURRENCY: Currency = 'CNY'
export const LEDGER_SCHEMA = 1
/** 单个上限、预留或结算额的最大值（¥10 亿，以微元计），使 SQLite 的 int64 求和远离溢出。 */
export const MAX_MICRO = 10n ** 15n
/** 等待另一连接释放写锁的默认时长。超时则本次预留拒绝，不冻结。 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000

export type LedgerSnapshot = {
  cap: bigint; settled: bigint; held: bigint; unknown: bigint; available: bigint
  version: number; active: boolean; frozen: boolean
}
export type UnresolvedAttempt = { id: string; state: 'held' | 'unknown'; amount: bigint; version: number }
export type LedgerOptions = { busyTimeoutMs?: number }
export type LedgerErrorCode = 'closed' | 'unavailable' | 'unknown-attempt' | 'command-conflict'

export class LedgerError extends Error {
  readonly code: LedgerErrorCode
  constructor(code: LedgerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'LedgerError'
    this.code = code
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS grants (
  task_id TEXT PRIMARY KEY,
  cap INTEGER NOT NULL CHECK (cap >= 0),
  version INTEGER NOT NULL CHECK (version >= 0),
  active INTEGER NOT NULL CHECK (active IN (0, 1) AND (active = 0 OR version >= 1)),
  frozen INTEGER NOT NULL CHECK (frozen IN (0, 1)),
  frozen_reason TEXT,
  updated_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS grant_commands (
  command_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  cap INTEGER NOT NULL,
  version INTEGER NOT NULL,
  at_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  amount INTEGER NOT NULL CHECK (amount > 0),
  state TEXT NOT NULL CHECK (state IN ('held', 'unknown', 'settled', 'void')),
  charge INTEGER CHECK (charge >= 0),
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  CHECK ((state = 'settled') = (charge IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS attempts_by_task ON attempts (task_id, state);
INSERT OR IGNORE INTO meta (key, value) VALUES ('schema', '${LEDGER_SCHEMA}'), ('pool', '${LEDGER_POOL}'), ('currency', '${LEDGER_CURRENCY}');
`

/** 一次读出某任务的授权与按状态汇总的金额。单条语句，因而是一致快照。
 * 结构异常的行（类型、范围、状态与 charge 不符）不计入金额，只计入 bad；结算额超过预留的行计入 settled 并计入 over。 */
const TALLY = `
WITH rows AS (
  SELECT state, amount, charge, version,
    (typeof(amount) = 'integer' AND amount BETWEEN 1 AND :max
      AND typeof(version) = 'integer' AND version >= 1
      AND ((state IN ('held', 'unknown', 'void') AND charge IS NULL)
        OR (state = 'settled' AND typeof(charge) = 'integer' AND charge BETWEEN 0 AND :max))) AS ok
  FROM attempts WHERE task_id = :task
), t AS (
  SELECT count(*) AS n,
    coalesce(sum(CASE WHEN ok AND state = 'settled' THEN charge END), 0) AS settled,
    coalesce(sum(CASE WHEN ok AND state = 'held' THEN amount END), 0) AS held,
    coalesce(sum(CASE WHEN ok AND state = 'unknown' THEN amount END), 0) AS unknown,
    coalesce(sum(CASE WHEN ok THEN 0 ELSE 1 END), 0) AS bad,
    coalesce(sum(CASE WHEN ok AND state = 'settled' AND charge > amount THEN 1 ELSE 0 END), 0) AS over,
    max(CASE WHEN ok THEN version END) AS top
  FROM rows
)
SELECT t.n, t.settled, t.held, t.unknown, t.bad, t.over, t.top,
  g.task_id AS gid, g.cap, g.version, g.active, g.frozen, g.frozen_reason
FROM t LEFT JOIN grants g ON g.task_id = :task
`

type Tally = {
  granted: boolean; cap: bigint; version: number; active: boolean; frozen: boolean; reason: string | null
  settled: bigint; held: bigint; unknown: bigint; anomaly: string | null
}

type Queries = {
  tally: StatementSync; grantVersion: StatementSync; command: StatementSync; putGrant: StatementSync
  putCommand: StatementSync; revoke: StatementSync; freeze: StatementSync; attempt: StatementSync
  addAttempt: StatementSync; setAttempt: StatementSync; unresolved: StatementSync
}

type Row = Record<string, SQLOutputValue>
type Next = { write: { state: 'settled' | 'unknown' | 'void'; charge: bigint | null } | null; freeze: string | null }

const keep: Next = { write: null, freeze: null }

/** finish 的状态机。终态不回退；矛盾的结果保守记账并冻结任务。 */
function next(state: SQLOutputValue, amount: SQLOutputValue, charge: SQLOutputValue, result: Outcome, actual: bigint | undefined): Next {
  if (typeof amount !== 'bigint' || amount <= 0n) return { write: null, freeze: 'ledger-anomaly: malformed attempt' }
  const billed = (cost: bigint, reason: string | null): Next =>
    ({ write: { state: 'settled', charge: cost }, freeze: cost > amount ? 'actual-exceeds-reserve' : reason })
  switch (state) {
    case 'held':
    case 'unknown':
      if (result === 'settled') return billed(actual as bigint, null)
      if (result === 'not-sent') return { write: { state: 'void', charge: null }, freeze: null }
      return state === 'held' ? { write: { state: 'unknown', charge: null }, freeze: null } : keep
    case 'settled': {
      if (typeof charge !== 'bigint') return { write: null, freeze: 'ledger-anomaly: malformed attempt' }
      if (result === 'settled') {
        const cost = actual as bigint
        if (cost === charge) return keep
        return { write: { state: 'settled', charge: cost > charge ? cost : charge }, freeze: 'conflicting-settlement' }
      }
      if (result === 'not-sent') return { write: null, freeze: 'not-sent-after-settled' }
      return keep
    }
    case 'void':
      if (result === 'not-sent') return keep
      if (result === 'settled') return actual === 0n ? keep : billed(actual as bigint, 'billed-after-not-sent')
      return { write: { state: 'unknown', charge: null }, freeze: 'unknown-after-not-sent' }
    default:
      return { write: null, freeze: 'ledger-anomaly: malformed attempt' }
  }
}

function text(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new TypeError(`${name} must be a non-empty string of at most 512 characters`)
  }
}

function micro(value: unknown, name: string, min: bigint): asserts value is bigint {
  if (typeof value !== 'bigint') throw new TypeError(`${name} must be a bigint amount of micro-CNY`)
  if (value < min || value > MAX_MICRO) throw new RangeError(`${name} must be between ${min} and ${MAX_MICRO} micro-CNY`)
}

const isSqlite = (error: unknown): error is Error & { errcode: number } =>
  error instanceof Error && (error as { code?: unknown }).code === 'ERR_SQLITE_ERROR'
/** SQLITE_BUSY / SQLITE_LOCKED：另一连接持有锁，属于暂时拒绝，不是账本故障。 */
const isBusy = (error: unknown): boolean => isSqlite(error) && [5, 6].includes(error.errcode & 0xff)
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const int = (value: SQLOutputValue | undefined): bigint | null => (typeof value === 'bigint' ? value : null)

export class Ledger {
  #db: DatabaseSync | null
  #q: Queries
  /** 本连接遇到的非锁等待类写/读异常。设置后本连接不再放行任何预留，快照一律报 frozen。 */
  #fault: string | null = null

  constructor(file: string, options: LedgerOptions = {}) {
    text(file, 'file')
    const busy = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
    if (!Number.isSafeInteger(busy) || busy < 0 || busy > 600_000) throw new RangeError('busyTimeoutMs must be 0..600000')
    const db = open(file, busy)
    this.#db = db
    this.#q = prepare(db)
  }

  /** 所有者批准的新总上限。同一 commandId 重放返回原版本且不改任何状态（含撤回后重放）；换任务或换金额重用则报错。 */
  grant(taskId: string, cap: bigint, commandId: string): number {
    text(taskId, 'taskId')
    micro(cap, 'cap', 0n)
    text(commandId, 'commandId')
    return this.#txn('grant', () => {
      const prior = this.#q.command.get({ id: commandId })
      if (prior !== undefined) {
        if (prior.task_id !== taskId || prior.cap !== cap) {
          throw new LedgerError('command-conflict', `commandId ${commandId} was already used for a different grant`)
        }
        return Number(prior.version)
      }
      const current = int(this.#q.grantVersion.get({ task: taskId })?.version)
      const version = (current !== null && current > 0n ? current : 0n) + 1n
      const now = BigInt(Date.now())
      this.#q.putGrant.run({ task: taskId, cap, version, now })
      this.#q.putCommand.run({ id: commandId, task: taskId, cap, version, now })
      return Number(version)
    })
  }

  /** 撤回后续授权：之后的预留一律拒绝；已有在途、待核照常结算，金额不清零。 */
  revoke(taskId: string): void {
    text(taskId, 'taskId')
    this.#txn('revoke', () => { this.#q.revoke.run({ task: taskId, now: BigInt(Date.now()) }) })
  }

  /** 发送前的持久占位。仅当授权有效、未冻结、版本等于当前版本且 已结+在途+待核+本次 ≤ 上限 时落盘并返回 true。
   * 同一 attemptId 只能放行一次（之后无论结果如何都返回 false）。锁等待超时、库异常均返回 false。 */
  reserve(taskId: string, version: number, attemptId: string, amount: bigint): boolean {
    text(taskId, 'taskId')
    if (!Number.isSafeInteger(version) || version < 1) throw new RangeError('version must be a positive integer')
    text(attemptId, 'attemptId')
    micro(amount, 'amount', 1n)
    this.#live()
    if (this.#fault !== null) return false
    try {
      return this.#txn('reserve', () => {
        if (this.#q.attempt.get({ id: attemptId }) !== undefined) return false
        const t = this.#tally(taskId)
        if (!t.granted) return false
        if (t.anomaly !== null && !t.frozen) {
          this.#q.freeze.run({ task: taskId, reason: t.anomaly, now: BigInt(Date.now()) })
          return false
        }
        if (t.frozen || !t.active || t.version !== version) return false
        if (t.settled + t.held + t.unknown + amount > t.cap) return false
        const now = BigInt(Date.now())
        this.#q.addAttempt.run({ id: attemptId, task: taskId, version: BigInt(version), amount, now })
        return true
      })
    } catch {
      return false
    }
  }

  /** 尝试的结局。settled 需要完整权威费用 actual；unknown 继续按预留全额占用；not-sent 仅在能证明未发出时使用。
   * 重复同一结局幂等；终态不回退；矛盾结局保守记账并冻结任务。撤回、冻结后仍可迟到对账。 */
  finish(id: string, result: Outcome, actual?: bigint): void {
    text(id, 'id')
    if (result !== 'settled' && result !== 'unknown' && result !== 'not-sent') throw new TypeError(`unknown outcome ${String(result)}`)
    if (result === 'settled') micro(actual, 'actual', 0n)
    else if (actual !== undefined) throw new TypeError(`actual is only accepted with 'settled', not '${result}'`)
    this.#txn('finish', () => {
      const row = this.#q.attempt.get({ id })
      if (row === undefined) throw new LedgerError('unknown-attempt', `no reserved attempt ${id}`)
      const step = next(row.state ?? null, row.amount ?? null, row.charge ?? null, result, actual)
      const now = BigInt(Date.now())
      if (step.write !== null) this.#q.setAttempt.run({ id, state: step.write.state, charge: step.write.charge, now })
      if (step.freeze !== null) this.#q.freeze.run({ task: String(row.task_id), reason: step.freeze, now })
    })
  }

  /** 冻结任务的新增付费（如价表失配）。冻结不随新授权解除；已有尝试仍可结算。 */
  freeze(taskId: string, reason: string): void {
    text(taskId, 'taskId')
    text(reason, 'reason')
    this.#txn('freeze', () => { this.#q.freeze.run({ task: taskId, reason, now: BigInt(Date.now()) }) })
  }

  snapshot(taskId: string): LedgerSnapshot {
    text(taskId, 'taskId')
    const t = this.#read('snapshot', () => this.#tally(taskId))
    const frozen = t.frozen || t.anomaly !== null || this.#fault !== null
    const committed = t.settled + t.held + t.unknown
    const available = t.active && !frozen && committed < t.cap ? t.cap - committed : 0n
    return { cap: t.cap, settled: t.settled, held: t.held, unknown: t.unknown, available, version: t.version, active: t.active, frozen }
  }

  /** 冻结原因：本连接故障、持久冻结原因或现场检出的账本异常；未冻结为 null。 */
  freezeReason(taskId: string): string | null {
    text(taskId, 'taskId')
    if (this.#fault !== null) return `ledger-fault: ${this.#fault}`
    const t = this.#read('freezeReason', () => this.#tally(taskId))
    if (t.frozen) return t.reason ?? 'frozen'
    return t.anomaly
  }

  /** 尚未结清的尝试（held、unknown），供重启后对账。 */
  unresolved(taskId: string): UnresolvedAttempt[] {
    text(taskId, 'taskId')
    return this.#read('unresolved', () => this.#q.unresolved.all({ task: taskId }).map((r) => ({
      id: String(r.id), state: r.state === 'unknown' ? 'unknown' : 'held', amount: int(r.amount) ?? 0n, version: Number(r.version),
    })))
  }

  close(): void {
    const db = this.#db
    this.#db = null
    if (db === null || !db.isOpen) return
    try {
      if (db.isTransaction) db.exec('ROLLBACK')
    } finally {
      db.close()
    }
  }

  #live(): DatabaseSync {
    if (this.#db === null) throw new LedgerError('closed', 'ledger is closed')
    return this.#db
  }

  /** 写事务：先取写锁再读，提交后才返回。非锁等待类异常记为本连接故障。 */
  #txn<T>(op: string, fn: () => T): T {
    const db = this.#live()
    try {
      db.exec('BEGIN IMMEDIATE')
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (error) {
      if (db.isTransaction) {
        try { db.exec('ROLLBACK') } catch { /* 已由 SQLite 回滚 */ }
      }
      if (!(error instanceof LedgerError) && !isBusy(error)) this.#fault ??= `${op}: ${messageOf(error)}`
      throw error
    }
  }

  #read<T>(op: string, fn: () => T): T {
    this.#live()
    try {
      return fn()
    } catch (error) {
      if (!isBusy(error)) this.#fault ??= `${op}: ${messageOf(error)}`
      throw error
    }
  }

  #tally(taskId: string): Tally {
    const row: Row = this.#q.tally.get({ task: taskId, max: MAX_MICRO }) ?? {}
    const settled = int(row.settled) ?? 0n
    const held = int(row.held) ?? 0n
    const unknown = int(row.unknown) ?? 0n
    const anomalies: string[] = []
    if ((int(row.bad) ?? 1n) !== 0n) anomalies.push('malformed attempt rows')
    if ((int(row.over) ?? 0n) !== 0n) anomalies.push('charge above reservation')
    if (row.gid === null || row.gid === undefined) {
      if ((int(row.n) ?? 0n) !== 0n) anomalies.push('attempts without grant')
      const anomaly = anomalies.length > 0 ? `ledger-anomaly: ${anomalies.join(', ')}` : null
      return { granted: false, cap: 0n, version: 0, active: false, frozen: false, reason: null, settled, held, unknown, anomaly }
    }
    const cap = int(row.cap)
    const version = int(row.version)
    const active = int(row.active)
    const frozen = int(row.frozen)
    const top = int(row.top)
    const validCap = cap !== null && cap >= 0n && cap <= MAX_MICRO
    const validVersion = version !== null && version >= 0n && version <= BigInt(Number.MAX_SAFE_INTEGER)
    if (!validCap || !validVersion || (active !== 0n && active !== 1n) || (frozen !== 0n && frozen !== 1n) || (active === 1n && version === 0n)) {
      anomalies.push('malformed grant row')
    }
    if (validVersion && top !== null && top > version) anomalies.push('attempt newer than grant')
    const anomaly = anomalies.length > 0 ? `ledger-anomaly: ${anomalies.join(', ')}` : null
    return {
      granted: true,
      cap: validCap ? cap : 0n,
      version: validVersion ? Number(version) : 0,
      active: active === 1n,
      frozen: frozen !== 0n,
      reason: typeof row.frozen_reason === 'string' ? row.frozen_reason : null,
      settled, held, unknown, anomaly,
    }
  }

}

/** 打开并核对账本文件：建表、WAL、FULL 同步；版本、池、币种不符或结构检查失败即拒绝打开。不改动已有尝试。 */
function open(file: string, busyTimeoutMs: number): DatabaseSync {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file)
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = FULL')
    db.exec('BEGIN IMMEDIATE')
    db.exec(SCHEMA)
    db.exec('COMMIT')
    const meta = new Map<SQLOutputValue, SQLOutputValue>()
    for (const row of db.prepare('SELECT key, value FROM meta').all()) meta.set(row.key ?? null, row.value ?? null)
    const want: [string, string][] = [['schema', String(LEDGER_SCHEMA)], ['pool', LEDGER_POOL], ['currency', LEDGER_CURRENCY]]
    for (const [key, value] of want) {
      if (meta.get(key) !== value) throw new Error(`ledger ${key} is ${String(meta.get(key))}, expected ${value}`)
    }
    const check = db.prepare('PRAGMA quick_check').all()
    if (check.length !== 1 || Object.values(check[0] ?? {})[0] !== 'ok') throw new Error('ledger failed quick_check')
    return db
  } catch (error) {
    try { if (db?.isTransaction) db.exec('ROLLBACK') } catch { /* 连接已不可用 */ }
    try { db?.close() } catch { /* 已关闭 */ }
    throw new LedgerError('unavailable', `cannot open ledger: ${messageOf(error)}`, { cause: error })
  }
}

function prepare(db: DatabaseSync): Queries {
  const q = (sql: string): StatementSync => {
    const statement = db.prepare(sql)
    statement.setReadBigInts(true)
    return statement
  }
  return {
    tally: q(TALLY),
    grantVersion: q('SELECT version FROM grants WHERE task_id = :task'),
    command: q('SELECT task_id, cap, version FROM grant_commands WHERE command_id = :id'),
    putGrant: q(`INSERT INTO grants (task_id, cap, version, active, frozen, frozen_reason, updated_ms)
      VALUES (:task, :cap, :version, 1, 0, NULL, :now)
      ON CONFLICT (task_id) DO UPDATE SET cap = excluded.cap, version = excluded.version, active = 1, updated_ms = excluded.updated_ms`),
    putCommand: q('INSERT INTO grant_commands (command_id, task_id, cap, version, at_ms) VALUES (:id, :task, :cap, :version, :now)'),
    revoke: q('UPDATE grants SET active = 0, updated_ms = :now WHERE task_id = :task AND active = 1'),
    freeze: q(`INSERT INTO grants (task_id, cap, version, active, frozen, frozen_reason, updated_ms)
      VALUES (:task, 0, 0, 0, 1, :reason, :now)
      ON CONFLICT (task_id) DO UPDATE SET frozen = 1,
        frozen_reason = CASE WHEN grants.frozen = 1 AND grants.frozen_reason IS NOT NULL THEN grants.frozen_reason ELSE excluded.frozen_reason END,
        updated_ms = excluded.updated_ms`),
    attempt: q('SELECT task_id, state, amount, charge FROM attempts WHERE id = :id'),
    addAttempt: q(`INSERT INTO attempts (id, task_id, version, amount, state, charge, created_ms, updated_ms)
      VALUES (:id, :task, :version, :amount, 'held', NULL, :now, :now)`),
    setAttempt: q('UPDATE attempts SET state = :state, charge = :charge, updated_ms = :now WHERE id = :id'),
    unresolved: q("SELECT id, state, amount, version FROM attempts WHERE task_id = :task AND state IN ('held', 'unknown') ORDER BY rowid"),
  }
}
