/** A pair shares one private local directory. No discovery, listener or ACP process on import. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  accessSync, closeSync, constants as fsConstants, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DatabaseSync as SqliteDatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { normalizeCliLocale, peerCliMessages, resolveCliLocale, type CliLocale } from './cli-i18n.ts'
import { assertProfile } from './dsh-home.ts'
import { workFolder } from './folders.ts'
import { connectLocal, listenLocal } from './local-link.ts'
import { canUsePeerDiscovery, discoverPeers, isSafeAnnouncementDirStat, isValidPeerAlias } from './peer-discovery.ts'
import { isValidPeerId } from './peer-envelope.ts'
import type { PeerNode } from './peer-link-transport.ts'
import {
  buildAcpTemplate, buildPeerCheckNextSteps, formatAcpTemplateText, formatPeerCheckText, formatPeerHelpNotes,
  type AcpTemplateView, type PeerCheckChecks, type PeerCheckStatus, type PeerCheckSummary,
  type PeerCheckView, type PeerPlatform, type PeerStandaloneBilling,
} from './peer-ux.ts'
import { DESKTOP_TEXT_MAX } from './protocol.ts'
import { publicAnswer, truncatedReasonsOf } from './safe-event.ts'
import { StandaloneAcpAdapter } from './standalone-acp-adapter.ts'

type Code = keyof typeof peerCliMessages
type Command = 'help' | 'status' | 'check' | 'acp-template' | 'pair' | 'send' | 'serve' | 'revoke'
type Direction = 'in' | 'out' | 'both'
type Billing = 'local' | 'subscription' | 'payg' | 'unknown'
type Flags = Record<string, string | undefined>
type SqliteDatabaseCtor = typeof import('node:sqlite').DatabaseSync
let cachedDatabaseSync: SqliteDatabaseCtor | undefined
async function loadDatabaseSync(): Promise<SqliteDatabaseCtor> {
  if (cachedDatabaseSync) return cachedDatabaseSync
  const mod = await import('node:sqlite')
  cachedDatabaseSync = mod.DatabaseSync
  return cachedDatabaseSync
}
function isSqliteUnavailableError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code
  if (code === 'ERR_UNKNOWN_BUILTIN_MODULE') return true
  const msg = err instanceof Error ? err.message : ''
  return /no such built-in module|node:sqlite/i.test(msg)
}
export type PeerFileStat = {
  isFile(): boolean
  isSymbolicLink(): boolean
  nlink: number
  uid: number
  mode: number
  size: number
}
export type PeerFileGuard = {
  lstat?: (path: string) => PeerFileStat | undefined
  policy?: { enforcePosixMode: boolean; uid: number | undefined }
  loadDatabaseSync?: () => Promise<typeof import('node:sqlite').DatabaseSync>
}
export interface PeerCliIO {
  stdout?: (line: string) => void
  stderr?: (line: string) => void
  env?: NodeJS.ProcessEnv
  privateDirVerified?: boolean
  deviceKey?: Uint8Array
  signal?: AbortSignal
  nodeVersion?: string
  /** Test seam for observing or overriding stat/policy/SQLite loading around pair.sqlite checks. */
  fileGuard?: PeerFileGuard
}
class CliError extends Error {
  readonly code: Code
  constructor(code: Code) { super(code); this.code = code }
}
function fail(code: Code): never { throw new CliError(code) }
const options: Record<Command, readonly string[]> = {
  help: [], status: ['dir'],
  check: ['dir', 'peer', 'instance', 'direction', 'cwd', 'acp-cmd'],
  'acp-template': ['platform', 'instance', 'peer', 'alias', 'peer-alias', 'direction', 'billing', 'acp-arg'],
  pair: ['dir', 'peer', 'instance', 'direction', 'profile', 'billing', 'workspace', 'export-key-file'],
  send: ['dir', 'to', 'peer-alias', 'cwd', 'text', 'dry-run'],
  serve: ['dir', 'alias', 'instance', 'peer', 'peer-alias', 'cwd', 'acp-cmd', 'acp-arg'],
  revoke: ['dir', 'peer', 'direction'],
}
const required: Record<Command, readonly string[]> = {
  help: [], status: [], check: [], 'acp-template': [],
  pair: ['dir', 'peer', 'direction'], send: ['dir', 'to', 'peer-alias', 'cwd', 'text'],
  serve: ['dir', 'alias', 'instance', 'peer', 'peer-alias', 'acp-cmd'], revoke: ['dir', 'peer'],
}
const flagNames = new Set(['json', 'dry-run', 'private-dir-verified'])
const localPath = (path: string) => !/^[\\/]{2}/.test(path) && isAbsolute(path) &&
  (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))
const validId = (id: unknown): id is string => isValidPeerId(id) && !/^[0-9a-f]{64}$/i.test(id)

