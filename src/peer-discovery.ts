/**
 * Layer 3 (v0.6.0) · Zero-port local short-lived peer discovery.
 *
 * Security invariants (Section 5 Constraint 4):
 * - Zero TCP/UDP broadcast, zero LAN scanning, zero external ports, zero URLs, zero process spawning.
 * - Announcements are strictly short-lived local signposts written atomically (0600) inside a private
 *   user directory (0700 on POSIX).
 * - Whitelist schema is strictly `{ protoMajor: 1, alias, bootGen, expiresAt }`. No accounts, keys,
 *   session names, project paths, capability details, or task payloads may ever appear in an announcement.
 * - Symlinks, directory junctions, hard links (`nlink !== 1`), over-broad permissions (POSIX group/other
 *   or exec bits), foreign owners, expired records, extra fields, and invalid aliases are automatically
 *   rejected and ignored.
 * - `discoverPeers` is strictly read-only: it never modifies permissions, deletes files, connects to
 *   endpoints, or launches any process.
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
  type Stats,
} from 'node:fs'
import { platform } from 'node:os'
import { join } from 'node:path'
import { resolveLocalLinkPath } from './local-link.ts'

export const PEER_DISCOVERY_PROTO_MAJOR = 1 as const
export const DEFAULT_ANNOUNCE_TTL_MS = 60_000
export const MIN_ANNOUNCE_TTL_MS = 1_000
export const MAX_ANNOUNCE_TTL_MS = 10 * 60_000
export const MAX_ANNOUNCEMENT_BYTES = 512

export const PEER_ANNOUNCEMENT_KEYS = Object.freeze([
  'protoMajor',
  'alias',
  'bootGen',
  'expiresAt',
] as const)

const ALLOWED_KEYS: ReadonlySet<string> = new Set(PEER_ANNOUNCEMENT_KEYS)
/** Matches `local-link.ts` NAME_PATTERN: lowercase ASCII letters, digits, single inner hyphens, 1..64 chars. */
const ALIAS_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ALIAS_MAX = 64
const BOOT_GEN_PATTERN = /^[a-z0-9][a-z0-9-]{7,63}$/
const ANNOUNCE_SUFFIX = '.peer-v1.json'
const TEMP_PREFIX = '.peer-v1.'
const TEMP_SUFFIX = '.tmp'
const LOCK_SUFFIX = '.lock'
const LOCK_WAIT_BUDGET_MS = 2_000
const LOCK_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4))

export interface PeerAnnouncement {
  readonly protoMajor: 1
  readonly alias: string
  readonly bootGen: string
  readonly expiresAt: number
}

export type PeerDiscoveryErrorCode =
  | 'INVALID_ALIAS'
  | 'INVALID_BOOT_GEN'
  | 'INVALID_TTL'
  | 'INVALID_DIR'
  | 'UNSAFE_DIR'
  | 'UNSAFE_FILE'
  | 'STALE_BOOT_GEN'
  | 'LOCK_TIMEOUT'

export class PeerDiscoveryError extends Error {
  readonly code: PeerDiscoveryErrorCode

  constructor(code: PeerDiscoveryErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PeerDiscoveryError'
    this.code = code
  }
}

export interface AnnouncePeerOptions {
  readonly dir: string
  readonly alias: string
  /** Optional boot generation token; defaults to 16 random hex bytes (never PID/host/path). */
  readonly bootGen?: string
  /** Lifetime in ms (1s..10m, default 60s). */
  readonly ttlMs?: number
  /** Current epoch ms (default `Date.now()`). */
  readonly nowMs?: number
  /**
   * Host-layer confirmation that the discovery directory is private to the current local user
   * Required on Windows, where POSIX mode bits do not apply. Explicit false disables publication.
   */
  readonly privateDirVerified?: boolean
}

export interface DiscoverPeersOptions {
  /**
   * Host-layer confirmation that the discovery directory is private to the current local user
   * Required on Windows. Explicit false disables discovery on every platform.
   */
  readonly privateDirVerified?: boolean
}

