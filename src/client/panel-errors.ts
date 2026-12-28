/**
 * Pure error-translation, reason-lookup and redaction helpers for the Harness Bridge panel.
 *
 * Zero runtime dependencies on `@deepseek-ai/*`, React or the DOM, so both the panel,
 * the client host wrapper (`index.tsx`) and standalone Node unit tests can share one vocabulary.
 */
import { getUiLocale, localize, t } from './i18n.ts'
export { getUiLocale, localize, t }

/** The one selection the real bridge serves, as the model picker names it. */
export const LIVE_NAME = 'Flash 1214 · 智能订阅'
const FLASH_OUTDATED_TEXT = '桥暂不派单：请把 Smart Flash 升级到 0.6.13 或更新；已是新版就重开 DSH'
export const WORK_ROUTES_RESTRICTED = '当前工作线路过滤未放行任何订阅线路，请检查工作线路设置'
export const WAITING_FOR_LINES = '线路暂时都不可用，任务将排队等待线路恢复。'

/** DSH's answer got lost, or came back without the change: it may have been made, so this is never called a failure. */
export const UNCONFIRMED = '结果未确认，请刷新核对'

/** A switch that did not take, in the panel and on the settings page. */
export const notSaved = (reason: string): string => reason === UNCONFIRMED || reason === localize(UNCONFIRMED)
  ? t(`${UNCONFIRMED}。`, `${localize(UNCONFIRMED, 'en')}.`)
  : localize(`没改成：${reason}。`)

export const DEVICE_CLEANUP = '本机授权记录未清除。请在重启 DSH 前重试撤销，并核对任务状态'
export const STALE_REVIEW_TEXT = '连接已变化，这次没有解除任何暂停，请刷新列表后重新核对'
export const STALE_REMEMBER_TEXT = '本机授权状态已经变了，请刷新后再试'
export const STALE_PROFILE_TEXT = '这个工具的授权已经变了，这次没有删除它。请刷新列表，核对后再操作'
export const PROFILE_EXISTS_TEXT = '这个名称已有授权或记录，没有覆盖。请先在列表里撤销或清理。列表里没有时，请换个名称'
export const INVALID_PROFILE_TEXT = '这个名称不能用。请用小写字母、数字、点、短横线或下划线，最多 32 位，不要用 t3 或 default'
export const PROFILE_NOT_SAVED_TEXT = '授权没有保存。请检查磁盘空间和文件夹权限后再试'
export const DEVICE_UNREADABLE_TEXT = '这台电脑上有一份读不懂的旧授权，请先点「清除旧记录」'
export const DEVICE_DIR_LINK_TEXT = '本机授权目录异常（符号链接或联接），已拒绝写入'
export const INVALID_FOLDERS_TEXT = '文件夹开关参数无效，请刷新后再试'
const BILLING_UNVERIFIED_TEXT = '未能核实执行端的计费方式'

export type ReasonDetail = { text: string; next?: string; rawCode?: string }

