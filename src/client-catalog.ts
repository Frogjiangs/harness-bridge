import { isSafeConnectorNodePath, localScriptPath } from './connector-path.ts'

/** Shared by the CLI and the panel. No runtime, host or filesystem dependencies. */
export const CLIENT_GROUPS = [
  { id: 'terminal', zh: '终端 Agent', en: 'Terminal agents' },
  { id: 'ide', zh: 'AI IDE', en: 'AI IDEs' },
  { id: 'extension', zh: 'IDE 插件', en: 'IDE extensions' },
  { id: 'orchestrator', zh: '编排器、桌面与通用', en: 'Orchestrators, desktop and general tools' },
] as const

type Group = typeof CLIENT_GROUPS[number]['id']

function client<Id extends string>(id: Id, name: string, group: Group, aliases: readonly string[] = [], format = 'JSON mcpServers') {
  return { id, name, group, aliases, format } as const
}

export const CLIENT_CONNECT_CATALOG = [
  client('claude-code', 'Claude Code', 'terminal', ['claude'], 'CLI / JSON mcpServers'),
  client('codex', 'Codex CLI', 'terminal', ['codex-cli'], 'TOML [mcp_servers.*]'),
  client('gemini-cli', 'Gemini CLI', 'terminal', ['gemini']),
  client('qwen-code', 'Qwen Code', 'terminal', ['qwen']),
  client('opencode', 'OpenCode', 'terminal', [], 'JSON mcp (V1/V2) / mcp.servers (V2)'),
  client('crush', 'Crush', 'terminal', ['charm-crush'], 'JSON mcp (stdio)'),
  client('goose', 'Goose', 'terminal', ['block-goose'], 'YAML extensions'),
  client('droid', 'Factory Droid', 'terminal', ['factory-droid'], 'JSON stdio'),
  client('amp', 'Amp', 'terminal', ['sourcegraph-amp'], 'JSON amp.mcpServers'),
  client('auggie', 'Auggie CLI', 'terminal', ['augment-cli']),
  client('openhands', 'OpenHands', 'terminal'),
  client('mistral-vibe', 'Mistral Vibe', 'terminal', ['vibe'], 'TOML [[mcp_servers]]'),
  client('pi', 'Pi Coding Agent', 'terminal', ['pi-coding-agent', 'pi-mono'], 'JSON mcpServers (pi-mcp-adapter)'),
  client('hermes', 'NousResearch Hermes Agent', 'terminal', ['hermes-agent', 'nous-hermes'], 'YAML mcp_servers'),
  client('oh-my-pi', 'Oh-My-Pi', 'terminal', ['omp'], 'JSON mcpServers (stdio)'),
  client('kimi-cli', 'Kimi Code CLI', 'terminal', ['kimi', 'kimi-code']),
  client('forgecode', 'ForgeCode CLI', 'terminal', ['forge']),
  client('iflow', 'iFlow CLI', 'terminal', ['iflow-cli']),
  client('letta-code', 'Letta Code', 'terminal', ['letta']),
  client('copilot-cli', 'GitHub Copilot CLI', 'terminal', ['github-copilot-cli'], 'JSON mcpServers (stdio)'),
  client('rovo-dev', 'Atlassian Rovo Dev CLI', 'terminal', ['rovodev', 'atlassian-rovo'], 'JSON mcpServers (transport: stdio)'),
  client('amazon-q', 'Amazon Q CLI', 'terminal', ['q-cli', 'amazon-q-cli']),
  client('warp', 'Warp Terminal', 'terminal', ['warp-ai', 'warp-terminal']),
  client('junie-cli', 'Junie CLI', 'terminal', ['junie']),
  client('command-code', 'Command Code', 'terminal', [], 'CLI · mcp add'),
  client('mimo-code', 'MiMo Code', 'terminal', [], 'JSON mcp (local)'),
  client('grok-build', 'Grok Build', 'terminal', [], 'TOML [mcp_servers.*]'),
  client('codewhale', 'Codewhale', 'terminal', [], 'JSON mcpServers / servers'),
  client('nanocoder', 'Nanocoder', 'terminal', [], 'JSON mcpServers (transport: stdio)'),

  client('cursor', 'Cursor', 'ide'),
  client('windsurf', 'Windsurf', 'ide'),
  client('zed', 'Zed', 'ide', [], 'JSON context_servers'),
  client('kiro', 'Kiro', 'ide', ['kiro-cli']),
  client('trae', 'Trae', 'ide'),
  client('void', 'Void', 'ide', ['void-editor']),
  client('qoder', 'Qoder / Qoder CLI', 'ide', ['qoder-cli', 'qoder-ide']),
  client('codebuddy', 'Tencent CodeBuddy', 'ide', ['codebuddy-cli']),

  client('cline', 'Cline', 'extension'),
  client('roo-code', 'Roo Code', 'extension', ['roo']),
  client('kilo-code', 'Kilo Code', 'extension', ['kilo'], 'JSON mcp (local)'),
  client('continue', 'Continue', 'extension', [], 'JSON mcpServers / YAML mcpServers (cn)'),
  client('vscode-copilot', 'VS Code Copilot', 'extension', ['copilot', 'copilot-byok', 'vscode'], 'JSON servers'),
  client('jetbrains-ai', 'JetBrains AI Assistant', 'extension', ['jetbrains']),
  client('augment', 'Augment Code', 'extension', ['augment-code']),
  client('mcphub-nvim', 'Neovim (mcphub.nvim / Avante / CodeCompanion)', 'extension',
    ['neovim', 'nvim', 'avante', 'avante-nvim', 'codecompanion', 'codecompanion-nvim']),

  client('t3', 'T3 Code', 'orchestrator', ['t3-code']),
  client('antigravity', 'Antigravity', 'orchestrator', ['agy']),
  client('openclaw', 'OpenClaw', 'orchestrator', [], 'JSON mcp.servers'),
  client('claude-desktop', 'Claude Desktop', 'orchestrator'),
  client('cherry-studio', 'Cherry Studio', 'orchestrator', ['cherrystudio', 'cherry'], 'JSON mcpServers (stdio)'),
  client('nanobot', 'HKUDS Nanobot', 'orchestrator', ['hkuds-nanobot'], 'JSON tools.mcpServers'),
  client('zeroclaw', 'ZeroClaw', 'orchestrator', [], 'TOML [[mcp.servers]]'),
  client('nanoclaw', 'NanoClaw', 'orchestrator'),
  client('picoclaw', 'PicoClaw', 'orchestrator', [], 'JSON tools.mcp.servers'),
  client('generic', 'Generic MCP', 'orchestrator', [], 'JSON stdio / mcpServers'),
] as const

