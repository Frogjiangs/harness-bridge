/**
 * Bilingual CLI unit tests for `src/cli-i18n.ts`, `scripts/doctor.mjs`, and `scripts/owner-device.mjs`.
 *
 * Covers:
 * 1. Default Chinese output stays 100% compatible with existing behavior.
 * 2. `--lang en|zh` and `HB_LANG=en|zh` resolution & precedence (`--lang` overrides `HB_LANG`).
 * 3. `doctor.mjs --help --lang en`, `HB_LANG=en`, human-readable & JSON status outputs (field names unchanged,
 *    text fields natural English, zero leaked CJK characters).
 * 4. `owner-device.mjs --help --lang en`, `HB_LANG=en`, localized errors, unreadable status hint, and cross-platform wording.
 * 5. `localizeCliText` core state translations, composed suffixes (review count, officialBalance, version upgrade),
 *    and complete coverage of `NEXT` and `DIAGNOSTIC_TEXTS`.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { localizeCliText, normalizeCliLocale, resolveCliLocale } from '../src/cli-i18n.ts'
import { DIAGNOSTIC_TEXTS } from '../src/diagnostics.ts'
import { BRIDGE_ACTIVATION, NEXT, UPGRADE_CONNECTOR, UPGRADE_PLUGIN } from '../src/health-report.ts'
import { listenLocal } from '../src/local-link.ts'
import { devicePipe, deviceRecordPath, enrollDevice } from '../src/remembered-device.ts'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const OWNER_SCRIPT = join(ROOT, 'scripts', 'owner-device.mjs')
const DOCTOR_SCRIPT = join(ROOT, 'scripts', 'doctor.mjs')
const BANNER = "import { createRequire as __make } from 'node:module'; const require=__make(import.meta.url);"
const CJK_RE = /[\u4e00-\u9fff]/
const SESSION_ID = 'i18n-cli-session'
const JOB_ID = 'i18n-cli-job-001'
const T0 = Date.UTC(2026, 11, 27, 6, 0, 0)

let bundleDir = ''
let bundledDoctor = ''
const cleanups: Array<() => Promise<unknown> | unknown> = []

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), 'hb-i18n-cli-'))
  const outDir = join(bundleDir, 'conn')
  mkdirSync(outDir, { recursive: true })
  await build({
    absWorkingDir: ROOT,
    outdir: outDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outExtension: { '.js': '.mjs' },
    charset: 'utf8',
    logLevel: 'silent',
    banner: { js: BANNER },
    define: { __HB_VERSION__: JSON.stringify('0.4.100') },
    entryPoints: {
      'dsh-bridge': 'src/subscription-cli.ts',
      doctor: 'scripts/doctor.mjs',
    },
  })
  bundledDoctor = join(outDir, 'doctor.mjs')
}, 120_000)

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()?.() } catch { /* ignore */ }
  }
})

afterAll(() => {
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true, maxRetries: 4 })
})

function childEnv(home: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'XDG_RUNTIME_DIR', 'NODE_OPTIONS']
      .filter(key => process.env[key])
      .map(key => [key, process.env[key]!]),
  )
  const env: NodeJS.ProcessEnv = {
    ...base,
    DSH_HOME: home,
    HOME: platform() === 'win32' ? bundleDir : homedir(),
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

function runScript(entry: string, home: string, args: string[], extraEnv: Record<string, string | undefined> = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: home,
      env: childEnv(home, extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 20_000,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', s => { stdout += s })
    child.stderr.setEncoding('utf8').on('data', s => { stderr += s })
    child.once('error', reject)
    child.once('close', code => resolveRun({ code, stdout, stderr }))
  })
}

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'hb-i18n-home-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }))
  const bridgeDir = join(home, ...BRIDGE_ACTIVATION.slice(0, -1))
  mkdirSync(bridgeDir, { recursive: true, mode: 0o700 })
  return {
    home,
    bridgeDir,
    writeActivation(opts: { bridgeVersion?: string; phase?: 'ready' | 'closed' } = {}) {
      writeFileSync(
        join(home, ...BRIDGE_ACTIVATION),
        JSON.stringify({
          bridgeVersion: opts.bridgeVersion ?? '0.4.100',
          flashAvailable: true,
          capabilities: [],
          pid: process.pid,
          at: Date.now(),
          phase: opts.phase ?? 'ready',
        }),
        'utf8',
      )
    },
  }
}

