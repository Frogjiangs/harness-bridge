/** Local MCP transport. The selected host owns the writer and execution
 * pool.
 * `--remembered`: the remembered-device client (remembered-client.ts) instead
 * of a per-process pairing; without it, the original DesktopClient. */
import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { localizeCliText, normalizeCliLocale, resolveCliLocale, type CliLocale } from './cli-i18n.ts'
import { extraArgument } from './cli-display.ts'
import { checkNodeVersion } from './node-version.ts'
import { isNetworkPath } from './client-locations.ts'
import { planClientInit } from './client-config-gen.ts'
import { applyClientFile } from './client-config-file.ts'
import { buildClientDetectReport, formatClientDetect, parseClientDetectArgs } from './client-detect.ts'
import { clientReport } from './doctor-clients.ts'
import { DesktopClient } from './desktop-client.ts'
import { resolveRememberedNodeRuntime } from './device-maintenance.ts'
import { assertProfile, defaultDshHome } from './dsh-home.ts'
import { createDesktopHealth, HealthProbeError, REMEMBERED_TIPS } from './health-report.ts'
import { RememberedClient } from './remembered-client.ts'
import { deviceDirectory, listProfileRecords, loadDevice } from './remembered-device.ts'

declare const __HB_VERSION__: string | undefined

export type SubscriptionCliOptions = {
  remembered: boolean
  workspace?: string
  profile?: string
  /** Present when --workspace could not be confirmed or is outside cwd (manual pairing fallback). */
  workspaceNotice?: string
}

/** Top-level invocation forms handled before starting the MCP stdio server. */
export type SubscriptionCliAction =
  | { kind: 'peer'; args: string[] }
  | { kind: 'init'; args: string[] }
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'serve'; args: string[] }

const SUBSCRIPTION_HELP_ZH = `dsh-bridge - Harness Bridge 本地 MCP stdio 连接器
通常由 MCP 客户端（如 T3）启动，不是日常手工命令；也可手工运行 init 生成客户端配置，或用 peer 管理本机互桥。

用法：
  node dsh-bridge.mjs [--remembered] [--profile <name>] [--workspace <abs-path>] [--lang zh|en]
  node dsh-bridge.mjs init --client <name> [--remembered] [--profile <name>] [--workspace <abs-path>] [--lang zh|en]
  node dsh-bridge.mjs peer <check|acp-template> ... [--lang zh|en]
  node dsh-bridge.mjs peer <status|pair|serve|send|revoke> ... [--lang zh|en]
  node dsh-bridge.mjs --help | -h
  node dsh-bridge.mjs --version | -v

选项：
  --remembered            使用本机已记住的设备授权（未指定时按临时配对运行）
  --profile <name>        使用独立配置名（需与 --remembered 一起使用）
  --workspace <abs-path>  限定工作区，仅在该目录内复用已记住的授权（需与 --remembered 一起使用）
  --help, -h              显示本帮助
  --version, -v           显示连接器版本
  --lang zh|en            设置帮助、报错和发给 AI 客户端的文字用哪种语言（也可设环境变量 HB_LANG；默认跟随系统语言，--lang 优先）。
                          macOS、Linux 上客户端可能不把系统语言传过来，这时在客户端的桥接配置里设 HB_LANG

子命令：
  init --list             按分类查看客户端、配置格式和文件位置
  init --detect           只读检测本机与当前项目已安装/已配置客户端并生成接入命令
  init --client <name>    默认预览 MCP 配置（node dsh-bridge.mjs init --help）
    --config <abs-path>   --dry-run 预览，--write 备份并添加，--remove 备份并移除匹配项
  peer check              只读离线检查本机互桥可用性与下一步
  peer acp-template       输出可复制的独立 ACP 接入向导（不写配置）
  peer ...                本机互桥管理（node dsh-bridge.mjs peer help）

示例：
  node dsh-bridge.mjs init --client claude-code
  node dsh-bridge.mjs --remembered --profile codex --workspace <abs-path>`

