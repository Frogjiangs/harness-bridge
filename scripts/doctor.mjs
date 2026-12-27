#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { localizeCliText, normalizeCliLocale, resolveCliLocale } from '../src/cli-i18n.ts'
import { diagnosticReport } from '../src/diagnostics.ts'
import { NEXT, UPGRADE_CONNECTOR, UPGRADE_PLUGIN } from '../src/health-report.ts'
import { aliasPattern, BridgeIssue, checkNodeVersion, DesktopProbe, idPattern, realJob, terminalPairCode } from './desktop-session.mjs'

const help = `用法：node doctor.mjs [--remembered | DSH完整连接名] [--status 原任务号] [--json] [--export 新文件]
      node doctor.mjs [--remembered | DSH完整连接名] --status 原任务号 --result
      node doctor.mjs DSH完整连接名 --hold

不带参数：只检查 MCP、工具、健康和连接，不发单（需用 DSH 自带 Node 24，按需设置 DSH_HOME）。
--remembered：使用本人已记住的主会话，不输入连接名或配对码；只查状态，不重发。
--status：查询原任务的状态和时间线。--result：单独在终端查看有权读取的结果。
--export：写入不含正文的诊断 JSON。短检查结束即断开。
--hold：stdin/stdout 用于只读 MCP，stderr 接终端核对配对码；关闭输入即断开。`

const copyAlias = '从 DSH「桥接」面板复制完整连接名。'
const checkJob = '在 DSH 核对原任务的回执，不要重发。'
const probeAgain = '稍后按原任务号查询。'
const recheck = '确认使用同一版本的完整 Bridge 工具包。'
const stateView = (state, stage, summary, next) => ({ state, stage, summary, next })

const phases = new Map([
  ['queued', '排队'], ['running', '开始执行'], ['first-output', '首次有效输出'],
  ['cancelling', '请求取消'], ['completed', '完成'], ['failed', '失败'],
  ['cancelled', '取消'], ['uncertain', '结果不明'],
])

const hostAdvice = new Map([
  [NEXT.hostExited, ['host_unreachable', 'DSH Desktop 的载入进程已退出。', '打开 DSH Desktop。']],
  [NEXT.bridgeClosed, ['host_not_loaded', 'Harness Bridge 已在 DSH 停用。', '在 DSH 启用 Harness Bridge。']],
  [NEXT.flashClosed, ['host_not_loaded', '旧版 Bridge 随 Smart Flash 停止。', '在 DSH 启用 Smart Flash 与 Harness Bridge。']],
  [NEXT.unreachable, ['host_unreachable', '连接名对应的 DSH Host 不可达。', '在 DSH「桥接」面板核对连接名。']],
  [NEXT.noRecord, ['host_unconfirmed', '当前 DSH_HOME 没有 Bridge 载入记录。', '打开 DSH Desktop 并确认 Harness Bridge 已启用。']],
  [NEXT.unconfirmed, ['host_unconfirmed', '无法确认 DSH 是否载入了 Bridge。', '在 DSH 确认 Harness Bridge 已启用。']],
  [NEXT.journalBusy, ['journal_busy', 'DSH 正在恢复任务记录。', NEXT.journalBusy]],
  [NEXT.probeTimeout, ['host_not_ready', 'DSH 未按时回复健康查询。', '稍后重新运行 doctor。']],
  [NEXT.probeBusy, ['host_not_ready', '连接的请求位已满。', '先结束多余的 bridge_wait。']],
  [NEXT.rememberedProbeFailed, ['host_not_ready', '已记住的连接未通过健康检查。', NEXT.rememberedProbeFailed]],
  [NEXT.probeFailed, ['host_not_ready', '健康查询没有得到有效回复。', NEXT.probeFailed]],
  [NEXT.hostNotReady, ['host_not_ready', 'DSH 报告 Bridge 暂未就绪。', NEXT.hostNotReady]],
  [NEXT.wrongPeer, ['wrong_mode', '所连对象不是日用 DSH 的实时 Bridge。', NEXT.wrongPeer]],
])

