// Read-only client diagnostics. readConfig bounds the UTF-8 input to 1 MiB.
// Keep strict JSON validation in the separate settings editor.
const whitespace = (c: string) => c === ' ' || c === '\t' || c === '\r' || c === '\n'

function skipTrivia(text: string, i: number): number {
  while (i < text.length) {
    if (whitespace(text[i])) i++
    else if (text.startsWith('//', i)) {
      i += 2
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2)
      if (end < 0) throw Error()
      i = end + 2
    } else break
  }
  return i
}

function stripExtensions(text: string): string {
  let start = text.startsWith('\uFEFF') ? 1 : 0
  let out = '', previous = '', depth = 0
  for (let i = start; i < text.length;) {
    const c = text[i]
    if (whitespace(c)) { i++; continue }
    if (c === '/') {
      const end = skipTrivia(text, i)
      if (end === i) throw Error()
      // A comment separates tokens. Never turn 1/**/2 into 12.
      out += text.slice(start, i) + ' '
      start = i = end
      continue
    }
    if (c === ',') {
      // Dropping the last comma must not repair [,], {,} or [1,,].
      if (!previous || previous === '[' || previous === '{' || previous === ',') throw Error()
      out += text.slice(start, i)
      start = i = skipTrivia(text, i + 1)
      if (text[i] !== ']' && text[i] !== '}') out += ','
    } else if (c === '"') {
      i++
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
      if (i >= text.length) throw Error()
      i++
    } else {
      if ((c === '{' || c === '[') && ++depth > 64) throw Error()
      if ((c === '}' || c === ']') && --depth < 0) throw Error()
      i++
    }
    previous = c
  }
  return out + text.slice(start)
}

export function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(stripExtensions(text))
  } catch {
    // JSON.parse messages may include credentials from the source.
    throw Error()
  }
}