describe('1. cli-i18n.ts locale resolution and core translations', () => {
  it('resolves default zh, --lang en|zh, --lang=en|zh, and HB_LANG with CLI precedence', () => {
    expect(resolveCliLocale([], {})).toBe('zh')
    expect(resolveCliLocale(['--help'], {})).toBe('zh')
    expect(resolveCliLocale(['--help', '--lang', 'en'], {})).toBe('en')
    expect(resolveCliLocale(['--lang=en-US', '--help'], {})).toBe('en')
    expect(resolveCliLocale(['--help'], { HB_LANG: 'en' })).toBe('en')
    expect(resolveCliLocale(['--help'], { HB_LANG: 'EN_US' })).toBe('en')
    expect(resolveCliLocale(['--help', '--lang', 'zh'], { HB_LANG: 'en' })).toBe('zh')
    expect(resolveCliLocale(['--lang=zh-CN'], { HB_LANG: 'en' })).toBe('zh')
    expect(resolveCliLocale(['--', '--lang', 'en'], {})).toBe('zh')
    expect(normalizeCliLocale('fr')).toBeUndefined()
  })

  it('keeps zh text byte-for-byte unchanged and translates core status + composed suffixes to English', () => {
    const sampleZh = '本次配对通过 · 有发送许可'
    expect(localizeCliText(sampleZh, 'zh')).toBe(sampleZh)
    expect(localizeCliText(sampleZh, 'en')).toBe('Pairing verified · Send permission granted')

    const composed = `${NEXT.regionUnavailable}另有 2 个工作会话待核实，接着问旧会话前先请用户核实。${NEXT.officialBalance}${UPGRADE_CONNECTOR}`
    expect(localizeCliText(composed, 'zh')).toBe(composed)
    const composedEn = localizeCliText(composed, 'en')
    expect(composedEn).not.toMatch(CJK_RE)
    expect(composedEn).toContain('region or network is unavailable')
    expect(composedEn).toContain('2 work sessions also await review')
    expect(composedEn).toContain('Official balance is enabled')
    expect(composedEn).toContain('reopen this T3 conversation')

    // Every NEXT entry and DIAGNOSTIC_TEXTS entry translates cleanly without CJK leftovers
    for (const [key, value] of Object.entries(NEXT)) {
      const translated = localizeCliText(value, 'en')
      expect(translated, `NEXT.${key}`).not.toBe(value)
      expect(translated, `NEXT.${key}`).not.toMatch(CJK_RE)
    }
    for (const text of [UPGRADE_PLUGIN, UPGRADE_CONNECTOR, ...DIAGNOSTIC_TEXTS]) {
      const translated = localizeCliText(text, 'en')
      expect(translated, text).not.toBe(text)
      expect(translated, text).not.toMatch(CJK_RE)
    }
  })
})