export function parsePeerArgs(argv: readonly string[]) {
  const args = [...argv]
  if (args[0] === '--lang' || args[0]?.startsWith('--lang=')) {
    const language = args.splice(0, args[0] === '--lang' ? 2 : 1)
    if (!args.length) args.push('help')
    args.push(...language)
  }
  const first = args[0] === '--json' ? 'help' : args.shift() ?? 'help'
  const command = (first === '--help' || first === '-h' ? 'help' : first) as Command
  if (!Object.hasOwn(options, command)) fail('INVALID_ARGS')
  if ((command === 'check' || command === 'acp-template') && (args.includes('--help') || args.includes('-h'))) {
    const helpFlags = args.filter(a => a === '--help' || a === '-h')
    if (helpFlags.length > 1) fail('INVALID_ARGS')
    return parsePeerArgs(['help', ...args.filter(a => a !== '--help' && a !== '-h')])
  }
  const allowed = new Set(['lang', 'json', 'private-dir-verified', ...options[command]])
  const flags: Flags = Object.create(null)
  const acpArgs: string[] = []
  while (args.length) {
    const match = /^--([\w-]+)(?:=([\s\S]*))?$/.exec(args.shift()!)
    if (!match || !allowed.has(match[1])) fail('INVALID_ARGS')
    const [, name, inline] = match
    if (name !== 'acp-arg' && Object.hasOwn(flags, name)) fail('INVALID_ARGS')
    if (flagNames.has(name)) {
      if (inline !== undefined) fail('INVALID_ARGS')
      flags[name] = '1'
      continue
    }
    const value = inline ?? args.shift()
    if (!value?.trim() || value.includes('\0') ||
        (inline === undefined && value.startsWith('--') && name !== 'acp-arg')) fail('INVALID_ARGS')
    if (name === 'acp-arg') acpArgs.push(value)
    else flags[name] = value
  }
  if (required[command].some(name => !flags[name])) fail('INVALID_ARGS')
  for (const name of ['peer', 'instance', 'to']) if (flags[name] && !validId(flags[name])) fail('INVALID_ARGS')
  for (const name of ['alias', 'peer-alias']) if (flags[name] && !isValidPeerAlias(flags[name])) fail('INVALID_ARGS')
  for (const name of ['dir', 'cwd', 'workspace', 'acp-cmd', 'export-key-file']) {
    if (flags[name] && !localPath(flags[name])) fail('INVALID_ARGS')
  }
  if (flags.profile) {
    try { assertProfile(flags.profile) } catch { fail('INVALID_ARGS') }
  }
  if ((flags.lang && !normalizeCliLocale(flags.lang)) ||
      (flags.platform && !['posix', 'win32'].includes(flags.platform)) ||
      (flags.direction && !['in', 'out', 'both'].includes(flags.direction)) ||
      (flags.billing && !['local', 'subscription', 'payg'].includes(flags.billing)) ||
      (flags.text && flags.text.length > DESKTOP_TEXT_MAX) ||
      (flags.peer && flags.peer === flags.instance) ||
      (flags.alias && flags.alias === flags['peer-alias']) ||
      (command === 'acp-template' && (
        (flags.instance ?? 'local') === (flags.peer ?? 'acp-peer') ||
        (flags.alias ?? 'acp-receiver') === (flags['peer-alias'] ?? 'local-sender') ||
        acpArgs.some(arg => /[\r\n\0]/.test(arg))
      ))) fail('INVALID_ARGS')
  return { command, flags, acpArgs, json: !!flags.json }
}
type Parsed = ReturnType<typeof parsePeerArgs>
function message(code: Code, locale: CliLocale): string { return peerCliMessages[code][locale === 'en' ? 1 : 0] }
export function formatPeerHelp(locale: CliLocale): string {
  return [
    message('HELP', locale), 'node dsh-bridge.mjs peer <command> [--lang en|zh] [--json]',
    '  check [--dir DIR] [--peer ID] [--instance ID] [--direction in|out|both] [--cwd DIR] [--acp-cmd FILE]',
    '  acp-template [--platform posix|win32] [--instance ID] [--peer ID] [--alias NAME] [--peer-alias NAME]',
    '               [--direction out|in|both] [--billing local|subscription] [--acp-arg ARG ...]',
    '  status [--dir DIR]',
    '  pair --dir DIR --peer ID --direction in|out|both [--instance ID] [--profile NAME]',
    '       [--billing subscription|local|payg] [--workspace DIR] [--export-key-file FILE]',
    '  serve --dir DIR --instance ID --alias NAME --peer ID --peer-alias NAME',
    '        --acp-cmd FILE [--acp-arg ARG ...] [--cwd DIR]',
    '  send --dir DIR --to ID --peer-alias NAME --cwd DIR --text TEXT [--dry-run]',
    '  revoke --dir DIR --peer ID [--direction in|out|both]',
    message('UX_NOTE', locale),
    formatPeerHelpNotes(locale),
    message('SETUP', locale), message('POLICY', locale), message('WINDOWS', locale),
  ].join('\n')
}
type Edge = { edgeId: string; direction: string; state: string; hop: number; reason?: string }
type View = {
  checkCode?: string; billingSource?: Billing; peers?: string[] | null; grants?: number; pending?: number; edges?: Edge[]
  target?: string; alias?: string; cwd?: string; textLength?: number; direction?: Direction
  resultText?: string; state?: string; edgeId?: string; localRevoked?: boolean; peerNotified?: boolean
} & Partial<PeerCheckView> & Partial<AcpTemplateView>
export function formatPeerOutput(code: Code, view: View, locale: CliLocale, json = false): string {
  const t = (key: Code) => message(key, locale)
  const title = code === 'HELP' ? formatPeerHelp(locale) :
    code === 'UNSAFE_DIR' && process.platform === 'win32' ? t(code) + ' ' + t('WINDOWS') : t(code)
  if (json) return JSON.stringify({ code, message: title, ...view })
  if (code === 'CHECK_READY' || code === 'CHECK_NEEDS_ACTION') {
    return formatPeerCheckText(title, view as PeerCheckView, locale)
  }
  if (code === 'ACP_TEMPLATE') {
    return formatAcpTemplateText(title, view as AcpTemplateView, locale)
  }
  if (code === 'COMPLETED') return view.resultText!
  if (code === 'PAIRED') return `${title} ${t('CHECK_CODE')} ${view.checkCode} · ${t('SOURCE')} ${view.billingSource}`
  if (code === 'STATUS') return [
    title, `${t('PEERS')}  ${view.peers!.join(', ') || '-'}`,
    `${t('GRANTS')}  ${view.grants}   ${t('PENDING')}  ${view.pending}`,
    ...view.edges!.map(e => [e.edgeId, e.direction, e.state, `hop ${e.hop}`, e.reason].filter(Boolean).join(' ')),
  ].join('\n')
  if (code === 'DRY_RUN') return [
    title, `${t('TARGET')}  out → ${view.target} (${view.alias})`, `${t('DIRECTORY')}  ${view.cwd}`,
    `${t('SOURCE')}  ${view.billingSource}   ${t('LENGTH')}  ${view.textLength}`,
  ].join('\n')
  return title
}

