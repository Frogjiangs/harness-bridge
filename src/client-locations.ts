/** Where each client keeps its MCP settings. Shared by the CLI, the panel card and panel writes, so no Node imports. */
import type { McpClient } from './client-catalog.ts'

/** `files` holds paths only. `label` may also name a menu or a setup command. */
export type ClientLocation = { files: string[]; label: string }
export type LocationOptions = { darwin?: boolean; env?: Readonly<Record<string, string | undefined>> }

// On native Windows, cmd launches the system shell.
export const commandCodeCli = (windows: boolean) => windows ? 'cmdc' : 'cmd'

export const codewhalePaths = {
  user: '~/.codewhale/mcp.json', legacy: '~/.deepseek/mcp.json', project: '.codewhale/mcp.json',
}

// The IDE accepts the JSON snippet. Only doctor reads the shared CLI YAML.
export const continuePaths = {
  project: '.continue/mcpServers/dsh-bridge.json', user: '~/.continue/mcpServers/dsh-bridge.json',
  cli: '~/.continue/config.yaml', override: '$CONTINUE_GLOBAL_DIR/config.yaml',
}

// The editor reads only `shared`. The CLI reads the first one that exists, `cli` before `shared`.
export const codebuddyPaths = { shared: '~/.codebuddy/mcp.json', cli: '~/.codebuddy/.mcp.json' }

// VS Code forwards it to its new agent for now. New entries belong in the files listed before it.
export const vscodeLegacyFile = '.vscode/mcp.json'

/** Read by Windsurf until it became Devin Desktop, which ignores it unless discovery is turned on. */
export const windsurfLegacyFile = '~/.codeium/windsurf/mcp_config.json'

/** On Windows, so much as asking whether such a path exists can hang for long and signs in to that computer. */
export const isNetworkPath = (path: string) => /^[\\/]{2}/.test(path)

