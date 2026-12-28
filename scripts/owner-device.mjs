#!/usr/bin/env node
/** Local owner maintenance; not an MCP tool. A scoped upgrade can be enrolled
 * from a completed, owner-authorized Desktop job without restoring any text.
 * Stop DSH before enrollment or ledger maintenance. No session id or key is printed. */
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { localizeCliText, makeOwnerHelpZh, normalizeCliLocale, resolveCliLocale } from '../src/cli-i18n.ts'
import { assertDeviceProfile } from '../src/dsh-home.ts'

const JOB_ID_PATTERN = /^[\w.:-]{1,100}$/

export function checkNodeVersion(version = process.versions.node, platform = process.platform, locale = 'zh') {
  const major = Number.parseInt(String(version).split('.')[0], 10)
  if (Number.isFinite(major) && major >= 24) return null
  const nodePath = platform === 'win32'
    ? '<DSH 安装目录>\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'
    : '<DSH 安装目录>/resources/runtime/primary-runtime/dependencies/node/bin/node'
  return localizeCliText(
    `当前 Node 版本为 v${version}，本脚本需要 Node 24 及以上版本（含 node:sqlite）。请改用 DSH 自带的 Node 24 运行（路径：${nodePath}）。`,
    locale,
  )
}

export function ownerMessages(platform = process.platform, locale = 'zh') {
  const isWin = platform === 'win32'
  const homeLabel = isWin ? '%USERPROFILE%\\.dsh' : '~/.dsh'
  const lockRel = isWin ? 'profiles\\desktop\\lock' : 'profiles/desktop/lock'
  const exitHint = isWin
    ? '请在 DSH 里从「应用 → 退出」正常退出（只关窗口只是缩到托盘，缩到托盘后需从托盘菜单选「退出 DeepSeek Harness」）。'
    : '请在 DSH 里从「应用 → 退出」正常退出（只关窗口可能仍在托盘或后台驻留，请确认彻底退出 DeepSeek Harness）。'
  const staleLockHint = isWin
    ? `若在任务管理器里确认已无 DeepSeek Harness 进程，说明上次异常退出遗留了陈旧的 ${lockRel} 锁文件，可重新打开再正常退出一次 DSH 清除锁文件后重试。`
    : `若在活动监视器/系统监视器（或 ps）里确认已无 DeepSeek Harness 进程，说明上次异常退出遗留了陈旧的 ${lockRel} 锁文件，可重新打开再正常退出一次 DSH 清除锁文件后重试。`

  const HELP = makeOwnerHelpZh(exitHint, homeLabel)

  const ERRORS = {
    INVALID_PROFILE: {
      code: 'INVALID_PROFILE',
      text: '独立配置名无效。请使用小写名称，避开 t3、default 和系统保留名。运行 --help 查看命名规则。',
    },
    PROFILE_UNAVAILABLE: {
      code: 'DEVICE_MAINTENANCE_FAILED',
      text: '无法安全操作此桌面配置。请核对 DSH_HOME、目录权限和授权文件。',
    },
    PROFILE_EXISTS: {
      code: 'FORGET_EXISTING_FIRST',
      text: '此配置已记住另一个会话或不同权限。请先撤销该配置，再重新登记。',
    },
    USAGE: {
      code: 'USAGE',
      text: '参数不正确。请使用 status、forget、remember、ledger-stats 或 ledger-compact；运行 --help 查看完整用法。',
    },
    OLDER_THAN_DAYS_REQUIRED: {
      code: 'USAGE',
      text: '裁剪老事件必须显式提供 --older-than-days <正整数>（例如 --older-than-days 30）；未指定时不会删除任何数据。运行 --help 查看完整用法。',
    },
    LEDGER_DESKTOP_RUNNING: {
      code: 'DESKTOP_RUNNING',
      text: `DSH 仍在运行或检测到残留锁文件，不能读取或裁剪任务账本。${exitHint}等待进程完全结束后重试。${staleLockHint}`,
    },
    LEDGER_STORE_MISSING: {
      code: 'DEVICE_MAINTENANCE_FAILED',
      text: `找不到任务账本（live-desktop-jobs.sqlite）。请核对 DSH_HOME 是否指向正在使用的 DSH 用户目录（默认 ${homeLabel}）；该目录下还没有桥接任务记录时也会出现此提示。`,
    },
    LEDGER_FAILED: {
      code: 'DEVICE_MAINTENANCE_FAILED',
      text: '无法完成账本操作（任务库不可读、结构不完整或被占用）。请确认 DSH 已退出并核对 DSH_HOME，稍后再试。',
    },
    DESKTOP_RUNNING: {
      code: 'DESKTOP_RUNNING',
      text: `DSH 仍在运行或检测到残留锁文件，不能登记本机授权。${exitHint}等待进程完全结束后重试。${staleLockHint}`,
    },
    JOB_STORE_MISSING: {
      code: 'DEVICE_MAINTENANCE_FAILED',
      text: `找不到任务库（live-desktop-jobs.sqlite）。请核对 DSH_HOME 是否指向正在使用的 DSH 用户目录（默认 ${homeLabel}），并确认该目录下已完成过至少一笔桥接任务后再重试。`,
    },
    CONFIRMED_LIVE_JOB_REQUIRED: {
      code: 'CONFIRMED_LIVE_JOB_REQUIRED',
      text: '找不到对应的已完成主会话桥接任务。请换用 DSH 主会话里状态为「已完成」的桥接任务号，确认 DSH_HOME 指向正确目录后再重试。',
    },
    WORKER_SESSION_JOB_NOT_ALLOWED: {
      code: 'CONFIRMED_LIVE_JOB_REQUIRED',
      text: '这个任务号属于 T3 自动新建的工作会话，不能用来登记记住本机。请改用主会话（原本启用桥接的会话）里状态为「已完成」的桥接任务号后再重试。',
    },
    FORGET_EXISTING_FIRST: {
      code: 'FORGET_EXISTING_FIRST',
      text: '当前已记住另一个会话或不同权限。请先运行 forget 清除现有授权，再重新执行 remember。',
    },
    DEVICE_MAINTENANCE_FAILED: {
      code: 'DEVICE_MAINTENANCE_FAILED',
      text: '无法完成本机授权维护（任务库不可读、会话号无效或旧授权文件损坏）。请核对 DSH_HOME；若旧授权文件已损坏，可先运行 status 查看原因或运行 forget 清除后再重试。',
    },
  }
  if (locale !== 'en') return { HELP, ERRORS }
  return {
    HELP: localizeCliText(HELP, locale),
    ERRORS: Object.fromEntries(
      Object.entries(ERRORS).map(([key, info]) => [key, { code: info.code, text: localizeCliText(info.text, locale) }]),
    ),
  }
}