const hash = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')
function rootOf(path: string) {
  try { return workFolder(path) } catch { fail('WORKSPACE') }
}
function workspaceRef(root: string) {
  return 'w-' + hash(process.platform === 'win32' ? root.toLowerCase() : root)
}
const policy = { enforcePosixMode: process.platform !== 'win32', uid: process.getuid?.() }
function checkDir(dir: string, create: boolean) {
  if (!localPath(dir)) fail('UNSAFE_DIR')
  if (create) mkdirSync(dir, { mode: 0o700, recursive: true })
  const st = lstatSync(dir, { throwIfNoEntry: false })
  if (!st) return false
  if (!isSafeAnnouncementDirStat(st, policy) || !localPath(realpathSync.native(dir))) fail('UNSAFE_DIR')
  return true
}
function privateFile(path: string, create = false, guard?: PeerFileGuard) {
  if (create) {
    try { closeSync(openSync(path, 'wx', 0o600)) }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  }
  const st = guard?.lstat ? guard.lstat(path) : lstatSync(path, { throwIfNoEntry: false })
  if (!st) return
  const active = guard?.policy ?? policy
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 ||
      (active.enforcePosixMode && (st.uid !== active.uid || (st.mode & 0o177) !== 0))) fail('STATE_ERROR')
  return st
}
/** An interrupted first pair can leave an empty file. It holds no record, so it reads as unpaired. */
function hasPairing(path: string, guard?: PeerFileGuard) {
  return !!privateFile(path, false, guard)?.size
}
function loadPeerDatabaseSync(guard?: PeerFileGuard): Promise<SqliteDatabaseCtor> {
  return guard?.loadDatabaseSync ? guard.loadDatabaseSync() : loadDatabaseSync()
}
function recheckPairFile(path: string, expectNonEmpty: boolean, create = false, guard?: PeerFileGuard): PeerFileStat {
  const file = privateFile(path, create, guard)
  if (!file || (file.size > 0) !== expectNonEmpty) fail('STATE_ERROR')
  return file
}
/** The state folder, a folder above it, or a database this tool keeps there, with any SQLite or owner suffix. */
function isStatePath(dir: string, path: string) {
  return (resolve(dir) + sep).startsWith(resolve(path) + sep) ||
    /^(?:pair|(?:forward|reverse)-(?:in|out))\.sqlite/i.test(relative(dir, path))
}
function checkExport(dir: string, path: string) {
  // Windows only attests the state directory. Never inherit an unrelated directory's ACL.
  const parent = dirname(path), outside = !!relative(dir, parent)
  let free = false
  try { free = !lstatSync(path, { throwIfNoEntry: false }) && (!outside || statSync(parent).isDirectory()) } catch { /* refused below */ }
  if (!free || isStatePath(dir, path) || (process.platform === 'win32' && outside)) fail('EXPORT_FAILED')
}
/** Refuse a bad first pair before it creates anything. A later pair rolls back to the saved record. */
function checkFirstPair(dir: string, f: Flags) {
  if ((f.instance ?? 'local') === f.peer) fail('UNPAIRED')
  rootOf(f.workspace ?? process.cwd())
  if (f['export-key-file']) checkExport(dir, f['export-key-file'])
}
function exportKey(dir: string, path: string, key: Uint8Array) {
  checkExport(dir, path)
  try {
    const fd = openSync(path, 'wx', 0o600)
    try { writeFileSync(fd, key); fsyncSync(fd) } finally { closeSync(fd) }
  } catch { fail('EXPORT_FAILED') }
}
type Grant = {
  id: 'forward' | 'reverse'; sender: string; receiver: string; generation: number
  profile: string; billingSource: Billing; workspace: string; revoked: number; pending: number
  senderAlias?: string; receiverAlias?: string
}
function grants(db: SqliteDatabaseSync) {
  return db.prepare('SELECT * FROM grants').all() as unknown as Grant[]
}
function readKey(db: SqliteDatabaseSync) {
  const key = db.prepare('SELECT secret FROM pairing').get()?.secret
  if (!(key instanceof Uint8Array) || key.length !== 32 || !key.some(Boolean)) fail('STATE_ERROR')
  return Buffer.from(key)
}
function transaction<T>(db: SqliteDatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try { const value = action(); db.exec('COMMIT'); return value }
  catch (error) { db.exec('ROLLBACK'); throw error }
}
function pair(db: SqliteDatabaseSync, dir: string, f: Flags, paired: boolean, injected?: Uint8Array): View {
  const key = transaction(db, () => {
    // SQLite can treat a short, damaged file as an empty database. Only a
    // verified empty file may be initialized. Otherwise require the saved schema.
    if (!paired) db.exec(`CREATE TABLE IF NOT EXISTS pairing (a TEXT, b TEXT, secret BLOB);
      CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, sender TEXT, receiver TEXT, generation INTEGER,
        profile TEXT, billingSource TEXT, workspace TEXT, revoked INTEGER DEFAULT 0, pending INTEGER DEFAULT 0,
        senderAlias TEXT, receiverAlias TEXT)`)
    const saved = db.prepare('SELECT a,b FROM pairing').get()
    if (paired && !saved) fail('STATE_ERROR')
    const peer = f.peer!
    const local = f.instance ?? (saved ? (peer === saved.a ? saved.b : saved.a) : 'local')
    if (!validId(local) || local === peer || (saved && !((saved.a === local && saved.b === peer) ||
        (saved.a === peer && saved.b === local)))) fail('UNPAIRED')
    if (!saved) db.prepare('INSERT INTO pairing VALUES (?,?,?)').run(local, peer, injected ?? randomBytes(32))
    const key = readKey(db)
    if (injected && !key.equals(injected)) fail('UNPAIRED')
    const previous = grants(db)
    for (const direction of f.direction === 'both' ? ['out', 'in'] : [f.direction]) {
      const [sender, receiver] = direction === 'out' ? [local, peer] : [peer, local]
      const id = sender === (saved?.a ?? local) ? 'forward' : 'reverse'
      const old = previous.find(g => g.id === id)
      const workspace = f.workspace ? workspaceRef(rootOf(f.workspace)) : old?.workspace ?? workspaceRef(rootOf(process.cwd()))
      const profile = f.profile ?? old?.profile ?? 'default'
      const billing = f.billing ?? (old && !old.revoked ? old.billingSource : 'unknown')
      if (old && !old.revoked) {
        if (old.workspace !== workspace || old.profile !== profile ||
            (old.billingSource !== 'unknown' && old.billingSource !== billing)) fail('PROFILE_CONFLICT')
        db.prepare('UPDATE grants SET billingSource=? WHERE id=?').run(billing, id)
      } else {
        db.prepare(`INSERT OR REPLACE INTO grants (id,sender,receiver,generation,profile,billingSource,workspace)
          VALUES (?,?,?,?,?,?,?)`).run(id, sender, receiver, (old?.generation ?? 0) + 1, profile, billing, workspace)
      }
    }
    if (f['export-key-file']) exportKey(dir, f['export-key-file'], key)
    return key
  })
  const checkCode = String(parseInt(hash(key).slice(0, 8), 16) % 1_000_000).padStart(6, '0')
  const selected = grants(db).filter(g => matches(g, f.peer!, f.direction!))
  return { checkCode, billingSource: selected.every(g => g.billingSource === selected[0].billingSource) ?
    selected[0].billingSource : 'unknown', direction: f.direction as Direction }
}
function matches(g: Grant, peer: string, direction: string) {
  return (direction !== 'in' && g.receiver === peer) || (direction !== 'out' && g.sender === peer)
}

