import { isDeepStrictEqual } from 'node:util'
import { parseJsonc } from './jsonc-read.ts'
import { callLimits, usesTomlFile, type ClientFilePlan } from './client-config-gen.ts'

export class EditRefusal extends Error {
  declare readonly message: 'format' | 'conflict' | 'codex-tools' | 'codewhale-keys' | 'junie-timeout' | 'disabled' | 'path' | 'changed' | 'mimo-files' | 'missing-parent' | 'jsonc'
  constructor(reason: EditRefusal['message']) { super(reason) }
}

function requireFormat(ok: unknown): asserts ok {
  if (!ok) throw new EditRefusal('format')
}

type Member = { key: string; start: number; value: Span }
type Span = { start: number; end: number; members?: Member[] }

// Classify only a failed parse of the original JSON. Never edit a stripped copy.
function strictJson(text: string) {
  try { return JSON.parse(text) } catch {
    try { parseJsonc(text) } catch { throw new EditRefusal('format') }
    throw new EditRefusal('jsonc')
  }
}

// JSON.parse validates the whole document. Record source ranges separately so that a
// large integer, escape or spacing elsewhere is never rewritten by JSON.stringify.
function jsonSpans(text: string) {
  strictJson(text)
  const tokens = /"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g
  const take = () => tokens.exec(text)!
  function value(token: RegExpExecArray): Span {
    const start = token.index
    let members: Member[] | undefined
    if (token[0] === '{' || token[0] === '[') {
      const keys = new Set<string>()
      if (token[0] === '{') members = []
      for (let part = take(); part[0] !== '}' && part[0] !== ']'; part = take()) {
        if (part[0] === ',') continue
        if (!members) { value(part); continue }
        const key: string = JSON.parse(part[0])
        requireFormat(!keys.has(key))
        keys.add(key)
        take() // colon
        members.push({ key, start: part.index, value: value(take()) })
      }
    }
    return { start, end: tokens.lastIndex, members }
  }
  return value(take())
}

function openCodePreview(plan: ClientFilePlan, text: string) {
  const mcp = text.trim() ? strictJson(text)?.mcp : undefined
  const { name } = plan
  let nested = false
  if (mcp !== undefined) {
    requireFormat(mcp && typeof mcp === 'object' && !Array.isArray(mcp))
    for (const [key, entry] of Object.entries(mcp)) {
      requireFormat(entry && typeof entry === 'object' && !Array.isArray(entry))
      if (key === 'servers' || key === 'timeout' || key === name) continue
      requireFormat(('type' in entry && (entry.type === 'local' || entry.type === 'remote')) ||
        ('enabled' in entry && typeof entry.enabled === 'boolean' && Object.keys(entry).length === 1))
    }
    // A V1 server can itself be named "servers". Never insert into a launch description.
    if (mcp.servers && typeof mcp.servers.type === 'string') {
      requireFormat(name === 'servers')
    } else if (mcp.servers) {
      // V2 wins a name collision. Do not shadow an existing V1 entry with a new V2 one.
      const direct = name !== 'servers' && Object.hasOwn(mcp, name) && (name !== 'timeout' || mcp.timeout.type)
      nested = !direct || Object.hasOwn(mcp.servers, name)
    }
  }
  const [flat, , native] = plan.preview.split('\n\n')
  const key = (nested ? 'mcp.servers.' : 'mcp.') + name
  const guide = plan.en ? 'To remove, delete ' + key + ' and reload.' : '移除时删除 ' + key + ' 并重新加载。'
  return (nested ? native : flat) + '\n\n' + [plan.warning, guide].filter(Boolean).join('\n')
}

