/**
 * Shared local-owner remembered-device maintenance module.
 * Used by BOTH scripts/owner-device.mjs (offline CLI) and src/desktop.ts (live DSH panel),
 * so eligibility verification, atomic persistence, revocation and T3 config generation
 * stay on one single implementation.
 */
import {existsSync, lstatSync, readFileSync, statSync} from 'node:fs'
import {createRequire} from 'node:module'
import {homedir} from 'node:os'
import {basename, dirname, isAbsolute, join} from 'node:path'
import type {DatabaseSync as DatabaseSyncType} from 'node:sqlite'
import {defaultDshHome} from './dsh-home.ts'
import {
  assertDeviceDirWritable, clearDevice, createDeviceRecord, deviceDirectory, enrollDevice, forgetDevice, hasUnreadableDeviceRecord, loadDevice, saveDevice, writeDeviceRecord,
  type Device, type SaveDeviceOptions,
} from './remembered-device.ts'

export const LIVE_JOBS_SQLITE = 'live-desktop-jobs.sqlite'
export const LIVE_JOB_ID_PATTERN = /^[\w.:-]{1,100}$/
export const CONNECTOR_META_FILE = 'connector-dir.json'
const CONNECTOR_ENTRY_FILE = 'dsh-bridge.mjs'

export type MaintenanceCode =
  | 'USAGE'
  | 'DESKTOP_RUNNING'
  | 'JOB_STORE_MISSING'
  | 'CONFIRMED_LIVE_JOB_REQUIRED'
  | 'WORKER_SESSION_JOB_NOT_ALLOWED'
  | 'FORGET_EXISTING_FIRST'
  | 'DEVICE_MAINTENANCE_FAILED'

export function maintenanceError(code: MaintenanceCode): Error {
  return Object.assign(new Error(code), { code })
}

export type DeviceStatusResult = {
  remembered: boolean
  allowSend: boolean
  sessionId?: string
  rememberedAt?: number
  unreadable?: true
  hint?: string
}

/** Read current device grant status without exposing device.id or key. */
export function readDeviceStatus(dir = deviceDirectory(), platform: NodeJS.Platform = process.platform): DeviceStatusResult {
  const current = loadDevice(dir)
  if (!current) {
    if (hasUnreadableDeviceRecord(dir)) {
      const hint = platform === 'win32'
        ? '旧授权文件已损坏、结构异常或位于符号链接/目录联接下。请核对文件状态，或先运行 forget 清除后再重新 remember。'
        : '旧授权文件已损坏、权限过宽（非 0600）或位于符号链接下。可先执行 chmod 600 paired-device.v1.json 修复权限，或运行 forget 清除后再重新 remember。'
      return { remembered: false, allowSend: false, unreadable: true, hint }
    }
    return { remembered: false, allowSend: false }
  }
  return {
    remembered: true,
    allowSend: current.write === true,
    sessionId: current.sessionId,
    ...(current.rememberedAt !== undefined ? { rememberedAt: current.rememberedAt } : {}),
  }
}

/**
 * Look up a completed live Desktop job in live-desktop-jobs.sqlite (read-only) and return its session_id.
 * Shared live-scope rule: scope === 'live:' + session_id AND state === 'completed'.
 */
export function findConfirmedLiveJobSession(dbPath: string, jobId: string): string {
  if (!existsSync(dbPath)) throw maintenanceError('JOB_STORE_MISSING')
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare(
      "SELECT session_id FROM jobs WHERE id=? AND scope='live:'||session_id AND state='completed'",
    ).all(jobId) as Array<{ session_id?: unknown }>
    if (rows.length !== 1 || typeof rows[0]?.session_id !== 'string') {
      const other = db.prepare(
        "SELECT scope, session_id FROM jobs WHERE id=? AND scope LIKE 'live:%' AND state='completed'",
      ).all(jobId) as Array<{ scope?: unknown; session_id?: unknown }>
      if (
        other.length === 1 &&
        typeof other[0]?.scope === 'string' &&
        other[0].scope.length > 5 &&
        typeof other[0]?.session_id === 'string' &&
        other[0].session_id.length > 0 &&
        other[0].scope !== `live:${other[0].session_id}`
      ) {
        throw maintenanceError('WORKER_SESSION_JOB_NOT_ALLOWED')
      }
      throw maintenanceError('CONFIRMED_LIVE_JOB_REQUIRED')
    }
    return rows[0].session_id
  } finally {
    db.close()
  }
}

