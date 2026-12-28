/**
 * Shared local-owner remembered-device maintenance module.
 * Used by BOTH scripts/owner-device.mjs (offline CLI) and src/desktop.ts (live DSH panel),
 * so eligibility verification, atomic persistence, revocation and T3 config generation
 * stay on one single implementation.
 */
import {existsSync, lstatSync, readFileSync, statSync} from 'node:fs'
import {createRequire} from 'node:module'
import {basename, dirname, isAbsolute, join} from 'node:path'
import type {DatabaseSync as DatabaseSyncType} from 'node:sqlite'
import {chooseConnector} from './connector-selection.ts'
import {stdioServer} from './client-config-gen.ts'
import {assertDeviceProfile, defaultDshHome} from './dsh-home.ts'
import {
  assertDeviceDirWritable, clearDevice, createDeviceRecord, deviceDirectory, deviceProfileNames, deviceRecordPath, enrollDevice, forgetDevice, hasUnreadableDeviceRecord, isAcpRecord, loadDevice, writeDeviceRecord,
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

export type DeviceRecordIssue = 'permissions' | 'link' | 'corrupt'

export type DeviceStatusResult = {
  remembered: boolean
  allowSend: boolean
  sessionId?: string
  rememberedAt?: number
  unreadable?: true
  issue?: DeviceRecordIssue
  hint?: string
}

const DEVICE_READONLY_NOTE = '本次只读诊断不会自动清除授权，文件仍保持原样。'

function diagnoseUnreadableDeviceRecord(dir: string, platform: NodeJS.Platform): { issue: DeviceRecordIssue; hint: string } {
  const recordPath = deviceRecordPath(dir)
  const next = '请核对文件状态，或运行 forget 清除后再重新 remember。'
  try {
    const dirStat = lstatSync(dir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        issue: 'link',
        hint: `旧授权目录结构异常（符号链接、目录联接或不是普通目录）：${dir}。${next}${DEVICE_READONLY_NOTE}`,
      }
    }
  } catch {
    return {
      issue: 'link',
      hint: `旧授权目录无法读取或结构异常：${dir}。${next}${DEVICE_READONLY_NOTE}`,
    }
  }
  let recordStat: ReturnType<typeof lstatSync>
  try {
    recordStat = lstatSync(recordPath)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        issue: 'corrupt',
        hint: `旧授权文件在读取时已不存在或发生变化：${recordPath}。请重新运行 status 复查；如确认无需保留，可运行 forget 清除后再重新 remember。${DEVICE_READONLY_NOTE}`,
      }
    }
    return {
      issue: 'link',
      hint: `旧授权文件无法读取或结构异常：${recordPath}。${next}${DEVICE_READONLY_NOTE}`,
    }
  }
  if (recordStat.isSymbolicLink() || !recordStat.isFile() || recordStat.nlink !== 1) {
    return {
      issue: 'link',
      hint: `旧授权文件结构异常（符号链接、目录联接、非普通文件或硬链接）：${recordPath}。${next}${DEVICE_READONLY_NOTE}`,
    }
  }
  if (platform !== 'win32' && (recordStat.mode & 0o077) !== 0) {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (currentUid !== undefined && recordStat.uid === currentUid) {
      return {
        issue: 'permissions',
        hint: `旧授权文件权限过宽（当前不是 0600）：${recordPath}。如确认该文件属于当前用户，可执行 chmod 600 "${recordPath}" 修复权限后重新运行 status 复查；也可运行 forget 清除后再重新 remember。${DEVICE_READONLY_NOTE}`,
      }
    }
    return {
      issue: 'link',
      hint: `旧授权文件归属或权限异常（不属于当前用户或结构异常）：${recordPath}。${next}${DEVICE_READONLY_NOTE}`,
    }
  }
  return {
    issue: 'corrupt',
    hint: `旧授权文件格式损坏（不是有效的 JSON 或字段不完整）：${recordPath}。文件仍保留、未自动清除；可先核对文件内容，或运行 forget 清除后再重新 remember。${DEVICE_READONLY_NOTE}`,
  }
}

/** Named maintenance never edits an ACP grant or an unsafe record. */
function desktopGrant(dir: string, profile?: string): Device | undefined {
  if (profile === undefined) return loadDevice(dir)
  assertDeviceProfile(profile)
  const device = loadDevice(dir, profile)
  if (!device && hasUnreadableDeviceRecord(dir, profile)) throw maintenanceError('DEVICE_MAINTENANCE_FAILED')
  return device
}

export function listDeviceProfiles(dir: string) {
  const profiles: Array<{profile: string; remembered: boolean; allowSend: boolean; unreadable?: true}> = []
  for (const profile of deviceProfileNames(dir)) {
    const device = loadDevice(dir, profile)
    if (device) profiles.push({ profile, remembered: true, allowSend: device.write })
    else if (hasUnreadableDeviceRecord(dir, profile) && !isAcpRecord(dir, profile)) profiles.push({ profile, remembered: false, allowSend: false, unreadable: true })
  }
  return profiles
}

