/** MCP setup templates. Only the CLI resolves the runtime, home, entry point and file operations. */
import { posix } from 'node:path'
import { parseArgs } from 'node:util'
import { normalizeCliLocale, resolveCliLocale } from './cli-i18n.ts'
import { continueYamlHint, extraArgument, strayClient, unknownClient, unknownOption } from './cli-display.ts'
import { CLIENT_CONNECT_CATALOG, CLIENT_GROUPS, MCP_CLIENTS, clientDisplayName, retired, resolveClientId, unmaintained, type McpClient } from './client-catalog.ts'
import { clientLocations, codewhalePaths, commandCodeCli, vscodeLegacyFile, windsurfLegacyFile } from './client-locations.ts'
import { assertProfile } from './dsh-home.ts'

export { resolveClientId }

const clients = CLIENT_CONNECT_CATALOG.map(c => c.id)
type Runtime = { command: string; runAsNode: boolean }
export type InitDefaults = {
  runtime: Runtime
  checkRuntime?: (command: string, explicit: boolean) => void
  entryPath: string
  dshHome: string
  customHome: boolean
  windows: boolean
  locationOptions?: Parameters<typeof clientLocations>[2]
  language?: string
  /** Tools that already have saved access in this computer's DSH, by client ID. Reads the disk. */
  saved?: () => readonly string[]
}

const serverName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
// Smart Flash refuses a whole shared file with one of these keys, even when quoted.
// It accepts other letter cases. The bridge refuses those too, as its own naming rule.
const prototypeKey = /^(?:__proto__|constructor|prototype)$/i
const yamlKeys = ['true', 'false', 'null']
// T3 resets its whole settings file to the defaults when it cannot read one value.
const t3Name = /^(?!t3-code(?:-direct)?$)[a-z][a-z0-9_-]{0,47}$/

/** Shared with the original T3 panel, including its Electron fallback. */
export function stdioServer(runtime: Runtime, entry: string, flags: string[], dshHome: string) {
  const env: { DSH_HOME: string; ELECTRON_RUN_AS_NODE?: '1' } = { DSH_HOME: dshHome }
  if (runtime.runAsNode) env.ELECTRON_RUN_AS_NODE = '1'
  return { command: runtime.command, args: [entry, ...flags], env }
}

const initOptions = {
  client: { type: 'string' }, remembered: { type: 'boolean' }, workspace: { type: 'string' },
  profile: { type: 'string' }, name: { type: 'string' }, lang: { type: 'string' },
  node: { type: 'string' }, entry: { type: 'string' }, project: { type: 'boolean' },
  list: { type: 'boolean' }, platform: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  config: { type: 'string' }, 'dry-run': { type: 'boolean' }, write: { type: 'boolean' }, remove: { type: 'boolean' },
} as const

// Only unambiguous, complete file templates. Keep UI imports and alternate schemas manual.
export const FILE_CLIENTS: readonly McpClient[] = [
  'claude-code', 'codex', 'gemini-cli', 'qwen-code', 'opencode', 'crush', 'amp', 'auggie', 'hermes',
  'oh-my-pi', 'kimi-cli', 'forgecode', 'iflow', 'copilot-cli', 'rovo-dev', 'amazon-q', 'warp',
  'junie-cli', 'mimo-code', 'grok-build', 'codewhale', 'nanocoder',
  'cursor', 'windsurf', 'kiro', 'trae', 'void', 'qoder', 'codebuddy', 'cline', 'roo-code',
  'kilo-code', 'continue', 'vscode-copilot', 'jetbrains-ai', 'augment', 'mcphub-nvim',
  't3', 'antigravity', 'openclaw', 'claude-desktop', 'nanobot', 'zeroclaw',
]

export type ClientFilePlan = {
  client: McpClient
  name: string
  path: string
  mode: 'dry-run' | 'write' | 'remove'
  preview: string
  en: boolean
  /** Shown after --write, which does not print the preview. */
  warning?: string
}

type Translate = (zh: string, en: string) => string

/** Stands for a name the user chose, which errors never repeat. */
export const originalName = (t: Translate) => t('<原名称>', '<original-name>')

export function usesTomlFile(client: McpClient) {
  return client === 'codex' || client === 'grok-build' || client === 'zeroclaw'
}

export function junieMigration(t: Translate) {
  return t('junie 现指 junie-cli。移除时参数照添加时的写：junie-cli 添加的用 --client junie-cli --remove（加过 --remembered 就带上），旧版条目用 --client jetbrains-ai --remove。要沿用旧配对，请加 --remembered --profile jetbrains-ai。',
    'junie now selects junie-cli. To remove an entry, repeat its original options: --client junie-cli --remove (with --remembered if it was set), or --client jetbrains-ai --remove for a legacy entry. Add --remembered --profile jetbrains-ai to reuse the old pairing.')
}

export function codewhaleMigration(t: Translate) {
  const { user, legacy } = codewhalePaths
  return t(`创建 ${user} 前，请先迁移 ${legacy} 中的服务。新文件一旦存在，旧文件就不再加载。`,
    `Migrate any services from ${legacy} before creating ${user}. Codewhale ignores the old file once the new one exists.`)
}

export function codewhaleProject(t: Translate) {
  return t('项目配置仅在你信任工作区并批准文件内容后生效。文件更改后，请用 /mcp review 重新核对。',
    'Project settings take effect only after you trust the workspace and approve the file contents. Run /mcp review after changes.')
}

export function junieSharedFile(t: Translate) {
  return t('junie-cli 和 jetbrains-ai 共用同一份配置文件，它只供 Junie 使用。要在 JetBrains AI Assistant 里用，请到 IDE 的 Settings | Tools | AI Assistant | Model Context Protocol (MCP) 点 Add，粘贴 JSON 配置后点 Apply。',
    'junie-cli and jetbrains-ai share the same configuration file, which only Junie reads. For JetBrains AI Assistant, open Settings | Tools | AI Assistant | Model Context Protocol (MCP) in the IDE, click Add, paste the JSON and click Apply.')
}

export function pairingChange(t: Translate) {
  return t('从手动配对改为记住本机时，先按原参数执行 --remove（不加 --remembered），再用 --write --remembered 添加。移除配置不会撤销配对。T3 在桌面面板记住本机。其他客户端用 --remembered --profile <name>，可在 DSH 的「桥接」面板直接授权（无需退出 DSH），或离线退出 DSH 后运行 node owner-device.mjs remember --profile <name> <主会话已完成的任务号> --read-only 登记并重开 DSH，即可自动连回（允许发送时改用 --allow-send）。独立授权不共用 T3 授权，未登记时回退到手动配对。',
    'To switch from manual pairing, keep the original options and run --remove without --remembered, then add with --write --remembered. Removing the entry does not revoke pairing. For T3, remember this device in the desktop panel. For other clients, use --remembered --profile <name>: authorize directly in the Bridge panel in DSH (no need to quit DSH), or offline after quitting DSH run node owner-device.mjs remember --profile <name> <completed-primary-job-id> --read-only and reopen DSH to reconnect automatically (use --allow-send to allow sending). Named profiles never share T3 authorization. Unregistered profiles fall back to manual pairing.')
}

export function voidLegacy(t: Translate) {
  return t('新版 Void 不读这个文件，也不能手工填写命令。请先把桥接加到 Claude Code、Codex 或 Cursor，再打开 Void 的 Settings → Plugins，从 In your other apps 里添加。新版每次调用最多 600 秒，bridge_wait 请不要超过 590 秒。',
    'The new Void does not read this file and has no field for a custom command. Add the bridge to Claude Code, Codex or Cursor first, then add it in Void under Settings → Plugins → In your other apps. The new Void allows 600 seconds per call, so keep bridge_wait at 590 seconds or less.')
}

export function augmentPanel(t: Translate) {
  return t('~/.augment/settings.json 是 Auggie CLI 的配置，官方没有说明编辑器插件会读它。插件请打开 Augment 设置面板的 MCP 部分，点 Import from JSON 并粘贴 JSON 配置。',
    '~/.augment/settings.json is the Auggie CLI configuration. The Augment docs do not say that the editor extension reads it. For the extension, open the MCP section of the Augment Settings Panel, click Import from JSON and paste the JSON.')
}