export interface PeerAnnouncementHandle {
  readonly filePath: string
  readonly announcement: PeerAnnouncement
  /** Local pipe or Unix domain socket path derived strictly from `alias`; never persisted in the beacon. */
  readonly linkPath: string
  /** Atomically refreshes `expiresAt` while keeping the same `alias` and `bootGen`. */
  refresh(nowMs?: number, ttlMs?: number): PeerAnnouncement
  /** Removes this boot generation's announcement file if still owned by this handle. Idempotent. */
  unannounce(): boolean
}

export interface AnnouncementStatLike {
  readonly isSymbolicLink: () => boolean
  readonly isFile: () => boolean
  readonly isDirectory: () => boolean
  readonly mode: number | bigint
  readonly uid: number | bigint
  readonly nlink: number | bigint
  readonly size: number | bigint
}

export interface FileIdentityStatLike {
  readonly isSymbolicLink: () => boolean
  readonly isFile: () => boolean
  readonly dev: number | bigint
  readonly ino: number | bigint
  readonly size: number | bigint
  readonly mtimeNs?: bigint
  readonly mtimeMs?: number | bigint
  readonly birthtimeNs?: bigint
  readonly birthtimeMs?: number | bigint
}

export interface StatSecurityPolicy {
  readonly uid?: number
  readonly enforcePosixMode: boolean
}

const IS_POSIX = platform() !== 'win32'

export function canUsePeerDiscovery(privateDirVerified?: boolean): boolean {
  return IS_POSIX ? privateDirVerified !== false : privateDirVerified === true
}

function currentUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined
}

function errnoCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' ? code : undefined
}

function sleepSyncMs(ms: number): void {
  const clamped = Math.max(1, Math.min(100, Math.floor(ms)))
  Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, clamped)
}

/** Validates a local discovery alias (blocks paths, URLs, ports, spaces, uppercase, control chars). */
export function isValidPeerAlias(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= ALIAS_MAX && ALIAS_PATTERN.test(value)
}

/** Validates an opaque random boot generation token. */
export function isValidBootGen(value: unknown): value is string {
  return typeof value === 'string' && BOOT_GEN_PATTERN.test(value)
}

/** Pure check for whether a directory stat satisfies private 0700 ownership rules. */
export function isSafeAnnouncementDirStat(st: AnnouncementStatLike, policy: StatSecurityPolicy): boolean {
  if (st.isSymbolicLink() || !st.isDirectory()) return false
  if (policy.enforcePosixMode) {
    if (policy.uid !== undefined && Number(st.uid) !== policy.uid) return false
    if ((Number(st.mode) & 0o077) !== 0) return false
  }
  return true
}

/** Pure check for whether an announcement file stat satisfies private 0600 single-link rules. */
export function isSafeAnnouncementFileStat(st: AnnouncementStatLike, policy: StatSecurityPolicy): boolean {
  if (st.isSymbolicLink() || !st.isFile()) return false
  if (Number(st.nlink) !== 1) return false
  const size = Number(st.size)
  if (!Number.isFinite(size) || size <= 0 || size > MAX_ANNOUNCEMENT_BYTES) return false
  if (policy.enforcePosixMode) {
    if (policy.uid !== undefined && Number(st.uid) !== policy.uid) return false
    // Disallow any group/other permissions and any execute bits (0600 or 0400 only).
    if ((Number(st.mode) & 0o177) !== 0) return false
  }
  return true
}

/**
 * Pure check verifying that two stat snapshots (`lstatSync` before open, `fstatSync` on fd, and
 * post-open `lstatSync` on platforms without `O_NOFOLLOW`) refer to the exact same plain file.
 */
export function isSameAnnouncementFileIdentity(
  a: FileIdentityStatLike,
  b: FileIdentityStatLike,
): boolean {
  if (a.isSymbolicLink() || !a.isFile() || b.isSymbolicLink() || !b.isFile()) return false
  if (BigInt(a.dev) !== BigInt(b.dev)) return false
  if (BigInt(a.ino) !== BigInt(b.ino)) return false
  if (BigInt(a.size) !== BigInt(b.size)) return false
  if (a.mtimeNs !== undefined && b.mtimeNs !== undefined) {
    if (a.mtimeNs !== b.mtimeNs) return false
  } else if (a.mtimeMs !== undefined && b.mtimeMs !== undefined) {
    if (a.mtimeMs !== b.mtimeMs) return false
  }
  if (a.birthtimeNs !== undefined && b.birthtimeNs !== undefined) {
    if (a.birthtimeNs !== b.birthtimeNs) return false
  } else if (a.birthtimeMs !== undefined && b.birthtimeMs !== undefined) {
    if (a.birthtimeMs !== b.birthtimeMs) return false
  }
  return true
}