const SUBSCRIPTION_HELP_EN = `dsh-bridge - Harness Bridge local MCP stdio connector
Usually launched by an MCP client (such as T3), not run manually day to day; you can also run init to generate client config or peer to manage local peering.

Usage:
  node dsh-bridge.mjs [--remembered] [--profile <name>] [--workspace <abs-path>] [--lang en|zh]
  node dsh-bridge.mjs init --client <name> [--remembered] [--profile <name>] [--workspace <abs-path>] [--lang en|zh]
  node dsh-bridge.mjs peer <check|acp-template> ... [--lang en|zh]
  node dsh-bridge.mjs peer <status|pair|serve|send|revoke> ... [--lang en|zh]
  node dsh-bridge.mjs --help | -h
  node dsh-bridge.mjs --version | -v

Options:
  --remembered            Use this device's remembered authorization (ephemeral pairing when omitted)
  --profile <name>        Use an isolated profile name (requires --remembered)
  --workspace <abs-path>  Restrict remembered authorization to this directory (requires --remembered)
  --help, -h              Show this help
  --version, -v           Show the connector version
  --lang en|zh            Set the language for help, errors and what the AI client reads (or set HB_LANG; follows the system language by default; --lang takes precedence).
                          On macOS and Linux a client may not pass the system language on; then set HB_LANG in the bridge entry of its config

Subcommands:
  init --list             List clients by group, format and configuration location
  init --detect           Read-only scan of detected/configured local clients with setup commands
  init --client <name>    Preview MCP client configuration (node dsh-bridge.mjs init --help)
    --config <abs-path>   --dry-run previews, --write adds, --remove removes a match. Changes include a backup.
  peer check              Read-only offline readiness check and next steps for local peering
  peer acp-template       Print a standalone ACP setup guide without writing files
  peer ...                Manage local peering (node dsh-bridge.mjs peer help)

Examples:
  node dsh-bridge.mjs init --client claude-code
  node dsh-bridge.mjs --remembered --profile codex --workspace <abs-path>`

export function formatSubscriptionHelp(locale: CliLocale): string {
  return locale === 'en' ? SUBSCRIPTION_HELP_EN : SUBSCRIPTION_HELP_ZH
}

/** Bundled builds inject __HB_VERSION__; unbundled source reports the build-connector dev identifier. */
export function connectorVersion(): string {
  return typeof __HB_VERSION__ === 'string' && __HB_VERSION__.length > 0
    ? __HB_VERSION__
    : ['0.0.0', 'dev'].join('-')
}

/** Localized top-level connector argument error with a --help reminder. */
export function formatSubscriptionError(error: unknown, locale: CliLocale = 'zh'): string {
  const detail = error instanceof Error ? error.message : String(error)
  if (locale !== 'en') {
    return `dsh-bridge 参数错误：${detail}（仅支持 [--remembered] [--workspace <绝对路径>] [--profile <名称>] [--lang zh|en]，顺序不限；运行 dsh-bridge --help 查看用法）`
  }
  const translated = localizeCliText(detail, 'en')
  const english = /[\u4e00-\u9fff]/.test(translated) ? 'Invalid arguments.' : translated
  return `dsh-bridge argument error: ${english} (supported: [--remembered] [--workspace <abs-path>] [--profile <name>] [--lang en|zh], in any order; run dsh-bridge --help for usage)`
}

/**
 * Route the entrypoint without hijacking `init --help` / `peer --help`: those subcommands
 * keep their own argument parsing and help text.
 */
export function classifySubscriptionArgs(args: readonly string[]): SubscriptionCliAction {
  const list = [...args]
  // Only a command can select peer/init mode. A remembered profile named "peer" is still a profile.
  const index = list[0] === '--lang' ? 2 : list[0]?.startsWith('--lang=') ? 1 : 0
  const command = list[index]
  if (command === 'peer') return { kind: 'peer', args: [...list.slice(index + 1), ...list.slice(0, index)] }
  if (command === 'init') return { kind: 'init', args: [...list.slice(index + 1), ...list.slice(0, index)] }
  try {
    const parsed = parseArgs({
      args: list,
      strict: true,
      allowPositionals: false,
      options: {
        remembered: { type: 'boolean' },
        profile: { type: 'string' },
        workspace: { type: 'string' },
        lang: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    })
    const langOk = parsed.values.lang === undefined || normalizeCliLocale(parsed.values.lang) !== undefined
    if (langOk && parsed.values.help === true) return { kind: 'help' }
    if (langOk && parsed.values.version === true) return { kind: 'version' }
  } catch {
    // Let parseSubscriptionArgs report the exact error with localized guidance.
  }
  return { kind: 'serve', args: list }
}

/** Resolve an existing directory to its physical path (macOS /tmp ↔ /private/tmp, Windows junction/case). */
function canonicalExistingDirectory(path: string): string | undefined {
  try {
    const real = realpathSync.native(path)
    return statSync(real).isDirectory() ? real : undefined
  } catch {
    return undefined
  }
}

function workspaceScope(rawWorkspace: string, cwd: string): { active: boolean; notice?: string } {
  const realWorkspace = canonicalExistingDirectory(rawWorkspace)
  const realCwd = canonicalExistingDirectory(cwd)
  const detail = `限定工作区：${rawWorkspace}；当前目录：${cwd}`
  if (!realWorkspace || !realCwd) {
    return {
      active: false,
      notice: `无法确认当前目录与限定工作区是否匹配（当前目录与限定工作区不匹配或路径不可用），已使用手动配对（${detail}）。`,
    }
  }
  const comparableWorkspace = process.platform === 'win32' ? realWorkspace.toLowerCase() : realWorkspace
  const comparableCwd = process.platform === 'win32' ? realCwd.toLowerCase() : realCwd
  const inside = relative(comparableWorkspace, comparableCwd)
  const active = inside === '' || !isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep)
  if (active) return { active: true }
  return {
    active: false,
    notice: `当前目录与限定工作区不匹配，已使用手动配对（${detail}）。`,
  }
}