/** Zed and ZeroClaw cut every call off here, whatever the entry says. */
export const cappedSeconds = 600

export function cappedWait(client: McpClient, t: Translate) {
  return t(`${MCP_CLIENTS[client]} 每次工具调用最多 ${cappedSeconds} 秒，bridge_wait 请不要超过 590 秒。`,
    `${MCP_CLIENTS[client]} allows at most ${cappedSeconds} seconds per tool call, so keep bridge_wait at 590 seconds or less.`)
}

/** Mistral Vibe ends the program around a call after this long, and also gives the call as much by default. No setting moves the first. */
export const vibeSeconds = 60

export function vibeWait(t: Translate) {
  return t(`Vibe 让模型写小程序来调用工具，每段程序最多跑 ${vibeSeconds} 秒，tool_timeout_sec 改不了这个上限。`,
    `Vibe calls tools from small programs that the model writes, and ends each program after ${vibeSeconds} seconds, whatever tool_timeout_sec says. `) + vibeDefault(t)
}

function vibeDefault(t: Translate) {
  return t('bridge_wait 用默认的 55 秒就好，没完成就按原任务号再等一次。',
    'Keep bridge_wait at its default of 55 seconds. If the job is not done, wait again with the original job ID.')
}

/** For an entry whose own limit is below `vibeSeconds`. */
export function vibeShort(t: Translate) {
  return t(`tool_timeout_sec 短于 ${vibeSeconds} 秒会截断 bridge_wait 默认的等待。改回 tool_timeout_sec = ${vibeSeconds} 或删掉这项即可。`,
    `A tool_timeout_sec below ${vibeSeconds} seconds cuts off the default bridge_wait. Set tool_timeout_sec = ${vibeSeconds} or remove the setting. `) + vibeDefault(t)
}

export function zeroClawGrant(name: string, t: Translate) {
  return t(`要授权给指定助手，请把 ${name} 加到专用服务组的 mcp_bundles.<组名>.servers，再把组名加到 agents.<助手名>.mcp_bundles，重开会话后生效。`,
    `Add ${name} to a dedicated bundle in mcp_bundles.<bundle>.servers. Grant access to the intended agent by adding that bundle to agents.<agent>.mcp_bundles, then restart the session.`)
}

export function codexRemoval(name: string, t: Translate) {
  return t(`移除前请核对 ${name} 确实是本桥。仅当此文件是本机 Codex 当前的用户配置（$CODEX_HOME/config.toml）时，才运行 codex mcp remove ${name}。其他文件请手工删除 [mcp_servers.${name}] 及其所有子表（含 .env 和 .tools 下的工具授权），再重新加载。`,
    `To remove, first verify that ${name} is this bridge. Run codex mcp remove ${name} only for the active local Codex user config ($CODEX_HOME/config.toml). In any other file, manually delete [mcp_servers.${name}] and all its subtables, including .env and approvals under .tools, then reload.`)
}

const removeCommand = (client: McpClient, options = '') =>
  `node dsh-bridge.mjs init --client ${client}${options} --config "<abs-path>" --remove`

export function retirementNotice(client: McpClient, t: Translate) {
  const date = retired[client]
  if (!date) return ''
  const name = MCP_CLIENTS[client]
  const command = removeCommand(client)
  const next = client === 'roo-code' ? t('官方建议改用 Zoo Code 或 Cline。', ' The project suggests Zoo Code or Cline.')
    : client === 'amazon-q' ? t('官方建议改用 Kiro CLI（--client kiro）。', ' The project suggests Kiro CLI (--client kiro).') : ''
  if (unmaintained.has(client)) {
    const state = client === 'continue'
      ? t(`${name} 已停止维护，${date} 的 2.0.0 是最后一版，已安装的仍可使用。`,
        `${name} is no longer maintained. Version 2.0.0 of ${date} is its last release, and existing installations still work.`)
      : t(`${name} 自 ${date} 起官方不再积极维护，此配置仅供已安装的版本使用。`,
        `${name} has not been actively maintained since ${date}. Use this entry only with an existing installation.`)
    return state + t(`不再使用时，未改动的条目可用添加时的参数运行 ${command} 移除，已改动的请手工核对。${next}`,
      ` To remove an unchanged entry, run ${command} with the original options. Check changed entries manually.${next}`)
  }
  return t(`${name} 已于 ${date} 停止服务，此配置仅供已安装的版本使用。不再使用时，未改动的条目可用添加时的参数运行 ${command} 移除，已改动的请手工核对。${next}`,
    `${name} shut down on ${date}. Use this entry only with an existing installation. To remove an unchanged entry, run ${command} with the original options. Check changed entries manually.${next}`)
}

