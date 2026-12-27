import { McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { assertCommand } from './commands.ts'
import { diagnosticNextForCode } from './diagnostics.ts'
import type { HealthProbeError } from './health-report.ts'
import { DESKTOP_TEXT_MAX, MAX_BATCH, NEW_SESSION, TERMINAL, isValidPick, isValidRouteName, type Command, type Handle, type WaitAnyRunning, type WaitInfo, type WaitReason } from './protocol.ts'

declare const __HB_VERSION__: string

const id = z.string().min(1).max(100).regex(/^[\w.:-]+$/, '编号只能用字母、数字和 _ . : -，最长 100 位。')
const TEXT_TOO_LONG = `任务文本超过 ${DESKTOP_TEXT_MAX} 字，本次未提交。请压缩，或拆成几个任务（每个用新的 requestId）再提交。`
const LEGACY_TEXT_MAX = 8_000
const LEGACY_TEXT_TOO_LONG = `旧版插件只收 ${LEGACY_TEXT_MAX} 字，本次未提交。请升级插件或缩短文本后重试。`
// Published as maxLength in the schema and enforced by assertCommand before Handle, so over-limit calls get JSON TEXT_TOO_LONG.
const text = z.string().min(1)
  .regex(/\S/, '请输入非空白的任务文本。')
  .regex(/^[^\0]*$/, '任务文本不能包含空字符。')
  .meta({ maxLength: DESKTOP_TEXT_MAX })
const alias = z.string().min(2).max(48).regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/)
const limit = z.int().min(1).max(100).optional()
const after = z.int().nonnegative().optional()
/** What one host wait may ask for (commands.ts and every shipped host cap it). */
const HOST_WAIT_MAX = 15_000
/** Default connector wait for terminal waits (single-id default/terminal and ids); fits a 60 s client tool timeout. */
const DEFAULT_WAIT = 55_000
/** The connector keeps waiting itself, so older hosts need no change. 55 s fits a 60 s client tool timeout. */
const WAIT_MAX = 600_000
const timeoutMs = z.int().min(0).max(WAIT_MAX).optional()
// The batch bounds are published in the schema and enforced by assertCommand, which names
// the broken rule, so a caller gets a reason code and advice instead of a bare schema error.
const ids = z.array(id).meta({ minItems: 1, maxItems: MAX_BATCH, uniqueItems: true })

function strict<S extends z.ZodRawShape>(shape: S) {
  return z.strictObject(shape, {
    error: issue => issue.code === 'unrecognized_keys' ? '不接受未声明的字段。' : undefined,
  })
}

function jsonResult(value: unknown, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) ?? 'null' }],
    ...(isError ? { isError: true } : {}),
  }
}