function parse(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, status: { type: 'string' },
    export: { type: 'string' }, result: { type: 'boolean' }, hold: { type: 'boolean' },
    remembered: { type: 'boolean' }, lang: { type: 'string' },
  } })
  if (values.lang !== undefined && !normalizeCliLocale(values.lang)) {
    throw new BridgeIssue('usage', 'arguments', '连接名或参数组合不符。', '运行 node doctor.mjs --help 查看用法。')
  }
  if (values.help) return values
  const [alias] = positionals
  if (positionals.length > 1 || alias !== undefined && !aliasPattern.test(alias)
    || values.remembered && (alias || values.hold)
    || values.status !== undefined && !idPattern.test(values.status)
    || values.export === '' || values.result && (!values.status || values.json || values.export)
    || values.hold && (!alias || values.status || values.result || values.json || values.export)) {
    throw new BridgeIssue('usage', 'arguments', '连接名或参数组合不符。', '运行 node doctor.mjs --help 查看用法。')
  }
  return { ...values, alias }
}

/**
 * While an old task awaits review, a newer host also says whether the main session is mid-turn.
 * false means only "not mid-turn now": not stopped, not sendable, not safe to lift the pause.
 * Any other reply, including an older host's or a read-only link's, has no reading.
 */
function reviewBusy({ connection, health }) {
  const applies = connection?.paired === true && connection.allowSend === true
    && health?.ready === true && health.write === true
    && health.canSendNow === false && health.sessionState === 'review-required'
  return applies && typeof health.sessionBusy === 'boolean' ? health.sessionBusy : undefined
}

function parallelSummary(health, paired) {
  const raw = paired ? health?.parallel : undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const int = (key, max = 9999) => {
    const v = Object.hasOwn(raw, key) ? raw[key] : undefined
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max ? v : undefined
  }
  const running = int('running') ?? 0
  const waiting = int('waiting') ?? 0
  const stopping = int('stopping') ?? 0
  const review = int('review') ?? 0
  const consistent = waiting + stopping <= running
  return {
    enabled: raw.enabled === true,
    max: int('max') ?? 0,
    running,
    queued: int('queued', 256) ?? 0,
    ...(consistent && waiting > 0 ? { waiting } : {}),
    ...(consistent && stopping > 0 ? { stopping } : {}),
    ...(review > 0 ? { review } : {}),
    ...(typeof raw.folders === 'boolean' ? { folders: raw.folders } : {}),
    ...(raw.supported === false ? { supported: false } : {}),
  }
}

