/**
 * Keeps the tool list in docs/index.html in step with src/.
 *
 *   node docs/site-data.mjs          rebuild the list
 *   node docs/site-data.mjs --check  fail if the list is stale, or the page loads
 *                                    something remote or points at a missing file
 *
 * Needs Node 24 and no installed packages. It never opens a tool or its settings.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIENT_CONNECT_CATALOG, clientDisplayName } from '../src/client-catalog.ts'
import { generateClientConfig } from '../src/client-config-gen.ts'
import { isUserWritableClient } from '../src/client-write-support.ts'

const docs = dirname(fileURLToPath(import.meta.url))
const pagePath = join(docs, 'index.html')
const problems = []
const html = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const both = (en, zh) => en === zh ? html(en) : `<span class="en">${html(en)}</span><span class="zh" lang="zh-CN">${html(zh)}</span>`

/** Shown before anyone types. */
const usual = ['cursor', 'claude-code', 'codex', 't3', 'opencode']
/** Chinese names people type. The panel's search knows the same ones. */
const chinese = readFileSync(join(docs, '../src/client-search.ts'), 'utf8').match(/const chineseNames[^=]*= (\{[\s\S]*?\n\})/)
const chineseNames = chinese ? Function(`return ${chinese[1]}`)() : {}
if (!chinese) problems.push('src/client-search.ts no longer lists Chinese names')

/** `init --list` rows are "  id (aliases) | name | format | location". */
function locations(platform, lang) {
  const node = platform === 'win32' ? 'C:\\node\\node.exe' : '/opt/node'
  const text = generateClientConfig(['--list', '--platform', platform, '--lang', lang], {
    runtime: { command: node, runAsNode: false }, entryPath: platform === 'win32' ? 'C:\\hb\\dsh-bridge.mjs' : '/opt/dsh-bridge.mjs',
    dshHome: platform === 'win32' ? 'C:\\Users\\you\\.dsh' : '/home/you/.dsh', customHome: false, windows: platform === 'win32',
  })
  return new Map(text.split('\n').filter(line => line.startsWith('  ')).map(line => {
    const [id, , , ...where] = line.trim().split(' | ')
    return [id.split(' ')[0], where.join(' | ')]
  }))
}
const where = Object.fromEntries(['en', 'zh'].map(lang => [lang, { posix: locations('posix', lang), win32: locations('win32', lang) }]))

function place(id, lang) {
  const [posix, windows] = [where[lang].posix.get(id), where[lang].win32.get(id)]
  if (!posix || !windows) problems.push(`${id}: no location in init --list`)
  if (posix === windows) return posix
  return lang === 'zh' ? `Windows：${windows}。Linux、Mac：${posix}` : `Windows: ${windows}. Linux, Mac: ${posix}`
}

function connect(id) {
  if (['iflow', 'roo-code'].includes(id)) return ['It has shut down', '已经停运']
  if (id === 't3') return ['Six-digit code the first time', '第一次输六位数字']
  if (id === 'continue') return ['Click “Write config” in DSH. That covers the IDE extension. Add the cn settings by hand', '在 DSH 里点「写入配置」，只管 IDE 插件。命令行版 cn 要手动加']
  if (id === 'zeroclaw') return ['Click “Write config” in DSH. Then add dsh-bridge to a server group in ZeroClaw and give that group to an agent', '在 DSH 里点「写入配置」，再到 ZeroClaw 里把它加进服务组，分给要用的助手']
  if (isUserWritableClient(id)) return ['Click “Write config” in DSH', '在 DSH 里点「写入配置」']
  return ['Run the command DSH shows', '运行 DSH 给的命令']
}

const order = [...usual, ...CLIENT_CONNECT_CATALOG.map(c => c.id).filter(id => !usual.includes(id))]
const rows = order.map(id => {
  const { name, aliases } = CLIENT_CONNECT_CATALOG.find(c => c.id === id)
  const find = [...new Set([id, name, clientDisplayName(id, 'en'), clientDisplayName(id, 'zh'), ...aliases, ...chineseNames[id] ?? []])].join('|')
  return `          <tr${usual.includes(id) ? ' data-usual' : ''} data-find="${html(find)}"><th scope="row">${both(clientDisplayName(id, 'en'), clientDisplayName(id, 'zh'))}</th>` +
    `<td>${both(...connect(id))}</td><td>${both(place(id, 'en'), place(id, 'zh'))}</td></tr>`
})

function checkPage(page, counts) {
  const markup = page.replace(/<!--[\s\S]*?-->/g, '')
  if (/<(?:script|img|iframe|source|video|audio|embed|object)\b[^>]*\b(?:src|srcset|data)\s*=\s*["']?(?:https?:)?\/\//i.test(markup) ||
    /<link\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i.test(markup) || /@import|url\(\s*["']?(?:https?:)?\/\//i.test(markup) ||
    /\b(?:fetch|sendBeacon|XMLHttpRequest|WebSocket|EventSource|importScripts)\b/.test(markup)) {
    problems.push('the page must not load or send anything over the network')
  }
  for (const [, file] of markup.matchAll(/\b(?:src|href)="(assets\/[^"]+)"/g)) {
    if (!existsSync(join(docs, file))) problems.push(`missing image: docs/${file}`)
  }
  for (const [, file] of markup.matchAll(/\bdata-doc(?:-zh)?="([^"#]+)/g)) {
    if (!existsSync(resolve(docs, '..', file))) problems.push(`missing document: ${file}`)
  }
  const ids = [...markup.matchAll(/\sid="([^"]+)"/g)].map(m => m[1])
  for (const id of ids.filter((value, i) => ids.indexOf(value) !== i)) problems.push(`duplicate id: ${id}`)
  for (const [, id] of markup.matchAll(/\shref="#([^"]+)"/g)) if (!ids.includes(id)) problems.push(`broken page link: #${id}`)
  for (const [, name, shown] of markup.matchAll(/\bdata-count="(\w+)">([^<]*)</g)) {
    if (Number(shown) !== counts[name]) problems.push(`the page says ${shown} for ${name}, src/ has ${counts[name]}`)
  }
  const count = name => [...markup.matchAll(new RegExp(`class="(?:[^"]* )?${name}"`, 'g'))].length
  if (count('en') !== count('zh')) problems.push(`English and Chinese copy are unpaired: ${count('en')} and ${count('zh')}`)
}

const before = readFileSync(pagePath, 'utf8')
const [start, end] = ['<!-- tools:start -->', '<!-- tools:end -->']
const [from, to] = [before.indexOf(start), before.indexOf(end)]
if (from < 0 || to < from) throw Error('docs/index.html has no tool list')
const after = before.slice(0, from + start.length) + '\n' + rows.join('\n') + '\n' + before.slice(to)
checkPage(after, { clients: CLIENT_CONNECT_CATALOG.length, button: CLIENT_CONNECT_CATALOG.filter(c => connect(c.id)[0].startsWith('Click')).length })

const checking = process.argv.includes('--check')
if (checking && after !== before) problems.push('the tool list is stale; run node docs/site-data.mjs')
if (problems.length) {
  for (const problem of problems) console.error(`docs/index.html: ${problem}`)
  process.exit(1)
}
if (!checking && after !== before) writeFileSync(pagePath, after)
console.log(`docs/index.html: ${CLIENT_CONNECT_CATALOG.length} clients ${checking ? 'match src/' : 'written'}.`)