const ROUTE_SETUP = '线路的模型或订阅配置没有就绪，任务没有发出。请用户在 DSH 的 Smart Flash 设置中核对；处理好后用原 requestId 和相同文本重试。'
const advice: Record<string, string> = {
  DEVICE_DETACHED: '这个对话主动断开过。重开 T3 对话就会自动连上，不用重新配对。',
  UNEXPECTED_PEER: '连接对象和已记住的订阅通路不一致，未发出任务。请核对两端版本及授权。',
  SUBSCRIPTION_UNAVAILABLE: 'DSH 里的 Smart Flash 没有启用，新任务不会发出。请用户在 DSH 插件页启用 Smart Flash，之后用原 requestId 和相同文本重试。查询已有任务不受影响。',
  SUBSCRIPTION_RELOADED: 'Smart Flash 已重载，请按原任务号核对结果，不要重发。',
  SESSION_NOT_READY: 'DSH 会话还没就绪，任务没有发出。先调用 bridge_health，按 diagnostics.next 处理，再用原 requestId 和相同文本重试。',
  EFFORT_NOT_SUPPORTED: '会话的推理强度不是 Low、High、Max 之一，任务没有发出。请用户在 DSH 模型菜单选回其中一档，之后用原 requestId 和相同文本重试。',
  PERMISSION_BYPASS: '会话的权限模式不允许接收任务，任务没有发出。请用户在 DSH 为这个会话选择「只能查看」或「工作区内修改」，之后用原 requestId 和相同文本重试。',
  PERMISSION_UNVERIFIED: 'DSH 没有报告会话的工具权限，任务没有发出。请用户在 DSH 打开该会话确认权限模式，之后用原 requestId 和相同文本重试。',
  TOO_MANY_WAITS: '这条连接已有多个长等待。请按原任务号查状态或事件，不要重新发单。',
  E_LINK_BUSY: '连接忙，请稍后按原任务号查询。取消请求可单独提交。',
  JOURNAL_BUSY: '任务记录暂时被占用。稍后按原任务号查询，不要重发任务。',
  JOURNAL_UNAVAILABLE: '任务记录写不进去，这个任务没有发出。请用户检查磁盘空间和权限，再作为新任务提交。',
  PAIR_EXPIRED: '本次临时授权已到期。请用户在原 DSH 会话重新连接；之后先按原任务号查询，不要换 requestId 重发。',
  PAIR_REQUIRED: '尚未连接。请用户从 DSH 桥接面板复制完整连接名给你，再调用 bridge_pair，由用户在 DSH 确认。',
  ALREADY_PAIRING_OR_PAIRED: '已有连接或待确认配对。先用 bridge_connection 查看，换会话前请断开。',
  SESSION_BUSY: '会话正在进行另一轮对话，本次未提交。约 30 秒后用原 requestId 和相同文本重试；连续 3 次仍忙就停下，告诉用户。',
  ACTIVE_JOBS: '独立通道仍有在途任务。请等它们结束后再切换目标。',
  SESSION_MUST_RECONCILE: '本次未提交。这个会话有一笔旧任务结果不明。请用户在 DSH 核对旧任务，确认已停止后在桥接面板解除暂停。不要重发旧任务。解除后用本次原 requestId 和相同文本提交新任务。',
  UNKNOWN_JOB: '找不到这个任务，或它不属于当前连接的会话。请用 bridge_list 核对任务 id。',
  ACTION_NOT_ALLOWED: 'DSH 只收普通文本，开头不能是 /，本次未提交。请改成普通文字，用原 requestId 再交。',
  BOUND_SESSION_ONLY: '这个 sessionId 不是当前连接能接着用的会话，本次未提交。要接着问，用 bridge_status 返回的 sessionId（不是任务 id）；找不到就用 sessionId:"new" 另开，把需要的上文写进 text。不要只去掉 sessionId：那会发进用户的主对话。',
  PARALLEL_OFF: '这条连接现在不能另开会话（用户关了并行，或是临时配对），本次未提交。互不相干的新任务，去掉 sessionId，按原 requestId 和相同文本逐个发到主会话；要接着旧会话问的，请用户先在 DSH 桥接面板打开「T3 可以同时派多笔」。',
  FOLDERS_OFF: '用户没有打开「T3 可以自己选文件夹」，本次未提交。请用户在 DSH 桥接面板的「连接与授权」里打开（只需一次），再用原 requestId 重交。不要自己去掉 cwd：那样会在主会话的文件夹里动手。',
  FOLDER_NOT_FOUND: 'cwd 不是完整路径，或那个文件夹不存在、打不开，本次未提交。请核对后写完整路径（如 E:\\项目\\网站）。',
  FOLDER_NOT_ALLOWED: 'cwd 不能是整个硬盘、整个用户文件夹、临时文件夹本身、放设置的文件夹（如 .claude）、DSH 或系统文件夹、网络位置，本次未提交。请换成具体的项目文件夹。',
  CWD_NEW_ONLY: 'cwd 只能和 sessionId:"new" 一起用。已有的会话一直在它原来的文件夹里；要换文件夹就另开新会话。',
  CWD_INVALID: 'cwd 要写文件夹的完整路径，1–1024 个字符，不能有换行、制表符这类控制字符。',
  WORKER_UNAVAILABLE: 'DSH 没建成工作会话，这笔没有发出。不要往主会话补发需要上文的活；用 sessionId:"new" 另开，把需要的上文写进 text，换一个新的 requestId。',
  WAIT_ANY_ONLY: 'ids 只能配 until:"any" 或 "all"，不能带 after。要看某一笔的进展，单独传 {id, after} 或 until:"event"。',
  UNKNOWN_SESSION: '该会话不属于当前桥接或已关闭。请使用 bridge_status 返回的 sessionId，或省略 sessionId。',
  SESSION_MISMATCH: '返回的线路不属于指定的 sessionId，结果未采用。请先用 bridge_status 核对会话，再不带 pick 查询。',
  TOO_MANY_SUBSCRIBERS: '同一任务的等待过多。请先结束多余的 bridge_wait，改用 bridge_status 或 bridge_events 查询。',
  ROUTE_UNAVAILABLE: '线路信息暂时读不到。请用 bridge_status 查看任务本身，稍后再查线路，不要因此重发任务。',
  ROUTE_REFUSED: '线路切换被拒绝（线路名未登记、非订阅线路、不可用或会话正忙）。先不带 pick 调 bridge_route 看 subscriptionRoutes 里的可用订阅线路名，不要重发任务。',
  INVALID_ROUTE: '线路名无效。先不带 pick 调 bridge_route 看 subscriptionRoutes 里的可用订阅线路名（支持 auto、go、ollama 或已登记的订阅线路名，不支持 official 和按量付费线路）。',
  READ_ONLY: '这条连接只能查看，这次操作没有执行。要发任务，先调 bridge_disconnect，再请用户在 DSH 重新配对并勾选「允许 T3 发送和取消任务」。',
  E_LINK_TIMEOUT: '连接未按时回复。用原任务编号核对状态；不要换 requestId 重发。',
  E_LINK_REVOKED: '授权已撤回。请用户在 DSH 重新配对；之后先按原任务号查询，不要换 requestId 重发。',
  E_LINK_CLOSED: '本地连接已断开。请用户在 DSH 重新配对；之后先按原任务号查询，不要换 requestId 重发。',
  BRIDGE_CLOSING: '桥接正在关闭，本次未提交。请在 DSH 确认该会话已重新启用桥接后，先按原任务号查询，不要换 requestId 重发。',
  E_LINK_UNAVAILABLE: '连不上 DSH：DSH Desktop 可能没开，或会话停用了桥接。请用户打开 DSH 并在会话的桥接面板启用连接，然后调用 bridge_health；在此之前不要重发任务。',
  conflict: '这个 requestId 已用于另一段文本、另一个文件夹或另一个会话，本次未提交。若是新任务，换一个新的 requestId 再提交；若在重试原任务，用 bridge_list({requestId}) 找回原任务，不要改文本。',
  REQUEST_USED_ELSEWHERE: '这个请求号在本机另一个会话里用过，本次没有提交。如果是重试，请用户到原来的会话核对结果，不要再提交；如果是全新的任务，换一个新的请求号。',
  TEXT_TOO_LONG: TEXT_TOO_LONG,
  // Refusals before anything was sent (route, meter and subscription checks).
  QUEUE_FULL: '队列已满，这笔没收下（不占号）。等已有任务结束后，用原 requestId 和相同文本再交。',
  INSUFFICIENT_INCLUDED_ALLOWANCE: '订阅内含额度不足，任务没有发出。请用户等额度窗口恢复，或在 DSH 改选其他线路；之后用原 requestId 和相同文本重试。',
  SUBSCRIPTION_EXHAUSTED: '订阅额度已用完，任务没有发出。请用户等额度恢复，或在 DSH 换用其他订阅；之后用原 requestId 和相同文本重试。',
  SUBSCRIPTION_NOT_CONFIGURED: '还没接入订阅账号，任务没有发出。请用户先到 DSH「设置 → 模型」添加；之后用原 requestId 和相同文本重试。',
  SMART_FLASH_LIVE_NO_ROUTE: 'Smart Flash 当前没有可用线路，任务没有发出。请用户在 DSH 查看 Smart Flash 的线路状态；恢复后用原 requestId 和相同文本重试。',
  METER_UNAVAILABLE: '暂时读不到订阅用量，任务没有发出。约 1 分钟后用原 requestId 和相同文本重试；连续 3 次失败就告诉用户。',
  MODEL_NOT_CONFIGURED: ROUTE_SETUP,
  FLASH_1214_NOT_CONFIRMED: ROUTE_SETUP,
  NOT_CONFIGURED: ROUTE_SETUP,
  INCLUDED_USAGE_UNKNOWN: ROUTE_SETUP,
  PROVIDER_CHANGED: ROUTE_SETUP,
  INVALID_PROVIDER_BINDING: ROUTE_SETUP,
  UNAPPROVED_PROVIDER_TARGET: ROUTE_SETUP,
  // The task ran; the answer is in the DSH conversation, not here.
  OWNER_JOINED: '任务已执行，但用户中途在 DSH 加了话，后面的回答没有转回来。不要重发；请用户到 DSH 对话里看结果。',
  EMPTY_ANSWER: '任务已执行，但没有给出正文。不要重发；请用户到 DSH 对话里核对回答。',
  // status / cancel addressing (assertCommand rules; the error itself stays BAD_COMMAND).
  ID_OR_IDS: `请只传 id（单个任务，原用法）或 ids（1–${MAX_BATCH} 个任务编号）其中之一。`,
  BATCH_SIZE: `ids 需要 1–${MAX_BATCH} 个任务编号。超过 ${MAX_BATCH} 个请分批调用；只有一个时可直接传 id。`,
  BATCH_BAD_ID: 'ids 中有无效的任务编号。请使用 bridge_submit 或 bridge_list 返回的 id 原样重试。',
  BATCH_DUPLICATE: 'ids 中有重复的任务编号。去掉重复项后重试，每个任务只列一次。',
  TRACE_SINGLE_ONLY: 'trace 只能与单个 id 一起使用。批量查询请去掉 trace；需要时间线时对该任务单独调用 bridge_status。',
  // A batch entry that failed for another reason than UNKNOWN_JOB.
  ITEM_FAILED: '这一项没有得到确认的结果，批内其他项不受影响。先用 bridge_status 查原任务；仍需取消时按原 id 单项重试。不要换 requestId 重发。',
}