function healthView({ connection, health, remembered }) {
  const stage = 'bridge_health'
  if (connection.pending) return stateView('pair_pending', 'bridge_connection', '正等待本人确认配对。', '在 DSH「桥接」面板核对本次配对。')
  const evidence = health.diagnostics
  // Only show the connector's known advice strings. In particular, never
  // direct a remembered-device client to pair through the same entry.
  // A version mismatch or enabled official balance appends known suffixes to `next`:
  // strip both (in either order for older connectors), match the base advice, and keep them on the returned step.
  const rawNext = typeof evidence?.next === 'string' ? evidence.next : undefined
  let baseNext = rawNext
  let versionNote = [UPGRADE_PLUGIN, UPGRADE_CONNECTOR].find(hint => baseNext?.endsWith(hint))
  if (versionNote) baseNext = baseNext.slice(0, -versionNote.length)
  const officialNote = baseNext?.endsWith(NEXT.officialBalance) ? NEXT.officialBalance : undefined
  if (officialNote) baseNext = baseNext.slice(0, -officialNote.length)
  if (!versionNote) {
    versionNote = [UPGRADE_PLUGIN, UPGRADE_CONNECTOR].find(hint => baseNext?.endsWith(hint))
    if (versionNote) baseNext = baseNext.slice(0, -versionNote.length)
  }
  const suggested = Object.values(NEXT).includes(baseNext) ? baseNext : undefined
  const showOfficial = Boolean(officialNote || (connection.paired && health.officialBalance === true))
  const withUpgrade = text => versionNote && !text.includes(versionNote) ? `${text}${versionNote}` : text
  const withNotes = text => withUpgrade(showOfficial && !text.includes(NEXT.officialBalance) ? `${text}${NEXT.officialBalance}` : text)
  if (!connection.paired && suggested === NEXT.flashOnly) {
    return stateView('host_unconfirmed', stage, 'Smart Flash 已载入，未确认 Harness Bridge 是否已载入。', withUpgrade(NEXT.flashOnly))
  }
  if (!connection.paired && suggested === NEXT.loadedLegacy) {
    return stateView('host_unconfirmed', stage, '旧版 Smart Flash 已载入，尚未单独确认 Bridge。', withUpgrade(NEXT.loadedLegacy))
  }
  if (!connection.paired && evidence?.flashAvailable === false && ['loaded','unpaired'].includes(evidence.state)) {
    return stateView('flash_unavailable', stage, 'Bridge 已载入，Smart Flash 执行能力未载入。', withUpgrade(NEXT.loadedWithoutFlash))
  }
  if (remembered && connection.remembered === false && !connection.paired && !['unavailable', 'unknown'].includes(evidence?.state)) {
    return stateView('unpaired', 'bridge_connection', '本机没有可用的会话授权。', withUpgrade(NEXT.rememberedRequired))
  }
  if (evidence?.state === 'disconnected' && suggested === NEXT.rememberedHostFull) {
    return stateView('host_full', stage, 'DSH 端的连接位已满，这个对话暂时连不上。', withUpgrade(suggested))
  }
  if (evidence?.state === 'disconnected' && suggested === NEXT.grantUnreachable) {
    return stateView('host_unreachable', stage, '本机授权仍在记录中，暂时无法连接 DSH 核实。', withUpgrade(suggested))
  }
  if (evidence?.state === 'disconnected' && suggested === NEXT.rememberedDetached) {
    return stateView('client_detached', stage, '当前客户端已断开，本机授权仍在。', withUpgrade(suggested))
  }
  if (evidence?.state === 'disconnected') {
    return stateView('pair_expired', stage, '配对已断开或失效。', withUpgrade(suggested ?? '在 DSH 重新配对后按原任务号查询。'))
  }
  if (remembered && connection.remembered === true && baseNext === NEXT.hostExited) {
    return stateView('host_unreachable', stage, 'DSH Desktop 未运行，本机授权仍在记录中。',
      withUpgrade('打开 DSH Desktop，已记住的授权会自动接上，不用重新配对。已有任务按原编号查询，不要重发。'))
  }
  if (remembered && connection.remembered === true && baseNext === NEXT.bridgeClosed) {
    return stateView('host_not_loaded', stage, 'Harness Bridge 已在 DSH 停用，本机授权仍在记录中。',
      withUpgrade('在 DSH 重新启用 Harness Bridge，已记住的授权会自动接上，不用重新配对。'))
  }
  const advice = hostAdvice.get(baseNext)
  if (advice) {
    const [state, summary, next] = advice
    return stateView(state, stage, summary, withUpgrade(next))
  }
  if (connection.paired) {
    if (health.ready !== true) return stateView('host_not_ready', stage, '已配对，DSH Host 未就绪。', withUpgrade('在 DSH「桥接」面板检查宿主状态。'))
    if (health.diagnostics?.flashAvailable === false) {
      return stateView('flash_unavailable', stage, '已配对，Smart Flash 执行能力未载入。', withUpgrade('在 DSH 中检查 Smart Flash 插件。'))
    }
    const write = connection.allowSend && health.write
    const rawReview = health.parallel?.review
    const review = remembered && typeof rawReview === 'number' && Number.isSafeInteger(rawReview) && rawReview > 0 && rawReview <= 9999 ? rawReview : 0
    const reviewSuffix = review > 0 ? `另有 ${review} 个工作会话待核实，接着问旧会话前先请用户核实。` : ''
    if (write && health.canSendNow === false) {
      // health-report decides whether independent work can use a new session; match only its exact trusted strings.
      if (health.sessionState === 'busy') {
        const busyReviewParallel = review > 0
          ? `主会话正忙，请等当前回合结束；另有 ${review} 个工作会话待核实，接着问旧会话前先请用户核实，不要换 requestId 重发。新任务可用 sessionId:"new" 另开。`
          : undefined
        const parallel = remembered && (suggested === NEXT.mainBusyParallel || (busyReviewParallel !== undefined && baseNext === busyReviewParallel))
        return stateView('session_busy', stage, parallel ? '已连接 · 主会话忙碌。' : '已连接 · 会话忙碌。',
          withNotes(parallel ? (busyReviewParallel ?? NEXT.mainBusyParallel) : `${NEXT.sessionBusy}${reviewSuffix}`))
      }
      if (health.sessionState === 'review-required') {
        const reviewParallelText = review > 0
          ? `主会话和 ${review} 个工作会话待核实：请用户在 DSH 主会话点「桥接」，按原任务号核对并本人确认已停再解除，不要换 requestId 重发。独立新任务可用 sessionId:"new" 另开，接着问旧会话前先核实。`
          : NEXT.mainReviewParallel
        const reviewOnlyText = review > 0
          ? `主会话和 ${review} 个工作会话待核实：请在 DSH 按原任务号核对并本人确认已停止，再解除会话暂停，不要重发。`
          : NEXT.sessionReview
        const parallel = remembered && baseNext === reviewParallelText
        const busy = reviewBusy({ connection, health })
        const summary = busy === undefined ? (parallel ? '已连接 · 主会话已暂停。' : '已连接 · 会话已暂停。')
          : `已连接 · 主会话${busy ? '正忙或有消息排队' : '这一轮空闲'}，旧任务仍待核实。主会话暂停接单。`
        return stateView('review_required', stage, summary,
          withNotes(parallel ? reviewParallelText : reviewOnlyText))
      }
      if (health.sessionState === 'subscription-exhausted') {
        return stateView('quota_exhausted', stage, '已连接 · 订阅额度已用完。', withNotes(`${NEXT.quotaUsedUp}${reviewSuffix}`))
      }
      if (health.sessionState === 'subscription-not-configured') {
        return stateView('subscription_not_configured', stage, '已连接 · 还没接入订阅账号。', withNotes(`${NEXT.noSubscription}${reviewSuffix}`))
      }
      if (health.sessionState === 'region-unavailable') {
        return stateView('region_unavailable', stage, '已连接 · 当前地区或网络不可用。', withNotes(`${NEXT.regionUnavailable}${reviewSuffix}`))
      }
      if (health.sessionState === 'permission-bypass') {
        return stateView('permission_bypass', stage, '已连接 · 会话权限是「完全权限」。', withNotes(`${NEXT.permissionBypass}${reviewSuffix}`))
      }
      if (remembered && health.sessionState === 'session-not-live') {
        return stateView('session_inactive', stage, '已连接 · 会话未打开。', withNotes(`${NEXT.coldSession}${reviewSuffix}`))
      }
      return stateView('session_unavailable', stage, '已连接 · 暂不能发单。', withNotes(`${NEXT.sessionUnavailable}${reviewSuffix}`))
    }
    const readyBase = remembered ? '用 doctor.mjs --remembered --status 原任务号查询。' : '用同一连接名加 --status 原任务号查询。'
    return stateView(write ? 'ready' : 'read_only', stage, '本次配对通过 · ' + (write ? '有发送许可' : '只读许可'),
      (write ? withNotes : withUpgrade)(`${readyBase}${write ? reviewSuffix : ''}`))
  }
  if (evidence?.state === 'loaded' || evidence?.state === 'unpaired') {
    return stateView('unpaired', 'bridge_connection', 'Bridge 已在 DSH 载入，未配对。', withUpgrade(suggested ?? copyAlias))
  }
  return stateView('host_unconfirmed', stage, 'MCP 工具已载入，DSH Host 载入状态待确认。',
    evidence ? withUpgrade('在 DSH 检查 Harness Bridge 插件。') : recheck)
}

