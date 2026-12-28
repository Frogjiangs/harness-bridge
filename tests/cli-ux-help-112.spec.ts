/**
 * Focused CLI UX regressions (0.4.112):
 * 1. Connector entry (`src/subscription-cli.ts` / `dsh-bridge.mjs`) --help/-h, --version/-v,
 *    bilingual --lang/HB_LANG help & error output, and subcommand --help boundaries.
 * 2. doctor.mjs and owner-device.mjs zh/en --help symmetry, including --lang/HB_LANG, --hold 55s,
 *    --json, exit codes, and ledger-stats/ledger-compact.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  classifySubscriptionArgs,
  connectorVersion,
  formatSubscriptionError,
  formatSubscriptionHelp,
  parseSubscriptionArgs,
} from '../src/subscription-cli.ts'

// 命令行默认跟随系统语言。下面核对的是中文，所以在这里写明，不看机器碰巧用什么语言。
process.env.HB_LANG = 'zh'

const test: typeof import('node:test').test = process.env.VITEST
  ? (await import('vitest')).it as unknown as typeof import('node:test').test
  : (await import('node:test')).test

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SUBSCRIPTION_CLI = join(ROOT, 'src', 'subscription-cli.ts')
const DOCTOR_SCRIPT = join(ROOT, 'scripts', 'doctor.mjs')
const OWNER_SCRIPT = join(ROOT, 'scripts', 'owner-device.mjs')
const HAN = /[\u4e00-\u9fff]/
const NODE_FLAGS = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning']

type RunResult = { code: number | null; stdout: string; stderr: string }

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HB_LANG']) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) env[key] = value
  return env
}

function runNode(
  entry: string,
  args: string[],
  options: { flags?: string[]; env?: Record<string, string | undefined>; cwd?: string } = {},
): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    execFile(
      process.execPath,
      [...(options.flags ?? []), entry, ...args],
      { cwd: options.cwd ?? ROOT, env: cleanEnv(options.env), timeout: 15_000, windowsHide: true, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err && typeof (err as { code?: unknown }).code !== 'number') {
          reject(err)
          return
        }
        resolveRun({ code: err ? (err as { code: number }).code : 0, stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })
}

function runSubscription(args: string[], env: Record<string, string | undefined> = {}): Promise<RunResult> {
  return runNode(SUBSCRIPTION_CLI, args, {
    flags: NODE_FLAGS,
    env: { DSH_HOME: join(tmpdir(), 'hb-cli-ux-112-home'), ...env },
  })
}

test('connector --help/-h prints bilingual help and honors --lang and HB_LANG', async () => {
  const zh = formatSubscriptionHelp('zh')
  const en = formatSubscriptionHelp('en')
  for (const [label, text] of [['zh', zh], ['en', en]] as const) {
    for (const token of [
      'MCP stdio', '--remembered', '--profile <name>', '--workspace <abs-path>',
      'init --client <name>', 'peer <status|pair|serve|send|revoke>', '--help', '-h',
      '--version', '-v', '--lang', 'HB_LANG', 'node dsh-bridge.mjs init --client claude-code',
    ]) assert.ok(text.includes(token), `${label} help missing ${token}`)
  }
  assert.match(zh, HAN)
  assert.doesNotMatch(en, HAN)

  const [zhRun, enFlagRun, enEnvRun, zhOverrideRun, shortHelp] = await Promise.all([
    runSubscription(['--help']),
    runSubscription(['--help', '--lang', 'en']),
    runSubscription(['--help'], { HB_LANG: 'en' }),
    runSubscription(['--help', '--lang', 'zh'], { HB_LANG: 'en' }),
    runSubscription(['-h']),
  ])
  for (const res of [zhRun, enFlagRun, enEnvRun, zhOverrideRun, shortHelp]) {
    assert.equal(res.code, 0, res.stderr)
    assert.equal(res.stderr, '')
  }
  assert.equal(zhRun.stdout, zh + '\n')
  assert.equal(shortHelp.stdout, zhRun.stdout)
  assert.equal(zhOverrideRun.stdout, zhRun.stdout)
  assert.equal(enFlagRun.stdout, en + '\n')
  assert.equal(enEnvRun.stdout, enFlagRun.stdout)
  assert.doesNotMatch(enFlagRun.stdout, HAN)
  assert.doesNotMatch(enEnvRun.stdout, HAN)

  assert.deepEqual(classifySubscriptionArgs(['--lang', 'en', '--help']), { kind: 'help' })
  assert.deepEqual(classifySubscriptionArgs(['--remembered', '--help']), { kind: 'help' })
  assert.deepEqual(classifySubscriptionArgs(['--lang=en', '-h']), { kind: 'help' })
})

test('connector --version/-v prints the injected or dev version with exit 0', async () => {
  assert.equal(connectorVersion(), '0.0.0-dev')
  const [long, short] = await Promise.all([runSubscription(['--version']), runSubscription(['-v'])])
  for (const res of [long, short]) {
    assert.equal(res.code, 0, res.stderr)
    assert.equal(res.stderr, '')
    assert.equal(res.stdout.trim(), '0.0.0-dev')
  }
  assert.deepEqual(classifySubscriptionArgs(['--version']), { kind: 'version' })
  assert.deepEqual(classifySubscriptionArgs(['-v']), { kind: 'version' })
  assert.deepEqual(classifySubscriptionArgs(['--remembered', '-v']), { kind: 'version' })
})

test('init --help and peer --help keep their own help instead of connector help', async () => {
  const [initZh, initEn, peerZh, peerEn] = await Promise.all([
    runSubscription(['init', '--help', '--lang', 'zh']),
    runSubscription(['init', '--help', '--lang', 'en']),
    runSubscription(['peer', '--help', '--lang', 'zh']),
    runSubscription(['peer', '--help', '--lang', 'en']),
  ])
  assert.equal(initZh.code, 0, initZh.stderr)
  assert.equal(initZh.stderr, '')
  assert.match(initZh.stdout, /用法/)
  assert.ok(initZh.stdout.includes('--client <name>'))
  assert.ok(!initZh.stdout.includes('peer <status|pair|serve|send|revoke>'))
  assert.equal(initEn.code, 0, initEn.stderr)
  assert.equal(initEn.stderr, '')
  assert.ok(initEn.stdout.includes('Usage'))
  assert.ok(initEn.stdout.includes('--client <name>'))
  assert.doesNotMatch(initEn.stdout, HAN)
  assert.ok(!initEn.stdout.includes('peer <status|pair|serve|send|revoke>'))

  assert.equal(peerZh.code, 0, peerZh.stderr)
  assert.equal(peerZh.stderr, '')
  assert.ok(peerZh.stdout.includes('node dsh-bridge.mjs peer <command>'))
  assert.match(peerZh.stdout, /互桥/)
  assert.equal(peerEn.code, 0, peerEn.stderr)
  assert.equal(peerEn.stderr, '')
  assert.ok(peerEn.stdout.includes('node dsh-bridge.mjs peer <command>'))
  assert.doesNotMatch(peerEn.stdout, HAN)

  assert.deepEqual(classifySubscriptionArgs(['init', '--help']), { kind: 'init', args: ['--help'] })
  assert.deepEqual(classifySubscriptionArgs(['peer', '--help']), { kind: 'peer', args: ['--help'] })
  assert.deepEqual(
    classifySubscriptionArgs(['--lang', 'en', 'init', '--help']),
    { kind: 'init', args: ['--help', '--lang', 'en'] },
  )
})

test('connector argument errors honor --lang/HB_LANG, include --help, and keep legacy validation', async () => {
  const [zhBad, enFlagBad, enEnvBad, badWorkspace] = await Promise.all([
    runSubscription(['--unknown-flag']),
    runSubscription(['--unknown-flag', '--lang', 'en']),
    runSubscription(['--unknown-flag'], { HB_LANG: 'en' }),
    runSubscription(['--remembered', '--workspace', 'relative/path', '--lang', 'en']),
  ])
  for (const res of [zhBad, enFlagBad, enEnvBad, badWorkspace]) {
    assert.equal(res.code, 2)
    assert.equal(res.stdout, '')
    assert.ok(res.stderr.includes('--help'), res.stderr)
  }
  assert.ok(zhBad.stderr.includes('参数错误'))
  assert.match(zhBad.stderr, HAN)
  for (const res of [enFlagBad, enEnvBad, badWorkspace]) assert.doesNotMatch(res.stderr, HAN)
  for (const token of ['--remembered', '--profile', '--workspace', '--lang en|zh', '--help']) {
    assert.ok(enEnvBad.stderr.includes(token), token)
  }
  assert.equal(enFlagBad.stderr, enEnvBad.stderr)

  assert.deepEqual(parseSubscriptionArgs(['--remembered']), { remembered: true })
  assert.deepEqual(parseSubscriptionArgs(['--remembered', '--lang', 'en']), { remembered: true })
  assert.deepEqual(
    parseSubscriptionArgs(['--profile', 'codex', '--remembered', '--lang=zh']),
    { remembered: true, profile: 'codex' },
  )
  assert.throws(() => parseSubscriptionArgs(['--profile', 'codex']), /--remembered/)
  assert.throws(() => parseSubscriptionArgs(['--remembered', '--profile', 'Bad!']), /INVALID_PROFILE/)
  assert.throws(() => parseSubscriptionArgs(['--workspace', process.cwd()]), /--remembered/)
  assert.throws(() => parseSubscriptionArgs(['--remembered', '--workspace', 'relative']), /--workspace/)
  assert.throws(() => parseSubscriptionArgs(['--remembered', '--profile']), /--profile/)
  assert.throws(() => parseSubscriptionArgs(['--remembered', '--remembered']), /只能指定一次/)
  assert.throws(() => parseSubscriptionArgs(['--remembered', '--lang', 'fr']), /--lang/)

  for (const message of [
    '--profile 缺少配置名称。',
    '--workspace 缺少绝对路径参数。',
    '包含未识别的参数。',
    '不支持多余的位置参数。',
    '同一个参数只能指定一次。',
    '--profile 需与 --remembered 一起使用。',
    '--workspace 需要有效的绝对目录路径。',
    '--workspace 需与 --remembered 一起使用。',
    '--lang 只支持 en 或 zh。',
    '--lang 缺少语言参数（zh 或 en）。',
    'INVALID_PROFILE',
  ]) {
    const en = formatSubscriptionError(new Error(message), 'en')
    assert.doesNotMatch(en, HAN)
    assert.ok(en.includes('argument'))
    assert.ok(en.includes('--help'))
    const zh = formatSubscriptionError(new Error(message), 'zh')
    assert.ok(zh.includes('参数错误'))
    assert.ok(zh.includes('--help'))
  }
})

test('doctor.mjs --help is symmetric in zh/en with --lang, HB_LANG, --json, --hold 55s and exit codes', async () => {
  const [zh, en, envEn] = await Promise.all([
    runNode(DOCTOR_SCRIPT, ['--help']),
    runNode(DOCTOR_SCRIPT, ['--help', '--lang', 'en']),
    runNode(DOCTOR_SCRIPT, ['--help'], { env: { HB_LANG: 'en' } }),
  ])
  for (const res of [zh, en, envEn]) {
    assert.equal(res.code, 0, res.stderr)
    assert.equal(res.stderr, '')
  }
  for (const token of ['--lang', 'HB_LANG', '--json', '--hold', '55', '--remembered', '--status']) {
    assert.ok(zh.stdout.includes(token), `doctor zh help missing ${token}`)
    assert.ok(en.stdout.includes(token), `doctor en help missing ${token}`)
  }
  assert.ok(zh.stdout.includes('只读'))
  assert.ok(zh.stdout.includes('退出码'))
  assert.ok(en.stdout.includes('read-only'))
  assert.ok(en.stdout.includes('Exit codes'))
  assert.doesNotMatch(en.stdout, HAN)
  assert.equal(envEn.stdout, en.stdout)
})

test('owner-device.mjs --help is symmetric in zh/en with --lang, HB_LANG, ledger-stats and ledger-compact', async () => {
  const [zh, en, envEn] = await Promise.all([
    runNode(OWNER_SCRIPT, ['--help']),
    runNode(OWNER_SCRIPT, ['--help', '--lang', 'en']),
    runNode(OWNER_SCRIPT, ['--help'], { env: { HB_LANG: 'en' } }),
  ])
  for (const res of [zh, en, envEn]) {
    assert.equal(res.code, 0, res.stderr)
    assert.equal(res.stderr, '')
  }
  for (const token of ['--lang', 'HB_LANG', 'ledger-stats', 'ledger-compact', '--older-than-days', '--dry-run', '--json']) {
    assert.ok(zh.stdout.includes(token), `owner zh help missing ${token}`)
    assert.ok(en.stdout.includes(token), `owner en help missing ${token}`)
  }
  assert.ok(zh.stdout.includes('--lang zh|en'))
  assert.ok(en.stdout.includes('--lang en|zh'))
  assert.doesNotMatch(en.stdout, HAN)
  assert.equal(envEn.stdout, en.stdout)
})