function editJson(source: string, template: string, { name, client, mode }: ClientFilePlan) {
  const remove = mode === 'remove'
  if (/^[ \t\n]*$/.test(source)) return remove ? source : template + '\n'
  let node = jsonSpans(source)
  let branch = JSON.parse(template)
  for (;;) {
    const { members } = node
    requireFormat(members && Object.keys(branch).length === 1)
    const [key] = Object.keys(branch)
    const expected = branch[key]
    const leaf = Object.keys(expected).length > 1
    if (leaf) {
      requireFormat(key === name && Object.hasOwn(expected, 'command'))
      if (client === 'opencode') requireFormat(members.every(m => m.value.members))
    }
    const index = members.findIndex(m => m.key === key)
    if (index < 0) {
      if (remove) return source
      const last = members.at(-1)
      const at = last?.value.end ?? node.start + 1
      const indent = source.slice(source.lastIndexOf('\n', node.start) + 1, node.start).match(/^[ \t]*/)![0]
      const snippet = JSON.stringify(branch, null, 2).slice(1, -1).trimEnd().replaceAll('\n', '\n' + indent)
      const close = !last && source[at] === '}' ? '\n' + indent : ''
      return source.slice(0, at) + (last ? ',' : '') + snippet + close + source.slice(at)
    }
    const parent = node
    const member = members[index]
    node = member.value
    branch = expected
    if (!leaf) continue
    const current = JSON.parse(source.slice(node.start, node.end))
    // Older --client junie entries used the JetBrains profile and had no timeout.
    // Only the legacy ID can remove that exact shape. Never relax matching on write.
    const legacyJunie = client === 'jetbrains-ai' && current && !Object.hasOwn(current, 'timeout')
    if (legacyJunie) delete expected.timeout
    // Earlier entries had no limit on a tool call. Still require an exact match on every other field.
    const limit = callLimits[client]
    if (remove && limit) {
      const [held, wanted] = limit.env ? [current?.env, expected.env] : [current, expected]
      if (held && !Object.hasOwn(held, limit.field)) delete wanted[limit.field]
    }
    if (!isDeepStrictEqual(current, expected)) throw new EditRefusal('conflict')
    if (legacyJunie && !remove) throw new EditRefusal('junie-timeout')
    if (!remove) return source
    if (members.length === 1) return source.slice(0, parent.start + 1) + source.slice(parent.end - 1)
    const start = index > 0 ? members[index - 1].value.end : member.start
    const end = index === 0 && members.length > 1 ? members[1].start : node.end
    return source.slice(0, start) + source.slice(end)
  }
}

// Edit whole YAML/TOML blocks. Keep original lines and comments outside our entry.
function atom(token: string): string {
  return token.startsWith('"') ? JSON.parse(token) : token.startsWith("'") ? token.slice(1, -1) : token
}

function appendIndex(lines: string[]) {
  return lines.length - (lines.at(-1) === '' ? 1 : 0)
}

function owned(lines: string[], start: number, end: number, fragment: string[]) {
  if (end !== start + fragment.length || fragment.some((line, i) => line !== lines[start + i])) {
    throw new EditRefusal('conflict')
  }
}

type YamlItem = { line: number; key?: string; indent: number; scalar: string; end: number; children: YamlItem[] }

