/**
 * Focused 0.4.110 CLI / ledger / consumer polish regressions:
 * 1. RememberDeviceControl leaves real JSON snippets untouched in English mode while translating plain guidance.
 * 2. owner-device.mjs ledger-stats / ledger-compact (dry-run, explicit days, protected active & uncertain jobs).
 * 3. deploy-desktop.mjs bilingual help and friendly unknown-option handling (no raw Node parser stack).
 * 4. live-service route-level meterReasonCode fallback and diagnostics never repeating an older plugin's officialBalance.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RememberDeviceControl } from '../src/client/panel/RememberDeviceControl.tsx'
import type { RememberView } from '../src/client/remote.ts'
import { diagnosticReport } from '../src/diagnostics.ts'
import { liveRoute } from '../src/live-service.ts'
import { JobStore } from '../src/store.ts'

// 命令行默认跟随系统语言。下面核对的是中文，所以在这里写明，不看机器碰巧用什么语言。
process.env.HB_LANG = 'zh'

vi.setConfig({ testTimeout: 60_000 })

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const OWNER_SCRIPT = join(ROOT, 'scripts', 'owner-device.mjs')
const DEPLOY_SCRIPT = join(ROOT, 'scripts', 'deploy-desktop.mjs')
const CJK_RE = /[\u4e00-\u9fff]/

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()?.() } catch { /* ignore */ }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }))
  return dir
}

function childEnv(home: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'NODE_OPTIONS', 'HB_LANG']
        .filter(key => process.env[key])
        .map(key => [key, process.env[key]!]),
    ),
    DSH_HOME: home,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

function runScript(entry: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 20_000,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', code => resolveRun({ code, stdout, stderr }))
  })
}

function snippetText(html: string): string {
  const match = /<pre[^>]*data-hb-t3-snippet="">([\s\S]*?)<\/pre>/.exec(html)
  expect(match, 'expected a rendered data-hb-t3-snippet pre element').not.toBeNull()
  return match![1]
}

function renderRemember(snippet: string, locale: 'zh' | 'en'): string {
  const remember: RememberView = {
    grant: {
      sessionId: 'demo-session',
      isCurrentSession: true,
      write: false,
      rememberedAt: Date.UTC(2026, 11, 27, 0, 0, 0),
    },
    hasCompletedJob: true,
    eligible: true,
    needsRememberedArg: true,
    t3ConfigSnippet: snippet,
  }
  return renderToStaticMarkup(createElement(RememberDeviceControl, {
    remember,
    connected: true,
    locked: false,
    running: null,
    step: 'idle',
    locale,
    onStepChange: () => {},
    onForget: () => {},
    onCopied: () => {},
  }))
}

function seedJob(db: JobStore, scope: string, key: string, state: 'completed' | 'uncertain' | 'running' | 'queued', at: number): string {
  return db.transaction(() => {
    const { job } = db.create(scope, key, `fingerprint-${key}`, at)
    if (state === 'queued') return job.id
    db.transition(scope, job.id, ['queued'], 'running', { sessionId: `session-${key}` }, at + 1)
    db.append(scope, job.id, 'status', { status: 'running' }, false, at + 2)
    for (let i = 0; i < 6; i++) db.append(scope, job.id, 'log', { i }, false, at + 3 + i)
    if (state === 'completed') {
      db.transition(scope, job.id, ['running'], 'completed', { result: `RESULT-${key}-secret-body` }, at + 20)
    } else if (state === 'uncertain') {
      db.transition(scope, job.id, ['running'], 'uncertain', { error: 'STOP' }, at + 20)
    }
    return job.id
  })
}

describe('1. RememberDeviceControl snippet localization boundary', () => {
  it('keeps real JSON config verbatim (Chinese directory names) in English mode and still translates plain guidance', () => {
    const config = {
      mcpServers: {
        'dsh-bridge': {
          command: 'C:\\Users\\demo-user\\设置\\node.exe',
          args: ['C:\\Users\\demo-user\\工作目录\\dsh-bridge.mjs', '--remembered'],
          env: { DSH_HOME: 'C:\\Users\\demo-user\\规则\\dsh' },
        },
      },
    }
    const jsonText = snippetText(renderRemember(JSON.stringify(config, null, 2), 'en'))
    expect(JSON.parse(jsonText.replaceAll('&quot;', '"'))).toEqual(config)

    const guidance = [
      '未在本机找到已安装的连接器（dsh-bridge.mjs），请按实际情况任选一步：',
      '1. 已在 T3 配好 dsh-bridge：打开 T3 的 MCP 设置，在现有 dsh-bridge 的 args 末尾加上 "--remembered"，保存并重开 T3 会话即可。',
      '2. 还没安装连接器：按发行包里的 DEPLOY.md，用 --connector-dir 指定固定目录运行 deploy-desktop.mjs 安装，再把安装工具输出的配置加上 "--remembered" 粘贴到 T3。',
    ].join('\n')
    const guidanceText = snippetText(renderRemember(guidance, 'en'))
    expect(guidanceText).toContain('No installed connector (dsh-bridge.mjs) was found on this computer.')
    expect(guidanceText).toContain('deploy-desktop.mjs')
    expect(guidanceText).not.toMatch(CJK_RE)
  })
})