/** Strictly parses and validates a whitelisted announcement object; returns undefined on any violation. */
export function parsePeerAnnouncement(raw: unknown, nowMs: number): PeerAnnouncement | undefined {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length !== PEER_ANNOUNCEMENT_KEYS.length) return undefined
  for (const key of keys) {
    if (!ALLOWED_KEYS.has(key) || !Object.hasOwn(obj, key)) return undefined
  }
  if (obj.protoMajor !== PEER_DISCOVERY_PROTO_MAJOR) return undefined
  if (!isValidPeerAlias(obj.alias)) return undefined
  if (!isValidBootGen(obj.bootGen)) return undefined
  if (typeof obj.expiresAt !== 'number' || !Number.isSafeInteger(obj.expiresAt)) return undefined
  if (obj.expiresAt <= nowMs) return undefined
  return Object.freeze({
    protoMajor: PEER_DISCOVERY_PROTO_MAJOR,
    alias: obj.alias,
    bootGen: obj.bootGen,
    expiresAt: obj.expiresAt,
  })
}

/** Resolves the local IPC path (named pipe or Unix socket) for a discovered peer; never uses TCP/UDP/URLs. */
export function resolveDiscoveredLinkPath(peer: PeerAnnouncement): string {
  if (!isValidPeerAlias(peer.alias)) {
    throw new PeerDiscoveryError('INVALID_ALIAS', 'discovered peer has an invalid alias')
  }
  return resolveLocalLinkPath(peer.alias)
}

function validateDirPath(dir: unknown): string {
  if (typeof dir !== 'string' || dir.length === 0 || dir.includes('\0')) {
    throw new PeerDiscoveryError('INVALID_DIR', 'discovery directory must be a non-empty path')
  }
  return dir
}

function validateTtl(ttlMs: number | undefined): number {
  const ttl = ttlMs ?? DEFAULT_ANNOUNCE_TTL_MS
  if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl < MIN_ANNOUNCE_TTL_MS || ttl > MAX_ANNOUNCE_TTL_MS) {
    throw new PeerDiscoveryError(
      'INVALID_TTL',
      `ttlMs must be an integer between ${MIN_ANNOUNCE_TTL_MS} and ${MAX_ANNOUNCE_TTL_MS}`,
    )
  }
  return ttl
}

function ensurePrivateAnnouncementDir(dir: string): void {
  const uid = currentUid()
  let st: Stats | undefined
  try {
    st = lstatSync(dir)
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') {
      throw new PeerDiscoveryError('UNSAFE_DIR', 'cannot inspect discovery directory', { cause: err })
    }
  }

  if (st === undefined) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (err) {
      if (errnoCode(err) !== 'EEXIST') {
        throw new PeerDiscoveryError('UNSAFE_DIR', 'cannot create private discovery directory', { cause: err })
      }
    }
    try {
      st = lstatSync(dir)
    } catch (err) {
      throw new PeerDiscoveryError('UNSAFE_DIR', 'cannot inspect discovery directory after creation', { cause: err })
    }
  }

  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new PeerDiscoveryError('UNSAFE_DIR', 'discovery directory must be a real private directory, never a symlink')
  }
  if (IS_POSIX) {
    if (uid !== undefined && st.uid !== uid) {
      throw new PeerDiscoveryError('UNSAFE_DIR', 'discovery directory is not owned by the current user')
    }
    if ((st.mode & 0o077) !== 0) {
      try {
        chmodSync(dir, 0o700)
        st = lstatSync(dir)
      } catch (err) {
        throw new PeerDiscoveryError('UNSAFE_DIR', 'could not tighten discovery directory permissions to 0700', { cause: err })
      }
      if (!isSafeAnnouncementDirStat(st, { uid, enforcePosixMode: true })) {
        throw new PeerDiscoveryError('UNSAFE_DIR', 'discovery directory permissions remain unsafe')
      }
    }
  }
}