function yamlItems(lines: string[]) {
  const rows: YamlItem[] = []
  for (const [line, raw] of lines.entries()) {
    if (/^ *(#.*)?$/.test(raw)) continue
    // No document boundaries, anchors, aliases, tags, multiline scalars or flow maps.
    const pair = /^( *)(?:([A-Za-z0-9_.-]+|"(?:\\.|[^"\\])*"|'[^']*'):|-)(?: +(.*))?$/.exec(raw)
    requireFormat(pair && pair[2] !== '<<')
    const key = pair[2] === undefined ? undefined : atom(pair[2])
    const rest = (pair[3] ?? '').trimEnd()
    let scalar = ''
    if (rest && !rest.startsWith('#')) {
      const quoted = /^("(?:\\.|[^"\\])*"|'(?:''|[^'])*')(?: +#.*)?$/.exec(rest)
      if (quoted) {
        scalar = quoted[1]
        atom(scalar)
      } else {
        scalar = rest.replace(/ +#.*$/, '').trimEnd()
        if (scalar.startsWith('[')) {
          // Hermes seeds platform_toolsets with plain identifiers such as [hermes-cli].
          // Accept only a flat list of names or the existing JSON scalar array subset.
          if (!/^\[ *[A-Za-z_][\w-]*(?: *, *[A-Za-z_][\w-]*)* *\]$/.test(scalar)) {
            const list = JSON.parse(scalar)
            requireFormat(Array.isArray(list) && list.every(x => typeof x === 'string' || typeof x === 'number'))
          }
        } else if (scalar !== '{}' && !/^\$\{[A-Za-z_]\w*\}$/.test(scalar)) {
          requireFormat(/^[\p{Script=Han}\w./+$~%-][^"'{}\[\]\t]*$/u.test(scalar) && !/:(?: |$)|^- /.test(scalar))
        }
      }
    }
    rows.push({ line, key, scalar, indent: pair[1].length, end: line + 1, children: [] })
  }
  let i = 0
  function block(indent: number, list: boolean): YamlItem[] {
    const keys = new Set<string>()
    const items: YamlItem[] = []
    while (i < rows.length && rows[i].indent >= indent) {
      const row = rows[i++]
      requireFormat(row.indent === indent && (row.key === undefined) === list)
      if (row.key !== undefined) {
        requireFormat(!keys.has(row.key))
        keys.add(row.key)
      }
      const child = rows[i]
      if (child && child.indent > indent) {
        requireFormat(!row.scalar)
        row.children = block(child.indent, child.key === undefined)
        row.end = rows[i - 1].line + 1
      }
      items.push(row)
    }
    return items
  }
  return block(0, false)
}

const createdYaml = 'mcp_servers: # dsh-bridge init'
const expandedYaml = 'mcp_servers: # dsh-bridge init expanded '

function editHermes(lines: string[], template: string[], { name, mode }: ClientFilePlan) {
  const parent = yamlItems(lines).find(row => row.key === 'mcp_servers')
  if (!parent) {
    if (mode !== 'remove') lines.splice(appendIndex(lines), 0, createdYaml, ...template.slice(1))
    return
  }
  requireFormat((!parent.scalar || parent.scalar === '{}') && parent.children.every(row => row.key !== undefined))
  const indent = parent.children[0]?.indent ?? 2
  const fragment = template.slice(1).map(line => ' '.repeat(indent) + line.slice(2))
  const target = parent.children.find(row => row.key === name)
  const header = lines[parent.line]
  if (!target) {
    if (mode === 'remove') return
    if (parent.scalar === '{}') {
      requireFormat(/^mcp_servers: +\{\}( +#.*)? *$/.test(header))
      lines[parent.line] = expandedYaml + header.slice('mcp_servers:'.length)
    }
    lines.splice(parent.end, 0, ...fragment)
    return
  }
  owned(lines, target.line, target.end, fragment)
  if (mode !== 'remove') return
  lines.splice(target.line, fragment.length)
  if (parent.children.length === 1) {
    if (header === createdYaml) lines.splice(parent.line, 1)
    else if (header.startsWith(expandedYaml)) {
      const suffix = header.slice(expandedYaml.length)
      requireFormat(/^ +\{\}( +#.*)? *$/.test(suffix))
      lines[parent.line] = 'mcp_servers:' + suffix
    }
  }
}

type Table = { path: string[]; array: boolean; line: number; end: number; fields: Map<string, string> }

// A deliberately small TOML subset. Decode quoted keys before deciding whether a
// table is ours. Never scan raw text for "[mcp...]" or "name =" inside a string.
function tomlTables(lines: string[]) {
  let table: Table = { path: [], array: false, line: -1, end: 0, fields: new Map() }
  const tables = [table]
  const headers = new Map<string, boolean>()
  function tokensFor(raw: string) {
    const scan = /[ \t]*(?:("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_+-]+|[.[\]{},=])|(#.*|$))/y
    const tokens: string[] = []
    while (true) {
      const match = scan.exec(raw)
      requireFormat(match)
      if (!match[1]) break
      tokens.push(match[1])
    }
    return tokens
  }
  for (let line = 0; line < lines.length; line++) {
    let tokens = tokensFor(lines[line])
    if (!tokens.length) continue
    let i = 0
    const eat = (text: string) => {
      if (tokens[i] !== text) return false
      i++
      return true
    }
    const key = () => {
      const token = tokens[i++]
      requireFormat(token && /^(?:[A-Za-z0-9_-]+$|["'])/.test(token))
      return atom(token)
    }
    function value(): string {
      const token = tokens[i]
      if (eat('[')) {
        // Only an open array can continue on another line. Keep physical line
        // numbers so an edit still has to match the entire original fragment.
        const more = () => {
          while (i === tokens.length && line + 1 < lines.length) {
            tokens = tokensFor(lines[++line])
            i = 0
          }
        }
        for (;;) {
          more()
          if (eat(']')) break
          value()
          more()
          if (!eat(',')) { requireFormat(eat(']')); break }
        }
      } else if (eat('{')) {
        const keys = new Set<string>()
        if (!eat('}')) {
          do {
            const k = key()
            requireFormat(!keys.has(k) && eat('='))
            keys.add(k)
            value()
          } while (eat(','))
          requireFormat(eat('}'))
        }
      } else {
        requireFormat(token && /^(?:["']|true$|false$|[+-]?(?:0|[1-9]\d*)$)/.test(token))
        atom(token)
        i++
        if (/^[+-]?\d/.test(token) && eat('.')) requireFormat(/^\d+$/.test(tokens[i++]))
      }
      return token
    }
    if (eat('[')) {
      const array = eat('[')
      const path = [key()]
      while (eat('.')) path.push(key())
      requireFormat(eat(']') && (!array || eat(']')))
      const id = JSON.stringify(path)
      requireFormat(!headers.has(id) || (array && headers.get(id)))
      headers.set(id, array)
      table = { path, array, line, end: line + 1, fields: new Map() }
      tables.push(table)
    } else {
      const k = key()
      requireFormat(!table.fields.has(k) && eat('='))
      table.fields.set(k, value())
      table.end = line + 1
    }
    requireFormat(i === tokens.length)
  }
  return tables
}

const createdToml = '[mcp] # dsh-bridge init'

function editToml(lines: string[], template: string[], { name, client, mode }: ClientFilePlan) {
  const [root, ...tables] = tomlTables(lines)
  const zero = client === 'zeroclaw'
  const group = zero ? 'mcp' : 'mcp_servers'
  requireFormat(!root.fields.has(group))
  const related = tables.filter(t => t.path[0] === group)
  const parent = related.find(t => t.path.length === 1)
  requireFormat(!parent?.array)
  let target: Table | undefined
  let hasToolSettings = false
  let fragment = template
  if (zero) {
    requireFormat(!parent?.fields.has('servers'))
    const names = new Set<string>()
    for (const table of related.filter(t => t.path[1] === 'servers')) {
      requireFormat(table.array && table.path.length === 2)
      const token = table.fields.get('name')
      requireFormat(token && /^["']/.test(token))
      const key = atom(token)
      requireFormat(!names.has(key))
      names.add(key)
      if (key === name) target = table
    }
    fragment = template.slice(2)
    // Earlier entries had no call limit.
    if (mode === 'remove' && target && !target.fields.has('tool_timeout_secs')) {
      fragment = fragment.filter(line => !line.startsWith('tool_timeout_secs = '))
    }
    if (mode !== 'remove' && related.length && parent?.fields.get('enabled') !== 'true') {
      throw new EditRefusal('disabled')
    }
  } else {
    requireFormat(!parent?.fields.size)
    for (const table of related.filter(t => t.path[1] === name)) {
      if (table.array) throw new EditRefusal('conflict')
      if (table.path.length === 2) target = table
      else if (target && table.path.length === 3 && table.path[2] === 'env' && table.line === target.end) {
        // Treat the adjacent env table and its server as one exact generated fragment.
        target.end = table.end
      } else if (client === 'codex' && target && table.path.length === 4 && table.path[2] === 'tools') {
        // Codex can append tool approvals. Never attach them to a new server,
        // remove them, or leave them behind without a transport.
        hasToolSettings = true
      } else throw new EditRefusal('conflict')
    }
  }
  if (!target) {
    if (mode === 'remove') return
    const header = zero && !parent ? [createdToml, template[1]] : []
    lines.splice(appendIndex(lines), 0, ...header, ...fragment)
    return
  }
  owned(lines, target.line, target.end, fragment)
  if (mode !== 'remove') return
  if (hasToolSettings) throw new EditRefusal('codex-tools')
  lines.splice(target.line, fragment.length)
  if (zero && parent && related.length === 2 && parent.line + 2 === target.line &&
    lines[parent.line] === createdToml && lines[parent.line + 1] === template[1]) {
    lines.splice(parent.line, 2)
  }
}

export function editSettings(plan: ClientFilePlan, source: string): string {
  return prepareSettingsEdit(plan, source).result
}

export function prepareSettingsEdit(plan: ClientFilePlan, source: string, beforeMove?: string) {
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : ''
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const text = source.slice(bom.length).replaceAll(eol, '\n')
  requireFormat(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\ufeff]/.test(text) &&
    (eol === '\n' || !/(^|[^\r])\n/.test(source)))
  let preview = plan.client === 'opencode' ? openCodePreview(plan, beforeMove?.slice(bom.length) ?? text) : plan.preview
  if (plan.client === 'codewhale' && text.trim()) {
    const config = strictJson(text)
    requireFormat(config && typeof config === 'object' && !Array.isArray(config))
    if (Object.hasOwn(config, 'servers')) {
      if (Object.hasOwn(config, 'mcpServers')) throw new EditRefusal('codewhale-keys')
      // Keep the dry run and the actual edit on the same root, including for --remove.
      const [block, guide] = preview.split('\n\n')
      preview = JSON.stringify({ servers: JSON.parse(block).mcpServers }, null, 2) + '\n\n' +
        guide.replace('mcpServers.' + plan.name, 'servers.' + plan.name)
    }
  }
  if (plan.client === 'vscode-copilot') {
    // The old files hold `servers`, and take neither tools nor a call limit. The new ones ignore that key, so it can only be removed there.
    const config = text.trim() ? strictJson(text) : undefined, holds = (key: string) => Object.hasOwn(Object(config?.[key]), plan.name)
    if (/(?:^|[\\/])mcp\.json$/i.test(plan.path) || (plan.mode === 'remove' ? holds('servers') && !holds('mcpServers')
      : !/(?:^|[\\/])(?:\.mcp|mcp-config)\.json$/i.test(plan.path) && config && Object.hasOwn(config, 'servers') && !Object.hasOwn(config, 'mcpServers'))) {
      const [block, guide] = preview.split('\n\n')
      const { tools: _, timeout: __, ...entry } = JSON.parse(block).mcpServers[plan.name]
      preview = JSON.stringify({ servers: { [plan.name]: entry } }, null, 2) + '\n\n' +
        guide.replace('mcpServers.' + plan.name, 'servers.' + plan.name)
    }
  }
  const template = preview.split('\n\n', 1)[0]
  let result: string
  if (plan.client === 'hermes' || usesTomlFile(plan.client)) {
    const lines = text.split('\n')
    const edit = plan.client === 'hermes' ? editHermes : editToml
    edit(lines, template.split('\n'), plan)
    result = lines.join('\n')
  } else {
    result = editJson(text, template, plan)
    if (result !== text) JSON.parse(result)
  }
  return { result: bom + result.replaceAll('\n', eol), preview }
}
