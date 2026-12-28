import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { isSafeConnectorCliPath } from './connector-path.ts'
import { older, releaseVersion } from './connector-selection.ts'
import { readRecordedConnectorDir, selectInstalledConnector, resolveRememberedNodeRuntime } from './device-maintenance.ts'

export function liveConnectorCliPath(deviceDir: string, pluginVersion?: string): string | undefined {
  return selectInstalledConnector({ deviceDir, pluginVersion })?.entry
}

const manifest = '.harness-bridge.json'
const scripts = ['doctor.mjs', 'owner-device.mjs', 'peer-bridge.mjs', 'dsh-bridge.mjs']
const metadata = new Set(['.DS_Store', 'desktop.ini', 'Thumbs.db'])
const legacy = 'desktop-session.mjs'
const allowed = new Set([...scripts, legacy, manifest])
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function realDirectories(dir: string) {
  for (let path = dir; ; path = dirname(path)) {
    if (!(await lstat(path)).isDirectory()) return false
    if (dirname(path) === path) return true
  }
}
async function existing(path: string) {
  try { return await lstat(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Missing files are repairable. A foreign entry, edited survivor or unrecognised marker means hands off. */
async function owned(dir: string, target?: string) {
  const entries = await readdir(dir)
  if (!entries.includes(manifest) || entries.some(file => !allowed.has(file) && !metadata.has(file))) return
  const marker = join(dir, manifest), info = await lstat(marker)
  if (!info.isFile() || info.nlink !== 1 || !(info.mode & 0o222) || info.size > 2048) return
  const text = await readFile(marker, 'utf8')
  const old = JSON.parse(text)
  if (!releaseVersion(old?.version)) return
  const hasLegacy = Object.hasOwn(old.files, legacy)
  if (!hasLegacy && entries.includes(legacy)) return
  const files = hasLegacy ? [...scripts, legacy] : scripts
  if (Object.keys(old.files).length !== files.length) return
  // A complete installation at the same or a newer version needs no script reads on startup.
  const incomplete = files.some(file => !entries.includes(file))
  const extras = entries.filter(file => metadata.has(file))
  for (const file of extras) {
    const stat = await lstat(join(dir, file))
    if (!stat.isFile() || stat.nlink !== 1) return
  }
  if (target && !older(old.version, target) && !incomplete) return
  for (const file of files) {
    if (!/^[a-f0-9]{64}$/.test(old.files[file])) return
    if (!entries.includes(file)) continue
    const path = join(dir, file), stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1 || !(stat.mode & 0o222) || stat.size > 16 * 1024 * 1024) return
    if (hash(await readFile(path)) !== old.files[file]) return
  }
  return { text, version: old.version as string, incomplete, extras }
}

// Never recursively delete user content. A moved installation must still match its original marker.
async function discard(dir: string, previous?: string) {
  const info = await existing(dir)
  if (!info?.isDirectory()) return
  const names = await readdir(dir)
  if (names.some(name => !allowed.has(name) && !metadata.has(name))) return
  if (previous !== undefined && (await owned(dir))?.text !== previous) return
  for (const name of names) {
    const stat = await lstat(join(dir, name))
    if (!stat.isFile() || stat.nlink !== 1) return
  }
  // A crash during deletion must leave a verifiable subset, or an empty directory.
  for (const name of names) if (name !== manifest) await unlink(join(dir, name))
  if (names.includes(manifest)) await unlink(join(dir, manifest))
  await rmdir(dir)
}

// Only folders created by the released PID + random-suffix naming scheme are ours.
async function abandoned(base: string) {
  const found: { dir: string; old: boolean }[] = []
  for (const name of await readdir(base)) {
    const match = /^\.harness-bridge-(old-)?([1-9]\d{0,9})-[A-Za-z0-9]{6}$/.exec(name)
    if (!match) continue
    const dir = join(base, name)
    try {
      const info = await lstat(dir)
      if (!info.isDirectory()) continue
      if (Date.now() - info.mtimeMs < 3600_000) {
        const pid = Number(match[2])
        if (pid === process.pid) continue
        try { process.kill(pid, 0); continue } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ESRCH') continue
        }
      }
      found.push({ dir, old: !!match[1] })
    } catch { /* Already collected by another desktop. */ }
  }
  return found
}

type Leftovers = Awaited<ReturnType<typeof abandoned>>

// Restore by rename before writing a single byte. An ENOSPC restart can still use the last complete set.
async function restorePrevious(current: string, leftovers: Leftovers) {
  if (await existing(current)) return
  let backup: { dir: string; version: string } | undefined
  for (const { dir, old } of leftovers) {
    if (!old) continue
    try {
      const saved = await owned(dir)
      if (saved && !saved.incomplete && (!backup || older(backup.version, saved.version)))
        backup = { dir, version: saved.version }
    } catch { /* Cannot verify this directory. Keep it. */ }
  }
  if (backup && !await existing(current)) await rename(backup.dir, current)
}

async function collect(current: string, leftovers: Leftovers) {
  if (!leftovers.length || !(await existing(current))?.isDirectory()) return
  const active = await owned(current)
  if (!active || active.incomplete) return
  for (const { dir, old } of leftovers) {
    try {
      if (!(await existing(dir))?.isDirectory()) continue
      if (!old) await discard(dir)
      else if (!(await readdir(dir)).length) await rmdir(dir)
      else {
        const saved = await owned(dir)
        if (saved) await discard(dir, saved.text)
      }
    } catch { /* Modified or in use. */ }
  }
}

async function stageFiles(bundled: string, stage: string, version: string) {
  const files: Record<string, string> = {}
  for (const file of scripts) {
    const source = join(bundled, file)
    if (!(await lstat(source)).isFile()) return false
    const bytes = await readFile(source)
    if (!bytes.length) return false
    files[file] = hash(bytes)
    await writeFile(join(stage, file), bytes, { flag: 'wx', mode: 0o755, flush: true })
  }
  await writeFile(join(stage, manifest), JSON.stringify({ version, files }) + '\n', { flag: 'wx', mode: 0o600, flush: true })
  return true
}

/** Called once off the startup path. No lock survives an interrupted directory swap. */
export async function prepareConnector(deviceDir: string, bundled: string, version: string): Promise<void> {
  try {
    if (!releaseVersion(version)) return
    const home = dirname(dirname(deviceDir)), logical = join(home, 'connector', 'current')
    if (!isAbsolute(home) || !isSafeConnectorCliPath(join(logical, 'dsh-bridge.mjs')) || !await realDirectories(dirname(home))) return
    const base = join(await realpath(home), 'connector'), current = join(base, 'current')
    const parent = await existing(base)
    if (parent && !parent.isDirectory()) return
    const leftovers = parent ? await abandoned(base) : []
    if (leftovers.length) await restorePrevious(current, leftovers)
    try {
      const selected = selectInstalledConnector({ deviceDir, pluginVersion: version })
      if (selected && !selected.fallback && selected.dir !== logical) return
      if (selected?.dir === logical && (readRecordedConnectorDir(deviceDir) === logical ||
        process.env.DSH_BRIDGE_CONNECTOR_DIR?.trim() === logical)) return
      if (!(await lstat(bundled)).isDirectory()) return
      if (!parent) await mkdir(base, { mode: 0o700 })
      const installed = await existing(current)
      if (installed && (!installed.isDirectory() || !(installed.mode & 0o222))) return
      const prior = installed && await owned(current, version)
      if (installed && !prior) return

      const stage = await mkdtemp(join(base, '.harness-bridge-' + process.pid + '-'))
      try {
        if (!await stageFiles(bundled, stage, version) || !await realDirectories(base)) return
        if (liveConnectorCliPath(deviceDir, version) !== selected?.entry) return
        const now = await existing(current)
        if (!installed) {
          if (!now) await rename(stage, current)
          return
        }
        if (!prior || !now?.isDirectory() || now.ino !== installed.ino || (await owned(current))?.text !== prior.text) return
        for (const file of prior.extras) await copyFile(join(current, file), join(stage, file))
        const old = join(base, '.harness-bridge-old-' + process.pid + '-' + stage.slice(-6))
        await rename(current, old)
        try {
          // An older host must not overwrite a release published between the last check and the rename.
          if ((await lstat(old)).ino === installed.ino && !await existing(current)) await rename(stage, current)
        } finally {
          if (!await existing(current)) await rename(old, current)
          else await discard(old, prior.text)
        }
      } finally { await discard(stage) }
    } finally { await collect(current, leftovers) }
  } catch { /* Read-only, linked, busy, incomplete or concurrently installed. Discovery still works. */ }
}

/** A desktop host can be Node or Electron. Never put the Electron GUI executable in a shell command. */
export async function desktopNodePath(): Promise<string | undefined> {
  try {
    if (!process.versions.electron) {
      return Number(process.versions.node.split('.')[0]) >= 24 && lstatSync(process.execPath).isFile()
        ? process.execPath : undefined
    }
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
      ?? (process.platform === 'darwin' ? resolve(dirname(process.execPath), '../Resources') : undefined)
    const { command, runAsNode } = resolveRememberedNodeRuntime({ resourcesPath })
    if (runAsNode || !isAbsolute(command)) return
    // The embedded Electron version doesn't establish the separate primary runtime's version.
    return await new Promise(resolveNode => {
      execFile(command, ['--version'], { windowsHide: true, timeout: 3000, env: { SystemRoot: process.env.SystemRoot } },
        (error, stdout) => resolveNode(!error && Number(/^v(\d+)\./.exec(stdout)?.[1]) >= 24 ? command : undefined))
    })
  } catch { return undefined }
}
