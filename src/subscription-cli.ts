/** Desktop-only MCP transport. The DSH Host owns the writer and execution
 * pool. Each T3 client has its own opt-in connection, never an ACP fallback.
 * `--remembered`: the remembered-device client (remembered-client.ts) instead
 * of a per-process pairing; without it, the original DesktopClient. */
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DesktopClient } from './desktop-client.ts'
import { createDesktopHealth, HealthProbeError, REMEMBERED_TIPS } from './health-report.ts'
import { serveMcp } from './mcp.ts'
import { RememberedClient } from './remembered-client.ts'

export type SubscriptionCliOptions = {
  remembered: boolean
  workspace?: string
}

/**
 * Parse `--remembered` and `--workspace <absDir>` in any order, rejecting unknown,
 * duplicate, or incomplete options rather than silently falling back to manual pairing.
 * Several T3 scratch threads can share project settings: only the opted-in workspace
 * inherits the device binding; elsewhere keep ordinary manual pairing.
 */
export function parseSubscriptionArgs(args: string[], cwd = process.cwd()): SubscriptionCliOptions {
  const parse = () => parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    tokens: true,
    options: {
      remembered: { type: 'boolean', default: false },
      workspace: { type: 'string' },
    },
  })
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse()
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      throw new Error('--workspace 缺少绝对路径参数。')
    }
    if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      throw new Error('包含未识别的参数。')
    }
    throw new Error('不支持多余的位置参数。')
  }
  const optionNames = parsed.tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (new Set(optionNames).size !== optionNames.length) {
    throw new Error('同一个参数只能指定一次。')
  }
  const hasRemembered = parsed.values.remembered === true
  const rawWorkspace = typeof parsed.values.workspace === 'string' ? parsed.values.workspace : undefined
  if (rawWorkspace !== undefined) {
    const trimmed = rawWorkspace.trim()
    if (!trimmed || trimmed.startsWith('-') || !isAbsolute(rawWorkspace)) {
      throw new Error('--workspace 需要有效的绝对目录路径。')
    }
    if (!hasRemembered) {
      throw new Error('--workspace 需与 --remembered 一起使用。')
    }
    const inside = relative(rawWorkspace, cwd)
    const active = !isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep)
    return { remembered: active, workspace: rawWorkspace }
  }
  return { remembered: hasRemembered }
}

function canonicalPath(p: string): string {
  try { return realpathSync(p) } catch { return resolve(p) }
}

function isMain(url: string): boolean {
  if (!process.argv[1]) return false
  const a = canonicalPath(process.argv[1]), b = canonicalPath(fileURLToPath(url))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

if (isMain(import.meta.url)) {
  let opts: SubscriptionCliOptions
  try {
    opts = parseSubscriptionArgs(process.argv.slice(2))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`dsh-bridge 参数错误：${msg}（仅支持 [--remembered] [--workspace <绝对路径>]，顺序不限）`)
    process.exit(2)
  }
  const remembered = opts.remembered
  const client = remembered ? new RememberedClient() : new DesktopClient('subscription')
  // bridge_health: the old reply and its `router`, plus `diagnostics` (health-report.ts).
  // A thrown probe still reports an MCP tool error, now with a diagnosis.
  const health = createDesktopHealth(client, { rememberedMode: remembered })
  const close = () => client.close()
  process.once('SIGINT', () => { close(); setImmediate(() => process.exit(0)) })
  process.once('SIGTERM', () => { close(); setImmediate(() => process.exit(0)) })
  try {
    await serveMcp(command => command.kind === 'health' ? health() : client.handle(command), close, true, {
      healthError: cause => cause instanceof HealthProbeError ? cause : undefined,
      remembered: remembered ? REMEMBERED_TIPS : undefined,
    })
  } finally {
    close()
  }
}
