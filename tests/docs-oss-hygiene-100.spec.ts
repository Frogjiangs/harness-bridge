/**
 * Check both languages of the public homepage, operator guide and install guide.
 * Pure static file assertions: no DSH process, no network, no writes.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { resolveClientId } from '../src/client-catalog.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

const LEGACY_NUMERIC_SAMPLE = String.fromCharCode(49, 56, 51, 56, 56)
const LEGACY_ORG_SAMPLE = ['T3', 'School'].join('-')

const FORBIDDEN_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: '../release/', pattern: /\.\.\/release\// },
  { label: 'tmp/0300', pattern: /tmp[\\/]0300/i },
  { label: 'DSH-Smart-Flash-Lab', pattern: /DSH-Smart-Flash-Lab/i },
  { label: 'sf-only.cjs', pattern: /sf-only\.cjs/i },
  { label: 'A09', pattern: /(?<![A-Za-z0-9])A09(?![A-Za-z0-9])/ },
  { label: 'A07', pattern: /(?<![A-Za-z0-9])A07(?![A-Za-z0-9])/ },
  { label: 'legacy numeric user id', pattern: new RegExp(LEGACY_NUMERIC_SAMPLE) },
  { label: 'legacy org path', pattern: new RegExp(LEGACY_ORG_SAMPLE, 'i') },
  { label: 'D:\\DSH', pattern: /D:\\{1,2}DSH/i },
  { label: 'tests/r6/', pattern: /tests[\\/]r6[\\/]/i },
  { label: '0.4.86', pattern: /(?<![\d.])0\.4\.86(?![\d.])/ },
  { label: '0.4.36', pattern: /(?<![\d.])0\.4\.36(?![\d.])/ },
  { label: '0.4.24', pattern: /(?<![\d.])0\.4\.24(?![\d.])/ },
]

function readDoc(relPath: string): string {
  const full = join(ROOT, relPath)
  expect(existsSync(full), `missing required document: ${relPath}`).toBe(true)
  return readFileSync(full, 'utf8')
}

function stripFencedCode(md: string): string {
  return md.replace(/^```[^\n]*\r?\n[\s\S]*?^```[ \t]*$/gm, '')
}

function extractJsonBlocks(md: string): unknown[] {
  const blocks: unknown[] = []
  for (const match of md.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm)) {
    const raw = match[1].trim()
    expect(raw.length, 'JSON code block must not be empty').toBeGreaterThan(0)
    blocks.push(JSON.parse(raw))
  }
  return blocks
}

function gfmSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
}

function headingSlugs(md: string): Set<string> {
  const seen = new Map<string, number>()
  const slugs = new Set<string>()
  const clean = stripFencedCode(md)
  for (const match of clean.matchAll(/^#{1,6}\s+(.+?)\s*$/gm)) {
    const base = gfmSlug(match[1])
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    slugs.add(count === 0 ? base : `${base}-${count}`)
  }
  return slugs
}

function extractMarkdownLinks(md: string): string[] {
  const clean = stripFencedCode(md).replace(/`[^`\n]+`/g, 'code')
  const links: string[] = []
  for (const match of clean.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    links.push(match[1])
  }
  for (const match of clean.matchAll(/<(?:img|source)\b[^>]*?\bsrc(?:set)?=["']([^"']+)["']/gi)) {
    links.push(match[1])
  }
  return links
}

function assertNoForbiddenStrings(relPath: string, content: string): void {
  const hits = FORBIDDEN_PATTERNS
    .filter(({ pattern }) => pattern.test(content))
    .map(({ label }) => label)
  expect(hits, `${relPath} contains forbidden internal/stale references: ${hits.join(', ')}`).toEqual([])
}

function assertThreeT3McpConfigs(relPath: string, content: string): void {
  const parsed = extractJsonBlocks(content)
  const configs = parsed.filter((item): item is {
    mcpServers: { 'dsh-bridge': { command: string; args: string[]; env?: Record<string, string> } }
  } => {
    if (!item || typeof item !== 'object') return false
    const servers = (item as Record<string, unknown>).mcpServers
    if (!servers || typeof servers !== 'object') return false
    const entry = (servers as Record<string, unknown>)['dsh-bridge']
    if (!entry || typeof entry !== 'object') return false
    const rec = entry as Record<string, unknown>
    return typeof rec.command === 'string' && rec.command.trim() !== '' &&
      Array.isArray(rec.args) && rec.args.every(arg => typeof arg === 'string' && arg.trim() !== '') &&
      /(?:^|[\\/])dsh-bridge\.mjs$/.test(rec.args[0])
  })

  expect(configs.length, `${relPath} should include 3 parseable T3 MCP JSON config blocks`).toBeGreaterThanOrEqual(3)

  const flags = configs.map(c => c.mcpServers['dsh-bridge'].args.slice(1))
  expect(flags, `${relPath} missing manual pairing`).toContainEqual([])
  expect(flags, `${relPath} missing remembered pairing`).toContainEqual(['--remembered'])
  expect(flags, `${relPath} missing workspace-restricted pairing`).toContainEqual([
    '--remembered', '--workspace', expect.stringMatching(/^(?:[A-Za-z]:[\\/]|\/)/),
  ])
}

function assertInternalLinks(source: string, required: string[]): void {
  const content = readDoc(source)
  assertNoForbiddenStrings(source, content)
  if (content.includes('--write')) {
    expect(content, `${source} must explain how to undo a config edit`).toContain('--remove')
  }
  const links = extractMarkdownLinks(content)
  expect(links, `${source} navigation`).toEqual(expect.arrayContaining(required))

  const from = join(ROOT, source)
  for (const target of links) {
    if (/^(?:https?:|mailto:)/i.test(target)) continue
    const [file, hash] = target.split('#')
    const local = decodeURIComponent(file)
    const path = local ? resolve(dirname(from), local) : from
    const rel = relative(ROOT, path)
    expect(isAbsolute(local) || isAbsolute(rel) || /^\.\.(?:[\\/]|$)/.test(rel),
      `${source} must link inside the repository: ${target}`).toBe(false)
    expect(existsSync(path), `${source} has broken relative link: ${target}`).toBe(true)
    if (hash) {
      const slugs = headingSlugs(readFileSync(path, 'utf8'))
      expect(slugs.has(decodeURIComponent(hash)), `${source} has broken heading anchor: ${target}`).toBe(true)
    }
  }
}

for (const lang of ['en', 'zh']) {
  const zh = lang === 'zh'
  const suffix = zh ? '.zh-CN.md' : '.md'
  const other = zh ? '.md' : '.zh-CN.md'
  const readme = 'README' + suffix
  const live = 'LIVE-BRIDGE' + suffix
  const deploy = 'DEPLOY' + suffix
  const clients = 'MULTI-HARNESS-GUIDE' + suffix
  const revoke = zh ? '撤销记住本机' : 'Revoke remembered device'
  const disable = zh ? '停用桥接' : 'Disable bridge'

  describe(`Public documentation (${lang})`, () => {
    it('keeps both languages reachable and resolves local links, assets and anchors', () => {
      assertInternalLinks(readme, ['README' + other, 'docs/' + live, 'docs/' + deploy])
      assertInternalLinks('docs/' + live, ['LIVE-BRIDGE' + other, '../' + readme, deploy, clients])
      assertInternalLinks('docs/' + deploy, ['DEPLOY' + other, '../' + readme, live, clients])
    })

    it('introduces compatible DSH versions, a configuration preview, pairing and withdrawal', () => {
      const home = readDoc(readme)
      const preview = home.match(/\bdsh-bridge\.mjs init --client ([\w-]+)/)
      expect(resolveClientId(preview?.[1] ?? ''), `${readme} must preview a supported client`).toBeDefined()
      expect(stripFencedCode(home)).toMatch(zh
        ? /\[[^\]]*卸载[^\]]*\]\(docs\/DEPLOY\.zh-CN\.md(?:#[^)]+)?\)/
        : /\[[^\]]*\b(?:remove|uninstall)\b[^\]]*\]\(docs\/DEPLOY\.md(?:#[^)]+)?\)/i)
      extractJsonBlocks(home)
      for (const term of ['0.3.0-rc.2', '0.4.0-rc.1', 'Smart Flash', 'Windows',
        'bridge_pair', 'bridge_connection', 'bridge_health', revoke, disable]) {
        expect(home, readme).toContain(term)
      }
    })

    // Both the homepage and installation guide point to this language's operator guide.
    it('provides parseable T3 configs for manual, remembered and workspace-restricted pairing', () => {
      assertThreeT3McpConfigs('docs/' + live, readDoc('docs/' + live))
    })

    it('explains pairing, send access and how to resume a busy session', () => {
      const guide = readDoc('docs/' + live)
      for (const term of ['Smart Flash', 'dsh-bridge.mjs init --client t3', 'bridge_pair', 'bridge_connection',
        'bridge_health', 'allowSend', 'dshBusy', 'waitingForUser', 'bridge_status', 'bridge_wait']) {
        expect(guide, live).toContain(term)
      }
      expect(guide).toContain(zh ? '可发单' : 'Can send jobs')
      expect(guide).toContain(zh ? '允许这个工具发送和取消任务' : 'Allow this tool to send and cancel tasks')
      expect(guide).not.toContain('可以派任务')
      expect(guide).not.toContain('单独的桥接器本地包不带')
    })

    it('distinguishes cancellation, disconnection, device revocation and uninstall', () => {
      const guide = readDoc('docs/' + live)
      expect(guide).toMatch(/bridge_cancel\(\{\s*"id"\s*:/)
      expect(guide).toContain('bridge_disconnect({})')
      expect(guide).toContain(revoke)
      expect(guide).toContain(disable)
      expect(guide).toContain('node owner-device.mjs forget')
      expect(extractMarkdownLinks(guide)).toContain(deploy + (zh ? '#卸载桥接器' : '#remove-bridge'))
      expect(readDoc('docs/' + clients)).toMatch(/dsh-bridge\.mjs peer revoke .*--peer \S+ .*--direction (?:out|both)\b/)
    })

    it('locates the connector and covers installation, upgrade, rollback and removal', () => {
      const install = readDoc('docs/' + deploy)
      for (const term of ['Windows', 'macOS', 'Linux', 'DSH_HOME/connector/current', '--connector-dir',
        'owner-device.mjs', 'deploy-desktop.mjs preflight', 'deploy-desktop.mjs install --apply',
        '--previous-version', '--recovery-dir', 'deploy-desktop.mjs rollback', 'rolled-back', disable]) {
        expect(install, deploy).toContain(term)
      }
      expect(install).toMatch(zh ? /^##+\s+.*安装/m : /^##+\s+.*install/im)
      expect(install).toMatch(zh ? /升级/ : /\bupgrade\b/i)
      expect(install).toMatch(zh ? /^##+\s+.*回退/m : /^##+\s+.*roll ?back/im)
      expect(install).toMatch(zh ? /^##+\s+.*卸载/m : /^##+\s+.*(?:remove|uninstall)/im)
    })
  })
}
