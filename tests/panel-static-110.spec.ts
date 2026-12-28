// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'
import { localize } from '../src/client/i18n.ts'

const han = /\p{Script=Han}/u
const base = fileURLToPath(new URL('../', import.meta.url))
const source = (name: string) => readFileSync(join(base, 'src/client', name), 'utf8')
const card = 'panel/ClientConnectCard.tsx'

describe('panel static boundaries', () => {
  it('covers every Chinese literal of the setup card with an exact English translation and no duplicate keys', () => {
    const pairs = Array.from(source('i18n.ts').matchAll(/^  (\[".*"\]),\r?$/gm), m => JSON.parse(m[1]) as [string, string])
    const dictionary = new Map(pairs)
    expect(dictionary.size).toBe(pairs.length)
    const keys = Array.from(source(card).matchAll(/['"]([^'"\n]*?\p{Script=Han}[^'"\n]*?)['"]/gu), m => m[1]!)
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) {
      expect(dictionary.has(key), key).toBe(true)
      expect(localize(key, 'en')).toBe(dictionary.get(key))
      expect(localize(key, 'en')).not.toMatch(han)
      expect(localize(key, 'zh')).toBe(key)
    }
    expect(localize('待核实', 'en')).toBe('Pending review')
  })

  it('retains the 47 legacy panel anchors, module budgets and no host or network access', () => {
    const legacy = ['BridgePanel.tsx', ...readdirSync(join(base, 'src/client/panel'))
      .filter(f => /\.tsx?$/.test(f)).map(f => 'panel/' + f).filter(f => f !== card)]
    const anchors = new Set(legacy.flatMap(file => source(file).match(/(?:data-hb[\w-]*|dataHb)="[\w-]+"/g) ?? []))
    const expected = {
      'data-hb': 'alias-input body cleanup-cancel cleanup-confirm cleanup-submit cleanup-toggle close connection-name ' +
        'disable-hint enable-submit find-input find-toggle footer footer-close header job-subagents job-wait lang-toggle ' +
        'manage-back manage-toggle needs-review other-session pair-allow-send pair-code-input pair-confirm ' +
        'pair-extended pair-reject panel refresh route-picked title unconfigured wait-live',
      'data-hb-action': 'cancel-remember change-permission clear-unreadable confirm-clear-unreadable confirm-remember ' +
        'confirm-revoke revoke-remember start-remember switch-session',
      'data-hb-queued': 'true',
      'data-hb-remember-form': 'clear-unreadable revoke',
      'data-hb-remember': 'prerequisite',
      dataHb: 'pair',
    }
    const original = Object.entries(expected).flatMap(([attr, values]) => values.split(' ').map(v => attr + '="' + v + '"'))
    expect(original).toHaveLength(47)
    expect([...anchors]).toEqual(expect.arrayContaining(original))
    const limits = { 'BridgePanel.tsx': 320, [card]: 300, 'panel/PanelPrimitives.tsx': 400 }
    for (const [name, max] of Object.entries(limits)) {
      const text = source(name)
      expect(text.trimEnd().split(/\r?\n/).length, name).toBeLessThanOrEqual(max)
      expect(text).not.toMatch(/from\s+['"]@deepseek-ai\/|\bfetch\s*\(|XMLHttpRequest|WebSocket/)
    }
  })

  it('bundles the panel entry points without host runtime imports, warnings or dependency cycles', async () => {
    const entryPoints = ['src/client/index.tsx', 'src/client/BridgePanel.tsx', 'src/client/' + card]
    const result = await build({
      absWorkingDir: base, bundle: true, write: false, packages: 'external', metafile: true,
      entryPoints, outdir: 'out', platform: 'node', format: 'esm',
    })
    expect(result.errors).toEqual([])
    expect(result.warnings).toEqual([])
    const inputs = result.metafile.inputs
    const visited = new Set<string>()
    function visit(name: string, stack: string[]) {
      if (visited.has(name)) return
      expect(stack, 'Cycle at ' + name).not.toContain(name)
      for (const dep of inputs[name]!.imports) {
        expect(dep.path).not.toMatch(/^@deepseek-ai\//)
        if (!dep.external) visit(dep.path, [...stack, name])
      }
      visited.add(name)
    }
    for (const name of Object.keys(inputs)) visit(name, [])
  })
})
