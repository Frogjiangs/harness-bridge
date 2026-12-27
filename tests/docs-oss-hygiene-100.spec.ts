/**
 * OSS docs hygiene & consistency checks for README.md, docs/LIVE-BRIDGE.md and docs/DEPLOY.md.
 * Pure static file assertions: no DSH process, no network, no writes.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DOC_PATHS = [
  'README.md',
  'README.zh-CN.md',
  'docs/LIVE-BRIDGE.md',
  'docs/LIVE-BRIDGE.zh-CN.md',
  'docs/DEPLOY.md',
  'docs/DEPLOY.zh-CN.md',
] as const

const FORBIDDEN_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: '../release/', pattern: /\.\.\/release\// },
  { label: 'internal-tmp-dir', pattern: /\btmp[\\/]0\d{3}/i },
  { label: 'legacy-lab-dir', pattern: /Smart-Flash-Lab/i },
  { label: 'internal-rollback-script', pattern: /rollback-sf[\\/]/i },
  { label: 'internal-seat-tag', pattern: /(?<![A-Za-z0-9])A0[79](?![A-Za-z0-9])/ },
    { label: 'local-user-path', pattern: /[A-Z]:[\\/]+Users[\\/]+[^\s\\/"'`<>]+/i },
  { label: 'private-scratch-path', pattern: /[\\/]t3[\\/]scratch[\\/]\d{4}-\d{2}-\d{2}/i },
  { label: 'hardcoded-drive-dsh', pattern: /[A-Z]:\\{1,2}DSH\b/i },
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
  const clean = stripFencedCode(md).replace(/`[^`\n]+`/g, '')
  const links: string[] = []
  for (const match of clean.matchAll(/(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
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
    return typeof rec.command === 'string' && Array.isArray(rec.args)
  })

  expect(configs.length, `${relPath} should include 3 parseable T3 MCP JSON config blocks`).toBeGreaterThanOrEqual(3)

  const manual = configs.find(c => {
    const args = c.mcpServers['dsh-bridge'].args
    return args.length >= 1 && !args.includes('--remembered') && !args.includes('--workspace')
  })
  const rememberedOnly = configs.find(c => {
    const args = c.mcpServers['dsh-bridge'].args
    return args.includes('--remembered') && !args.includes('--workspace')
  })
  const rememberedWorkspace = configs.find(c => {
    const args = c.mcpServers['dsh-bridge'].args
    const remIdx = args.indexOf('--remembered')
    const wsIdx = args.indexOf('--workspace')
    return remIdx !== -1 && wsIdx === remIdx + 1 && typeof args[wsIdx + 1] === 'string' && args[wsIdx + 1].length > 0
  })

  expect(manual, `${relPath} missing manual-pairing T3 MCP JSON example`).toBeDefined()
  expect(rememberedOnly, `${relPath} missing --remembered T3 MCP JSON example`).toBeDefined()
  expect(rememberedWorkspace, `${relPath} missing --remembered --workspace (in order) T3 MCP JSON example`).toBeDefined()
}

describe('OSS documentation hygiene and consistency', () => {
  it('README.md and README.zh-CN.md are standalone open-source homepages free of internal traces and stale links', () => {
    const readme = readDoc('README.md')
    assertNoForbiddenStrings('README.md', readme)
    expect(readme).toContain('0.3.0-rc.2')
    expect(readme).toContain('0.4.0-rc.1')
    expect(readme).toContain('Smart Flash')
    expect(readme).toMatch(/Windows/)
    expect(readme).toMatch(/macOS|Linux/)
    expect(readme).toContain('docs/LIVE-BRIDGE.md')
    expect(readme).toContain('docs/DEPLOY.md')
    expect(readme).toMatch(/Uninstall/i)
    assertThreeT3McpConfigs('README.md', readme)

    const readmeZh = readDoc('README.zh-CN.md')
    assertNoForbiddenStrings('README.zh-CN.md', readmeZh)
    expect(readmeZh).toContain('0.3.0-rc.2')
    expect(readmeZh).toContain('0.4.0-rc.1')
    expect(readmeZh).toContain('Smart Flash')
    assertThreeT3McpConfigs('README.zh-CN.md', readmeZh)
  })

  it('docs/LIVE-BRIDGE.md and .zh-CN.md have clean hygiene, prerequisites, 3 parseable JSON configs and an uninstall section', () => {
    const guide = readDoc('docs/LIVE-BRIDGE.md')
    assertNoForbiddenStrings('docs/LIVE-BRIDGE.md', guide)
    expect(guide).toContain('Smart Flash')
    expect(guide).toMatch(/Windows/)
    expect(guide).toMatch(/macOS|Linux/)
    expect(guide).toContain('dshBusy')
    expect(guide).toMatch(/^##\s+.*(?:Uninstall|Revoke)/im)
    expect(guide).toContain('owner-device.mjs')
    assertThreeT3McpConfigs('docs/LIVE-BRIDGE.md', guide)

    const guideZh = readDoc('docs/LIVE-BRIDGE.zh-CN.md')
    assertNoForbiddenStrings('docs/LIVE-BRIDGE.zh-CN.md', guideZh)
    expect(guideZh).toContain('dshBusy')
    expect(guideZh).toContain('可发单')
    expect(guideZh).toContain('允许 T3 发送和取消任务')
    expect(guideZh).not.toContain('可以派任务')
    expect(guideZh).not.toContain('单独的桥接器本地包不带')
    expect(guideZh).toMatch(/^##\s+.*卸载/m)
    expect(guideZh).toContain('owner-device.mjs')
    assertThreeT3McpConfigs('docs/LIVE-BRIDGE.zh-CN.md', guideZh)
  })

  it('docs/DEPLOY.md and .zh-CN.md exist, are free of internal traces, and documents install, upgrade, rollback and uninstall', () => {
    const deploy = readDoc('docs/DEPLOY.md')
    assertNoForbiddenStrings('docs/DEPLOY.md', deploy)
    expect(deploy).toContain('%LOCALAPPDATA%\\DSH-Bridge\\connector\\current')
    expect(deploy).toContain('deploy-desktop.mjs')
    expect(deploy).toContain('owner-device.mjs')
    expect(deploy).toMatch(/^##\s+.*Install/im)
    expect(deploy).toMatch(/^##\s+.*Upgrade/im)
    expect(deploy).toMatch(/^##\s+.*Rollback/im)
    expect(deploy).toMatch(/^##\s+.*Uninstall/im)

    const deployZh = readDoc('docs/DEPLOY.zh-CN.md')
    assertNoForbiddenStrings('docs/DEPLOY.zh-CN.md', deployZh)
    expect(deployZh).toContain('%LOCALAPPDATA%\\DSH-Bridge\\connector\\current')
    expect(deployZh).toContain('deploy-desktop.mjs')
    expect(deployZh).toContain('owner-device.mjs')
    expect(deployZh).toMatch(/^##\s+.*安装/m)
    expect(deployZh).toMatch(/^##\s+.*升级/m)
    expect(deployZh).toMatch(/^##\s+.*回退/m)
    expect(deployZh).toMatch(/^##\s+.*卸载/m)
  })

  it('all relative internal links and section anchors in the docs resolve to existing targets', () => {
    const slugCache = new Map<string, Set<string>>()
    const slugsOf = (absPath: string) => {
      if (!slugCache.has(absPath)) {
        const md = readFileSync(absPath, 'utf8')
        const slugs = headingSlugs(md)
        for (const match of stripFencedCode(md).matchAll(/<a\s+id=["']([^"']+)["']/gi)) {
          slugs.add(match[1])
        }
        slugCache.set(absPath, slugs)
      }
      return slugCache.get(absPath)!
    }

    for (const relPath of DOC_PATHS) {
      const content = readDoc(relPath)
      const absSource = join(ROOT, relPath)
      const links = extractMarkdownLinks(content)
      for (const rawTarget of links) {
        if (/^(?:https?:|mailto:|file:)/i.test(rawTarget)) continue
        const [filePart, hashPart] = rawTarget.split('#')
        const targetAbs = filePart ? resolve(dirname(absSource), decodeURIComponent(filePart)) : absSource
        expect(existsSync(targetAbs), `${relPath} has broken relative link: ${rawTarget}`).toBe(true)
        if (hashPart) {
          const anchor = decodeURIComponent(hashPart)
          expect(
            slugsOf(targetAbs).has(anchor),
            `${relPath} has broken heading anchor: ${rawTarget}`,
          ).toBe(true)
        }
      }
    }
  })
})