describe('2. owner-device.mjs ledger maintenance commands', () => {
  it('reports stats read-only, previews without writing, refuses missing days, and cleans only old terminal events', async () => {
    const home = tempDir('hb-ledger-110-')
    const ledgerDir = join(home, 'state', 'harness-bridge')
    const ledgerPath = join(ledgerDir, 'live-desktop-jobs.sqlite')
    mkdirSync(ledgerDir, { recursive: true })
    const old = Date.now() - 90 * 86_400_000
    const scope = 'live:main'
    const db = new JobStore(ledgerPath)
    let completedId = ''
    let uncertainId = ''
    let runningId = ''
    let queuedId = ''
    try {
      completedId = seedJob(db, scope, 'old-completed', 'completed', old)
      uncertainId = seedJob(db, scope, 'old-uncertain', 'uncertain', old)
      runningId = seedJob(db, scope, 'old-running', 'running', old)
      queuedId = seedJob(db, scope, 'old-queued', 'queued', old)
    } finally {
      db.close()
    }
    const env = childEnv(home)
    const readStats = async () => {
      const res = await runScript(OWNER_SCRIPT, ['ledger-stats', '--json'], env)
      expect(res.code, res.stderr).toBe(0)
      expect(res.stdout).not.toContain('RESULT-')
      expect(res.stdout).not.toContain('session-')
      return JSON.parse(res.stdout) as Record<string, number>
    }
    const before = await readStats()
    expect(before).toMatchObject({
      totalJobs: 4,
      activeJobs: 2,
      pendingReview: 1,
      terminalJobs: 2,
      eventRows: 21,
      resultBytes: Buffer.byteLength('RESULT-old-completed-secret-body'),
    })
    expect(before).toEqual(expect.objectContaining({
      dbBytes: expect.any(Number),
      walBytes: expect.any(Number),
      freePages: expect.any(Number),
    }))
    const diskBefore = readFileSync(ledgerPath)

    // Refuses to compact without an explicit positive --older-than-days.
    for (const args of [['ledger-compact', '--json'], ['ledger-compact', '--older-than-days', '0', '--json'], ['ledger-compact', '--older-than-days', 'abc', '--json']]) {
      const refused = await runScript(OWNER_SCRIPT, args, env)
      expect(refused.code).toBe(1)
      expect(refused.stderr).toContain('--older-than-days')
      expect(refused.stderr).toContain('USAGE')
    }
    expect(readFileSync(ledgerPath).equals(diskBefore)).toBe(true)

    // Dry-run estimates the eligible prefix only and writes nothing.
    const dry = await runScript(OWNER_SCRIPT, ['ledger-compact', '--older-than-days', '30', '--dry-run', '--json'], env)
    expect(dry.code, dry.stderr).toBe(0)
    expect(JSON.parse(dry.stdout)).toEqual({ dryRun: true, olderThanDays: 30, deletedEvents: 6, stoppedEarly: false })
    expect(readFileSync(ledgerPath).equals(diskBefore)).toBe(true)
    expect(await readStats()).toEqual(before)

    // Real compaction deletes only the old terminal prefix; active and unreviewed uncertain jobs stay intact.
    const applied = await runScript(OWNER_SCRIPT, ['ledger-compact', '--older-than-days', '30', '--json'], env)
    expect(applied.code, applied.stderr).toBe(0)
    expect(applied.stdout).not.toContain('RESULT-')
    expect(applied.stdout).not.toContain('session-')
    expect(JSON.parse(applied.stdout)).toEqual({ dryRun: false, olderThanDays: 30, deletedEvents: 6, stoppedEarly: false })
    const after = await readStats()
    expect(after).toMatchObject({
      totalJobs: 4,
      activeJobs: 2,
      pendingReview: 1,
      terminalJobs: 2,
      eventRows: 15,
      resultBytes: before.resultBytes,
    })
    const reader = new JobStore(ledgerPath, { readOnly: true })
    try {
      expect(reader.events(scope, completedId)).toHaveLength(1)
      expect(reader.events(scope, uncertainId)).toHaveLength(7)
      expect(reader.events(scope, runningId)).toHaveLength(7)
      expect(reader.events(scope, queuedId)).toHaveLength(0)
      expect(reader.get(scope, runningId)?.state).toBe('running')
      expect(reader.get(scope, queuedId)?.state).toBe('queued')
      expect(reader.get(scope, uncertainId)?.state).toBe('uncertain')
      expect(reader.pendingReview(scope, 'session-old-uncertain')).toBe(uncertainId)
    } finally {
      reader.close()
    }

    // Running DSH (lock present) blocks ledger maintenance.
    const lock = join(home, 'profiles', 'desktop', 'lock')
    mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(lock, '')
    const blocked = await runScript(OWNER_SCRIPT, ['ledger-stats', '--json'], env)
    expect(blocked.code).toBe(1)
    expect(blocked.stderr).toContain('DESKTOP_RUNNING')
  })
})

