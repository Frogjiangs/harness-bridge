/** v0.5.46: a command nobody gave a language speaks Chinese on a Chinese system and English on any other. One rule for all of them. */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { resolveCliLocale, systemCliLocale } from '../src/cli-i18n.ts'
import { planClientInit } from '../src/client-config-gen.ts'
import { parseClientDetectArgs } from '../src/client-detect.ts'
import { runPeerCli } from '../src/peer-cli.ts'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const HAN = /\p{Script=Han}/u

/** What Node reports for the user's own Windows locale, and on a Mac or Linux without LANG. */
function osLocale(locale: string | Error) {
  vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function () {
    if (locale instanceof Error) throw locale
    return { resolvedOptions: () => ({ locale }) }
  } as never)
}
afterEach(() => { vi.restoreAllMocks() })

describe('the system language', () => {
  it.each(['en-US', 'zh-CN'])('LC_ALL, then LC_MESSAGES, then LANG, whatever the computer itself speaks (%s)', computer => {
    osLocale(computer)
    for (const [env, expected] of [
      [{ LANG: 'zh_CN.UTF-8' }, 'zh'], [{ LANG: 'zh_TW.UTF-8' }, 'zh'], [{ LANG: 'en_US.UTF-8' }, 'en'],
      [{ LANG: 'zh_CN.UTF-8', LC_MESSAGES: 'en_GB.UTF-8' }, 'en'], [{ LANG: 'en_US.UTF-8', LC_ALL: 'zh_CN.UTF-8' }, 'zh'],
      [{ LANG: 'fr_FR.UTF-8' }, 'en'], [{ LANG: 'ja_JP.UTF-8' }, 'en'], [{ LANG: 'C.UTF-8' }, 'en'], [{ LANG: 'C' }, 'en'], [{ LC_ALL: 'POSIX' }, 'en'],
      [{ LC_ALL: 'C', LANG: 'zh_CN.UTF-8' }, 'en'], [{ LC_ALL: '  ', LC_MESSAGES: '', LANG: 'zh_CN.UTF-8' }, 'zh'],
      [{ LANG: ' ' }, computer === 'zh-CN' ? 'zh' : 'en'],
    ] as const) expect(systemCliLocale(env), JSON.stringify(env)).toBe(expected)
  })

  it('Windows, which sets none of them: the locale of the Windows user', () => {
    for (const [locale, expected] of [['zh-CN', 'zh'], ['zh-Hans-CN', 'zh'], ['en-US', 'en'], ['de-DE', 'en']] as const) {
      osLocale(locale)
      expect(systemCliLocale({ SystemRoot: 'C:\\Windows' }), locale).toBe(expected)
      vi.restoreAllMocks()
    }
    // Git Bash does set LANG, and what the user's shell says comes first.
    osLocale('zh-CN')
    expect(systemCliLocale({ LANG: 'en_US.UTF-8' })).toBe('en')
  })

  it('English when nothing tells', () => {
    for (const nothing of ['', 'und', Error('no Intl')]) {
      osLocale(nothing)
      expect(systemCliLocale({})).toBe('en')
      vi.restoreAllMocks()
    }
  })

  it('--lang, then HB_LANG, come before it', () => {
    const zh = { LANG: 'zh_CN.UTF-8' }, en = { LANG: 'en_US.UTF-8' }
    expect(resolveCliLocale([], zh)).toBe('zh')
    expect(resolveCliLocale([], en)).toBe('en')
    expect(resolveCliLocale([], { ...zh, HB_LANG: 'en' })).toBe('en')
    expect(resolveCliLocale(['--lang', 'zh'], { ...en, HB_LANG: 'en' })).toBe('zh')
    expect(resolveCliLocale([], { ...zh, HB_LANG: 'fr' })).toBe('zh')
  })
})