const isUserToken = (token: string) => /^[~$%]/.test(token)
const tokenName = (token: string) => token.slice(Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\')) + 1)
const usualValue = (value: string) => /^(default|true)?$/i.test(value)

/**
 * Read an environment variable, matching names case-insensitively on Windows. Only a blank value counts as unset:
 * opencode, Crush, Kilo and MiMo Code use a relative or network XDG_CONFIG_HOME as is and never fall back to ~/.config.
 */
export function envValue(env: Readonly<Record<string, string | undefined>>, name: string, windows: boolean): string | undefined {
  const key = name in env || !windows ? name : Object.keys(env).find(key => key.toUpperCase() === name.toUpperCase())
  return key === undefined ? undefined : env[key]?.trim() || undefined
}

/**
 * Single source of truth for rules that move or add a client's user-level settings file, strongest first.
 * - `$NAME/…` applies when that variable is set. Any other path applies when its folder exists.
 * - A final `/` or `\` keeps each default user file name.
 * - `?` marks a rule that cannot be followed safely without checking the default file.
 */
export function userMoveRules(windows: boolean, darwin?: boolean): Partial<Record<McpClient, readonly string[]>> {
  return {
    'claude-code': ['$CLAUDE_CONFIG_DIR/'],
    codex: ['$CODEX_HOME/'],
    'gemini-cli': ['$GEMINI_CLI_HOME/.gemini/'],
    'qwen-code': ['$QWEN_HOME/'],
    opencode: ['$OPENCODE_CONFIG_DIR/', '$XDG_CONFIG_HOME/opencode/'],
    crush: ['$CRUSH_GLOBAL_CONFIG/', '$XDG_CONFIG_HOME/crush/'],
    goose: ['$GOOSE_PATH_ROOT/config/', ...(windows ? [] : ['$XDG_CONFIG_HOME/goose/'])],
    amp: ['$AMP_SETTINGS_FILE', '?$XDG_CONFIG_HOME/amp/'],
    'mistral-vibe': ['$VIBE_HOME/'],
    hermes: ['$HERMES_HOME/'],
    'oh-my-pi': ['?$OMP_PROFILE', '?$PI_PROFILE', '$PI_CODING_AGENT_DIR/', '?$PI_CONFIG_DIR'],
    'kimi-cli': ['$KIMI_CODE_HOME/'],
    forgecode: ['$FORGE_CONFIG/', '~/forge/'],
    'copilot-cli': ['$COPILOT_HOME/'],
    'junie-cli': ['?$JUNIE_MCP_DEFAULT_LOCATIONS', '$JUNIE_HOME/mcp/'],
    // The variables are documented for the CLI only.
    'jetbrains-ai': ['?$JUNIE_MCP_DEFAULT_LOCATIONS', '?$JUNIE_HOME/mcp/'],
    // `baseFiles` follows the MIMOCODE variables, which add folders as well as move them.
    'mimo-code': [],
    'grok-build': ['$GROK_HOME/'],
    codewhale: ['$CODEWHALE_MCP_CONFIG', '$DEEPSEEK_MCP_CONFIG', '?$CODEWHALE_CONFIG_PATH', '?$DEEPSEEK_CONFIG_PATH', '$CODEWHALE_HOME/'],
    windsurf: windows ? [] : ['$XDG_CONFIG_HOME/devin/'],
    // macOS keeps ~/.config/zed whatever the variable says.
    zed: !windows && darwin !== true ? ['$XDG_CONFIG_HOME/zed/'] : [],
    nanocoder: ['$NANOCODER_CONFIG_DIR/', ...(!windows && darwin !== true ? ['$XDG_CONFIG_HOME/nanocoder/'] : [])],
    kiro: ['?$KIRO_HOME/settings/'],
    void: ['~/.void-editor/mcp.json'],
    qoder: ['$QODER_CONFIG_DIR/', '?$QODER_CLI_HOME', '?$QODER_CONFIG_DIR_NAME'],
    codebuddy: ['?$CODEBUDDY_CONFIG_DIR/'],
    cline: ['$CLINE_MCP_SETTINGS_PATH', '$CLINE_DATA_DIR/settings/', '$CLINE_DIR/data/settings/'],
    'kilo-code': ['$XDG_CONFIG_HOME/kilo/'],
    continue: ['$CONTINUE_GLOBAL_DIR/mcpServers/'],
    'vscode-copilot': ['$COPILOT_HOME/'],
    openclaw: ['$OPENCLAW_CONFIG_PATH', '$OPENCLAW_STATE_DIR/', '?$OPENCLAW_PROFILE', '$OPENCLAW_HOME/.openclaw/'],
    // Its pages name only ~/.config on Linux. Electron, which it is built on, follows the variable.
    'claude-desktop': windows ? [
      '%LOCALAPPDATA%\\Claude-Data\\claude_pzs8sxrjxfjjc\\',
      '%LOCALAPPDATA%\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude\\',
    ] : darwin === false ? ['?$XDG_CONFIG_HOME/Claude/'] : [],
    zeroclaw: ['$ZEROCLAW_CONFIG_DIR/', '?$ZEROCLAW_DATA_DIR', '?$ZEROCLAW_WORKSPACE',
      '?/opt/homebrew/var/zeroclaw/', '?/usr/local/var/zeroclaw/'],
    picoclaw: ['$PICOCLAW_CONFIG', '$PICOCLAW_HOME/'],
  }
}

/** Several folders are listed, but the client reads only the first one that exists. */
export function usesFirstFolder(client: McpClient, windows: boolean): boolean {
  return (userMoveRules(windows)[client] ?? []).some(rule => !/^\??\$/.test(rule) && !rule.startsWith('?'))
}

function applyTokenRule(rule: string, baseUserFiles: readonly string[]): string[] {
  if (!/[\\/]$/.test(rule)) return [rule]
  const out: string[] = []
  for (const file of baseUserFiles) {
    const next = rule + tokenName(file)
    if (!out.includes(next)) out.push(next)
  }
  return out
}

function resolveUserTokens(
  rules: readonly string[] | undefined,
  baseUserFiles: readonly string[],
  windows: boolean,
  env: Readonly<Record<string, string | undefined>>,
  unsetExtra?: string,
): { files: string[]; moved: boolean } {
  if (!rules?.length) return { files: [...baseUserFiles], moved: false }
  const preferred: string[] = []
  for (const rule of rules) {
    const unsure = rule.startsWith('?'), token = unsure ? rule.slice(1) : rule
    const variable = /^\$(\w+)/.exec(token)?.[1]
    if (variable) {
      const value = envValue(env, variable, windows)
      if (!value) continue
      if (unsure) {
        if (usualValue(value)) continue
        break
      }
      return { files: applyTokenRule(token, baseUserFiles), moved: true }
    }
    if (!unsure) {
      for (const candidate of applyTokenRule(token, baseUserFiles)) {
        if (!preferred.includes(candidate)) preferred.push(candidate)
      }
    }
  }
  const files = [...preferred]
  for (const file of baseUserFiles) {
    if (!files.includes(file)) files.push(file)
  }
  if (unsetExtra && !files.includes(unsetExtra)) files.push(unsetExtra)
  return { files, moved: false }
}

function replaceUserFiles(files: readonly string[], nextUser: readonly string[]): string[] {
  const firstUser = files.findIndex(isUserToken)
  if (firstUser < 0) return [...files]
  const out: string[] = []
  let inserted = false
  for (let i = 0; i < files.length; i++) {
    if (isUserToken(files[i]!)) {
      if (!inserted) {
        out.push(...nextUser)
        inserted = true
      }
    } else {
      out.push(files[i]!)
    }
  }
  return out
}

function baseFiles(windows: boolean, { darwin, env = {} }: LocationOptions = {}): Record<McpClient, string[]> {
  const junie = ['~/.junie/mcp/mcp.json', '.junie/mcp/mcp.json']
  const mimo = envValue(env, 'MIMOCODE_HOME', windows) ? '$MIMOCODE_HOME/config'
    : envValue(env, 'XDG_CONFIG_HOME', windows) ? '$XDG_CONFIG_HOME/mimocode' : '~/.config/mimocode'
  const mimoDirs = [mimo, ...(envValue(env, 'MIMOCODE_CONFIG_DIR', windows) ? ['$MIMOCODE_CONFIG_DIR'] : []), '.mimocode']
  // The variable moves this folder only. ~/.config/mcp stays where it is.
  const pi = envValue(env, 'PI_CODING_AGENT_DIR', windows) ? '$PI_CODING_AGENT_DIR' : '~/.pi/agent'
  const perSystem = (win: string, linux: string, mac: string) => windows ? [win]
    : [...(darwin !== true ? [linux] : []), ...(darwin !== false ? [mac] : [])]
  return {
    'claude-code': ['.mcp.json', '~/.claude.json'],
    codex: ['$CODEX_HOME/config.toml'],
    'gemini-cli': ['~/.gemini/settings.json', '.gemini/settings.json'],
    'qwen-code': ['~/.qwen/settings.json', '.qwen/settings.json'],
    opencode: ['opencode.json', 'opencode.jsonc', '~/.config/opencode/opencode.json', '~/.config/opencode/opencode.jsonc'],
    crush: ['~/.config/crush/crush.json', '.crush.json'],
    goose: [windows ? '%APPDATA%\\Block\\goose\\config\\config.yaml' : '~/.config/goose/config.yaml'],
    droid: ['~/.factory/mcp.json', '.factory/mcp.json'],
    amp: ['~/.config/amp/settings.json', '~/.config/amp/settings.jsonc', '.amp/settings.json', '.amp/settings.jsonc'],
    auggie: ['~/.augment/settings.json'],
    openhands: [],
    'mistral-vibe': ['~/.vibe/config.toml'],
    pi: ['~/.config/mcp/mcp.json', '.mcp.json', pi + '/mcp.json', '.pi/mcp.json'],
    hermes: [windows ? '%LOCALAPPDATA%\\hermes\\config.yaml' : '~/.hermes/config.yaml'],
    'oh-my-pi': ['~/.omp/agent/mcp.json', '.omp/mcp.json'],
    'kimi-cli': ['~/.kimi-code/mcp.json', '.kimi-code/mcp.json'],
    forgecode: ['.mcp.json', '~/.forge/.mcp.json'],
    iflow: ['~/.iflow/settings.json'],
    'letta-code': [],
    'copilot-cli': ['~/.copilot/mcp-config.json', '.github/mcp.json'],
    'rovo-dev': ['~/.rovodev/mcp.json'],
    'amazon-q': ['~/.aws/amazonq/mcp.json', '.amazonq/mcp.json'],
    warp: ['~/.warp/.mcp.json', '.warp/.mcp.json'],
    'junie-cli': junie,
    'command-code': [],
    'mimo-code': mimoDirs.flatMap(dir => [dir + '/mimocode.jsonc', dir + '/mimocode.json']),
    'grok-build': ['~/.grok/config.toml', '.grok/config.toml'],
    codewhale: [codewhalePaths.user, codewhalePaths.legacy, codewhalePaths.project],
    nanocoder: [...perSystem('%APPDATA%\\nanocoder\\.mcp.json', '~/.config/nanocoder/.mcp.json', '~/Library/Preferences/nanocoder/.mcp.json'), '.mcp.json'],
    cursor: ['.cursor/mcp.json', '~/.cursor/mcp.json'],
    windsurf: [windows ? '%APPDATA%\\devin\\mcp_config.json' : '~/.config/devin/mcp_config.json', '.devin/mcp_config.json'],
    zed: [windows ? '%APPDATA%\\Zed\\settings.json' : '~/.config/zed/settings.json', '.zed/settings.json'],
    kiro: ['~/.kiro/settings/mcp.json', '.kiro/settings/mcp.json'],
    trae: ['.trae/mcp.json'],
    void: [windows ? '%APPDATA%\\void\\mcp_servers.json' : '~/.config/void/mcp_servers.json'],
    qoder: ['~/.qoder/settings.json', '.qoder/settings.json'],
    codebuddy: [codebuddyPaths.shared, codebuddyPaths.cli],
    cline: ['~/.cline/data/settings/cline_mcp_settings.json'],
    'roo-code': ['.roo/mcp.json'],
    'kilo-code': ['~/.config/kilo/kilo.jsonc', '.kilo/kilo.json'],
    continue: [continuePaths.project, continuePaths.user],
    'vscode-copilot': ['~/.copilot/mcp-config.json', '.mcp.json', vscodeLegacyFile],
    'jetbrains-ai': junie,
    augment: ['~/.augment/settings.json'],
    'mcphub-nvim': ['~/.config/mcphub/servers.json'],
    t3: [],
    antigravity: ['~/.gemini/config/mcp_config.json'],
    openclaw: ['~/.openclaw/openclaw.json'],
    'claude-desktop': perSystem('%APPDATA%\\Claude\\claude_desktop_config.json', '~/.config/Claude/claude_desktop_config.json',
      '~/Library/Application Support/Claude/claude_desktop_config.json'),
    'cherry-studio': [],
    nanobot: ['~/.nanobot/config.json'],
    zeroclaw: ['~/.zeroclaw/config.toml'],
    nanoclaw: ['mcp.json', '.mcp.json'],
    picoclaw: ['~/.picoclaw/config.json'],
    generic: [],
  }
}

/** Default user-level candidate tokens before applying `userMoveRules`. Used by `client-config-moves.ts`. */
export function baseUserLocations(windows: boolean, options: LocationOptions = {}): Record<McpClient, string[]> {
  const all = baseFiles(windows, options)
  return Object.fromEntries(
    (Object.entries(all) as [McpClient, string[]][]).map(([id, files]) => [id, files.filter(isUserToken)]),
  ) as Record<McpClient, string[]>
}

const unsetDisplayExtras: Partial<Record<McpClient, string>> = {
  'kimi-cli': '$KIMI_CODE_HOME/mcp.json',
  'copilot-cli': '$COPILOT_HOME/mcp-config.json',
}

export function clientLocations(windows: boolean, t: (zh: string, en: string) => string,
  { darwin, env = {} }: LocationOptions = {}): Record<McpClient, ClientLocation> {
  const or = t(' 或 ', ' or ')
  const manual = (label: string) => ({ files: [], label })
  const at = (files: string[], describe = (paths: string) => paths) => ({ files, label: describe(files.join(or)) })
  const legacy = (file: string, old: string) => ({
    files: [file, old], label: file + t(`（旧版 ${old}）`, ` (legacy ${old})`),
  })
  const raw = baseFiles(windows, { darwin, env })
  const rules = userMoveRules(windows, darwin)
  const resolved = (id: McpClient) => {
    const base = raw[id]
    const user = base.filter(isUserToken)
    const { files: nextUser, moved } = resolveUserTokens(rules[id], user, windows, env, unsetDisplayExtras[id])
    return { files: replaceUserFiles(base, nextUser), user: nextUser, moved }
  }
  const cw = resolved('codewhale')
  const vscode = resolved('vscode-copilot').files
  const codewhaleUserLabel = cw.moved
    ? cw.user.join(or)
    : codewhalePaths.user + t(`（不存在时才读 ${codewhalePaths.legacy}）`, ` (fallback only if missing: ${codewhalePaths.legacy})`)
  return {
    'claude-code': at(resolved('claude-code').files, paths => 'claude mcp add / ' + paths.replace(or, ' / ')),
    codex: at(resolved('codex').files),
    'gemini-cli': at(resolved('gemini-cli').files),
    'qwen-code': at(resolved('qwen-code').files),
    opencode: at(resolved('opencode').files),
    crush: at(resolved('crush').files),
    goose: at(resolved('goose').files),
    droid: at(resolved('droid').files),
    amp: at(resolved('amp').files),
    auggie: at(resolved('auggie').files),
    openhands: manual('OpenHands Customize → MCP Servers → Add custom server'),
    'mistral-vibe': at(resolved('mistral-vibe').files),
    pi: at(resolved('pi').files),
    hermes: at(resolved('hermes').files),
    'oh-my-pi': at(resolved('oh-my-pi').files),
    'kimi-cli': at(resolved('kimi-cli').files),
    forgecode: at(resolved('forgecode').files),
    iflow: at(resolved('iflow').files),
    'letta-code': manual(t('Letta 的 mcpServers 配置', 'Letta mcpServers settings')),
    'copilot-cli': at(resolved('copilot-cli').files),
    'rovo-dev': at(resolved('rovo-dev').files),
    'amazon-q': at(resolved('amazon-q').files),
    warp: at(resolved('warp').files, paths => paths + or + 'Settings → Agents → MCP servers'),
    'junie-cli': at(resolved('junie-cli').files),
    'command-code': manual(t('仅手动配置，运行 ', 'Manual setup only with ') + commandCodeCli(windows) + ' mcp add'),
    'mimo-code': at(resolved('mimo-code').files),
    'grok-build': at(resolved('grok-build').files),
    codewhale: {
      files: cw.files,
      label: codewhaleUserLabel + or + codewhalePaths.project + t('（项目需批准）', ' (project approval required)'),
    },
    nanocoder: at(resolved('nanocoder').files),
    cursor: at(resolved('cursor').files),
    windsurf: at(resolved('windsurf').files),
    zed: at(resolved('zed').files),
    kiro: at(resolved('kiro').files),
    trae: at(resolved('trae').files),
    void: at(resolved('void').files),
    qoder: at(resolved('qoder').files),
    codebuddy: at(resolved('codebuddy').files, paths => paths + t('（只有命令行版读）', ' (CLI only)')),
    cline: at(resolved('cline').files, paths => 'Cline → MCP Servers / CLI: ' + paths),
    'roo-code': at(resolved('roo-code').files),
    'kilo-code': at(resolved('kilo-code').files),
    continue: at(resolved('continue').files, paths =>
      t('IDE 插件（VS Code、JetBrains，Agent Mode）', 'IDE extension (VS Code/JetBrains, Agent Mode)') +
      ' · ' + paths + ' / Continue CLI (cn) · ' + continuePaths.cli +
      t(`（设置 CONTINUE_GLOBAL_DIR 时改用 ${continuePaths.override}）`, ` (use ${continuePaths.override} when CONTINUE_GLOBAL_DIR is set)`)),
    'vscode-copilot': {
      files: vscode,
      label: vscode.filter(file => file !== vscodeLegacyFile).join(or) + t(`（旧版 ${vscodeLegacyFile}）`, ` (legacy ${vscodeLegacyFile})`),
    },
    'jetbrains-ai': at(resolved('jetbrains-ai').files),
    augment: at(resolved('augment').files),
    'mcphub-nvim': at(resolved('mcphub-nvim').files),
    t3: manual(t('T3 设置 → Tools', 'T3 Settings → Tools')),
    antigravity: at(resolved('antigravity').files, paths => paths + ' (stdio)'),
    openclaw: at(resolved('openclaw').files),
    'claude-desktop': at(resolved('claude-desktop').files),
    'cherry-studio': manual(t('设置 → MCP 服务器 → 从 JSON 导入', 'Settings → MCP Servers → Import from JSON')),
    nanobot: at(resolved('nanobot').files),
    zeroclaw: at(resolved('zeroclaw').files),
    nanoclaw: legacy('mcp.json', '.mcp.json'),
    picoclaw: at(resolved('picoclaw').files),
    generic: manual(t('客户端的 MCP 设置', 'Client MCP settings')),
  }
}