function absoluteLocalPath(path: string, windows: boolean) {
  return (posix.isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)) &&
    !/^[\\/]{2}|[\x00-\x1f\x7f-\x9f\u2028\u2029\ufffe\uffff]/.test(path) && path.isWellFormed() &&
    !(windows && /["<>|]/.test(path))
}

function quote(value: string, windows: boolean) {
  // PowerShell doubles single quotes. POSIX sh closes, escapes and reopens.
  return "'" + (windows ? value.replace(/['\u2018-\u201b]/g, '$&$&') : value.replaceAll("'", "'\\''")) + "'"
}

/**
 * Launch parts that a Windows client breaks at spaces: 'command' or an index in args.
 * Checked in each client's source (2026-12). Clients not listed pass the parts separately or quote them, or are closed source.
 * - Cline CLI 3.0.77: spawn(command, args, { shell: true }) joins everything into one unquoted cmd.exe line.
 * - Roo Code: cmd.exe /c <command> <args>. cmd drops the outer quotes once the command and an argument both need them.
 * - Trae: its MCP page says the command must not contain spaces (docs.trae.ai/ide/add-mcp-servers).
 * Space-free paths work with either launcher, before and after a fix. Quotes inside the values would not.
 */
export function windowsSpaces(client: McpClient, command: unknown, args: readonly unknown[]): ('command' | number)[] {
  const spaced = (part: unknown) => typeof part === 'string' && /\s/.test(part.replace(/"[^"]*"/g, ''))
  const broken = args.flatMap((arg, i) => spaced(arg) ? [i] : [])
  if (client === 'cline') return [...(spaced(command) ? ['command' as const] : []), ...broken]
  return spaced(command) && (client === 'trae' || (client === 'roo-code' && broken.length)) ? ['command'] : []
}

export function windowsSpaceNotice(client: McpClient, t: Translate) {
  const name = client === 'cline' ? 'Cline CLI 3.0.77' : MCP_CLIENTS[client]
  return t(`Windows 版 ${name} 会在空格处截断启动命令，当前路径带空格，桥接无法启动。`,
    `On Windows, ${name} cuts the launch command at spaces. The current paths contain spaces, so the bridge cannot start.`)
}

// The longest explicit bridge_wait is 600 s. Leave time to return the reply.
export const executionSeconds = 620

/**
 * The time limit on one tool call, for clients that end it before the longest bridge_wait unless the entry says otherwise.
 * Entries from 0.6.4 and earlier lack it, except Nanobot's, which got it in 0.5.20. Built-in limits (2026-12): Nanobot 30 s; Copilot 30 s
 * by its documentation; Cherry Studio, Cline, Kimi Code, Mistral Vibe, OpenClaw and Zed 60 s; ZeroClaw 180 s; Goose 300 s;
 * Gemini CLI and Qwen Code 600 s whatever the progress; Droid and Trae undocumented.
 */
export type CallLimit = { field: string; value: number; seconds?: true; env?: true }
const seconds = (field: string, value = executionSeconds): CallLimit => ({ field, value, seconds: true })
const milliseconds = (field: string): CallLimit => ({ field, value: executionSeconds * 1000 })
export const callLimits: Partial<Record<McpClient, CallLimit>> = {
  'gemini-cli': milliseconds('timeout'), 'qwen-code': milliseconds('timeout'), droid: milliseconds('timeout'),
  'copilot-cli': milliseconds('timeout'), 'vscode-copilot': milliseconds('timeout'), 'kimi-cli': milliseconds('toolTimeoutMs'),
  openclaw: milliseconds('requestTimeoutMs'), trae: { ...milliseconds('RUN_MCP_TIMEOUT_MS'), env: true },
  cline: seconds('timeout'), 'cherry-studio': seconds('timeout'), nanobot: seconds('toolTimeout'), goose: seconds('timeout'),
  'mistral-vibe': seconds('tool_timeout_sec'), zed: seconds('timeout', cappedSeconds), zeroclaw: seconds('tool_timeout_secs', cappedSeconds),
}
/** The limit as a reader finds it in the entry. */
export const limitSetting = (client: McpClient, { field, value, env }: CallLimit) => env ? `env.${field}: "${value}"`
  : field + (usesTomlFile(client) || client === 'mistral-vibe' ? ' = ' : ': ') + value

/** Template-only API. File access is confined to the explicit CLI action. */
export function generateClientConfig(args: string[], defaults: InitDefaults): string {
  const plan = planClientInit(args, defaults)
  return typeof plan === 'string' ? plan : plan.preview
}

export function planClientInit(args: string[], defaults: InitDefaults): string | ClientFilePlan {
  const en = resolveCliLocale(args, { HB_LANG: normalizeCliLocale(defaults.language) ?? 'zh' }) === 'en'
  const t = (zh: string, english: string) => en ? english : zh
  const parse = () => parseArgs({ args, options: initOptions, strict: true, allowPositionals: true, tokens: true })
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse()
  } catch (error) {
    const near = unknownOption(error, [...Object.keys(initOptions), 'detect'], en)
    if (near) throw Error(near)
    const option = error instanceof Error ? error.message.match(/--[a-z-]+/i)?.[0] : undefined
    const flag = option && Object.hasOwn(initOptions, option.slice(2)) ? option : undefined
    throw Error(t(`${flag ?? '参数'} 无效或缺少值。请查看 init --help。`,
      `Invalid or missing argument${flag ? ' for ' + flag : ''}. See init --help.`))
  }
  if (parsed.positionals.length) {
    throw Error((parsed.values.client === undefined && strayClient(parsed.positionals[0]!, en)) || extraArgument(en))
  }
  const seen = new Set<string>()
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name)) throw Error(t(`--${token.name} 只能指定一次。`, `Specify --${token.name} only once.`))
    seen.add(token.name)
  }
  const { values: v } = parsed
  if (v.lang !== undefined && v.lang !== 'en' && v.lang !== 'zh') {
    throw Error(t('--lang 只支持 en 或 zh。', 'Use --lang en or --lang zh.'))
  }
  if (v.platform !== undefined && v.platform !== 'win32' && v.platform !== 'posix') {
    throw Error(t('--platform 只支持 win32 或 posix。', 'Use --platform win32 or --platform posix.'))
  }
  const windows = v.platform === undefined ? defaults.windows : v.platform === 'win32'
  // An explicit cross-platform preview must not inherit the local user's directories.
  const paths = clientLocations(windows, t, v.platform === undefined ? defaults.locationOptions : undefined)
  if (v.help || seen.size === 0 || (seen.size === 1 && seen.has('lang'))) {
    return [
      t('用法', 'Usage'),
      '  node dsh-bridge.mjs init --list [--lang zh|en] [--platform win32|posix]',
      '  node dsh-bridge.mjs init --detect [--json] [--remembered] [--profile auto|<name>] [--lang zh|en] [--platform win32|posix]',
      '  node dsh-bridge.mjs init --client <name> [--remembered [--profile <id>] [--workspace <abs-path>]]',
      '    [--name <server-name>] [--lang en|zh] [--node <path>] [--entry <path>] [--platform win32|posix]',
      '    [--project] [--config <abs-path>] [--dry-run | --write | --remove]',
      t('用 --list 查看别名、配置格式和位置；用 --detect 只读检测本机与当前项目已安装/已配置的客户端并生成接入命令。--platform 选择命令行引号和配置位置，不转换路径。',
        'Use --list for aliases, formats and locations, or --detect for a read-only scan of detected/configured clients with setup commands. --platform selects quoting and locations without translating paths.'),
      t('可选客户端', 'Clients'), '  ' + clients.join(', '),
      t('默认只预览（--dry-run）。指定 --config 可先检查一个本机绝对路径，不会自动查找或写入。',
        'Preview only by default (--dry-run). Use --config with one absolute local path to check the file. No automatic discovery.'),
      t('--write 添加，--remove 按原参数移除完全匹配的桥接项。都需指定 --config。修改前在同目录备份原文件（.bak）。',
        '--write adds the entry. --remove needs the same options and an exact match. Both require --config and back up existing files alongside the original (.bak).'),
      pairingChange(t),
      t('配置操作不会派发任务或更改计费设置。经由桥派给 DSH 的任务只用订阅额度，不扣官方余额。',
        'Setup sends no tasks and leaves billing settings unchanged. Tasks sent to DSH through the bridge use subscription quota only; official balance is not billed.'),
      t('可写入严格 JSON、Hermes YAML 和 Codex / Grok Build / ZeroClaw TOML。Claude Code 需加 --project。OpenCode 默认写两版通用的 mcp 条目，已有 mcp.servers 时沿用 V2。',
        'File support covers strict JSON, Hermes YAML and Codex / Grok Build / ZeroClaw TOML. Claude Code requires --project. OpenCode uses an entry both versions read unless mcp.servers already exists.'),
      '  ' + FILE_CLIENTS.join(', '),
      t('父目录须已存在。备份可能含私人设置，请勿提交到版本库。示例（将路径换成你的配置文件）',
        'The parent folder must exist. Backups may contain private settings. Keep them out of version control. Example with your own path'),
      '  node dsh-bridge.mjs init --client cursor --config "<abs-path>/mcp.json" --dry-run',
      t('遇到同名冲突或复杂语法，请去掉 --config 和操作选项，对照预览手工合并或移除。',
        'For conflicts or complex syntax, omit --config and the action, then merge or remove manually using the preview.'),
      t('默认手动配对。记住配对时，T3 沿用旧记录，其他客户端默认用客户端名作为配置名。',
        'Pair manually by default. With --remembered, T3 keeps its original record and other clients use their client name as the profile.'),
      t('用 --profile 指定独立配置名。相同配置名共用同一份配对。',
        'Use --profile to select a separate pairing. Matching profile names share the same record.'),
      t('Claude Code 要共享项目配置时，加 --project 生成 .mcp.json。',
        'For a shared Claude Code project, add --project to generate .mcp.json.'),
    ].join('\n')
  }
  if (v.list) {
    if ([...seen].some(key => !['list', 'lang', 'platform'].includes(key))) {
      throw Error(t('--list 只能与 --lang 或 --platform 一起使用。', 'Only --lang and --platform can accompany --list.'))
    }
    const lines = [t(`MCP 客户端（${clients.length}）`, `MCP clients (${clients.length})`),
      t('ID（别名） | 名称 | 格式 | 配置位置', 'ID (aliases) | Name | Format | Location')]
    for (const group of CLIENT_GROUPS) {
      lines.push('', group[en ? 'en' : 'zh'])
      for (const c of CLIENT_CONNECT_CATALOG) {
        if (c.group !== group.id) continue
        const aliases = c.aliases.length ? ` (${c.aliases.join(', ')})` : ''
        lines.push(`  ${c.id}${aliases} | ${clientDisplayName(c.id, en ? 'en' : 'zh')} | ${c.format} | ${paths[c.id].label}`)
      }
    }
    return lines.join('\n')
  }
  const input = v.client?.trim().toLowerCase() ?? ''
  if (input === 'gptel' || input === 'emacs-gptel') {
    throw Error(t(
      `gptel 通过 Emacs 的 mcp.el 接入 MCP stdio。可直连 Smart Flash 本地回环网关，或用 dsh-bridge init --client generic 生成 JSON，按其中的命令和参数配置 mcp.el。运行 dsh-bridge init --list 查看全部 ${clients.length} 款客户端。`,
      `gptel uses Emacs mcp.el for MCP stdio. Connect to the Smart Flash local loopback gateway or run dsh-bridge init --client generic and use the command and arguments from the JSON in mcp.el. Run dsh-bridge init --list for all ${clients.length} clients.`))
  }
  if (input === 'aider' || input === 'plandex') {
    throw Error(t(
      `${input} 无法原生接入 MCP stdio。请直连 Smart Flash 本地回环网关，或使用社区 MCP 桥接工具。运行 dsh-bridge init --list 查看全部 ${clients.length} 款支持的客户端。`,
      `${input} does not natively support MCP stdio. Connect directly to the Smart Flash local loopback gateway or use a community MCP bridge. Run dsh-bridge init --list for all ${clients.length} supported clients.`))
  }
  const client = resolveClientId(input)
  if (!client) throw Error(unknownClient(v.client ?? '', en) + t(' 请用 init --list 查看客户端。', ' Run init --list for supported clients.'))
  if (v.project && client !== 'claude-code') throw Error(t('--project 仅用于 Claude Code。', 'Only Claude Code supports --project.'))
  if (v.profile !== undefined && !v.remembered) {
    throw Error(t('--profile 需与 --remembered 一起使用。', '--profile requires --remembered.'))
  }
  const profile = v.profile ?? (v.remembered && client !== 't3' ? client : undefined)
  if (profile !== undefined) {
    try { assertProfile(profile) } catch {
      throw Error(t('--profile 须为 1–32 位小写字母、数字、点、下划线或短横线，以字母或数字开头。不能连用点、以点结尾或使用 Windows 保留设备名。',
        'Use 1–32 lowercase letters, digits, ., _ or - for --profile. Start with a letter or digit. Avoid consecutive or trailing dots and reserved Windows device names.'))
    }
  }
  const name = v.name ?? 'dsh-bridge'
  const fileSupport = FILE_CLIENTS.includes(client) && (client !== 'claude-code' || !!v.project)
  // Earlier versions could write these names, so --remove must still accept them.
  // Suggest it only where it can work: no version could write a name with an invalid first character.
  const cleanup = () => {
    const command = removeCommand(client, (v.project ? ' --project' : '') + ` --name "${originalName(t)}"`)
    return fileSupport && windows === defaults.windows && serverName.test(name)
      ? t(`已有的同名条目如未改动，可用添加时的参数运行 ${command} 移除。`, `To remove an unchanged existing entry, run ${command} with the original options.`)
      : t('如配置中已有同名条目，请手工核对。', 'If the config already has an entry with this name, check it manually.')
  }
  if (!v.remove && prototypeKey.test(name)) {
    throw Error(t(`--name 不能用这个名称。桥接的命名保护规则不分大小写，禁用 __proto__、constructor 和 prototype 这三个 JavaScript 保留键名，其小写形式会让 Smart Flash 拒读整份共用配置。请换一个名称，例如 dsh-bridge。`,
      `This --name is not allowed. A bridge naming rule blocks the reserved JavaScript keys __proto__, constructor and prototype in any letter case. In lowercase they make Smart Flash reject the whole shared config. Choose another name, such as dsh-bridge. `) + cleanup())
  }
  if (!v.remove && client === 'hermes' && yamlKeys.includes(name)) {
    throw Error(t(`Hermes 的 --name 不能用这个名称。它在 YAML 中表示布尔值或空值，会让 Smart Flash 拒读整份共用配置。请换一个名称，例如 dsh-bridge。`,
      `This --name is not allowed for Hermes. As a YAML boolean or null literal it makes Smart Flash reject the whole shared config. Choose another name, such as dsh-bridge. `) + cleanup())
  }
  if (client === 'codewhale' && name === 'codewhale-account') {
    throw Error(t('codewhale-account 是 Codewhale 保留名称，请用 --name 指定其他名称。',
      'Codewhale reserves codewhale-account. Choose a different --name.'))
  }
  if (!serverName.test(name)) {
    throw Error(t('--name 须为 1–64 位英文字母、数字、下划线或短横线，以字母或数字开头。',
      'Use 1–64 letters, digits, _ or - for --name. Start with a letter or digit.'))
  }
  if (!v.remove && client === 't3' && !t3Name.test(name)) {
    throw Error(t('T3 的 --name 须为 1–48 位小写字母、数字、下划线或短横线，以字母开头，且不能用 t3-code 或 t3-code-direct。',
      'For T3, use 1–48 lowercase letters, digits, _ or - for --name. Start with a letter. t3-code and t3-code-direct are reserved. ') + cleanup())
  }
  if ([v['dry-run'], v.write, v.remove].filter(Boolean).length > 1) {
    throw Error(t('--dry-run、--write、--remove 只能选一个。', 'Choose just one of --dry-run, --write or --remove.'))
  }
  if (client === 'command-code' && (v.config !== undefined || v.write || v.remove)) {
    const cli = commandCodeCli(windows)
    throw Error(t(`Command Code 仅提供只读指引。请运行 init --client command-code 查看 ${cli} mcp add 和 ${cli} mcp remove 命令。`,
      `Command Code setup is read-only. Run init --client command-code for ${cli} mcp add and ${cli} mcp remove commands.`))
  }
  if ((v.write || v.remove) && !v.config) {
    throw Error(t('请用 --config 指定配置文件的本机绝对路径。', 'Specify an absolute local file path with --config.'))
  }
  if (v.config !== undefined) {
    if (!fileSupport) {
      if (client === 'claude-code' && v.remove) throw Error(t(
        '移除项目配置时，请在原命令中加 --project，保留 --config 指向项目的 .mcp.json 和 --remove。',
        'To remove a project entry, add --project to the original command. Keep --config pointing to the project .mcp.json and keep --remove.'))
      // Without --remembered the entry would ask for a six-digit code, although access is saved.
      const kept = v.remembered ? ' --remembered' : ''
      if (client === 'claude-code') throw Error(t(
        `请加 --project，用 init --client claude-code --project${kept} --config "<项目绝对路径>/.mcp.json" --dry-run 预览，其他选项照旧保留，确认后将 --dry-run 改为 --write。`,
        `Add --project and keep your other options. Preview with init --client claude-code --project${kept} --config "<absolute-project-path>/.mcp.json" --dry-run, then replace --dry-run with --write.`))
      throw Error(t(`此模式仅支持手工配置。请运行 init --client ${client} 查看示例。`,
        `Manual setup only in this mode. Run init --client ${client} for a template.`))
    }
    if (client === 'continue' && /\.ya?ml$/i.test(v.config)) throw Error(continueYamlHint(en))
    if (!absoluteLocalPath(v.config, defaults.windows)) {
      throw Error(t('--config 需要当前系统的本机绝对路径。', '--config requires an absolute local path on this platform.'))
    }
    if (v.entry !== undefined && v.entry !== defaults.entryPath && !/[\\/]dsh-bridge\.mjs$/.test(v.entry)) {
      throw Error(t('文件操作的 --entry 只能指向 dsh-bridge.mjs。其他启动方式请按预览手工配置。',
        'File operations require --entry to point to dsh-bridge.mjs. Use the preview for manual setup with another launcher.'))
    }
  }
  const runtime = v.node === undefined ? defaults.runtime : { command: v.node, runAsNode: false }
  const entry = v.entry ?? defaults.entryPath
  for (const [key, path] of Object.entries({
    '--node': runtime.command, '--entry': entry, '--workspace': v.workspace, DSH_HOME: defaults.dshHome,
  })) {
    if (path !== undefined && !absoluteLocalPath(path, windows)) {
      throw Error(t(`${key} 需要有效的本机绝对路径。`, `${key} requires an absolute local path.`))
    }
  }
  if (v.workspace !== undefined && !v.remembered) {
    throw Error(t('--workspace 需与 --remembered 一起使用。', '--workspace requires --remembered.'))
  }

  const cross = windows !== defaults.windows
  // Without --node, this machine's own Node goes into the entry, whatever --platform says.
  if (!v.remove && (v.node === undefined ? v.write || !cross : v.write && !cross)) {
    defaults.checkRuntime?.(runtime.command, v.node !== undefined)
  }
  const flags: string[] = []
  if (v.remembered) flags.push('--remembered')
  if (profile !== undefined) flags.push('--profile', profile)
  if (v.workspace !== undefined) flags.push('--workspace', v.workspace)
  const server = stdioServer(runtime, entry, flags, defaults.dshHome)
  let preview = renderTemplate(client, name, paths[client].label, windows, !!v.project, defaults.customHome, server, t)
  let warning = cross ? t('目标机器需要 Node 24 或更高版本。', 'The target machine needs Node 24 or later.') : ''
  if (!v.remembered && !v.remove && !cross && defaults.saved?.().includes(client)) {
    const tool = MCP_CLIENTS[client]
    // Once written, the entry has to go before one with other options can take its name.
    warning = v.write
      ? t(`DSH 已给 ${tool} 留了授权，但这个条目没有用上，每次都要输六位数字。想直接用，请把刚才命令里的 --write 换成 --remove 运行一次，再用 --write --remembered 重新添加。`,
        `${tool} already has saved access in DSH, but this entry does not use it, so each connection needs a six-digit code. To use it, run the same command with --remove in place of --write, then add the entry again with --write --remembered.`)
      : t(`DSH 已给 ${tool} 留了授权，加上 --remembered 就能直接用。不加的话，每次都要输六位数字。`,
        `${tool} already has saved access in DSH. Add --remembered to use it. Without it, each connection needs a six-digit code.`)
  }
  const spaces = windows && !v.remove ? windowsSpaces(client, server.command, server.args) : []
  if (spaces.length) {
    const paths = { node: runtime.command, entry, workspace: v.workspace }
    // --node drops ELECTRON_RUN_AS_NODE, so an Electron runtime has no safe one-line replacement.
    const commands = runtime.runAsNode ? [] : shortPathCommands(defaults.entryPath, parsed.tokens, paths, spaces)
    warning = [warning, windowsSpaceNotice(client, t),
      ...(commands.length ? [t('请在 PowerShell 中运行以下命令，改用不带空格的短路径。',
        'Run the following in PowerShell to switch to short paths without spaces.'), ...commands] : []),
      t('如仍有此提示，说明磁盘未启用短路径。请将 Node.js 和桥接文件夹放到不带空格的路径，再重新添加。',
        'If this warning remains, short paths are unavailable on that drive. Move Node.js and the bridge folder to paths without spaces, then add the entry again.'),
    ].filter(Boolean).join('\n')
  }
  // TOML, YAML and shell entries keep their notes as comments, so the whole preview can be pasted.
  // Only the old name can still mean an entry and a pairing made as jetbrains-ai.
  if (input === 'junie' && v.remembered) preview += '\n' + junieMigration(t)
  if (warning) preview = preview.replace(/\n\n(# )?/, (_, mark = '') => '\n\n' + warning.replace(/^/gm, mark) + '\n' + mark)
  if (v.config === undefined) return preview
  return { client, name, path: v.config, mode: v.write ? 'write' : v.remove ? 'remove' : 'dry-run', preview, en, warning }
}

/** Repeat the user's own init command with short paths. After --write, first remove the entry using its original paths. */
function shortPathCommands(script: string, tokens: readonly { kind: string; name?: string; value?: string | undefined }[],
  paths: { node: string; entry: string; workspace: string | undefined }, spaces: ReturnType<typeof windowsSpaces>) {
  // Checked in Windows PowerShell 5.1. Keep the script's own long file name, which --write and doctor look for.
  const short = (kind: 'File' | 'Folder', path: string) =>
    `(New-Object -ComObject Scripting.FileSystemObject).Get${kind}(${quote(path, true)}).ShortPath`
  const slash = paths.entry.search(/[\\/][^\\/]*$/)
  const replaced = new Map<string, string>()
  if (spaces.includes('command')) replaced.set('node', `(${short('File', paths.node)})`)
  if (spaces.includes(0)) replaced.set('entry', `(${short('Folder', paths.entry.slice(0, slash))} + ${quote('\\' + paths.entry.slice(slash + 1), true)})`)
  if (paths.workspace !== undefined && spaces.some(part => typeof part === 'number' && part > 0)) {
    replaced.set('workspace', `(${short('Folder', paths.workspace)})`)
  }
  const options = tokens.filter(token => token.kind === 'option' && token.name !== 'write').map(({ name = '', value }) =>
    ({ name, text: '--' + name + (value === undefined ? '' : ' ' + (/^[\w.-]+$/.test(value) ? value : quote(value, true))) }))
  const command = (parts: string[]) => ['node', quote(script, true), 'init', ...parts].join(' ')
  const again = [...options.filter(o => !replaced.has(o.name)).map(o => o.text), ...[...replaced].map(([key, value]) => `--${key} ${value}`)]
  return tokens.some(token => token.name === 'write')
    ? [command([...options.map(o => o.text), '--remove']), command([...again, '--write'])] : [command(again)]
}

/** First block is the exact snippet. Setup and removal follow a blank line. */
function renderTemplate(client: McpClient, name: string, target: string, windows: boolean, project: boolean,
  customHome: boolean, server: ReturnType<typeof stdioServer>, t: Translate) {
  const { command, args: argv, env } = server
  const json = (data: object) => JSON.stringify(data, null, 2)
  const remove = (key: string) => t(`移除时删除 ${key} 并重新加载。`, `To remove, delete ${key} and reload.`)
  const claudeFiles = t('用户配置写入 ~/.claude.json（设置 CLAUDE_CONFIG_DIR 时改在该目录下），项目配置写入 .mcp.json。settings.json 会静默忽略 mcpServers。',
    'Use ~/.claude.json for user settings (inside CLAUDE_CONFIG_DIR if that is set) or .mcp.json for the project. Claude silently ignores mcpServers in settings.json.')
  // For clients whose limit on one tool call cannot be set in the entry.
  const keepWaiting = t('bridge_wait 默认等 55 秒，不受影响。主动等待更久时若超时，按原任务号再次调用 bridge_wait，不要重发任务。',
    ' The default bridge_wait of 55 seconds is unaffected. If a longer wait times out, call bridge_wait again with the original job ID. Do not resubmit the job.')
  const environment = Object.entries(env).filter(([key]) => key !== 'DSH_HOME' || customHome)
  if ((client === 'claude-code' && !project) || client === 'command-code') {
    const shell = windows ? 'PowerShell' : 'sh'
    const q = (s: string) => {
      // PowerShell 5.1 re-quotes spaced native arguments. A final backslash escapes
      // its closing quote. An npm claude.cmd also subjects arguments to cmd parsing.
      if (windows && (/[&^%!()]/.test(s) || (/\s/.test(s) && s.endsWith('\\')))) {
        if (client === 'command-code') throw Error(t('此路径无法安全传给 Windows 命令行。请改用简单的路径。',
          'Windows cannot safely pass this path to Command Code. Choose a simpler path.'))
        throw Error(t('此路径无法安全传给 Windows 命令行。请加 --project 生成 .mcp.json。',
          'Windows cannot safely pass this path to Claude. Add --project to generate .mcp.json.'))
      }
      return quote(s, windows)
    }
    const extra = environment.flatMap(([key, value]) => ['--env', q(`${key}=${value}`)])
    // PowerShell drops a bare -- when the client is an npm .ps1 script, and the client then reads our options as its own.
    const launch = [name, windows ? "'--'" : '--', q(command), ...argv.map(a => a.startsWith('--') ? a : q(a))]
    if (client === 'command-code') {
      const cli = commandCodeCli(windows)
      const add = [cli, 'mcp', 'add', ...extra, ...launch].join(' ')
      // 1.100.3 stores argv intact, then starts ordinary stdio servers with shell: true on Windows.
      const spaced = windows && [command, ...argv].some(part => /\s/.test(part))
      return [add, '', '# ' + t('仅提供只读指引。请用 Command Code 的命令行添加服务，桥不会写入用户配置。',
        'Read-only guide. Run the command with the Command Code CLI. Bridge does not write the user configuration.'),
        ...(spaced ? ['# ' + t('Windows 版 Command Code 1.100.3 启动时会拆开含空格的路径。请先把 Node.js、桥接入口和工作目录改为无空格路径或可用的 8.3 短路径，再重新生成命令。',
          'Command Code 1.100.3 on Windows splits paths at spaces during startup. Use paths without spaces or existing 8.3 short paths for Node.js, the bridge script and the workspace, then regenerate the command.')] : []),
        '# ' + t('请在项目目录运行，默认仅你在此项目中可用。如需跨项目使用，请在服务名前加 --scope user。',
          'Run in the project directory. By default, only you can use this entry in this project. For all your projects, add --scope user before the server name.'),
        // Tried with 1.100.3 on 2026-12-28: each progress message restarts the 80 seconds, and a wait of 590 seconds came through.
        '# ' + t('不用另外设置时限。80 秒收不到消息它才会中断调用，bridge_wait 等待时约每 15 秒报一次进度。',
          'There is no time limit to set. It ends a call only after 80 seconds without a message, and bridge_wait reports progress about every 15 seconds while it waits.'),
        '# ' + t('检查配置请运行', 'To check, run') + ` ${cli} mcp list`,
        '# ' + t('移除时运行', 'To remove, run') + ` ${cli} mcp remove ${name}`].join('\n')
    }
    const add = ['claude', 'mcp', 'add', ...extra, '--transport', 'stdio', '--scope', 'local', ...launch].join(' ')
    return [add, '', '# ' + t(`在项目目录用 ${shell} 运行，仅对你在此项目中生效。`,
      `Run in the project directory with ${shell}. Only you can use this entry in this project.`),
      '# ' + t('想在所有项目里用，把 --scope local 换成 --scope user，移除时也要换。', 'To use it in all your projects, replace --scope local with --scope user, also when you remove it.'),
      '# ' + t('移除时运行', 'To remove, run') + ` claude mcp remove --scope local ${name}`,
      '# ' + t('如需共享，改用', 'For shared settings, use') + ' init --client claude-code --project (.mcp.json)',
      '# ' + claudeFiles,
    ].join('\n')
  }
  if (client === 'goose' || client === 'hermes') {
    // JSON strings are YAML double-quoted scalars. Quote custom keys too (e.g. "true", "01").
    const key = name === 'dsh-bridge' ? name : JSON.stringify(name)
    const yamlArgs = ['    args:', ...argv.map(arg => `      - ${JSON.stringify(arg)}`)]
    const yamlEnv = environment.map(([k, value]) => `      ${k}: ${JSON.stringify(value)}`)
    if (client === 'hermes') {
      return ['mcp_servers:', `  ${key}:`, `    command: ${JSON.stringify(command)}`, ...yamlArgs, `    timeout: ${executionSeconds}`,
        ...(yamlEnv.length ? ['    env:', ...yamlEnv] : []), '',
        '# ' + t(`合并到 ${target}。也可用以下命令管理服务，参数见 hermes mcp add --help。`,
          `Merge into ${target}. For CLI setup, check hermes mcp add --help for the supported syntax.`),
        `# hermes mcp add ${name} --command <cmd> --args ...`,
        '# ' + t('支持 -- 简写的版本可用', 'If your version supports the -- shorthand, use') + ` hermes mcp add ${name} -- <cmd> ...`,
        '# ' + remove(`mcp_servers.${name}`)].join('\n')
    }
    const label = name === 'dsh-bridge' ? 'DSH Bridge' : key
    return ['extensions:', `  ${key}:`, `    name: ${label}`, '    type: stdio', `    cmd: ${JSON.stringify(command)}`,
      ...yamlArgs, '    enabled: true', `    timeout: ${executionSeconds}`, ...(yamlEnv.length ? ['    envs:', ...yamlEnv] : []),
      '', '# ' + t(`合并到 ${target} 的 extensions 下。`, `Merge under extensions in ${target}.`),
      '# ' + remove(`extensions.${name}`)].join('\n')
  }
  if (usesTomlFile(client) || client === 'mistral-vibe') {
    // With control characters and lone surrogates excluded, these JSON strings
    // and string arrays are also TOML basic strings and arrays.
    const vars = (client === 'zeroclaw' ? environment : Object.entries(env)).map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
    const launch = [`command = ${JSON.stringify(command)}`, `args = ${JSON.stringify(argv)}`]
    if ((client === 'zeroclaw' || client === 'mistral-vibe') && vars.length) launch.push(`env = { ${vars.join(', ')} }`)
    if (client === 'zeroclaw') {
      return ['[mcp]', 'enabled = true', '[[mcp.servers]]', `name = ${JSON.stringify(name)}`, 'transport = "stdio"', ...launch,
        `tool_timeout_secs = ${cappedSeconds}`, '',
        '# ' + t(`合并到 ${target}。若已有 [mcp]，更新原来的 enabled，保留其他服务。`,
          `Merge into ${target}. If [mcp] exists, update its enabled flag and keep other servers.`),
        '# ' + zeroClawGrant(name, t),
        '# ' + cappedWait(client, t),
        '# ' + remove(t(`名为 ${name} 的 [[mcp.servers]] 整段及其服务组引用`,
          `the [[mcp.servers]] section named ${name} and its bundle references`))].join('\n')
    }
    if (client === 'mistral-vibe') {
      return ['[[mcp_servers]]', `name = ${JSON.stringify(name)}`, 'transport = "stdio"', ...launch, `tool_timeout_sec = ${executionSeconds}`, '',
        '# ' + t(`将此段加入 ${target}。`, `Add this section to ${target}.`),
        '# ' + vibeWait(t),
        '# ' + remove(t(`名为 ${name} 的 [[mcp_servers]] 整段`, `the [[mcp_servers]] section named ${name}`))].join('\n')
    }
    const section = `[mcp_servers.${name}]`
    // Keep shared settings readable by editors which only understand regular TOML tables.
    const envSection = `[mcp_servers.${name}.env]`
    if (client === 'grok-build') {
      return [section, ...launch, envSection, ...vars, '',
        '# ' + t(`合并到 ${target}。设置 GROK_HOME 时，用户配置位于 $GROK_HOME/config.toml。`,
          `Merge into ${target}. With GROK_HOME set, use $GROK_HOME/config.toml for user settings.`),
        '# ' + t('这是终端版 Grok Build 的配置。桌面版（原 Cursor）不读这个文件，请改用 --client cursor。',
          'This is for Grok Build in the terminal. The desktop app (formerly Cursor) does not read this file. Use --client cursor for it.'),
        '# ' + remove(section + t(' 和 ', ' and ') + envSection)].join('\n')
    }
    return [section, ...launch, 'startup_timeout_sec = 15', `tool_timeout_sec = ${executionSeconds}`, envSection, ...vars, '',
      '# ' + t('将此段加入 Codex 配置目录下的 config.toml（$CODEX_HOME/config.toml）。', 'Add this section to config.toml in your Codex configuration directory ($CODEX_HOME/config.toml).'),
      '# ' + codexRemoval(name, t),
    ].join('\n')
  }
  const local = { type: 'local', command: [command, ...argv], environment: env }
  const localMcp = { mcp: { [name]: { ...local, enabled: true } } }
  if (client === 'opencode') {
    const v1 = { ...local, enabled: true, timeout: executionSeconds * 1000 }
    const v2 = { ...local, timeout: { execution: executionSeconds * 1000 } }
    return [json({ mcp: { [name]: v1 } }), '',
      t('只合并一段到 opencode.json。上方写法适用于 OpenCode V1 和 V2。', 'Merge just one block into opencode.json. The block above works with OpenCode V1 and V2.'),
      remove('mcp.' + name),
      t('若已有 mcp.servers，OpenCode V2 可用下方写法。V1 会忽略下方的执行时限，可能中断 bridge_wait。',
        'If mcp.servers already exists, OpenCode V2 can use the block below. V1 ignores its execution timeout and may cut off bridge_wait.'),
      remove(`mcp.servers.${name}`),
      '', json({ mcp: { servers: { [name]: v2 } } })].join('\n')
  }
  if (client === 'generic') {
    return [json(server), '', t(`在客户端的 MCP 设置中添加本地 stdio 服务 ${name}。`,
      `Add ${name} as a local stdio server in your MCP settings.`), remove(name),
      t('如果客户端需要完整的 mcpServers 配置，只用下方这段。', 'If your client expects a full mcpServers object, use only the block below.'),
      '', json({ mcpServers: { [name]: server } })].join('\n')
  }
  const merge = t(`合并到 ${target}。`, `Merge into ${target}.`)
  const output = (data: object, key: string, where = merge) => [json(data), '', where, remove(key)].join('\n')
  const stdio = { type: 'stdio', ...server }
  const { field, value, env: inEnv } = callLimits[client] ?? {}
  const limit = !field ? {} : inEnv ? { env: { ...env, [field]: String(value) } } : { [field]: value }
  const mcpServers = { [name]: server }
  const mcpKey = `mcpServers.${name}`
  switch (client) {
    case 'continue': return [
      json({ mcpServers }), '', target, retirementNotice(client, t),
      t('上方 JSON 和 --write 仅供 IDE 插件使用。cn 不读取该文件夹。按使用端选一处，避免 IDE 重复加载桥接。',
        'The JSON above and --write are for the IDE extension only. cn does not read that folder. Choose one location so the IDE does not load the bridge twice.'),
      t('没有 config.yaml 时，把下方整段 YAML 保存为 dsh-bridge.yaml，运行 cn --mcp ./dsh-bridge.yaml。不要新建只含 mcpServers 的 config.yaml，否则 cn 会失去默认模型配置。',
        'If config.yaml is missing, save the entire YAML block below as dsh-bridge.yaml and run cn --mcp ./dsh-bridge.yaml. Do not create a config.yaml with only mcpServers. That would replace the default model settings.'),
      t('已有 config.yaml 或先用 Smart Flash 或 Continue 初始化后，保留 models，只追加 - name 开始的列表项。没有 mcpServers 时连同该行一起复制。',
        'For an existing config.yaml, or after setup with Smart Flash or Continue, keep models and append only the list item starting at - name. Include the mcpServers line if the list is missing.'),
      t('IDE 插件和 cn 每次 MCP 工具调用都限时 60 秒。bridge_wait 默认等 55 秒，不受影响。主动等待超过 60 秒若超时，按原任务号再次调用 bridge_wait，不要重发任务。',
        'Both the IDE extension and cn allow 60 seconds per MCP tool call. The default bridge_wait of 55 seconds is unaffected. If a longer wait times out, call bridge_wait again with the original job ID. Do not resubmit the job.'),
      t(`移除时删除 JSON 中的 ${mcpKey} 或 YAML 中名为 ${name} 的列表项，再重新加载。使用独立文件时，去掉 --mcp 参数即可。`,
        `To remove, delete ${mcpKey} from JSON or the list item named ${name} from YAML and reload. For a standalone file, omit --mcp.`),
      '', 'name: DSH Bridge', 'version: 1.0.0', 'schema: v1', 'mcpServers:',
      `  - name: ${name === 'dsh-bridge' ? name : JSON.stringify(name)}`, '    type: stdio',
      `    command: ${JSON.stringify(command)}`, '    args:', ...argv.map(arg => `      - ${JSON.stringify(arg)}`),
      '    env:', ...Object.entries(env).map(([k, value]) => `      ${k}: ${JSON.stringify(value)}`),
    ].join('\n')
    case 'junie-cli': case 'jetbrains-ai':
      return output({ mcpServers: { [name]: { ...server, timeout: executionSeconds * 1000 } } }, mcpKey,
        client === 'jetbrains-ai' ? merge + '\n' + junieSharedFile(t) : merge)
    case 'mimo-code':
      return output({ mcp: { [name]: { ...local, timeout: executionSeconds * 1000 } } }, `mcp.${name}`,
        merge + t(' 同目录优先沿用已有文件，新建时用 mimocode.jsonc。两份并存或 JSONC 含注释时请手动合并。MIMOCODE_HOME 会改变用户配置目录，MIMOCODE_CONFIG_DIR 可指定额外目录。',
          ' Reuse the existing file in that directory or create mimocode.jsonc. Merge manually if both files exist or JSONC contains comments. MIMOCODE_HOME changes the user directory. MIMOCODE_CONFIG_DIR adds a search directory.'))
    case 'nanocoder':
      return output({ mcpServers: { [name]: { transport: 'stdio', ...server, toolTimeout: executionSeconds * 1000 } } }, mcpKey,
        merge + t(' 设置 NANOCODER_CONFIG_DIR 时，用户配置是该目录中的 .mcp.json。',
          ' If NANOCODER_CONFIG_DIR is set, use .mcp.json in that directory for user settings.'))
    case 'codewhale':
      return output({ mcpServers }, mcpKey, [merge, codewhaleMigration(t), codewhaleProject(t),
        t('自定义用户配置以 CODEWHALE_MCP_CONFIG 为准，未设置时兼容 DEEPSEEK_MCP_CONFIG。已有 servers 时，添加和移除都沿用它，不再添加 mcpServers。',
          'For a custom user file, CODEWHALE_MCP_CONFIG takes priority over DEEPSEEK_MCP_CONFIG. If the file uses servers, keep that key for setup and removal. Never add mcpServers alongside it.'),
      ].join('\n'))
    case 'pi': return output({ mcpServers: { [name]: { ...server, lifecycle: 'keep-alive' } } }, mcpKey, [
      t('在终端运行 pi install npm:pi-mcp-adapter，重启 Pi 后运行 /mcp-adapter setup 选择配置文件。',
        'Run pi install npm:pi-mcp-adapter in a terminal. Restart Pi and run /mcp-adapter setup to choose a file.'),
      t(`只合并到一个位置。可选 ${target}。keep-alive 随 Pi 启动桥接进程，避免 lazy 模式默认空闲 10 分钟后断开。配对仍按原时限到期。`,
        `Merge into one file only. Choose ${target}. keep-alive starts the bridge with Pi and avoids the default 10-minute idle shutdown in lazy mode. Pairing still expires as usual.`),
      t('使用 Pi 内置 MCP 时，去掉 lifecycle，使用 ~/.pi/agent/mcp.json（设置 PI_CODING_AGENT_DIR 时改在该目录下）或 .pi/mcp.json。',
        'For built-in Pi MCP, omit lifecycle and use ~/.pi/agent/mcp.json (inside PI_CODING_AGENT_DIR if that is set) or .pi/mcp.json.'),
    ].join('\n'))
    case 'oh-my-pi': return output({ mcpServers: { [name]: stdio } }, mcpKey)
    case 'copilot-cli': return output({ mcpServers: { [name]: { ...stdio, tools: ['*'], ...limit } } }, mcpKey)
    case 'rovo-dev': return output({ mcpServers: { [name]: { transport: 'stdio', ...server } } }, mcpKey,
      t(`用 acli rovodev mcp 打开 ${target} 并合并。`, `Run acli rovodev mcp to open ${target} and merge this entry.`))
    case 'letta-code': return [
      json({ mcpServers }), '',
      t('上方用于本机 Letta Agent SDK 的 mcpServers，每次工具调用限时 60 秒，无法修改。',
        'Use the first block for local Letta Agent SDK mcpServers. The SDK limits each tool call to 60 seconds, which cannot be changed.') + keepWaiting,
      // Its source was moved to the archive branch that day: https://github.com/letta-ai/letta/commit/87fd37aab6
      t('下方请求体仅供仍在运行的自托管 Letta V1 API 服务器使用，这款服务器官方已于 2026-08-16 退役。请发到 POST /v1/mcp-servers/，并确保服务端能访问这些路径。',
        'The body below is only for a self-hosted Letta V1 API server that you still run. Letta retired that server on 2026-08-16. Send it with POST /v1/mcp-servers/. The server needs access to these paths.'),
      remove(mcpKey), '', json({ server_name: name, config: { mcp_server_type: 'stdio', ...server } }),
    ].join('\n')
    case 'cherry-studio': return output({ mcpServers: { [name]: { ...stdio, ...limit } } }, mcpKey,
      t(`在 ${target} 粘贴上方 JSON，确认后绑定到需要的助手。`,
        `Paste the JSON in ${target}, confirm, then attach the server to your assistant.`))
    case 'nanobot': return output({ tools: { mcpServers: { [name]: { ...server, ...limit } } } }, `tools.mcpServers.${name}`)
    case 'nanoclaw': return [
      json({ mcpServers }), '',
      t('上方仅适用于旧版 .mcp.json。当前 NanoClaw 插件请将下方配置合并到 mcp.json，并使用容器内可访问的路径。',
        'The first block is for legacy .mcp.json only. For current NanoClaw plugins, merge the block below into mcp.json with paths accessible inside the container.'),
      remove(mcpKey), '', json({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { [name]: stdio } }),
    ].join('\n')
    case 'picoclaw': return output({ tools: { mcp: { enabled: true, servers: { [name]: { enabled: true, ...server } } } } },
      `tools.mcp.servers.${name}`, merge + t(' 也可用 picoclaw mcp add。', ' Alternatively, use picoclaw mcp add.'))
    case 'crush': return output({ mcp: { [name]: stdio } }, `mcp.${name}`)
    case 'droid': return output({ [name]: { ...stdio, ...limit } }, `mcpServers.${name}`,
      t(`合并到 ${target} 的 mcpServers 对象内。`, `Merge inside the mcpServers object in ${target}.`))
    case 'amp': return output({ 'amp.mcpServers': { [name]: server } }, `"amp.mcpServers".${name}`,
      merge + '\n' + t('Amp 每次工具调用限时 300 秒，无法修改。', 'Amp limits each tool call to 300 seconds, which cannot be changed.') + keepWaiting)
    case 'zed': {
      const nested = { context_servers: { [name]: { command: { path: command, args: argv, env } } } }
      const current = { context_servers: { [name]: { ...server, ...limit } } }
      return [json(current), '', t(`当前 Zed 请将上方配置合并到 ${target}。仅在旧版要求 command 为对象时使用下方配置。`,
        `For current Zed, merge the block above into ${target}. Use the block below only for older versions that require a command object.`),
        cappedWait(client, t),
        remove(`context_servers.${name}`), '', json(nested)].join('\n')
    }
    case 'kilo-code': return output(localMcp, `mcp.${name}`)
    // The file's own shape is chosen in client-config-edit.ts. Copilot stops a call after 30 seconds, or 300 with progress.
    case 'vscode-copilot': return output({ mcpServers: { [name]: { ...stdio, tools: ['*'], ...limit } } }, mcpKey,
      merge + '\n' + t(`${vscodeLegacyFile} 是旧位置，VS Code 建议不再往里加。里面已有桥接时，先移除再加到新位置，避免重复。`,
        `VS Code no longer recommends ${vscodeLegacyFile} for new entries. If the bridge is already there, remove it before adding it to the new location to avoid duplicates.`))
    case 'openclaw': return output({ mcp: { servers: { [name]: { ...server, ...limit } } } }, `mcp.servers.${name}`)
  }
  const location: Partial<Record<McpClient, string>> = {
    'kimi-cli': merge + t(' 也可在 Kimi Code 中运行 /mcp-config。', ' Alternatively, run /mcp-config inside Kimi Code.'),
    forgecode: merge + t(' 两处选一处。用户配置无需逐个信任项目，项目配置需先确认信任。也可用 forge mcp import。',
      ' Choose one file. User settings work across projects without a trust prompt. The project file requires approval. You can also use forge mcp import.') +
      '\n' + t(`Forge 按 .forge.toml 的 tool_timeout_secs 限制每次工具调用，默认 300 秒，条目里的 timeout 不起作用。要让 bridge_wait 等满 600 秒，请在用户级 .mcp.json 所在目录的 .forge.toml 中设为 ${executionSeconds}。`,
        `Forge limits each tool call by tool_timeout_secs in .forge.toml, 300 seconds by default. A timeout in the entry has no effect. For 600-second bridge_wait calls, set it to ${executionSeconds} in the .forge.toml beside the user-level .mcp.json.`),
    openhands: t('在 OpenHands Agent Canvas 打开 Customize → MCP Servers → Add custom server，类型选 STDIO，照上方逐项填写名称、command、args（每行一个）和 env（每行一个 KEY=value）。保存后新对话才会加载。',
      'In OpenHands Agent Canvas, open Customize → MCP Servers → Add custom server and choose STDIO. Enter the name, command, args (one per line) and env (one KEY=value per line) shown above. New conversations load it after you save.') +
      '\n' + t('每次工具调用限时 300 秒，表单中没有时限项。', 'Each tool call is limited to 300 seconds, and the form has no field for it.') + keepWaiting +
      '\n' + t('OpenHands CLI 官方已不再积极维护。已安装的版本可合并到 ~/.openhands/mcp.json。',
        'The OpenHands CLI is no longer actively maintained. For an existing installation, merge into ~/.openhands/mcp.json.'),
    iflow: merge + t(` 也可用 iflow mcp add ${name} ...。`, ` Alternatively, use iflow mcp add ${name} ...`),
    'amazon-q': merge + t(' 自定义 Agent 需开启 useLegacyMcpJson 才会读取这些文件。',
      ' A custom agent needs useLegacyMcpJson enabled to read these files.'),
    qoder: merge + t(' 也可用 qoder mcp add。', ' Alternatively, use qoder mcp add.'),
    t3: t('在 T3 的 Settings → Tools 里添加。也可以合并到 T3 数据目录（默认 ~/.t3）里的 userdata/settings.json。添加后在对话里重开智能体会话（Restart agent session）。',
      'Add it in T3 under Settings → Tools, or merge into userdata/settings.json in the T3 data folder (~/.t3 by default). Then use Restart agent session in open threads.'),
    'claude-code': t('合并到项目根目录的 .mcp.json，供项目成员共享。', 'Merge into .mcp.json at the project root to share with the team.') + ' ' + claudeFiles,
    cursor: merge + t(' Cursor 现名 Grok Build 桌面版，仍读这两处。', ' Cursor is now the Grok Build desktop app and still reads these files.'),
    windsurf: merge + t(` Windsurf 现名 Devin Desktop。旧的 ${windsurfLegacyFile} 默认不再读取，里面的桥接条目请移除。`,
      ` Windsurf is now Devin Desktop. It no longer reads the old ${windsurfLegacyFile} by default, so remove the bridge entry there.`),
    trae: merge + '\n' + t('先在 Trae 的「设置 > MCP」打开「启用项目级 MCP」并确认，否则不读项目配置。启动命令（command）里不能有空格。',
      'First turn on Enable Project MCP under Settings > MCP in Trae and confirm. Trae ignores project settings otherwise. The command must not contain spaces.'),
    void: merge + '\n' + voidLegacy(t),
    codebuddy: merge + '\n' + t('编辑器只读 ~/.codebuddy/mcp.json。命令行版优先读 ~/.codebuddy/.mcp.json，有这个文件时不再读前者，两边都用时请各加一份。',
      'The editor reads only ~/.codebuddy/mcp.json. The CLI prefers ~/.codebuddy/.mcp.json and skips the other file when it exists. To use both, add the entry to each file.'),
    augment: merge + '\n' + augmentPanel(t),
    'mcphub-nvim': merge + '\n' + t(`mcphub.nvim 默认 60 秒中断工具调用。请在 Neovim 配置的 require("mcphub").setup 里加上 mcp_request_timeout = ${executionSeconds * 1000}（毫秒），servers.json 里设不了。`,
      `mcphub.nvim stops a tool call after 60 seconds by default. Add mcp_request_timeout = ${executionSeconds * 1000} (milliseconds) to require("mcphub").setup in your Neovim config. servers.json has no such setting.`),
    antigravity: t(`将 Antigravity 的本地 stdio 配置合并到 ${target}。`, `Merge this local Antigravity stdio entry into ${target}.`),
  }
  const config = client === 'antigravity' ? { ...server, timeoutSeconds: executionSeconds } : { ...server, ...limit }
  const where = [retirementNotice(client, t), location[client] ?? merge].filter(Boolean).join('\n')
  return output({ mcpServers: { [name]: config } }, mcpKey, where)
}
