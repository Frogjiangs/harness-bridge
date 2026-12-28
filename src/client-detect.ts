/** Pure read-only local client detection. Zero writes, zero network, zero secret/body reads. */
import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { normalizeCliLocale, resolveCliLocale, type CliLocale } from './cli-i18n.ts'
import { CLIENT_CONNECT_CATALOG, type McpClient } from './client-catalog.ts'
import { extraArgument, unknownOption } from './cli-display.ts'
import { FILE_CLIENTS, type InitDefaults } from './client-config-gen.ts'
import { isFixedPath } from './client-config-moves.ts'
import { clientLocations, continuePaths, envValue, vscodeLegacyFile, type ClientLocation } from './client-locations.ts'
import { assertProfile } from './dsh-home.ts'

export type DetectStatus = 'configured' | 'detected' | 'attention'
export type ClientReportRow = {
  id: McpClient; name: string; group: string; status: string; label: string
  location: string; visibleAt: string[]; unknownAt: string[]; advice: string[]
}
export type DetectedClient = {
  id: McpClient; name: string; group: string; status: DetectStatus
  matchedPaths: string[]; visibleAt: string[]; unknownAt: string[]
  writable: boolean; command: string; advice: string[]
}
export type ClientDetectReport = {
  version: number; detectedCount: number; configuredCount: number; attentionCount: number
  clients: DetectedClient[]
}
export type DetectContext = {
  home?: string; cwd?: string; env?: Readonly<Record<string, string | undefined>>
  windows?: boolean; darwin?: boolean
}
export type DetectCliOptions = {
  help?: boolean; json: boolean; remembered: boolean; profile?: string
  locale: CliLocale; windows: boolean; explicitPlatform: boolean
}

const ACTIONABLE_ADVICE: readonly RegExp[] = [
  /Both mimocode\.json and mimocode\.jsonc|同时存在 mimocode\.json 和 mimocode\.jsonc/,
  /Claude Code ignores mcpServers here|Claude Code 会忽略这里的 mcpServers/,
  /has a disabled Bridge entry|中的桥接条目已停用/,
  /cuts the launch command at spaces|会在空格处截断启动命令/,
  /pi-mcp-adapter/,
  /(?:timeout|toolTimeout|toolTimeoutMs|requestTimeoutMs|RUN_MCP_TIMEOUT_MS|tool_timeout_secs?)(?::| =)\s*"?\d+/i,
  /this old location|这个旧位置|this old file|这个旧文件/,
  /load the bridge twice|可能重复加载/,
  /cn requires mcpServers to be a YAML list|cn 要求 mcpServers 使用 YAML 列表/,
  /uses only one key, servers or mcpServers|只使用 servers 或 mcpServers/,
  /file format and read permissions manually|请手动核对文件格式和读取权限/,
  /Check which settings file it really uses|请核对它实际用的是哪份配置/,
]
const STATIC_ADVICE: readonly RegExp[] = [
  /junie-cli (?:and|和) jetbrains-ai/,
  /Read-only guide\. In the project directory|仅提供只读指引。请在项目目录检查配置/,
  /shut down on \d{4}-\d{2}-\d{2}|已于 \d{4}-\d{2}-\d{2} 停止服务/,
  /not been actively maintained since \d{4}-\d{2}-\d{2}|自 \d{4}-\d{2}-\d{2} 起官方不再积极维护/,
  /is no longer maintained|已停止维护/,
  /The new Void does not read this file|新版 Void 不读这个文件/,
  /is the Auggie CLI configuration|是 Auggie CLI 的配置/,
]
const HOME_ENV_DIRS = new Set([
  '$CLAUDE_CONFIG_DIR', '$VIBE_HOME', '$CODEX_HOME', '$QWEN_HOME', '$OPENCODE_CONFIG_DIR', '$CRUSH_GLOBAL_CONFIG',
  '$HERMES_HOME', '$PI_CODING_AGENT_DIR', '$KIMI_CODE_HOME', '$FORGE_CONFIG',
  '$COPILOT_HOME', '$CONTINUE_GLOBAL_DIR', '$GROK_HOME', '$CODEWHALE_HOME',
  '$NANOCODER_CONFIG_DIR', '$QODER_CONFIG_DIR', '$OPENCLAW_STATE_DIR', '$ZEROCLAW_CONFIG_DIR',
  '$PICOCLAW_HOME',
])
const EXTRA_DIRS: Partial<Record<McpClient, readonly string[]>> = {
  'claude-code': ['~/.claude'], trae: ['~/.trae'],
}

