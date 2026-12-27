#!/usr/bin/env node
/** Local owner maintenance; not an MCP tool. A scoped upgrade can be enrolled
 * from a completed, owner-authorized Desktop job without restoring any text.
 * Run only with DSH stopped. Neither the session id nor key is printed. */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { localizeCliText, normalizeCliLocale, resolveCliLocale } from '../src/cli-i18n.ts'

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

  const HELP = `本机授权维护（供 DSH 退出后由本机所有者执行，不会输出会话号或密钥）

用法：
  node owner-device.mjs status
    查看当前是否已记住本机以及是否有发送权限（若旧授权文件损坏或权限异常会一并提示）。
  node owner-device.mjs remember <主会话已完成的桥接任务号> --allow-send|--read-only
    按一笔本机主会话已完成的桥接任务登记记住本机授权（--allow-send 可发送，--read-only 只读；选项与位置参数顺序不限）。
    不要填 T3 自动新建工作会话里的任务号。
    执行前${exitHint}
  node owner-device.mjs forget
    清除当前记住本机的授权（也可清除损坏的旧授权文件）。
  node owner-device.mjs --help
    显示本帮助。

环境变量：
  DSH_HOME  DSH 用户数据目录（默认 ${homeLabel}），需与正在使用的 DSH 一致。`

  const ERRORS = {
    USAGE: {
      code: 'USAGE',
      text: '参数不正确。请使用 status、forget 或 remember <已完成的桥接任务号> --allow-send|--read-only（顺序不限）；运行 --help 查看完整用法。',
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
  if (values.help) {
    if (values['allow-send'] || values['read-only'] || positionals.length > 0) throw Error('USAGE')
    return lang ? { action: 'help', lang } : { action: 'help' }
  }
  const [action, jobId, ...extra] = positionals
  if (!action) {
    if (lang && !values['allow-send'] && !values['read-only']) return { action: 'help', lang }
    throw Error('USAGE')
  }
  if (extra.length > 0) throw Error('USAGE')
  if (action === 'status' || action === 'forget') {
    if (jobId !== undefined || values['allow-send'] || values['read-only']) throw Error('USAGE')
    return lang ? { action, lang } : { action }
  }
  if (action === 'remember') {
    if (!jobId || !JOB_ID_PATTERN.test(jobId)) throw Error('USAGE')
    if (values['allow-send'] === values['read-only']) throw Error('USAGE')
    return lang
      ? { action: 'remember', jobId, write: values['allow-send'], lang }
      : { action: 'remember', jobId, write: values['allow-send'] }
  }
  throw Error('USAGE')
}

async function runOwnerDevice(argv, platform = process.platform, env = process.env) {
  const locale = resolveCliLocale(argv, env)
  const { HELP, ERRORS } = ownerMessages(platform, locale)
  try {
    const parsed = parseOwnerArgs(argv)
    if (parsed.action === 'help') {
      console.log(HELP)
      return 0
    }
    const [{ deviceDirectory }, { forgetDeviceCli, readDeviceStatus, rememberDeviceFromJob }] = await Promise.all([
      import('../src/remembered-device.ts'),
      import('../src/device-maintenance.ts'),
    ])
    const dir = deviceDirectory()
    let out
    if (parsed.action === 'status') {
      const s = readDeviceStatus(dir, platform)
      out = s.unreadable
        ? { remembered: false, allowSend: false, unreadable: true, hint: localizeCliText(s.hint ?? '', locale) }
        : { remembered: s.remembered, allowSend: s.allowSend }
    } else if (parsed.action === 'forget') {
      out = forgetDeviceCli(dir)
    } else {
      out = rememberDeviceFromJob(dir, { jobId: parsed.jobId, write: parsed.write })
    }
    console.log(JSON.stringify(out))
    return 0
  } catch (e) {
    const info = ERRORS[e?.message] ?? ERRORS.DEVICE_MAINTENANCE_FAILED
    console.error(`${info.text}\n${info.code}`)
    return 1
  }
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
