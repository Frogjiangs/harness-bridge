/** Which user-level file a client reads once a variable, a profile or another folder has moved it. */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import type { McpClient } from './client-catalog.ts'
import { baseUserLocations, codewhalePaths, isNetworkPath, userMoveRules } from './client-locations.ts'

type Env = Record<string, string | undefined>

/** The most of a client's own file that is read. */
export const maxBytes = 1024 * 1024

const windows = process.platform === 'win32'
const darwin = process.platform === 'darwin'
const moves = userMoveRules(windows, darwin)

/** What puts a client's settings where they cannot be worked out from here. Named, never followed. */
export type Move = {
  variable?: string
  /** The file or folder that shows it, if one does. */
  at?: string
  /** `at` is too large to look into. */
  unread?: boolean
  /** The place is on another computer. */
  network?: boolean
}

/** The client reads a file that cannot be worked out from here. */
export class MovedElsewhere extends Error {
  readonly move: Move
  readonly by: string
  constructor(move: Move) {
    super('moved')
    this.move = move
    this.by = [move.variable ?? move.at, move.variable && move.at && `(${move.at})`, move.unread && '(> 1 MiB)', move.network && '(network)']
      .filter(Boolean).join(' ')
  }
}

/** Files beside the settings where the client may name other settings, how that is written there, and the variable if it is one. */
const pointers: Partial<Record<McpClient, readonly [file: string, value: RegExp, variable?: string][]>> = {
  hermes: [['active_profile', /^([^]*)$/]],
  'rovo-dev': [['config.yml', /^\s*mcpConfigPath\s*:(.*)$/m]],
  codewhale: [['config.toml', /^\s*mcp_config_path\s*=(.*)$/m]],
  'qwen-code': [['.env', /^\s*(?:export\s+)?QWEN_HOME\s*=(.*)$/m, 'QWEN_HOME'], ['../.env', /^\s*(?:export\s+)?QWEN_HOME\s*=(.*)$/m, 'QWEN_HOME']],
}

/** DSH may not see a variable that the user sets in a shell profile, so these clients get a reminder to check the path. */
export const hasLocationVariables = (client: McpClient) =>
  client === 'mimo-code' || !!moves[client]?.some(rule => rule.includes('$'))

const same = (a: string, b: string) => windows ? a.toLowerCase() === b.toLowerCase() : a === b
const usual = (value: string) => /^(default|true)?$/i.test(value)

/**
 * Whether a folder is the same one wherever the client starts, and on this computer. On Windows only a drive with a slash says so:
 * `\foo`, `C:` and `C:foo` lead on from the current drive or folder.
 */
export const isFixedPath = (path: string) => !isNetworkPath(path) && (windows ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path))

/** What a user-level location starts with. Undefined for a project file or an unset variable. */
function baseOf(token: string, env: Env): string | undefined {
  const root = token.split(/[\\/]/, 1)[0]!, home = homedir()
  return root === '~' ? home
    // The rules with a full path are for Homebrew, which Windows does not have.
    : root === '' ? windows ? undefined : '/'
    : root === '$CODEX_HOME' ? env.CODEX_HOME ?? join(home, '.codex')
    : root === '%APPDATA%' ? env.APPDATA ?? join(home, 'AppData', 'Roaming')
    : root === '%LOCALAPPDATA%' ? env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    : root.startsWith('$') ? env[root.slice(1)] : undefined
}

function expand(token: string, env: Env): string | undefined {
  const base = baseOf(token, env)
  return base && join(base, ...token.split(/[\\/]/).slice(1))
}

// Windows ignores the case of variable names.
const currentEnv = (): Env => Object.fromEntries(Object.entries(process.env)
  .map(([name, value]) => [windows ? name.toUpperCase() : name, value?.trim() || undefined]))

/** The variable that decides where a location starts. */
function rootVariable(token: string, env: Env) {
  const variable = /^[$%](\w+)/.exec(token)?.[1]
  return variable && env[variable] ? variable : windows ? 'USERPROFILE' : 'HOME'
}

/** Runs before anything looks at an expanded location. Joining a path hides what the variable lacks, so this looks at its start. */
function assertFixed(token: string, env: Env) {
  const base = baseOf(token, env)!
  if (!isFixedPath(base)) throw new MovedElsewhere({ variable: rootVariable(token, env), ...(isNetworkPath(base) ? { network: true } : {}) })
}

/** Undefined when there is no such file, null when it is too large. Password managers put a pipe at `.env`, which would block. */
function readSmall(path: string): string | null | undefined {
  const stat = statSync(path, { throwIfNoEntry: false })
  return !stat?.isFile() ? undefined : stat.size > maxBytes ? null : readFileSync(path, 'utf8')
}

/** Data folders of Claude Desktop's third-party mode, which has settings of its own. */
const claude3p = windows
  ? ['%LOCALAPPDATA%\\Claude-3p', '%LOCALAPPDATA%\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Local\\Claude-3p']
  : [darwin ? '~/Library/Application Support/Claude-3p' : '~/.config/Claude-3p']