export const isActionableAdvice = (text: string): boolean => ACTIONABLE_ADVICE.some(re => re.test(text))
export const hasClientIssue = (row: Pick<ClientReportRow, 'unknownAt' | 'advice'>): boolean =>
  row.unknownAt.length > 0 || row.advice.some(isActionableAdvice)

export const normPathKey = (p: string, win: boolean) => {
  const cleaned = resolve(p).replace(/[\\/]+$/, '') || resolve(p)
  return win ? cleaned.toLowerCase() : cleaned
}

function genericDirSet(home: string, cwd: string, env: Readonly<Record<string, string | undefined>>, win: boolean) {
  const out = new Set<string>()
  const raw = [
    home, cwd, parsePath(home).root, parsePath(cwd).root,
    join(home, '.config'), join(home, '.local'), join(home, '.local', 'share'),
    join(home, 'AppData'), join(home, 'AppData', 'Roaming'), join(home, 'AppData', 'Local'),
    join(home, 'Library'), join(home, 'Library', 'Preferences'), join(home, 'Library', 'Application Support'),
    join(home, '.aws'), join(cwd, '.github'), join(cwd, '.vscode'),
    envValue(env, 'XDG_CONFIG_HOME', win), envValue(env, 'APPDATA', win), envValue(env, 'LOCALAPPDATA', win),
    envValue(env, 'APPDATA', win) ? join(envValue(env, 'APPDATA', win)!, 'Block') : join(home, 'AppData', 'Roaming', 'Block'),
  ]
  for (const item of raw) {
    if (item && isFixedPath(item)) out.add(normPathKey(item, win))
  }
  return out
}

function isInside(base: string, target: string, win: boolean): boolean {
  const rel = relative(normPathKey(base, win), normPathKey(target, win))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

// Walk every segment with lstatSync; never follow symlinks or directory junctions.
function walkSegments(base: string, segments: readonly string[]) {
  let stat: ReturnType<typeof lstatSync>
  try { stat = lstatSync(base) } catch { return undefined }
  if (stat.isSymbolicLink()) return undefined
  let cur = base
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !stat.isDirectory()) return undefined
    cur = join(cur, seg)
    try { stat = lstatSync(cur) } catch { return undefined }
    if (stat.isSymbolicLink()) return undefined
  }
  return { path: cur, stat }
}

export function resolveTokenRoot(
  root: string, home: string, cwd: string, env: Readonly<Record<string, string | undefined>>, win: boolean,
): string | undefined {
  switch (root) {
    case '~': return home
    case '$CODEX_HOME': return envValue(env, 'CODEX_HOME', win) ?? join(home, '.codex')
    case '%APPDATA%': return envValue(env, 'APPDATA', win) ?? join(home, 'AppData', 'Roaming')
    case '%LOCALAPPDATA%': return envValue(env, 'LOCALAPPDATA', win) ?? join(home, 'AppData', 'Local')
    case '$XDG_CONFIG_HOME': return envValue(env, 'XDG_CONFIG_HOME', win)
    default: return root.startsWith('$') ? envValue(env, root.slice(1), win) : cwd
  }
}

/** Deduplicate symbolic path tokens that resolve to the same physical path, preferring user/global tokens over relative ones. */
export function dedupePathTokens(
  tokens: readonly string[], home: string, cwd: string, env: Readonly<Record<string, string | undefined>>, win: boolean,
): string[] {
  const userKeys = new Set<string>()
  const entries = tokens.map(token => {
    const [root, ...parts] = token.split(/[\\/]/)
    const user = /^[~$%]/.test(token)
    const base = resolveTokenRoot(root, home, cwd, env, win)
    const key = base && isFixedPath(base)
      ? normPathKey(join(base, ...(user ? parts : [root, ...parts])), win)
      : undefined
    if (key && user) userKeys.add(key)
    return { token, key, user }
  })
  const seen = new Set<string>()
  const out: string[] = []
  for (const { token, key, user } of entries) {
    if (key) {
      if (!user && userKeys.has(key)) continue
      if (seen.has(key)) continue
      seen.add(key)
    }
    out.push(token)
  }
  return out
}