/** The same code asks another next step of these tools. */
const adviceFor: Record<string, Record<string, string>> = {
  bridge_submit: {
    OWNER_JOINED: '用户已经在这个会话里接手，本次未提交。请用 sessionId:"new" 另开一个工作会话，把需要的上文写进 text。',
    JOURNAL_BUSY: '记录正忙，此次提交未登记。稍后使用原 requestId 和相同输入重试，不要更换编号。',
    NOT_SIMULATION_ROUTE: '当前模型不在桥接许可范围内，任务没有发出。请用户在 DSH 模型菜单选回允许的模型，之后用原 requestId 和相同文本重试。',
    SIMULATION_UNVERIFIED: '未能核实当前模型线路，任务没有发出。请用户在 DSH 确认对应插件已加载，之后用原 requestId 和相同文本重试。',
    SESSION_NOT_LIVE: '目标会话未在运行，任务没有发出。请用户在 DSH 打开该会话，之后用原 requestId 和相同文本重试。',
    NOT_ROOT_SESSION: '桥接仅支持普通根会话（子代理会话不可用），任务没有发出。请用户在 DSH 切回普通根会话并重新连接。',
    NOT_ORDINARY_SESSION: '当前会话类型不支持桥接，任务没有发出。请用户在 DSH 切回普通根会话并重新连接。',
    SECURITY_DISABLED: '宿主缺少桥接所需的安全接口，任务没有发出。请用户检查 DSH 版本与插件状态。',
    BRIDGE_STOPPED: 'Bridge 已停止，本次未提交。请重启 Bridge 并先用 bridge_health 核对，再用原 requestId 和相同文本重试。',
    NOT_ENABLED: '该会话尚未启用桥接，任务没有发出。请用户在 DSH「桥接」面板启用后再用原 requestId 和相同文本重试。',
  },
  bridge_cancel: {
    JOURNAL_BUSY: '记录正忙，未受理取消。请先按原任务号查询；仍在运行或排队时，可按同一编号重试取消。',
  },
  bridge_route: {
    SESSION_BUSY: '主会话正忙，线路没有改。等这一轮结束，再调一次 bridge_route。',
    BOUND_SESSION_ONLY: '改线路不用带 sessionId：它总是改主会话的线路。去掉 sessionId 再调一次。',
  },
}
/** A new-connector call an older plugin answers with its general refusal. */
const OLD_PLUGIN_PARALLEL = 'DSH 里的插件版本旧，还不支持同时派多笔。去掉 sessionId，逐个发到主会话；请用户升级插件后再并行。'
const OLD_PLUGIN_FOLDER = 'DSH 里的插件版本旧，还不支持指定文件夹，本次未提交。请用户升级插件。不要自己去掉 cwd：那样会在主会话的文件夹里动手。'
const OLD_PLUGIN_WAIT_ANY = 'DSH 里的插件版本旧，不支持一次等多笔。请对每个任务分别调用 bridge_wait({id})；不要重发任务。'
/** `ids` or `trace` refused by a peer that never learned them (an older bridge); the code stays BAD_COMMAND. */
const NEW_ARGS_REFUSED = '对端没有接受新参数 ids 或 trace，可能仍是旧版桥接。请去掉 trace，或改为每次传一个 id 逐项查询或取消；不要因此重发任务。'
const FIND_SUBMISSION = '无任务号先 bridge_list({requestId})；返回 [] 只代表当前会话没有登记，未换会话可用同一 requestId 和相同文本再提交一次（同号不重复执行）。换过会话或重新配对过勿重提，请用户到原会话核对；不要换新 requestId。'
const FAILED = '调用失败。先调用 bridge_health，按 diagnostics.next 处理；不要重发任务。'
const HEALTH_FAILED = '健康检查失败。请用户确认 DSH Desktop 已打开、会话已启用桥接，再调用 bridge_health；不要重发任务。'
/** A bare error code (SESSION_BUSY, TIMEOUT, FLASH_1214_NOT_CONFIRMED); digits only beside an underscore, so a key-like token never passes. */
const bareCode = (k: unknown): k is string => typeof k === 'string' && k.length <= 48
  && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(k) && (k.includes('_') || !/\d/.test(k))