describe('2. doctor.mjs bilingual CLI (--lang en|zh & HB_LANG)', () => {
  it('keeps default Chinese help unchanged and prints full English help for --lang en and HB_LANG=en', async () => {
    const { home } = makeHome()

    const zhHelp = await runScript(DOCTOR_SCRIPT, home, ['--help'])
    expect(zhHelp.code, zhHelp.stderr).toBe(0)
    expect(zhHelp.stdout).toContain('用法：node doctor.mjs')
    expect(zhHelp.stdout).toContain('--remembered：')

    const enFlag = await runScript(DOCTOR_SCRIPT, home, ['--help', '--lang', 'en'])
    expect(enFlag.code, enFlag.stderr).toBe(0)
    expect(enFlag.stdout).toContain('Usage: node doctor.mjs')
    expect(enFlag.stdout).toContain('--lang en|zh')
    expect(enFlag.stdout).toContain('HB_LANG=en|zh')
    expect(enFlag.stdout).not.toMatch(CJK_RE)

    const enEnv = await runScript(DOCTOR_SCRIPT, home, ['--help'], { HB_LANG: 'en' })
    expect(enEnv.code, enEnv.stderr).toBe(0)
    expect(enEnv.stdout).toBe(enFlag.stdout)

    const zhOverride = await runScript(DOCTOR_SCRIPT, home, ['--help', '--lang', 'zh'], { HB_LANG: 'en' })
    expect(zhOverride.code, zhOverride.stderr).toBe(0)
    expect(zhOverride.stdout).toBe(zhHelp.stdout)

    const badLang = await runScript(DOCTOR_SCRIPT, home, ['--lang', 'invalid'], { HB_LANG: 'en' })
    expect(badLang.code).toBe(2)
    expect(badLang.stdout).toContain('Invalid connection name or option combination.')
    expect(badLang.stdout).not.toMatch(CJK_RE)
  })

  it('translates human-readable and JSON diagnostics cleanly while keeping JSON keys identical', async () => {
    const { home, bridgeDir, writeActivation } = makeHome()
    writeActivation()
    const grant = enrollDevice(bridgeDir, SESSION_ID, true)
    const port = await listenLocal({
      name: devicePipe(grant),
      deviceKey: grant.key,
      onPair: async () => true,
      async handle(_peer, body) {
        const cmd = body as Record<string, unknown>
        if (cmd.kind === 'health') {
          return {
            simulation: false, target: 'desktop', mode: 'subscription', ready: true, write: true,
            flashAvailable: true, bridgeVersion: '0.4.100', canSendNow: true,
            dshBusy: true, officialBalance: true,
            parallel: { enabled: true, max: 4, running: 1, queued: 2, review: 1 },
          }
        }
        if (cmd.kind === 'status') {
          return {
            simulation: false, id: JOB_ID, requestId: 'i18n-req', state: 'completed',
            startedAt: T0, updatedAt: T0 + 400, activity: { kind: 'terminal', action: 'none' },
            trace: {
              id: JOB_ID, state: 'completed', endpoint: 'go-1',
              steps: [
                { phase: 'queued', at: T0 },
                { phase: 'running', at: T0 + 100 },
                { phase: 'first-output', at: T0 + 250 },
                { phase: 'completed', at: T0 + 400 },
              ],
            },
          }
        }
        if (cmd.kind === 'route') {
          return { simulation: false, mode: 'auto', protocol: 1, lastUsed: 'go-1', meters: {} }
        }
        throw Error('UNEXPECTED')
      },
    })
    cleanups.push(() => port.close())

    // Default Chinese stays untouched
    const zhText = await runScript(bundledDoctor, home, ['--remembered'])
    expect(zhText.code, zhText.stderr).toBe(0)
    expect(zhText.stdout).toContain('MCP 已载入')
    expect(zhText.stdout).toContain('本次配对通过 · 有发送许可')
    expect(zhText.stdout).toContain('下一步：')

    // English human-readable output via --lang en
    const enText = await runScript(bundledDoctor, home, ['--remembered', '--lang', 'en'])
    expect(enText.code, enText.stderr).toBe(0)
    expect(enText.stdout).toContain('MCP loaded · 11 tools')
    expect(enText.stdout).toContain('Pairing verified · Send permission granted')
    expect(enText.stdout).toContain('DSH busy:')
    expect(enText.stdout).toContain('Official balance: enabled')
    expect(enText.stdout).toContain('Work sessions awaiting review: 1')
    expect(enText.stdout).toContain('Parallel jobs: 1 running, 2 queued (limit 4).')
    expect(enText.stdout).toContain('Next: ')
    expect(enText.stdout).not.toMatch(CJK_RE)

    // English JSON via HB_LANG=en keeps identical top-level keys with English text fields
    const zhJsonRes = await runScript(bundledDoctor, home, ['--remembered', '--json'])
    const enJsonRes = await runScript(bundledDoctor, home, ['--remembered', '--json'], { HB_LANG: 'en' })
    expect(zhJsonRes.code, zhJsonRes.stderr).toBe(0)
    expect(enJsonRes.code, enJsonRes.stderr).toBe(0)
    const zhReport = JSON.parse(zhJsonRes.stdout)
    const enReport = JSON.parse(enJsonRes.stdout)
    expect(Object.keys(enReport).sort()).toEqual(Object.keys(zhReport).sort())
    expect(enReport.state).toBe('ready')
    expect(enReport.summary).toBe('Pairing verified · Send permission granted')
    expect(enReport.next).toContain('doctor.mjs --remembered --status')
    expect(enJsonRes.stdout).not.toMatch(CJK_RE)

    // Job status & timeline in English
    const enJob = await runScript(bundledDoctor, home, ['--remembered', '--status', JOB_ID, '--lang', 'en'])
    expect(enJob.code, enJob.stderr).toBe(0)
    expect(enJob.stdout).toContain('Original job completed.')
    expect(enJob.stdout).toContain(`Job ID: ${JOB_ID}`)
    expect(enJob.stdout).toContain('Timeline: +0 ms queued → +100 ms running → +250 ms first output → +400 ms completed')
    expect(enJob.stdout).toContain('Dispatched endpoint: go-1')
    expect(enJob.stdout).toContain('Session last endpoint: go-1')
    expect(enJob.stdout).toContain('Next: View the original job result in DSH.')
    expect(enJob.stdout).not.toMatch(CJK_RE)
  })
})