function probeToken(
  token: string, kind: 'dir' | 'file', home: string, cwd: string,
  env: Readonly<Record<string, string | undefined>>, win: boolean, generic: Set<string>,
): string | undefined {
  const [root, ...parts] = token.split(/[\\/]/)
  const isSpecial = root === '~' || root.startsWith('$') || (root.startsWith('%') && root.endsWith('%'))
  const base = resolveTokenRoot(root, home, cwd, env, win)
  if (!base || !isFixedPath(base)) return undefined
  let start = base
  let steps = isSpecial ? parts : [root, ...parts]
  if (isSpecial && root !== '~') {
    const anchor = isInside(home, base, win) ? home : isInside(cwd, base, win) ? cwd : undefined
    if (anchor) {
      start = anchor
      steps = [...relative(anchor, base).split(sep).filter(Boolean), ...steps]
    }
  }
  const hit = walkSegments(start, steps)
  if (!hit) return undefined
  if (kind === 'file') return hit.stat.isFile() ? hit.path : undefined
  return hit.stat.isDirectory() && !generic.has(normPathKey(hit.path, win)) ? hit.path : undefined
}

const SHARED_PROJECT_FILES = new Set(['.mcp.json', 'mcp.json'])
const GENERIC_NON_MARKER_FILES = new Set([...SHARED_PROJECT_FILES, '~/.config/mcp/mcp.json'])
const isSharedProjectFile = (p: string) => SHARED_PROJECT_FILES.has(p.replaceAll('\\', '/'))

const displayToken = (token: string, env: Readonly<Record<string, string | undefined>>) =>
  !env.CODEX_HOME?.trim() && (token === '$CODEX_HOME' || token.startsWith('$CODEX_HOME/'))
    ? '~/.codex' + token.slice('$CODEX_HOME'.length) : token

function exclusiveDirOf(file: string): string | undefined {
  const norm = file.replaceAll('\\', '/')
  if (norm === '.mcp.json' || norm === 'mcp.json') return undefined
  const [root, ...rest] = norm.split('/')
  if (rest.length === 0) return undefined
  if (rest.length === 1) {
    if (root === '~' || root === '%APPDATA%' || root === '%LOCALAPPDATA%') return undefined
    if (root.startsWith('$')) return HOME_ENV_DIRS.has(root) ? root : undefined
    return root === '.vscode' || root === '.github' ? undefined : root
  }
  if (root === '~') {
    if (rest[0] === '.config') return rest[1] === 'mcp' ? undefined : `~/${rest[0]}/${rest[1]}`
    if (rest[0] === 'Library') return rest.length >= 3 ? `~/${rest[0]}/${rest[1]}/${rest[2]}` : undefined
    if (rest[0] === '.aws') return rest[1] === 'amazonq' ? '~/.aws/amazonq' : undefined
    if (rest[0] === '.gemini' && rest[1] === 'config') return '~/.gemini/config'
    // ~/forge is too common a folder name to prove anything. Its .mcp.json still counts.
    return rest[0] === '.deepseek' || rest[0] === 'forge' ? undefined : `~/${rest[0]}`
  }
  if (root === '%APPDATA%' || root === '%LOCALAPPDATA%') {
    if (rest[0] === 'Packages' || rest[0] === 'Claude-Data') return `${root}\\${rest.slice(0, -1).join('\\')}`
    return rest[0] === 'Block' ? (rest[1] ? `${root}\\Block\\${rest[1]}` : undefined) : `${root}\\${rest[0]}`
  }
  if (root === '$XDG_CONFIG_HOME' || root === '$MIMOCODE_HOME') return `${root}/${rest[0]}`
  if (root.startsWith('$')) return HOME_ENV_DIRS.has(root) ? root : `${root}/${rest.slice(0, -1).join('/')}`
  return root === '.vscode' || root === '.github' ? undefined : root
}