export type EnrollFromJobOptions = {
  jobId: string
  write: boolean
  lockPath?: string
  dbPath?: string
  now?: () => number
}

/**
 * Offline CLI enrollment (owner-device.mjs remember):
 * - refuses while DSH Desktop profile lock exists
 * - verifies a completed live Desktop job in live-desktop-jobs.sqlite
 * - never overwrites a differing or damaged existing grant (exclusive atomic commit)
 */
export function rememberDeviceFromJob(dir: string, options: EnrollFromJobOptions): {
  remembered: true
  allowSend: boolean
  changed: boolean
} {
  const { jobId, write, now = Date.now } = options
  if (!LIVE_JOB_ID_PATTERN.test(jobId) || typeof write !== 'boolean') throw maintenanceError('USAGE')
  const lockPath = options.lockPath ?? join(dir, '../../profiles/desktop/lock')
  if (existsSync(lockPath)) throw maintenanceError('DESKTOP_RUNNING')
  const dbPath = options.dbPath ?? join(dir, LIVE_JOBS_SQLITE)
  const sid = findConfirmedLiveJobSession(dbPath, jobId)
  const current = loadDevice(dir)
  if (current) {
    if (current.sessionId !== sid || current.write !== write) throw maintenanceError('FORGET_EXISTING_FIRST')
    return { remembered: true, allowSend: write, changed: false }
  }
  enrollDevice(dir, sid, write, now)
  return { remembered: true, allowSend: write, changed: true }
}

/** Offline CLI forget: clears even a damaged paired-device.v1.json. */
export function forgetDeviceCli(dir: string): { remembered: false } {
  clearDevice(dir)
  return { remembered: false }
}

/**
 * Prepare a fresh rotated Device record in memory after verifying `dir` is writable and contains no unreadable record.
 * Pair with `commitDeviceInHost` after the new listener is open so listener failure leaves any prior grant intact.
 */
export function prepareDeviceInHost(
  dir: string,
  options: { sessionId: string; write: boolean; now?: () => number },
): Device {
  assertDeviceDirWritable(dir)
  return createDeviceRecord(options.sessionId, options.write, options.now)
}

/** Atomically commit a prepared Device record to disk. */
export function commitDeviceInHost(
  dir: string,
  device: Device,
  options: { now?: () => number; onStage?: SaveDeviceOptions['onStage'] } = {},
): Device {
  return writeDeviceRecord(dir, device, {
    replace: true,
    now: options.now,
    onStage: options.onStage,
  })
}

/**
 * Live DSH host remember / change-permission / switch-session:
 * atomically writes a fresh rotated Device record (with rememberedAt) using the same storage core.
 */
export function rememberDeviceInHost(
  dir: string,
  options: { sessionId: string; write: boolean; now?: () => number; onStage?: SaveDeviceOptions['onStage'] },
): Device {
  return saveDevice(dir, options.sessionId, options.write, {
    replace: true,
    now: options.now,
    onStage: options.onStage,
  })
}

/** Live DSH host revocation: CAS-removes `grant` when supplied, otherwise clears the stored record. */
export function forgetDeviceInHost(dir: string, grant?: Device): void {
  if (grant) forgetDevice(dir, grant)
  else clearDevice(dir)
}