describe('every command follows it', () => {
  const box = mkdtempSync(join(realpathSync(tmpdir()), 'hb164-lang-'))
  afterAll(() => { rmSync(box, { recursive: true, force: true, maxRetries: 5 }) })
  const env = (extra: Record<string, string>) => ({
    ...Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])),
    HOME: box, USERPROFILE: box, APPDATA: box, LOCALAPPDATA: box, DSH_HOME: join(box, 'dsh'), TEMP: box, TMP: box, TMPDIR: box, ...extra,
  })
  const run = (file: string, args: string[], extra: Record<string, string>) => {
    const r = spawnSync(process.execPath, ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', join(ROOT, file), ...args],
      { cwd: box, env: env(extra), encoding: 'utf8', windowsHide: true, timeout: 20_000 })
    return r.stdout + r.stderr
  }
  const commands: [string, string[]][] = [
    ['src/subscription-cli.ts', ['--help']],
    ['src/subscription-cli.ts', ['--no-such-option']],
    ['src/subscription-cli.ts', ['init', '--detect']],
    ['src/subscription-cli.ts', ['init', '--client', 'cursor']],
    ['src/subscription-cli.ts', ['init', '--no-such-option']],
    ['scripts/doctor.mjs', ['--help']],
    ['scripts/doctor.mjs', ['--clients', '--client', 'cursor']],
    ['scripts/owner-device.mjs', ['--help']],
    ['scripts/owner-device.mjs', ['no-such-action']],
    ['scripts/deploy-desktop.mjs', ['--help']],
  ]
  it.each(commands)('%s %j', (file, args) => {
    try {
      expect(run(file, args, { LANG: 'zh_CN.UTF-8' })).toMatch(HAN)
      expect(run(file, args, { LANG: 'en_US.UTF-8' })).not.toMatch(HAN)
      expect(run(file, [...args, '--lang', 'zh'], { LANG: 'en_US.UTF-8' })).toMatch(HAN)
      expect(run(file, args, { LANG: 'en_US.UTF-8', HB_LANG: 'zh' })).toMatch(HAN)
    } finally { rmSync(join(box, 'dsh'), { recursive: true, force: true }) }
  })

  it('peer, which had this rule first, still does', async () => {
    const help = async (extra: Record<string, string>) => {
      const lines: string[] = []
      await runPeerCli(['--help'], { env: extra, stdout: line => lines.push(line), stderr: line => lines.push(line) })
      return lines.join('\n')
    }
    expect(await help({ LANG: 'zh_CN.UTF-8' })).toMatch(HAN)
    expect(await help({ LANG: 'en_US.UTF-8' })).not.toMatch(HAN)
    // It used to answer a French system in Chinese.
    osLocale('fr-FR')
    expect(await help({ LANG: 'fr_FR.UTF-8' })).not.toMatch(HAN)
  })
})

it('the rule is written once, and a program that calls these without naming a language gets Chinese', async () => {
  const read = (dir: string) => readdirSync(join(ROOT, dir)).filter(f => /\.(ts|mjs)$/.test(f) && !f.includes('.test.'))
    .filter(f => /LC_MESSAGES|resolvedOptions\(\)\.locale/.test(readFileSync(join(ROOT, dir, f), 'utf8')))
  expect([...read('src'), ...read('scripts')]).toEqual(['cli-i18n.ts'])
  osLocale('en-US')
  const { deployDesktop } = await import(new URL('../scripts/deploy-desktop.mjs', import.meta.url).href)
  for (const language of [undefined, '', '  ', 'fr']) {
    expect(planClientInit([], { runtime: { command: '/n/node', runAsNode: false }, entryPath: '/n/dsh-bridge.mjs', dshHome: '/d', customHome: false, windows: false, language })).toMatch(HAN)
    expect(parseClientDetectArgs(['--detect'], { windows: false, language }).locale).toBe('zh')
    expect(String(await deployDesktop(['--help'], { env: { HB_LANG: language } }))).toMatch(HAN)
  }
  expect(parseClientDetectArgs(['--detect'], { windows: false, language: 'en' }).locale).toBe('en')
})