/** Return symbolic path tokens (never raw host paths) proving this client exists locally or in cwd. */
export function findClientMarkers(id: McpClient, location: ClientLocation, ctx: DetectContext = {}): string[] {
  if (id === 'jetbrains-ai') return []
  const home = ctx.home ?? homedir(), cwd = ctx.cwd ?? process.cwd(), env = ctx.env ?? process.env
  const win = ctx.windows ?? process.platform === 'win32'
  const generic = genericDirSet(home, cwd, env, win)
  // VS Code shares ~/.copilot with Copilot CLI. Only its own old file shows that it is here.
  const rawFiles = location.files.filter(file => id !== 'vscode-copilot' || file === vscodeLegacyFile)
  if (id === 'continue') rawFiles.push(envValue(env, 'CONTINUE_GLOBAL_DIR', win) ? continuePaths.override : continuePaths.cli)
  const files = dedupePathTokens(rawFiles, home, cwd, env, win)

  const matched: string[] = [], seen = new Set<string>()
  const record = (token: string, resolved: string) => {
    const key = normPathKey(resolved, win)
    if (seen.has(key)) return
    seen.add(key)
    matched.push(displayToken(token, env))
  }
  for (const file of files) {
    const norm = file.replaceAll('\\', '/')
    if (GENERIC_NON_MARKER_FILES.has(norm)) continue
    const hit = probeToken(file, 'file', home, cwd, env, win, generic)
    if (hit) record(file, hit)
  }
  // ~/.gemini is shared with other Gemini/Antigravity tools; detect gemini-cli by its own settings.json only.
  if (id === 'gemini-cli') return matched
  const dirs = new Set<string>(EXTRA_DIRS[id] ?? [])
  for (const file of files) { const dir = exclusiveDirOf(file); if (dir) dirs.add(dir) }
  for (const dir of dirs) {
    const hit = probeToken(dir, 'dir', home, cwd, env, win, generic)
    if (!hit) continue
    const prefix = normPathKey(hit, win) + sep
    if ([...seen].some(p => p.startsWith(prefix))) continue
    record(dir, hit)
  }
  return matched
}

function isSharedOnlyEvidence(row: Pick<ClientReportRow, 'visibleAt' | 'unknownAt' | 'advice'>): boolean {
  if (row.visibleAt.length || row.unknownAt.length) {
    // Only an actual Bridge entry in the shared user file is evidence for Pi.
    return row.visibleAt.every(isSharedProjectFile) &&
      row.unknownAt.every(file => GENERIC_NON_MARKER_FILES.has(file.replaceAll('\\', '/')))
  }
  const actionable = row.advice.filter(isActionableAdvice)
  return actionable.length > 0 && actionable.every(a => /^\.?mcp\.json\s*·/.test(a))
}

export function classifyDetectedClient(
  row: ClientReportRow, location: ClientLocation, ctx: DetectContext = {},
): { status: DetectStatus; markers: string[] } | undefined {
  const markers = findClientMarkers(row.id, location, ctx)
  // A skipped ~/.cursor junction alone was never evidence of a local installation.
  if (row.id === 'cursor' && !markers.length && !row.visibleAt.length && row.unknownAt.every(file => file.startsWith('~/'))) return
  if (row.id !== 'claude-code' && markers.length === 0 && isSharedOnlyEvidence(row)) return undefined
  const issue = hasClientIssue(row) || row.status === 'unknown'
  const status: DetectStatus | undefined = issue ? 'attention'
    : row.status === 'config_visible' ? 'configured' : markers.length ? 'detected' : undefined
  return status ? { status, markers } : undefined
}

type BuildOptions = Pick<DetectCliOptions, 'remembered' | 'profile' | 'locale' | 'windows' | 'explicitPlatform'> & { saved?: readonly string[] }

