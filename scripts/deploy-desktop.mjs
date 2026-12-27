#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'

const runtimeRange = '^0.3.0-rc.2 || ^0.4.0-rc.1'
const priorRuntimeVersion = '0.3.0-rc.2'
const runtimeVersionLabel = '0.3.0-rc.2 / 0.4.0-rc.1 起'
const desktopExe = 'DeepSeek Harness.exe'
const SUPPORTED_PLATFORMS = new Set(['win32', 'darwin', 'linux'])
const desktopHost = '@deepseek-ai/dsh-desktop-host'
const plugins = ['@personal/dsh-smart-flash', '@personal/harness-bridge'] // rc.2 lab install order
const packageFiles = ['LICENSE', 'README.md', 'cordis.patch.yml', 'lib/client.js', 'lib/index.js', 'package.json']
const connectorFiles = ['dsh-bridge.mjs', 'desktop-session.mjs', 'doctor.mjs', 'owner-device.mjs']
const connectorTempPrefix = '.dsh-connector-tmp-'
const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
const upgradePrefix = 'dsh-desktop-upgrade-'
const baselineFile = 'upgrade-baseline.json'
const installedFile = 'upgrade-installed.json'
const failureFile = 'upgrade-failure.json'
const rollbackFailureFile = 'rollback-failure.json'
// Present until an install attempt is verified; proves the native write may have been cut off.
const pendingFile = 'upgrade-pending.json'
const stagingPrefix = '.dsh-desktop-staging-'
const versionPattern = /^(?:0\.[2-9]|[1-9]\d*\.(?:0|[1-9]\d*))\.(?:0|[1-9]\d*)$/
const independentFlashVersionPattern = /^(?:0\.(?:[2-9]|[1-9]\d+)|[1-9]\d*\.(?:0|[1-9]\d*))\.(?:0|[1-9]\d*)$/
const validInstalledPluginVersion = (name, v) => typeof v === 'string'
  && (name === plugins[0] ? independentFlashVersionPattern.test(v) : versionPattern.test(v))
// Two semver matches in release order: order by major, minor, then patch.
const releaseOrder = (a, b) => {
  const [aM, am, ap] = a.split('.').map(n => BigInt(n)), [bM, bm, bp] = b.split('.').map(n => BigInt(n))
  if (aM !== bM) return aM < bM ? -1 : 1
  if (am !== bm) return am < bm ? -1 : 1
  return ap < bp ? -1 : ap > bp ? 1 : 0
}
const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'latin1')
const FUSE_NAMES = [
  'RunAsNode', 'EnableCookieEncryption', 'EnableNodeOptionsEnvironmentVariable', 'EnableNodeCliInspectArguments',
  'EnableEmbeddedAsarIntegrityValidation', 'OnlyLoadAppFromAsar', 'LoadBrowserProcessSpecificV8Snapshot',
  'GrantFileProtocolExtraPrivileges', 'WasmTrapHandlers',
]
const namePattern = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v)
// release-live injects this only into the portable copy. The source CLI stays version-agnostic.
const releaseVersion = typeof __HB_DEPLOY_VERSION__ === 'undefined' ? undefined : __HB_DEPLOY_VERSION__
const usage = `DSH Desktop ${runtimeVersionLabel} · 双插件离线维护（Node 24）${releaseVersion ? ` · 发行 ${releaseVersion}` : ''}

node ${releaseVersion ? './deploy-desktop.mjs' : 'harness-bridge/scripts/deploy-desktop.mjs'} [preflight|install|rollback]
  --app-dir <DSH 程序目录（macOS 支持 .app 或 .app/Contents）> --dsh-home <已有的 DSH_HOME>
  ${releaseVersion ? `[--version ${releaseVersion}] [--package-dir <候选包目录>]` : '--version <目标版本> --package-dir <候选包目录>'}
  [--previous-version <已确认的上一版> --recovery-dir <上一版的双包目录>]
  [--backup-dir <独立备份目录，--apply 时不存在会自动创建>] [--offline-local-data <含 pnpm-cache 的隔离目录>]
  [--connector-dir <固定连接器目录>] [--apply]
  [--upgrade-backup <安装报告中的原升级前备份目录，仅 rollback>]

${releaseVersion ? `默认从本脚本所在目录安装 ${releaseVersion}；用法见同目录 DEPLOY.md。\n` : ''}DSH 空闲时从「应用 → 退出」正常退出（只关窗口可能只是缩到托盘或后台驻留，需从托盘/菜单栏选「退出 DeepSeek Harness」）。
首次安装（两款插件均未声明、未启用、未安装）及对应回退可省略 --previous-version 和 --recovery-dir；
首次安装的 rollback 会移除这两款插件并恢复原清单。
先运行只读 preflight，再用 install --apply。回退先运行只读 rollback，再用 rollback --apply；
rollback 核对旧双包（升级时）和原升级前基线，不要求候选版 tgz 或 --package-dir。
沿用升级时的 --backup-dir，或用 --upgrade-backup 指明报告中的原升级前备份。
离线回退缺包时，只补离线存储或缓存；保持桌面退出，用同一原备份重新预检。
--apply 仍需 --backup-dir。工具备份包清单及锁文件，不还原会话、状态库或设备授权。
推荐同时指定 --connector-dir <固定目录>：成功时会自动同步同版 4 个连接器文件并打印 T3 配置，以后换版不用再改 T3 路径。
保留两个版本的 tgz、原 DSH_HOME 和授权。切换同版 T3 连接器后重开 DSH，按原任务号复核。`

class DeployError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function fail(code, message) { throw new DeployError(code, message) }

function assertSupportedPlatform(platform) {
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    fail('PLATFORM', `当前平台（${platform}）不受支持；deploy-desktop.mjs 仅支持 Windows（win32）、macOS（darwin）与 Linux（linux）。`)
  }
}

export function normalizePathForCompare(p, platform = process.platform) {
  const resolved = resolve(p)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function pathContains(outer, inner, platform = process.platform) {
  const normOuter = normalizePathForCompare(outer, platform)
  const normInner = normalizePathForCompare(inner, platform)
  const rel = relative(normOuter, normInner)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../'))
}

// mkdtemp cannot create under a path past MAX_PATH on Windows; mkdir can.
function mkdtempSync(prefix) {
  for (let attempt = 0; ; attempt++) {
    const dir = prefix + randomBytes(6).toString('hex')
    try { mkdirSync(dir); return dir } catch (e) { if (e.code !== 'EEXIST' || attempt > 8) throw e }
  }
}

const systemFaults = {
  ENOSPC: '磁盘空间不足', EDQUOT: '磁盘配额已满', EBUSY: '文件被其他程序占用', EPERM: '没有写入权限或文件被占用',
  EACCES: '没有写入权限', EROFS: '目标磁盘只读', EMFILE: '打开的文件过多', ENAMETOOLONG: '路径过长',
}

function optionsFrom(argv) {
  if (!argv.length) return { help: true }
  const paths = ['app-dir', 'dsh-home', 'package-dir', 'recovery-dir', 'backup-dir', 'offline-local-data', 'upgrade-backup', 'connector-dir']
  const { values, positionals, tokens } = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
    ...Object.fromEntries([...paths, 'version', 'previous-version'].map(key => [key, { type: 'string' }])),
    apply: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return { help: true }
  const names = tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (new Set(names).size !== names.length) fail('ARGS', '同一个选项只能指定一次。')
  const [mode = 'preflight'] = positionals
  if (positionals.length > 1 || !['preflight', 'install', 'rollback'].includes(mode) || mode === 'preflight' && values.apply) {
    fail('ARGS', '只接受 preflight、install 或 rollback；--apply 仅用于 install、rollback。')
  }
  const action = mode === 'rollback' ? 'rollback' : 'install'
  if (action !== 'rollback' && values['upgrade-backup'] !== undefined) fail('ARGS', '--upgrade-backup 只用于 rollback。')
  const version = values.version ?? releaseVersion
  const hasPrevious = values['previous-version'] !== undefined || values['recovery-dir'] !== undefined
  const previousVersion = hasPrevious ? values['previous-version'] : null
  if (releaseVersion && version !== releaseVersion) fail('VERSION', `此部署工具随 ${releaseVersion} 发行，请使用目标版本的部署工具。`)
  if (!versionPattern.test(version)) {
    fail('VERSION', releaseVersion ? `此部署工具随 ${releaseVersion} 发行，请使用目标版本的部署工具。`
      : '须显式指定正式 --version（0.2.x–0.9.x 或 1+.x.y）。')
  }
  if (hasPrevious) {
    if (values['previous-version'] === undefined) fail('ARGS', '指定 --recovery-dir 时须同时指定 --previous-version；首次安装及其回退请两者都不指定。')
    if (!versionPattern.test(previousVersion) || releaseOrder(previousVersion, version) >= 0) {
      fail('VERSION', releaseVersion ? `--previous-version 必须是早于 ${releaseVersion} 的已确认发行。`
        : '须显式指定正式 --version（0.2.x–0.9.x 或 1+.x.y） 和更早、已确认的 --previous-version。')
    }
  }
  const pathArg = (key, required) => {
    if (!values[key]?.trim()) {
      if (required) fail('ARGS', `缺少 --${key}。`)
      return undefined
    }
    return localPath(resolve(values[key]), `--${key}`)
  }
  return { action, apply: values.apply === true, version, previousVersion,
    cacheHome: pathArg('offline-local-data', false),
    appDir: pathArg('app-dir', true), home: pathArg('dsh-home', true),
    packageDir: pathArg('package-dir', action === 'install' && !releaseVersion)
      ?? (action === 'install' && releaseVersion ? fileURLToPath(new URL('.', import.meta.url)) : undefined),
    recoveryDir: pathArg('recovery-dir', hasPrevious),
    upgradeBackup: pathArg('upgrade-backup', values['upgrade-backup'] !== undefined),
    backupDir: pathArg('backup-dir', values.apply === true),
    connectorDir: pathArg('connector-dir', false) }
}

function localPath(path, label) {
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(path)) fail('LOCAL_PATH', `${label} 需要本机盘符路径。`)
  return path
}

