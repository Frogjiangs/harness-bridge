/**
 * 0.4.85 pure in-memory TDD regression tests for core runtime `@deepseek-ai/*` decoupling:
 * 1. Static zero-runtime `@deepseek-ai/*` guards:
 *    - `src/desktop.ts` and `src/workers.ts` must have no non-`import type` imports
 *      from `@deepseek-ai/` (allowing `import type ... from '@deepseek-ai/...'`,
 *      forbidding value `import`, side-effect `import`, runtime `export ... from`,
 *      `require('@deepseek-ai/...')`, and dynamic `import('@deepseek-ai/...')`).
 *    - `src/dsh-home.ts` must exist, contain zero `@deepseek-ai/` references, and
 *      export `defaultDshHome`.
 *    - `src/health-report.ts` and `src/remembered-device.ts` must both import
 *      `defaultDshHome` from `./dsh-home.ts` and contain zero `@deepseek-ai/` references.
 * 2. Behavioral parity:
 *    - `deviceDirectory()` must equal `join(resolveDshHome(), 'state', 'harness-bridge')`
 *      across unset, empty, whitespace-only, tilde (`~`, `~/`, `~\`), surrounding-whitespace,
 *      relative, absolute, and `~other/dsh` `DSH_HOME` values while strictly restoring
 *      `process.env.DSH_HOME` in `try / finally`.
 *
 * Isolation guarantee: pure in-memory path checks and read-only source inspection;
 * never writes to disk or touches the user's real `~/.dsh`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshPath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { deviceDirectory } from '../src/remembered-device.ts'

const ORIGINAL_DSH_HOME = process.env.DSH_HOME

afterEach(() => {
  if (ORIGINAL_DSH_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_DSH_HOME
})

function srcFilePath(relativeToSrc: string): string {
  return fileURLToPath(new URL(`../src/${relativeToSrc}`, import.meta.url))
}

/** Strips `//` and block comments while keeping string literals intact. */
function stripComments(source: string): string {
  return source
    .replace(/^\uFEFF/, '')
    .replace(
      /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
      (match: string, literal: string | undefined): string => {
        if (literal !== undefined) return literal
        return match.startsWith('/*') ? (match.includes('\n') ? '\n' : ' ') : ''
      },
    )
}