/** Read current device grant status without exposing device.id or key. */
export function readDeviceStatus(dir = deviceDirectory(), platform: NodeJS.Platform = process.platform, profile?: string): DeviceStatusResult {
  const current = desktopGrant(dir, profile)
  if (!current) {
    if (profile === undefined && hasUnreadableDeviceRecord(dir)) {
      const diagnosis = diagnoseUnreadableDeviceRecord(dir, platform)
      return { remembered: false, allowSend: false, unreadable: true, issue: diagnosis.issue, hint: diagnosis.hint }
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
  profile?: string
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
  const { jobId, write, profile, now = Date.now } = options
  if (!LIVE_JOB_ID_PATTERN.test(jobId) || typeof write !== 'boolean') throw maintenanceError('USAGE')
  if (profile !== undefined) {
    assertDeviceProfile(profile)
    assertDeviceDirWritable(dir, profile)
  }
  const lockPath = options.lockPath ?? join(dir, '../../profiles/desktop/lock')
  if (existsSync(lockPath)) throw maintenanceError('DESKTOP_RUNNING')
  const dbPath = options.dbPath ?? join(dir, LIVE_JOBS_SQLITE)
  const sid = findConfirmedLiveJobSession(dbPath, jobId)
  const current = desktopGrant(dir, profile)
  if (current) {
    if (current.sessionId !== sid || current.write !== write) throw maintenanceError('FORGET_EXISTING_FIRST')
    return { remembered: true, allowSend: write, changed: false }
  }
  enrollDevice(dir, sid, write, now, profile)
  return { remembered: true, allowSend: write, changed: true }
}

/** Named forget uses compare-and-delete for valid grants, guarded cleanup for damaged records. */
export function forgetDeviceCli(dir: string, profile?: string): { remembered: false } {
  if (profile === undefined) clearDevice(dir)
  else {
    assertDeviceProfile(profile)
    const device = loadDevice(dir, profile)
    if (!device) clearDevice(dir, profile, { damagedOnly: true })
    else if (!forgetDevice(dir, device, profile)) throw maintenanceError('DEVICE_MAINTENANCE_FAILED')
  }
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

/** Live DSH host revocation: CAS-removes `grant` when supplied, otherwise clears the stored record. */
export function forgetDeviceInHost(dir: string, grant?: Device): void {
  if (grant) forgetDevice(dir, grant)
  else clearDevice(dir)
}

/** Read the installer's directory record only. Callers check the entry before using it. */
export function readRecordedConnectorDir(deviceDir: string): string | undefined {
  try {
    if (lstatSync(dirname(deviceDir)).isSymbolicLink() || lstatSync(deviceDir).isSymbolicLink()) return undefined
    const metaPath = join(deviceDir, CONNECTOR_META_FILE)
    const st = lstatSync(metaPath)
    if (!st.isFile() || st.nlink !== 1 || st.size > 16 * 1024) return undefined
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as { connectorDir?: unknown; dir?: unknown } | null
    const raw = typeof parsed?.connectorDir === 'string' ? parsed.connectorDir : typeof parsed?.dir === 'string' ? parsed.dir : undefined
    const trimmed = raw?.trim()
    if (!trimmed || !isAbsolute(trimmed)) return undefined
    return trimmed
  } catch {
    return undefined
  }
}

type ConnectorOptions = {
  connectorDir?: string
  dshHome?: string
  deviceDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  pluginVersion?: string
}

export function selectInstalledConnector(options: ConnectorOptions = {}) {
  const dir = options.connectorDir
  if (dir?.trim()) {
    const entry = join(dir, CONNECTOR_ENTRY_FILE)
    return isExistingFile(entry) ? { dir, entry, fallback: false, tooOld: false } : undefined
  }
  const env = options.env ?? process.env
  const home = options.dshHome ?? (options.deviceDir ? resolveDshHomeFromDeviceDir(options.deviceDir, env) : defaultDshHome(env))
  const record = options.deviceDir ? readRecordedConnectorDir(options.deviceDir) : undefined
  return chooseConnector(home, record, env, options.platform ?? process.platform, options.pluginVersion)
}

export function resolveExistingConnectorDir(options: ConnectorOptions = {}): string | undefined {
  return selectInstalledConnector(options)?.dir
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
  pluginVersion?: string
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
  const config = {
    mcpServers: {
      'dsh-bridge': stdioServer(runtime, entry || '<本机 dsh-bridge.mjs 的实际路径>', ['--remembered'], dshHome),
    },
  }
  return {
    connectorDir,
    entry,
    config,
    snippet: entry ? JSON.stringify(config, null, 2) : MISSING_CONNECTOR_GUIDANCE,
  }
}