/**
 * Parse `--remembered`, `--profile <name>` and `--workspace <absDir>` in any order, rejecting unknown,
 * duplicate, or incomplete options rather than silently falling back to manual pairing. Also accepts
 * the global `--lang en|zh` (validated and omitted from the returned connector options).
 * Several T3 scratch threads can share project settings: only the opted-in workspace
 * inherits the device binding; elsewhere keep ordinary manual pairing.
 */
export function parseSubscriptionArgs(args: string[], cwd = process.cwd()): SubscriptionCliOptions {
  const parse = () => parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    tokens: true,
    options: {
      remembered: { type: 'boolean', default: false },
      profile: { type: 'string' },
      workspace: { type: 'string' },
      lang: { type: 'string' },
    },
  })
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse()
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      const message = err instanceof Error ? err.message : ''
      if (message.includes('--profile')) throw new Error('--profile 缺少配置名称。')
      if (message.includes('--lang')) throw new Error('--lang 缺少语言参数（zh 或 en）。')
      throw new Error('--workspace 缺少绝对路径参数。')
    }
    if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      throw new Error('包含未识别的参数。')
    }
    throw new Error('不支持多余的位置参数。')
  }
  if (parsed.positionals.length) throw Error(extraArgument(resolveCliLocale(args) === 'en'))
  const optionNames = parsed.tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (new Set(optionNames).size !== optionNames.length) {
    throw new Error('同一个参数只能指定一次。')
  }
  if (parsed.values.lang !== undefined && !normalizeCliLocale(parsed.values.lang)) {
    throw new Error('--lang 只支持 en 或 zh。')
  }
  const hasRemembered = parsed.values.remembered === true
  const profile = parsed.values.profile
  if (profile !== undefined) {
    if (!hasRemembered) throw new Error('--profile 需与 --remembered 一起使用。')
    assertProfile(profile)
  }
  const selected = profile === undefined ? {} : { profile }
  const rawWorkspace = typeof parsed.values.workspace === 'string' ? parsed.values.workspace : undefined
  if (rawWorkspace !== undefined) {
    const trimmed = rawWorkspace.trim()
    if (!trimmed || trimmed.startsWith('-') || !isAbsolute(rawWorkspace)) {
      throw new Error('--workspace 需要有效的绝对目录路径。')
    }
    if (!hasRemembered) {
      throw new Error('--workspace 需与 --remembered 一起使用。')
    }
    const scope = workspaceScope(rawWorkspace, cwd)
    return {
      remembered: scope.active,
      workspace: rawWorkspace,
      ...selected,
      ...(scope.notice ? { workspaceNotice: scope.notice } : {}),
    }
  }
  return { remembered: hasRemembered, ...selected }
}

export function createSubscriptionClient(opts: SubscriptionCliOptions, dir = deviceDirectory()) {
  if (!opts.remembered) return new DesktopClient('subscription')
  if (opts.profile === undefined) return new RememberedClient(dir)
  const device = loadDevice(dir, opts.profile)
  // An unknown profile can pair manually. It must never open T3's record.
  return device ? new RememberedClient(dir, opts.profile) : new DesktopClient('subscription')
}

function canonicalPath(p: string): string {
  try { return realpathSync(p) } catch { return resolve(p) }
}