export function parseOwnerArgs(argv) {
  if (!argv.length) return { action: 'help' }
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      tokens: true,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        'allow-send': { type: 'boolean', default: false },
        'read-only': { type: 'boolean', default: false },
        profile: { type: 'string' },
        'all-profiles': { type: 'boolean' },
        json: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        'older-than-days': { type: 'string' },
        lang: { type: 'string' },
      },
    })
  } catch {
    throw Error('USAGE')
  }
  const { values, positionals, tokens } = parsed
  const names = tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (new Set(names).size !== names.length) throw Error('USAGE')
  const lang = values.lang !== undefined ? normalizeCliLocale(values.lang) : undefined
  if (values.lang !== undefined && !lang) throw Error('USAGE')
  const profile = values.profile
  const allProfiles = values['all-profiles']
  if (profile !== undefined) {
    if (allProfiles || !['status', 'remember', 'forget'].includes(positionals[0])) throw Error('USAGE')
    assertDeviceProfile(profile)
  }
  if (allProfiles && positionals[0] !== 'status') throw Error('USAGE')
  const selection = profile !== undefined ? { profile } : allProfiles ? { allProfiles } : {}
  const extraFlags = Boolean(values.json || values['dry-run'] || values['older-than-days'] !== undefined)
  if (values.help) {
    if (values['allow-send'] || values['read-only'] || extraFlags || positionals.length > 0) throw Error('USAGE')
    return lang ? { action: 'help', lang } : { action: 'help' }
  }
  const [action, jobId, ...extra] = positionals
  if (!action) {
    if (lang && !values['allow-send'] && !values['read-only'] && !extraFlags) return { action: 'help', lang }
    throw Error('USAGE')
  }
  if (extra.length > 0) throw Error('USAGE')
  if (action === 'status' || action === 'forget') {
    if (jobId !== undefined || values['allow-send'] || values['read-only'] || extraFlags) throw Error('USAGE')
    return { action, ...selection, ...(lang ? { lang } : {}) }
  }
  if (action === 'remember') {
    if (!jobId || !JOB_ID_PATTERN.test(jobId) || extraFlags) throw Error('USAGE')
    if (values['allow-send'] === values['read-only']) throw Error('USAGE')
    return { action: 'remember', jobId, write: values['allow-send'], ...selection, ...(lang ? { lang } : {}) }
  }
  if (action === 'ledger-stats') {
    if (jobId !== undefined || values['allow-send'] || values['read-only'] || values['dry-run'] || values['older-than-days'] !== undefined) throw Error('USAGE')
    return lang ? { action, json: values.json === true, lang } : { action, json: values.json === true }
  }
  if (action === 'ledger-compact') {
    if (jobId !== undefined || values['allow-send'] || values['read-only']) throw Error('USAGE')
    const rawDays = values['older-than-days']
    if (rawDays === undefined) throw Error('OLDER_THAN_DAYS_REQUIRED')
    if (!/^[1-9]\d*$/.test(rawDays)) throw Error('OLDER_THAN_DAYS_REQUIRED')
    const olderThanDays = Number(rawDays)
    if (!Number.isSafeInteger(olderThanDays) || !Number.isSafeInteger(olderThanDays * 86_400_000)) {
      throw Error('OLDER_THAN_DAYS_REQUIRED')
    }
    const base = { action, olderThanDays, dryRun: values['dry-run'] === true, json: values.json === true }
    return lang ? { ...base, lang } : base
  }
  throw Error('USAGE')
}