function buildInitCommand(
  id: McpClient, opts: BuildOptions,
): string {
  const parts = ['node', 'dsh-bridge.mjs', 'init', '--client', id]
  if (opts.remembered || opts.profile !== undefined || opts.saved?.includes(id)) parts.push('--remembered')
  if (opts.profile === 'auto') parts.push('--profile', id)
  else if (opts.profile !== undefined) parts.push('--profile', opts.profile)
  if (opts.explicitPlatform) parts.push('--platform', opts.windows ? 'win32' : 'posix')
  parts.push('--lang', opts.locale)
  return parts.join(' ')
}

export function buildClientDetectReport(
  report: { clients: readonly ClientReportRow[] },
  opts: BuildOptions,
  ctx: DetectContext = {},
): ClientDetectReport {
  const t = (zh: string, en: string) => opts.locale === 'en' ? en : zh
  const env = ctx.env ?? process.env
  const darwin = ctx.darwin ?? (opts.explicitPlatform && opts.windows ? false : process.platform === 'darwin')
  const locations = clientLocations(opts.windows, t, { darwin, env })
  const detectCtx: DetectContext = { ...ctx, env, windows: opts.windows, darwin }
  const clients: DetectedClient[] = []
  let configuredCount = 0, detectedCount = 0, attentionCount = 0

  for (const row of report.clients) {
    const classified = classifyDetectedClient(row, locations[row.id], detectCtx)
    if (!classified) continue
    const { status, markers } = classified
    if (status === 'configured') configuredCount++
    else if (status === 'detected') detectedCount++
    else attentionCount++
    const visible = row.visibleAt.map(p => displayToken(p, env))
    const unknown = row.unknownAt.map(p => displayToken(p, env))
    const home = ctx.home ?? homedir(), cwd = ctx.cwd ?? process.cwd()
    const rawPaths = dedupePathTokens(
      status === 'configured' ? [...new Set(visible)]
        : status === 'attention' ? [...new Set([...unknown, ...visible, ...markers])] : markers,
      home, cwd, env, opts.windows,
    )
    const actionable = row.advice.filter(isActionableAdvice)
    clients.push({
      id: row.id, name: row.name, group: row.group, status,
      matchedPaths: rawPaths.length ? rawPaths : [row.location],
      visibleAt: [...row.visibleAt], unknownAt: [...row.unknownAt],
      writable: FILE_CLIENTS.includes(row.id),
      command: buildInitCommand(row.id, opts),
      advice: status === 'attention' ? (actionable.length ? actionable : [...row.advice])
        : status === 'configured' ? row.advice.filter(a => !STATIC_ADVICE.some(re => re.test(a))) : [],
    })
  }
  return { version: 1, detectedCount, configuredCount, attentionCount, clients }
}

export function parseClientDetectArgs(args: string[], defaults: Pick<InitDefaults, 'windows' | 'language'>): DetectCliOptions {
  const locale = resolveCliLocale(args, { HB_LANG: normalizeCliLocale(defaults.language) ?? 'zh' })
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const options = {
    detect: { type: 'boolean' }, json: { type: 'boolean' }, remembered: { type: 'boolean' },
    profile: { type: 'string' }, lang: { type: 'string' }, platform: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } as const
  let parsed: ReturnType<typeof parseArgs<{ args: string[]; options: typeof options; strict: true; allowPositionals: true; tokens: true }>>
  try {
    parsed = parseArgs({ args, options, strict: true, allowPositionals: true, tokens: true })
  } catch (error) {
    const near = unknownOption(error, Object.keys(options), locale === 'en')
    if (near) throw Error(near)
    const option = error instanceof Error ? error.message.match(/--[a-z-]+/i)?.[0] : undefined
    const flag = option && Object.hasOwn(options, option.slice(2)) ? option : undefined
    throw Error(t(
      `${flag ?? '参数'} 不能与 --detect 一起使用或缺少值。--detect 只能搭配 --json、--remembered、--profile、--lang 或 --platform。`,
      `${flag ?? 'Option'} cannot be used with --detect or is missing a value. Only --json, --remembered, --profile, --lang and --platform can accompany --detect.`))
  }
  if (parsed.positionals.length) throw Error(extraArgument(locale === 'en'))
  const seen = new Set<string>()
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name)) throw Error(t(`--${token.name} 只能指定一次。`, `Specify --${token.name} only once.`))
    seen.add(token.name)
  }
  const { values: v } = parsed
  if (v.lang !== undefined && v.lang !== 'en' && v.lang !== 'zh') throw Error(t('--lang 只支持 en 或 zh。', 'Use --lang en or --lang zh.'))
  if (v.platform !== undefined && v.platform !== 'win32' && v.platform !== 'posix') throw Error(t('--platform 只支持 win32 或 posix。', 'Use --platform win32 or --platform posix.'))
  const windows = v.platform === undefined ? defaults.windows : v.platform === 'win32'
  if (v.help) return { help: true, json: !!v.json, remembered: !!v.remembered, profile: v.profile, locale, windows, explicitPlatform: v.platform !== undefined }
  if (v.profile !== undefined && v.profile !== 'auto') {
    try { assertProfile(v.profile) } catch {
      throw Error(t('--profile 须为 auto，或 1–32 位小写字母、数字、点、下划线或短横线（以字母或数字开头，不含连点、尾点或 Windows 保留名）。',
        'Use auto or 1–32 lowercase letters, digits, ., _ or - for --profile (start with a letter or digit; avoid consecutive/trailing dots and Windows reserved names).'))
    }
  }
  return {
    json: !!v.json, remembered: !!v.remembered || v.profile !== undefined,
    profile: v.profile, locale, windows, explicitPlatform: v.platform !== undefined,
  }
}