/** Removes only pure type-only `@deepseek-ai/*` import/export statements. */
function stripAllowedTypeOnlyDeepseekImports(code: string): string {
  return code
    .replace(
      /(?<=^|[;\r\n])[ \t]*import\s+type(?:\s*\{[^}]*\}|\s+\*\s+as\s+[A-Za-z_$][\w$]*|\s+[A-Za-z_$][\w$]*)\s*\bfrom\s*(['"])@deepseek-ai\/[^'"]*\1/g,
      '',
    )
    .replace(
      /(?<=^|[;\r\n])[ \t]*export\s+type(?:\s*\{[^}]*\}|\s*\*(?:\s+as\s+[A-Za-z_$][\w$]*)?)\s*\bfrom\s*(['"])@deepseek-ai\/[^'"]*\1/g,
      '',
    )
}

/** Returns any runtime `@deepseek-ai/*` import/re-export/require/dynamic-import found in `rawSource`. */
function findRuntimeDeepseekImports(rawSource: string): string[] {
  const withoutComments = stripComments(rawSource)
  const remaining = stripAllowedTypeOnlyDeepseekImports(withoutComments)
  const violations: string[] = []
  const patterns: ReadonlyArray<RegExp> = [
    // Static runtime `import ... from '@deepseek-ai/...'` (named, default, namespace, mixed)
    /\bimport(?=\s|[{*])\s*[^;'"`\r\n][^;'"`]*?\bfrom\s*(['"])@deepseek-ai\/[^'"]*\1/g,
    // Side-effect `import '@deepseek-ai/...'`
    /\bimport\s*(['"])@deepseek-ai\/[^'"]*\1/g,
    // Static runtime `export ... from '@deepseek-ai/...'`
    /\bexport(?=\s|[{*])\s*[^;'"`\r\n][^;'"`]*?\bfrom\s*(['"])@deepseek-ai\/[^'"]*\1/g,
    // CommonJS `require('@deepseek-ai/...')` and `import x = require('@deepseek-ai/...')`
    /\brequire\s*\(\s*(['"`])@deepseek-ai\/[^'"`]*\1\s*\)/g,
    // Dynamic `import('@deepseek-ai/...')`
    /\bimport\s*\(\s*(['"`])@deepseek-ai\/[^'"`]*\1/g,
  ]
  for (const pattern of patterns) {
    for (const match of remaining.matchAll(pattern)) {
      violations.push(match[0].trim())
    }
  }
  if (violations.length === 0 && remaining.includes('@deepseek-ai/')) {
    for (const line of remaining.split(/\r?\n/)) {
      if (line.includes('@deepseek-ai/')) violations.push(line.trim())
    }
  }
  return violations
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Checks that `code` (comment-stripped) exports a runtime value named `symbol`. */
function exportsValueSymbol(code: string, symbol: string): boolean {
  const declPattern = new RegExp(
    `(?<=^|[;\\r\\n])[ \\t]*export\\s+(?:(?:async\\s+)?function|const|let|var)\\s+${escapeRegExp(symbol)}\\b`,
  )
  if (declPattern.test(code)) return true
  for (const match of code.matchAll(/(?<=^|[;\r\n])[ \t]*export\s*\{([^}]*)\}/g)) {
    const items = (match[1] ?? '').split(',').map(item => item.trim()).filter(Boolean)
    for (const item of items) {
      if (/^type\s+/.test(item)) continue
      const parts = item.split(/\s+as\s+/)
      const exportedName = (parts[1] ?? parts[0] ?? '').trim()
      if (exportedName === symbol) return true
    }
  }
  return false
}

/** Checks that `code` (comment-stripped) value-imports `symbol` from `specifier`. */
function importsValueSymbolFrom(code: string, symbol: string, specifier: string): boolean {
  const pattern = new RegExp(
    `(?<=^|[;\\r\\n])[ \\t]*import\\s*(?:[A-Za-z_$][\\w$]*\\s*,\\s*)?\\{([^}]*)\\}\\s*\\bfrom\\s*(['"])${escapeRegExp(specifier)}\\2`,
    'g',
  )
  for (const match of code.matchAll(pattern)) {
    const items = (match[1] ?? '').split(',').map(item => item.trim()).filter(Boolean)
    for (const item of items) {
      if (/^type\s+/.test(item)) continue
      const importedName = (item.split(/\s+as\s+/)[0] ?? '').trim()
      if (importedName === symbol) return true
    }
  }
  return false
}

function withDshHome<T>(value: string | undefined, run: () => T): T {
  const saved = process.env.DSH_HOME
  if (value === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = value
  try {
    return run()
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }
}

describe('0.4.85 static zero-runtime @deepseek-ai/* guards', () => {
  it('src/desktop.ts contains no non-`import type` @deepseek-ai/ imports', () => {
    const source = readFileSync(srcFilePath('desktop.ts'), 'utf8')
    expect(findRuntimeDeepseekImports(source)).toEqual([])
  })

  it('src/workers.ts contains no non-`import type` @deepseek-ai/ imports', () => {
    const source = readFileSync(srcFilePath('workers.ts'), 'utf8')
    expect(findRuntimeDeepseekImports(source)).toEqual([])
  })

  it('src/dsh-home.ts exists, has zero @deepseek-ai/ references, and exports defaultDshHome', () => {
    const path = srcFilePath('dsh-home.ts')
    expect(existsSync(path)).toBe(true)
    const source = readFileSync(path, 'utf8')
    expect(source).not.toContain('@deepseek-ai/')
    expect(exportsValueSymbol(stripComments(source), 'defaultDshHome')).toBe(true)
  })

  it('src/health-report.ts imports defaultDshHome from ./dsh-home.ts and has zero @deepseek-ai/ references', () => {
    const source = readFileSync(srcFilePath('health-report.ts'), 'utf8')
    expect(source).not.toContain('@deepseek-ai/')
    expect(importsValueSymbolFrom(stripComments(source), 'defaultDshHome', './dsh-home.ts')).toBe(true)
  })

  it('src/remembered-device.ts imports defaultDshHome from ./dsh-home.ts and has zero @deepseek-ai/ references', () => {
    const source = readFileSync(srcFilePath('remembered-device.ts'), 'utf8')
    expect(source).not.toContain('@deepseek-ai/')
    expect(importsValueSymbolFrom(stripComments(source), 'defaultDshHome', './dsh-home.ts')).toBe(true)
  })
})

describe('0.4.85 deviceDirectory() parity with resolveDshHome()', () => {
  it('matches resolveDshHome() when DSH_HOME is unset', () => {
    withDshHome(undefined, () => {
      const expectedHome = resolveDshHome()
      expect(expectedHome).toBe(resolve(join(homedir(), '.dsh')))
      const actual = deviceDirectory()
      expect(actual).toBe(join(expectedHome, 'state', 'harness-bridge'))
      expect(isAbsolute(actual)).toBe(true)
    })
  })

  it('matches resolveDshHome() when DSH_HOME is empty string ""', () => {
    withDshHome('', () => {
      const expectedHome = resolveDshHome()
      expect(expectedHome).toBe(resolve(join(homedir(), '.dsh')))
      const actual = deviceDirectory()
      expect(actual).toBe(join(expectedHome, 'state', 'harness-bridge'))
      expect(isAbsolute(actual)).toBe(true)
    })
  })

  it('matches resolveDshHome() when DSH_HOME is whitespace-only "   \\t "', () => {
    withDshHome('   \t ', () => {
      const expectedHome = resolveDshHome()
      expect(expectedHome).toBe(resolve(join(homedir(), '.dsh')))
      const actual = deviceDirectory()
      expect(actual).toBe(join(expectedHome, 'state', 'harness-bridge'))
      expect(isAbsolute(actual)).toBe(true)
    })
  })

  it('matches resolveDshHome() when DSH_HOME is "~"', () => {
    withDshHome('~', () => {
      const expectedHome = resolveDshHome()
      expect(expectedHome).toBe(resolve(homedir()))
      const actual = deviceDirectory()
      expect(actual).toBe(join(expectedHome, 'state', 'harness-bridge'))
      expect(isAbsolute(actual)).toBe(true)
    })
  })

  it('matches resolveDshHome() when DSH_HOME is "~/custom-dsh-085"', () => {
    withDshHome('~/custom-dsh-085', () => {
      const expectedHome = resolveDshHome()
      expect(expectedHome).toBe(resolve(join(homedir(), 'custom-dsh-085')))
      const actual = deviceDirectory()
      expect(actual).toBe(join(expectedHome, 'state', 'harness-bridge'))
      expect(isAbsolute(actual)).toBe(true)
    })
  })

  it('matches resolveDshHome() when DSH_HOME is "~\\\\custom-dsh-085"', () => {
    withDshHome('~\\custom-dsh-085', () => {
      const expectedHome = resolveDshHome()
      expect(expectedHome).toBe(resolve(join(homedir(), 'custom-dsh-085')))
      const actual = deviceDirectory()
      expect(actual).toBe(join(expectedHome, 'state', 'harness-bridge'))
      expect(isAbsolute(actual)).toBe(true)
    })
  })

  it('matches resolveDshHome() when DSH_HOME has surrounding whitespace "  ~/spaced-085  "', () => {
    withDshHome('  ~/spaced-085  ', () => {
      const expectedHome = resolveDshHome()
      const actual = deviceDirectory()
      expect(actual).toBe(join(expectedHome, 'state', 'harness-bridge'))
      expect(isAbsolute(actual)).toBe(true)
    })
  })

  it('matches resolveDshHome() when DSH_HOME is relative "./rel-dsh-085"', () => {
    withDshHome('./rel-dsh-085', () => {
      const expectedHome = resolveDshHome()
      expect(expectedHome).toBe(resolve('./rel-dsh-085'))
      const actual = deviceDirectory()
      expect(actual).toBe(join(expectedHome, 'state', 'harness-bridge'))
      expect(isAbsolute(actual)).toBe(true)
    })
  })

  it('matches resolveDshHome() when DSH_HOME is an absolute path', () => {
    const absHome = resolve(join(tmpdir(), 'hb-core-decouple-085-abs'))
    withDshHome(absHome, () => {
      const expectedHome = resolveDshHome()
      expect(expectedHome).toBe(absHome)
      const actual = deviceDirectory()
      expect(actual).toBe(join(expectedHome, 'state', 'harness-bridge'))
      expect(isAbsolute(actual)).toBe(true)
    })
  })

  it('matches resolveDshHome() when DSH_HOME is "~other/dsh" without tilde expansion', () => {
    withDshHome('~other/dsh', () => {
      const expectedHome = resolveDshHome()
      expect(expectedHome).toBe(resolve('~other/dsh'))
      const actual = deviceDirectory()
      expect(actual).toBe(join(expectedHome, 'state', 'harness-bridge'))
      expect(actual).not.toBe(join(resolve(join(homedir(), 'other/dsh')), 'state', 'harness-bridge'))
      expect(isAbsolute(actual)).toBe(true)
    })
  })

  // The plugin (live-index.ts) finds the same folder through DSH's own dshPath. Both must meet at one grant.
  it.each([undefined, '', '   \t ', '~', '~/custom-dsh-085', '~\\custom-dsh-085', '  ~/spaced-085  ', './rel-dsh-085', '~other/dsh',
    resolve(join(tmpdir(), 'hb-core-decouple-085-abs')), resolve(join(tmpdir(), 'hb-core-decouple-085-tail')) + ' '])(
    'connector and plugin look in the same folder when DSH_HOME is %j', value => {
      withDshHome(value, () => { expect(deviceDirectory()).toBe(dshPath('state', 'harness-bridge')) })
    })
})