function jobView(job) {
  const stage = 'bridge_status'
  switch (job.state) {
    case 'completed': return stateView(job.state, stage, '原任务已完成。', '在 DSH 查看原任务结果。')
    case 'failed': return stateView(job.state, stage, '原任务已失败。', checkJob)
    case 'cancelled': return stateView(job.state, stage, '原任务已取消。', '无需操作。')
    case 'uncertain':
      if (job.reviewed === true) return stateView(job.state, stage, '本人已确认停止，原任务结果仍不明。', '不要重发原任务。')
      return stateView(job.state, stage, '原任务结果待核对。', checkJob)
  }
  switch (job.activity?.kind) {
    case 'overdue': return stateView('overdue', stage, '原任务已超过截止时间。', checkJob)
    case 'disconnected': return stateView('disconnected', stage, '原任务的执行连接未确认。', checkJob)
    case 'waiting': return stateView('waiting', stage, '原任务正在等待外部条件。', '在 DSH 查看等待原因。')
    case 'stalled': return stateView('stalled', stage, '原任务长时间没有有效进展。', checkJob)
  }
  if (job.state === 'queued') return stateView(job.state, stage, '原任务正在排队，尚未执行。', probeAgain)
  if (job.state === 'cancelling') return stateView(job.state, stage, '取消已请求，等待执行端确认。', probeAgain)
  return stateView(job.state, stage, '原任务正在执行。', probeAgain)
}