describe('3. owner-device.mjs bilingual CLI (--lang en|zh & HB_LANG)', () => {
  it('keeps default Chinese unchanged and translates help, errors, and unreadable status hint in English', async () => {
    const { home, bridgeDir } = makeHome()

    // Default Chinese help
    const zhHelp = await runScript(OWNER_SCRIPT, home, ['--help'])
    expect(zhHelp.code, zhHelp.stderr).toBe(0)
    expect(zhHelp.stdout).toContain('本机授权维护')
    expect(zhHelp.stdout).toContain('用法：')

    // English help via --lang en and HB_LANG=en
    const enHelpFlag = await runScript(OWNER_SCRIPT, home, ['--help', '--lang', 'en'])
    expect(enHelpFlag.code, enHelpFlag.stderr).toBe(0)
    expect(enHelpFlag.stdout).toContain('Local device authorization maintenance')
    expect(enHelpFlag.stdout).toContain('Usage:')
    expect(enHelpFlag.stdout).toContain('--lang en|zh')
    expect(enHelpFlag.stdout).toContain('HB_LANG')
    expect(enHelpFlag.stdout).not.toMatch(CJK_RE)

    const enHelpEnv = await runScript(OWNER_SCRIPT, home, ['--help'], { HB_LANG: 'en' })
    expect(enHelpEnv.code, enHelpEnv.stderr).toBe(0)
    expect(enHelpEnv.stdout).toBe(enHelpFlag.stdout)

    // --lang zh overrides HB_LANG=en
    const zhOverride = await runScript(OWNER_SCRIPT, home, ['--help', '--lang', 'zh'], { HB_LANG: 'en' })
    expect(zhOverride.code, zhOverride.stderr).toBe(0)
    expect(zhOverride.stdout).toBe(zhHelp.stdout)

    // Error messages in English preserve machine error codes
    const badUsage = await runScript(OWNER_SCRIPT, home, ['remember', '--lang', 'en'])
    expect(badUsage.code).toBe(1)
    expect(badUsage.stderr).toContain('Invalid arguments.')
    expect(badUsage.stderr).toContain('USAGE')
    expect(badUsage.stderr).not.toMatch(CJK_RE)

    const missingStore = await runScript(OWNER_SCRIPT, home, ['remember', 'job-123', '--allow-send'], { HB_LANG: 'en' })
    expect(missingStore.code).toBe(1)
    expect(missingStore.stderr).toContain('Job store not found (live-desktop-jobs.sqlite)')
    expect(missingStore.stderr).toContain('DEVICE_MAINTENANCE_FAILED')
    expect(missingStore.stderr).not.toMatch(CJK_RE)

    // Corrupt device file -> status JSON keeps exact keys and translates hint in English
    writeFileSync(deviceRecordPath(bridgeDir), '{"broken', 'utf8')
    const statusZh = await runScript(OWNER_SCRIPT, home, ['status'])
    expect(statusZh.code, statusZh.stderr).toBe(0)
    const parsedZh = JSON.parse(statusZh.stdout)
    expect(parsedZh).toMatchObject({ remembered: false, allowSend: false, unreadable: true })
    expect(parsedZh.hint).toMatch(CJK_RE)

    const statusEn = await runScript(OWNER_SCRIPT, home, ['status', '--lang', 'en'])
    expect(statusEn.code, statusEn.stderr).toBe(0)
    const parsedEn = JSON.parse(statusEn.stdout)
    expect(Object.keys(parsedEn).sort()).toEqual(Object.keys(parsedZh).sort())
    expect(parsedEn).toMatchObject({ remembered: false, allowSend: false, unreadable: true })
    expect(parsedEn.hint).toContain('forget')
    expect(parsedEn.hint).not.toMatch(CJK_RE)

    // Cross-platform English ownerMessages coverage
    const ownerMod = await import(/* @vite-ignore */ new URL('../scripts/owner-device.mjs', import.meta.url).href)
    expect(ownerMod.ownerMessages('win32', 'en').HELP).toContain('%USERPROFILE%\\.dsh')
    expect(ownerMod.ownerMessages('win32', 'en').HELP).not.toMatch(CJK_RE)
    expect(ownerMod.ownerMessages('linux', 'en').HELP).toContain('~/.dsh')
    expect(ownerMod.ownerMessages('linux', 'en').HELP).not.toMatch(CJK_RE)
    expect(ownerMod.ownerMessages('win32', 'en').ERRORS.DESKTOP_RUNNING.text).toContain('profiles\\desktop\\lock')
    expect(ownerMod.ownerMessages('linux', 'en').ERRORS.DESKTOP_RUNNING.text).toContain('profiles/desktop/lock')
    for (const plat of ['win32', 'linux'] as const) {
      for (const [code, entry] of Object.entries(ownerMod.ownerMessages(plat, 'en').ERRORS)) {
        expect((entry as { text: string }).text, `${plat}.${code}`).not.toMatch(CJK_RE)
      }
    }
  })
})