export function formatClientDetect(report: ClientDetectReport, locale: CliLocale): string {
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const lines = [t(
    `本地客户端检测 · 已配置 ${report.configuredCount} · 已检测到（待接入） ${report.detectedCount} · 需处理 ${report.attentionCount}（纯只读，未修改任何配置）`,
    `Local client detection · Configured ${report.configuredCount} · Detected (ready to set up) ${report.detectedCount} · Needs attention ${report.attentionCount} (read-only, no files modified)`)]
  if (!report.clients.length) {
    lines.push(
      t('未在本机或当前项目检测到已配置或存在专属配置目录/文件的客户端。',
        'No configured clients or exclusive client config directories/files were detected on this machine or project.'),
      t(`提示：仅手动配置或尚未初始化的客户端不会自动列出，运行以下命令查看全部 ${CLIENT_CONNECT_CATALOG.length} 款支持客户端：`,
        `Tip: Manual-only or uninitialized clients are not listed automatically. Run the following to view all ${CLIENT_CONNECT_CATALOG.length} supported clients:`),
      '  node dsh-bridge.mjs init --list --lang ' + locale)
    return lines.join('\n')
  }
  const groups: readonly [DetectStatus, string, string][] = [
    ['configured', '已配置', 'Configured'],
    ['detected', '已检测到（待接入）', 'Detected (ready to set up)'],
    ['attention', '需处理（冲突/损坏）', 'Needs attention (conflicts/errors)'],
  ]
  for (const [status, zh, en] of groups) {
    const rows = report.clients.filter(c => c.status === status)
    if (!rows.length) continue
    lines.push('', `${t(zh, en)} (${rows.length})`)
    for (const c of rows) {
      lines.push(`  ${c.name} [${c.id}] · ${c.matchedPaths.join(', ')}`)
      for (const note of c.advice) lines.push(`    ${note}`)
      if (status !== 'configured') lines.push(`    ${c.command}`)
    }
  }
  // On lines of their own: each command above is copied whole.
  const editable = report.clients.filter(c => c.status !== 'configured' && c.writable)
  if (editable.length) {
    const names = editable.map(c => c.name)
    lines.push('', t(`以上命令只打印配置。要直接写进文件，在命令后加 --config "<配置文件的绝对路径>" --write，可用于：${names.join('、')}。`,
      `These commands only print settings. To edit a file instead, add --config "<absolute path of the file>" --write. This works for: ${names.join(', ')}.`))
    if (editable.some(c => c.id === 'claude-code')) {
      lines.push(t('Claude Code 写的是项目里的 .mcp.json，还要加 --project。', 'For Claude Code, the file is the .mcp.json of a project. Also add --project.'))
    }
  }
  return lines.join('\n')
}