function existing(path, kind, label) {
  let canonical
  try { canonical = localPath(realpathSync(path), label) }
  catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') fail('PATH_MISSING', `找不到${label}：${path}。请核对路径后重新预检。`); throw e }
  const stat = statSync(canonical)
  if (!(kind === 'file' ? stat.isFile() : stat.isDirectory())) fail('PATH_TYPE', `${label} 不是${kind === 'file' ? '文件' : '目录'}。`)
  return canonical
}

function exists(path) {
  try { lstatSync(path); return true } catch (e) { if (e.code === 'ENOENT') return false; throw e }
}

function readJson(path, label, optional = false) {
  let text
  try { text = readFileSync(path, 'utf8') } catch (e) { if (optional && e.code === 'ENOENT') return undefined; throw e }
  return parseJson(text, label)
}

function parseJson(text, label) {
  try { return JSON.parse(text.replace(/^\ufeff/, '')) } catch { fail('JSON', `${label} 格式无效。`) }
}

function parseSemver(v) {
  if (typeof v !== 'string') return null
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+.*)?$/.exec(v.trim())
  if (!m) return null
  return {
    major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').map(p => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  }
}

function cmpSemver(a, b) {
  for (const k of ['major', 'minor', 'patch']) if (a[k] !== b[k]) return a[k] - b[k]
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}

/** Matches semver.satisfies(version, range, { includePrerelease: true }) as used by DSH dsh-app-boot. */
function satisfiesDshRange(version, range) {
  const v = parseSemver(version)
  if (!v || typeof range !== 'string' || !range.trim()) return false
  return range.split('||').some(branch => {
    const tokens = branch.trim().split(/\s+/).filter(Boolean)
    if (!tokens.length) return false
    return tokens.every(tok => {
      if (tok.startsWith('^')) {
        const lo = parseSemver(tok.slice(1))
        if (!lo) return false
        const hi = lo.major > 0
          ? { major: lo.major + 1, minor: 0, patch: 0, pre: [0] }
          : lo.minor > 0
            ? { major: 0, minor: lo.minor + 1, patch: 0, pre: [0] }
            : { major: 0, minor: 0, patch: lo.patch + 1, pre: [0] }
        return cmpSemver(v, lo) >= 0 && cmpSemver(v, hi) < 0
      }
      if (tok.startsWith('~')) {
        const lo = parseSemver(tok.slice(1))
        if (!lo) return false
        return cmpSemver(v, lo) >= 0 && cmpSemver(v, { major: lo.major, minor: lo.minor + 1, patch: 0, pre: [0] }) < 0
      }
      for (const [op, fn] of [['>=', d => d >= 0], ['<=', d => d <= 0], ['>', d => d > 0], ['<', d => d < 0]]) {
        if (tok.startsWith(op)) {
          const target = parseSemver(tok.slice(op.length))
          return target !== null && fn(cmpSemver(v, target))
        }
      }
      const target = parseSemver(tok.replace(/^=/, ''))
      return target !== null && cmpSemver(v, target) === 0
    })
  })
}

/** Read-only Electron ASAR header parser (zero external deps, reads only requested byte ranges). */
function openAsar(asarPath) {
  const fd = openSync(asarPath, 'r')
  let header, baseOffset
  try {
    const prefix = Buffer.alloc(16)
    if (readSync(fd, prefix, 0, 16, 0) !== 16) fail('JSON', 'DSH app.asar 头信息不完整。')
    const payload1 = prefix.readUInt32LE(4)
    const strLen = prefix.readUInt32LE(12)
    if (strLen === 0 || strLen > 64 * 1024 * 1024 || payload1 < strLen) fail('JSON', 'DSH app.asar 头大小异常。')
    const headerBuf = Buffer.alloc(strLen)
    if (readSync(fd, headerBuf, 0, strLen, 16) !== strLen) fail('JSON', '无法读取 DSH app.asar 头。')
    header = parseJson(headerBuf.toString('utf8'), 'DSH app.asar 索引')
    baseOffset = 8 + payload1
  } finally {
    closeSync(fd)
  }
  const lookup = relPath => {
    let node = header
    for (const part of relPath.split('/').filter(Boolean)) {
      if (!isRecord(node?.files) || !Object.hasOwn(node.files, part)) return undefined
      node = node.files[part]
    }
    return node
  }
  const has = relPath => {
    const entry = lookup(relPath)
    return isRecord(entry) && typeof entry.size === 'number' && !entry.files
  }
  const readJsonEntry = (relPath, label, optional = false) => {
    const entry = lookup(relPath)
    if (!isRecord(entry) || typeof entry.size !== 'number' || entry.unpacked) {
      if (optional) return undefined
      fail('PATH_MISSING', `在 app.asar 中找不到${label}：${relPath}。请核对 DSH 程序目录后重新预检。`)
    }
    const buf = Buffer.alloc(entry.size)
    const fileFd = openSync(asarPath, 'r')
    try {
      if (entry.size > 0 && readSync(fileFd, buf, 0, entry.size, baseOffset + Number(entry.offset)) !== entry.size) {
        fail('JSON', `无法从 app.asar 读取${label}。`)
      }
    } finally {
      closeSync(fileFd)
    }
    return parseJson(buf.toString('utf8'), label)
  }
  return { has, readJson: readJsonEntry }
}

/** Read Electron's fuse wire from the binary without running it; null when absent. */
export function readElectronFuses(exe) {
  const fd = openSync(exe, 'r')
  try {
    const size = fstatSync(fd).size
    const chunk = 8 << 20
    let at = -1
    let carry = Buffer.alloc(0)
    for (let off = 0; off < size && at < 0; off += chunk) {
      const len = Math.min(chunk, size - off)
      const buf = Buffer.allocUnsafe(len)
      const got = readSync(fd, buf, 0, len, off)
      if (got <= 0) break
      const slice = got === len ? buf : buf.subarray(0, got)
      const win = carry.length ? Buffer.concat([carry, slice]) : slice
      const idx = win.indexOf(FUSE_SENTINEL)
      if (idx >= 0) {
        at = off - carry.length + idx
        break
      }
      carry = win.subarray(Math.max(0, win.length - FUSE_SENTINEL.length))
    }
    if (at < 0) return null
    const h = Buffer.alloc(64)
    const headerBytes = readSync(fd, h, 0, 64, at + FUSE_SENTINEL.length)
    if (headerBytes < 2) return null
    const count = Math.min(h[1], headerBytes - 2, 62)
    const fuses = {}
    for (let k = 0; k < count; k++) fuses[FUSE_NAMES[k] ?? `fuse${k}`] = String.fromCharCode(h[2 + k])
    return { wire: h[0], fuses }
  } finally {
    closeSync(fd)
  }
}

function resolveWindowsLayout(appDir) {
  const exePath = existing(join(appDir, desktopExe), 'file', desktopExe)
  const resourcesDir = join(appDir, 'resources')
  const runtime = join(resourcesDir, 'runtime', 'primary-runtime', 'dependencies')
  const nodePath = existing(join(runtime, 'node', 'bin', 'node.exe'), 'file', 'DSH 随附 Node')
  existing(join(runtime, 'pnpm', 'bin', 'pnpm.mjs'), 'file', 'DSH 随附 pnpm')
  return {
    exePath,
    exeLabel: desktopExe,
    resourcesDir,
    nodePath,
    fuseCandidates: [exePath],
    protectedDirs: [appDir],
    resourcesHint: 'resources\\app.asar 或 resources\\app',
  }
}

function resolveAppLayout(appDir, platform = process.platform, { allowWinFixtureFallback = false } = {}) {
  assertSupportedPlatform(platform)
  if (platform === 'win32') return resolveWindowsLayout(appDir)
  if (platform === 'darwin') {
    const hasContents = exists(join(appDir, 'Contents'))
    const directContents = !hasContents && (basename(appDir) === 'Contents' || exists(join(appDir, 'MacOS')) || exists(join(appDir, 'Resources')))
    const contentsDir = directContents ? appDir : join(appDir, 'Contents')
    const exePath = existing(join(contentsDir, 'MacOS', 'DeepSeek Harness'), 'file', 'Contents/MacOS/DeepSeek Harness')
    const resourcesDir = join(contentsDir, 'Resources')
    const runtime = join(resourcesDir, 'runtime', 'primary-runtime', 'dependencies')
    const nodePath = existing(join(runtime, 'node', 'bin', 'node'), 'file', 'DSH 随附 Node')
    existing(join(runtime, 'pnpm', 'bin', 'pnpm.mjs'), 'file', 'DSH 随附 pnpm')
    const fuseCandidates = [exePath]
    const seenFuse = new Set([exePath])
    for (const fwRel of [
      join('Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework'),
      join('Frameworks', 'Electron Framework.framework', 'Electron Framework'),
    ]) {
      const fwPath = join(contentsDir, fwRel)
      if (!exists(fwPath)) continue
      try {
        const canonicalFw = existing(fwPath, 'file', 'Electron Framework')
        if (!seenFuse.has(canonicalFw)) {
          seenFuse.add(canonicalFw)
          fuseCandidates.push(canonicalFw)
        }
      } catch { /* ignore broken framework symlink when exe itself carries fuses */ }
    }
    const protectedDirs = [appDir]
    if (directContents && basename(appDir) === 'Contents') {
      const bundleDir = dirname(appDir)
      if (bundleDir !== appDir && bundleDir.endsWith('.app')) protectedDirs.push(bundleDir)
    }
    return {
      exePath,
      exeLabel: 'Contents/MacOS/DeepSeek Harness',
      resourcesDir,
      nodePath,
      fuseCandidates,
      protectedDirs,
      resourcesHint: 'Contents/Resources/app.asar 或 Contents/Resources/app',
    }
  }
  const linuxExeName = ['deepseek-harness', 'DeepSeek Harness'].find(name => exists(join(appDir, name)))
  if (!linuxExeName) {
    if (allowWinFixtureFallback && exists(join(appDir, desktopExe))) return resolveWindowsLayout(appDir)
    fail('PATH_MISSING', `找不到 DeepSeek Harness 可执行文件（deepseek-harness 或 DeepSeek Harness）：${appDir}。请核对路径后重新预检。`)
  }
  const exePath = existing(join(appDir, linuxExeName), 'file', linuxExeName)
  const resourcesDir = join(appDir, 'resources')
  const runtime = join(resourcesDir, 'runtime', 'primary-runtime', 'dependencies')
  const nodePath = existing(join(runtime, 'node', 'bin', 'node'), 'file', 'DSH 随附 Node')
  existing(join(runtime, 'pnpm', 'bin', 'pnpm.mjs'), 'file', 'DSH 随附 pnpm')
  return {
    exePath,
    exeLabel: linuxExeName,
    resourcesDir,
    nodePath,
    fuseCandidates: [exePath],
    protectedDirs: [appDir],
    resourcesHint: 'resources/app.asar 或 resources/app',
  }
}