const JOB_REF = /^job:([A-Za-z0-9_.:-]{1,60})$/
const SAFE_JOB_ID = /^[A-Za-z0-9_.:-]{1,60}$/
const SECRET_PREFIX = /^(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox|AKIA|eyJ)/i
function reconcileJobId(e: { code?: string; remoteCode?: string; jobId?: string } | null): string | undefined {
  for (const raw of [e?.remoteCode, e?.code]) {
    if (typeof raw !== 'string') continue
    const match = JOB_REF.exec(raw)
    if (match && !SECRET_PREFIX.test(match[1]!)) return match[1]
  }
  return typeof e?.jobId === 'string' && SAFE_JOB_ID.test(e.jobId) && !SECRET_PREFIX.test(e.jobId) ? e.jobId : undefined
}
const READ_ONLY_KEY = '只读连接无答案且 requestId 为 null。'
const SUBMIT_LOOKUP_REASONS = new Set(['E_LINK_TIMEOUT', 'E_LINK_CLOSED', 'E_LINK_DISCONNECTED', 'LINK_LOST',
  'E_LINK_BUSY', 'E_LINK_REVOKED', 'SUBSCRIPTION_RELOADED'])

type Fields = Readonly<Record<string, unknown>>
const isFields = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Each failed entry of a batch reply (or of a wait on several jobs) also carries its advice; entries and their order are kept. */
function annotate(value: unknown, name?: string): unknown {
  const tipOf = (code: string): string | undefined =>
    (name ? adviceFor[name]?.[code] : undefined)
    ?? (Object.hasOwn(advice, code) ? advice[code] : diagnosticNextForCode(code))
  if (isFields(value) && Array.isArray(value.errors)) {
    return { ...value, errors: value.errors.map(item => {
      const tip = isFields(item) && typeof item.error === 'string' ? tipOf(item.error) : undefined
      return tip !== undefined ? { ...item, message: tip } : item
    }) }
  }
  if (!isFields(value) || !Array.isArray(value.items)) return value
  return {
    ...value,
    items: value.items.map(item => {
      const tip = isFields(item) && item.ok === false && typeof item.error === 'string' ? tipOf(item.error) : undefined
      return tip !== undefined ? { ...item, message: tip } : item
    }),
  }
}

type DesktopTools = {
  healthError?: (cause: unknown) => HealthProbeError | undefined
  remembered?: Readonly<Record<'manualPair' | 'required' | 'readOnly' | 'unreachable' | 'notSent', string>> & {
    readonly hostFull?: string
    readonly hostFullNotSent?: string
  }
}

type WaitContext = {
  signal?: AbortSignal
  progressToken?: string | number
  notify?: (notification: { method: string; params?: Record<string, unknown> }) => Promise<void>
}
function waitContext(extra: unknown): WaitContext {
  const req = isFields(extra) && isFields(extra.mcpReq) ? extra.mcpReq : undefined
  const meta = req && isFields(req._meta) ? req._meta : undefined
  const token = meta?.progressToken
  return {
    signal: req?.signal instanceof AbortSignal ? req.signal : undefined,
    progressToken: typeof token === 'string' || typeof token === 'number' ? token : undefined,
    notify: typeof req?.notify === 'function' ? req.notify as WaitContext['notify'] : undefined,
  }
}

type McpWaitCommand = Extract<Command, { kind: 'wait' }> | {
  kind: 'wait'; ids: readonly string[]; id?: never; after?: never; timeoutMs?: number; until: 'all'
}

/** A finished job that needs T3 or the user to step in immediately (uncertain/reconcile or owner took over). */
function needsAttention(job: unknown): boolean {
  if (!isFields(job)) return false
  if (job.state === 'uncertain') return job.reviewed !== true
  if (job.error === 'OWNER_JOINED') return true
  return isFields(job.activity) && typeof job.activity.action === 'string' && job.activity.action !== 'none'
}

const WAIT_PROGRESS_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['rate_limited', '限流中'],
  ['quota_reset', '等额度恢复'],
  ['capacity', '等订阅空闲'],
  ['quota_check', '查额度中'],
  ['session_busy', '等会话空闲'],
  ['worker_slot', '排队等名额'],
]
const WAIT_REASONS = new Set(WAIT_PROGRESS_LABELS.map(([code]) => code))
function waitProgressDetail(running: readonly unknown[]): string {
  const seen = new Set<string>()
  let minPos: number | undefined
  let hasCancelling = false
  let hasPlainQueued = false
  for (const item of running) {
    if (!isFields(item)) continue
    const reason = isFields(item.waiting) && typeof item.waiting.reason === 'string' && WAIT_REASONS.has(item.waiting.reason)
      ? item.waiting.reason : undefined
    if (reason !== undefined) seen.add(reason)
    if (item.state === 'cancelling') hasCancelling = true
    else if (item.state === 'queued' && reason === undefined) hasPlainQueued = true
    if (typeof item.position === 'number' && Number.isSafeInteger(item.position) && item.position >= 1) {
      minPos = minPos === undefined ? item.position : Math.min(minPos, item.position)
    }
  }
  const parts: string[] = []
  for (const [code, label] of WAIT_PROGRESS_LABELS) {
    if (seen.has(code)) parts.push(label)
  }
  if (hasPlainQueued && !seen.has('worker_slot') && !seen.has('session_busy')) parts.push('排队中')
  if (hasCancelling) parts.push('正在取消')
  if (minPos !== undefined) parts.push(`排第 ${minPos}`)
  return parts.length ? `（${parts.join('、')}）` : ''
}

