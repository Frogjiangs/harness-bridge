/**
 * V · 会话状态日志：每个 sessionId 一行的同步 SQLite（node:sqlite）状态表，供主控在重启后找回本地模拟状态与 taskId。
 * 纯本地：不联网、不读凭据、不建定时器。
 *
 * - write 在 `BEGIN IMMEDIATE` 下读当前 revision、与 expectedRevision 比较、写入，COMMIT 后才返回新 revision
 *   （compare-and-set）。从未写过的 session 的 revision 为 0。不符抛 JournalError('conflict')（actual 为文件中的
 *   当前 revision），什么也不写；多个进程/连接共用同一文件时因此串行，过期写者绝不覆盖。WAL + synchronous=FULL。
 * - payload 是主控给出的脱敏 JSON 对象文本（本地模拟 task/guard/control.dump 与必要 taskId，不含消息）。本模块不解释
 *   其字段，只校验：JSON 对象、UTF-16 良构、UTF-8 不超过 1 MiB；原样保存、原样读出。错误信息从不回显 payload 或 sessionId。
 * - 每行存 sha256 摘要，绑定 schema、sessionId、revision、payload：行被改动、挪到别的 session 或损坏时 read 与 write
 *   都报 corrupt，不当作“无记录”、不重置、不覆盖（修复需人工处理文件）。
 * - 打开时核对文件：空库才建表；已有库必须恰为本模块 schema 1（只有 meta 与 journal 两表、列一致），否则 incompatible；
 *   非 SQLite 文件或 quick_check 失败报 corrupt。核对通过前不改动文件（含 journal_mode），任何情况都不清空、不重建、不迁移。
 * - 同步 API；等锁超过 JOURNAL_BUSY_TIMEOUT_MS 或 I/O 失败报 unavailable。close 可重复调用，close 后再用报 closed。
 */
import { createHash } from 'node:crypto'
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'

export const JOURNAL_KIND = 'dsh-smart-flash/journal'
export const JOURNAL_SCHEMA = 1
export const JOURNAL_BUSY_TIMEOUT_MS = 5_000
export const JOURNAL_MAX_PAYLOAD_BYTES = 1_048_576
export const JOURNAL_MAX_SESSION_LENGTH = 256

export type JournalErrorCode = 'invalid' | 'conflict' | 'corrupt' | 'incompatible' | 'unavailable' | 'closed'

export class JournalError extends Error {
  readonly code: JournalErrorCode
  /** 仅 conflict：文件中该 session 的当前 revision（无记录为 0）。 */
  readonly actual: number | undefined

  constructor(code: JournalErrorCode, message: string, options: { cause?: unknown; actual?: number } = {}) {
    super(message, 'cause' in options ? { cause: options.cause } : undefined)
    this.name = 'JournalError'
    this.code = code
    this.actual = options.actual
  }
}