function readRuntime(appDir, { requireFuse = true, platform = process.platform, allowWinFixtureFallback = false } = {}) {
  const { exePath, exeLabel, resourcesDir, nodePath, fuseCandidates, protectedDirs, resourcesHint } = resolveAppLayout(
    appDir,
    platform,
    { allowWinFixtureFallback },
  )
  const unpackedModules = join(resourcesDir, 'app', 'dsh', 'node_modules')
  const unpackedHost = join(unpackedModules, desktopHost)
  const asarFile = join(resourcesDir, 'app.asar')
  let identity, cli, runner, runnerEnv, readNativeManifest
  if (exists(join(unpackedHost, 'package.json'))) {
    identity = readJson(join(unpackedHost, 'package.json'), 'DSH 桌面宿主清单')
    cli = existing(join(unpackedHost, 'lib', 'cli.js'), 'file', '原生插件 CLI')
    runner = nodePath
    runnerEnv = {}
    readNativeManifest = name => readJson(join(unpackedModules, name, 'package.json'), `随附 bundle ${name}`, true)
  } else if (exists(asarFile)) {
    const asar = openAsar(existing(asarFile, 'file', 'DSH 应用包 app.asar'))
    identity = asar.readJson(`dsh/node_modules/${desktopHost}/package.json`, 'DSH 桌面宿主清单')
    if (!asar.has(`dsh/node_modules/${desktopHost}/lib/cli.js`)) {
      fail('PATH_MISSING', '在 app.asar 中找不到原生插件 CLI；请核对 DSH 程序目录。')
    }
    let wire = null
    for (const candidate of fuseCandidates) {
      wire = readElectronFuses(candidate)
      if (wire) break
    }
    if (wire && wire.fuses.RunAsNode !== '1') {
      fail('RUN_AS_NODE_DISABLED', `${exeLabel} 的 Electron RunAsNode 熔丝未开启，以 Node 模式调用会误拉起 DSH 桌面窗口，已拒绝执行。`)
    }
    if (!wire && requireFuse) {
      fail('RUN_AS_NODE_DISABLED', `无法在 ${exeLabel} 中校验 Electron RunAsNode 熔丝（未找到熔丝区），已拒绝执行以避免误拉起桌面窗口；请核对 --app-dir 是否指向真实的 DSH Desktop 程序目录。`)
    }
    cli = join(asarFile, 'dsh', 'node_modules', desktopHost, 'lib', 'cli.js')
    runner = exePath
    runnerEnv = { ELECTRON_RUN_AS_NODE: '1' }
    readNativeManifest = name => asar.readJson(`dsh/node_modules/${name}/package.json`, `随附 bundle ${name}`, true)
  } else {
    fail('PATH_MISSING', `找不到 DSH 应用资源（${resourcesHint}）：${appDir}。请核对路径后重新预检。`)
  }
  if (identity?.name !== desktopHost || !satisfiesDshRange(identity.version, runtimeRange)) {
    fail('HOST_VERSION', `所选程序目录必须是 DSH Desktop ${runtimeRange}（检测到 ${identity?.version ?? '未知'}）。`)
  }
  return { version: identity.version, node: nodePath, runner, runnerEnv, cli, readNativeManifest, protectedDirs }
}

function systemEnv() {
  const keys = ['SystemRoot', 'windir', 'ComSpec', 'ProgramFiles', 'ProgramData', 'OS', 'NUMBER_OF_PROCESSORS', 'PATHEXT', 'PROCESSOR_ARCHITECTURE']
  return Object.fromEntries(keys.flatMap(key => process.env[key] ? [[key, process.env[key]]] : []))
}

function windowsSystem32() {
  const root = process.env.SystemRoot ?? process.env.windir
  if (!root) fail('WINDOWS', '无法定位 Windows System32。')
  return join(root, 'System32')
}

const POSIX_DSH_COMM_RE = /^(?:deepseek-harnes(?:s)?|DeepSeek Harnes(?:s)?(?: Helper(?: \([^)]+\))?)?)(?:\s+(.*)|\s*)$/
const POSIX_DSH_REPEATED_PATH_RE = /^(\/[^\n]+?\/(?:deepseek-harness|DeepSeek Harness(?: Helper(?: \([^)]+\))?)?))\s+\1(?:\s|$)/
const POSIX_DSH_SOLO_PATH_RE = /^\/(?:(?!\s\/)[^\n])*\/(?:deepseek-harness|DeepSeek Harness(?: Helper(?: \([^)]+\))?)?)$/
const POSIX_NON_PATH_COMM_LINE_RE = /^([^\s/]+)\s+(.+)$/
const POSIX_ARGV0_EXACT_DSH_RE = /^(?:(?:\/\S*\/)?deepseek-harness|DeepSeek Harness(?: Helper(?: \([^)]+\))?)?|\/(?:(?!\s[./-])[^\n])*?\.app\/Contents\/(?:MacOS\/DeepSeek Harness|Frameworks\/DeepSeek Harness Helper(?: \([^)]+\))?\.app\/Contents\/MacOS\/DeepSeek Harness Helper(?: \([^)]+\))?))(?=\s|$)/

export function parsePosixDesktopPids(output, { selfPid = process.pid } = {}) {
  const pids = []
  const seen = new Set()
  for (const rawLine of String(output ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const m = /^(\d+)\s+(.+)$/.exec(line)
    if (!m) continue
    const pid = Number.parseInt(m[1], 10)
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === selfPid || seen.has(pid)) continue
    const rest = m[2]
    let matched = false
    const commMatch = POSIX_DSH_COMM_RE.exec(rest)
    if (commMatch) {
      const argsPart = (commMatch[1] ?? '').trim()
      // Guard against 15-char Linux comm truncation matching unrelated longer executables (e.g. deepseek-harness-extra).
      if (!argsPart) matched = true
      else matched = /(?:^|[\s/])(?:deepseek-harness|deepseek-harnes|DeepSeek Harness(?: Helper(?: \([^)]+\))?)?|DeepSeek Harnes)(?=\s|$)/.test(argsPart)
    } else if (rest.startsWith('/')) {
      matched = POSIX_DSH_REPEATED_PATH_RE.test(rest) || POSIX_DSH_SOLO_PATH_RE.test(rest)
    } else {
      // On Linux, Node/Electron may set /proc/<pid>/comm to e.g. "MainThread" while argv[0] still starts with the DSH binary.
      const nonPath = POSIX_NON_PATH_COMM_LINE_RE.exec(rest)
      if (nonPath) matched = POSIX_ARGV0_EXACT_DSH_RE.test(nonPath[2].trim())
    }
    if (matched) {
      seen.add(pid)
      pids.push(pid)
    }
  }
  return pids
}