function issueView(issue) {
  return stateView(issue.state, issue.stage, issue.message, issue.next)
}

function localizeView(view, locale) {
  if (locale !== 'en') return view
  return {
    ...view,
    summary: localizeCliText(view.summary, locale),
    next: localizeCliText(view.next, locale),
  }
}

function pairCodePrinter(locale) {
  const showCode = terminalPairCode()
  if (!showCode || locale !== 'en') return showCode
  return code => console.error(localizeCliText('请本人在 10 分钟内到 DSH「桥接」面板核对并确认配对码：' + code, locale))
}

function print(report, json, answer, locale = 'zh') {
  if (json) return console.log(JSON.stringify(report))
  const t = text => localizeCliText(text, locale)
  const lines = []
  if (report.mcp.loaded) lines.push(t('MCP 已载入 · ' + report.mcp.toolCount + ' 个工具'
    + (report.mcp.version ? ' · ' + report.mcp.version : '')))
  lines.push(report.summary)
  if (report.dshBusy === true) {
    lines.push(t('DSH 忙碌：当前有对话或桥接任务在运行/排队，升级或关闭 DSH 前请先等结束。'))
  } else if (report.dshBusy === false) {
    lines.push(t('DSH 状态：当前没有对话或桥接任务在运行/排队（后台命令不在统计内，关闭或升级 DSH 前请自行确认）。'))
  }
  if (report.officialBalance === true) {
    lines.push(t('官方余额：已开启（订阅满额或不可用时任务会按量扣费）。'))
  }
  if (report.parallel?.review > 0) {
    lines.push(t(report.connection?.write
      ? `待核实工作会话：${report.parallel.review} 个（请先在 DSH 核实再接着问旧会话；新任务照常可派）。`
      : `待核实工作会话：${report.parallel.review} 个（请先在 DSH 核实）。`))
  }
  if (report.parallel?.enabled === true && (report.parallel.running > 0 || report.parallel.queued > 0)) {
    lines.push(t(`并行任务：${report.parallel.running} 个运行中、${report.parallel.queued} 个排队中（上限 ${report.parallel.max}）。`))
  }
  if (report.diagnostics?.job?.id) lines.push((locale === 'en' ? 'Job ID: ' : '任务编号：') + report.diagnostics.job.id)
  const trace = report.diagnostics?.trace
  if (trace) {
    const steps = (trace.steps ?? []).map(step => {
      const phase = phases.get(step.phase)
      const label = phase ? t(phase) : undefined
      return label && (typeof step.offsetMs === 'number' ? `+${step.offsetMs} ms ${label}` : label)
    }).filter(Boolean)
    if (steps.length) lines.push((locale === 'en' ? 'Timeline: ' : '时间线：') + steps.join(' → '))
    if (trace.gap || !steps.length) lines.push(t('时间线有缺口，部分阶段没有记录。'))
    if (trace.endpoint) lines.push((locale === 'en' ? 'Dispatched endpoint: ' : '本任务实际派发端点：') + trace.endpoint)
  }
  const error = trace?.error ?? report.diagnostics?.job?.error
  if (error) lines.push((locale === 'en' ? 'Error code: ' : '错误码：') + error)
  if (report.diagnostics?.route?.lastEndpoint) lines.push((locale === 'en' ? 'Session last endpoint: ' : '会话上次使用端点：') + report.diagnostics.route.lastEndpoint)
  if (report.exported) lines.push(t('已写入诊断文件。'))
  if (answer !== undefined) lines.push((locale === 'en' ? 'Result body:\n' : '结果正文：\n') + answer)
  lines.push((locale === 'en' ? 'Next: ' : '下一步：') + report.next)
  console.log(lines.join('\n'))
}

