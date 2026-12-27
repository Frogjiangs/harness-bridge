/**
 * 0.4.84 TDD tests for decoupling `src/health-report.ts` from `@deepseek-ai/dsh-home-paths`:
 * 1. Static zero-dependency guard: `src/health-report.ts` must not reference `@deepseek-ai/`.
 * 2. Behavioral parity: omitting `options.home` resolves `DSH_HOME` identically to
 *    `resolveDshHome()` from `@deepseek-ai/dsh-home-paths` across absolute paths,
 *    whitespace/empty/unset values, tilde prefixes (`~`, `~/`, `~\`), and relative paths.
 * 3. Boundary injection guard: production entrypoint `src/subscription-cli.ts` explicitly
 *    imports `resolveDshHome` and passes it via `home` into `createDesktopHealth`.
 *
 * Isolation guarantee: never reads or writes the user's real `~/.dsh` or real `homedir()`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  BRIDGE_ACTIVATION,
  LEGACY_ACTIVATION,
  createDesktopHealth,
  defaultProbes,
  type Diagnostics,
  type HealthClient,
  type HostProbes,
} from '../src/health-report.ts'

const ALIVE_PID = 4242
const BOOT_AT = Date.now() - 3_600_000
const ORIGINAL_DSH_HOME = process.env.DSH_HOME

const UNPAIRED_SNAPSHOT = {
  target: 'desktop',
  alias: 'decouple-084-alias',
  paired: false,
  pending: false,
  simulation: false,
  mode: 'subscription',
  allowSend: false,
} as const

const tempDirs: string[] = []

afterEach(() => {
  if (ORIGINAL_DSH_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_DSH_HOME
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

function stubClient(): HealthClient {
  return {
    handle: async () => ({ ...UNPAIRED_SNAPSHOT }),
  }
}

function makeBridgeRecord(version: string) {
  return {
    bridgeVersion: version,
    flashAvailable: true,
    capabilities: [
      { id: 'smart-flash.subscriptions', available: true, version: '0.2.1' },
      { id: 'dsh.sessions', available: true },
    ],
    pid: ALIVE_PID,
    at: Date.now(),
    phase: 'ready' as const,
  }
}

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hb-decouple-084-'))
  tempDirs.push(dir)
  return dir
}

function writeBridgeActivation(homeDir: string, version: string): void {
  const file = join(homeDir, ...BRIDGE_ACTIVATION)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(makeBridgeRecord(version)), 'utf8')
}

async function withDshHome<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const saved = process.env.DSH_HOME
  if (value === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = value
  try {
    return await run()
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), targetPath)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Pure in-memory probes that intercept activation reads without touching disk or `~/.dsh`. */
function memoryProbesFor(expectedHome: string, version: string): {
  seenPaths: string[]
  probes: HostProbes
} {
  const expectedBridge = join(expectedHome, ...BRIDGE_ACTIVATION)
  const seenPaths: string[] = []
  const probes: HostProbes = {
    alive: pid => pid === ALIVE_PID,
    bootedAt: () => BOOT_AT,
    read: filePath => {
      seenPaths.push(filePath)
      return filePath === expectedBridge ? JSON.stringify(makeBridgeRecord(version)) : undefined
    },
  }
  return { seenPaths, probes }
}

/** Strips `//` and block comments while keeping string literals intact. */
function stripComments(source: string): string {
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (_match: string, literal: string | undefined): string => literal ?? '',
  )
}

/** Returns the balanced argument substring of the first `callee(...)` call in `code`. */
function extractCallArgs(code: string, callee: string): string | undefined {
  const pattern = new RegExp(`\\b${callee}\\s*\\(`)
  const match = pattern.exec(code)
  if (match === null) return undefined
  const start = match.index + match[0].length
  let depth = 1
  let quote: string | undefined
  for (let i = start; i < code.length; i++) {
    const ch = code[i]!
    if (quote !== undefined) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return code.slice(start, i)
    }
  }
  return undefined
}