const WAIT_ROUTE_SECRET_WORD = /^(?:bearer|token|secret|password)/i
function safeWaiting(raw: unknown): WaitInfo | undefined {
  if (!isFields(raw)) return undefined
  const reason = Object.hasOwn(raw, 'reason') ? raw.reason : undefined
  const since = Object.hasOwn(raw, 'since') ? raw.since : undefined
  const until = Object.hasOwn(raw, 'until') ? raw.until : undefined
  const route = Object.hasOwn(raw, 'route') ? raw.route : undefined
  if (typeof reason !== 'string' || !WAIT_REASONS.has(reason)) return undefined
  if (typeof since !== 'number' || !Number.isSafeInteger(since) || since <= 0) return undefined
  const out: WaitInfo = { reason: reason as WaitReason, since }
  if (reason !== 'session_busy' && reason !== 'worker_slot' && isValidRouteName(route) && !WAIT_ROUTE_SECRET_WORD.test(route)) {
    out.route = route
  }
  if (typeof until === 'number' && Number.isSafeInteger(until) && until >= since) out.until = until
  return out
}
/** Compact non-terminal shape for single-id terminal waits, matching `running` entries of multi-id waits. */
function runningJob(fallbackId: string, job: Fields): WaitAnyRunning {
  const entry: WaitAnyRunning = { id: typeof job.id === 'string' ? job.id : fallbackId, state: String(job.state) }
  const waiting = safeWaiting(Object.hasOwn(job, 'waiting') ? job.waiting : undefined)
  if (waiting) entry.waiting = waiting
  const position = Object.hasOwn(job, 'position') ? job.position : undefined
  if (typeof position === 'number' && Number.isSafeInteger(position) && position >= 1) entry.position = position
  const ahead = Object.hasOwn(job, 'ahead') ? job.ahead : undefined
  if (typeof ahead === 'number' && Number.isSafeInteger(ahead) && ahead >= 0) entry.ahead = ahead
  return entry
}

/** One host wait. It only reads, so when a busy DSH answers too late the same question is asked again while the
 * caller's time lasts; the jobs run on meanwhile. Any other failure, and one that came back early, is passed on. */
async function askWait(handle: Handle, command: Command & { kind: 'wait' }, end: number, signal?: AbortSignal,
  hasDone = false): Promise<unknown> {
  for (let ask = command; ;) {
    const started = Date.now()
    try { return await handle(ask) } catch (error) {
      const late = isFields(error) && error.code === 'E_LINK_TIMEOUT' && error.reason !== 'pair-timeout'
        && Date.now() - started >= (ask.timeoutMs ?? HOST_WAIT_MAX)
      const left = end - Date.now()
      if (!late || signal?.aborted) throw error
      if (left <= 0) {
        if (!hasDone || !ask.ids) throw error
        // The last running snapshot is stale. Let the all loop merge these ids with confirmed results.
        return { done: [], running: [], errors: ask.ids.map(id => ({
          id, error: 'WAIT_UNCONFIRMED', message: '等待超时，任务状态尚未确认。请按原任务号继续用 bridge_wait 查询，不要重发任务。',
        })) }
      }
      ask = { ...ask, timeoutMs: Math.min(HOST_WAIT_MAX, left) }
    }
  }
}

/** bridge_wait: ordinary host waits of at most 15 s, each from the last cursor, until `until` is met,
 * timeoutMs is spent or the call is cancelled; a progress notification follows each round when the caller
 * asked for progress. Single-id calls without `until` or `after` default to `terminal`, and all terminal/ids
 * waits share one 55 s default. A single terminal wait that ends before the job does answers only `{job}`, cut down to
 * the `ids` running entry (scripts read `job.state`); terminal replies keep the full `{job, events:[], cursor}`. Progress waits (`after`
 * or `until:"event"`) within 15 s stay the old single host call. */
async function waitOn(handle: Handle, first: McpWaitCommand, ctx: WaitContext): Promise<unknown> {
  const many = first.ids !== undefined
  const all = many && first.until === 'all'
  const terminal = first.until === 'terminal' || (!many && first.until === undefined && first.after === undefined)
  const budget = first.timeoutMs ?? (many || terminal ? DEFAULT_WAIT : HOST_WAIT_MAX)
  if (!terminal && !many && budget <= HOST_WAIT_MAX) return handle(first as Command)
  const since = Date.now(), end = since + budget

  if (all) {
    const order = first.ids
    const doneById = new Map<string, unknown>()
    const errById = new Map<string, unknown>()
    let pending = [...order]
    let running: unknown[] = []
    for (let round = 1; ; round++) {
      const left = Math.max(0, end - Date.now()), started = Date.now(), wait = Math.min(HOST_WAIT_MAX, left)
      // Always speak `until:"any"` to the host so older plugins and hosts need zero changes.
      const reply = await askWait(handle, { kind: 'wait', ids: pending, until: 'any', timeoutMs: wait }, end, ctx.signal, doneById.size > 0)
      ctx.signal?.throwIfAborted()
      if (!isFields(reply) || !Array.isArray(reply.running)) return reply
      let attention = false
      let gained = false
      if (Array.isArray(reply.done)) {
        for (const item of reply.done) {
          if (isFields(item) && typeof item.id === 'string') {
            doneById.set(item.id, item)
            gained = true
            if (needsAttention(item)) attention = true
          }
        }
      }
      if (Array.isArray(reply.errors)) {
        for (const item of reply.errors) {
          if (isFields(item) && typeof item.id === 'string') {
            errById.set(item.id, item)
            gained = true
            attention = true
          }
        }
      }
      running = reply.running
      pending = running.map(r => isFields(r) && typeof r.id === 'string' ? r.id : '').filter(Boolean)
      const remaining = end - Date.now()
      const idle = !gained && Date.now() - started < wait - 100
      if (pending.length === 0 || attention || remaining <= 0 || idle) {
        const done = order.filter(k => doneById.has(k)).map(k => doneById.get(k))
        const errors = order.filter(k => errById.has(k)).map(k => errById.get(k))
        return errors.length ? { done, running, errors } : { done, running }
      }
      if (ctx.progressToken !== undefined) {
        const label = [...doneById.values()].every(job => isFields(job) && job.state === 'completed') ? '已完成' : '已结束'
        await ctx.notify?.({ method: 'notifications/progress', params: { progressToken: ctx.progressToken, progress: round,
          message: `${label} ${doneById.size}/${order.length} 笔，已等 ${Math.round((Date.now() - since) / 1000)} 秒${waitProgressDetail(running)}` } })?.catch(() => {})
      }
    }
  }

  const base = terminal && first.until === undefined ? { ...first, until: 'terminal' as const } : first
  let after = first.after
  for (let round = 1; ; round++) {
    const left = Math.max(0, end - Date.now()), started = Date.now(), wait = Math.min(HOST_WAIT_MAX, left)
    // Round 1 keeps caller's original command when no extra cap is needed (preserves old-host wire shape); later rounds resume from cursor.
    const passthrough = round === 1 && (first.timeoutMs === undefined || budget <= HOST_WAIT_MAX)
    const reply = await askWait(handle, (passthrough ? base : { ...base, ...(after === undefined ? {} : { after }), timeoutMs: wait }) as Command & { kind: 'wait' }, end, ctx.signal)
    if (many) {
      const met = isFields(reply) && [reply.done, reply.errors].some(list => Array.isArray(list) && list.length > 0)
      const idle = !met && Date.now() - started < wait - 100
      if (!isFields(reply) || !Array.isArray(reply.running) || met || left <= HOST_WAIT_MAX || end - Date.now() <= 0 || idle || ctx.signal?.aborted) return reply
      if (ctx.progressToken !== undefined) {
        await ctx.notify?.({ method: 'notifications/progress', params: { progressToken: ctx.progressToken, progress: round,
          message: `还没有任务结束，已等 ${Math.round((Date.now() - since) / 1000)} 秒${waitProgressDetail(reply.running)}` } })?.catch(() => {})
      }
      continue
    }
    if (!isFields(reply) || !isFields(reply.job)) return reply
    const job = reply.job
    const cursor = typeof reply.cursor === 'number' ? reply.cursor : after ?? 0
    const ended = TERMINAL.has(String(job.state))
    const news = Array.isArray(reply.events) && reply.events.length > 0
    const met = ended || !terminal && news
    const progressed = news && (after === undefined || cursor > after)
    // Back early with nothing new (a stopping host, a lost link): hand back instead of spinning.
    const idle = !met && !progressed && Date.now() - started < wait - 100
    if (met || left <= HOST_WAIT_MAX || end - Date.now() <= 0 || idle || ctx.signal?.aborted) {
      return terminal ? (ended ? { job, events: [], cursor } : { job: runningJob(first.id!, job) }) : reply
    }
    after = cursor
    if (ctx.progressToken !== undefined) {
      await ctx.notify?.({ method: 'notifications/progress', params: { progressToken: ctx.progressToken, progress: round,
        message: `任务还没结束，已等 ${Math.round((Date.now() - since) / 1000)} 秒${waitProgressDetail([job])}` } })?.catch(() => {})
    }
  }
}