function assertSafeTargetForWrite(dest: string): void {
  let st: Stats
  try {
    st = lstatSync(dest)
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return
    throw new PeerDiscoveryError('UNSAFE_FILE', 'cannot inspect existing announcement path', { cause: err })
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new PeerDiscoveryError('UNSAFE_FILE', 'existing announcement target is a symlink, directory, or hard link')
  }
  if (IS_POSIX) {
    const uid = currentUid()
    if (uid !== undefined && st.uid !== uid) {
      throw new PeerDiscoveryError('UNSAFE_FILE', 'existing announcement target is not owned by current user')
    }
  }
}

function withAliasWriteLock<T>(dir: string, alias: string, fn: () => T): T {
  const lockPath = join(dir, `${TEMP_PREFIX}${alias}${LOCK_SUFFIX}`)
  const uid = currentUid()
  const deadline = Date.now() + LOCK_WAIT_BUDGET_MS
  let delayMs = 2
  const token = `${process.pid}:${randomBytes(16).toString('hex')}`

  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeFileSync(fd, token)
      } finally {
        closeSync(fd)
      }
      break
    } catch (err) {
      if (errnoCode(err) !== 'EEXIST') {
        throw new PeerDiscoveryError('UNSAFE_FILE', 'cannot acquire alias announcement write lock', { cause: err })
      }
      let lockStat: Stats | undefined
      try {
        lockStat = lstatSync(lockPath)
      } catch (statErr) {
        if (errnoCode(statErr) === 'ENOENT') continue
        throw new PeerDiscoveryError('UNSAFE_FILE', 'cannot inspect alias announcement lock file', { cause: statErr })
      }
      if (lockStat.isSymbolicLink() || !lockStat.isFile() || lockStat.nlink !== 1) {
        throw new PeerDiscoveryError('UNSAFE_FILE', 'alias announcement lock path is a symlink, directory, or hard link')
      }
      if (IS_POSIX && uid !== undefined && lockStat.uid !== uid) {
        throw new PeerDiscoveryError('UNSAFE_FILE', 'alias announcement lock file is not owned by the current user')
      }
      // A suspended writer can resume. Only the holder may remove its token.
      if (Date.now() >= deadline) {
        throw new PeerDiscoveryError('LOCK_TIMEOUT', `timed out waiting for alias write lock: ${alias}`)
      }
      sleepSyncMs(delayMs)
      delayMs = Math.min(25, delayMs * 2)
    }
  }

  try {
    return fn()
  } finally {
    try {
      const st = lstatSync(lockPath)
      if (st.isFile() && st.nlink === 1 && st.size === token.length && readFileSync(lockPath, 'utf8') === token) {
        unlinkSync(lockPath)
      }
    } catch {
      /* Missing or unverifiable ownership: leave the path alone. */
    }
  }
}

