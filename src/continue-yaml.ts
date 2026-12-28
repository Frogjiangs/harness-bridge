// Read only the YAML subset used by Continue. readConfig already caps the input
// at 1 MiB and decodes UTF-8 strictly. Validate the whole document before use.
export function parseContinueYaml(text: string): unknown {
  const source = text.replaceAll('\r\n', '\n')
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\ufeff]/.test(source)) throw Error()
  const rows = source.split('\n')
  let line = -1, row = '', col = 0, nodes = 0
  const plainKey = /[A-Za-z0-9_.-]+/y
  const space = () => { while (row[col] === ' ' || row[col] === '\t') col++ }
  const end = () => col === row.length || (row[col] === '#' && /[ \t]/.test(row[col - 1]))
  const dash = () => row[col] === '-' && (col + 1 === row.length || /[ \t]/.test(row[col + 1]))
  function count(depth: number) {
    if (depth > 64 || ++nodes > 200_000) throw Error()
  }

  function next() {
    while (++line < rows.length) {
      row = rows[line]
      col = row.search(/[^ ]/)
      if (col < 0 || row[col] === '#') continue
      if (row[col] === '\t') throw Error()
      return
    }
    col = -1
  }

  function quoted(): string {
    const start = col, quote = row[col++]
    while (col < row.length) {
      const ch = row[col++]
      if (quote === '"' && ch === '\\') { col++; continue }
      if (ch !== quote) continue
      if (quote === "'" && row[col] === "'") { col++; continue }
      if (quote === "'") return row.slice(start + 1, col - 1).replaceAll("''", "'")
      try {
        const value: string = JSON.parse(row.slice(start, col))
        if (!value.isWellFormed()) throw Error()
        return value
      } catch { throw Error() }
    }
    throw Error()
  }

  function plainScalar(value: string): unknown {
    if (/^(?:true|True|TRUE)$/.test(value)) return true
    if (/^(?:false|False|FALSE)$/.test(value)) return false
    if (/^(?:null|Null|NULL|~)$/.test(value)) return null
    // Match YAML 1.2 Core Schema scalars (unquoted numbers/floats/booleans/null).
    if (/^(?:0x[\da-fA-F]+|0o[0-7]+|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/.test(value)) return Number(value)
    if (/^[+-]?\.(?:inf|Inf|INF)$/.test(value)) return value.startsWith('-') ? -Infinity : Infinity
    if (/^\.(?:nan|NaN|NAN)$/.test(value)) return NaN
    return value
  }

  // Look ahead for a simple key. Quoted flow keys may use JSON's compact ":".
  function key(flow: boolean) {
    const start = col
    const isQuoted = row[col] === '"' || row[col] === "'"
    plainKey.lastIndex = col
    const raw = isQuoted ? quoted() : plainKey.exec(row)?.[0]
    if (raw === undefined) return
    if (!isQuoted) col = plainKey.lastIndex
    space()
    if (row[col] !== ':' || (!(flow && isQuoted) && col + 1 < row.length && !/[ \t]/.test(row[col + 1]))) {
      col = start
      return
    }
    const resolved = isQuoted ? raw : plainScalar(raw)
    const name = resolved === null ? '' : String(resolved)
    if (!name || /^(?:__proto__|constructor|prototype|<<)$/i.test(name)) throw Error()
    col++
    return name
  }

  function scalar(flow: boolean): unknown {
    if (row[col] === '"' || row[col] === "'") return quoted()
    // No anchors, aliases, tags, directives, complex keys or reserved indicators.
    if (dash() || /[&*!?%#@|>{}\[\],:\x60]/.test(row[col])) throw Error()
    const start = col
    while (!end() && !(flow && /[,\[\]{}]/.test(row[col]))) {
      if (row[col] === ':' && (col + 1 === row.length || /[ \t]/.test(row[col + 1]))) throw Error()
      col++
    }
    const value = row.slice(start, col).trimEnd()
    if (!value || /^(?:---|\.\.\.)(?:[ \t]|$)/.test(value)) throw Error()
    return plainScalar(value)
  }

  function flowSpace(indent: number) {
    space()
    if (!end()) return
    next()
    if (col < 0 || (col <= indent && !/[\]}]/.test(row[col]))) throw Error()
  }

  function inline(depth: number, indent: number, flow = false): unknown {
    count(depth)
    const list = row[col] === '['
    if (!list && row[col] !== '{') return scalar(flow)
    const close = list ? ']' : '}'
    const items: unknown[] = []
    const fields: Record<string, unknown> = Object.create(null)
    col++
    flowSpace(indent)
    while (row[col] !== close) {
      if (list) items.push(inline(depth + 1, indent, true))
      else {
        const name = key(true)
        if (!name || Object.hasOwn(fields, name)) throw Error()
        flowSpace(indent)
        fields[name] = inline(depth + 1, indent, true)
      }
      flowSpace(indent)
      if (row[col] === close) break
      if (row[col++] !== ',') throw Error()
      flowSpace(indent)
    }
    col++
    return list ? items : fields
  }

  function lineValue(depth: number, indent: number): unknown {
    if (row[col] === '|' || row[col] === '>') {
      // Prompt text is opaque, even when it contains YAML-looking lines.
      col++
      if (row[col] === '-' || row[col] === '+') col++
      space()
      if (!end()) throw Error()
      let contentIndent = -1
      while (line + 1 < rows.length) {
        const offset = rows[line + 1].search(/[^ ]/)
        if (offset >= 0) {
          if (offset <= indent) break
          if (contentIndent < 0) contentIndent = offset
          if (offset < contentIndent) throw Error()
        }
        line++
      }
      next()
      return null
    }
    const value = inline(depth, indent)
    space()
    if (!end()) throw Error()
    next()
    return value
  }

  function block(depth: number, parent: number): unknown {
    count(depth)
    const first = line, indent = col, list = dash()
    const items: unknown[] = []
    const fields: Record<string, unknown> = Object.create(null)
    do {
      const name = list ? undefined : key(false)
      if (list) col++
      else if (!name) {
        if (line !== first) throw Error()
        return lineValue(depth, parent)
      } else if (Object.hasOwn(fields, name)) throw Error()
      space()
      let value: unknown
      if (end()) {
        next()
        // A sequence can start at the same indentation as its parent key.
        value = col > indent || (!list && col === indent && dash()) ? block(depth + 1, indent) : null
      } else {
        // "- name: ..." starts a mapping at the column after the dash.
        value = list ? block(depth + 1, indent) : lineValue(depth + 1, indent)
      }
      if (name) fields[name] = value
      else items.push(value)
    } while (col === indent && dash() === list)
    return list ? items : fields
  }

  next()
  if (col === 0 && /^---(?:[ \t]+(?:#.*)?)?$/.test(row)) next()
  if (col < 0) throw Error()
  const document = block(0, -1)
  if (col >= 0) throw Error()
  return document
}