export interface JournalEntry {
  revision: number
  payload: string
}

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;
CREATE TABLE journal (
  session_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  payload TEXT NOT NULL,
  digest TEXT NOT NULL,
  updated_ms INTEGER NOT NULL
) STRICT;`

const OBJECTS = 'table:journal,table:meta'
const COLUMNS: Record<string, string> = {
  journal: 'session_id TEXT 1 1|revision INTEGER 1 0|payload TEXT 1 0|digest TEXT 1 0|updated_ms INTEGER 1 0',
  meta: 'key TEXT 1 1|value TEXT 1 0',
}
const META = `kind=${JOURNAL_KIND},schema=${JOURNAL_SCHEMA}`

interface Opened {
  db: DatabaseSync
  select: StatementSync
  insert: StatementSync
  update: StatementSync
}

export class Journal {
  #db: DatabaseSync | null
  #select: StatementSync
  #insert: StatementSync
  #update: StatementSync

  constructor(file: string) {
    if (typeof file !== 'string' || file.length === 0 || file === ':memory:') {
      throw new JournalError('invalid', 'file must be a non-empty path to a durable file')
    }
    const opened = open(file)
    this.#db = opened.db
    this.#select = opened.select
    this.#insert = opened.insert
    this.#update = opened.update
  }

  /** 该 session 最近一次提交的状态；从未写过返回 undefined。行不完整或被改动抛 corrupt，不当作无记录。 */
  read(sessionId: string): JournalEntry | undefined {
    this.#live()
    checkSession(sessionId)
    let row: Record<string, SQLOutputValue> | undefined
    try {
      row = this.#select.get({ session: sessionId })
    } catch (error) {
      throw asJournalError(error, 'cannot read journal')
    }
    return row === undefined ? undefined : verify(sessionId, row)
  }

  /** 仅当当前 revision 等于 expectedRevision（无记录为 0）时写入，返回新 revision；否则抛 conflict，不写。 */
  write(sessionId: string, expectedRevision: number, payload: string): number {
    const db = this.#live()
    checkSession(sessionId)
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new JournalError('invalid', 'expectedRevision must be a non-negative safe integer')
    }
    checkPayload(payload)
    try {
      db.exec('BEGIN IMMEDIATE')
      const row = this.#select.get({ session: sessionId })
      const current = row === undefined ? 0 : verify(sessionId, row).revision
      if (current !== expectedRevision) {
        throw new JournalError('conflict', `journal revision is ${current}, expected ${expectedRevision}`, { actual: current })
      }
      if (current >= Number.MAX_SAFE_INTEGER) throw new JournalError('invalid', 'journal revision is exhausted')
      const revision = current + 1
      const values = { session: sessionId, revision, payload, digest: digestOf(sessionId, revision, payload), now: Date.now() }
      const { changes } = current === 0 ? this.#insert.run(values) : this.#update.run({ ...values, expected: current })
      if (Number(changes) !== 1) throw new JournalError('unavailable', 'journal write did not apply')
      db.exec('COMMIT')
      return revision
    } catch (error) {
      try { if (db.isTransaction) db.exec('ROLLBACK') } catch { /* 连接已不可用，事务随之放弃 */ }
      throw asJournalError(error, 'cannot write journal')
    }
  }

  close(): void {
    const db = this.#db
    if (db === null) return
    this.#db = null
    try {
      db.close()
    } catch (error) {
      throw asJournalError(error, 'cannot close journal')
    }
  }

  #live(): DatabaseSync {
    if (this.#db === null) throw new JournalError('closed', 'journal is closed')
    return this.#db
  }
}

/** 打开并核对日志文件。核对通过前只读不写；空库在同一 IMMEDIATE 事务里建表，避免两个进程同时初始化。 */
function open(file: string): Opened {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file)
    db.exec(`PRAGMA busy_timeout = ${JOURNAL_BUSY_TIMEOUT_MS}`)
    db.exec('PRAGMA synchronous = FULL')
    db.exec('BEGIN IMMEDIATE')
    const objects = db.prepare("SELECT type || ':' || name AS object FROM sqlite_master WHERE name NOT LIKE 'sqlite%' ORDER BY 1")
      .all().map(row => String(row.object)).join(',')
    if (objects === '') {
      db.exec(SCHEMA)
      const put = db.prepare('INSERT INTO meta (key, value) VALUES (:key, :value)')
      put.run({ key: 'kind', value: JOURNAL_KIND })
      put.run({ key: 'schema', value: String(JOURNAL_SCHEMA) })
    } else {
      if (objects !== OBJECTS) throw new JournalError('incompatible', 'file is not a dsh-smart-flash journal')
      for (const [table, want] of Object.entries(COLUMNS)) {
        const got = db.prepare(`SELECT name, type, "notnull" AS nn, pk FROM pragma_table_info('${table}') ORDER BY cid`)
          .all().map(c => `${String(c.name)} ${String(c.type)} ${String(c.nn)} ${String(c.pk)}`).join('|')
        if (got !== want) throw new JournalError('incompatible', `journal table ${table} has an unexpected layout`)
      }
      const meta = db.prepare('SELECT key, value FROM meta ORDER BY key').all()
        .map(row => `${String(row.key)}=${String(row.value)}`).join(',')
      if (meta !== META) throw new JournalError('incompatible', `journal is not ${JOURNAL_KIND} schema ${JOURNAL_SCHEMA}`)
    }
    db.exec('COMMIT')
    const mode = db.prepare('PRAGMA journal_mode = WAL').get()
    if (mode?.journal_mode !== 'wal') throw new JournalError('unavailable', 'journal file does not support WAL')
    const check = db.prepare('PRAGMA quick_check').all()
    if (check.length !== 1 || Object.values(check[0] ?? {})[0] !== 'ok') throw new JournalError('corrupt', 'journal failed quick_check')
    const select = db.prepare('SELECT revision, payload, digest FROM journal WHERE session_id = :session')
    select.setReadBigInts(true)
    return {
      db,
      select,
      insert: db.prepare(`INSERT INTO journal (session_id, revision, payload, digest, updated_ms)
        VALUES (:session, :revision, :payload, :digest, :now)`),
      update: db.prepare(`UPDATE journal SET revision = :revision, payload = :payload, digest = :digest, updated_ms = :now
        WHERE session_id = :session AND revision = :expected`),
    }
  } catch (error) {
    try { if (db?.isTransaction) db.exec('ROLLBACK') } catch { /* 连接已不可用 */ }
    try { db?.close() } catch { /* 已关闭 */ }
    throw asJournalError(error, 'cannot open journal')
  }
}

function verify(sessionId: string, row: Record<string, SQLOutputValue>): JournalEntry {
  const { revision, payload, digest } = row
  if (typeof revision !== 'bigint' || revision < 1n || revision > BigInt(Number.MAX_SAFE_INTEGER)
    || typeof payload !== 'string' || typeof digest !== 'string'
    || digest !== digestOf(sessionId, Number(revision), payload) || !isJsonObject(payload)) {
    throw new JournalError('corrupt', 'journal row failed its integrity check')
  }
  return { revision: Number(revision), payload }
}

function digestOf(sessionId: string, revision: number, payload: string): string {
  return createHash('sha256').update(JSON.stringify([JOURNAL_KIND, JOURNAL_SCHEMA, sessionId, revision, payload])).digest('hex')
}

function checkSession(sessionId: unknown): asserts sessionId is string {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > JOURNAL_MAX_SESSION_LENGTH
    || !sessionId.isWellFormed() || /[\u0000-\u001f\u007f]/.test(sessionId)) {
    throw new JournalError('invalid', `sessionId must be 1-${JOURNAL_MAX_SESSION_LENGTH} printable characters`)
  }
}

function checkPayload(payload: unknown): asserts payload is string {
  if (typeof payload !== 'string' || !payload.isWellFormed()) throw new JournalError('invalid', 'payload must be a well-formed string')
  if (Buffer.byteLength(payload, 'utf8') > JOURNAL_MAX_PAYLOAD_BYTES) {
    throw new JournalError('invalid', `payload exceeds ${JOURNAL_MAX_PAYLOAD_BYTES} bytes`)
  }
  if (!isJsonObject(payload)) throw new JournalError('invalid', 'payload must be JSON object text')
}

function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  } catch {
    return false
  }
}

/** SQLite 的 CORRUPT(11)/NOTADB(26) 归为 corrupt，其余（BUSY、I/O、磁盘满……）归为 unavailable。只带 SQLite 自己的消息。 */
function asJournalError(error: unknown, message: string): JournalError {
  if (error instanceof JournalError) return error
  const errcode = (error as { errcode?: unknown } | null)?.errcode
  const primary = typeof errcode === 'number' ? errcode & 0xff : -1
  const detail = error instanceof Error ? error.message : String(error)
  return new JournalError(primary === 11 || primary === 26 ? 'corrupt' : 'unavailable', `${message}: ${detail}`, { cause: error })
}