function writeAnnouncementAtomically(dir: string, dest: string, record: PeerAnnouncement): void {
  ensurePrivateAnnouncementDir(dir)
  assertSafeTargetForWrite(dest)

  // Serialize strictly the 4 whitelisted keys in deterministic order.
  const body = JSON.stringify({
    protoMajor: record.protoMajor,
    alias: record.alias,
    bootGen: record.bootGen,
    expiresAt: record.expiresAt,
  })
  if (Buffer.byteLength(body, 'utf8') > MAX_ANNOUNCEMENT_BYTES) {
    throw new PeerDiscoveryError('UNSAFE_FILE', 'serialized announcement exceeds maximum allowed size')
  }

  const tmp = join(dir, `${TEMP_PREFIX}${process.pid}.${randomBytes(8).toString('hex')}${TEMP_SUFFIX}`)
  let staged = false
  try {
    const fd = openSync(tmp, 'wx', 0o600)
    staged = true
    try {
      writeFileSync(fd, body, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (IS_POSIX) {
      chmodSync(tmp, 0o600)
    }
    assertSafeTargetForWrite(dest)
    renameSync(tmp, dest)
    staged = false
  } finally {
    if (staged) {
      try {
        unlinkSync(tmp)
      } catch {
        /* already removed */
      }
    }
  }
}

function readSafeAnnouncementFile(filePath: string, nowMs: number, policy: StatSecurityPolicy): PeerAnnouncement | undefined {
  let preLst: BigIntStats
  try {
    preLst = lstatSync(filePath, { bigint: true })
  } catch {
    return undefined
  }
  if (!isSafeAnnouncementFileStat(preLst, policy)) return undefined

  const hasNoFollow = typeof fsConstants.O_NOFOLLOW === 'number' && fsConstants.O_NOFOLLOW !== 0
  const noFollow = hasNoFollow ? fsConstants.O_NOFOLLOW : 0
  let fd: number
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | noFollow)
  } catch {
    return undefined
  }

  try {
    const fst = fstatSync(fd, { bigint: true })
    if (!isSafeAnnouncementFileStat(fst, policy)) return undefined
    if (!isSameAnnouncementFileIdentity(preLst, fst)) return undefined
    if (!hasNoFollow) {
      // On platforms without O_NOFOLLOW (e.g. Windows), re-verify path stays the exact same plain file.
      let postLst: BigIntStats
      try {
        postLst = lstatSync(filePath, { bigint: true })
      } catch {
        return undefined
      }
      if (!isSafeAnnouncementFileStat(postLst, policy)) return undefined
      if (!isSameAnnouncementFileIdentity(fst, postLst)) return undefined
    }
    const buf = Buffer.allocUnsafe(MAX_ANNOUNCEMENT_BYTES + 1)
    let total = 0
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null)
      if (n <= 0) break
      total += n
    }
    if (total === 0 || total > MAX_ANNOUNCEMENT_BYTES) return undefined
    const parsed: unknown = JSON.parse(buf.subarray(0, total).toString('utf8'))
    return parsePeerAnnouncement(parsed, nowMs)
  } catch {
    return undefined
  } finally {
    try {
      closeSync(fd)
    } catch {
      /* already closed */
    }
  }
}

/**
 * Atomically publishes a short-lived local discovery beacon in `dir` with 0600 permissions inside a
 * 0700 private directory. Returns a handle with `unannounce()` for clean removal on shutdown.
 */