/** Never shown, whoever wrote the text: links, credentials, home directories. */
export const HIDDEN: readonly (readonly [RegExp, string])[] = [
  [/\b(?:https?|wss?|file):\/\/[^\s"'<>]+/gi, '[链接已隐藏]'],
  [/\bbearer\s+[^\s"'<>]+/gi, '[凭据已隐藏]'],
  [/\\?["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key)\\?["']?\s*[:=]\s*(?:\\"(?:[^"\\\r\n]|\\(?!"))*(?:\\"|$)|"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s"'<>;&,}]+)/gi, '[凭据已隐藏]'],
  [/\b(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox[abprs])[-_][\w-]{6,}/gi, '[凭据已隐藏]'],
  [/\bAKIA[0-9A-Z]{12,}/g, '[凭据已隐藏]'],
  [/\beyJ[\w-]{8,}(?:\.[\w-]+){0,2}/g, '[凭据已隐藏]'],
  [/(?:\b[A-Za-z]:)?[\\/](?:Users|home)[\\/][^\\/\s"'<>]+/gi, '[用户目录]'],
]

/** Host refusal codes (normalized to lower-kebab so both UPPER_SNAKE and lower-kebab resolve to Chinese). */
export const SESSION_REASONS = new Map<string, ReasonDetail>([
  ['device-cleanup-failed', { text: DEVICE_CLEANUP, next: '请刷新状态，重新确认撤销。' }],
  ['stale-review', { text: STALE_REVIEW_TEXT, next: '请点 ↻ 刷新列表后重新核对。' }],
  ['stale-remember-view', { text: STALE_REMEMBER_TEXT, next: '请点 ↻ 刷新后再试。' }],
  ['stale-profile-view', { text: STALE_PROFILE_TEXT }],
  ['profile-exists', { text: PROFILE_EXISTS_TEXT }],
  ['invalid-profile', { text: INVALID_PROFILE_TEXT }],
  ['profile-not-saved', { text: PROFILE_NOT_SAVED_TEXT }],
  ['device-record-unreadable', { text: DEVICE_UNREADABLE_TEXT, next: '先点「清除旧记录」后再试。' }],
  ['device-dir-link', { text: DEVICE_DIR_LINK_TEXT, next: '请先检查并恢复正常的本机授权目录。' }],
  ['invalid-folders', { text: INVALID_FOLDERS_TEXT, next: '请刷新面板后再试。' }],
  // live-agent.ts (LIVE_CODES)
  ['subscription-unavailable', { text: '订阅服务未加载', next: '在 DSH 插件中启用 Smart Flash，再点 ↻ 刷新。' }],
  ['subscription-reloaded', { text: '订阅服务已重载', next: '先按原任务号核对执行结果，不要重发。' }],
  ['subscription-not-configured', { text: '还没接入订阅账号', next: '请先到「设置 → 模型」添加订阅账号，完成后点 ↻ 刷新。' }],
  ['work-routes-restricted', { text: WORK_ROUTES_RESTRICTED }],
  ['smart-flash-outdated', { text: FLASH_OUTDATED_TEXT }],
  ['not-configured', { text: '还没接入订阅账号', next: '请先到「设置 → 模型」添加订阅账号，完成后点 ↻ 刷新。' }],
  ['provider-not-configured', { text: '还没接入订阅账号', next: '请先到「设置 → 模型」添加订阅账号，完成后点 ↻ 刷新。' }],
  ['subscription-exhausted', { text: '订阅额度用完', next: '等额度恢复后再试，也可点 ↻ 刷新。' }],
  ['effort-not-supported', { text: '该模型不支持当前推理强度', next: '请在 DSH 模型菜单选 Low、High 或 Max。' }],
  ['permission-bypass', {
    text: '会话权限是「完全权限」',
    next: '把本会话权限换成「仅可查看」或「工作区内修改」，再点 ↻ 刷新。',
  }],
  ['permission-unverified', {
    text: '未能核实当前会话的工具权限',
    next: '请确认 DSH 权限为「仅可查看」或「工作区内修改」后点 ↻ 刷新。',
  }],
  ['billing-unverified', {
    text: BILLING_UNVERIFIED_TEXT,
    next: '请在 ACP 宿主确认使用本地或订阅模式。',
  }],
  // desktop-agent.ts (DESKTOP_CODES, ROUTE_BLOCKED_CODE, TASK_CODES)
  ['security-disabled', { text: '宿主缺少桥接所需的安全接口', next: '确认 DSH 与桥接插件已完整加载后点 ↻ 刷新。' }],
  ['invalid-request', { text: '请求格式或内容无效', next: '请核对调用参数后再试。' }],
  ['control-not-accepted', { text: '桥接不支持控制指令，只接受普通文本任务', next: '请改用普通文本任务重试。' }],
  ['session-not-live', { text: '会话未在运行', next: '请回到正在运行的 DSH 会话后再试。' }],
  ['not-root-session', { text: '只能在根会话中使用，子代理会话不可用', next: '请切回顶层根会话后再启用桥接。' }],
  ['not-ordinary-session', { text: '只能在普通会话中使用', next: '请切到普通对话会话后再启用桥接。' }],
  ['busy', { text: '会话忙碌', next: '等当前回合结束后再启用或发送新任务。' }],
  ['route-changed', { text: '会话模型已切换', next: `在模型菜单切回「${LIVE_NAME}」后点 ↻ 刷新。` }],
  ['turn-not-entered', { text: '任务未能进入会话执行', next: '请核对当前会话状态后点 ↻ 刷新。' }],
  ['discarded-by-host', { text: '宿主丢弃了本次请求', next: '请先在 DSH 核对会话状态，再点 ↻ 刷新。' }],
  ['session-closed', { text: '会话已关闭', next: '打开或切到活跃的普通根会话后再使用桥接。' }],
  ['turn-failed', { text: '会话执行异常结束', next: '请先在 DSH 核对已有输出，不要直接重发。' }],
  ['bridge-unloaded', { text: '桥接已停止', next: '待桥接恢复后按原任务号查询。' }],
  ['desktop-agent-route-blocked', { text: '目标线路不在桥接许可范围内，已提前拦截', next: `请在模型菜单选「${LIVE_NAME}」后点 ↻ 刷新。` }],
  ['owner-joined', { text: '用户中途在会话中发了消息，后面的回答未转给外部工具', next: '请直接在 DSH 对话里查看完整结果。' }],
  ['empty-answer', { text: '执行已结束，但没有生成正文回答', next: '请在 DSH 会话中查看详情。' }],
  // desktop.ts thrown codes
  ['journal-busy', { text: '任务记录正忙，本次操作未登记', next: '请稍后点 ↻ 刷新核对，不要重发。' }],
  ['journal-unavailable', { text: '任务记录写不进去，本次操作没有发出', next: '请检查磁盘空间和权限后再试。' }],
  ['closed', { text: '桥接正在关闭', next: '如需继续，请稍后重新启用桥接。' }],
  ['bridge-closing', { text: '桥接正在关闭', next: '如需继续，请稍后重新启用桥接。' }],
  ['e-link-revoked', { text: '配对授权已被撤回', next: '如需继续，请由本人重新配对。' }],
  ['unpaired', { text: '当前尚未完成配对', next: '请先在本面板完成配对确认。' }],
  ['pair-expired', { text: '配对授权已过期', next: '请重新发起配对后按原任务号查询。' }],
  ['pair-revoked', { text: '配对授权已撤销', next: '请先在 DSH 核对在途任务，再按需重新配对。' }],
  ['session-busy', { text: '当前会话正忙', next: '请等当前回合结束后再试。' }],
  ['session-not-ready', { text: '目标会话暂未就绪', next: '请确认当前为活跃的普通根会话并点 ↻ 刷新。' }],
  ['action-not-allowed', { text: '当前许可或通道不允许这项操作', next: '请核对发送许可和请求内容后再试。' }],
  ['request-used-elsewhere', { text: '这个请求号在另一个会话里用过，这次没有提交', next: '请使用新的请求号或在原会话查询。' }],
  ['session-must-reconcile', { text: '会话存在待核实任务，已暂停接收新任务', next: '请先在 DSH 核实该任务已停止并解除暂停。' }],
  ['invalid-alias', { text: '会话别名格式无效', next: '请输入 1–32 个普通可见字符，不要填密钥或令牌。' }],
  ['already-enabled', { text: '当前会话已经启用桥接', next: '请点 ↻ 刷新，查看最新连接信息。' }],
  ['not-enabled', { text: '当前会话尚未启用桥接', next: '请先启用桥接后再操作。' }],
  ['unknown-job', { text: '没找到这笔任务的记录，可能已经清理', next: '请点 ↻ 刷新，看最新列表。' }],
  ['stale-pair', { text: '配对请求已失效', next: '请让工具重新发起配对后再输入新的 6 位数字。' }],
  ['remember-not-available', { text: '当前宿主不支持记住这台电脑', next: '仅在本地真实订阅 DSH Desktop 中可用。' }],
  ['confirmed-live-job-required', { text: '本会话尚未完成过一笔桥接任务', next: '先通过手动配对完成至少一笔任务后再记住这台电脑。' }],
  ['no-completed-job', { text: '本会话尚未完成过一笔桥接任务', next: '先通过手动配对完成至少一笔任务后再记住这台电脑。' }],
  // Host diagnostics / panel reasons
  ['flash-unavailable', {
    text: 'Smart Flash 未加载，当前无法执行真实订阅任务',
    next: '宿主只读诊断仍可用；加载并启用 Smart Flash 插件后点 ↻ 刷新。',
  }],
  ['capability-unavailable', {
    text: '宿主缺少执行所需能力',
    next: '点「去诊断查看」，启用对应能力后点 ↻ 刷新。',
  }],
  ['host-not-loaded', {
    text: '桥接宿主未加载',
    next: '确认 DSH 已启用 Harness Bridge 插件并重启或刷新状态。',
  }],
])

/** Subscription check codes (dsh-smart-flash/subscription), in words. */
export const METER_REASONS = new Map([
  ['NOT_CONFIGURED', '未接入'],
  ['PROVIDER_NOT_CONFIGURED', '未接入'],
  ['PROVIDER_REMOVED', '未接入'],
  ['METER_UNAVAILABLE', '没读到用量，会自动再查'],
  ['UNSUPPORTED_QUOTA_KIND', '没读到用量，会自动再查'],
  ['AUTH_INVALID', '密钥无效'],
  ['QUOTA_EXHAUSTED', '额度用完'],
  ['INCLUDED_USAGE_UNKNOWN', '额度查不到'],
  ['PROTECTION_LINE', '到保护线'],
  ['AT_PROTECTION_LINE', '到保护线'],
  ['INSUFFICIENT_INCLUDED_ALLOWANCE', '额度用完'],
  ['SUBSCRIPTION_EXHAUSTED', '额度用完'],
  ['QUOTA_EXCEEDED', '额度用完'],
  ['INSUFFICIENT_CREDITS', '额度用完'],
  ['QUOTA_LOW', '额度用完'],
  ['FLASH_1214_NOT_CONFIRMED', '未确认 Flash 1214 快照'],
  ['MODEL_NOT_CONFIGURED', '找不到模型'],
  ['MODEL_NOT_FOUND', '找不到模型'],
  ['HTTP_401', '密钥无效'],
  ['SERVICE_HTTP_401', '密钥无效'],
  ['UNAUTHORIZED', '密钥无效'],
  ['INVALID_API_KEY', '密钥无效'],
  ['INVALID_CREDENTIAL', '密钥无效'],
  ['AUTH_FAILED', '密钥无效'],
  ['HTTP_402', '余额不足'],
  ['SERVICE_HTTP_402', '余额不足'],
  ['HTTP_403', '没权限'],
  ['SERVICE_HTTP_403', '没权限'],
  ['FORBIDDEN', '没权限'],
  ['PERMISSION_DENIED', '没权限'],
  ['REGION_UNAVAILABLE', '没权限'],
  ['HTTP_404', '找不到模型'],
  ['SERVICE_HTTP_404', '找不到模型'],
  ['PROVIDER_CHANGED', '供应商配置有误'],
  ['INVALID_PROVIDER_BINDING', '供应商配置有误'],
  ['UNAPPROVED_PROVIDER_TARGET', '供应商配置有误'],
  ['PAYG_NOT_APPROVED', '按量付费未启用'],
  ['INSUFFICIENT_BALANCE', '余额不足'],
  ['PAYMENT_REQUIRED', '余额不足'],
  ['RATE_LIMITED', '限流中'],
  ['HTTP_429', '限流中'],
  ['SERVICE_HTTP_429', '限流中'],
  ['HTTP_500', '线路故障'],
  ['HTTP_502', '线路故障'],
  ['HTTP_503', '线路故障'],
  ['HTTP_504', '线路故障'],
  ['SERVICE_HTTP_500', '线路故障'],
  ['SERVICE_HTTP_502', '线路故障'],
  ['SERVICE_HTTP_503', '线路故障'],
  ['SERVICE_HTTP_504', '线路故障'],
  ['UPSTREAM_UNAVAILABLE', '线路故障'],
  ['STREAM_CLOSED', '线路故障'],
  ['LINE_FAULT', '线路故障'],
  ['ROUTE_FAULT', '线路故障'],
  ['EMPTY_RESPONSE', '线路故障'],
  ['CONNECTION_RESET', '线路故障'],
  ['ECONNRESET', '线路故障'],
  ['NETWORK_ERROR', '线路故障'],
  ['TIMEOUT', '没读到用量，会自动再查'],
  ['UPSTREAM_TIMEOUT', '没读到用量，会自动再查'],
])

/** Task-row wording for codes whose timeline label is longer than a row can carry. */
export const PANEL_ERRORS = new Map([
  ['BILLING_UNVERIFIED', BILLING_UNVERIFIED_TEXT],
  ['CANCEL_NOT_CONFIRMED', '取消没有得到确认'],
  ['OWNER_JOINED', '已执行，用户中途加了话，后面的回答没有转给外部工具，到对话里看'],
  ['EMPTY_ANSWER', '已执行，但没有给出正文'],
  ['SUBSCRIPTION_EXHAUSTED', '订阅额度用完，等恢复后再试'],
  ['MODE_NARROWED', '你调低了权限，已请求停止这笔任务，请到对话里核对'],
  ['SUBSCRIPTION_ONLY', '当前线路不能用于这笔任务，请到 Smart Flash 核对线路'],
  ['SUBSCRIPTION_NOT_CONFIGURED', '还没接入订阅账号，先到「设置 → 模型」添加'],
  ['WORK_ROUTES_RESTRICTED', WORK_ROUTES_RESTRICTED],
  ['SMART_FLASH_OUTDATED', FLASH_OUTDATED_TEXT],
  ['WORKER_UNAVAILABLE', 'DSH 没能新建工作会话，这笔没有发出'],
  ['REMOTE_EXEC_HOST_UNSUPPORTED', '会话已切到远程主机，已拦下本地工作会话派单'],
  ['PARALLEL_OFF', '同时派多笔已关闭，这笔没有发出'],
  ['FOLDERS_OFF', '「T3 可以自己选文件夹」已关，这笔没有继续'],
  ['FOLDER_NOT_FOUND', '找不到 T3 指定的文件夹，这笔没有发出'],
  ['FOLDER_NOT_ALLOWED', '这个文件夹不能交给 T3，这笔没有发出'],
  ['QUEUE_FULL', '排队已满，这笔没有收下'],
  ['HTTP_401', '密钥无效，请到「设置 → 模型」检查密钥'],
  ['HTTP_402', '余额不足，已暂停'],
  ['HTTP_403', '没权限，已暂停'],
  ['HTTP_404', '找不到模型，请到「设置 → 模型」核对后点 ↻ 刷新'],
  ['SERVICE_HTTP_404', '找不到模型，请到「设置 → 模型」核对后点 ↻ 刷新'],
  ['MODEL_NOT_FOUND', '找不到模型，请到「设置 → 模型」核对后点 ↻ 刷新'],
  ['HTTP_408', '线路故障（响应超时），结果待核实'],
  ['SERVICE_HTTP_408', '线路故障（响应超时），结果待核实'],
  ['RATE_LIMITED', '限流中，等恢复后再试'],
  ['HTTP_429', '限流中，等恢复后再试'],
  ['SERVICE_HTTP_429', '限流中，等恢复后再试'],
  ['HTTP_500', '线路故障，隔一会儿再试'],
  ['HTTP_502', '线路故障，隔一会儿再试'],
  ['HTTP_503', '线路故障，隔一会儿再试'],
  ['HTTP_504', '线路故障，隔一会儿再试'],
  ['SERVICE_HTTP_500', '线路故障，隔一会儿再试'],
  ['SERVICE_HTTP_502', '线路故障，隔一会儿再试'],
  ['SERVICE_HTTP_503', '线路故障，隔一会儿再试'],
  ['SERVICE_HTTP_504', '线路故障，隔一会儿再试'],
  ['QUOTA_EXCEEDED', '订阅额度用完'],
  ['INSUFFICIENT_CREDITS', '订阅额度用完'],
  ['QUOTA_LOW', '订阅额度用完'],
  ['UPSTREAM_UNAVAILABLE', '线路故障，隔一会儿再试'],
  ['UPSTREAM_TIMEOUT', '上游响应超时，结果待核实'],
  ['CONTEXT_WINDOW_EXCEEDED', '输入超过模型上下文上限'],
  ['CONTEXT_TOO_LONG', '输入超过模型上下文上限'],
  ['STREAM_CLOSED', '线路故障（输出中途断开），结果待核实'],
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function normalizeReasonCode(raw: string): string {
  return raw.trim().toLowerCase().replace(/_/g, '-')
}

export function redact(text: string, max = 200): string {
  // 先按输出上限留足四倍余量（至少 2 KiB）做安全前置截断：500 KB+ 文本无需全量跑 7 条正则，
  // 余量让跨上限边界的引号键值/URL/令牌仍完整落在扫描区内，再脱敏并精准截回 max。
  const scan = Math.max(max * 4, 2048)
  let out: string
  if (text.length > scan) {
    let start = 0
    if (/^\s/.test(text)) {
      start = text.search(/\S/)
      if (start === -1) return ''
    }
    out = text.slice(start, start + scan)
  } else {
    out = text
  }
  for (const [pattern, mask] of HIDDEN) out = out.replace(pattern, localize(mask))
  return out.trim().slice(0, max)
}

export function sessionReason(reason: unknown, live: boolean, flashMissing: boolean): ReasonDetail {
  const reasonInfo = lookupSessionReason(reason, live, flashMissing)
  if (getUiLocale() !== 'en') return reasonInfo
  return {
    ...reasonInfo, text: localize(reasonInfo.text, 'en'),
    ...(reasonInfo.next ? { next: localize(reasonInfo.next, 'en') } : {}),
  }
}

function lookupSessionReason(reason: unknown, live: boolean, flashMissing: boolean): ReasonDetail {
  const raw = typeof reason === 'string' ? reason.trim() : ''
  if (raw === '') return { text: '当前会话暂不支持桥接' }
  // This one names the missing piece after a colon: `security-disabled: agents`.
  const code = normalizeReasonCode(raw.replace(/^(security-disabled): .*/, '$1'))
  if (code === 'not-simulation-route') {
    if (flashMissing) {
      return {
        text: `Smart Flash 未加载，当前无法选择「${LIVE_NAME}」`,
        next: `加载并启用 Smart Flash 插件后再选「${LIVE_NAME}」，并点 ↻ 刷新。`,
      }
    }
    return live
      ? { text: `当前模型不是「${LIVE_NAME}」`, next: '在模型菜单换成它，再点 ↻ 刷新。' }
      : { text: '当前模型不是 smart-flash/flash-1214 模拟线路', next: '切到 smart-flash/flash-1214 模拟线路后点 ↻ 刷新。' }
  }
  if (code === 'simulation-unverified') {
    if (flashMissing) {
      return {
        text: `Smart Flash 未加载，未能核实「${LIVE_NAME}」线路`,
        next: '宿主只读诊断仍可用；加载并启用 Smart Flash 插件后点 ↻ 刷新。',
      }
    }
    return live
      ? { text: `未能核实「${LIVE_NAME}」线路`, next: '确认 Smart Flash 订阅插件已加载后点 ↻ 刷新。' }
      : { text: '未能核实模拟线路', next: '确认模拟提供方已加载后点 ↻ 刷新。' }
  }
  const known = SESSION_REASONS.get(code)
  if (known) return known
  // Already in our words. Chinese only inside a quote or a path is still someone else's English.
  if (/\p{Script=Han}/u.test(raw.replace(/(['"`]).*?\1|[a-z]:\\\S*/gi, ''))) return { text: redact(raw) }
  return { text: '原因未知，请重启 DSH 后再试', rawCode: redact(raw, 72) }
}

export function meterReason(raw: string): string {
  const code = raw.trim()
  const upper = code.toUpperCase().replaceAll('-', '_')
  const known = METER_REASONS.get(code) ?? METER_REASONS.get(upper)
  if (known) return localize(known)
  const http = /^SERVICE_HTTP_(\d{3})$/.exec(upper)
  if (http) return localize(`订阅服务返回 HTTP ${http[1]}`)
  return /^[A-Z0-9_]{2,72}$/.test(code) ? code : localize(redact(code, 60) || '原因未提供')
}

/** A job's error in words: a known public code by its name, any other text redacted as it came. */
export function jobError(raw: string, fallback?: (code: string) => string | undefined): string {
  const text = raw.trim()
  const code = text.toUpperCase().replaceAll('-', '_')
  if (code === 'PREVIOUS_OWNER_LOST') return localize('DSH 中途退出过，这笔不知道做完没有')
  const short = PANEL_ERRORS.get(code)
  if (short !== undefined) return localize(short)
  const known = fallback?.(code)
  if (known !== undefined) return localize(known)
  const http = /^(?:SERVICE_)?HTTP_(\d{3})$/.exec(code)
  return http ? localize(`上游服务返回 HTTP ${http[1]}`) : localize(redact(text))
}

/** One failure in words, without the final 。: a known code by its sentence, the host's Chinese as it came, and anything
 * else introduced in Chinese with the original beside it, so that it can still be looked up. */
export function describeError(error: unknown): string {
  const errCode = isRecord(error) && typeof error.code === 'string' ? error.code.trim() : ''
  const text = (error instanceof Error ? error.message
    : typeof error === 'string' ? error
    : isRecord(error) && typeof error.message === 'string' ? error.message
    : '').trim()
  for (const candidate of [errCode, text]) {
    if (candidate === '') continue
    const said = sessionReason(candidate, true, false)
    if (said.rawCode === undefined) return said.text.replace(/[。.]+$/u, '')
  }
  // Short enough to be read back through here in its brackets (redact keeps 200).
  const raw = redact(text, 180).replace(/[。.]+$/u, '')
  return raw === '' ? localize('未知错误') : localize(`DSH 报错，原因未知（${raw}）`)
}

/** Definite pre-write host refusal for a stale batch-review binding: nothing was changed on the host. */
export function isStaleReviewError(error: unknown): boolean {
  const errCode = isRecord(error) && typeof error.code === 'string' ? error.code.trim() : ''
  const text = (error instanceof Error ? error.message
    : typeof error === 'string' ? error
    : isRecord(error) && typeof error.message === 'string' ? error.message
    : '').trim()
  for (const candidate of [errCode, text]) {
    if (candidate === '') continue
    if (normalizeReasonCode(candidate) === 'stale-review') return true
    if (candidate.replace(/[。.]+$/u, '') === STALE_REVIEW_TEXT || candidate.replace(/[。.]+$/u, '') === localize(STALE_REVIEW_TEXT, 'en')) return true
  }
  return false
}

export function isStaleRememberNotice(raw: string): boolean {
  return /stale[-_]?remember[-_]?view/i.test(raw) || raw.includes(STALE_REMEMBER_TEXT) || raw.includes(localize(STALE_REMEMBER_TEXT, 'en'))
}

export function formatRememberFailure(verb: string, raw: string): string {
  if (isStaleRememberNotice(raw)) {
    return localize('面板已更新，请再点一次（已自动刷新）。')
  }
  if (/device[-_]?record[-_]?unreadable/i.test(raw) || raw.includes(DEVICE_UNREADABLE_TEXT) || raw.includes(localize(DEVICE_UNREADABLE_TEXT, 'en'))) {
    return localize(`${verb}：${DEVICE_UNREADABLE_TEXT}。`)
  }
  if (/device[-_]?dir[-_]?link/i.test(raw) || raw.includes(DEVICE_DIR_LINK_TEXT) || raw.includes(localize(DEVICE_DIR_LINK_TEXT, 'en'))) {
    return localize(`${verb}：${DEVICE_DIR_LINK_TEXT}。`)
  }
  return localize(`${verb}：${raw.replace(/[。.]+$/u, '')}。`)
}
