/** Search for the setup card. Names, IDs and aliases come from the shared catalog. */
import { CLIENT_CONNECT_CATALOG, renamed, retired, type McpClient } from './client-catalog.ts'

/** The original eight clients, offered before anyone types. */
export const COMMON_CLIENTS: readonly McpClient[] =
  ['t3', 'claude-code', 'codex', 'cursor', 'windsurf', 'opencode', 'antigravity', 'generic']

// Search words only. The CLI accepts and lists the catalog's ASCII aliases.
const chineseNames: Partial<Record<McpClient, readonly string[]>> = {
  'claude-code': ['克劳德'],
  'claude-desktop': ['克劳德桌面版'],
  'gemini-cli': ['双子座'],
  'qwen-code': ['千问', '通义千问'],
  hermes: ['赫尔墨斯', '赫耳墨斯'],
  iflow: ['心流'],
  'amazon-q': ['亚马逊'],
  codebuddy: ['腾讯云代码助手'],
  antigravity: ['反重力'],
  openclaw: ['龙虾', '小龙虾'],
  'cherry-studio': ['樱桃'],
  generic: ['通用', '其他'],
}

/** "OpenClaw" and "mcphub.nvim" are two words each. */
function words(text: string): string[] {
  return text.normalize('NFKC').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

/** Each term from every word onwards, so "my pi", "mypi" and "pi" all lead to Oh-My-Pi. The name comes first. */
const index = CLIENT_CONNECT_CATALOG.map(({ id, name, aliases }) => ({
  id,
  terms: [name, id, ...aliases, ...renamed[id] ?? [], ...chineseNames[id] ?? []].map(term => words(term).map((_, i, all) => all.slice(i).join(''))),
}))

const INSIDE_WORD = 3
const NO_MATCH = 4

function rank(terms: readonly string[][], query: string): number {
  return Math.min(...terms.map((starts, i) => {
    const whole = starts[0]!
    return whole === query ? 0 : i === 0 && whole.startsWith(query) ? 1
      : starts.some(s => s.startsWith(query)) ? 2 : whole.includes(query) ? INSIDE_WORD : NO_MATCH
  }))
}

/**
 * Closest matches first, or undefined when there is nothing to search for. Matches inside a word
 * count only when no word starts with the query: "omp" is Oh-My-Pi, not CodeCompanion.
 */
export function searchClients(query: string): McpClient[] | undefined {
  const parts = words(query)
  if (!parts.length) return
  const ranked = index.map(({ id, terms }) => ({
    id, rank: Math.min(rank(terms, parts.join('')), Math.max(...parts.map(part => rank(terms, part)))),
  }))
  const limit = ranked.some(r => r.rank < INSIDE_WORD) ? INSIDE_WORD : NO_MATCH
  return ranked.filter(r => r.rank < limit).sort((a, b) => a.rank - b.rank).map(r => r.id)
}

// Keep the panel's prefix and alias ranking. Fall back to edit distance for misspellings.
export function suggestClients(input: string): McpClient[] {
  if (input.length > 64) return []
  const parts = words(input)
  if (parts.length > 1 && ['ide', 'editor', 'exe', 'dev'].includes(parts.at(-1)!)) parts.pop()
  const query = parts.join('')
  if (query.length < 3 && !/^\p{Script=Han}{2}$/u.test(query)) return []
  const hits = searchClients(query)
  if (hits?.length) return hits.filter(id => !retired[id]).slice(0, 3)
  const limit = query.length < 5 ? 1 : 2
  return index.map(({ id, terms }) => ({ id, score: Math.min(...terms.map(([term]) => distance(query, term, limit))) }))
    .filter(r => !retired[r.id] && r.score <= limit).sort((a, b) => a.score - b.score).slice(0, 3).map(r => r.id)
}

/** The one known name a mistyped word is closest to, or undefined. */
export function closestName(input: string, names: readonly string[]): string | undefined {
  if (input.length < 3 || input.length > 32) return
  const limit = input.length < 5 ? 1 : 2
  const [best] = names.map(name => ({ name, score: distance(input, name, limit) }))
    .filter(r => r.score <= limit).sort((a, b) => a.score - b.score)
  return best?.name
}

function distance(query: string, term: string, limit: number): number {
  // Two edits turn most four-letter words into some client. Allow only a swap, such as "trea".
  if (query.length === 4 && [0, 1, 2].some(i => term === query.slice(0, i) + query[i + 1] + query[i] + query.slice(i + 2))) return 1
  if (Math.abs(term.length - query.length) > limit) return limit + 1
  const row = Array.from({ length: term.length + 1 }, (_, i) => i)
  for (let i = 1; i <= query.length; i++) {
    let diagonal = row[0]
    row[0] = i
    for (let j = 1; j <= term.length; j++) {
      const above = row[j]
      row[j] = Math.min(above + 1, row[j - 1] + 1, diagonal + Number(query[i - 1] !== term[j - 1]))
      diagonal = above
    }
  }
  return row[term.length]
}