export function announcePeer(options: AnnouncePeerOptions): PeerAnnouncementHandle {
  if (options === null || typeof options !== 'object') {
    throw new PeerDiscoveryError('INVALID_DIR', 'announce options are required')
  }
  const dir = validateDirPath(options.dir)
  if (!canUsePeerDiscovery(options.privateDirVerified)) {
    throw new PeerDiscoveryError(
      'UNSAFE_DIR',
      'private discovery directory isolation is not verified; auto-discovery must remain disabled',
    )
  }
  if (!isValidPeerAlias(options.alias)) {
    throw new PeerDiscoveryError('INVALID_ALIAS', 'alias must be 1-64 lowercase alphanumeric chars with single inner hyphens')
  }
  const bootGen = options.bootGen ?? randomBytes(16).toString('hex')
  if (!isValidBootGen(bootGen)) {
    throw new PeerDiscoveryError('INVALID_BOOT_GEN', 'bootGen must be 8-64 lowercase alphanumeric/hyphen chars')
  }
  const ttlMs = validateTtl(options.ttlMs)
  const nowMs = options.nowMs ?? Date.now()
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new PeerDiscoveryError('INVALID_TTL', 'nowMs must be a non-negative safe integer')
  }

  const linkPath = resolveLocalLinkPath(options.alias)
  const filePath = join(dir, `${options.alias}${ANNOUNCE_SUFFIX}`)
  const initialRecord: PeerAnnouncement = Object.freeze({
    protoMajor: PEER_DISCOVERY_PROTO_MAJOR,
    alias: options.alias,
    bootGen,
    expiresAt: nowMs + ttlMs,
  })
  ensurePrivateAnnouncementDir(dir)
  withAliasWriteLock(dir, options.alias, () => {
    writeAnnouncementAtomically(dir, filePath, initialRecord)
  })
  let current: PeerAnnouncement = initialRecord

  let removed = false
  return {
    filePath,
    linkPath,
    get announcement(): PeerAnnouncement {
      return current
    },
    refresh(refreshNowMs?: number, refreshTtlMs?: number): PeerAnnouncement {
      if (removed) {
        throw new PeerDiscoveryError('UNSAFE_FILE', 'cannot refresh after unannounce()')
      }
      const nextNow = refreshNowMs ?? Date.now()
      if (!Number.isSafeInteger(nextNow) || nextNow < 0) {
        throw new PeerDiscoveryError('INVALID_TTL', 'nowMs must be a non-negative safe integer')
      }
      const nextTtl = validateTtl(refreshTtlMs ?? ttlMs)
      const nextRecord: PeerAnnouncement = Object.freeze({
        protoMajor: PEER_DISCOVERY_PROTO_MAJOR,
        alias: options.alias,
        bootGen,
        expiresAt: nextNow + nextTtl,
      })
      const policy: StatSecurityPolicy = { uid: currentUid(), enforcePosixMode: IS_POSIX }
      ensurePrivateAnnouncementDir(dir)
      withAliasWriteLock(dir, options.alias, () => {
        // Verify this exact bootGen still owns the on-disk beacon before replacing it.
        const onDisk = readSafeAnnouncementFile(filePath, 0, policy)
        if (!onDisk || onDisk.alias !== options.alias || onDisk.bootGen !== bootGen) {
          throw new PeerDiscoveryError('STALE_BOOT_GEN', 'cannot refresh announcement owned by a newer or different bootGen')
        }
        writeAnnouncementAtomically(dir, filePath, nextRecord)
      })
      current = nextRecord
      return current
    },
    unannounce(): boolean {
      if (removed) return false
      const policy: StatSecurityPolicy = { uid: currentUid(), enforcePosixMode: IS_POSIX }
      let dirStat: Stats
      try {
        dirStat = lstatSync(dir)
      } catch {
        removed = true
        return false
      }
      if (!isSafeAnnouncementDirStat(dirStat, policy)) {
        removed = true
        return false
      }
      return withAliasWriteLock(dir, options.alias, () => {
        // Re-check directory safety & verify bootGen under the alias write lock before unlinking.
        let lockedDirStat: Stats
        try {
          lockedDirStat = lstatSync(dir)
        } catch {
          removed = true
          return false
        }
        if (!isSafeAnnouncementDirStat(lockedDirStat, policy)) {
          removed = true
          return false
        }
        const onDisk = readSafeAnnouncementFile(filePath, 0, policy)
        if (!onDisk || onDisk.alias !== options.alias || onDisk.bootGen !== bootGen) {
          removed = true
          return false
        }
        try {
          unlinkSync(filePath)
          removed = true
          return true
        } catch (err) {
          if (errnoCode(err) === 'ENOENT') {
            removed = true
            return false
          }
          throw err
        }
      })
    },
  }
}

/**
 * Strictly read-only local peer discovery.
 *
 * Returns only valid, unexpired, whitelisted signposts found in a verified private directory.
 * Automatically rejects and ignores symlinked directories/files, hard links, overly broad permissions,
 * foreign owners, expired records, extra fields, and invalid aliases. Never launches processes or
 * performs any writes/network operations.
 */
export function discoverPeers(
  dir: string,
  nowMs: number = Date.now(),
  options?: DiscoverPeersOptions,
): readonly PeerAnnouncement[] {
  if (!canUsePeerDiscovery(options?.privateDirVerified)) return Object.freeze([])
  if (typeof dir !== 'string' || dir.length === 0 || dir.includes('\0')) return Object.freeze([])
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return Object.freeze([])

  const policy: StatSecurityPolicy = { uid: currentUid(), enforcePosixMode: IS_POSIX }
  let dirStat: Stats
  try {
    dirStat = lstatSync(dir)
  } catch {
    return Object.freeze([])
  }
  if (!isSafeAnnouncementDirStat(dirStat, policy)) {
    return Object.freeze([])
  }

  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return Object.freeze([])
  }

  const byAlias = new Map<string, PeerAnnouncement>()
  for (const name of entries) {
    if (name.startsWith('.') || !name.endsWith('.json')) continue
    const full = join(dir, name)
    const item = readSafeAnnouncementFile(full, nowMs, policy)
    if (!item) continue
    const existing = byAlias.get(item.alias)
    if (
      !existing ||
      item.expiresAt > existing.expiresAt ||
      (item.expiresAt === existing.expiresAt && item.bootGen > existing.bootGen)
    ) {
      byAlias.set(item.alias, item)
    }
  }

  const list = [...byAlias.values()].sort((a, b) => a.alias.localeCompare(b.alias))
  return Object.freeze(list)
}