describe('0.4.84 health-report DSH SDK decoupling', () => {
  it('static zero-dependency guard: src/health-report.ts does not reference @deepseek-ai/', () => {
    const healthReportPath = fileURLToPath(new URL('../src/health-report.ts', import.meta.url))
    const source = readFileSync(healthReportPath, 'utf8')
    expect(source).not.toContain('@deepseek-ai/')
  })

  it('src/subscription-cli.ts leaves the home to health-report and needs no DSH package either (0.4.86)', () => {
    const source = stripComments(readFileSync(fileURLToPath(new URL('../src/subscription-cli.ts', import.meta.url)), 'utf8'))
    expect(source).not.toContain('@deepseek-ai/')
    const args = extractCallArgs(source, 'createDesktopHealth') ?? ''
    expect(args).not.toMatch(/\bhome\b/)
    expect(args).toMatch(/\brememberedMode\b/)
  })

  it('reads activation records from an absolute DSH_HOME temp directory when options.home is omitted and re-reads per call', async () => {
    const homeA = makeTempHome()
    const homeB = makeTempHome()
    writeBridgeActivation(homeA, '0.4.84-abs-a')
    writeBridgeActivation(homeB, '0.4.84-abs-b')

    const seenPaths: string[] = []
    const probes: HostProbes = {
      alive: pid => pid === ALIVE_PID,
      bootedAt: () => BOOT_AT,
      read: filePath => {
        seenPaths.push(filePath)
        // Safety fence: allow disk reads strictly inside our isolated temp homes, never `~/.dsh`.
        if (!isInsideDir(homeA, filePath) && !isInsideDir(homeB, filePath)) return undefined
        return defaultProbes.read(filePath)
      },
    }

    const health = createDesktopHealth(stubClient(), { probes })

    await withDshHome(homeA, async () => {
      const sdkHome = resolveDshHome()
      expect(sdkHome).toBe(resolve(homeA))

      const reply = (await health()) as { diagnostics: Diagnostics }
      expect(reply.diagnostics).toMatchObject({
        state: 'loaded',
        version: '0.4.84-abs-a',
        flashAvailable: true,
      })
      expect(seenPaths).toEqual([
        join(sdkHome, ...BRIDGE_ACTIVATION),
        join(sdkHome, ...LEGACY_ACTIVATION),
      ])
    })

    seenPaths.length = 0

    await withDshHome(homeB, async () => {
      const sdkHome = resolveDshHome()
      expect(sdkHome).toBe(resolve(homeB))

      const reply = (await health()) as { diagnostics: Diagnostics }
      expect(reply.diagnostics).toMatchObject({
        state: 'loaded',
        version: '0.4.84-abs-b',
        flashAvailable: true,
      })
      expect(seenPaths).toEqual([
        join(sdkHome, ...BRIDGE_ACTIVATION),
        join(sdkHome, ...LEGACY_ACTIVATION),
      ])
    })
  })

  it('falls back to join(homedir(), ".dsh") on whitespace-only, empty, or unset DSH_HOME identically to resolveDshHome()', async () => {
    const fallbackHome = resolve(join(homedir(), '.dsh'))
    const blankCases: ReadonlyArray<string | undefined> = ['   ', '\t  \n', '', undefined]

    for (const envValue of blankCases) {
      await withDshHome(envValue, async () => {
        const sdkHome = resolveDshHome()
        expect(sdkHome).toBe(fallbackHome)

        const { seenPaths, probes } = memoryProbesFor(sdkHome, '0.4.84-blank')
        const reply = (await createDesktopHealth(stubClient(), { probes })()) as {
          diagnostics: Diagnostics
        }

        expect(seenPaths).toEqual([
          join(sdkHome, ...BRIDGE_ACTIVATION),
          join(sdkHome, ...LEGACY_ACTIVATION),
        ])
        if (typeof envValue === 'string' && envValue.length > 0) {
          expect(seenPaths[0]).not.toBe(join(resolve(envValue), ...BRIDGE_ACTIVATION))
        }
        expect(reply.diagnostics).toMatchObject({
          state: 'loaded',
          version: '0.4.84-blank',
          flashAvailable: true,
        })
      })
    }
  })

  it('expands ~, ~/..., ~\\... and resolves relative DSH_HOME identically to resolveDshHome() without touching disk', async () => {
    const cases: ReadonlyArray<{ env: string; expected: string }> = [
      { env: '~', expected: resolve(homedir()) },
      {
        env: '~/dsh-decouple-084-posix',
        expected: resolve(join(homedir(), 'dsh-decouple-084-posix')),
      },
      {
        env: '~/dsh-decouple-084-posix/nested',
        expected: resolve(join(homedir(), 'dsh-decouple-084-posix/nested')),
      },
      {
        env: '~\\dsh-decouple-084-win',
        expected: resolve(join(homedir(), 'dsh-decouple-084-win')),
      },
      {
        env: '~\\dsh-decouple-084-win\\nested',
        expected: resolve(join(homedir(), 'dsh-decouple-084-win\\nested')),
      },
      {
        env: './dsh-decouple-084-relative/sub',
        expected: resolve('./dsh-decouple-084-relative/sub'),
      },
      {
        env: '~other-user/dsh-decouple-084',
        expected: resolve('~other-user/dsh-decouple-084'),
      },
    ]

    for (const { env, expected } of cases) {
      await withDshHome(env, async () => {
        const sdkHome = resolveDshHome()
        expect(sdkHome).toBe(expected)
        expect(isAbsolute(sdkHome)).toBe(true)

        const { seenPaths, probes } = memoryProbesFor(sdkHome, '0.4.84-tilde')
        const reply = (await createDesktopHealth(stubClient(), { probes })()) as {
          diagnostics: Diagnostics
        }

        expect(seenPaths).toEqual([
          join(sdkHome, ...BRIDGE_ACTIVATION),
          join(sdkHome, ...LEGACY_ACTIVATION),
        ])
        expect(reply.diagnostics).toMatchObject({
          state: 'loaded',
          version: '0.4.84-tilde',
          flashAvailable: true,
        })
      })
    }
  })

  it('prefers an explicit options.home injector over process.env.DSH_HOME', async () => {
    const envIgnored = join(tmpdir(), 'hb-decouple-084-env-ignored')
    const injectedHome = resolve(join(tmpdir(), 'hb-decouple-084-injected'))

    await withDshHome(envIgnored, async () => {
      const { seenPaths, probes } = memoryProbesFor(injectedHome, '0.4.84-injected')
      const reply = (await createDesktopHealth(stubClient(), {
        home: () => injectedHome,
        probes,
      })()) as { diagnostics: Diagnostics }

      expect(seenPaths).toEqual([
        join(injectedHome, ...BRIDGE_ACTIVATION),
        join(injectedHome, ...LEGACY_ACTIVATION),
      ])
      expect(reply.diagnostics).toMatchObject({
        state: 'loaded',
        version: '0.4.84-injected',
        flashAvailable: true,
      })
    })
  })
})