/** One server per transport; exported so tests can drive it over an in-memory pair. */
export function createServer(handle: Handle, desktopOnly=false, desktop: DesktopTools = {}): McpServer {
  const remembered = desktop.remembered
  const server = new McpServer({ name: desktopOnly?'dsh-bridge':'harness-bridge',
    version: desktopOnly?(typeof __HB_VERSION__==='string'?__HB_VERSION__:'0.2.16'):'0.1.0-sim.2' })

  /** `addressed`: status and cancel, whose id/ids rules are checked here, before Handle. */
  function register<Args>(
    name: `bridge_${Command['kind']}`,
    description: string,
    inputSchema: z.ZodType<Args>,
    toCommand: (args: Args) => Command | McpWaitCommand,
    addressed = false,
  ) {
    server.registerTool(name, { description, inputSchema }, async (args, extra) => {
      const batch = (addressed || name === 'bridge_wait') && isFields(args) && args.ids !== undefined
      const added = batch || addressed && isFields(args) && args.trace !== undefined
      let checked = false
      try {
        const command = toCommand(args)
        if (addressed || name === 'bridge_submit' || name === 'bridge_list') assertCommand(command)
        // The connector itself waits past one host wait and implements until:"all" over host until:"any".
        if (command.kind === 'wait') {
          assertCommand({ ...command, ...(command.until === 'all' ? { until: 'any' } : {}), timeoutMs: undefined })
        }
        checked = true
        const value = command.kind === 'wait' ? await waitOn(handle, command, waitContext(extra)) : await handle(command)
        return jsonResult(batch ? annotate(value, name) : value)
      } catch (cause) {
        // Handler exceptions can contain task text, credentials or local paths.
        const healthError = name === 'bridge_health' ? desktop.healthError?.(cause) : undefined
        const e = (healthError ? healthError.cause : cause) as {code?:string;remoteCode?:string;message?:string;reason?:string;jobId?:string} | null
        const codes = e?.code==='DEVICE_DETACHED'?[e.code]
          : e?.code==='E_LINK_BUSY'&&e?.message==='TOO_MANY_WAITS'?[e.message, e.code]
          : [e?.remoteCode, e?.code==='E_LINK_REMOTE'?undefined:e?.code, e?.message]
        const knownCode = (k: unknown): k is string => typeof k === 'string' && (
          Object.hasOwn(advice, k)
          || (k !== 'BAD_COMMAND' && bareCode(k) && diagnosticNextForCode(k) !== undefined)
        )
        let reason = codes.find(knownCode)
        let message = reason
          ? adviceFor[name]?.[reason] ?? (Object.hasOwn(advice, reason) ? advice[reason] : diagnosticNextForCode(reason)!)
          : name === 'bridge_health' ? HEALTH_FAILED : FAILED
        const jobId = reason === 'SESSION_MUST_RECONCILE' ? reconcileJobId(e) : undefined
        if (jobId) {
          message = `本次未提交。旧任务 ${jobId} 的结果不明，不要重发。请用户先在 DSH 核对任务 ${jobId}，确认已停止后在桥接面板解除暂停，再提交本次新任务，沿用本次的 requestId 和相同文本。`
        }
        // 0.2.15 desktop plugin capped text at 8000 and threw BOUND_SESSION_ONLY; never blame sessionId.
        if (name === 'bridge_submit' && reason === 'BOUND_SESSION_ONLY' && isFields(args)
          && args.sessionId === undefined && typeof args.text === 'string' && args.text.length > LEGACY_TEXT_MAX) {
          reason = 'TEXT_TOO_LONG'
          message = LEGACY_TEXT_TOO_LONG
        }
        // An older plugin knows neither "new" nor worker ids nor bridge_wait ids; 0.2.17/0.2.18 answered ACTION_NOT_ALLOWED (except slash text).
        if (name === 'bridge_submit' && isFields(args) && args.sessionId === NEW_SESSION
          && (reason === 'BOUND_SESSION_ONLY'
            || (reason === 'ACTION_NOT_ALLOWED' && typeof args.text === 'string' && !args.text.trimStart().startsWith('/')))) {
          message = OLD_PLUGIN_PARALLEL
        }
        if (name === 'bridge_submit' && reason === undefined && checked && isFields(args) && args.cwd !== undefined
          && codes.includes('BAD_COMMAND')) {
          reason = 'BAD_COMMAND'
          message = OLD_PLUGIN_FOLDER
        }
        if (name === 'bridge_wait' && reason === undefined && !checked && isFields(args)
          && args.id !== undefined && args.ids === undefined && (args.until === 'any' || args.until === 'all')
          && codes.includes('BAD_COMMAND')) {
          reason = 'BAD_COMMAND'
          message = 'until:"any" 和 "all" 只能配多笔 ids 用。单笔等结束直接传 {id}，看进展传 after 或 until:"event"。'
        }
        if (name === 'bridge_wait' && reason === undefined && checked && isFields(args) && args.ids !== undefined
          && codes.includes('BAD_COMMAND')) {
          reason = 'BAD_COMMAND'
          message = OLD_PLUGIN_WAIT_ANY
        }
        // Valid here, refused further on without a named rule: the far side predates ids/trace.
        if (reason === undefined && added && checked && codes.includes('BAD_COMMAND')) {
          reason = 'BAD_COMMAND'
          message = NEW_ARGS_REFUSED
        }
        if (name === 'bridge_list' && isFields(args) && args.beforeId !== undefined && codes.includes('BAD_COMMAND')) {
          reason = 'BAD_COMMAND'
          message = checked ? '当前宿主不支持历史翻页。可用 bridge_list({limit:100}) 查最近记录，或单独传 requestId 查原回执。查不到也不要重发。'
            : '历史翻页只传上一页末笔 id 作为 beforeId，可带 limit。不要同时传 open:true、afterId 或 requestId。'
        } else if (name === 'bridge_list' && isFields(args) && (args.open === true || args.afterId !== undefined) && codes.includes('BAD_COMMAND')) {
          reason = 'BAD_COMMAND'
          message = checked ? '当前宿主不支持只查未结任务。可用 bridge_list({limit:100}) 查最近记录，或单独传 requestId 查原回执。查不到也不要重发。'
            : '查未结任务用 open:true，可用上一页最后一笔的 id 作 afterId。查原回执只传 requestId。'
        } else if (name === 'bridge_list' && isFields(args) && args.requestId !== undefined && codes.includes('BAD_COMMAND')) {
          reason = 'BAD_COMMAND'
          message = '当前宿主不支持按请求号精确查询。用 bridge_list({limit:100}) 在最近记录中核对原 requestId，不要重发。'
        }
        const peerFull = reason === 'E_LINK_BUSY' && (e?.reason === 'busy' || e?.reason === 'already-paired')
        if (remembered) {
          if (reason === 'PAIR_REQUIRED' || reason === 'E_LINK_REVOKED' || reason === 'PAIR_EXPIRED'
            || reason === 'UNPAIRED' || (reason === 'E_LINK_PROTOCOL' && e?.reason === 'device-key')) {
            message = remembered.required
          }
          if (reason === 'READ_ONLY') message = remembered.readOnly
          // The grant is still there and picks up by itself once DSH is open.
          if (reason === 'E_LINK_CLOSED' || reason === 'E_LINK_UNAVAILABLE'
            || reason === 'E_LINK_DISCONNECTED' || reason === 'LINK_LOST') {
            message = remembered.unreachable
          }
          // Nobody answered at all, so nothing was handed over.
          if (reason === 'E_LINK_UNAVAILABLE' && name === 'bridge_submit') message = remembered.notSent
          if (peerFull) {
            message = name === 'bridge_submit' ? remembered.hostFullNotSent ?? message : remembered.hostFull ?? message
          }
          if (reason === 'SESSION_BUSY' && name === 'bridge_submit' && isFields(args) && args.sessionId === undefined) {
            message += '互不相干的新任务不用等：带 sessionId:"new" 另开工作会话。'
          }
          if (name === 'bridge_pair' && reason === 'ALREADY_PAIRING_OR_PAIRED') {
            message = '--remembered 只使用已有授权，不打开手工配对。' + remembered.manualPair
          }
        }
        // A refusal the table does not name keeps a bare code as its reason; free text never leaves.
        const bare = reason === undefined ? codes.find(bareCode) : undefined
        const diagNext = bare !== undefined ? diagnosticNextForCode(bare) : undefined
        if (reason === undefined && diagNext !== undefined && (message === FAILED || message === HEALTH_FAILED)) message = diagNext
        if (desktopOnly && name === 'bridge_submit' && !peerFull && (reason === undefined || SUBMIT_LOOKUP_REASONS.has(reason))) {
          if (bare !== undefined) message = diagNext ?? '提交没有得到确认（原因码见 reason）。'
          else if (reason === undefined || reason === 'E_LINK_TIMEOUT') message = '未收到确认提交的回执。'
          if (diagNext === undefined || SUBMIT_LOOKUP_REASONS.has(reason ?? '')) message += FIND_SUBMISSION
        }
        // One next step: the diagnosis already says what to do.
        const next = (healthError?.diagnostics as { next?: unknown } | undefined)?.next
        if (typeof next === 'string') message = next
        reason ??= bare ?? 'UNKNOWN_ERROR'
        return jsonResult({ error: { code: 'bridge_command_failed', reason, message, ...(jobId ? { jobId } : {}) },
          ...(healthError ? { diagnostics: healthError.diagnostics } : {}) }, true)
      }
    })
  }

  const empty = strict({})
  const single = id.optional().describe('单任务编号，与 ids 二选一')
  const many = ids.optional().describe(`1–${MAX_BATCH} 个编号，与 id 二选一`)
  const requestId = id.describe('随机号：重试用原号同文本；新活或追问换新号')
  const submitText = desktopOnly ? text.describe('普通文本，开头不能是 /') : text
  const workerSession = desktopOnly ? id.optional().describe('"new" 另开；回执 sessionId 接着问；省略发主对话') : id.optional()
  register('bridge_submit', desktopOnly
    ? '发任务，凭 id 用 bridge_wait 取结果；耗订阅额度，开官方余额可能扣费。'
      + 'parallel.enabled:true 可并行（上限 parallel.max，超额自动排队不丢、勿重发）；续问等前件结束（自动取消归档）。'
    : '提交一条任务；重试同一任务时复用 requestId。',
    strict({ requestId, text: submitText, sessionId: workerSession,
      ...(desktopOnly ? { cwd: z.string().optional().describe('完整路径；仅配 sessionId:"new" 且 parallel.folders:true') } : {}) }),
    args => ({ kind: 'submit', ...args } as Command))
  register('bridge_status', '查状态（activity/waiting）、sessionId 和 result；传 id 或 ids，批量过长标 resultOmitted:true 需单查。',
    strict({
      id: single, ids: many,
      trace: z.boolean().optional().describe('仅单 id：true 附时间线'),
    }), args => ({ kind: 'status', ...args } as Command), true)
  register('bridge_list', '本机所有 T3 对话共用任务表，只动自己派的。列任务（工作会话带 title，无答案，默认20最多100）：末笔 id 作 beforeId 翻更早；'
    + 'open:true 查未结（afterId 续页）；无任务号按 requestId 查，[] 只代表当前会话没有登记，换过会话或重新配对过勿重发。',
    strict({ limit, requestId: id.optional(), open: z.boolean().optional(), afterId: id.optional(), beforeId: id.optional() }),
    ({ open, ...args }) => ({ kind: 'list', ...args, ...(open ? { open } : {}) }))
  register('bridge_events', '读事件（无正文），after 填上次 seq；取结果用 bridge_wait。',
    strict({ id, after, limit }), args => ({ kind: 'events', ...args }))
  register('bridge_wait', `等任务结束取答案（单笔 job.result，多笔 done[].result），默认等 ${DEFAULT_WAIT / 1000} 秒。`
    + '单笔传 {id}（带 after 或 until:"event" 看进展）；多笔传 ids，默认 any、收齐用 all。未结束（单笔 job.state、多笔 running）或 WAIT_UNCONFIRMED 按原号续等，勿重发。'
    + READ_ONLY_KEY,
    strict({
      id: single,
      ids: ids.optional().describe(`1–${MAX_BATCH} 个编号，配 "all"/"any"，禁传 after`),
      after: after.describe('单笔看进展用，填上次 cursor'),
      timeoutMs: timeoutMs.describe(`0–${WAIT_MAX}ms；等结束默认 ${DEFAULT_WAIT}（防 60s 超时），看进展 ${HOST_WAIT_MAX}`),
      until: z.enum(['event', 'terminal', 'any', 'all']).optional().describe('单笔默认 terminal（进展用 event）；ids 默认 any、收齐 all'),
    }), args => ({ kind: 'wait', ...args } as McpWaitCommand))
  register('bridge_cancel', '取消任务（本机所有 T3 对话共用任务表，只动自己派的）；传 id 或 ids。排队即 cancelled，'
    + '运行中先 cancelling，同会话续发前 bridge_wait({id,until:"terminal"})。',
    strict({ id: single, ids: many }), args => ({ kind: 'cancel', ...args } as Command), true)
  const pick = z.string().min(1).max(32).refine(isValidPick, '只允许 auto、go、ollama 或已登记的新线路名（不允许 official）')
    .optional().describe('auto 或回执 subscriptionRoutes 订阅线路名（禁付费）')
  // Desktop bindings always refuse a named sessionId on bridge_route; keep it only on the non-desktop ACP surface.
  register('bridge_route', '查线路与额度（meters.*.eligible、subscriptionRoutes）。仅用户要求时传 pick 改'
    + (desktopOnly ? '主会话及并行工作会话（用户手改除外）。'
      : '线路；sessionId 可指定会话。'),
    strict({ pick, ...(desktopOnly ? {} : { sessionId: id.optional() }) }), args => ({ kind: 'route', ...args } as Command))
  register('bridge_pair', remembered ? '记住本机不用配对码，改授权去 DSH 面板。'
    : '用面板连接名配对，把六位码给用户在 DSH 确认（发任务勾选允许发送），勿代确认；确认后再调 bridge_connection，勿轮询。', strict({ alias }), args => ({ kind: 'pair', ...args }))
  register('bridge_connection', remembered ? '查连接、发送权限和并行配额。' : '查配对和发送权限；发码后等用户确认再查，勿轮询。',
    empty, () => ({ kind: 'connection' }))
  register('bridge_disconnect', (remembered
    ? '断开，保留本机授权，不会取消任务。重开 T3 会话可自动连接。'
    : '断开后需重新配对，已派任务可能继续运行。')
    + '取消用 bridge_cancel。仅用户要求或 diagnostics.next 要求时调。',
    empty, () => ({ kind: 'disconnect' }))
  register('bridge_health', '首次或出错先调，照 diagnostics.next 做。write:false/allowSend:false 只读（禁发单/取消/改线，不给答案和标题）。'
    + 'parallel:{enabled,max,running,queued,folders}，running 含等线路和正在停的。疑限流查 bridge_route。',
    empty, () => ({ kind: 'health' }))
  return server
}

/** Runs until the stdio transport closes and the owner's cleanup completes. */
export async function serveMcp(handle: Handle, onClose: () => void | Promise<void>, desktopOnly=false, desktop: DesktopTools = {}): Promise<void> {
  const transport = new StdioServerTransport()
  const closed = Promise.withResolvers<void>()
  serveStdio(() => createServer(handle,desktopOnly,desktop), { transport })
  // The SDK owns transport teardown; let its close callback run before the owner's cleanup.
  const sdkClose = transport.onclose
  transport.onclose = () => {
    try {
      sdkClose?.()
    } finally {
      closed.resolve()
    }
  }
  await closed.promise
  await onClose()
}