export type McpClient = typeof CLIENT_CONNECT_CATALOG[number]['id']

export const MCP_CLIENTS = Object.fromEntries(CLIENT_CONNECT_CATALOG.map(c => [c.id, c.name])) as Readonly<Record<McpClient, string>>

export const retired: Partial<Record<McpClient, string>> = { iflow: '2026-04-17', 'roo-code': '2026-05-15' }

export function clientDisplayName(id: McpClient, locale: 'zh' | 'en') {
  const date = retired[id]
  if (!date) return MCP_CLIENTS[id]
  return MCP_CLIENTS[id] + (locale === 'en' ? ' (discontinued ' + date + ')' : '（已停运 ' + date + '）')
}

export function resolveClientId(input: string): McpClient | undefined {
  const key = input.trim().toLowerCase()
  if (key === '赫尔墨斯') return 'hermes'
  return CLIENT_CONNECT_CATALOG.find(c => c.id === key || c.aliases.includes(key))?.id
}

/** The shape of a `--profile` name. The host also refuses reserved names before it touches a record. */
export function isProfileName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,31}$/.test(value)
}

/** Portable Desktop profile name accepted by the host (`assertDeviceProfile` without Node imports). */
export function isDeviceProfileName(value: unknown): value is string {
  return isProfileName(value) && !value.includes('..') &&
    !/[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value) &&
    value !== 't3' && value !== 'default'
}

export interface ClientQuickOptions {
  readonly connectorCliPath?: string
  readonly connectorNodePath?: string
  /** Connect with this name's own saved access instead of pairing by hand. */
  readonly profile?: string
  readonly lang?: 'zh' | 'en'
}

/** Only generate the setup preview. No arbitrary flags or environment variables. */
export function buildClientQuickCommand(client: McpClient, options: ClientQuickOptions = {}): string {
  const { profile } = options
  if (!Object.hasOwn(MCP_CLIENTS, client) || (profile !== undefined && !isProfileName(profile))) return ''
  let node = 'node'
  let entry = options.connectorCliPath ?? 'dsh-bridge.mjs'
  if (entry !== 'dsh-bridge.mjs') {
    const platform = localScriptPath(entry)
    if (!platform) return ''
    const quote = (path: string) => "'" + (platform === 'windows' ? path.replace(/['\u2018-\u201b]/g, '$&$&') : path.replaceAll("'", "'\\''")) + "'"
    if (isSafeConnectorNodePath(options.connectorNodePath, entry)) {
      node = (platform === 'windows' ? '& ' : '') + quote(options.connectorNodePath)
    }
    entry = quote(entry)
  }
  const lang = options.lang === 'en' ? ' --lang en' : options.lang === 'zh' ? ' --lang zh' : ''
  // `init` takes the client's own name as the profile, except for T3.
  const saved = profile === undefined ? '' : ' --remembered' + (profile === client ? '' : ' --profile ' + profile)
  return node + ' ' + entry + ' init --client ' + client + saved + lang
}
