import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isSafeConnectorCliPath } from './connector-path.ts'

declare const __HB_VERSION__: string | undefined
export const releaseVersion = (v: unknown): v is string => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v)
export function older(previous: string, next: string) {
  const a = previous.split('.').map(Number), b = next.split('.').map(Number)
  const i = a.findIndex((n, i) => n !== b[i])
  return i >= 0 && a[i]! < b[i]!
}

const cli = 'dsh-bridge.mjs'
function directory(dir: string) {
  try { return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() } catch { return false }
}

// The panel refreshes frequently. A release scan reads the script once per file revision, never runs it.
const versions = new Map<string, { stamp: string; version?: string }>()
export function readConnectorVersion(file: string): string | undefined {
  try {
    const stat = lstatSync(file, { bigint: true })
    if (!stat.isFile() || stat.size > 16n * 1024n * 1024n) return
    const stamp = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
    const last = versions.get(file)
    if (last?.stamp === stamp) return last.version
    const source = readFileSync(file, 'utf8')
    // Standalone esbuild output and the compact plugin's explicit version line.
    const version = /^(?:(?:var|const|let)\s+|\/\/\s*)?(?:CONNECTOR_)?VERSION\s*=\s*["'](\d+\.\d+\.\d+)["']/m.exec(source)?.[1]
    if (versions.size >= 12) versions.clear()
    versions.set(file, { stamp, version })
    return version
  } catch { return undefined }
}

function archiveSibling(home: string) {
  try {
    const profile = join(home, 'profiles', 'desktop')
    if (!directory(dirname(profile)) || !directory(profile)) return
    const manifest = join(profile, 'package.json')
    const stat = lstatSync(manifest)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) return
    const spec = JSON.parse(readFileSync(manifest, 'utf8'))?.dependencies?.['@personal/harness-bridge']
    if (typeof spec !== 'string' || !spec.startsWith('file:') || /^(?:[\\/]{2}|[A-Za-z]:(?![\\/]))/.test(spec.slice(5))) return
    const archive = resolve(profile, spec.slice(5))
    if (!/^personal-harness-bridge-\d+\.\d+\.\d+\.tgz$/.test(basename(archive))) return
    if (directory(dirname(archive)) && lstatSync(archive).isFile()) return join(dirname(archive), 'connector')
  } catch { return undefined }
}

type Choice = { dir: string; entry: string; fallback: boolean; tooOld: boolean }

/** One ordering for T3, the owner panel, and deciding whether to provision the bundled connector. */
export function chooseConnector(home: string, recorded: string | undefined, env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform, pluginVersion?: string): Choice | undefined {
  const local = join(home, 'connector')
  // Typed by hand: accept a trailing or forward slash, but never a path that climbs out with "..".
  const given = env.DSH_BRIDGE_CONNECTOR_DIR?.trim()
  const explicit = given && isAbsolute(given) && !given.split(/[\\/]/).some(part => part === '.' || part === '..') ? resolve(given) : undefined
  // Unbundled maintenance tools have no injected build version. Prefer the current release in this home.
  const target = pluginVersion ?? (typeof __HB_VERSION__ === 'string' ? __HB_VERSION__ :
    directory(local) ? readConnectorVersion(join(local, 'current', cli)) : undefined)
  function* candidates() {
    yield recorded
    yield explicit
    // A current directory may itself be a read-only junction. Never traverse a redirected connector root.
    if (directory(local)) {
      yield join(local, 'current')
      yield local
    }
    yield archiveSibling(home)
    if (platform === 'win32' || (env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA))) {
      const base = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      yield join(base, 'DSH-Bridge', 'connector', 'current')
      yield join(base, 'DSH-Smart-Flash-Lab', 'connector', 'current')
    }
  }
  let first: Choice | undefined
  for (const dir of candidates()) {
    if (!dir || !isAbsolute(dir) || resolve(dir) !== dir) continue
    const entry = join(dir, cli)
    if (!isSafeConnectorCliPath(entry)) continue
    try {
      if (!lstatSync(entry, { throwIfNoEntry: false })?.isFile()) continue
    } catch { continue }
    const chosen = { dir, entry, fallback: false, tooOld: false }
    if (dir === explicit || !releaseVersion(target)) return chosen
    const version = readConnectorVersion(entry)
    if (version && !older(version, target)) return chosen
    first ??= { dir, entry, fallback: true, tooOld: !version || older(version, '0.5.0') }
  }
  return first
}
