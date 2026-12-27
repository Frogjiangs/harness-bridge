/**
 * R3 · 项目执行偏好（模拟设置）的持久层与时段规则解析。纯本地：不读真实凭据、不联网、不建定时器、不调度。
 *
 * - 每个项目一行，SQLite（node:sqlite）落盘：WAL + synchronous=FULL。save 在 `BEGIN IMMEDIATE` 下读版本、
 *   判冲突、写入，提交后才返回；多个窗口或连接共用同一文件时因此串行。版本不符即报 conflict（乐观并发），绝不静默覆盖。
 * - 只保存白名单字段：允许路线、自动模式、份额、每路线并发槽位、时段规则。密钥、令牌、授权/额度、固定路线或固定任务
 *   都不是项目偏好：值里带任何其它字段，或模式为 fixed，整体拒绝（invalid），什么也不写。值里的 revision 字段被忽略，
 *   以 expectedRevision 为准。错误信息从不回显字段值。
 * - 读出时重新校验。文件中的行不合法（被改动或损坏）报 corrupt 并带上当前版本，不回退到默认值
 *   （默认值允许付费的官方路线）；调用方可用该版本重新 save 覆盖修复。
 * - 时段规则按规则自己的 IANA 时区的墙上时间判断：days 用 0=周日 … 6=周六（同 Date#getDay），指窗口开始那天；
 *   start 含、end 不含，HH:MM，end 可为 24:00；start > end 为跨日窗口（如 22:00–06:00 属开始那天）。
 *   夏令时：跳过的本地时间不存在，回拨重复的本地时间两次都算，即窗口的真实长度随之缩短或拉长。
 *   多条规则同时命中时取数组中第一条；都不命中用项目的 mode。
 */
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import { parseBody, checkProject, PreferencesError, DEFAULT_BUSY_TIMEOUT_MS, PREFERENCES_SCHEMA, defaultPreferences, type ProjectPreferences, type PreferencesValue, type Fail } from './preferences-rules.ts'
export * from './preferences-rules.ts'
export class PreferencesStore {
  #db: DatabaseSync | null
  #select: StatementSync
  #upsert: StatementSync

  constructor(file: string) {
    if (typeof file !== 'string' || file.length === 0) throw new PreferencesError('invalid', 'file must be a non-empty path')
    const db = open(file)
    this.#db = db
    this.#select = db.prepare('SELECT revision, allowed, mode, share, slots, rules FROM preferences WHERE project = :project')
    this.#upsert = db.prepare(`
      INSERT INTO preferences (project, revision, allowed, mode, share, slots, rules, updated_ms)
      VALUES (:project, :revision, :allowed, :mode, :share, :slots, :rules, :now)
      ON CONFLICT (project) DO UPDATE SET
        revision = excluded.revision, allowed = excluded.allowed, mode = excluded.mode, share = excluded.share,
        slots = excluded.slots, rules = excluded.rules, updated_ms = excluded.updated_ms`)
  }

  /** 项目当前偏好；从未保存过的项目返回默认值（revision 0）。每次返回新对象。 */
  read(project: string): ProjectPreferences {
    checkProject(project)
    this.#live()
    let row: Record<string, SQLOutputValue> | undefined
    try {
      row = this.#select.get({ project })
    } catch (error) {
      throw new PreferencesError('unavailable', `cannot read preferences: ${messageOf(error)}`, { cause: error })
    }
    return row === undefined ? defaultPreferences() : decode(row)
  }

  /** 仅当文件中的版本仍是 expectedRevision 时写入，版本加一并返回写入后的值；否则报 conflict，不写。 */
  save(project: string, expectedRevision: number, value: PreferencesValue): ProjectPreferences {
    checkProject(project)
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new PreferencesError('invalid', 'expectedRevision must be a non-negative integer')
    }
    const clean = parseBody(value, (message) => { throw new PreferencesError('invalid', message) })
    const db = this.#live()
    let revision: number
    try {
      db.exec('BEGIN IMMEDIATE')
      const row = this.#select.get({ project })
      const current = row === undefined ? 0 : Number(row.revision)
      if (current !== expectedRevision) {
        throw new PreferencesError('conflict',
          `preferences are at revision ${current}, not ${expectedRevision}; read them again before saving`, { current })
      }
      revision = current + 1
      this.#upsert.run({
        project, revision, mode: clean.mode, share: clean.share,
        allowed: JSON.stringify(clean.allowed), slots: JSON.stringify(clean.slots), rules: JSON.stringify(clean.rules),
        now: Date.now(),
      })
      db.exec('COMMIT')
    } catch (error) {
      if (db.isOpen && db.isTransaction) {
        try { db.exec('ROLLBACK') } catch { /* 已由 SQLite 回滚 */ }
      }
      if (error instanceof PreferencesError) throw error
      throw new PreferencesError('unavailable', `cannot save preferences: ${messageOf(error)}`, { cause: error })
    }
    return { revision, ...clean }
  }

  /** 幂等。之后 read / save 报 closed。 */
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
    if (this.#db === null) throw new PreferencesError('closed', 'preferences store is closed')
    return this.#db
  }
}

// ———————————————————————————— 存储 ————————————————————————————

const SCHEMA = `
CREATE TABLE IF NOT EXISTS preferences_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS preferences (
  project TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  allowed TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('balanced', 'speed', 'stable', 'share')),
  share REAL NOT NULL CHECK (share >= 0 AND share <= 1),
  slots TEXT NOT NULL,
  rules TEXT NOT NULL,
  updated_ms INTEGER NOT NULL
) STRICT;
INSERT OR IGNORE INTO preferences_meta (key, value) VALUES ('schema', '${PREFERENCES_SCHEMA}');
`

function open(file: string): DatabaseSync {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file)
    db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = FULL')
    db.exec('BEGIN IMMEDIATE')
    db.exec(SCHEMA)
    db.exec('COMMIT')
    const schema = db.prepare("SELECT value FROM preferences_meta WHERE key = 'schema'").get()?.value
    if (schema !== String(PREFERENCES_SCHEMA)) throw new Error(`schema is ${String(schema)}, expected ${PREFERENCES_SCHEMA}`)
    return db
  } catch (error) {
    try { if (db?.isTransaction) db.exec('ROLLBACK') } catch { /* 连接已不可用 */ }
    try { db?.close() } catch { /* 已关闭 */ }
    throw new PreferencesError('unavailable', `cannot open preferences: ${messageOf(error)}`, { cause: error })
  }
}

function decode(row: Record<string, SQLOutputValue>): ProjectPreferences {
  const revision = row.revision
  const current = typeof revision === 'number' ? revision : undefined
  const fail: Fail = (message) => { throw new PreferencesError('corrupt', `stored preferences are invalid: ${message}`, { current }) }
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) fail('revision')
  let body: unknown
  try {
    body = { allowed: json(row.allowed), mode: row.mode, share: row.share, slots: json(row.slots), rules: json(row.rules) }
  } catch {
    fail('unreadable JSON')
  }
  return { revision, ...parseBody(body, fail) }
}

function json(value: SQLOutputValue | undefined): unknown {
  if (typeof value !== 'string') throw new TypeError('not text')
  return JSON.parse(value) as unknown
}

// ———————————————————————————— 校验 ————————————————————————————

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