/** Default fixed connector directory (`connector/current`) for T3 MCP configuration snippets. */
export function defaultConnectorCurrentDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32' && !env.DSH_HOME?.trim()) {
    const base = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    return join(base, 'DSH-Bridge', 'connector', 'current')
  }
  return join(defaultDshHome(env), 'connector', 'current')
}

/** Read an explicitly recorded connector directory from `<deviceDir>/connector-dir.json` (plain file only). */
function readRecordedConnectorDir(deviceDir: string): string | undefined {
  try {
    if (lstatSync(deviceDir).isSymbolicLink()) return undefined
    const metaPath = join(deviceDir, CONNECTOR_META_FILE)
    const st = lstatSync(metaPath)
    if (!st.isFile() || st.nlink !== 1) return undefined
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as { connectorDir?: unknown; dir?: unknown } | null
    const raw = typeof parsed?.connectorDir === 'string' ? parsed.connectorDir : typeof parsed?.dir === 'string' ? parsed.dir : undefined
    const trimmed = raw?.trim()
    if (!trimmed || !isAbsolute(trimmed)) return undefined
    return isExistingFile(join(trimmed, CONNECTOR_ENTRY_FILE)) ? trimmed : undefined
  } catch {
    return undefined
  }
}

/** Find an existing installed connector directory (one that actually contains `dsh-bridge.mjs`). */
export function resolveExistingConnectorDir(options: {
  connectorDir?: string
  dshHome?: string
  deviceDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
} = {}): string | undefined {
  if (typeof options.connectorDir === 'string' && options.connectorDir.trim().length > 0) {
    return isExistingFile(join(options.connectorDir, CONNECTOR_ENTRY_FILE)) ? options.connectorDir : undefined
  }
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const dshHome = options.dshHome ?? (options.deviceDir ? resolveDshHomeFromDeviceDir(options.deviceDir, env) : defaultDshHome(env))
  const candidates: string[] = []
  const add = (dir: string | undefined) => {
    if (dir && !candidates.includes(dir)) candidates.push(dir)
  }
  if (options.deviceDir) add(readRecordedConnectorDir(options.deviceDir))
  if (typeof env.DSH_BRIDGE_CONNECTOR_DIR === 'string' && env.DSH_BRIDGE_CONNECTOR_DIR.trim()) {
    add(env.DSH_BRIDGE_CONNECTOR_DIR.trim())
  }
  add(join(dshHome, 'connector', 'current'))
  add(join(dshHome, 'connector'))
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    add(join(base, 'DSH-Bridge', 'connector', 'current'))
    // Legacy install location: only accepted when dsh-bridge.mjs actually exists on disk.
    add(join(base, 'DSH-Smart-Flash-Lab', 'connector', 'current'))
  }
  for (const dir of candidates) {
    if (isExistingFile(join(dir, CONNECTOR_ENTRY_FILE))) return dir
  }
  return undefined
}

const MISSING_CONNECTOR_GUIDANCE = [
  '未在本机找到已安装的连接器（dsh-bridge.mjs），请按实际情况任选一步：',
  '1. 已在 T3 配好 dsh-bridge：打开 T3 的 MCP 设置，在现有 dsh-bridge 的 args 末尾加上 "--remembered"，保存并重开 T3 会话即可。',
  '2. 还没安装连接器：按发行包里的 DEPLOY.md，用 --connector-dir 指定固定目录运行 deploy-desktop.mjs 安装，再把安装工具输出的配置加上 "--remembered" 粘贴到 T3。',
].join('\n')

/** Derive DSH_HOME from `<DSH_HOME>/state/harness-bridge` when possible. */
export function resolveDshHomeFromDeviceDir(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const parent = dirname(dir)
  if (basename(dir) === 'harness-bridge' && basename(parent) === 'state') {
    return dirname(parent)
  }
  return defaultDshHome(env)
}

export type RememberedT3Config = {
  connectorDir: string
  entry: string
  config: {
    mcpServers: {
      'dsh-bridge': {
        command: string
        args: string[]
        env: { DSH_HOME: string; ELECTRON_RUN_AS_NODE?: '1' }
      }
    }
  }
  snippet: string
}

