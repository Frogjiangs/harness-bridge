/** Local config evidence only. Never return config values, expanded paths, or parser errors. */
import { lstatSync, opendirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, posix } from 'node:path'
import { CLIENT_CONNECT_CATALOG, type McpClient } from './client-catalog.ts'
import { isFixedPath, maxBytes, movedBy, type Move } from './client-config-moves.ts'
import {
  clientLocations, codebuddyPaths, codewhalePaths, commandCodeCli, continuePaths, envValue, vscodeLegacyFile, windsurfLegacyFile,
} from './client-locations.ts'
import { classifyDetectedClient, dedupePathTokens, findClientMarkers, normPathKey, resolveTokenRoot } from './client-detect.ts'
import type { InstalledClient } from './client-installed.ts'
import { parseContinueYaml } from './continue-yaml.ts'
import { parseJsonc } from './jsonc-read.ts'
import {
  augmentPanel, callLimits, cappedWait, codewhaleMigration, codewhaleProject, executionSeconds, junieSharedFile, limitSetting, retirementNotice, vibeSeconds, vibeShort,
  voidLegacy, windowsSpaceNotice, windowsSpaces,
} from './client-config-gen.ts'
import type { CliLocale } from './cli-i18n.ts'

/**
 * For the owner's panel: hears what each bridge entry starts, undefined when that cannot be told. The panel's host runs in no
 * project of the user, so entries kept per project are then left out.
 */
type OnEntry = (script: unknown) => void

type Finding = 'visible' | 'absent' | 'missing' | 'unknown' | 'lazy' | 'adapter' | 'timeout' | 'disabled' | 'spaces' | 'continue-map'
const junieMaxTimeout = 3_600_000
const projectSettings = ['.claude/settings.json', '.claude/settings.local.json']
const wrongClaudeFiles = [posix.join('~', projectSettings[0]), '$CLAUDE_CONFIG_DIR/settings.json', ...projectSettings]
const jsoncClients = new Set<McpClient>(['opencode', 'zed', 'kilo-code', 'mimo-code', 'vscode-copilot', 'codebuddy', 'antigravity'])

// Only expand roots from clientLocations. Never follow paths supplied by config contents.
function configTarget(file: string) {
  const [root, ...parts] = file.split(/[\\/]/)
  const user = /^[~$%]/.test(file)
  let path = resolveTokenRoot(root, homedir(), process.cwd(), process.env, process.platform === 'win32')
  if (!user) parts.unshift(root)
  if (!path) return
  if (!isFixedPath(path)) throw Error()
  let stat = lstatSync(path)
  for (const part of parts) {
    if (!stat.isDirectory()) throw Error()
    path = join(path, part)
    stat = lstatSync(path)
  }
  return { path, stat }
}

/** A variable puts it on a network path, or in a folder that depends on where the tool starts. */
function notHere(file: string) {
  const root = resolveTokenRoot(file.split(/[\\/]/)[0]!, homedir(), process.cwd(), process.env, process.platform === 'win32')
  return root !== undefined && !isFixedPath(root)
}

function readConfig(file: string) {
  const target = configTarget(file)
  if (!target) return
  const { path, stat } = target
  if (!stat.isFile() || stat.size > maxBytes) throw Error()
  const raw = readFileSync(path)
  if (raw.length > maxBytes) throw Error()
  const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
  const text = decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded
  if (text.startsWith('\uFEFF')) throw Error()
  return { text, jsonc: /\.jsonc$/i.test(path) }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bridgeScript(script: unknown) {
  return typeof script === 'string' && /(?:^|[\\/])dsh-bridge\.mjs$/i.test(script)
}

function bridgeEntry(value: unknown, onEntry?: OnEntry) {
  if (value === undefined) return
  if (!object(value)) throw Error()
  let found: Record<string, unknown> | undefined
  for (const [name, entry] of Object.entries(value)) {
    if (!object(entry)) {
      if (name === 'dsh-bridge' && !found) throw Error()
      continue
    }
    // init --name may change the server key. Match only the actual launch argument.
    const args = object(entry.command) ? entry.command.args : entry.args
    const script = Array.isArray(entry.command) ? entry.command[1] : Array.isArray(args) ? args[0] : undefined
    if (name === 'dsh-bridge' || bridgeScript(script)) {
      onEntry?.(script)
      found ??= entry
    }
  }
  return found
}

function inspectJson(id: McpClient, file: string, data: unknown, onEntry?: OnEntry): Finding {
  if (!object(data)) return 'unknown'
  let servers = data.mcpServers
  switch (id) {
    case 'claude-code':
      if (!onEntry && file.endsWith('/.claude.json') && object(data.projects)) {
        const project = data.projects[process.cwd()] ?? data.projects[process.cwd().replaceAll('\\', '/')]
        if (object(project) && bridgeEntry(project.mcpServers)) return 'visible'
      }
      break
    case 'amp': servers = data['amp.mcpServers']; break
    case 'zed': servers = data.context_servers; break
    case 'vscode-copilot': if (file === vscodeLegacyFile) servers = data.servers; break
    case 'crush': case 'kilo-code': case 'mimo-code': servers = data.mcp; break
    case 'codewhale':
      if (Object.hasOwn(data, 'servers') && Object.hasOwn(data, 'mcpServers')) return 'unknown'
      if (Object.hasOwn(data, 'servers')) servers = data.servers
      break
    case 'opencode': {
      if (data.mcp === undefined) return 'absent'
      if (!object(data.mcp)) return 'unknown'
      const { servers: native, ...flat } = data.mcp
      if (native !== undefined && !object(native)) return 'unknown'
      // OpenCode 2 merges by server name, with the native entry winning in either key order.
      servers = typeof native?.type === 'string' ? data.mcp : { ...flat, ...native }
      break
    }
    case 'openclaw':
      if (data.mcp !== undefined && !object(data.mcp)) return 'unknown'
      servers = data.mcp?.servers
      break
    case 'nanobot': case 'picoclaw':
      if (data.tools !== undefined && !object(data.tools)) return 'unknown'
      if (id === 'nanobot') servers = data.tools?.mcpServers ?? data.tools?.mcp_servers
      else {
        const mcp = data.tools?.mcp
        if (mcp !== undefined && !object(mcp)) return 'unknown'
        servers = mcp?.servers
      }
      break
  }
  const entry = bridgeEntry(servers, onEntry)
  if (!entry) return 'absent'
  if (entry.disabled === true || entry.enabled === false) return 'disabled'
  if (id === 'opencode') {
    if (entry.type !== 'local' || !Array.isArray(entry.command) || !bridgeScript(entry.command[1])) return 'unknown'
    const mcp = data.mcp as Record<string, unknown>
    const native = object(mcp.servers) && Object.values(mcp.servers).includes(entry)
    const fallback = object(data.experimental) ? data.experimental.mcp_timeout : undefined
    const configured = native && object(entry.timeout) ? entry.timeout.execution : entry.timeout
    const timeout = configured ?? (native && object(mcp.timeout) ? mcp.timeout.execution : undefined) ?? fallback
    // V2 defaults to 12 hours. A V1 entry with no timeout gets the SDK's 60 seconds.
    if (native && timeout === undefined) return 'visible'
    if (typeof timeout !== 'number' || timeout < executionSeconds * 1000) return 'timeout'
  }
  if (id === 'nanobot') {
    // nanobot-ai 0.5.1 uses camelCase aliases, accepts Python field names and defaults to 30 seconds.
    const seconds = Object.hasOwn(entry, 'toolTimeout') ? entry.toolTimeout : entry.tool_timeout
    if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < executionSeconds) return 'timeout'
  }
  if (id === 'junie-cli' || id === 'jetbrains-ai' || id === 'mimo-code' || id === 'nanocoder') {
    const timeout = id === 'nanocoder' ? entry.toolTimeout : entry.timeout
    if (id === 'nanocoder' && timeout === 0) return 'visible'
    if (typeof timeout !== 'number' || timeout < executionSeconds * 1000) return 'timeout'
    if ((id === 'junie-cli' || id === 'jetbrains-ai') && timeout > junieMaxTimeout) return 'timeout'
  }
  if (process.platform === 'win32' && windowsSpaces(id, entry.command, Array.isArray(entry.args) ? entry.args : []).length) return 'spaces'
  // Nanobot also takes Python field names, above.
  const limit = file === vscodeLegacyFile || id === 'nanobot' ? undefined : callLimits[id]
  if (limit) {
    const { field, value } = limit
    const held = limit.env ? (object(entry.env) && typeof entry.env[field] === 'string' ? Number(entry.env[field]) : undefined)
      : entry[field] ?? (id === 'zed' ? data.context_server_timeout : undefined)
    if (typeof held !== 'number' || !(held >= value)) return 'timeout'
  }
  if (id === 'pi') {
    if (entry.lifecycle === 'lazy') return 'lazy'
    if (entry.lifecycle === undefined && !file.includes('.pi/') && !file.startsWith('$PI_CODING_AGENT_DIR/')) return 'adapter'
  }
  return 'visible'
}