/** Oh-My-Pi also takes these from `.env` files. Strongest first. */
const ompFolders = ['OMP_CODING_AGENT_DIR', 'PI_CODING_AGENT_DIR', 'OMP_CONFIG_DIR', 'PI_CONFIG_DIR']

/**
 * A file or folder elsewhere on disk that shows the client may read settings this module cannot locate. Those files hold keys,
 * so nothing else from them is returned. `project` is where the client may be started.
 */
function hiddenMove(client: McpClient, env: Env, project?: string): Move | undefined {
  if (client === 'claude-desktop') {
    // The app writes ant-did on its first launch in that mode. The user can switch back, and which mode is on is not documented.
    const at = claude3p.find(folder => existsSync(join(expand(folder, env)!, 'ant-did')))
    return at === undefined ? undefined : { at }
  }
  // This one wins over every .env.
  if (client !== 'oh-my-pi' || env.PI_CODING_AGENT_DIR) return
  for (const at of [...(project && !isNetworkPath(project) ? ['.env'] : []), '~/.omp/agent/.env', '~/.omp/.env', '~/.env']) {
    try {
      const text = readSmall(expand(at, env) ?? join(project!, at))
      if (text === null) return { at, unread: true }
      const values = parseEnv(text ?? ''), variable = ompFolders.find(name => values[name])
      if (variable) return { at, variable }
    } catch { /* Oh-My-Pi skips a file it cannot read, too. */ }
  }
}

export type SettingsFile = { path: string; legacy: boolean }

/** The user-level files this client may read now, best first, and the check to run on the one that is chosen. */
export function settingsFiles(client: McpClient): { files: SettingsFile[]; check: (chosen: SettingsFile, project?: string) => void } {
  const env = currentEnv()
  const tokens = baseUserLocations(windows, { darwin, env })[client]
  const defaults = tokens.flatMap(token => expand(token, env) ?? [])
  let paths = defaults, named = false
  for (const rule of moves[client] ?? []) {
    const unsure = rule.startsWith('?'), token = unsure ? rule.slice(1) : rule
    const variable = /^\$(\w+)/.exec(token)?.[1], at = expand(token, env), folder = /[\\/]$/.test(token)
    if (!at || (variable && (!env[variable] || (unsure && usual(env[variable]))))) continue
    // Never look in a folder of the same name under the current one, and never show the variable's value.
    assertFixed(token, env)
    if (!variable && !existsSync(folder ? at : dirname(at))) continue
    const moved = folder ? defaults.map(path => join(at, basename(path))) : [at]
    if (unsure && !moved.some(path => defaults.some(known => same(path, known)))) {
      throw new MovedElsewhere(variable ? { variable } : { at })
    }
    paths = moved
    named = !folder
    break
  }
  if (paths === defaults) for (const token of tokens) {
    // Where a relative value leads depends on the folder the client starts in.
    if (expand(token, env) !== undefined) assertFixed(token, env)
  }
  const files: SettingsFile[] = []
  for (const path of paths) {
    if (files.some(file => same(file.path, path))) continue
    files.push({ path, legacy: client === 'codewhale' && paths === defaults && path === expand(codewhalePaths.legacy, env) })
  }
  return {
    files,
    check(chosen, project) {
      // A variable that names the file itself wins over everything the client's own files say.
      if (named) return
      const hidden = hiddenMove(client, env, project)
      if (hidden) throw new MovedElsewhere(hidden)
      const expected = chosen.legacy ? files.map(file => file.path) : [chosen.path]
      for (const [name, pattern, variable] of pointers[client] ?? []) for (const folder of new Set(files.map(file => dirname(file.path)))) {
        const text = readSmall(join(folder, name)), at = basename(name)
        if (text === null) throw new MovedElsewhere({ at, unread: true })
        const value = pattern.exec(text ?? '')?.[1]?.trim() ?? ''
        const target = value.replace(/^(["'])(.*?)\1.*$/, '$2').replace(/\s+#.*$/, '')
        if (usual(target)) continue
        const full = resolve(folder, target.replace(/^~(?=[\\/])/, () => homedir()))
        if (!expected.some(path => same(full, path) || same(full, dirname(path)))) throw new MovedElsewhere({ at, variable })
      }
    },
  }
}

/** What would stop a write for this client, for whoever only looks. `legacy`: its older file is the one in use. */
export function movedBy(client: McpClient, legacy: boolean, project?: string): Move | undefined {
  try {
    const { files, check } = settingsFiles(client), chosen = files.find(file => file.legacy === legacy) ?? files[0]
    if (chosen) check(chosen, project)
  } catch (err) {
    // Anything else is a file that cannot be read. The look at the settings beside it says so.
    if (err instanceof MovedElsewhere) return err.move
  }
}