describe('3. deploy-desktop.mjs bilingual help and friendly argument errors', () => {
  it('prints English help for --lang en and HB_LANG=en, keeps Chinese help, and reports unknown options without a Node stack', async () => {
    const home = tempDir('hb-deploy-i18n-110-')
    const env = childEnv(home)
    const enHelp = await runScript(DEPLOY_SCRIPT, ['--help', '--lang', 'en'], env)
    expect(enHelp.code, enHelp.stderr).toBe(0)
    expect(enHelp.stdout).toContain('offline dual-plugin maintenance')
    expect(enHelp.stdout).toContain('--app-dir')
    expect(enHelp.stdout).toContain('--lang en|zh')
    expect(enHelp.stdout).toContain('HB_LANG=en|zh')
    expect(enHelp.stdout).not.toMatch(CJK_RE)

    const envHelp = await runScript(DEPLOY_SCRIPT, ['--help'], { ...env, HB_LANG: 'en' })
    expect(envHelp.code, envHelp.stderr).toBe(0)
    expect(envHelp.stdout).toBe(enHelp.stdout)

    const zhHelp = await runScript(DEPLOY_SCRIPT, ['--help'], env)
    expect(zhHelp.code, zhHelp.stderr).toBe(0)
    expect(zhHelp.stdout).toContain('--lang zh|en')
    expect(zhHelp.stdout).toContain('HB_LANG')
    expect(zhHelp.stdout).toMatch(CJK_RE)

    const badCases: Array<{ args: string[]; expected: string; english: boolean }> = [
      { args: ['--definitely-unknown', '--lang', 'en'], expected: 'Unknown option --definitely-unknown', english: true },
      { args: ['--definitely-unknown'], expected: '未知选项 --definitely-unknown', english: false },
    ]
    for (const { args, expected, english } of badCases) {
      const bad = await runScript(DEPLOY_SCRIPT, args, env)
      expect(bad.code).toBe(2)
      expect(bad.stderr).toContain(expected)
      expect(bad.stderr).toContain('--help')
      expect(bad.stderr).not.toContain('ERR_PARSE_ARGS_UNKNOWN_OPTION')
      expect(bad.stderr).not.toContain('node:internal')
      if (english) expect(bad.stderr).not.toMatch(CJK_RE)
    }
  })
})

describe('4. Smart Flash 0.6.14 RC3 consumer details', () => {
  it('falls back to route-level meters[route].meterReasonCode through the allowlist before legacy text', () => {
    const route = liveRoute({
      apiVersion: 1,
      pick: 'auto',
      meters: { go: { eligible: false, checkedAt: 1, reason: '额度用完', meterReasonCode: 'AUTH_INVALID' } },
    })
    expect(route.meters.go?.reason).toBe('HTTP_401')

    const account = {
      route: 'go', group: 'group-1', limit: 2, limitSource: 'default', inFlight: 0, usable: true,
    }
    const mixed = liveRoute({
      apiVersion: 1,
      pick: 'auto',
      accounts: [
        { ...account, meterReasonCode: 'AUTH_INVALID' },
        { ...account, group: 'group-2', meterReasonCode: 'QUOTA_EXHAUSTED' },
      ],
      meters: { go: { eligible: false, checkedAt: 1, reason: '陌生提示', meterReasonCode: 'MODEL_NOT_FOUND' } },
    })
    expect(mixed.meters.go?.reason).toBe('MODEL_NOT_FOUND')

    const fallback = liveRoute({
      apiVersion: 1,
      pick: 'auto',
      meters: { go: { eligible: false, checkedAt: 1, reason: '认证失败', meterReasonCode: 'NOT_A_CODE' } },
    })
    expect(fallback.meters.go?.reason).toBe('HTTP_401')
  })

  it('accepts large safe availableLines and never repeats an older plugin\'s officialBalance', () => {
    const health = {
      target: 'desktop', mode: 'subscription', simulation: false, paired: true, ready: true,
      availableLines: 12_000, officialBalance: true,
    }
    expect(liveRoute({
      apiVersion: 1, pick: 'auto', availableLines: 12_000, meters: {},
    }).availableLines).toBe(12_000)
    for (const said of [{}, { officialBalanceServesT3: false }, { officialBalanceServesT3: true }]) {
      const connection = diagnosticReport({ health: { ...health, ...said } }).connection
      expect(connection?.availableLines).toBe(12_000)
      expect(connection).not.toHaveProperty('officialBalance')
    }
  })
})