type Side = 'in' | 'out'
type Context = {
  dir: string; db: SqliteDatabaseSync; DatabaseSync: SqliteDatabaseCtor
  verified?: boolean; signal: AbortSignal; locale: CliLocale
}
function ledger(dir: string, id: Grant['id'], side: Side) {
  if (id !== 'forward' && id !== 'reverse') fail('STATE_ERROR')
  return join(dir, `${id}-${side}.sqlite`)
}
function isWalModeDatabase(path: string): boolean {
  let fd: number | undefined
  try {
    const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
    fd = openSync(path, fsConstants.O_RDONLY | noFollow)
    const head = Buffer.allocUnsafe(20)
    const n = readSync(fd, head, 0, 20, 0)
    return n === 20 && head.subarray(0, 16).toString('latin1') === 'SQLite format 3\0' &&
      (head[18] === 2 || head[19] === 2)
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}
function openReadOnlySqlite(DatabaseSyncCtor: SqliteDatabaseCtor, path: string, guard?: PeerFileGuard): SqliteDatabaseSync {
  // SQLite can otherwise create -wal and -shm even on a read-only open of a closed WAL database.
  const wal = privateFile(path + '-wal', false, guard)
  const shared = privateFile(path + '-shm', false, guard)
  if (wal && !shared) fail('STATE_ERROR')
  const immutable = !wal && isWalModeDatabase(path)
  const handle = new DatabaseSyncCtor(immutable ? pathToFileURL(path).href + '?immutable=1' : path, { readOnly: true })
  if (!immutable) handle.exec('PRAGMA busy_timeout=1500')
  return handle
}
function readLedger<T>(DatabaseSyncCtor: SqliteDatabaseCtor, path: string, read: (db: SqliteDatabaseSync) => T, guard?: PeerFileGuard) {
  const file = privateFile(path, false, guard)
  if (!file || file.size === 0) return
  const db = openReadOnlySqlite(DatabaseSyncCtor, path, guard)
  try { return read(db) } finally { db.close() }
}
function status(dir: string, verified?: boolean, db?: SqliteDatabaseSync, DatabaseSyncCtor?: SqliteDatabaseCtor): View {
  const peers = discoverPeers(dir, Date.now(), { privateDirVerified: verified })
    .map(p => p.alias).filter(validId)
  const edges: Edge[] = []
  const records = db ? grants(db) : []
  let active = 0
  for (const g of records) {
    let authorized = !g.revoked && ['local', 'subscription'].includes(g.billingSource)
    for (const side of ['out', 'in'] as const) {
      if (!DatabaseSyncCtor) continue
      readLedger(DatabaseSyncCtor, ledger(dir, g.id, side), handle => {
        const direction = side === 'in' ? 'inbound' : 'outbound'
        if (handle.prepare('SELECT 1 FROM peer_grants WHERE grant_id=? AND direction=? AND revoked_through_generation>=?')
          .get(g.id, direction, g.generation)) authorized = false
        const rows = handle.prepare(`SELECT edge_id, state, hop, error_code FROM ${direction}_edges
          WHERE state IN ('queued','running','dispatched','accepted','cancelling','uncertain')`).all()
        for (const row of rows) {
          if (!validId(row.edge_id)) continue
          const reason = typeof row.error_code === 'string' && /^[A-Z][A-Z0-9_]{0,47}$/.test(row.error_code)
            ? row.error_code : undefined
          edges.push({ edgeId: row.edge_id, direction: side, state: String(row.state), hop: Number(row.hop), reason })
        }
      })
    }
    if (authorized) active++
  }
  return { peers, grants: active, pending: records.filter(g => g.pending).length, edges }
}
function current(db: SqliteDatabaseSync, g: Grant) {
  return !!db.prepare(`SELECT 1 FROM grants WHERE id=? AND generation=? AND revoked=0
    AND billingSource=? AND workspace=?`).get(g.id, g.generation, g.billingSource, g.workspace)
}
function grantFor(ctx: Context, f: Flags, side: Side, root: string) {
  const grant = grants(ctx.db).find(g => side === 'out' ? g.receiver === f.to :
    g.receiver === f.instance && g.sender === f.peer)
  const disabled = side === 'out' ? 'OUT_DISABLED' : 'IN_DISABLED'
  if (!grant || grant.revoked) fail(disabled)
  if (grant.billingSource === 'payg' && !f['dry-run']) fail('PAYG')
  if (!['local', 'subscription', 'payg'].includes(grant.billingSource)) fail('BILLING_UNVERIFIED')
  if (workspaceRef(root) !== grant.workspace) fail('WORKSPACE')
  for (const lane of ['in', 'out'] as const) {
    if (readLedger(ctx.DatabaseSync, ledger(ctx.dir, grant.id, lane), db => db.prepare(
      'SELECT 1 FROM peer_grants WHERE grant_id=? AND revoked_through_generation>=?',
    ).get(grant.id, grant.generation))) fail(disabled)
  }
  return grant
}
function endpoints(g: Grant, side: Side) {
  const { senderAlias, receiverAlias } = g
  if (!isValidPeerAlias(senderAlias) || !isValidPeerAlias(receiverAlias)) fail('NOT_READY')
  return side === 'in'
    ? { alias: receiverAlias, peerAlias: senderAlias, instanceId: g.receiver, peerInstanceId: g.sender }
    : { alias: senderAlias, peerAlias: receiverAlias, instanceId: g.sender, peerInstanceId: g.receiver }
}
async function openNode(ctx: Context, g: Grant, side: Side, adapter?: StandaloneAcpAdapter) {
  const binding = endpoints(g, side)
  const dbPath = ledger(ctx.dir, g.id, side)
  privateFile(dbPath, true)
  privateFile(dbPath + '.peer-owner', true)
  for (const suffix of ['-shm', '-wal', '-journal']) privateFile(dbPath + suffix)
  const { createPeerNode } = await import('./peer-link-transport.ts')
  const node = await createPeerNode({
    ...binding, dbPath, deviceKey: readKey(ctx.db), discoveryDir: ctx.dir, privateDirVerified: ctx.verified,
    ...(adapter ? { adapter } : { executor: async (): Promise<never> => { throw Error('IN_DISABLED') } }),
  })
  try {
    const direction = side === 'out' ? 'outbound' : 'inbound'
    const old = node.coordinator.getGrant(g.id, direction)
    if (!old || old.activeGeneration < g.generation) {
      node.coordinator.registerGrant({ grantId: g.id, direction, peerInstanceId: binding.peerInstanceId,
        generation: g.generation, workspaceRefs: [g.workspace], maxHops: 1 })
    } else if (old.activeGeneration !== g.generation) fail('PROFILE_CONFLICT')
    return node
  } catch (error) { await node.close(); throw error }
}

// A running send/serve exclusively owns its ledger and its authenticated peer connection.
// Ask that owner to apply the durable decision using the existing coordinator's control lane.
function ownerLink(ctx: Context, g: Grant, side: Side) {
  const name = 'hb-revoke-' + hash(JSON.stringify([realpathSync.native(ctx.dir), g.id, side])).slice(0, 24)
  return { name, deviceKey: readKey(ctx.db) }
}
/** `undefined` means every job is known to have stopped and only the other side's acknowledgement is missing. */
async function applyRevocation(ctx: Context, node: PeerNode, g: Grant, side: Side): Promise<boolean | undefined> {
  if (!ctx.db.prepare('SELECT 1 FROM grants WHERE id=? AND generation=? AND revoked=1').get(g.id, g.generation)) return false
  const apply = async () => {
    const outcome = await node.coordinator.revokeGrant(g.id, side === 'out' ? 'outbound' : 'inbound')
    if (outcome.uncertainEdgeIds.length) return false
    // An inbound job already uncertain before this call is not in the outcome. The sender's
    // acknowledgement says nothing about it, so check before trusting that acknowledgement.
    if (side === 'in' && readLedger(ctx.DatabaseSync, ledger(ctx.dir, g.id, side), db => db.prepare(
      "SELECT 1 FROM inbound_edges WHERE grant_id=? AND generation<=? AND state='uncertain'",
    ).get(g.id, g.generation))) return false
    return outcome.peerNotified ? true : undefined
  }
  const confirmed = await apply()
  if (confirmed !== undefined || side === 'out' || node.coordinator.peerLinkState(g.sender) !== 'disconnected') return confirmed
  // The receiver has already refused and stopped everything. A sender that left and came back
  // needs a fresh link before it can acknowledge.
  return await node.connect().then(() => true, () => false) ? apply() : undefined
}
async function ownNode<T>(ctx: Context, node: PeerNode, g: Grant, side: Side, run: () => Promise<T>) {
  let revoking: Promise<boolean | undefined> | undefined
  try {
    const control = await listenLocal({
      ...ownerLink(ctx, g, side), onPair: async () => true,
      handle: async (_, body) => {
        if (body !== g.generation || current(ctx.db, g)) return false
        const attempt = revoking ??= applyRevocation(ctx, node, g, side)
        const confirmed = await attempt
        // A missing acknowledgement may be asked for again. An unconfirmed stop stays unconfirmed here.
        if (confirmed === undefined && revoking === attempt) revoking = undefined
        return confirmed === true
      },
    })
    try {
      if (!current(ctx.db, g)) fail(side === 'in' ? 'IN_DISABLED' : 'OUT_DISABLED')
      return await run()
    } finally {
      if (revoking) {
        await revoking.catch(() => {})
        // Let local-link write the acknowledgement before releasing the sender's listener.
        await new Promise<void>(done => setImmediate(done))
      }
      await control.close()
    }
  } finally { await node.close() }
}
async function notify(ctx: Context, g: Grant, side: Side) {
  if (!g.senderAlias || !g.receiverAlias) return false
  const owner = await connectLocal({ ...ownerLink(ctx, g, side), timeoutMs: 1500, onCode: () => {} }).catch(() => undefined)
  if (owner) {
    try { return await owner.request(g.generation, 11_000) === true } finally { owner.close() }
  }
  // The original process has exited. Reopen its own ledger and notify without dispatching any work.
  const node = await openNode(ctx, g, side)
  try { return await applyRevocation(ctx, node, g, side) === true } finally { await node.close() }
}
async function revoke(ctx: Context, f: Flags) {
  const selected = transaction(ctx.db, () => {
    const records = grants(ctx.db).filter(g => matches(g, f.peer!, f.direction ?? 'both'))
    if (!records.length) fail('UNPAIRED')
    const pending = records.filter(g => !g.revoked || g.pending)
    for (const g of pending) {
      // 1 awaits the receiver, 2 awaits the sender. Only the other side can clear it on restart.
      ctx.db.prepare('UPDATE grants SET revoked=1, pending=? WHERE id=?').run(g.receiver === f.peer ? 1 : 2, g.id)
    }
    return pending
  })
  const replies = await Promise.all(selected.map(async g => {
    const ok = await notify(ctx, g, g.receiver === f.peer ? 'out' : 'in').catch(() => false)
    if (ok) ctx.db.prepare('UPDATE grants SET pending=0 WHERE id=? AND generation=?').run(g.id, g.generation)
    return ok
  }))
  return replies.every(Boolean)
}

type Report = (code: Code, view?: View, exit?: number) => number
async function settlePending(ctx: Context, f: Flags, side: Side) {
  const g = grants(ctx.db).find(row => row.revoked && (side === 'in'
    ? row.pending === 1 && row.receiver === f.instance && row.sender === f.peer
    : row.pending === 2 && row.receiver === f.to))
  if (!g) return
  if (side === 'in') {
    g.senderAlias = f['peer-alias']
    g.receiverAlias = f.alias
  } else if (!g.senderAlias || g.receiverAlias !== f['peer-alias']) fail('OUT_DISABLED')
  // The returning endpoint opens its original ledger for control only. No ACP worker or task.
  const node = await openNode(ctx, g, side)
  try {
    if (await notify(ctx, g, side === 'in' ? 'out' : 'in').catch(() => false)) {
      ctx.db.prepare('UPDATE grants SET pending=0 WHERE id=? AND generation=? AND pending=?').run(g.id, g.generation, g.pending)
    }
  } finally { await node.close() }
  fail(side === 'in' ? 'IN_DISABLED' : 'OUT_DISABLED')
}
async function serve(ctx: Context, { flags: f, acpArgs }: Parsed, report: Report) {
  await settlePending(ctx, f, 'in')
  const root = rootOf(f.cwd ?? process.cwd())
  const g = grantFor(ctx, f, 'in', root)
  g.receiverAlias = f.alias
  g.senderAlias = f['peer-alias']
  const adapter = new StandaloneAcpAdapter({
    root, rootId: g.workspace, command: f['acp-cmd']!, args: acpArgs,
    readPolicy: () => current(ctx.db, g) && (g.billingSource === 'local' || g.billingSource === 'subscription')
      ? { mode: 'read-only', billing: g.billingSource } : undefined,
  })
  const node = await openNode(ctx, g, 'in', adapter)
  return ownNode(ctx, node, g, 'in', async () => {
    ctx.db.prepare('UPDATE grants SET senderAlias=?,receiverAlias=? WHERE id=? AND generation=? AND revoked=0')
      .run(g.senderAlias!, g.receiverAlias!, g.id, g.generation)
    report('SERVING', { alias: g.receiverAlias })
    if (!ctx.signal.aborted) await new Promise<void>(done => ctx.signal.addEventListener('abort', () => done(), { once: true }))
    await node.coordinator.handlePeerDisconnected(g.sender)
    return 0
  })
}

function safeResult(text: string, key: Buffer, locale: CliLocale) {
  let result = publicAnswer(text)
  if (truncatedReasonsOf(result).length) result = result.replace(/\n\n…（[^\n]*）$/, '\n' + message('TRUNCATED', locale))
  for (const encoding of ['hex', 'base64', 'base64url'] as const) result = result.replaceAll(key.toString(encoding), '[redacted]')
  return result.replace(/deviceKey\b[^\n]*/gi, '[redacted]')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|(?<![\w:/])\/(?!\/)|~[\\/])[^\n"'`<>]*/g, '[path]')
}
async function send(ctx: Context, f: Flags, report: Report) {
  if (!f['dry-run']) await settlePending(ctx, f, 'out')
  const g = grantFor(ctx, f, 'out', rootOf(f.cwd!))
  if (g.receiverAlias && f['peer-alias'] !== g.receiverAlias) fail('NOT_READY')
  if (f['dry-run']) return report('DRY_RUN', {
    target: g.receiver, alias: f['peer-alias'], cwd: f.cwd, direction: 'out',
    billingSource: g.billingSource, textLength: f.text!.length,
  })
  const node = await openNode(ctx, g, 'out')
  return ownNode(ctx, node, g, 'out', async () => {
    const edgeId = randomUUID()
    const c = node.coordinator
    const ids = [g.receiver, g.id, edgeId] as const
    let stop: Promise<boolean> | undefined
    const cancel = () => {
      stop ??= c.cancelOutboundEdge(...ids).then(r => r.confirmed, () => false)
    }
    if (ctx.signal.aborted) return report('FAILED', {}, 130)
    ctx.signal.addEventListener('abort', cancel, { once: true })
    try {
      const receipt = await c.dispatchToPeer({ peerInstanceId: g.receiver, grantId: g.id, generation: g.generation,
        edgeId, rootJobId: randomUUID(), workspaceRef: g.workspace, text: f.text!, deadline: Date.now() + 60_000 })
      if (!receipt.ok && !receipt.receiptLost && !stop) {
        return report(receipt.code === 'PEER_DISCONNECTED' ? 'NEEDS_CHECK' : 'FAILED', { edgeId }, 1)
      }
      if (!receipt.ok && receipt.receiptLost) cancel()
      const final = await c.waitForOutboundEdge(...ids, 72_000)
      if ((stop && !await stop) || final.state === 'uncertain') return report('NEEDS_CHECK', { edgeId, state: 'uncertain' }, 3)
      const view = { edgeId, state: final.state }
      if (final.state === 'cancelled') return report('CANCELLED', view, 130)
      if (final.state !== 'completed' || !final.resultText || !current(ctx.db, g)) return report('FAILED', view, 1)
      return report('COMPLETED', { ...view, resultText: safeResult(final.resultText, readKey(ctx.db), ctx.locale) })
    } catch {
      cancel()
      await stop
      return report('NEEDS_CHECK', { edgeId, state: 'uncertain' }, 3)
    } finally { ctx.signal.removeEventListener('abort', cancel) }
  })
}

function resolvePeerDirections(list: ReadonlyArray<{ grant: Grant }>, peerId: string): Direction | undefined {
  const hasOut = list.some(e => e.grant.receiver === peerId)
  const hasIn = list.some(e => e.grant.sender === peerId)
  if (hasOut && hasIn) return 'both'
  if (hasOut) return 'out'
  if (hasIn) return 'in'
  return undefined
}

async function runPeerCheck(
  f: Flags,
  locale: CliLocale,
  verified: boolean | undefined,
  nodeVersion: string,
  guard?: PeerFileGuard,
): Promise<PeerCheckView> {
  const windows = process.platform === 'win32'
  const transport = windows ? 'windows-named-pipe' as const : 'unix-domain-socket' as const
  const major = Number.parseInt(String(nodeVersion).split('.')[0] ?? '', 10)
  const nodeOk = Number.isFinite(major) && major >= 24
  const privateDirOk = canUsePeerDiscovery(verified)

  let dirState: PeerCheckChecks['dir'] = !f.dir ? 'not_specified' : (!privateDirOk ? 'skipped' : 'missing')
  let sqliteState: PeerCheckChecks['sqlite'] = 'lazy'
  let pairingState: PeerCheckChecks['pairing'] = 'not_checked'
  let grantsState: PeerCheckChecks['grants'] = 'not_checked'
  let workspaceState: PeerCheckChecks['workspace']
  let acpCommandState: PeerCheckChecks['acpCommand']

  let peersChecked = false
  let announcedPeers: string[] = []
  let dbChecked = false
  let activeGrants = 0
  let pendingRevocations = 0
  let activeEdges = 0
  let uncertainEdges = 0
  let unverifiedBillingGrants = 0
  let paygGrants = 0
  let matchedGrantWorkspaces: string[] = []
  let paygDirection: Direction | undefined
  let otherPaygDirection: Direction | undefined
  let unverifiedDirection: Direction | undefined
  let localInstance = f.instance

  let resolvedCwd: string | undefined
  if (f.cwd) {
    try {
      resolvedCwd = workFolder(f.cwd)
      workspaceState = 'ok'
    } catch {
      workspaceState = 'invalid'
    }
  }

  if (f['acp-cmd']) {
    const st = statSync(f['acp-cmd'], { throwIfNoEntry: false })
    if (!st) acpCommandState = 'missing'
    else if (!st.isFile()) acpCommandState = 'not_file'
    else if (windows) {
      try {
        accessSync(f['acp-cmd'], fsConstants.R_OK)
        acpCommandState = 'readable_unverified'
      } catch {
        acpCommandState = 'not_readable'
      }
    } else {
      try {
        accessSync(f['acp-cmd'], fsConstants.X_OK)
        acpCommandState = 'ok'
      } catch {
        acpCommandState = 'not_executable'
      }
    }
  }

  if (f.dir && privateDirOk) {
    const dir = resolve(f.dir)
    const st = lstatSync(dir, { throwIfNoEntry: false })
    if (!st) {
      dirState = 'missing'
      pairingState = 'unpaired'
    } else {
      let safeDir = false
      try {
        safeDir = isSafeAnnouncementDirStat(st, policy) && localPath(realpathSync.native(dir))
      } catch {
        safeDir = false
      }
      if (!safeDir) {
        dirState = 'unsafe'
      } else {
        dirState = 'ok'
        peersChecked = true
        announcedPeers = discoverPeers(dir, Date.now(), { privateDirVerified: verified })
          .map(p => p.alias)
          .filter(validId)

        const pairPath = join(dir, 'pair.sqlite')
        let pairStat: PeerFileStat | undefined
        let pairSafe = true
        try {
          pairStat = privateFile(pairPath, false, guard)
          if (pairStat) {
            const wal = privateFile(pairPath + '-wal', false, guard)
            const shared = privateFile(pairPath + '-shm', false, guard)
            if (wal && !shared) pairSafe = false
          }
        } catch {
          pairSafe = false
        }
        if (!pairSafe) {
          pairingState = 'unsafe'
        } else if (!pairStat || !pairStat.size) {
          pairingState = 'unpaired'
        } else if (nodeOk) {
          let DatabaseSyncCtor: SqliteDatabaseCtor | undefined
          try {
            DatabaseSyncCtor = await loadPeerDatabaseSync(guard)
          } catch (err) {
            sqliteState = isSqliteUnavailableError(err) ? 'unavailable' : 'error'
          }
          if (DatabaseSyncCtor) {
            let rechecked = false
            try {
              recheckPairFile(pairPath, true, false, guard)
              rechecked = true
            } catch {
              pairingState = 'unsafe'
            }
            if (rechecked) {
              let pairDb: SqliteDatabaseSync | undefined
              try {
                pairDb = openReadOnlySqlite(DatabaseSyncCtor, pairPath, guard)
                sqliteState = 'ok'
                const saved = pairDb.prepare('SELECT a, b, secret FROM pairing').get() as
                  { a?: unknown; b?: unknown; secret?: unknown } | undefined
                if (!saved) {
                  pairingState = 'unpaired'
                } else if (
                  !validId(saved.a) || !validId(saved.b) || saved.a === saved.b ||
                  !(saved.secret instanceof Uint8Array) || saved.secret.length !== 32 || !saved.secret.some(Boolean)
                ) {
                  pairingState = 'corrupt'
                } else {
                  pairingState = 'paired'
                  let nextPendingRevocations = 0
                  let nextActiveEdges = 0
                  let nextUncertainEdges = 0
                  let nextUnverifiedBillingGrants = 0
                  let nextPaygGrants = 0
                  const allGrants = grants(pairDb)
                  const evaluated = allGrants.map(g => {
                    let ledgerRevoked = false
                    for (const side of ['out', 'in'] as const) {
                      readLedger(DatabaseSyncCtor!, ledger(dir, g.id, side), handle => {
                        const dirName = side === 'in' ? 'inbound' : 'outbound'
                        if (handle.prepare('SELECT 1 FROM peer_grants WHERE grant_id=? AND direction=? AND revoked_through_generation>=?')
                          .get(g.id, dirName, g.generation)) ledgerRevoked = true
                        const rows = handle.prepare(`SELECT edge_id, state FROM ${dirName}_edges
                          WHERE state IN ('queued','running','dispatched','accepted','cancelling','uncertain')`).all()
                        for (const row of rows) {
                          if (!validId(row.edge_id)) continue
                          nextActiveEdges++
                          if (String(row.state) === 'uncertain') nextUncertainEdges++
                        }
                      })
                    }
                    const revoked = !!g.revoked || ledgerRevoked
                    const authorized = !revoked && ['local', 'subscription'].includes(g.billingSource)
                    if (g.pending) nextPendingRevocations++
                    if (!revoked && g.billingSource === 'unknown') nextUnverifiedBillingGrants++
                    if (!revoked && g.billingSource === 'payg') nextPaygGrants++
                    return { grant: g, revoked, authorized }
                  })

                  const targetDirection = f.direction as Direction | undefined
                  const hasPairFilter = Boolean(f.peer || f.instance || targetDirection)
                  let pairIdMatch = true
                  if (f.peer) {
                    if (f.instance) {
                      pairIdMatch = (saved.a === f.instance && saved.b === f.peer) ||
                        (saved.a === f.peer && saved.b === f.instance)
                    } else {
                      pairIdMatch = saved.a === f.peer || saved.b === f.peer
                      // Both saved IDs passed validId above, so either one is safe inside a printed command.
                      localInstance = saved.a === f.peer ? saved.b : saved.b === f.peer ? saved.a : undefined
                    }
                  } else if (f.instance) {
                    pairIdMatch = saved.a === f.instance || saved.b === f.instance
                  }

                  const filtered = !pairIdMatch ? [] : evaluated.filter(({ grant: g }) => {
                    if (f.peer && targetDirection) {
                      const wantOut = targetDirection !== 'in' && g.receiver === f.peer && (!localInstance || g.sender === localInstance)
                      const wantIn = targetDirection !== 'out' && g.sender === f.peer && (!localInstance || g.receiver === localInstance)
                      return wantOut || wantIn
                    }
                    if (f.peer) return g.sender === f.peer || g.receiver === f.peer
                    if (f.instance && targetDirection) {
                      const wantOut = targetDirection !== 'in' && g.sender === f.instance
                      const wantIn = targetDirection !== 'out' && g.receiver === f.instance
                      return wantOut || wantIn
                    }
                    if (f.instance) return g.sender === f.instance || g.receiver === f.instance
                    if (targetDirection) {
                      const wantOut = targetDirection !== 'in' && g.sender === saved.a
                      const wantIn = targetDirection !== 'out' && g.receiver === saved.a
                      return wantOut || wantIn
                    }
                    return true
                  })

                  dbChecked = true
                  activeGrants = evaluated.filter(e => e.authorized).length
                  pendingRevocations = nextPendingRevocations
                  activeEdges = nextActiveEdges
                  uncertainEdges = nextUncertainEdges
                  unverifiedBillingGrants = nextUnverifiedBillingGrants
                  paygGrants = nextPaygGrants

                  const filteredActive = filtered.filter(e => e.authorized)
                  const filteredUnverified = filtered.filter(e => !e.revoked && e.grant.billingSource === 'unknown')
                  const filteredPayg = filtered.filter(e => !e.revoked && e.grant.billingSource === 'payg')
                  const filteredRevoked = filtered.filter(e => e.revoked)

                  if (f.peer) {
                    paygDirection = resolvePeerDirections(filteredPayg, f.peer)
                    otherPaygDirection = resolvePeerDirections(
                      evaluated.filter(e => !e.revoked && e.grant.billingSource === 'payg'),
                      f.peer,
                    )
                    unverifiedDirection = resolvePeerDirections(filteredUnverified, f.peer)
                  }

                  const needsBoth = targetDirection === 'both'
                  const bothSatisfied = !needsBoth || (
                    filteredActive.some(e => f.peer ? e.grant.receiver === f.peer : e.grant.sender === (f.instance ?? saved.a)) &&
                    filteredActive.some(e => f.peer ? e.grant.sender === f.peer : e.grant.receiver === (f.instance ?? saved.a))
                  )

                  if (filteredActive.length > 0 && bothSatisfied) {
                    grantsState = 'ok'
                    matchedGrantWorkspaces = filteredActive.map(e => e.grant.workspace)
                  } else if (filteredUnverified.length > 0) {
                    grantsState = 'billing_unverified'
                  } else if (filteredPayg.length > 0) {
                    grantsState = 'payg_only'
                  } else if (filteredRevoked.length > 0 && !needsBoth) {
                    grantsState = 'revoked'
                  } else {
                    grantsState = hasPairFilter ? 'none' : (allGrants.length > 0 ? 'revoked' : 'none')
                  }
                }
              } catch (err) {
                if (isSqliteUnavailableError(err)) sqliteState = 'unavailable'
                else if (sqliteState === 'lazy' && err instanceof CliError && err.code === 'STATE_ERROR') {
                  pairingState = 'unsafe'
                } else {
                  if (sqliteState === 'lazy') sqliteState = 'error'
                  pairingState = 'corrupt'
                }
              } finally {
                pairDb?.close()
              }
            }
          }
        }
      }
    }
  }

  if (resolvedCwd && workspaceState === 'ok' && matchedGrantWorkspaces.length > 0) {
    const ref = workspaceRef(resolvedCwd)
    if (!matchedGrantWorkspaces.every(ws => ws === ref)) workspaceState = 'mismatch'
  }

  const checks: PeerCheckChecks = {
    node: nodeOk ? 'ok' : 'unsupported',
    privateDirPolicy: privateDirOk ? 'ok' : 'unverified',
    dir: dirState,
    sqlite: sqliteState,
    pairing: pairingState,
    grants: grantsState,
    ...(workspaceState !== undefined ? { workspace: workspaceState } : {}),
    ...(acpCommandState !== undefined ? { acpCommand: acpCommandState } : {}),
  }
  const summary: PeerCheckSummary = {
    peersChecked,
    peers: peersChecked ? announcedPeers : null,
    dbChecked,
    activeGrants: dbChecked ? activeGrants : null,
    pendingRevocations: dbChecked ? pendingRevocations : null,
    activeEdges: dbChecked ? activeEdges : null,
    uncertainEdges: dbChecked ? uncertainEdges : null,
    unverifiedBillingGrants: dbChecked ? unverifiedBillingGrants : null,
    paygGrants: dbChecked ? paygGrants : null,
  }

  let checkStatus: PeerCheckStatus = 'ready'
  if (!nodeOk) checkStatus = 'node_unsupported'
  else if (!privateDirOk) checkStatus = 'private_dir_unverified'
  else if (dirState === 'not_specified') checkStatus = 'dir_not_specified'
  else if (dirState === 'unsafe') checkStatus = 'unsafe_dir'
  else if (sqliteState === 'unavailable') checkStatus = 'sqlite_unavailable'
  else if (sqliteState === 'error' || pairingState === 'unsafe' || pairingState === 'corrupt') checkStatus = 'state_error'
  else if (dirState === 'missing' || pairingState === 'unpaired') checkStatus = 'not_paired'
  else if (dbChecked && (uncertainEdges > 0 || pendingRevocations > 0)) checkStatus = 'needs_attention'
  else if (grantsState === 'billing_unverified') checkStatus = 'billing_unverified'
  else if (grantsState === 'payg_only') checkStatus = 'payg_blocked'
  else if (grantsState !== 'ok') checkStatus = 'not_authorized'
  else if (workspaceState === 'invalid' || workspaceState === 'mismatch') checkStatus = 'workspace_invalid'
  else if (acpCommandState !== undefined && acpCommandState !== 'ok' && acpCommandState !== 'readable_unverified') {
    checkStatus = 'acp_cmd_invalid'
  }

  const ready = checkStatus === 'ready'
  const base: Omit<PeerCheckView, 'nextSteps'> = {
    ready, checkStatus, offline: true, readOnly: true, transport, checks, summary,
  }
  const nextSteps = buildPeerCheckNextSteps(base, {
    windows,
    hasDirFlag: !!f.dir,
    hasPeerFilter: Boolean(f.peer || f.instance || f.direction),
    instanceId: localInstance,
    peerId: f.peer,
    directionFilter: f.direction as Direction | undefined,
    paygDirection,
    otherPaygDirection,
    unverifiedDirection,
  }, locale)
  return { ...base, nextSteps }
}

export async function runPeerCli(argv: readonly string[], io: PeerCliIO = {}): Promise<number> {
  const env = io.env ?? process.env
  const locale = resolveCliLocale(argv, env)
  let json = argv.includes('--json')
  const report: Report = (code, view = {}, exit = 0) => {
    const diagnostic = code === 'CHECK_READY' || code === 'CHECK_NEEDS_ACTION'
    const out = exit && !json && !diagnostic ? io.stderr ?? console.error : io.stdout ?? console.log
    out(formatPeerOutput(code, view, locale, json))
    return exit
  }
  const controller = new AbortController()
  const stop = () => controller.abort()
  let db: SqliteDatabaseSync | undefined
  try {
    const parsed = parsePeerArgs(argv)
    const { command, flags: f, acpArgs } = parsed
    json = parsed.json
    if (command === 'help') return report('HELP')
    if (command === 'acp-template') {
      if (f.billing === 'payg') fail('PAYG')
      const platform: PeerPlatform = (f.platform as PeerPlatform | undefined) ?? (process.platform === 'win32' ? 'win32' : 'posix')
      const template = buildAcpTemplate({
        platform,
        direction: (f.direction as Direction | undefined) ?? 'out',
        billing: f.billing as PeerStandaloneBilling | undefined,
        instance: f.instance ?? 'local',
        peer: f.peer ?? 'acp-peer',
        alias: f.alias ?? 'acp-receiver',
        peerAlias: f['peer-alias'] ?? 'local-sender',
        acpArgs,
        explicitFlags: {
          platform: f.platform !== undefined,
          direction: f.direction !== undefined,
          instance: f.instance !== undefined,
          peer: f.peer !== undefined,
          alias: f.alias !== undefined,
          peerAlias: f['peer-alias'] !== undefined,
          lang: f.lang !== undefined ? locale : undefined,
        },
      }, locale)
      return report('ACP_TEMPLATE', template, 0)
    }
    const verified = io.privateDirVerified ?? (f['private-dir-verified'] ? true : undefined)
    if (command === 'check') {
      const result = await runPeerCheck(f, locale, verified, io.nodeVersion ?? process.versions.node, io.fileGuard)
      return report(result.ready ? 'CHECK_READY' : 'CHECK_NEEDS_ACTION', result, result.ready ? 0 : 1)
    }
    if (!canUsePeerDiscovery(verified)) fail('UNSAFE_DIR')
    const dir = resolve(f.dir ?? join(homedir(), '.harness-bridge', 'peers'))
    const create = command === 'pair'
    const path = join(dir, 'pair.sqlite')
    let DatabaseSyncCtor: SqliteDatabaseCtor | undefined
    const paired = checkDir(dir, false) && hasPairing(path, io.fileGuard)
    if (paired || create) {
      DatabaseSyncCtor = await loadPeerDatabaseSync(io.fileGuard)
      if (!paired) {
        checkFirstPair(dir, f)
        checkDir(dir, true)
      }
      // Recheck after the async SQLite import, immediately before opening even an existing pair.
      recheckPairFile(path, paired, create && !paired, io.fileGuard)
      if (command === 'status' || !!f['dry-run']) {
        db = openReadOnlySqlite(DatabaseSyncCtor, path, io.fileGuard)
      } else {
        db = new DatabaseSyncCtor(path)
        db.exec('PRAGMA busy_timeout=1500')
      }
    }
    if (command === 'status') return report('STATUS', status(dir, verified, db, DatabaseSyncCtor))
    if (!db || !DatabaseSyncCtor) fail('UNPAIRED')
    if (create) return report('PAIRED', pair(db, dir, f, paired, io.deviceKey))
    const ctx = { db, DatabaseSync: DatabaseSyncCtor, dir, verified, signal: controller.signal, locale }
    if (command === 'revoke') {
      const peerNotified = await revoke(ctx, f)
      return report(peerNotified ? 'REVOKED' : 'REVOKE_PENDING', { localRevoked: true, peerNotified }, peerNotified ? 0 : 3)
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    io.signal?.addEventListener('abort', stop, { once: true })
    if (io.signal?.aborted) stop()
    if (command === 'send') return await send(ctx, f, report)
    await serve(ctx, parsed, report)
    return report('CLOSED')
  } catch (err) {
    if (err instanceof CliError) return report(err.code, {}, 2)
    if (['LEDGER_IN_USE', 'E_LINK_IN_USE'].includes((err as NodeJS.ErrnoException)?.code ?? '')) return report('BUSY', {}, 1)
    return report('STATE_ERROR', {}, 1)
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    io.signal?.removeEventListener('abort', stop)
    db?.close()
  }
}