async function runOwnerDevice(argv, platform = process.platform, env = process.env) {
  const locale = resolveCliLocale(argv, env)
  const { HELP, ERRORS } = ownerMessages(platform, locale)
  let parsed
  try {
    parsed = parseOwnerArgs(argv)
    if (parsed.action === 'help') {
      console.log(HELP)
      return 0
    }
    const [{ deviceDirectory }, maintenance] = await Promise.all([
      import('../src/remembered-device.ts'),
      import('../src/device-maintenance.ts'),
    ])
    const { forgetDeviceCli, readDeviceStatus, rememberDeviceFromJob, LIVE_JOBS_SQLITE } = maintenance
    const dir = deviceDirectory()
    if (parsed.action === 'ledger-stats' || parsed.action === 'ledger-compact') {
      const lockPath = join(dir, '../../profiles/desktop/lock')
      if (existsSync(lockPath)) throw Error('LEDGER_DESKTOP_RUNNING')
      const dbPath = join(dir, LIVE_JOBS_SQLITE)
      if (!existsSync(dbPath)) throw Error('LEDGER_STORE_MISSING')
      const { JobStore } = await import('../src/store.ts')
      if (parsed.action === 'ledger-stats') {
        let stats
        try {
          const store = new JobStore(dbPath, { readOnly: true })
          try { stats = store.scopeStats() } finally { store.close() }
        } catch {
          throw Error('LEDGER_FAILED')
        }
        if (parsed.json) console.log(JSON.stringify(stats))
        else console.log(ledgerStatsText(stats, locale))
        return 0
      }
      const before = Date.now() - parsed.olderThanDays * 86_400_000
      if (!Number.isSafeInteger(before) || before < 0) throw Error('OLDER_THAN_DAYS_REQUIRED')
      let result
      try {
        const store = new JobStore(dbPath, { readOnly: parsed.dryRun })
        try {
          result = await store.compactTerminalEvents({ olderThanMs: before, dryRun: parsed.dryRun })
        } finally {
          store.close()
        }
      } catch {
        throw Error('LEDGER_FAILED')
      }
      const out = {
        dryRun: parsed.dryRun,
        olderThanDays: parsed.olderThanDays,
        deletedEvents: result.deletedEvents,
        stoppedEarly: result.stoppedEarly,
      }
      if (parsed.json) console.log(JSON.stringify(out))
      else console.log(ledgerCompactText(out, locale))
      return 0
    }
    let out
    const { profile } = parsed
    if (parsed.allProfiles) {
      out = { profiles: maintenance.listDeviceProfiles(dir) }
    } else if (parsed.action === 'status') {
      const s = readDeviceStatus(dir, platform, profile)
      out = s.unreadable
        ? {
            remembered: false, allowSend: false, unreadable: true,
            ...(s.issue ? { issue: s.issue } : {}),
            hint: localizeCliText(s.hint ?? '', locale),
          }
        : { remembered: s.remembered, allowSend: s.allowSend }
    } else if (parsed.action === 'forget') {
      out = forgetDeviceCli(dir, profile)
    } else {
      out = rememberDeviceFromJob(dir, { jobId: parsed.jobId, write: parsed.write, profile })
    }
    console.log(JSON.stringify(profile === undefined ? out : { profile, ...out }))
    return 0
  } catch (e) {
    let info = ERRORS[e?.message] ?? ERRORS.DEVICE_MAINTENANCE_FAILED
    if (parsed?.profile || parsed?.allProfiles) {
      if (info === ERRORS.FORGET_EXISTING_FIRST) {
        // Errors never repeat a name the user chose.
        info = { ...ERRORS.PROFILE_EXISTS, text: ERRORS.PROFILE_EXISTS.text +
          `\nnode owner-device.mjs forget --profile "${locale === 'en' ? '<original-name>' : '<原名称>'}"` }
      } else if (info === ERRORS.DEVICE_MAINTENANCE_FAILED) info = ERRORS.PROFILE_UNAVAILABLE
    }
    console.error(`${info.text}\n${info.code}`)
    return 1
  }
}