// Only interpret the block mappings generated by init. Keep sibling servers,
// argument lists and nested environment variables out of the timeout lookup.
function yamlFields(lines: string[]) {
  const fields = new Map<string, { value: string, children: string[] }>()
  let children: string[] = []
  const indent = lines[0]?.search(/\S/)
  for (const line of lines) {
    const depth = line.search(/\S/)
    if (depth > indent) {
      children.push(line)
      continue
    }
    const pair = line.trim().match(/^(["']?)([\w.-]+)\1:\s*(.*)$/)
    if (!pair || depth < indent || fields.has(pair[2])) throw Error()
    children = []
    fields.set(pair[2], { value: pair[3].replace(/\s+#.*$|^#.*$/, ''), children })
  }
  return fields
}

// cn reads the top-level sequence, never a prompt, model name, or nested env value.
function inspectContinueYaml(text: string, onEntry?: OnEntry): Finding {
  const config = parseContinueYaml(text)
  if (!object(config)) return 'unknown'
  const servers = config.mcpServers
  if (servers === undefined) return 'absent'
  if (object(servers)) return 'continue-map'
  if (!Array.isArray(servers)) return 'unknown'
  let result: Finding = 'absent'
  for (const server of servers) {
    if (!object(server)) return 'unknown'
    const { name, args, command, env } = server
    if (args !== undefined && (!Array.isArray(args) || !args.every(arg => typeof arg === 'string'))) return 'unknown'
    if (name !== 'dsh-bridge' && !bridgeScript(args?.[0])) continue
    if (typeof name !== 'string' || !name.trim() || typeof command !== 'string' || !command.trim() ||
      (env !== undefined && !object(env))) return 'unknown'
    onEntry?.(args?.[0])
    if (server.disabled !== true && server.enabled !== false) result = 'visible'
    else if (result === 'absent') result = 'disabled'
  }
  return result
}

function inspectYaml(id: McpClient, text: string, onEntry?: OnEntry): Finding {
  if (id === 'continue') return inspectContinueYaml(text, onEntry)
  const lines = text.split(/\r?\n/).filter(line => line.trim() && line !== '---' && !line.trim().startsWith('#'))
  const section = yamlFields(lines).get(id === 'hermes' ? 'mcp_servers' : 'extensions')
  if (!section || section.value === '{}') return 'absent'
  if (section.value || !section.children.length) return 'unknown'
  for (const [name, server] of yamlFields(section.children)) {
    if (server.value || !server.children.length) return 'unknown'
    const fields = yamlFields(server.children)
    const args = fields.get('args')
    const first = args?.children[0]?.trim().match(/^-\s+(.+)$/)?.[1]
    if (name !== 'dsh-bridge') {
      if (!bridgeScript(first?.replace(/^["']|["']$/g, '')) && !bridgeArgs(args?.value)) continue
    }
    onEntry?.(yamlScript(first, args?.value))
    if (fields.get('enabled')?.value === 'false') return 'disabled'
    if (id === 'hermes' || id === 'goose') {
      const timeout = fields.get('timeout')?.value
      if (!timeout || !/^\d+(?:\.\d+)?$/.test(timeout) || Number(timeout) < executionSeconds) return 'timeout'
    }
    return 'visible'
  }
  return 'absent'
}

// A quoted item is a JSON string when init wrote it. Whatever else stands there matches no path.
function yamlScript(first?: string, inline?: string): unknown {
  try {
    if (first !== undefined) return first.startsWith('"') ? JSON.parse(first) : first.replace(/^'(.*)'$/, '$1')
    const list: unknown = JSON.parse(inline ?? '')
    return Array.isArray(list) ? list[0] : undefined
  } catch { return undefined }
}

// init serializes inline argv as JSON, including on Windows.
function bridgeArgs(value?: string) {
  if (!value?.startsWith('[')) return false
  const args: unknown = JSON.parse(value)
  return Array.isArray(args) && bridgeScript(args[0])
}

const MAX_TOML_DEPTH = 64
const MAX_TOML_NODES = 200_000

type TomlOrigin = 'root' | 'implicit' | 'explicit' | 'dotted' | 'inline' | 'aot-item'
type TomlTable = { kind: 'table'; origin: TomlOrigin; entries: Map<string, TomlValue> }
type TomlAot = { kind: 'aot'; items: TomlTable[] }
type TomlArray = { kind: 'array'; items: TomlValue[] }
type TomlValue =
  | TomlTable
  | TomlAot
  | TomlArray
  | { kind: 'string'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'scalar'; raw: string }

function isTomlDate(raw: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
  if (!m) return false
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3])
  if (month < 1 || month > 12 || day < 1) return false
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day <= days[month - 1]
}

function isTomlTime(raw: string): boolean {
  const m = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(raw)
  if (!m) return false
  return Number(m[1]) <= 23 && Number(m[2]) <= 59 && Number(m[3]) <= 60
}

function isTomlDateTime(raw: string): boolean {
  if (isTomlDate(raw) || isTomlTime(raw)) return true
  const m = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:([Zz])|([+-])(\d{2}):(\d{2}))?$/.exec(raw)
  if (!m) return false
  if (!isTomlDate(m[1]) || !isTomlTime(m[2])) return false
  if (m[4]) return Number(m[5]) <= 23 && Number(m[6]) <= 59
  return true
}

function isTomlNumber(raw: string): boolean {
  return /^[+-]?(?:0|[1-9](?:_?\d)*)$/.test(raw)
    || /^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/.test(raw)
    || /^0o[0-7](?:_?[0-7])*$/.test(raw)
    || /^0b[01](?:_?[01])*$/.test(raw)
    || /^[+-]?(?:inf|nan)$/.test(raw)
    || /^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|[eE][+-]?\d(?:_?\d)*)$/.test(raw)
}

// Zero-dependency bounded TOML 1.0 parser. Always throws empty Error on syntax
// violations so callers fail closed without exposing file contents or secrets.
function parseToml(text: string): TomlTable {
  if (text.length > maxBytes || !text.isWellFormed()) throw Error()
  let pos = 0
  let nodes = 0
  const len = text.length
  const countNode = () => { if (++nodes > MAX_TOML_NODES) throw Error() }
  const makeTable = (origin: TomlOrigin): TomlTable => {
    countNode()
    return { kind: 'table', origin, entries: new Map() }
  }
  const illegalInline = (c: number) => c <= 0x08 || (c >= 0x0A && c <= 0x1F) || c === 0x7F
  const illegalMultiline = (c: number) => c <= 0x08 || c === 0x0B || c === 0x0C || (c >= 0x0E && c <= 0x1F) || c === 0x7F

  function skipWs() {
    while (pos < len) {
      const c = text.charCodeAt(pos)
      if (c === 0x20 || c === 0x09) pos++
      else break
    }
  }

  function skipNewline(): boolean {
    if (pos >= len) return false
    const c = text.charCodeAt(pos)
    if (c === 0x0A) { pos++; return true }
    if (c === 0x0D) {
      if (text.charCodeAt(pos + 1) !== 0x0A) throw Error()
      pos += 2
      return true
    }
    return false
  }

  function skipComment() {
    if (text.charCodeAt(pos) !== 0x23) return
    pos++
    while (pos < len) {
      const c = text.charCodeAt(pos)
      if (c === 0x0A || c === 0x0D) break
      if (illegalInline(c)) throw Error()
      pos++
    }
  }

  function skipWsNewlinesAndComments() {
    for (;;) {
      skipWs()
      if (text.charCodeAt(pos) === 0x23) skipComment()
      if (!skipNewline()) break
    }
  }

  function parseEscape(): string {
    if (pos >= len) throw Error()
    const ch = text[pos++]
    switch (ch) {
      case 'b': return '\b'
      case 't': return '\t'
      case 'n': return '\n'
      case 'f': return '\f'
      case 'r': return '\r'
      case '"': return '"'
      case '\\': return '\\'
      case 'u': case 'U': {
        const width = ch === 'u' ? 4 : 8
        const hex = text.slice(pos, pos + width)
        if (hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) throw Error()
        const cp = Number.parseInt(hex, 16)
        if (cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) throw Error()
        pos += width
        return String.fromCodePoint(cp)
      }
      default: throw Error()
    }
  }

  function parseBasicString(): string {
    pos++
    let out = ''
    while (pos < len) {
      const c = text.charCodeAt(pos)
      if (c === 0x22) { pos++; return out }
      if (c === 0x5C) { pos++; out += parseEscape(); continue }
      if (illegalInline(c)) throw Error()
      out += text[pos++]
    }
    throw Error()
  }

  function parseMultilineBasicString(): string {
    pos += 3
    skipNewline()
    let out = ''
    while (pos < len) {
      const c = text.charCodeAt(pos)
      if (c === 0x22) {
        let q = 0
        while (pos + q < len && text.charCodeAt(pos + q) === 0x22) q++
        if (q < 3) { out += '"'.repeat(q); pos += q; continue }
        if (q <= 5) { out += '"'.repeat(q - 3); pos += q; return out }
        throw Error()
      }
      if (c === 0x5C) {
        let peek = pos + 1
        while (peek < len && (text.charCodeAt(peek) === 0x20 || text.charCodeAt(peek) === 0x09)) peek++
        const next = text.charCodeAt(peek)
        if (next === 0x0A || next === 0x0D) {
          pos = peek
          if (!skipNewline()) throw Error()
          for (;;) {
            skipWs()
            if (!skipNewline()) break
          }
          continue
        }
        pos++
        out += parseEscape()
        continue
      }
      if (c === 0x0D) {
        if (text.charCodeAt(pos + 1) !== 0x0A) throw Error()
        out += '\r\n'
        pos += 2
        continue
      }
      if (c === 0x0A) { out += '\n'; pos++; continue }
      if (illegalMultiline(c)) throw Error()
      out += text[pos++]
    }
    throw Error()
  }

  function parseLiteralString(): string {
    pos++
    const start = pos
    while (pos < len) {
      const c = text.charCodeAt(pos)
      if (c === 0x27) { const out = text.slice(start, pos); pos++; return out }
      if (illegalInline(c)) throw Error()
      pos++
    }
    throw Error()
  }

  function parseMultilineLiteralString(): string {
    pos += 3
    skipNewline()
    let out = ''
    while (pos < len) {
      const c = text.charCodeAt(pos)
      if (c === 0x27) {
        let q = 0
        while (pos + q < len && text.charCodeAt(pos + q) === 0x27) q++
        if (q < 3) { out += "'".repeat(q); pos += q; continue }
        if (q <= 5) { out += "'".repeat(q - 3); pos += q; return out }
        throw Error()
      }
      if (c === 0x0D) {
        if (text.charCodeAt(pos + 1) !== 0x0A) throw Error()
        out += '\r\n'
        pos += 2
        continue
      }
      if (c === 0x0A) { out += '\n'; pos++; continue }
      if (illegalMultiline(c)) throw Error()
      out += text[pos++]
    }
    throw Error()
  }

  function parseSimpleKey(): string {
    const c = text.charCodeAt(pos)
    if (c === 0x22) {
      if (text.startsWith('"""', pos)) throw Error()
      return parseBasicString()
    }
    if (c === 0x27) {
      if (text.startsWith("'''", pos)) throw Error()
      return parseLiteralString()
    }
    const start = pos
    while (pos < len) {
      const k = text.charCodeAt(pos)
      if ((k >= 0x41 && k <= 0x5A) || (k >= 0x61 && k <= 0x7A) || (k >= 0x30 && k <= 0x39) || k === 0x5F || k === 0x2D) pos++
      else break
    }
    if (pos === start) throw Error()
    return text.slice(start, pos)
  }

  function parseDottedKey(): string[] {
    const path = [parseSimpleKey()]
    for (;;) {
      skipWs()
      if (text.charCodeAt(pos) !== 0x2E) break
      pos++
      skipWs()
      path.push(parseSimpleKey())
    }
    return path
  }

  function assignDotted(target: TomlTable, path: string[], value: TomlValue) {
    let cur = target
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i]
      const existing = cur.entries.get(seg)
      if (existing === undefined) {
        const next = makeTable('dotted')
        cur.entries.set(seg, next)
        cur = next
      } else if (existing.kind === 'table' && (existing.origin === 'dotted' || existing.origin === 'implicit')) {
        existing.origin = 'dotted'
        cur = existing
      } else {
        throw Error()
      }
    }
    const last = path[path.length - 1]
    if (cur.entries.has(last)) throw Error()
    cur.entries.set(last, value)
  }

  function walkTableParent(root: TomlTable, path: string[]): TomlTable {
    let cur = root
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i]
      const existing = cur.entries.get(seg)
      if (existing === undefined) {
        const next = makeTable('implicit')
        cur.entries.set(seg, next)
        cur = next
      } else if (existing.kind === 'table') {
        if (existing.origin === 'inline') throw Error()
        cur = existing
      } else if (existing.kind === 'aot') {
        cur = existing.items[existing.items.length - 1]
      } else {
        throw Error()
      }
    }
    return cur
  }

  function openTable(root: TomlTable, path: string[]): TomlTable {
    const parent = walkTableParent(root, path)
    const last = path[path.length - 1]
    const existing = parent.entries.get(last)
    if (existing === undefined) {
      const next = makeTable('explicit')
      parent.entries.set(last, next)
      return next
    }
    if (existing.kind === 'table' && existing.origin === 'implicit') {
      existing.origin = 'explicit'
      return existing
    }
    throw Error()
  }

  function openArrayTable(root: TomlTable, path: string[]): TomlTable {
    const parent = walkTableParent(root, path)
    const last = path[path.length - 1]
    const existing = parent.entries.get(last)
    const item = makeTable('aot-item')
    if (existing === undefined) {
      countNode()
      parent.entries.set(last, { kind: 'aot', items: [item] })
      return item
    }
    if (existing.kind === 'aot') {
      existing.items.push(item)
      return item
    }
    throw Error()
  }

  function scanRawScalar(): string {
    const start = pos
    while (pos < len) {
      const c = text.charCodeAt(pos)
      if (c === 0x20 || c === 0x09 || c === 0x23 || c === 0x2C || c === 0x5D || c === 0x7D || c === 0x0A || c === 0x0D) break
      pos++
    }
    if (pos === start) throw Error()
    return text.slice(start, pos)
  }

  function parseValue(depth: number): TomlValue {
    if (depth > MAX_TOML_DEPTH) throw Error()
    countNode()
    const c = text.charCodeAt(pos)
    if (c === 0x22) {
      return { kind: 'string', value: text.startsWith('"""', pos) ? parseMultilineBasicString() : parseBasicString() }
    }
    if (c === 0x27) {
      return { kind: 'string', value: text.startsWith("'''", pos) ? parseMultilineLiteralString() : parseLiteralString() }
    }
    if (c === 0x5B) {
      pos++
      const items: TomlValue[] = []
      for (;;) {
        skipWsNewlinesAndComments()
        if (text.charCodeAt(pos) === 0x5D) { pos++; return { kind: 'array', items } }
        items.push(parseValue(depth + 1))
        skipWsNewlinesAndComments()
        const sep = text.charCodeAt(pos)
        if (sep === 0x2C) { pos++; continue }
        if (sep === 0x5D) { pos++; return { kind: 'array', items } }
        throw Error()
      }
    }
    if (c === 0x7B) {
      pos++
      const table = makeTable('inline')
      skipWs()
      if (text.charCodeAt(pos) === 0x7D) { pos++; return table }
      for (;;) {
        const path = parseDottedKey()
        skipWs()
        if (text.charCodeAt(pos) !== 0x3D) throw Error()
        pos++
        skipWs()
        assignDotted(table, path, parseValue(depth + 1))
        skipWs()
        const sep = text.charCodeAt(pos)
        if (sep === 0x2C) { pos++; skipWs(); continue }
        if (sep === 0x7D) { pos++; return table }
        throw Error()
      }
    }
    let raw = scanRawScalar()
    if (isTomlDate(raw) && text.charCodeAt(pos) === 0x20) {
      const next = text.charCodeAt(pos + 1)
      if (next >= 0x30 && next <= 0x39) {
        pos++
        raw += ' ' + scanRawScalar()
      }
    }
    if (raw === 'true') return { kind: 'boolean', value: true }
    if (raw === 'false') return { kind: 'boolean', value: false }
    if (isTomlNumber(raw) || isTomlDateTime(raw)) return { kind: 'scalar', raw }
    throw Error()
  }

  const root = makeTable('root')
  let current = root
  for (;;) {
    skipWsNewlinesAndComments()
    if (pos >= len) break
    if (text.charCodeAt(pos) === 0x5B) {
      const array = text.charCodeAt(pos + 1) === 0x5B
      pos += array ? 2 : 1
      skipWs()
      const path = parseDottedKey()
      skipWs()
      if (text.charCodeAt(pos) !== 0x5D || (array && text.charCodeAt(pos + 1) !== 0x5D)) throw Error()
      pos += array ? 2 : 1
      current = array ? openArrayTable(root, path) : openTable(root, path)
    } else {
      const path = parseDottedKey()
      skipWs()
      if (text.charCodeAt(pos) !== 0x3D) throw Error()
      pos++
      skipWs()
      assignDotted(current, path, parseValue(0))
    }
    skipWs()
    if (text.charCodeAt(pos) === 0x23) skipComment()
    if (pos < len && !skipNewline()) throw Error()
  }
  return root
}

function tomlString(value: TomlValue | undefined): string | undefined {
  return value?.kind === 'string' ? value.value : undefined
}

function tomlBool(value: TomlValue | undefined): boolean | undefined {
  return value?.kind === 'boolean' ? value.value : undefined
}

function tomlNumber(value: TomlValue | undefined): number {
  return value?.kind === 'scalar' ? Number(value.raw.replaceAll('_', '')) : NaN
}

function tomlScript(table: TomlTable): string | undefined {
  const args = table.entries.get('args')
  return args?.kind === 'array' ? tomlString(args.items[0]) : undefined
}

function tomlDisabled(table: TomlTable): boolean {
  return tomlBool(table.entries.get('disabled')) === true || tomlBool(table.entries.get('enabled')) === false
}

function inspectToml(id: McpClient, text: string, onEntry?: OnEntry): Finding {
  const root = parseToml(text)
  if (id === 'codex' || id === 'grok-build') {
    const servers = root.entries.get('mcp_servers')
    if (servers === undefined) return 'absent'
    if (servers.kind !== 'table') return 'unknown'
    let hasEnabled = false
    let hasDisabled = false
    for (const [name, entry] of servers.entries) {
      if (entry.kind !== 'table') {
        if (name === 'dsh-bridge') return 'unknown'
        continue
      }
      if (entry.origin === 'implicit') continue
      if (name === 'dsh-bridge' || bridgeScript(tomlScript(entry))) {
        onEntry?.(tomlScript(entry))
        if (tomlDisabled(entry)) hasDisabled = true
        else hasEnabled = true
      }
    }
    return hasEnabled ? 'visible' : hasDisabled ? 'disabled' : 'absent'
  }
  let list: TomlValue | undefined
  let groupDisabled = false
  if (id === 'zeroclaw') {
    const mcp = root.entries.get('mcp')
    if (mcp === undefined) return 'absent'
    if (mcp.kind !== 'table') return 'unknown'
    groupDisabled = tomlBool(mcp.entries.get('enabled')) === false
    list = mcp.entries.get('servers')
  } else {
    list = root.entries.get('mcp_servers')
  }
  if (list === undefined) return 'absent'
  if (list.kind !== 'aot' && list.kind !== 'array') return 'unknown'
  let hasEnabled = false
  let hasDisabled = false
  let cutOff = false
  for (const item of list.items) {
    if (item.kind !== 'table') return 'unknown'
    if (tomlString(item.entries.get('name')) === 'dsh-bridge' || bridgeScript(tomlScript(item))) {
      onEntry?.(tomlScript(item))
      if (groupDisabled || tomlDisabled(item)) hasDisabled = true
      else {
        hasEnabled = true
        const limit = callLimits[id], held = limit && tomlNumber(item.entries.get(limit.field))
        // For Vibe a longer limit than its default changes nothing.
        if (limit && (id === 'mistral-vibe' ? held! < vibeSeconds : !(held! >= limit.value))) cutOff = true
      }
    }
  }
  return cutOff ? 'timeout' : hasEnabled ? 'visible' : hasDisabled ? 'disabled' : 'absent'
}

// Only check direct JSON siblings of the documented IDE file. Report the pattern,
// never private filenames. Bound the work even when inspecting an unfamiliar project.
function inspectContinueFolder(pattern: string, onEntry?: OnEntry): Finding {
  const folder = posix.dirname(pattern)
  const target = configTarget(folder)
  if (!target?.stat.isDirectory()) return 'unknown'
  const dir = opendirSync(target.path)
  let result: Finding = 'absent'
  try {
    for (let seen = 0; ; seen++) {
      const item = dir.readSync()
      if (!item) return result
      if (seen >= 128) return result === 'visible' || result === 'disabled' ? result : 'unknown'
      if (!/^[^\\/:*?]+\.json$/i.test(item.name) ||
        (process.platform === 'win32' ? item.name.toLowerCase() : item.name) === 'dsh-bridge.json') continue
      if (item.isSymbolicLink() && result === 'absent') result = 'unknown'
      if (!item.isFile()) continue
      const finding = inspect('continue', folder + '/' + item.name, onEntry)
      if (finding === 'visible' || (finding === 'disabled' && result !== 'visible') || (finding === 'unknown' && result === 'absent')) result = finding
    }
  } finally { dir.closeSync() }
}

function inspect(id: McpClient, file: string, onEntry?: OnEntry): Finding {
  try {
    if (id === 'continue' && file.endsWith('/*.json')) return inspectContinueFolder(file, onEntry)
    const config = readConfig(file)
    if (!config) return 'absent'
    const { text, jsonc } = config
    if (file.endsWith('.yaml')) return inspectYaml(id, text, onEntry)
    if (file.endsWith('.toml')) return inspectToml(id, text, onEntry)
    return inspectJson(id, file, jsonc || jsoncClients.has(id) ? parseJsonc(text) : JSON.parse(text), onEntry)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown'
  }
}

export function initCommand(locale: CliLocale, flags = '', executable = process.execPath) {
  const command = process.cwd() === import.meta.dirname ? 'node dsh-bridge.mjs init'
    : locale === 'en'
      ? 'Replace <connector directory> with the folder containing doctor.mjs · node "<connector directory>/dsh-bridge.mjs" init'
      : '请将 <连接器目录> 换成 doctor.mjs 所在的目录 · node "<连接器目录>/dsh-bridge.mjs" init'
  const bundled = /\/resources\/runtime\/primary-runtime\/dependencies\/node\/bin\/node(?:\.exe)?$/i.test(executable.replaceAll('\\', '/'))
  if (!bundled) return command + flags
  return command + flags + '\n' + (locale === 'en'
    ? 'If Node is not installed, replace node with the program you just used to run doctor.'
    : '没装 Node 时，把 node 换成你刚才运行 doctor 用的那个程序。')
}

function movedText({ variable, at, unread, network }: Move, id: McpClient, name: string, t: (zh: string, en: string) => string) {
  if (network) return t(`这一项把 ${name} 的配置放在网络路径上，没有访问。`, `This puts the settings of ${name} on a network path, which was not opened.`)
  if (unread) return t(`文件超过 1 MiB，没有读取。${name} 可能按它改用别处的配置。`, `This file is over 1 MiB and was not read. It may make ${name} keep its settings elsewhere.`)
  if (at && variable) return t(`这里设了 ${variable}，${name} 会改用别处的配置。`, `${variable} is set here, so ${name} keeps its settings elsewhere.`)
  if (at && id === 'claude-desktop') return t(`${name} 在本机用过第三方模式（用其他服务商的模型，不登录 claude.ai），这个模式另有一份配置。`,
    `${name} has run here in third-party mode (another model provider, no claude.ai sign-in), which has its own settings.`)
  return t(`这一项把 ${name} 的配置改到了别处。`, `This moves where ${name} keeps its settings.`)
}

/**
 * One row per client. With `onEntry` it is for the owner's panel: project files stay out too, and a file that cannot be read,
 * or that the tool ignores, counts as an entry that starts nothing known.
 */
function inspectClients(locale: CliLocale, ids?: readonly McpClient[], onEntry?: OnEntry) {
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const windows = process.platform === 'win32'
  const home = homedir(), cwd = process.cwd()
  const here = { windows, darwin: process.platform === 'darwin', env: process.env }
  const locations = clientLocations(windows, t, here)
  const cnFile = envValue(process.env, 'CONTINUE_GLOBAL_DIR', windows) ? continuePaths.override : continuePaths.cli
  const atHome = normPathKey(cwd, windows) === normPathKey(home, windows)
  locations.continue.files = [...locations.continue.files.flatMap(file => [file, posix.dirname(file) + '/*.json']), cnFile]
  const dedupe = (list: readonly string[]) => dedupePathTokens(list, home, cwd, process.env, windows)
  const userFile = (file: string) => !onEntry || /^[~$%]/.test(file)
  for (const location of Object.values(locations)) location.files = location.files.filter(userFile)
  const labels = {
    config_visible: t('配置可见', 'Config visible'),
    not_configured: t('未配置', 'Not configured'),
    manual_only: t('仅手动支持', 'Manual setup only'),
    unknown: t('无法判断', 'Unknown'),
  }
  const movedClients = new Set<McpClient>()
  const clients = CLIENT_CONNECT_CATALOG.filter(c => !ids || ids.includes(c.id)).map(({ id, name, group }) => {
    const { files: rawFiles, label: location } = locations[id]
    const files = dedupe(rawFiles)
    const visibleAt: string[] = [], unknownAt: string[] = [], advice: string[] = []
    const retired = retirementNotice(id, t)
    let useLegacy = false, legacy = false
    let mimoJsonc: string | undefined
    for (const file of files) {
      if (file === codewhalePaths.legacy && !useLegacy) continue
      if (file === codewhalePaths.project && atHome) continue
      const finding = inspect(id, file, onEntry)
      // An empty or unreadable current file still shadows the legacy file.
      if (finding === 'missing') {
        if (file === codewhalePaths.user) useLegacy = true
        continue
      }
      if (file === codewhalePaths.legacy) {
        legacy = true
        advice.push(codewhaleMigration(t))
      }
      if (id === 'mimo-code' && !notHere(file)) {
        if (file.endsWith('.jsonc')) mimoJsonc = file
        else if (file + 'c' === mimoJsonc) advice.push(file + ' · ' + t(
          '同一目录下同时存在 mimocode.json 和 mimocode.jsonc。写入前请手动合并，只保留一份。',
          'Both mimocode.json and mimocode.jsonc exist here. Merge them manually and keep just one before writing.'))
      }
      if (finding === 'absent') continue
      if (finding === 'continue-map') {
        unknownAt.push(file)
        onEntry?.(undefined)
        advice.push(file + ' · ' + t('cn 要求 mcpServers 使用 YAML 列表。请把映射改成列表，每项以 - name: 开头。',
          'cn requires mcpServers to be a YAML list. Replace the mapping with a list starting each entry with - name:'))
        continue
      }
      if (finding === 'unknown') {
        unknownAt.push(file)
        onEntry?.(undefined)
        continue
      }
      visibleAt.push(file)
      if (file === vscodeLegacyFile) advice.push(file + ' · ' + t(
        'VS Code 建议不再使用这个旧位置。请按添加时的参数加 --remove 移除这里的桥接条目，再加到 ' + files[0] + ' 或项目根目录的 .mcp.json。',
        'VS Code no longer recommends this old location. Remove the Bridge entry here with the original options and --remove, then add it to ' + files[0] + ' or .mcp.json in the project root.'))
      if (file === codewhalePaths.project) advice.push(codewhaleProject(t))
      if (finding === 'disabled') advice.push(file + (retired
        ? t(' 中的桥接条目已停用。停用标记也算改动。', ' has a disabled Bridge entry. The disabled flag counts as a change.')
        : t(' 中的桥接条目已停用。需要时请在客户端启用。', ' has a disabled Bridge entry. Enable it in the client if needed.')))
      if (finding === 'spaces') advice.push(file + ' · ' + windowsSpaceNotice(id, t) + t(
        `请按添加时的参数加 --remove 移除此条目，再运行 node dsh-bridge.mjs init --client ${id}，按提示重新添加。`,
        ` Remove this entry with the original options and --remove, then run node dsh-bridge.mjs init --client ${id} and follow the steps shown.`))
      if (finding === 'lazy' || finding === 'adapter') advice.push(file + ' · ' + t(
        '使用 pi-mcp-adapter 时，将 lifecycle 设为 "keep-alive"，避免 lazy 模式空闲 10 分钟后断开。Pi 内置 MCP 请去掉 lifecycle。',
        'With pi-mcp-adapter, set lifecycle to "keep-alive" to avoid the 10-minute lazy idle shutdown. Omit lifecycle for built-in Pi MCP.'))
      if (finding === 'timeout' && id === 'hermes') advice.push(t(
        `为避免 bridge_wait 等待 600 秒时被提前中断，请在 mcp_servers 下的桥接条目设置 timeout: ${executionSeconds}（秒）。`,
        `To allow 600-second bridge_wait calls, set timeout: ${executionSeconds} (seconds) on the Bridge entry under mcp_servers.`))
      else if (finding === 'timeout' && id === 'opencode') advice.push(file + ' · ' + t(
        `为避免 bridge_wait 提前中断，请为 mcp 下的桥接条目设置 timeout: ${executionSeconds * 1000}（毫秒）。若条目在 mcp.servers 下，请设置 timeout.execution。`,
        `To avoid cutting off bridge_wait, set timeout: ${executionSeconds * 1000} (milliseconds) on the Bridge entry under mcp. For entries under mcp.servers, set timeout.execution instead.`))
      else if (finding === 'timeout' && id === 'nanobot') advice.push(file + ' · ' + t(
        `请在桥接条目中设置 toolTimeout: ${executionSeconds}（秒）。Nanobot 默认 30 秒超时，会中断默认等待 55 秒的 bridge_wait。`,
        `Set toolTimeout: ${executionSeconds} (seconds) on the Bridge entry. Nanobot’s 30-second default cuts off the default 55-second bridge_wait.`))
      else if (finding === 'timeout' && (id === 'junie-cli' || id === 'jetbrains-ai')) advice.push(file + ' · ' + t(
        `Junie 会忽略超过 ${junieMaxTimeout} 毫秒的值。请设置 timeout: ${executionSeconds * 1000}（毫秒），以便 bridge_wait 等待 600 秒。`,
        `Junie ignores values over ${junieMaxTimeout} milliseconds. Set timeout: ${executionSeconds * 1000} (milliseconds) to allow 600-second bridge_wait calls.`))
      else if (finding === 'timeout' && id === 'mistral-vibe') advice.push(file + ' · ' + vibeShort(t))
      else if (finding === 'timeout' && callLimits[id]) {
        const limit = callLimits[id], setting = limitSetting(id, limit)
        advice.push(file + ' · ' + t(`请为桥接条目设置 ${setting}（${limit.seconds ? '秒' : '毫秒'}），避免 bridge_wait 等待较久时被中断。`,
          `Set ${setting} (${limit.seconds ? 'seconds' : 'milliseconds'}) on the Bridge entry so that longer bridge_wait calls are not cut off.`) +
          (id === 'zed' || id === 'zeroclaw' ? t('', ' ') + cappedWait(id, t) : ''))
      }
      else if (finding === 'timeout') {
        const setting = (id === 'nanocoder' ? 'toolTimeout' : 'timeout') + ': ' + executionSeconds * 1000
        advice.push(file + ' · ' + t(`请为桥接条目设置 ${setting}（毫秒），避免 bridge_wait 等待 600 秒时被中断。`,
          `Set ${setting} (milliseconds) on the Bridge entry to allow 600-second bridge_wait calls.`))
      }
    }
    const moved = movedBy(id, legacy, onEntry ? undefined : cwd)
    // Such a file or folder shows that the client is here. A variable may be meant for other tools, and a large file says nothing.
    const shown = !!moved?.at && !moved.unread
    // An entry in the project works wherever the user's own settings are.
    const own = [...visibleAt, ...unknownAt].some(file => /^(?:[~$%/\\]|[A-Za-z]:)/.test(file))
    if (moved && (shown || own || (!visibleAt.length && findClientMarkers(id, locations[id], here).length))) {
      onEntry?.(undefined)
      if (shown) movedClients.add(id)
      advice.push((moved.at ?? moved.variable) + ' · ' + movedText(moved, id, name, t) + t('请核对它实际用的是哪份配置。', ' Check which settings file it really uses.'))
    }
    const status = !files.length ? 'manual_only' : visibleAt.length ? 'config_visible'
      : unknownAt.length ? 'unknown' : 'not_configured'
    if (id === 'continue' && visibleAt.some(file => file !== cnFile)) {
      advice.push(visibleAt.includes(cnFile)
        ? t('两处都有桥接，IDE 插件可能重复加载。请只保留一处。使用 cn 时保留 config.yaml 里的列表项。',
          'The IDE extension may load the bridge twice. Keep only one entry. If you use cn, keep the item in config.yaml.')
        : t(`此位置仅供 IDE 插件使用，Continue CLI (cn) 不读取该文件夹。用 cn 时请将桥接加入 ${cnFile} 的 mcpServers 列表，或运行 cn --mcp ./dsh-bridge.yaml。`,
          `This folder is for the IDE extension only. Continue CLI (cn) does not read it. For cn, add the bridge to the mcpServers list in ${cnFile} or run cn --mcp ./dsh-bridge.yaml.`))
    }
    if (id === 'jetbrains-ai' && visibleAt.length) advice.push(junieSharedFile(t))
    if (id === 'augment' && visibleAt.length) advice.push(augmentPanel(t))
    if (id === 'void' && visibleAt.length) advice.push(voidLegacy(t))
    if (id === 'codebuddy' && visibleAt.length === 1 && files.length === 2) {
      const { shared, cli } = codebuddyPaths
      if (visibleAt[0] === cli) advice.push(cli + ' · ' + t(`只有命令行版读这个文件。要在编辑器里用，请把桥接也加到 ${shared}。`,
        `Only the CLI reads this file. To use the bridge in the editor, add it to ${shared} too.`))
      // The CLI stops at the first file it finds, whatever is in it.
      else if (inspect(id, cli) !== 'missing') advice.push(shared + ' · ' + t(`命令行版优先读 ${cli}，有这个文件时不读这里。要在命令行里用，请把桥接也加到 ${cli}。`,
        `The CLI prefers ${cli} and skips this file when that one exists. To use the bridge in the CLI, add it to ${cli} too.`))
    }
    // Once the new file has the bridge, one left in the old file does nothing.
    if (id === 'windsurf' && !visibleAt.length) {
      const finding = inspect(id, windsurfLegacyFile)
      if (finding !== 'missing' && finding !== 'absent' && finding !== 'unknown') {
        onEntry?.(undefined)
        movedClients.add(id)
        advice.push(windsurfLegacyFile + ' · ' + t(`Devin Desktop（原 Windsurf）默认不读这个旧文件。请移除这里的桥接条目，再加到 ${files[0]}。`,
          `Devin Desktop (formerly Windsurf) does not read this old file by default. Remove the Bridge entry here, then add it to ${files[0]}.`))
      }
    }
    if (id === 'command-code') advice.push(t('仅提供只读指引。请在项目目录检查配置，运行 ', 'Read-only guide. In the project directory, run ') +
      commandCodeCli(windows) + ' mcp list')
    if (id === 'codewhale' && unknownAt.length) advice.push(t('请确认文件中只使用 servers 或 mcpServers 其中一个键。',
      'Check that the file uses only one key, servers or mcpServers.'))
    if (id === 'claude-code') {
      const own = locations[id].files.find(file => file.endsWith('/.claude.json'))
      for (const file of dedupe(wrongClaudeFiles.filter(userFile))) {
        const finding = inspect(id, file)
        if (finding !== 'visible' && finding !== 'disabled') continue
        onEntry?.(undefined)
        advice.push(file + ' · ' + t(
          `Claude Code 会忽略这里的 mcpServers。请将桥接条目移到 ${own} 或项目根目录的 .mcp.json，也可用 claude mcp add。`,
          `Claude Code ignores mcpServers here. Move the Bridge entry to ${own} or the project root .mcp.json, or use claude mcp add.`))
      }
    }
    if (retired) advice.push(retired)
    // What was skipped only for where a variable puts it is explained above.
    const unread = moved ? unknownAt.filter(file => !notHere(file)) : unknownAt
    if (unread.length) advice.push(unread.join(', ') + ' · ' + t(
      '请手动核对文件格式和读取权限。跳过链接、非普通文件和大于 1 MiB 的文件。',
      'Check the file format and read permissions manually. Links, non-regular files and files over 1 MiB are skipped.'))
    return { id, name, group, status, label: labels[status], location, visibleAt, unknownAt, advice }
  })
  const detected = (row: typeof clients[number]) => classifyDetectedClient(row, locations[row.id], here)
  return { clients, locations, detected, movedClients }
}

/** What the host knows and the settings files do not say. */
export type ClientLook = {
  /** The connector new entries start. Without one, no entry can be called current. */
  connector?: string
  /** Whether 「写入配置」 would replace this tool's entry with a current one. */
  canUpdate?: (id: McpClient) => boolean
  /** Asked before each tool. The rest is then left out. */
  stopped?: () => boolean
}

/** Every way to name the current connector. Only its own links are followed, never one that a settings file names. */
function connectorKeys(connector: string | undefined, windows: boolean): readonly string[] {
  if (!connector || !isAbsolute(connector)) return []
  const paths = [connector]
  try { paths.push(realpathSync(connector)) } catch { /* Not there yet. */ }
  return paths.map(path => normPathKey(path, windows))
}

/**
 * For the owner's panel: the tools of this user on this computer, by the same evidence as `init --detect`, except that a file
 * nobody can read is none. Read-only. One tool at a time, so whatever else the host has to do goes on in between.
 */
export async function scanInstalledClients({ connector, canUpdate, stopped }: ClientLook = {}): Promise<InstalledClient[]> {
  const windows = process.platform === 'win32', current = connectorKeys(connector, windows)
  const found: InstalledClient[] = []
  for (const { id } of CLIENT_CONNECT_CATALOG) {
    if (stopped?.()) break
    const scripts: unknown[] = []
    const { clients: [row], detected, movedClients } = inspectClients('en', [id], script => scripts.push(script))
    const hit = detected(row!)
    if (hit && (hit.markers.length || row!.visibleAt.length || movedClients.has(id))) {
      const isCurrent = scripts.every(s => typeof s === 'string' && isAbsolute(s) && current.includes(normPathKey(s, windows)))
      // WorkBuddy Code reads two files. When both are there and only one has an entry, the other is still to do.
      const isHalf = id === 'codebuddy' && isCurrent && canUpdate?.(id)
      found.push({ id, state: !scripts.length ? 'installed' : isCurrent && !isHalf && hit.status === 'configured' ? 'configured'
        // One click updates one file. WorkBuddy Code may have an entry in each of its two.
        : (scripts.length === 1 || (id === 'codebuddy' && scripts.length === row!.visibleAt.length)) && canUpdate?.(id) ? 'outdated' : 'check' })
    }
    await new Promise(next => setImmediate(next))
  }
  return found
}

export function clientReport(locale: CliLocale, ids?: readonly McpClient[], options?: { detectedOnly?: boolean }) {
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const { clients, locations, detected } = inspectClients(locale, ids)
  const rows = options?.detectedOnly
    ? clients.filter(c => detected(c) !== undefined) : clients
  let summary = options?.detectedOnly
    ? rows.length
      ? t(`客户端配置（${rows.length} · 仅显示已检测到） · 仅包含本机或当前项目已配置、已检测到或需处理的客户端。`,
        `Client configuration (${rows.length} · detected only) · Showing only clients configured, detected, or needing attention on this machine or project.`)
      : t('客户端配置（0 · 仅显示已检测到） · 本机或当前项目未检测到已配置或存在专属配置目录/文件的客户端。',
        'Client configuration (0 · detected only) · No configured clients or exclusive client config directories/files were detected on this machine or project.')
    : t(`客户端配置（${rows.length}） · 仅检查用户和当前目录中列出的位置。未检查安装或连接。`,
      `Client configuration (${rows.length}) · Only the listed user and current-directory locations were checked. Installation and connectivity are untested.`)
  if (rows.some(c => c.status === 'not_configured' && locations[c.id].files.some(file => !/^[~$%]/.test(file)))) {
    summary += t(' 检查项目配置时，请在项目根目录运行 doctor。', ' Run doctor from the project root to check project settings.')
  }
  const next = (rows.length ? t('查看配置示例', 'Preview setup') : t('查看全部支持客户端', 'List all supported clients'))
    + ' · ' + initCommand(locale, (rows.length ? ' --client ' + rows[0].id : ' --list') + ' --lang ' + locale)
  return { mode: 'clients', ...(options?.detectedOnly ? { detectedOnly: true as const } : {}), summary, clients: rows, next }
}

export function formatClientReport(report: ReturnType<typeof clientReport>) {
  const lines = [report.summary]
  for (const client of report.clients) {
    const location = client.visibleAt.length ? client.visibleAt.join(', ') : client.location
    lines.push(`${client.name} [${client.id}] · ${client.label} · ${location}`)
    for (const note of client.advice) lines.push('  ' + note)
  }
  lines.push(report.next)
  return lines.join('\n')
}
