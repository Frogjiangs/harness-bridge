// H09 · machine-generated MCP contract of the desktop connector (dsh-bridge.mjs).
// Only `initialize` + `tools/list` are sent: no tool is called, so no connector
// ever opens the DSH pipe. Each child gets a private HOME/APPDATA/DSH_HOME.
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

export const TOOL_COUNT = 11
const KEEP = ['type', 'enum', 'const', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum',
  'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems', 'uniqueItems']

function shape(schema = {}) {
  const out = {}
  for (const k of KEEP) if (schema[k] !== undefined) out[k] = schema[k]
  if (schema.items) out.items = shape(schema.items)
  for (const k of ['anyOf', 'oneOf']) if (schema[k]) out[k] = schema[k].map(shape)
  return out
}

/** Names, parameters, constraints and required fields; descriptions kept apart (not compared for breakage). */
export function normalize(tools) {
  const out = {}
  for (const t of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
    const s = t.inputSchema ?? {}
    const params = {}
    for (const [k, v] of Object.entries(s.properties ?? {}).sort(([a], [b]) => a.localeCompare(b))) params[k] = shape(v)
    out[t.name] = { params, required: [...(s.required ?? [])].sort(), additionalProperties: s.additionalProperties ?? null,
      outputSchema: t.outputSchema ? true : false }
  }
  return out
}

/** Reason codes the connector can put in `error.reason` (keys of its advice table, plus BAD_COMMAND). */
export function reasonCodes(source) {
  const start = source.search(/(?:var|const) advice(?:: Record<string, string>)? = \{/)
  if (start < 0) return null
  const open = source.indexOf('{', start)
  const body = source.slice(open + 1, source.indexOf('\n}', open))
  const keys = [...body.matchAll(/^\s*([A-Za-z_]+):/gm)].map(m => m[1])
  if (/reason = ["']BAD_COMMAND["']/.test(source)) keys.push('BAD_COMMAND')
  return [...new Set(keys)].sort()
}

export function errorEnvelope(source) {
  return /error: \{ code: ["']bridge_command_failed["'], reason, message/.test(source) ? 'error{code:bridge_command_failed,reason,message}' : null
}

export function isolatedEnv(root) {
  const home = join(root, 'dsh-home')
  mkdirSync(home, { recursive: true })
  const env = { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, TMPDIR: root,
    DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents') }
  for (const k of ['SystemRoot', 'windir', 'PATH', 'PATHEXT', 'SystemDrive', 'ComSpec']) if (process.env[k]) env[k] = process.env[k]
  return env
}

/** Raw newline-delimited JSON-RPC: initialize, initialized, tools/list. Returns { server, tools }. */
export function listTools({ command = process.execPath, args, env, cwd, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false })
    let buf = '', server
    const timer = setTimeout(() => { finish(Error('tools/list timeout')) }, timeoutMs)
    let done = false
    function finish(error, value) {
      if (done) return
      done = true
      clearTimeout(timer)
      try { child.stdin.end() } catch {}
      // Settle only after the child (which holds cwd) has exited, so its private root can be removed.
      const kill = setTimeout(() => { if (child.exitCode === null) child.kill() }, 1500)
      const settle = () => { clearTimeout(kill); error ? reject(error) : resolve(value) }
      child.exitCode !== null || child.signalCode !== null ? settle() : child.once('exit', settle)
    }
    const send = m => child.stdin.write(JSON.stringify(m) + '\n')
    child.on('error', finish)
    child.stdout.on('data', chunk => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
        if (!line) continue
        let m; try { m = JSON.parse(line) } catch { continue }
        if (m.id === 1) {
          server = m.result?.serverInfo
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
        } else if (m.id === 2) finish(m.error ? Error('tools/list error') : null, { server, tools: m.result.tools })
      }
    })
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'h09-contract', version: '1' } } })
  })
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** Rows of a compatibility diff old → new. kind: removed-tool | added-tool | removed-param | added-param |
 * became-required | no-longer-required | constraint | removed-reason | added-reason | strictness. */
export function diff(older, newer) {
  const rows = []
  for (const name of new Set([...Object.keys(older.tools), ...Object.keys(newer.tools)])) {
    const a = older.tools[name], b = newer.tools[name]
    if (!b) { rows.push({ tool: name, kind: 'removed-tool' }); continue }
    if (!a) { rows.push({ tool: name, kind: 'added-tool' }); continue }
    for (const p of new Set([...Object.keys(a.params), ...Object.keys(b.params)])) {
      if (!b.params[p]) rows.push({ tool: name, param: p, kind: 'removed-param' })
      else if (!a.params[p]) rows.push({ tool: name, param: p, kind: 'added-param', required: b.required.includes(p) })
      else if (!sameJson(a.params[p], b.params[p])) rows.push({ tool: name, param: p, kind: 'constraint', from: a.params[p], to: b.params[p] })
    }
    for (const p of b.required) if (!a.required.includes(p)) rows.push({ tool: name, param: p, kind: 'became-required' })
    for (const p of a.required) if (!b.required.includes(p)) rows.push({ tool: name, param: p, kind: 'no-longer-required' })
    if (a.additionalProperties !== b.additionalProperties) rows.push({ tool: name, kind: 'strictness', from: a.additionalProperties, to: b.additionalProperties })
  }
  for (const r of older.reasons ?? []) if (!(newer.reasons ?? []).includes(r)) rows.push({ kind: 'removed-reason', reason: r })
  for (const r of newer.reasons ?? []) if (!(older.reasons ?? []).includes(r)) rows.push({ kind: 'added-reason', reason: r })
  if (older.envelope !== newer.envelope) rows.push({ kind: 'envelope', from: older.envelope, to: newer.envelope })
  return rows
}

/** A row that can break an existing caller of the older version. */
export const breaking = row => ['removed-tool', 'removed-param', 'became-required', 'removed-reason', 'envelope'].includes(row.kind)
  || row.kind === 'added-param' && row.required
  || row.kind === 'constraint' && !widens(row.from, row.to)
  || row.kind === 'strictness' && row.to === false

const STRING_ENUM_KEYS = new Set(['type', 'enum', 'minLength', 'maxLength', 'pattern'])

function widens(a, b) {
  // Relaxing a string enum to an open string schema is compatible when every previously allowed
  // enum value still satisfies the new string bounds/pattern.
  if (a.type === 'string' && Array.isArray(a.enum) && b.type === 'string' && b.enum === undefined && b.const === undefined) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    if ([...keys].every(k => STRING_ENUM_KEYS.has(k)) && a.enum.every(v =>
      typeof v === 'string'
      && (b.minLength === undefined || v.length >= b.minLength)
      && (b.maxLength === undefined || v.length <= b.maxLength)
      && (b.pattern === undefined || new RegExp(b.pattern).test(v))
    )) return true
  }
  // Only plain bounds/enum widening counts as compatible; anything else is reported as breaking.
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const k of keys) {
    if (sameJson(a[k], b[k])) continue
    if (k === 'enum' && Array.isArray(a.enum) && Array.isArray(b.enum) && a.enum.every(v => b.enum.includes(v))) continue
    if ((k === 'maxLength' || k === 'maximum' || k === 'maxItems') && (b[k] === undefined || a[k] !== undefined && b[k] >= a[k])) continue
    if ((k === 'minLength' || k === 'minimum' || k === 'minItems') && (b[k] === undefined || a[k] !== undefined && b[k] <= a[k])) continue
    return false
  }
  return true
}