function ledgerStatsText(stats, locale) {
  const label = zh => localizeCliText(zh, locale)
  const sep = locale === 'en' ? ': ' : '：'
  const en = locale === 'en'
  return [
    `${label('任务总数')}${sep}${stats.totalJobs}${en
      ? ` (active ${stats.activeJobs}, pending review ${stats.pendingReview}, terminal ${stats.terminalJobs})`
      : `（活动 ${stats.activeJobs}，待核实 ${stats.pendingReview}，终态 ${stats.terminalJobs}）`}`,
    `${label('事件总数')}${sep}${stats.eventRows}`,
    `${label('结果字节数')}${sep}${stats.resultBytes}`,
    `${label('主库大小（字节）')}${sep}${stats.dbBytes}`,
    `${label('WAL 大小（字节）')}${sep}${stats.walBytes}`,
    `${label('可复用页')}${sep}${stats.freePages}`,
  ].join('\n')
}

function ledgerCompactText(out, locale) {
  const t = zh => localizeCliText(zh, locale)
  const main = out.dryRun ? t(`预估可裁剪事件：${out.deletedEvents} 条（未写盘）。`) : t(`已裁剪事件：${out.deletedEvents} 条。`)
  return out.stoppedEarly ? `${main}\n${t('遇到占用，提前停止；可用相同参数重试。')}` : main
}

function canonicalPath(p) {
  try { return realpathSync(p) } catch { return resolve(p) }
}

function isMain(url) {
  if (!process.argv[1]) return false
  const a = canonicalPath(process.argv[1]), b = canonicalPath(fileURLToPath(url))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

if (isMain(import.meta.url)) {
  const cliArgs = process.argv.slice(2)
  const locale = resolveCliLocale(cliArgs, process.env)
  const nodeErr = checkNodeVersion(process.versions.node, process.platform, locale)
  if (nodeErr) {
    console.error(`${nodeErr}\nNODE_VERSION`)
    process.exitCode = 1
  } else {
    process.exitCode = await runOwnerDevice(cliArgs, process.platform, process.env)
  }
}