export type RememberedNodeRuntime = {
  command: string
  runAsNode: boolean
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

/**
 * Resolve the Node runtime for the T3 MCP connector without hardcoding any install path:
 * 1. Explicit `nodePath` override (tests / custom installs).
 * 2. DSH's bundled Node derived from runtime directories:
 *    `<appDir>/resources/runtime/primary-runtime/dependencies/node/bin/node(.exe)` (or `<resourcesPath>/runtime/...`),
 *    matching `release/README.md`, `DEPLOY.md` and `deploy-desktop.mjs`.
 * 3. Inside Electron (`process.versions.electron` set) when bundled Node is absent:
 *    fall back to the host executable WITH `ELECTRON_RUN_AS_NODE=1` so T3 never launches a DSH GUI window.
 */
export function resolveRememberedNodeRuntime(options: {
  nodePath?: string
  execPath?: string
  resourcesPath?: string
  electronVersion?: string | null
  platform?: NodeJS.Platform
} = {}): RememberedNodeRuntime {
  if (typeof options.nodePath === 'string' && options.nodePath.length > 0) {
    return { command: options.nodePath, runAsNode: false }
  }
  const platform = options.platform ?? process.platform
  const execPath = options.execPath ?? process.execPath
  const resourcesPath = options.resourcesPath !== undefined
    ? options.resourcesPath
    : options.execPath !== undefined
      ? undefined
      : (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const electronVersion = options.electronVersion !== undefined
    ? (options.electronVersion ?? undefined)
    : process.versions?.electron
  const nodeBin = platform === 'win32' ? 'node.exe' : 'node'

  const candidates: string[] = []
  if (execPath) {
    candidates.push(join(dirname(execPath), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', nodeBin))
  }
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    const fromResources = join(resourcesPath, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', nodeBin)
    if (!candidates.includes(fromResources)) candidates.push(fromResources)
  }
  for (const candidate of candidates) {
    if (isExistingFile(candidate)) return { command: candidate, runAsNode: false }
  }

  const isElectron = typeof electronVersion === 'string' && electronVersion.length > 0
  return { command: execPath, runAsNode: isElectron }
}

/**
 * Build a ready-to-paste T3 MCP configuration pointing to an existing installed connector
 * with `--remembered`, or concise Chinese installation/setup guidance when no connector file
 * exists on disk. Never fabricates a non-existent path and never contains secrets.
 */
export function buildRememberedT3Config(options: {
  connectorDir?: string
  nodePath?: string
  dshHome?: string
  deviceDir?: string
  execPath?: string
  resourcesPath?: string
  electronVersion?: string | null
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
} = {}): RememberedT3Config {
  const envIn = options.env ?? process.env
  const resolvedDir = resolveExistingConnectorDir(options)
  const connectorDir = resolvedDir ?? ''
  const entry = resolvedDir ? join(resolvedDir, CONNECTOR_ENTRY_FILE) : ''
  const runtime = resolveRememberedNodeRuntime(options)
  const dshHome = options.dshHome ?? (options.deviceDir ? resolveDshHomeFromDeviceDir(options.deviceDir, envIn) : defaultDshHome(envIn))
  const env: { DSH_HOME: string; ELECTRON_RUN_AS_NODE?: '1' } = runtime.runAsNode
    ? { DSH_HOME: dshHome, ELECTRON_RUN_AS_NODE: '1' }
    : { DSH_HOME: dshHome }
  const config = {
    mcpServers: {
      'dsh-bridge': {
        command: runtime.command,
        args: [entry || '<本机 dsh-bridge.mjs 的实际路径>', '--remembered'],
        env,
      },
    },
  }
  return {
    connectorDir,
    entry,
    config,
    snippet: entry ? JSON.stringify(config, null, 2) : MISSING_CONNECTOR_GUIDANCE,
  }
}