function isMain(url: string): boolean {
  if (!process.argv[1]) return false
  const a = canonicalPath(process.argv[1]), b = canonicalPath(fileURLToPath(url))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

// The launcher may select a different Node, including DSH's bundled runtime.
function checkInitRuntime(command: string, explicit: boolean, locale: CliLocale) {
  let version = process.versions.node
  if (explicit || command !== process.execPath) {
    const failure = locale === 'en'
      ? 'The selected Node is missing, cannot run or reports no version. Use --node with the absolute path to Node 24 or later.'
      : '所选 Node 不存在、无法运行或查不到版本。请用 --node 指定 Node 24 或更高版本的绝对路径。'
    try {
      const { SystemRoot, HOME, USERPROFILE, APPDATA, LOCALAPPDATA, XDG_CONFIG_HOME, TEMP, TMP } = process.env
      const result = spawnSync(command, ['--version'], {
        encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 1024, stdio: ['ignore', 'pipe', 'ignore'],
        env: { SystemRoot, HOME, USERPROFILE, APPDATA, LOCALAPPDATA, XDG_CONFIG_HOME, TEMP, TMP, ELECTRON_RUN_AS_NODE: '1' },
      })
      const match = result.status === 0 && /^v(\d+\.\d+\.\d+)(?:-[\w.-]+)?$/.exec(result.stdout.trim())
      if (!match) throw Error(failure)
      version = match[1]
    } catch { throw Error(failure) }
  }
  const error = checkNodeVersion(version)
  if (error) throw Error(localizeCliText(error, locale))
}

/** The tools this DSH folder already lets in. T3 has the unnamed record. */
function savedTools(): string[] {
  const dir = deviceDirectory()
  if (isNetworkPath(dir)) return []
  const saved: string[] = []
  try { saved.push(...listProfileRecords(dir).flatMap(r => r.device && r.summary.profile !== 't3' ? [r.summary.profile] : [])) } catch { /* none can be used */ }
  try { if (loadDevice(dir)) saved.push('t3') } catch { /* cannot be used */ }
  return saved
}

async function main(args: string[]) {
  const locale = resolveCliLocale(args, process.env)
  const action = classifySubscriptionArgs(args)
  if (action.kind === 'peer') {
    // build-connector resolves this lazy import to the adjacent peer-bridge.mjs.
    const { runPeerCli } = await import('./peer-cli.ts')
    process.exitCode = await runPeerCli(action.args)
    return
  }
  if (action.kind === 'init') {
    try {
      const defaults = {
        runtime: resolveRememberedNodeRuntime(),
        checkRuntime: (command: string, explicit: boolean) => checkInitRuntime(command, explicit, locale),
        entryPath: fileURLToPath(import.meta.url),
        dshHome: defaultDshHome(),
        customHome: !!process.env.DSH_HOME?.trim(),
        windows: process.platform === 'win32',
        locationOptions: { darwin: process.platform === 'darwin', env: process.env },
        language: resolveCliLocale([], process.env),
        saved: savedTools,
      }
      if (action.args.some(arg => arg === '--detect' || arg.startsWith('--detect='))) {
        const opts = parseClientDetectArgs(action.args, defaults)
        if (opts.help) {
          console.log(planClientInit(['--help', '--lang', opts.locale], defaults))
          return
        }
        const detected = buildClientDetectReport(clientReport(opts.locale), { ...opts, saved: opts.windows === defaults.windows ? savedTools() : [] })
        console.log(opts.json ? JSON.stringify(detected) : formatClientDetect(detected, opts.locale))
        return
      }
      const plan = planClientInit(action.args, defaults)
      console.log(typeof plan === 'string' ? plan : applyClientFile(plan))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const hint = /--help|init --list|Node 24|--config/.test(msg) ? ''
        : locale === 'en' ? ' Run node dsh-bridge.mjs init --help for usage.'
          : ' 运行 node dsh-bridge.mjs init --help 查看用法。'
      console.error(`${locale === 'en' ? 'dsh-bridge init:' : 'dsh-bridge init'} ${msg}${hint}`)
      process.exitCode = 2
    }
    return
  }
  if (action.kind === 'help') {
    console.log(formatSubscriptionHelp(locale))
    return
  }
  if (action.kind === 'version') {
    console.log(connectorVersion())
    return
  }

  let opts: SubscriptionCliOptions
  try {
    opts = parseSubscriptionArgs(action.args)
  } catch (err) {
    console.error(formatSubscriptionError(err, locale))
    process.exit(2)
  }
  if (opts.workspaceNotice) console.error(`dsh-bridge${locale === 'en' ? ': ' : '：'}${localizeCliText(opts.workspaceNotice, locale)}`)
  const { serveMcp } = await import('./mcp.ts')
  const client = createSubscriptionClient(opts)
  const remembered = client instanceof RememberedClient
  // bridge_health: the old reply and its `router`, plus `diagnostics` (health-report.ts).
  // A thrown probe still reports an MCP tool error, now with a diagnosis.
  const health = createDesktopHealth(client, { rememberedMode: remembered })
  const close = () => client.close()
  process.once('SIGINT', () => { close(); setImmediate(() => process.exit(0)) })
  process.once('SIGTERM', () => { close(); setImmediate(() => process.exit(0)) })
  try {
    await serveMcp(command => command.kind === 'health' || command.kind === 'connection'
      ? health(command.kind) : client.handle(command), close, true, {
      healthError: cause => cause instanceof HealthProbeError ? cause : undefined,
      remembered: remembered ? REMEMBERED_TIPS : undefined,
      locale,
    })
  } finally {
    close()
  }
}

if (isMain(import.meta.url)) await main(process.argv.slice(2))