export function desktopPids(platform = process.platform, { runPs } = {}) {
  assertSupportedPlatform(platform)
  if (platform === 'win32') {
    const script = `$ErrorActionPreference='Stop'; $ids=@(Get-Process | Where-Object ProcessName -eq 'DeepSeek Harness' | Select-Object -ExpandProperty Id); ConvertTo-Json -InputObject $ids -Compress`
    const ps = join(windowsSystem32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    try {
      const ids = JSON.parse(execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        env: systemEnv(), encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      }))
      if (Array.isArray(ids) && ids.every(id => Number.isSafeInteger(id) && id > 0)) return ids
    } catch { /* inability to inspect is not an idle result */ }
    fail('PROCESS_CHECK', '无法确认 DSH 进程状态；请检查 Windows PowerShell 进程查询。')
  }
  try {
    let output
    if (runPs) {
      output = runPs()
    } else {
      try {
        output = execFileSync('ps', ['-ww', '-eo', 'pid=,comm=,args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      } catch {
        output = execFileSync('ps', ['-eo', 'pid=,comm=,args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      }
    }
    return parsePosixDesktopPids(output)
  } catch {
    return { pids: [], degraded: true }
  }
}

function desktopRunningMessage(ids, platform) {
  const header = `DSH Desktop 仍在运行（${ids.length} 个进程，PID ${ids.join(', ')}）；未改动任何文件。`
  if (platform === 'win32') {
    return `${header}请在 DSH 里从「应用 → 退出」正常退出（只关窗口只是缩到托盘；如已缩到托盘，请从 Windows 托盘菜单选「退出 DeepSeek Harness」并确认）；刚退出时进程可能还在收尾，等十几秒再用同一命令重跑。`
  }
  if (platform === 'darwin') {
    return `${header}请在 DSH 里从「应用 → 退出」（或按 Cmd+Q / 从菜单栏退出 DeepSeek Harness）正常退出；刚退出时进程可能还在收尾，等十几秒再用同一命令重跑。`
  }
  return `${header}请在 DSH 里从「应用 → 退出」（只关窗口可能仍在托盘或后台驻留，请从托盘菜单选「退出 DeepSeek Harness」并确认）正常退出；刚退出时进程可能还在收尾，等十几秒再用同一命令重跑。`
}

function assertIdle(profile, inspectProcesses, platform = process.platform, notifyDegraded = () => {}) {
  const inspected = inspectProcesses()
  const ids = Array.isArray(inspected) ? inspected : (Array.isArray(inspected?.pids) ? inspected.pids : [])
  const degraded = !Array.isArray(inspected) && inspected?.degraded === true
  if (ids.length) fail('DESKTOP_RUNNING', desktopRunningMessage(ids, platform))
  // rc.2 uses a desktop lifetime lock, a separate native package writer lock and a pnpm run marker.
  for (const lock of ['lock', 'package.json.lock', join('.plugin-manager', 'run.json')]) {
    if (exists(join(profile, lock))) {
      const extra = degraded ? '（当前环境无法调用 ps 检查进程，已由锁文件拦截，DSH 可能仍在运行）' : ''
      fail('PROFILE_LOCK', `检测到 ${lock}${extra}；请等原生操作正常结束或先核实遗留占用。`)
    }
  }
  if (degraded) notifyDegraded()
}

function readPair(dir, version, label, hostVersion, { allowPriorHost = false, names = plugins } = {}) {
  const tar = process.platform === 'win32' ? join(windowsSystem32(), 'tar.exe') : 'tar'
  let priorHost = null
  const paths = names.map(name => {
    const filename = `${name.slice(1).replace('/', '-')}-${version}.tgz`
    const path = join(dir, filename)
    if (!exists(path)) fail('PACKAGE_MISSING', `${label}缺少 ${filename}。`)
    existing(path, 'file', filename)
    const read = (...args) => execFileSync(tar, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let hostMismatch = null
    try {
      const entries = read('-tf', path).trim().split(/\r?\n/).sort()
      const meta = JSON.parse(read('-xOf', path, 'package/package.json'))
      const valid = isDeepStrictEqual(entries, packageFiles.map(p => `package/${p}`)) && meta.name === name
        && meta.version === version && meta.main === 'lib/index.js' && meta.dsh?.bundle?.patch === './cordis.patch.yml'
      if (valid) {
        if (satisfiesDshRange(hostVersion, meta.engines?.dsh)) return path
        // Existing rc.2 users who updated DSH to rc.3 first still hold an rc.2-only recovery pair;
        // accept it during install so they are not locked out of upgrading to an rc.3-compatible release.
        if (allowPriorHost && satisfiesDshRange(priorRuntimeVersion, meta.engines?.dsh)) {
          priorHost ??= meta.engines.dsh
          return path
        }
        if (typeof meta.engines?.dsh === 'string' && meta.engines.dsh.trim()) hostMismatch = meta.engines.dsh.trim()
      }
    } catch { /* do not expose raw tar output or archive contents */ }
    if (hostMismatch) {
      fail('PACKAGE_INVALID', `${label} ${filename} 仅支持 DSH ${hostMismatch}，与当前 DSH ${hostVersion} 不兼容。`)
    }
    fail('PACKAGE_INVALID', `${label} ${filename} 无法读取或与正式包的名称、版本、宿主或文件清单不符。`)
  })
  return { paths, priorHost }
}

function readStore(profile, platform = process.platform) {
  const modules = join(profile, 'node_modules')
  // The rc.2 installation here writes JSON in .modules.yaml, including both absolute store paths.
  const metaPath = join(modules, '.modules.yaml')
  const metadata = readJson(metaPath, 'pnpm 安装元数据', true)
  if (metadata === undefined) {
    fail('PNPM_LAYOUT', `找不到 Desktop profile 的 pnpm 安装元数据（${metaPath}）。如果是全新安装的 DSH Desktop，请先打开 DSH 初始化一次插件环境后再重试，并核对 --dsh-home 是否指向当前使用的 DSH 数据目录。`)
  }
  const installed = join(modules, '.pnpm')
  if (![metadata?.virtualStoreDir, metadata?.storeDir].every(p => typeof p === 'string' && isAbsolute(p))
    || normalizePathForCompare(metadata.virtualStoreDir, platform) !== normalizePathForCompare(installed, platform)) {
    fail('PNPM_LAYOUT', 'pnpm virtualStoreDir 不属于当前 profile，或 storeDir 无效；请先准备可独立运行的 Desktop profile。')
  }
  existing(installed, 'directory', 'profile 的 pnpm 虚拟存储')
  existing(localPath(metadata.storeDir, 'pnpm 存储路径'), 'directory', '已有 pnpm 离线存储')
  return dirname(resolve(metadata.storeDir))
}

// These two files are the only profile metadata a repair may write. Keep exact bytes for comparison,
// including a lockfile's absence; a newer observed edit must not be folded into an old repair.
function readPackageFiles(dir) {
  const manifest = readFileSync(join(dir, 'package.json')).toString('base64')
  let lockfile = null
  try { lockfile = readFileSync(join(dir, 'pnpm-lock.yaml')).toString('base64') }
  catch (e) { if (e.code !== 'ENOENT') throw e }
  return { manifest, lockfile }
}

function parseManifest(files) {
  return parseJson(Buffer.from(files.manifest, 'base64').toString('utf8'), 'Desktop profile 清单')
}

function declarations(manifest) {
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles) || bundles.some(name => typeof name !== 'string' || !namePattern.test(name))
    || new Set(bundles).size !== bundles.length || !bundles.includes(desktopHost)) {
    fail('PROFILE', '所选目录不是已初始化、含原生宿主的 Desktop profile，或 bundle 清单有重名。')
  }
  const declared = Object.fromEntries(dependencyFields.map(field => {
    const group = manifest[field] ?? {}
    if (!isRecord(group) || Object.entries(group).some(([name, spec]) => !namePattern.test(name) || typeof spec !== 'string' || !spec)) {
      fail('PROFILE', `Desktop profile 的 ${field} 清单无效。`)
    }
    return [field, group]
  }))
  return { bundles, declared }
}

const otherDeclarations = declared => Object.fromEntries(dependencyFields.map(field => [field,
  Object.fromEntries(Object.entries(declared[field]).filter(([name]) => !plugins.includes(name)))]))
const otherBundles = bundles => bundles.filter(name => !plugins.includes(name))
const dependencyNames = declared => [...new Set(Object.values(declared).flatMap(group => Object.keys(group)))].sort()
const validIdentity = id => Array.isArray(id) && id.length === 2 && id.every(part => typeof part === 'string' && part.length > 0)

function readProfile(profile, readNativeManifest, original, { allowResidualBundles = false } = {}) {
  const files = readPackageFiles(profile)
  const manifest = parseManifest(files)
  const { bundles, declared } = declarations(manifest)
  const installedCache = new Map()
  const installed = name => {
    if (!installedCache.has(name)) installedCache.set(name, readJson(join(profile, 'node_modules', name, 'package.json'), `已装包 ${name}`, true))
    return installedCache.get(name)
  }
  const identity = (name, meta) => {
    if (meta === undefined) return null
    const id = [meta?.name, meta?.version]
    if (!validIdentity(id)) fail('PROFILE', `已解析包 ${name} 的清单缺有效名称或版本。`)
    return id
  }
  const unrelated = otherDeclarations(declared)
  const versions = Object.fromEntries(dependencyNames(unrelated).map(name => [name, identity(name, installed(name))]))
  const layer = name => {
    // DSH resolves bundled packages from the application before looking in profile node_modules.
    const meta = readNativeManifest(name) ?? installed(name)
    return [name, meta?.dsh?.bundle?.patch === undefined ? null : identity(name, meta)]
  }
  const layers = otherBundles(bundles).map(layer)
  // A deleted declaration otherwise hides changes to the orphaned package between failure and rollback.
  const omitted = {
    versions: Object.fromEntries(Object.keys(original?.versions ?? {}).filter(name => !Object.hasOwn(versions, name))
      .map(name => [name, identity(name, installed(name))])),
    layers: (original?.layers ?? []).map(([name]) => name).filter(name => !bundles.includes(name)).map(layer),
  }
  const targets = plugins.map(name => {
    const enabled = bundles.includes(name)
    const declaredHere = Object.hasOwn(declared.dependencies, name)
    const meta = installed(name)
    const dirExists = exists(join(profile, 'node_modules', name))
    const residualBundle = allowResidualBundles && enabled && !declaredHere && meta === undefined
    if (enabled !== declaredHere && !residualBundle || !enabled && (meta !== undefined || dirExists)
      || meta !== undefined && (meta?.name !== name || !validInstalledPluginVersion(name, meta.version))
      || dependencyFields.slice(1).some(field => Object.hasOwn(declared[field], name))) {
      fail('PLUGIN_CONFLICT', `${name} 与现有依赖、bundle 或安装记录冲突；请先恢复一致的 Desktop profile。`)
    }
    return { name, enabled, declared: declaredHere, version: meta?.version ?? null }
  })
  return { manifest, files, targets, omitted, preserved: { declared: unrelated, versions, layers } }
}

function assertAvailable({ declared, versions, layers }) {
  for (const [name, meta] of Object.entries(versions)) if (meta === null
    && (Object.hasOwn(declared.dependencies, name) || Object.hasOwn(declared.devDependencies, name))
    && !Object.hasOwn(declared.optionalDependencies, name)) {
    fail('DEPENDENCY_MISSING', `现有依赖 ${name} 未安装；请先恢复该 profile 的依赖。`)
  }
  const missing = layers.find(([, meta]) => meta === null)
  if (missing) fail('BUNDLE_MISSING', `现有 bundle ${missing[0]} 无法解析；请先恢复该 bundle。`)
}

function preservationDifference(before, after) {
  if (!isDeepStrictEqual(before.layers, after.layers)) {
    const changed = [...new Set([...before.layers, ...after.layers].map(([name]) => name))].filter(name =>
      !isDeepStrictEqual(before.layers.find(row => row[0] === name), after.layers.find(row => row[0] === name)))
    return `非目标 bundle 的启用状态、顺序或解析结果发生变化${changed.length ? `：${changed.join('、')}` : ''}。`
  }
  for (const field of dependencyFields) {
    const old = before.declared[field], now = after.declared[field]
    const changed = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter(name => old[name] !== now[name])
    if (changed.length) return `非目标依赖的 ${field} 声明发生变化：${changed.join('、')}。`
  }
  for (const [name, version] of Object.entries(before.versions)) {
    if (!isDeepStrictEqual(version, after.versions[name])) return `非目标依赖 ${name} 的可用状态或已装版本发生变化。`
  }
}

// Built under a prefix discovery ignores, then renamed whole: a cut-off copy can never become a baseline.
function backupProfile(files, backupRoot, prefix, receipts, step) {
  const staging = mkdtempSync(join(backupRoot, stagingPrefix))
  try {
    writeFileSync(join(staging, 'package.json'), Buffer.from(files.manifest, 'base64'))
    if (files.lockfile !== null) writeFileSync(join(staging, 'pnpm-lock.yaml'), Buffer.from(files.lockfile, 'base64'))
    for (const [file, value] of Object.entries(receipts)) { step(file); writeReceipt(staging, file, value) }
    step('publish')
    const backup = join(backupRoot, prefix + basename(staging).slice(stagingPrefix.length))
    renameSync(staging, backup)
    return backup
  } catch (e) {
    try { rmSync(staging, { recursive: true, force: true }) } catch { /* an orphaned staging copy is ignored */ }
    throw e
  }
}

const observation = ({ files, targets, omitted, preserved }) => ({ files, targets, omitted, preserved })
const sameScope = (scope, expected) => isDeepStrictEqual(scope, expected)
const writeReceipt = (dir, file, value) => writeFileSync(join(dir, file), JSON.stringify(value) + '\n', { flag: 'wx' })

function upgradeCandidates(root, scope) {
  const matches = [], unreadable = []
  for (const entry of root && exists(root) ? readdirSync(root, { withFileTypes: true }) : []) {
    if (!entry.isDirectory() || !entry.name.startsWith(upgradePrefix)) continue
    const dir = join(root, entry.name)
    try {
      const record = readJson(join(dir, baselineFile), '升级前基线')
      if (!isRecord(record?.scope)) unreadable.push(dir)
      else if (record.spent === true) continue
      else if (sameScope(record.scope, scope)) matches.push(dir)
    } catch { unreadable.push(dir) }
  }
  return { matches, unreadable }
}

function loadUpgrade(dir, scope) {
  try {
    const record = readJson(join(dir, baselineFile), '升级前基线')
    if (record?.schema !== 1) throw Error('升级前基线格式不完整。')
    if (!sameScope(record.scope, scope)) fail('UPGRADE_BACKUP_SCOPE', '该备份不属于当前 Desktop profile 和版本对。')
    const { preserved, files } = record.original ?? {}
    if (!isDeepStrictEqual(files, readPackageFiles(dir))) throw Error('package.json 或 pnpm-lock.yaml 缺失或与升级前记录不一致。')
    const manifest = parseManifest(files)
    const { bundles, declared } = declarations(manifest)
    const independentFlash = typeof record.independentFlash === 'string'
      && validInstalledPluginVersion(plugins[0], record.independentFlash)
      && releaseOrder(record.independentFlash, scope.version) > 0
      ? record.independentFlash
      : null
    const managed = independentFlash ? [plugins[1]] : plugins
    if (scope.previousVersion === null && (bundles.some(name => managed.includes(name))
      || dependencyFields.some(field => managed.some(name => Object.hasOwn(declared[field], name))))) {
      throw Error('首次安装前基线不应包含目标插件。')
    }
    const unrelated = otherDeclarations(declared)
    if (!isRecord(preserved) || !isDeepStrictEqual(preserved.declared, unrelated)
      || !isRecord(preserved.versions) || !isDeepStrictEqual(Object.keys(preserved.versions).sort(), dependencyNames(unrelated))
      || !Object.values(preserved.versions).every(id => id === null || validIdentity(id))
      || !Array.isArray(preserved.layers) || !preserved.layers.every(row => Array.isArray(row) && row.length === 2 && validIdentity(row[1]))
      || !isDeepStrictEqual(preserved.layers.map(([name]) => name), otherBundles(bundles))) throw Error('非目标 bundle 或依赖的原解析记录缺失或无效。')
    assertAvailable(preserved)
    return { dir, manifest, files, preserved, record, scope: record.scope, independentFlash }
  } catch (e) {
    fail(e.code === 'UPGRADE_BACKUP_SCOPE' ? e.code : 'UPGRADE_BACKUP_INVALID',
      `不能使用升级前备份 ${dir}：${e.message} 保持 DSH 退出；找回安装报告中的原备份，用 --upgrade-backup 指定后重新预检。`)
  }
}

function additions(before, after) {
  const names = rows => new Set(rows.map(([name]) => name))
  const layers = names(before.layers)
  return after.layers.some(([name]) => !layers.has(name))
    || dependencyFields.some(field => Object.keys(after.declared[field]).some(name => !Object.hasOwn(before.declared[field], name)))
}

function planRollback(current, upgrade) {
  const difference = preservationDifference(upgrade.preserved, current.preserved)
  let retry
  try { retry = readJson(join(upgrade.dir, rollbackFailureFile), '上次回退失败回执', true) }
  catch { fail('UPGRADE_BACKUP_INVALID', '上次回退失败回执无法读取；保持 DSH 退出，按原备份核对实际包状态。') }
  if (retry !== undefined) {
    if (retry?.upgradeBackup !== upgrade.dir || !isRecord(retry.after)
      || retry.preserveCurrent && !isRecord(retry.preserved)) {
      fail('UPGRADE_BACKUP_INVALID', '上次回退失败回执不属于该升级前备份或不完整；需人工核对实际包状态。')
    }
    if (!isDeepStrictEqual(retry.after, observation(current))) {
      fail('ROLLBACK_CONFLICT', '清单、锁文件或已装包在上次回退失败后有改动。保持 DSH 退出，先核对这些改动，不自动覆盖。')
    }
    if (retry.preserveCurrent) {
      return { repair: false, resume: true, preserveCurrent: true, expectedPreserved: retry.preserved }
    }
    return { repair: Boolean(difference), resume: true, preserveCurrent: false }
  }
  let installed
  try { installed = readJson(join(upgrade.dir, installedFile), '安装完成回执', true) }
  catch { fail('UPGRADE_BACKUP_INVALID', '安装完成回执无法读取；保持 DSH 退出，按原备份核对实际包状态。') }
  if (installed !== undefined) {
    if (installed?.schema !== 1 || !sameScope(installed.scope, upgrade.scope)) {
      fail('UPGRADE_BACKUP_INVALID', '安装完成回执不属于该升级前备份或不完整；保持 DSH 退出，按原备份核对实际包状态。')
    }
    assertAvailable(current.preserved)
    return { repair: false, resume: false, preserveCurrent: true }
  }
  if (!difference) return { repair: false, resume: false, preserveCurrent: false }
  let failed
  try { failed = readJson(join(upgrade.dir, failureFile), '安装失败回执', true) }
  catch { fail('UPGRADE_BACKUP_INVALID', '没有可核对的安装失败回执；请用原备份手动核对非目标 bundle 和依赖，不覆盖当前清单。') }
  // An install cut off after its native write never recorded a failure. It only adds the two targets,
  // so a non-target name absent from the baseline means a later edit that repair would erase.
  if (failed === undefined && exists(join(upgrade.dir, pendingFile)) && !additions(upgrade.preserved, current.preserved)) {
    return { repair: true, resume: false, preserveCurrent: false }
  }
  if (!isDeepStrictEqual(failed, observation(current))) {
    fail('ROLLBACK_CONFLICT', `${difference} 当前状态不属于该次安装留下的可核对故障，或后来又有改动。` +
      '保持 DSH 退出，用原备份的 package.json 和解析记录核对，先用原离线包恢复缺失项；不要覆盖后续改动或会话数据。')
  }
  return { repair: true, resume: false, preserveCurrent: false }
}

function replaceFile(path, data) {
  const dir = mkdtempSync(join(dirname(path), '.dsh-deploy-write-'))
  const tmp = join(dir, 'metadata')
  try {
    writeFileSync(tmp, data)
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
    rmdirSync(dir)
  }
}

function readConnectorSource(dir, label) {
  const source = join(dir, 'connector')
  if (!exists(source)) fail('CONNECTOR_MISSING', `${label}缺少 connector 目录：${source}。`)
  existing(source, 'directory', `${label}连接器目录`)
  return connectorFiles.map(file => {
    const path = join(source, file)
    if (!exists(path)) fail('CONNECTOR_MISSING', `${label}的 connector 目录缺少 ${file}。`)
    return { file, path: existing(path, 'file', file) }
  })
}

function syncConnectorDir(sources, targetDir, step) {
  mkdirSync(targetDir, { recursive: true })
  for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
    if (entry.name.startsWith(connectorTempPrefix)) {
      try { rmSync(join(targetDir, entry.name), { recursive: true, force: true }) } catch { /* ignore stale temp */ }
    }
  }
  const staged = []
  try {
    for (const { file, path } of sources) {
      const data = readFileSync(path)
      const tmp = join(targetDir, `${connectorTempPrefix}${file}.${randomBytes(6).toString('hex')}`)
      const fd = openSync(tmp, 'wx')
      staged.push({ file, tmp, dest: join(targetDir, file) })
      try {
        step(`connector:stage:${file}`)
        writeFileSync(fd, data)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      step(`connector:staged:${file}`)
    }
    step('connector:staged')
    for (const { file, tmp, dest } of staged) {
      step(`connector:rename:${file}`)
      try {
        renameSync(tmp, dest)
      } catch (e) {
        if (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES') {
          fail('CONNECTOR_BUSY',
            `固定连接器目录中的 ${file} 正在被占用或无权覆盖（${e.code}），可能仍有已打开的 T3 会话在使用旧连接器。` +
            `请关闭占用连接器的 T3 会话后，用同一条命令重跑（DSH 双插件已完成切换，不需要重新安装）。涉及：${dest}。`)
        }
        throw e
      }
    }
  } finally {
    for (const { tmp } of staged) {
      try { rmSync(tmp, { force: true }) } catch { /* best-effort cleanup */ }
    }
  }
}

function recordConnectorDir(home, connectorDir) {
  const stateDir = join(home, 'state')
  const deviceDir = join(stateDir, 'harness-bridge')
  if (exists(stateDir) && lstatSync(stateDir).isSymbolicLink()) return false
  if (exists(deviceDir) && lstatSync(deviceDir).isSymbolicLink()) return false
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  if (lstatSync(stateDir).isSymbolicLink()) return false
  mkdirSync(deviceDir, { recursive: true, mode: 0o700 })
  if (lstatSync(deviceDir).isSymbolicLink()) return false
  if (process.platform !== 'win32') {
    try {
      const mode = statSync(deviceDir).mode & 0o777
      if ((mode & 0o077) !== 0) chmodSync(deviceDir, 0o700)
    } catch { /* best-effort */ }
  }
  const metaPath = join(deviceDir, 'connector-dir.json')
  if (exists(metaPath)) {
    const metaStat = lstatSync(metaPath)
    if (metaStat.isSymbolicLink() || !metaStat.isFile()) return false
  }
  const tmp = join(deviceDir, `.connector-dir.json.${randomBytes(6).toString('hex')}.tmp`)
  const body = JSON.stringify({ connectorDir: resolve(connectorDir) }, null, 2) + '\n'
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
    if (process.platform !== 'win32') {
      try { chmodSync(tmp, 0o600) } catch { /* best-effort */ }
    }
    renameSync(tmp, metaPath)
    staged = false
    return true
  } finally {
    if (staged) {
      try { rmSync(tmp, { force: true }) } catch { /* best-effort cleanup */ }
    }
  }
}

function buildT3ConnectorConfig(nativeNode, connectorDir, home) {
  const entry = join(connectorDir, 'dsh-bridge.mjs')
  const config = {
    mcpServers: {
      'dsh-bridge': {
        command: nativeNode,
        args: [entry],
        env: { DSH_HOME: home },
      },
    },
  }
  const text = [
    '',
    `已将 4 个同版连接器文件同步到固定目录：${connectorDir}`,
    '以下配置可直接粘贴到 T3 的 MCP 设置（如已启用「记住本机」，在 args 末尾保留原有的 "--remembered" 和 "--workspace" 参数）：',
    JSON.stringify(config, null, 2),
    '说明：以后换版或回退继续传入同一个 --connector-dir 即可，不用再改 T3 里的连接器路径；已经打开的 T3 会话要重开才会用上新版。',
  ].join('\n')
  return { config, text }
}

function repairMetadata(profile, current, upgrade) {
  const manifest = structuredClone(current.manifest)
  const presentTargets = manifest.dsh.profile.bundles.filter(name => plugins.includes(name))
  const originalOrder = upgrade.manifest.dsh.profile.bundles
  manifest.dsh.profile.bundles = [...originalOrder.filter(name => !plugins.includes(name) || presentTargets.includes(name)),
    ...presentTargets.filter(name => !originalOrder.includes(name))]
  for (const field of dependencyFields) {
    if (isDeepStrictEqual(current.preserved.declared[field], upgrade.preserved.declared[field])) continue
    const targets = Object.entries(manifest[field] ?? {}).filter(([name]) => plugins.includes(name))
    const restored = { ...upgrade.preserved.declared[field], ...Object.fromEntries(targets) }
    if (!Object.hasOwn(upgrade.manifest, field) && Object.keys(restored).length === 0) delete manifest[field]
    else manifest[field] = restored
  }
  if (upgrade.files.lockfile !== null && upgrade.files.lockfile !== current.files.lockfile) {
    replaceFile(join(profile, 'pnpm-lock.yaml'), Buffer.from(upgrade.files.lockfile, 'base64'))
  }
  if (!isDeepStrictEqual(manifest, current.manifest)) replaceFile(join(profile, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
}

// Native `plugin remove` forwards to pnpm, which does not clean dsh.profile.bundles.
function removeTargetBundles(profile, names = plugins) {
  const path = join(profile, 'package.json')
  const manifest = readJson(path, 'Desktop profile 清单')
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return
  const cleaned = bundles.filter(name => !names.includes(name))
  if (cleaned.length !== bundles.length) {
    manifest.dsh.profile.bundles = cleaned
    replaceFile(path, JSON.stringify(manifest, null, 2) + '\n')
  }
}

function childEnv(native, home, work, store) {
  const system = process.platform === 'win32'
    ? windowsSystem32()
    : [...new Set([dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'])].join(delimiter)
  return { ...systemEnv(),
    PATH: `${dirname(native.node)}${delimiter}${system}`,
    DSH_HOME: home, DSH_AGENTS_HOME: join(work, 'agents'), PNPM_HOME: join(work, 'pnpm'),
    HOME: work, USERPROFILE: work, LOCALAPPDATA: work, APPDATA: work, TMP: work, TEMP: work, TMPDIR: work,
    npm_config_userconfig: join(work, 'user.npmrc'), npm_config_globalconfig: join(work, 'global.npmrc'),
    npm_config_cache: join(work, 'npm-cache'), npm_config_store_dir: store,
    npm_config_offline: 'true', npm_config_ignore_scripts: 'true', npm_config_manage_package_manager_versions: 'false',
    npm_config_update_notifier: 'false',
    // pnpm 11 reads only pnpm_config_*, and its remove command rejects the matching flags.
    pnpm_config_offline: 'true', pnpm_config_ignore_scripts: 'true',
  }
}

function runNative(node, args, options) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(node, args, { ...options, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let detail
    const collect = stream => {
      let tail = ''
      // rc.2 can bracket the error code. Require a delimiter or stream end,
      // not a chunk boundary, so partial codes never mask the real failure.
      const scan = chunk => {
        const text = tail + chunk
        detail ??= text.match(/\bERR_PNPM_[A-Z0-9_]{1,96}(?=\W)/)?.[0]
        tail = text.slice(-128)
      }
      stream.setEncoding('utf8').on('data', scan).once('end', () => scan('\n'))
    }
    collect(child.stdout)
    collect(child.stderr)
    child.once('error', reject)
    child.once('close', (status, signal) => resolveRun({ status, signal, detail }))
  })
}

/** Runtime seams for temporary-profile tests; there are no CLI flags to bypass the process probe or native executable. */
export async function deployDesktop(argv, hooks = {}) {
  const platformOverride = hooks.platform !== undefined
  const platform = hooks.platform ?? process.platform
  const customInspect = hooks.inspectProcesses !== undefined
  const inspectProcesses = hooks.inspectProcesses ?? (() => desktopPids(platform))
  const invoke = hooks.invoke ?? runNative
  const scratchRoot = hooks.scratchRoot ?? tmpdir()
  const step = hooks.step ?? (() => {})
  const onWarn = hooks.onWarn ?? (msg => console.error(msg))
  const allowWinFixtureFallback = platform === 'linux' && !platformOverride && customInspect
  let processCheckDegraded = false
  const notifyDegraded = () => {
    if (processCheckDegraded) return
    processCheckDegraded = true
    onWarn('WARNING: 当前环境无法调用 ps 检查 DSH 进程，已降级为依赖 profiles/desktop/lock 锁文件守卫；请务必确认 DeepSeek Harness 已彻底退出。')
  }

  const opts = optionsFrom(argv)
  if (opts.help) return usage
  assertSupportedPlatform(platform)
  if (!exists(join(opts.home, 'profiles', 'desktop'))) {
    const profileRel = platform === 'win32' ? 'profiles\\desktop' : 'profiles/desktop'
    const defaultHome = platform === 'win32' ? '%USERPROFILE%\\.dsh' : '~/.dsh'
    fail('DSH_HOME', `${opts.home} 不是 DSH_HOME：找不到其中的 ${profileRel}。` +
      `DSH_HOME 默认是 ${defaultHome}；改正 --dsh-home 后重新预检。`)
  }
  const home = existing(opts.home, 'directory', 'DSH_HOME')
  const profile = existing(join(home, 'profiles', 'desktop'), 'directory', 'Desktop profile')
  assertIdle(profile, inspectProcesses, platform, notifyDegraded)
  const native = readRuntime(existing(opts.appDir, 'directory', 'DSH 程序目录'), {
    requireFuse: invoke === runNative,
    platform,
    allowWinFixtureFallback,
  })
  const { action, version, previousVersion } = opts
  const fresh = previousVersion === null
  const freshRollback = action === 'rollback' && fresh
  const recoveryDir = opts.recoveryDir && existing(opts.recoveryDir, 'directory', '上个已确认版本的包目录')
  const candidateDir = action === 'install' ? existing(opts.packageDir, 'directory', '候选包目录') : undefined
  const target = action === 'rollback' ? previousVersion : version
  const canonicalBackupDir = path => {
    if (exists(path)) {
      if (lstatSync(path).isSymbolicLink()) {
        fail('BACKUP_LOCATION', `备份目录不能是符号链接：${path}。请改用真实的独立目录。`)
      }
      return existing(path, 'directory', '备份目录')
    }
    const tail = []
    let cur = path
    while (!exists(cur)) {
      const parent = dirname(cur)
      if (parent === cur) fail('PATH_MISSING', `找不到备份目录的上级路径：${path}。请核对路径后重新预检。`)
      tail.unshift(basename(cur))
      cur = parent
    }
    return join(existing(cur, 'directory', '备份目录的上级路径'), ...tail)
  }
  const backupRoot = opts.backupDir && canonicalBackupDir(opts.backupDir)
  const protectedDirs = [home, profile, ...native.protectedDirs, recoveryDir, candidateDir].filter(Boolean)
  const insideProfileOrPackage = path => protectedDirs.some(dir => pathContains(dir, path, platform))
  if (backupRoot && insideProfileOrPackage(backupRoot)) fail('BACKUP_LOCATION', '备份目录须独立于 DSH_HOME、应用目录和包目录。')
  const canonicalConnectorDir = path => {
    if (exists(path)) return existing(path, 'directory', '固定连接器目录')
    const tail = []
    let cur = path
    while (!exists(cur)) {
      const parent = dirname(cur)
      if (parent === cur) fail('PATH_MISSING', `找不到固定连接器目录的上级路径：${path}。请核对路径后重新预检。`)
      tail.unshift(basename(cur))
      cur = parent
    }
    return join(existing(cur, 'directory', '固定连接器目录的上级路径'), ...tail)
  }
  const connectorDir = opts.connectorDir && canonicalConnectorDir(opts.connectorDir)
  if (connectorDir && [...protectedDirs, backupRoot].filter(Boolean).some(dir => pathContains(dir, connectorDir, platform) || pathContains(connectorDir, dir, platform))) {
    fail('CONNECTOR_LOCATION', '固定连接器目录须独立于 DSH_HOME、应用目录、包目录和备份目录。')
  }
  const scope = { profile, version, previousVersion }
  let upgradeDir, backup, work, nativeProblem, resumeInstall, touched = false
  try {
    let upgrade
    if (action === 'rollback') {
      if (opts.upgradeBackup) {
        upgradeDir = opts.upgradeBackup
        upgradeDir = existing(upgradeDir, 'directory', '原升级前备份目录')
      } else {
        const { matches, unreadable } = upgradeCandidates(backupRoot, scope)
        if (unreadable.length || matches.length > 1) fail('UPGRADE_BACKUP_AMBIGUOUS',
          `无法唯一确认原升级前备份：${[...matches, ...unreadable].join('；')}。请从原安装报告取确切路径，用 --upgrade-backup 指定。`)
        if (!matches.length) fail('UPGRADE_BACKUP_REQUIRED',
          '未找到本 profile 和版本对的升级前基线。请沿用升级时的 --backup-dir，或从原安装报告取路径，用 --upgrade-backup 指定。' +
          '只有旧包清单而没有原解析记录时，先人工核对原 bundle 和依赖，不继续自动回退。')
        upgradeDir = matches[0]
      }
      if (insideProfileOrPackage(upgradeDir)) fail('BACKUP_LOCATION', '原升级前备份须独立于 DSH_HOME 和包目录。')
      upgrade = loadUpgrade(upgradeDir, scope)
    }
    const store = readStore(profile, platform)
    // Windows pnpm may need its lockfile verification metadata as well as the offline store.
    const cacheHome = opts.cacheHome && existing(opts.cacheHome, 'directory', '隔离的本地数据目录')
    if (cacheHome) existing(join(cacheHome, 'pnpm-cache'), 'directory', 'pnpm 离线缓存')
    const before = readProfile(profile, native.readNativeManifest, upgrade?.preserved, { allowResidualBundles: freshRollback })
    const versions = before.targets.map(t => t.version)
    const flashTarget = before.targets[0]
    const bridgeTarget = before.targets[1]
    const detectedHigherFlash = flashTarget.enabled && flashTarget.declared && flashTarget.version !== null
      && validInstalledPluginVersion(plugins[0], flashTarget.version)
      && releaseOrder(flashTarget.version, version) > 0
      && bridgeTarget.version !== flashTarget.version
      ? flashTarget.version
      : null
    // Prefer the current valid higher Smart Flash version before this operation so an independent
    // Smart Flash upgrade between Bridge install and Bridge rollback does not trigger a false PRESERVATION failure.
    const independentFlash = detectedHigherFlash ?? upgrade?.independentFlash ?? null
    const managedPlugins = independentFlash ? [plugins[1]] : plugins
    const managedTargets = before.targets.filter(t => managedPlugins.includes(t.name))
    const managedVersions = managedTargets.map(t => t.version)
    if (action === 'install') {
      // Retrying with the same backup root must not turn a known broken profile into a new baseline.
      // Preflight reads the same records so it never promises what apply would refuse.
      {
        const { matches, unreadable } = upgradeCandidates(backupRoot, scope)
        if (unreadable.length) fail('UPGRADE_BACKUP_AMBIGUOUS',
          `现有升级前记录无法确认归属：${unreadable.join('；')}。先核对原安装报告，不要从可能已受损的 profile 创建新基线。`)
        for (const dir of matches) {
          const difference = preservationDifference(loadUpgrade(dir, scope).preserved, before.preserved)
          if (difference) {
            upgradeDir = dir
            fail('PRESERVATION', `${difference} 不要重新安装建立新基线；正常退出后用原备份预检 rollback。`)
          }
        }
        // Rerunning an unfinished attempt continues on its own baseline instead of copying the half-written state.
        const pending = matches.filter(dir => exists(join(dir, pendingFile)))
        if (pending.length > 1) fail('UPGRADE_BACKUP_AMBIGUOUS', `有多次未完成的安装记录：${pending.join('；')}。请从安装报告取确切路径，用 --upgrade-backup 预检 rollback。`)
        resumeInstall = pending[0]
      }
      assertAvailable(before.preserved)
      if (fresh) {
        const unfinished = resumeInstall && managedTargets.every(t => t.version === null || t.version === version)
        if (!(unfinished || managedTargets.every(t => !t.enabled && !t.declared && t.version === null))) {
          fail('BASELINE', resumeInstall
            ? `当前双插件状态与首次安装 ${version} 不符；请先检查 rollback。`
            : '当前 Desktop profile 已存在这两款插件；升级请同时指定 --previous-version 和 --recovery-dir，只有两款都未声明、未启用、未安装时才能首次安装。')
        }
      } else {
        const unfinished = resumeInstall && managedTargets.every(t => t.enabled) && managedVersions.every(v => v === previousVersion || v === version)
        if (!(unfinished || managedTargets.every(t => !t.enabled) || managedVersions.every(v => v === previousVersion) || managedVersions.every(v => v === version))) {
          const installedDesc = before.targets.map(t => `${t.name}@${t.version ?? '未安装'}`).join('、')
          const sameActual = versions[0] !== null && versions.every(v => v === versions[0]) && before.targets.every(t => t.enabled)
          if (sameActual) {
            const actual = versions[0]
            if (versionPattern.test(actual) && releaseOrder(actual, version) < 0) {
              fail('BASELINE', `当前实际已装双插件均为 ${actual}（${installedDesc}），与 --previous-version ${previousVersion} 不符；请把 --previous-version 改为 ${actual}、--recovery-dir 改为 ${actual} 的发行目录后再重新预检。`)
            }
            fail('BASELINE', `当前实际已装双插件均为 ${actual}（${installedDesc}），与 --previous-version ${previousVersion} 及目标版本 ${version} 不符；请核对实际版本和目标发行目录后再重新预检。`)
          }
          fail('BASELINE', `当前双插件不是同版 ${previousVersion}（实际：${installedDesc}）；状态不齐时请先检查 rollback。`)
        }
      }
    } else if (managedVersions.some(v => v !== null && v !== previousVersion && v !== version)) {
      fail('BASELINE', fresh
        ? `当前有不属于本次首次安装 ${version} 的已装插件，请核对版本。`
        : `当前有不属于本次 ${version} → ${previousVersion} 的已装插件，请核对版本。`)
    }
    const recoveryPair = recoveryDir && readPair(recoveryDir, previousVersion, '恢复包', native.version, { allowPriorHost: action === 'install', names: managedPlugins })
    const selected = action === 'rollback' ? recoveryPair?.paths : readPair(candidateDir, version, '候选包', native.version, { names: managedPlugins }).paths
    const connectorSource = connectorDir
      ? (action === 'install'
        ? readConnectorSource(candidateDir, '候选包')
        : (!freshRollback ? readConnectorSource(recoveryDir, '恢复包') : undefined))
      : undefined
    const rollback = upgrade && planRollback(before, upgrade)
    const report = { action, version: target, previousVersion, current: Object.fromEntries(before.targets.map(t => [t.name, t.version])),
      ...(upgrade && { upgradeBackup: upgradeDir }), ...(rollback?.repair && { repairNonTargets: true }),
      ...(rollback?.resume && { resumeRollback: true }), ...(recoveryPair?.priorHost && { recoveryRequiresDsh: recoveryPair.priorHost }),
      ...(connectorDir && { connectorDir }), ...(processCheckDegraded && { processCheckDegraded: true }) }
    if (!opts.apply) return { status: 'preflight-ok', ...report }

    const managedAlreadyAtTarget = !freshRollback
      && managedTargets.every(t => t.enabled && t.declared && t.version === target)
      && (!independentFlash || (flashTarget.enabled && flashTarget.declared && flashTarget.version === independentFlash))
    const pendingCheckpoint = action === 'install'
      ? (resumeInstall && readJson(join(resumeInstall, pendingFile), '未完成安装记录', true))
      : (upgrade && readJson(join(upgrade.dir, pendingFile), '未完成回退记录', true))
    const installReceipt = action === 'install' && resumeInstall
      ? readJson(join(resumeInstall, installedFile), '安装完成回执', true)
      : undefined
    const skipPluginSwitch = Boolean(
      connectorSource
      && managedAlreadyAtTarget
      && pendingCheckpoint?.phase === 'connector'
      && pendingCheckpoint?.action === action
      && (action === 'install'
        ? (resumeInstall && installReceipt?.schema === 1 && sameScope(installReceipt.scope, scope))
        : (upgrade && !rollback?.repair))
    )

    if (skipPluginSwitch) {
      backup = action === 'install' ? resumeInstall : upgrade.dir
      if (action === 'install') upgradeDir = backup
      assertIdle(profile, inspectProcesses, platform, notifyDegraded)
      syncConnectorDir(connectorSource, connectorDir, step)
      recordConnectorDir(home, connectorDir)
      const connectorOutput = buildT3ConnectorConfig(native.node, connectorDir, home)
      step('done')
      if (action === 'rollback') {
        if (rollback?.resume) rmSync(join(upgrade.dir, rollbackFailureFile), { force: true })
        replaceFile(join(upgrade.dir, baselineFile), JSON.stringify({ ...upgrade.record, spent: true }) + '\n')
        rmSync(join(upgrade.dir, pendingFile), { force: true })
      } else {
        rmSync(join(backup, pendingFile), { force: true })
      }
      return { status: action === 'rollback' ? 'rolled-back' : 'installed', ...report,
        ...(processCheckDegraded && { processCheckDegraded: true }),
        current: Object.fromEntries(before.targets.map(t => [t.name, t.version])), backup,
        connectorFiles: [...connectorFiles], t3Config: connectorOutput.config, t3ConfigText: connectorOutput.text }
    }

    step('work')
    work = mkdtempSync(join(scratchRoot, 'dsh-desktop-cli-'))
    const env = { ...childEnv(native, home, work, store), ...native.runnerEnv }
    if (cacheHome) {
      env.LOCALAPPDATA = cacheHome
      if (platform !== 'win32') {
        env.XDG_CACHE_HOME = cacheHome
        env.pnpm_config_cache_dir = join(cacheHome, 'pnpm-cache')
      }
    }
    writeFileSync(env.npm_config_userconfig, '')
    writeFileSync(env.npm_config_globalconfig, '')
    assertIdle(profile, inspectProcesses, platform, notifyDegraded)
    if (resumeInstall) backup = upgradeDir = resumeInstall
    else {
      step('backup')
      if (!exists(backupRoot)) mkdirSync(backupRoot, { recursive: true })
      if (lstatSync(backupRoot).isSymbolicLink()) fail('BACKUP_LOCATION', `备份目录不能是符号链接：${backupRoot}。`)
      const verifiedBackupRoot = existing(backupRoot, 'directory', '备份目录')
      if (insideProfileOrPackage(verifiedBackupRoot)) fail('BACKUP_LOCATION', '备份目录须独立于 DSH_HOME、应用目录和包目录。')
      const baselineRecord = {
        schema: 1,
        scope,
        ...(independentFlash ? { independentFlash } : {}),
        original: observation(before),
      }
      backup = backupProfile(before.files, verifiedBackupRoot, upgrade ? 'dsh-desktop-before-' : upgradePrefix, action === 'install'
        ? { [baselineFile]: baselineRecord, [pendingFile]: { scope } } : {}, step)
      if (action === 'install') upgradeDir = backup
    }
    assertIdle(profile, inspectProcesses, platform, notifyDegraded)
    if (!isDeepStrictEqual(observation(readProfile(profile, native.readNativeManifest, upgrade?.preserved, { allowResidualBundles: freshRollback })), observation(before))) {
      fail('PROFILE_CHANGED', 'Desktop 包状态在准备期间发生变化；请保持退出，重新预检，未写入 profile。')
    }
    touched = true
    if (rollback?.repair) { step('repair'); repairMetadata(profile, before, upgrade) }
    const removeNames = freshRollback
      ? (() => {
        const currentManifest = readJson(join(profile, 'package.json'), 'Desktop profile 清单')
        return managedPlugins.filter(name => dependencyFields.some(field => Object.hasOwn(currentManifest[field] ?? {}, name)))
      })()
      : []
    step('native')
    const result = freshRollback
      ? (removeNames.length
        ? await invoke(native.runner, ['--expose-internals', native.cli, 'plugin', '--profile', 'desktop', 'remove',
          ...removeNames, `--store-dir=${store}`], { cwd: work, env })
        : { status: 0 })
      : await invoke(native.runner, ['--expose-internals', native.cli, 'plugin', '--profile', 'desktop', 'add',
        ...selected, '--offline', '--ignore-scripts', `--store-dir=${store}`], { cwd: work, env })
    if (result.status !== 0) nativeProblem = result.detail || result.signal || `退出码 ${result.status}`
    if (freshRollback && !nativeProblem) {
      step('cleanup')
      removeTargetBundles(profile, managedPlugins)
    }
    step('verify')
    assertIdle(profile, inspectProcesses, platform, notifyDegraded)
    const expectedPreserved = rollback?.expectedPreserved ?? (rollback?.preserveCurrent ? before.preserved : (upgrade ?? before).preserved)
    const after = readProfile(profile, native.readNativeManifest, expectedPreserved, { allowResidualBundles: freshRollback && Boolean(nativeProblem) })
    const difference = preservationDifference(expectedPreserved, after.preserved)
    if (upgrade && nativeProblem) {
      // Resume from the latest state this exact rollback left, not from the pre-repair install fault.
      const receipt = { upgradeBackup: upgrade.dir, after: observation(after),
        ...(rollback.preserveCurrent ? { preserveCurrent: true, preserved: expectedPreserved } : {}) }
      step(rollbackFailureFile)
      replaceFile(join(upgrade.dir, rollbackFailureFile), JSON.stringify(receipt) + '\n')
      fail('CLI_FAILED', `原生离线插件 CLI 失败（${nativeProblem}）。${difference ?? ''}` +
        `已记录本次回退留下的状态。保持桌面退出，核对${fresh ? '' : '原恢复包、'}离线存储或缓存，再用原升级前备份预检 rollback。`)
    }
    if (difference) {
      if (action === 'install') { step(failureFile); writeReceipt(backup, failureFile, observation(after)) }
      fail('PRESERVATION', `${difference} 保持 DSH 退出；${upgrade ? '按升级前备份核对、恢复非目标项，修复后再预检 rollback。' : '先用原升级前备份预检 rollback，不要重试安装。'}`)
    }
    if (nativeProblem) {
      fail('CLI_FAILED', `原生离线插件 CLI 失败（${nativeProblem}）。保持桌面退出；补齐离线存储或缓存后用同一命令重跑安装，或先预检 rollback ${fresh ? '移除这两款插件' : `回到 ${previousVersion}`}。`)
    }
    const afterManaged = after.targets.filter(t => managedPlugins.includes(t.name))
    if (freshRollback) {
      if (afterManaged.some(t => t.enabled || t.declared || t.version !== null || exists(join(profile, 'node_modules', t.name)))) {
        fail('TARGET_UNVERIFIED', '原生 CLI 退出后目标插件仍未彻底移除；保持桌面退出。')
      }
    } else if (afterManaged.some(t => !t.enabled || t.version !== target)) {
      fail('TARGET_UNVERIFIED', `原生 CLI 退出后未核实已选 bundle 均为 ${target}；保持桌面退出。`)
    }
    if (independentFlash) {
      const afterFlash = after.targets[0]
      if (!afterFlash.enabled || !afterFlash.declared || afterFlash.version !== independentFlash) {
        fail('PRESERVATION', `独立安装的 ${plugins[0]}@${independentFlash} 状态发生变化；保持桌面退出。`)
      }
    }
    let connectorOutput
    if (connectorSource) {
      // Plugin switch is verified: record phase='connector' so a CONNECTOR_BUSY retry skips re-running plugin add.
      if (action === 'rollback') {
        if (rollback?.resume) rmSync(join(upgrade.dir, rollbackFailureFile), { force: true })
        replaceFile(join(upgrade.dir, pendingFile), JSON.stringify({ scope, action: 'rollback', phase: 'connector' }) + '\n')
      } else {
        replaceFile(join(backup, installedFile), JSON.stringify({ schema: 1, scope }) + '\n')
        replaceFile(join(backup, pendingFile), JSON.stringify({ scope, action: 'install', phase: 'connector' }) + '\n')
      }
      syncConnectorDir(connectorSource, connectorDir, step)
      recordConnectorDir(home, connectorDir)
      connectorOutput = buildT3ConnectorConfig(native.node, connectorDir, home)
    }
    step('done')
    if (action === 'rollback') {
      if (rollback?.resume) rmSync(join(upgrade.dir, rollbackFailureFile), { force: true })
      replaceFile(join(upgrade.dir, baselineFile), JSON.stringify({ ...upgrade.record, spent: true }) + '\n')
      rmSync(join(upgrade.dir, pendingFile), { force: true })
    } else {
      replaceFile(join(backup, installedFile), JSON.stringify({ schema: 1, scope }) + '\n')
      rmSync(join(backup, pendingFile), { force: true })
    }
    return { status: action === 'rollback' ? 'rolled-back' : 'installed', ...report,
      ...(processCheckDegraded && { processCheckDegraded: true }),
      current: Object.fromEntries(after.targets.map(t => [t.name, t.version])), backup,
      ...(connectorOutput && { connectorFiles: [...connectorFiles], t3Config: connectorOutput.config, t3ConfigText: connectorOutput.text }) }
  } catch (e) {
    const fault = systemFaults[e.code]
    if (fault) {
      e.message = `${fault}（${e.code}）。${touched
        ? `Desktop 包状态可能不完整；保持 DSH 退出，处理后用同一命令重跑${action === 'install' ? '；仍失败时按下方原升级前备份预检 rollback' : ''}。`
        : '未改动 Desktop profile；处理后用同一命令重跑。'}${e.path ? ` 涉及：${e.path}。` : ''}`
    }
    if (nativeProblem && e.code !== 'CLI_FAILED') e.message += ` 原生离线插件 CLI 失败（${nativeProblem}）。`
    if (backup && backup !== upgradeDir) e.message += ` 本次变更前的包清单备份：${backup}。`
    if (upgradeDir) {
      e.upgradeBackup = upgradeDir
      e.message += ` 原升级前备份（--upgrade-backup）：${upgradeDir}。`
    }
    throw e
  } finally {
    if (work) rmSync(work, { recursive: true, force: true }) // Only this invocation's mkdtemp directory.
  }
}

function canonicalPath(p) {
  try { return realpathSync(p) } catch { return resolve(p) }
}

function isMain(url) {
  if (!process.argv[1]) return false
  const a = canonicalPath(process.argv[1]), b = canonicalPath(fileURLToPath(url))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function checkNodeVersion(version = process.versions.node, platform = process.platform) {
  const major = Number.parseInt(String(version).split('.')[0], 10)
  if (Number.isFinite(major) && major >= 24) return null
  const nodePath = platform === 'win32'
    ? '<DSH 安装目录>\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'
    : platform === 'darwin'
      ? '<DeepSeek Harness.app>/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node'
      : '<DSH 安装目录>/resources/runtime/primary-runtime/dependencies/node/bin/node'
  return `当前 Node 版本为 v${version}，本脚本需要 Node 24 及以上版本。请改用 DSH 自带的 Node 24 运行（路径：${nodePath}）。`
}

if (isMain(import.meta.url)) {
  const nodeErr = checkNodeVersion()
  if (nodeErr) {
    console.error(`NODE_VERSION: ${nodeErr}`)
    process.exitCode = 1
  } else {
    try {
      const report = await deployDesktop(process.argv.slice(2))
      if (typeof report === 'string') console.log(report)
      else {
        const { t3ConfigText, ...jsonReport } = report
        console.log(JSON.stringify(jsonReport, null, 2))
        if (t3ConfigText) console.log(t3ConfigText)
      }
    } catch (e) {
      console.error(e.code && e.message.startsWith(`${e.code}:`) ? e.message : `${e.code ?? 'DEPLOY_FAILED'}: ${e.message}`)
      process.exitCode = 1
    }
  }
}