async function main(argv) {
  const json = argv.includes('--json')
  const locale = resolveCliLocale(argv, process.env)
  let opts
  try {
    opts = parse(argv)
    if (opts.help) {
      console.log(localizeCliText(help, locale))
      return 0
    }
    if (opts.result && !process.stdout.isTTY) {
      throw new BridgeIssue('result_interactive', 'arguments', '结果正文仅在交互式终端显示。', '在终端直接运行 --result，不要重定向。')
    }
  } catch (error) {
    const issue = error instanceof BridgeIssue ? error
      : new BridgeIssue('usage', 'arguments', '命令参数无效。', '运行 node doctor.mjs --help 查看用法。')
    print({ ...localizeView(issueView(issue), locale), mcp: { loaded: false } }, json, undefined, locale)
    return 2
  }

  const bridge = new DesktopProbe(undefined, opts.remembered)
  let view, job, trace, route, routeAvailable, answer, exit = 0
  try {
    await bridge.open()
    if (opts.hold) {
      await bridge.hold(opts.alias, pairCodePrinter(locale))
      return 0
    }
    if (opts.alias) await bridge.bind(opts.alias, pairCodePrinter(locale))
    view = healthView(bridge)
    if (opts.status) {
      if (!bridge.connection.paired) {
        throw new BridgeIssue(view.state, view.stage, view.summary, view.next)
      }
      if (bridge.tools.get('bridge_status')?.properties?.trace?.type !== 'boolean') {
        throw new BridgeIssue('trace_unsupported', 'bridge_status', '此版本不能查询任务时间线。', recheck)
      }
      const reply = await bridge.call('status', { id: opts.status, trace: true })
      if (!realJob(reply, opts.status) || reply.trace?.id !== opts.status || !Array.isArray(reply.trace.steps)) {
        throw new BridgeIssue('unverified_job', 'bridge_status', '未能核实原任务的状态或时间线。', checkJob)
      }
      job = reply
      trace = reply.trace
      view = jobView(job)
      try {
        route = await bridge.call('route')
        routeAvailable = route?.simulation === false
        if (!routeAvailable) route = undefined
      } catch (error) {
        if (error instanceof BridgeIssue && error.state === 'pair_expired') throw error
        routeAvailable = false
      }
      if (opts.result && job.state === 'completed') {
        if (bridge.health.write !== true || bridge.connection.allowSend !== true || typeof job.result !== 'string') {
          throw new BridgeIssue('result_unavailable', 'bridge_status', '当前许可下没有可读取的结果正文。', '在 DSH 查看原任务结果。')
        }
        answer = job.result
        view.next = '无需操作。'
      }
    }
  } catch (error) {
    const issue = error instanceof BridgeIssue ? error
      : new BridgeIssue('diagnostic_failed', 'doctor', '无法完成 Bridge 诊断。', recheck)
    if (opts.hold) {
      console.error(locale === 'en'
        ? `${localizeCliText(issue.message, locale)} Next: ${localizeCliText(issue.next, locale)}`
        : issue.message + ' 下一步：' + issue.next)
      return 1
    }
    view = issue.state === 'probe_failed' && bridge.connection && bridge.health
      ? healthView(bridge) : issueView(issue)
    exit = 1
  } finally {
    await bridge.close()
  }

  const version = bridge.version
  const mcp = { loaded: bridge.mcpLoaded === true, toolCount: bridge.toolCount,
    version: typeof version === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][a-z\d.-]{1,32})?$/i.test(version) ? version : undefined }
  const sessionBusy = view.state === 'pair_expired' ? undefined : reviewBusy(bridge)
  const connection = bridge.connection && {
    paired: view.state !== 'pair_expired' && bridge.connection.paired,
    pending: view.state === 'pair_pending',
    write: view.state !== 'pair_expired' && bridge.connection.paired && bridge.connection.allowSend && bridge.health?.write === true,
    ...(typeof bridge.health?.canSendNow === 'boolean' ? { canSendNow: bridge.connection.paired && bridge.health.canSendNow } : {}),
    ...(sessionBusy === undefined ? {} : { sessionBusy }),
    ...(view.state !== 'pair_expired' && bridge.connection.paired && bridge.connection.extended === true ? { extended: true } : {}),
  }
  const flash = bridge.health?.diagnostics?.flashAvailable
  const health = bridge.health && { ...bridge.health, paired: connection?.paired, pending: connection?.pending, sessionBusy }
  // Diagnostics owns the metadata projection. Use one next step on the CLI and in its JSON.
  const { next: advice, format: _format, ...diagnostics } = diagnosticReport({ health, job, trace, route })
  if (job?.state === 'failed' && exit === 0 && diagnostics.breakpoint === 'route' && advice.action === 'check-subscription') {
    view.next = advice.code === 'REGION_UNAVAILABLE' ? advice.text : '在 DSH 核对所选线路的订阅状态。'
  } else if (job?.state === 'failed' && exit === 0 && (diagnostics.breakpoint === 'job' || diagnostics.breakpoint === 'route') && advice.code) {
    view.next = advice.text
  }
  const dshBusy = connection?.paired && typeof bridge.health?.dshBusy === 'boolean' ? bridge.health.dshBusy : undefined
  const officialBalance = connection?.paired && bridge.health?.officialBalance === true ? true : undefined
  const parallel = parallelSummary(bridge.health, connection?.paired === true)
  const report = {
    ...localizeView(view, locale),
    mcp,
    connection,
    flashAvailable: typeof flash === 'boolean' ? flash : undefined,
    ...(dshBusy === undefined ? {} : { dshBusy }),
    ...(officialBalance === undefined ? {} : { officialBalance }),
    ...(parallel === undefined ? {} : { parallel }),
    routeAvailable,
    diagnostics,
  }
  if (opts.export) {
    try {
      await writeFile(opts.export, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
      report.exported = true
    } catch {
      Object.assign(report, localizeView(issueView(new BridgeIssue('export_failed', 'export', '未能写入诊断文件。', '指定可写目录中的新文件名。')), locale))
      exit = 1
    }
  }
  print(report, json, answer, locale)
  return exit
}

function canonicalPath(p) {
  try { return realpathSync(p) } catch { return resolve(p) }
}

function isMain(url) {
  if (!process.argv[1]) return false
  const a = canonicalPath(process.argv[1]), b = canonicalPath(fileURLToPath(url))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

if (isMain(import.meta.url) && basename(fileURLToPath(import.meta.url)).toLowerCase() === 'doctor.mjs') {
  const cliArgs = process.argv.slice(2)
  const locale = resolveCliLocale(cliArgs, process.env)
  const nodeErr = checkNodeVersion()
  if (nodeErr) {
    console.error(localizeCliText(nodeErr, locale))
    process.exitCode = 1
  } else {
    process.exitCode = await main(cliArgs)
  }
}
