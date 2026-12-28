/**
 * harness-bridge · 只读诊断报告
 *
 * `diagnosticReport({health, job, trace, route})` 把四份已经取得的只读回执投影成一份可直接 JSON 导出的诊断：
 * 版本、连接事实、任务关联号、阶段时间线（相对毫秒）、可识别的错误码，以及唯一的一条下一步。
 *
 * - 纯函数：不做 I/O、不读时钟、不取随机数、不改入参、不请求模型；同一输入恒得同一输出。本文件没有任何运行时
 *   import，只用可擦除的 TS 语法，`node scripts/doctor.mjs` 无需开关即可直接导入。
 * - 白名单：输出的每个字段都在这里重建——枚举值、经格式与敏感筛查的编号/版本/错误码/端点代号，以及本文件里的
 *   固定中文文案。输入中的自由文本（任务原文、答案、推理、提示、错误消息、配对码、连接名、会话 ID、路径、控制符）
 *   一律不复制，也不拼进文案；只读对象自有的数据属性，不触发 getter，不沿原型链。
 * - 缺失不估算：取不到的值为 null（列表为空），在 `missing`、`trace.missing` 中注明；不补 0，不由别的字段推算。
 *   形状合法但未通过敏感筛查的编号记入 `withheld`；认不出的错误码只计数（`unrecognizedErrors`），不回显。
 * - 一次只给一步：`next` 取最靠前的一条——待本人确认 > 连接 > 结果待核 > 宿主 > 失败 > 卡住 > 线路 >
 *   无法识别的错误 > 等槽 > 等响应 > 正常。结果不明或连接中断时只引导按原任务号核对，从不引导再次提交。
 *   连着且有发送许可，但会话忙、待核实或接不了新任务时，只替换末位的“正常”，不越过前面任何一条。
 *   文案全部是本文件里的固定中文，不为显示去请求模型，也不含写给模型的指令。
 *
 * 输入（每一项都可缺省，也可以是工具失败回执 `{error:{reason}}`，此时只取可识别的 reason）：
 * - health：bridge_health 回执。未配对时即连接状态（其中的 code 配对码、alias 连接名不输出）；已配对时为宿主健康
 *   （ready、write、canSendNow、sessionState、target、mode；已记住的连接另有 remembered），可带 router（启动回执）与
 *   diagnostics（健康结论 state、版本、Flash 执行能力、能力清单；其 next 文案不转录）。
 * - job：bridge_status 回执（runner.status）。result 正文、sessionId、activity.message 不输出。
 * - trace：JobTrace `{id,state,steps:[{phase,at}],error?,gap?}`，缺省时取 job.trace。只认 TRACE_PHASES 里的阶段，
 *   at 为毫秒；输出只给相对首个阶段的 offsetMs，不给绝对时刻。
 * - route：订阅视图用 lastUsed 报告最近派发；没有协议标记的旧客户端使用 active。
 */

export const DIAGNOSTIC_FORMAT = 'dsh-bridge.diagnostics/1'

/** 时间线只认这些阶段；其余阶段名丢弃并计入 trace.dropped。 */
export const TRACE_PHASES = Object.freeze([
  'queued', 'running', 'first-output', 'cancelling', 'completed', 'failed', 'uncertain', 'cancelled',
] as const)
export type TracePhase = typeof TRACE_PHASES[number]

const TASK_STATES = ['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'uncertain'] as const
export type DiagnosticTaskState = typeof TASK_STATES[number]
const ACTIVITY_KINDS = ['quiet', 'running', 'waiting', 'stalled', 'disconnected', 'overdue', 'terminal'] as const
const ACTIVITY_ACTIONS = ['none', 'report', 'reconcile'] as const
const TARGETS = ['desktop', 'acp'] as const
const MODES = ['subscription', 'simulation'] as const
const HOST_STATES = ['started', 'starting', 'inactive', 'not-confirmed'] as const
/** health.diagnostics.state（health-report）：经真实 RPC 或启动回执得出的连接结论。 */
const HEALTH_STATES = ['unavailable', 'unknown', 'loaded', 'unpaired', 'read-only', 'ready', 'disconnected', 'incompatible'] as const
/** 宿主随 canSendNow:false 给出的会话状态；只认影响判断的这几个，其余为 null。 */
const SESSION_STATES = ['busy', 'review-required', 'session-not-live', 'subscription-exhausted', 'subscription-not-configured', 'work-routes-restricted', 'smart-flash-outdated', 'bridge-outdated', 'region-unavailable'] as const
const WAITING_FOR_USER = ['approval', 'question', 'other'] as const
const PICKS = ['auto', 'go', 'ollama'] as const
const ROUTES = ['go', 'ollama'] as const
const DIAG_ROUTE_RE = /^(?=.*[a-z])[a-z0-9][a-z0-9-]{0,31}$/
const DIAG_SECRET_PREFIX = /^(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox|akia|eyj)[-_]/i
const MAX_ROUTE_METERS = 16
const MAX_ROUTE_CHARS = 32
function isDiagRoute(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_ROUTE_CHARS && DIAG_ROUTE_RE.test(v)
    && v !== 'auto' && v !== 'official' && !DIAG_SECRET_PREFIX.test(v)
}
const TERMINAL_PHASES: readonly TracePhase[] = ['completed', 'failed', 'cancelled', 'uncertain']
const FLASH_CAPABILITY = 'smart-flash.subscriptions'

/** 诊断把“卡住”拆开：等待人、等槽、等响应、连接丢失、结果待核；另有未连接、不可用、失败、正常与未知。 */
export type DiagnosticStage =
  | 'ok' | 'not-connected' | 'waiting-human' | 'waiting-slot' | 'waiting-response'
  | 'connection-lost' | 'result-unverified' | 'unavailable' | 'failed' | 'unknown'
/** 断点：T3↔Bridge 连接、DSH 宿主与执行能力、任务本身、订阅线路。 */
export type DiagnosticBreakpoint = 'connection' | 'host' | 'job' | 'route'
export type DiagnosticAction =
  | 'none' | 'wait' | 'confirm-pairing' | 'pair' | 'grant-send' | 'query-original' | 'reconcile' | 'check-dsh'
  | 'check-subscription' | 'retry-later' | 'fix-request' | 'restart-bridge' | 'check-version' | 'check-connection'
  | 'report'
export type DiagnosticSource = 'connection' | 'job' | 'trace' | 'route'

export type DiagnosticNext = {
  action: DiagnosticAction
  /** 这一步针对的、输入中出现过的可识别错误码；没有则为 null（不臆造错误码）。 */
  code: string | null
  /** 固定中文文案，不含任何输入内容。 */
  text: string
}

export type ConnectionFacts = {
  /** health.diagnostics.state：健康检查对连接的结论（其 next 文案不转录）。 */
  state: typeof HEALTH_STATES[number] | null
  target: typeof TARGETS[number] | null
  mode: typeof MODES[number] | null
  simulation: boolean | null
  paired: boolean | null
  /** 配对正等待本人确认（配对码本身从不输出）。 */
  pending: boolean | null
  ready: boolean | null
  /** 宿主的 write，或连接状态的 allowSend。 */
  canSend: boolean | null
  /** 绑定的会话此刻能否接新任务；旧宿主不报，为 null。 */
  canSendNow: boolean | null
  sessionState: typeof SESSION_STATES[number] | null
  /** 当前会话或其子智能体树在 DSH 桌面有待用户确认的阻塞弹窗；无弹窗或旧宿主不报。 */
  waitingForUser?: typeof WAITING_FOR_USER[number]
  availableLines?: number
  /** 存在待用户确认弹窗且宿主确认当前无前端窗口在线时为 true；有窗口或旧宿主不报。 */
  waitingNoClient?: true
  /** 待核实时主会话是否仍忙。旧宿主不报，不据此改变下一步。 */
  sessionBusy?: boolean
  /** DSH 当前是否有对话或桥接任务在进行/排队（升级或关闭 DSH 前参考）。旧宿主不报。 */
  dshBusy?: boolean
  /** 已记住的连接：会话没打开时，发新任务会按需打开。 */
  remembered: boolean | null
  /** 独立执行进程是否连着（仅 acp 目标报告）。 */
  connected: boolean | null
  /** router.host：本机启动回执给出的宿主状态。 */
  host: typeof HOST_STATES[number] | null
  panelSeen: boolean | null
  requestSeen: boolean | null
  flashAvailable: boolean | null
  capabilities: { id: string; available: boolean; version: string | null }[] | null
  error: string | null
}

export type JobFacts = {
  id: string | null
  requestId: string | null
  state: DiagnosticTaskState | null
  reviewed?: true
  activity: { kind: typeof ACTIVITY_KINDS[number]; action: typeof ACTIVITY_ACTIONS[number] } | null
  simulation: boolean | null
  /** 已登记的事件数（最后一条事件的 seq）。 */
  lastSeq: number | null
  /** 终态任务从登记到结束的毫秒数（updatedAt − startedAt）；未结束或时间缺失时为 null。 */
  durationMs: number | null
  error: string | null
  /** 活动任务所在会话（含独立工作会话及其子智能体树）正等待用户在 DSH 确认；无弹窗或旧宿主不报。 */
  waitingForUser?: typeof WAITING_FOR_USER[number]
  /** 活动任务在等待用户确认且宿主确认当前无前端窗口在线时为 true；有窗口或旧宿主不报。 */
  waitingNoClient?: true
}

export type TraceSegments = {
  /** queued → running：排队。 */
  queueMs: number | null
  /** running → first-output：首个有效输出。 */
  firstOutputMs: number | null
  /** first-output → 终态：收尾。 */
  finishMs: number | null
  /** cancelling → 终态：取消确认。 */
  cancelMs: number | null
  /** queued → 终态：总计。 */
  totalMs: number | null
}

export type TraceFacts = {
  endpoint?: string | null
  id: string | null
  state: DiagnosticTaskState | null
  /** 按时间排序的已知阶段，offsetMs 相对首个阶段。 */
  steps: { phase: TracePhase; offsetMs: number }[]
  segments: TraceSegments
  /** 按当前状态应当出现、却没有记录的阶段。 */
  missing: TracePhase[]
  /** 丢弃的条目数：未知阶段名、格式不对或时间无效。 */
  dropped: number
  /** 时间线不完整：输入标明缺口、条目损坏、被截断、为空，或缺少应有的阶段。 */
  gap: boolean
  error: string | null
}

export type RouteFacts = {
  workRoutesRestricted?: true
  simulation: boolean | null
  pick: typeof PICKS[number] | null
  /** 最近派发的端点代号，不代表在途。 */
  lastEndpoint: string | null
  meters: {
    route: typeof ROUTES[number]
    eligible: boolean
    reason: string | null
    windows: { key: string; percent: number; status: string | null }[]
  }[]
}

export type DiagnosticReport = {
  format: typeof DIAGNOSTIC_FORMAT
  versions: { bridge: string | null; flash: string | null }
  /** 任一部分报告为模拟即为 true；都报告为真实才为 false；都没报告为 null。 */
  simulation: boolean | null
  stage: DiagnosticStage
  breakpoint: DiagnosticBreakpoint | null
  next: DiagnosticNext
  connection: ConnectionFacts | null
  job: JobFacts | null
  trace: TraceFacts | null
  route: RouteFacts | null
  errors: { source: DiagnosticSource; code: string }[]
  unrecognizedErrors: number
  /** 没有提供的输入（health、job、trace、route）与取不到的版本。 */
  missing: string[]
  /** 有值但未通过敏感筛查、因而没有导出的字段。 */
  withheld: string[]
  anomalies: string[]
}

// ———————————————————————————— 文案 ————————————————————————————

type CodeRow = readonly [code: string, stage: DiagnosticStage, breakpoint: DiagnosticBreakpoint | null, action: DiagnosticAction, text: string]

/** 命令回执、连接状态与任务记录中的错误码。每个码只给一条恢复操作。 */
const COMMAND_ROWS: readonly CodeRow[] = [
  // 配对与连接
  ['PAIR_REQUIRED', 'not-connected', 'connection', 'pair', '尚未配对。请从 DSH「桥接」面板复制完整连接名发起配对，由本人在 DSH 确认。'],
  ['UNPAIRED', 'not-connected', 'connection', 'pair', '连接未配对或已更换。请用户从 DSH「桥接」面板复制完整连接名，再重新发起配对。'],
  ['PAIR_EXPIRED', 'connection-lost', 'connection', 'pair', '配对已过期。请本人重新配对；连上后先按原任务号查询，不要重发。'],
  ['STALE_PAIR', 'not-connected', 'connection', 'pair', '配对请求已变化或失效，没有作任何确认。请重新发起配对。'],
  ['ALREADY_PAIRING_OR_PAIRED', 'waiting-human', 'connection', 'check-connection', '已有连接或待确认的配对。请先查看当前连接状态；换会话前先断开。'],
  ['LINK_FAILED', 'not-connected', 'connection', 'pair', '配对没有完成。请重新发起配对，由本人在 DSH 确认。'],
  ['LINK_LOST', 'connection-lost', 'connection', 'pair', '连接已丢失。请重新配对；连上后先按原任务号查询，不要重发。'],
  ['LINK_UNAVAILABLE', 'unavailable', 'host', 'check-dsh', '连不上 DSH，本机授权仍在。请用户打开 DSH Desktop，会自动接上，不用重新配对；已有任务按原号查询，不要重发。'],
  ['WAIT_UNCONFIRMED', 'result-unverified', 'connection', 'query-original', '等待超时，任务状态尚未确认。请按原任务号继续用 bridge_wait 查询，不要重发任务。'],
  ['UNVERIFIED_DESKTOP', 'not-connected', 'connection', 'pair', '无法确认对端是本机 DSH，连接已放弃。请用户从 DSH「桥接」面板重新复制连接名，再配对。'],
  ['UNEXPECTED_PEER', 'unavailable', 'host', 'check-version', '对端模式不符（模拟版与真实订阅版混用）。请用户确认安装的是正确版本的 Bridge。'],
  ['E_LINK_CLOSED', 'connection-lost', 'connection', 'pair', '本地连接已断开。请重新配对；连上后先按原任务号查询，不要重发。'],
  ['E_LINK_DISCONNECTED', 'connection-lost', 'connection', 'pair', '本地连接已断开。请重新配对；连上后先按原任务号查询，不要重发。'],
  ['E_LINK_REVOKED', 'connection-lost', 'connection', 'pair', '授权已被撤回。请本人重新配对；连上后先按原任务号查询，不要重发。'],
  ['E_LINK_REJECTED', 'not-connected', 'connection', 'pair', '本人拒绝或没有及时确认配对。需要时请重新发起配对。'],
  ['E_LINK_CANCELLED', 'not-connected', 'connection', 'pair', '配对已取消。需要时请重新发起配对。'],
  ['E_LINK_NAME', 'not-connected', 'connection', 'pair', '连接名格式不对。请用户从 DSH「桥接」面板复制完整连接名。'],
  ['E_LINK_UNAVAILABLE', 'unavailable', 'host', 'check-dsh', '找不到可连接的 DSH 桥接。请确认 DSH 已打开，且该会话已启用桥接。'],
  ['E_LINK_IN_USE', 'unavailable', 'host', 'check-dsh', '连接名已被其他进程占用。请用户在 DSH「桥接」面板重新启用桥接。'],
  ['E_LINK_PROTOCOL', 'unavailable', 'connection', 'check-version', '连接握手或协议校验失败。请确认两端是同一版本的 Bridge，再重新配对。'],
  ['E_LINK_TIMEOUT', 'result-unverified', 'connection', 'query-original', '连接没有按时回复，这次请求的结果不明。请按原任务号查询状态，不要换请求号重发。'],
  ['E_LINK_BUSY', 'waiting-slot', 'connection', 'retry-later', '本连接的请求位已满。请等进行中的等待结束后再查询，不要为此换号重发。'],
  ['JOURNAL_BUSY', 'waiting-slot', 'job', 'retry-later', '任务记录正忙，本次操作未登记。请先按原号核对，不要换号重发。'],
  ['JOURNAL_UNAVAILABLE', 'failed', 'job', 'check-dsh', '任务记录写不进去，这个任务没有发出。请用户检查磁盘空间和权限，再作为新任务提交。'],
  ['E_LINK_FRAME', 'failed', 'connection', 'fix-request', '请求或回复超过大小限制。请缩短任务文本，或减少一次查询的任务数。'],
  ['E_LINK_REMOTE', 'unknown', 'connection', 'report', '对端处理请求时出错，原因无法识别。请导出本报告供排查；结果不明时不要重发。'],
  ['E_LINK_OPTIONS', 'unknown', 'connection', 'report', '本地连接参数无效。请导出本报告供排查。'],
  // 许可
  ['READ_ONLY', 'waiting-human', 'connection', 'grant-send', '此连接只能查看状态。需要发送时，请本人重新配对并允许发送。'],
  ['NOT_AUTHORIZED', 'result-unverified', 'connection', 'reconcile', '发送许可在执行前失效，任务按结果不明处理。请用户先在 DSH 核对并确认停止，不要重发。'],
  ['ACTION_NOT_ALLOWED', 'failed', 'job', 'fix-request', 'DSH 只收普通文本，开头不能是 /，任务没有发出。请改成普通文字再交。'],
  // 请求本身
  ['SESSION_REFERENCE_NOT_ALLOWED', 'failed', 'job', 'fix-request', '任务里不能带 DSH 会话引用，本次未提交。请删除引用，保留原会话设置再提交。'],
  ['PLUGIN_REFERENCE_NOT_ALLOWED', 'failed', 'job', 'fix-request', '任务里不能带 DSH 插件引用，本次未提交。请删除引用，保留原会话设置再提交。'],
  ['BAD_COMMAND', 'failed', 'job', 'fix-request', '命令格式不正确。请按工具说明的字段调用。'],
  ['BOUND_SESSION_ONLY', 'failed', 'job', 'fix-request', '这个会话不归这条连接用，任务没有发出。请核对 sessionId，或用 sessionId:"new" 另开。不要只去掉它：那会发进用户的主对话。'],
  ['UNKNOWN_SESSION', 'failed', 'job', 'fix-request', '该会话不属于当前桥接或已关闭。请改用任务所在的会话，或不指定会话。'],
  ['UNKNOWN_JOB', 'failed', 'job', 'check-connection', '该任务不属于当前连接或会话，或任务号有误。请核对连接名与原任务号。'],
  ['SESSION_MISMATCH', 'failed', 'job', 'check-connection', '会话不一致，本次结果没有采用。请按原任务号核对任务所在的会话。'],
  ['INVALID_ROUTE', 'failed', 'route', 'fix-request', '指定的线路无效。请选择 auto 或已登记的订阅线路（不支持 official）。'],
  ['LOCAL_CONTROL_ONLY', 'failed', 'job', 'fix-request', '该操作只能在本机完成，不能经远程连接调用。'],
  ['TRACE_SINGLE_ONLY', 'failed', 'job', 'fix-request', '时间线只能按单个任务号查询。'],
  ['conflict', 'failed', 'job', 'fix-request', '该请求号已登记了不同的输入。请核对原任务；只有新的委托才使用新请求号。'],
  ['REQUEST_USED_ELSEWHERE', 'failed', 'job', 'check-dsh', '该请求号已在本机另一会话用过，本次未提交。请到原会话核对结果，不要重提；新任务请换新号。'],
  ['TOO_MANY_SUBSCRIBERS', 'waiting-slot', 'job', 'retry-later', '同一任务的等待过多。请结束多余的等待，改为按原任务号查询。'],
  ['TOO_MANY_WAITS', 'waiting-slot', 'connection', 'retry-later', '这条连接已有多个长等待。请按原任务号查询状态或事件，不要重发。'],
  ['WAIT_ANY_ONLY', 'failed', 'job', 'fix-request', '批量等待不能指定事件序号，只支持按批等待。请按工具说明传参。'],
  ['ID_OR_IDS', 'failed', 'job', 'fix-request', '请只传单个任务编号或编号列表其中之一，不要同时传或都留空。'],
  ['BATCH_SIZE', 'failed', 'job', 'fix-request', '批量编号数量超出范围。请分批调用，单笔直接传单个编号。'],
  ['BATCH_BAD_ID', 'failed', 'job', 'fix-request', '批量列表中存在无效任务编号。请使用原回执返回的任务号再查。'],
  ['BATCH_DUPLICATE', 'failed', 'job', 'fix-request', '批量列表中有重复任务编号。去掉重复项后再试。'],
  ['ITEM_FAILED', 'failed', 'job', 'query-original', '这一项未能确认结果，其余项不受影响。请先按原任务号查询，不要换号重发。'],
  ['ACTIVE_JOBS', 'waiting-slot', 'job', 'wait', '独立通道仍有在途任务。请等它们结束后再切换目标。'],
  // 宿主与执行能力
  ['SESSION_NOT_READY', 'unavailable', 'host', 'check-dsh', '当前 DSH 会话暂不能使用桥接（未在运行，或不是普通根会话）。请在 DSH 打开该会话后再查。'],
  ['NOT_ENABLED', 'unavailable', 'host', 'check-dsh', '该会话尚未启用桥接。请用户在 DSH「桥接」面板启用。'],
  ['CLOSED', 'unavailable', 'host', 'wait', '桥接正在关闭。请用户稍后在 DSH 刷新状态。'],
  ['BRIDGE_CLOSING', 'unavailable', 'host', 'wait', '桥接正在关闭。请用户稍后在 DSH 刷新状态；结果不明时不要重发。'],
  ['BRIDGE_STOPPED', 'unavailable', 'host', 'restart-bridge', 'Bridge 已停止，本次没有提交。请用户重新启动 Bridge，之后先按原任务号查询。'],
  ['SUBSCRIPTION_UNAVAILABLE', 'unavailable', 'host', 'check-dsh', 'Smart Flash 订阅服务不可用。请用户在 DSH 确认 Smart Flash 插件已启用。'],
  ['SUBSCRIPTION_RELOADED', 'failed', 'host', 'check-dsh', 'Smart Flash 已重载。请用户在 DSH 按原任务号核对已执行的部分，不要重发。'],
  ['BRIDGE_UNLOADED', 'result-unverified', 'host', 'reconcile', '桥接在执行期间卸载，结果待核实。请用户重新启用后在 DSH 按原任务号核对结果，不要重发。'],
  ['PERMISSION_BYPASS', 'failed', 'job', 'check-dsh', '会话处于完全权限；前面的步骤可能已经执行，请用户先到 DSH 切回「仅可查看」或「工作区内修改」，不要直接重提。'],
  ['PERMISSION_UNVERIFIED', 'failed', 'job', 'check-dsh', '无法确认会话权限；前面的步骤可能已经执行，请用户先到 DSH 核对「仅可查看」或「工作区内修改」，不要直接重提。'],
  ['BILLING_UNVERIFIED', 'failed', 'job', 'check-subscription', '无法确认执行端的计费方式，任务没有发出。请用户在 ACP 宿主确认使用本地或订阅模式。'],
  ['EFFORT_NOT_SUPPORTED', 'failed', 'job', 'check-dsh', '当前模型不支持指定推理强度；前面的步骤可能已经执行，请用户先到 DSH 核对，不要直接重提。'],
  ['ROUTE_CHANGED', 'failed', 'job', 'check-dsh', '执行期间线路改变。请用户在 DSH 按原任务号核对已执行的部分，不要重发。'],
  ['SESSION_CLOSED', 'failed', 'job', 'check-dsh', '会话已关闭或删除。请用户到 DSH 核对结果，不要直接重提。'],
  ['DESKTOP_AGENT_ROUTE_BLOCKED', 'failed', 'job', 'check-dsh', '该线路不属于已授权订阅；前面的步骤可能已经执行，请用户先到 DSH 核对，不要直接重提。'],
  ['TURN_NOT_ENTERED', 'failed', 'job', 'check-dsh', '宿主未进入本回合。请用户在 DSH 确认原会话状态。'],
  ['SUBSCRIPTION_EXHAUSTED', 'failed', 'job', 'check-subscription', '订阅额度已用尽；前面的步骤可能已经执行，请用户先到 DSH 核对，不要直接重提。'],
  ['MODE_NARROWED', 'result-unverified', 'job', 'reconcile', '用户中途调低了会话权限，这笔任务和它派出的子代理已停下，结果待核实。请用户在 DSH 按原任务号核对已执行的部分，不要重发。'],
  ['SUBSCRIPTION_ONLY', 'failed', 'job', 'check-subscription', '当前线路不能用于这笔任务。不要直接重提；请用户先在 DSH 核对已执行的部分，再到 Smart Flash 选用订阅线路。'],
  ['SUBSCRIPTION_NOT_CONFIGURED', 'failed', 'job', 'check-subscription', '还没接入订阅账号，任务没有发出。请用户先到 DSH「设置 → 模型」添加订阅账号。'],
  ['WORK_ROUTES_RESTRICTED', 'failed', 'job', 'check-subscription', '当前工作线路过滤未放行任何订阅线路，请用户在 DSH 检查工作线路设置。'],
  ['SMART_FLASH_OUTDATED', 'failed', 'job', 'check-version', '桥暂不派单：请用户把 Smart Flash 升级到 0.6.13 或更新；已是新版就重开 DSH。前面的步骤可能已执行，请用户先到 DSH 核对，不要重发。'],
  ['SMART_FLASH_LIVE_NO_ROUTE', 'failed', 'job', 'check-subscription', '没有可用的订阅线路；前面的步骤可能已经执行，请用户先到 DSH 核对，不要直接重提。'],
  ['OWNER_JOINED', 'failed', 'job', 'check-dsh', '已执行，用户在中途加了话，后面的回答不转给 T3，请用户到 DSH 对话里看，不要自动重发。工作会话从此归用户，新任务用 sessionId:"new" 另开。'],
  ['EMPTY_ANSWER', 'failed', 'job', 'check-dsh', '已执行，但没有给出正文。请用户先到 DSH 对话里核对回答，不要直接重提。'],
  ['WORKER_UNAVAILABLE', 'failed', 'job', 'retry-later', 'DSH 未能创建工作会话，任务没有发出。不要往主会话补发需要上文的活；另开工作会话、把上文写进正文，换新请求号再交。'],
  ['REMOTE_EXEC_HOST_UNSUPPORTED', 'failed', 'job', 'check-dsh', 'DSH 会话已切到远程主机，已拦下本地工作会话派单。请用户在 DSH 核对目标机器和已执行的步骤，不要自动重发。'],
  ['PARALLEL_OFF', 'failed', 'job', 'fix-request', '现在不能另开会话，任务没有发出。带 cwd 或接着旧会话问的，请用户在面板打开「T3 可以同时派多笔」；其他任务可去掉 sessionId 发到主会话。'],
  ['FOLDERS_OFF', 'failed', 'job', 'fix-request', '用户没有打开（或刚关掉）「T3 可以自己选文件夹」，这笔没有继续。请用户在桥接面板的「连接与授权」里打开。不要自己去掉 cwd：那样会在主会话的文件夹里动手。'],
  ['FOLDER_NOT_FOUND', 'failed', 'job', 'fix-request', '指定的文件夹不存在或打不开，任务没有发出。请核对完整路径，换新请求号再交。'],
  ['FOLDER_NOT_ALLOWED', 'failed', 'job', 'fix-request', '这个文件夹不能指定（整个硬盘、整个用户文件夹、放设置的文件夹、DSH 或系统文件夹、网络位置），任务没有发出。请换成具体的项目文件夹，换新请求号再交。'],
  ['CWD_NEW_ONLY', 'failed', 'job', 'fix-request', '指定文件夹只能配合新工作会话使用，任务没有发出。已有会话固定在原文件夹中。'],
  ['CWD_INVALID', 'failed', 'job', 'fix-request', '指定的文件夹路径格式无效，任务没有发出。请提供不含控制字符的完整文件夹路径。'],
  ['TEXT_TOO_LONG', 'failed', 'job', 'fix-request', '任务文本超过长度上限，本次未提交。请精简文本或拆成多个任务再提交。'],
  ['BUSY', 'waiting-slot', 'job', 'wait', '当前会话正忙，请求没有发出。请等当前对话空闲后再提交。'],
  ['DEVICE_DETACHED', 'connection-lost', 'connection', 'check-connection', '这个对话主动断开过。请重开 T3 对话，连上后先按原任务号核对，不要重发。'],
  ['SESSION_NOT_LIVE', 'unavailable', 'host', 'check-dsh', '目标会话未在运行。请用户在 DSH 打开该会话后再试。'],
  ['NOT_ROOT_SESSION', 'failed', 'job', 'fix-request', '桥接仅支持普通根会话（子代理会话不可用）。请用户切换回根会话后再试。'],
  ['NOT_ORDINARY_SESSION', 'failed', 'job', 'fix-request', '当前会话类型不支持桥接。请用户切换回普通根会话后再试。'],
  ['NOT_SIMULATION_ROUTE', 'unavailable', 'route', 'check-dsh', '当前模型不在桥接许可范围内。请用户在 DSH 模型菜单选择允许的模型后再试。'],
  ['SIMULATION_UNVERIFIED', 'unavailable', 'host', 'check-dsh', '未能核实当前模型线路。请用户在 DSH 确认对应插件已加载后再试。'],
  ['SECURITY_DISABLED', 'unavailable', 'host', 'check-dsh', '宿主缺少桥接所需的安全接口。请用户检查 DSH 版本与插件状态。'],
  ['DISCARDED_BY_HOST', 'failed', 'job', 'check-dsh', '请求在进入执行前被宿主丢弃，没有发出。请确认会话状态后再试。'],
  ['CONTROL_NOT_ACCEPTED', 'failed', 'job', 'fix-request', '桥接不接受斜杠控制指令。请改用普通文本提交。'],
  ['INVALID_REQUEST', 'failed', 'job', 'fix-request', '请求内容不符合格式要求（仅支持长度上限内的纯文本）。请修正后再提交。'],
  ['WITHDRAW_FAILED', 'result-unverified', 'job', 'reconcile', '未能确认撤回排队消息，结果待核实。请用户先在 DSH 当前会话核对，不要重发。'],
  // 上游订阅公开错误码（固定白名单，不含原文）
  ['HTTP_401', 'failed', 'route', 'check-subscription', '该线路的密钥无效或已失效（HTTP 401），已暂停。不要自动重发；请用户到 DSH 设置检查密钥并点 ↻ 刷新。'],
  ['HTTP_402', 'failed', 'route', 'check-subscription', '该线路需要付款或余额不足（HTTP 402），已暂停。不要自动重发；请用户在服务商充值，或在 DSH 切换其他可用订阅线路。'],
  ['HTTP_403', 'failed', 'route', 'check-subscription', '该线路账户没有权限（HTTP 403），已暂停。不要自动重发；请用户在 DSH 检查账户权限或切换其他可用订阅线路。'],
  ['REGION_UNAVAILABLE', 'failed', 'route', 'check-subscription', '当前地区或网络不可用，已暂停该线路。不要自动重发；请用户检查网络或代理地区设置，或在 DSH 切换其他可用订阅线路。'],
  ['HTTP_404', 'failed', 'route', 'check-subscription', '该线路未找到对应模型（HTTP 404），已暂停。不要自动重发；请用户到 DSH「设置 → 模型」核对模型名并点 ↻ 刷新恢复。'],
  ['HTTP_429', 'failed', 'route', 'retry-later', '上游线路触发限流（HTTP 429），已进入冷却。不要自动重发；请用户等冷却结束，先在 DSH 核对已有步骤，再决定是否重新发起。'],
  ['RATE_LIMITED', 'failed', 'route', 'retry-later', '上游线路触发限流，已进入冷却。不要自动重发；请用户等冷却结束，先在 DSH 核对已有步骤，再决定是否重新发起。'],
  ['QUOTA_EXCEEDED', 'failed', 'route', 'check-subscription', '上游订阅额度已用尽。不要重发；请用户先在 DSH 核对已有步骤，再等额度重置，或切换其他订阅线路。'],
  ['HTTP_408', 'result-unverified', 'route', 'reconcile', '上游响应超时（HTTP 408），结果未知。请用户先在 DSH 核对是否已有输出，不要重发。'],
  ['HTTP_504', 'result-unverified', 'route', 'reconcile', '上游网关超时（HTTP 504），结果未知。请用户先在 DSH 核对是否已有输出，不要重发。'],
  ['UPSTREAM_TIMEOUT', 'result-unverified', 'route', 'reconcile', '上游响应超时，结果未知。请用户先在 DSH 核对是否已有输出，不要重发。'],
  ['HTTP_500', 'failed', 'route', 'retry-later', '上游服务内部异常（HTTP 500）。请用户先在 DSH 核对已有步骤，不要自动重发。'],
  ['HTTP_502', 'failed', 'route', 'retry-later', '上游网关异常（HTTP 502）。请用户先在 DSH 核对已有步骤，不要自动重发。'],
  ['HTTP_503', 'failed', 'route', 'retry-later', '上游服务暂时不可用（HTTP 503）。请用户先在 DSH 核对已有步骤，不要自动重发。'],
  ['UPSTREAM_UNAVAILABLE', 'failed', 'route', 'retry-later', '上游服务暂时不可用。请用户先在 DSH 核对已有步骤，不要自动重发。'],
  ['CONTEXT_WINDOW_EXCEEDED', 'failed', 'job', 'fix-request', '输入超过模型上下文长度上限。请精简任务文本或新开会话后再提交。'],
  ['CONTEXT_TOO_LONG', 'failed', 'job', 'fix-request', '输入超过模型上下文长度上限。请精简任务文本或新开会话后再提交。'],
  ['STREAM_CLOSED', 'result-unverified', 'route', 'reconcile', '上游连接在确认结束前断开，结果未知。请用户先在 DSH 核对是否已有输出，不要重发。'],
  ['WORKER_DISCONNECTED', 'unavailable', 'host', 'restart-bridge', '执行进程已断开，本任务没有发出。请用户重启 Bridge 后再提交。'],
  ['ACP_HANDSHAKE_FAILED', 'unavailable', 'host', 'restart-bridge', '执行进程握手失败，本任务没有发出。请用户检查本地运行环境后重启 Bridge。'],
  ['BRIDGE_START_FAILED', 'unavailable', 'host', 'report', 'Bridge 启动失败。请导出本报告，检查安装与运行环境。'],
  // 线路
  ['ROUTE_UNAVAILABLE', 'unavailable', 'route', 'wait', '线路信息暂时读不到。请先按原任务号查看任务本身，稍后再查线路，不要因此重发任务。'],
  ['ROUTE_REFUSED', 'unavailable', 'route', 'check-dsh', '线路请求被拒绝。请确认会话空闲、线路选择有效。'],
  ['LIVE_VIEW_INVALID', 'unavailable', 'route', 'check-dsh', '订阅视图无效，读不到线路。请用户在 DSH 查看 Smart Flash 状态。'],
  // 任务记录（runner 写入的 error）
  ['TURN_FAILED', 'failed', 'job', 'check-dsh', '本回合在执行中失败，已发出的内容不会重放。不要自动重发；请用户在 DSH 查看失败原因，再决定是否重新发起。'],
  ['TURN_REFUSED', 'failed', 'job', 'check-dsh', '执行端拒绝了本次请求（没有发出，或在发出前被拦下）。请用户在 DSH 核对该会话的模型与线路设置。'],
  ['BACKEND_ERROR', 'failed', 'job', 'check-dsh', '执行端出错。请用户在 DSH 查看会话状态；结果不明时不要重发。'],
  ['QUEUE_FULL', 'waiting-slot', 'job', 'retry-later', '队列已满，本任务未登记（不占请求号）。等现有任务结束后，用原请求号和相同文本再交。'],
  ['SESSION_BUSY', 'waiting-slot', 'job', 'retry-later', '等会话空闲超过了时限，没有发出。要继续，请换一个新的请求号再交。'],
  ['SESSION_MUST_RECONCILE', 'result-unverified', 'job', 'reconcile', '该会话上一个任务的结果不明。请用户先在 DSH 核实并确认停止，不要重发。'],
  ['NO_PUBLIC_RESULT', 'result-unverified', 'job', 'reconcile', '任务结束，但没有可公开的结果。请用户在 DSH 会话中核对回答，不要重发。'],
  ['NO_CONFIRMED_ANSWER', 'result-unverified', 'job', 'reconcile', '执行端没有给出确认的回答，结果不明。请用户在 DSH 核对，不要重发。'],
  ['CANCEL_NOT_CONFIRMED', 'result-unverified', 'job', 'reconcile', '取消没有得到执行端确认，任务可能仍在运行。请用户在 DSH 核对并确认停止，不要重发。'],
  ['TIMEOUT_UNCONFIRMED', 'result-unverified', 'job', 'reconcile', '任务超时，停止也没有得到确认。请用户在 DSH 核对实际状态，不要重发。'],
  ['PREVIOUS_OWNER_LOST', 'result-unverified', 'job', 'reconcile', 'Bridge 重启前任务仍在进行，结果不明。请用户在 DSH 核对，不要重发。'],
  ['BRIDGE_CLOSED', 'result-unverified', 'job', 'reconcile', 'Bridge 关闭时任务仍在执行，结果不明。请用户在 DSH 核对，不要重发。'],
  ['DISCONNECTED', 'result-unverified', 'job', 'reconcile', '连接断开时任务仍在执行，结果不明。请用户在 DSH 核对，不要重发。'],
  ['PAIR_REVOKED', 'result-unverified', 'job', 'reconcile', '授权撤回时任务仍在执行，结果不明。请用户在 DSH 核对，不要重发。'],
  ['ACP_DISCONNECTED', 'result-unverified', 'job', 'reconcile', '执行进程退出时任务仍在执行，结果不明。请核对实际结果，不要重发。'],
  ['ACP_STOP_UNCONFIRMED', 'result-unverified', 'job', 'reconcile', '执行进程没有确认停止。请核对实际结果，不要重发。'],
  ['TIMEOUT', 'failed', 'job', 'check-dsh', '任务超时，已确认停止。不要自动重发；如仍需要，请用户先在 DSH 查看已执行的部分，再决定是否重新发起。'],
  ['NOT_SENT', 'ok', 'job', 'none', '任务在发出前已取消，没有执行。原请求号只能查回这张回执。如仍需要，请用新请求号提交。'],
  ['STALE_REVIEW', 'failed', 'job', 'check-dsh', '连接状态已变化，本次未解除任何暂停。请刷新列表核对后再操作。'],
  ['INSUFFICIENT_CREDITS', 'unavailable', 'route', 'check-subscription', '该线路订阅额度已用完。请用户等额度恢复，或在 DSH 换用其他可用线路。'],
  ['QUOTA_LOW', 'unavailable', 'route', 'check-subscription', '该线路订阅额度已用完。请用户等额度恢复，或在 DSH 换用其他可用线路。'],
]

const METER_AUTH = '该线路密钥无效或已失效，已暂停。请用户到 DSH「设置 → 模型」检查密钥并点 ↻ 刷新。'
const METER_BALANCE = '该线路需要付款或余额不足，已暂停。请用户在服务商充值，或在 DSH 换用其他可用线路。'
const METER_FORBIDDEN = '该线路账户没有权限，已暂停。请用户在 DSH 检查账户权限或换用其他可用线路。'
const METER_REGION = '该线路当前地区不可用，已暂停。请用户检查网络或代理地区设置，或在 DSH 换用其他可用线路。'
const METER_MODEL = '该线路未找到对应模型，已暂停。请用户到 DSH「设置 → 模型」核对模型名并点 ↻ 刷新恢复。'
const METER_FAULT = '该线路上游暂时故障。请稍后再查，或请用户在 DSH 换用其他可用线路。'
const METER_PROTECTION = '该线路已到保护线，暂不继续派单。请用户等额度窗口恢复，或在 DSH 换用其他可用线路。'
const METER_EXHAUSTED = '该线路订阅额度已用完。请用户等额度窗口恢复，或在 DSH 换用其他可用线路。'
const METER_NOT_CONF = '该线路尚未配置供应商或凭据。请用户在 DSH 的 Smart Flash 设置中核对。'
const METER_RATE = '该线路触发限流（429），正在冷却中。请稍后再试。'
const METER_TIMEOUT = '用量查询超时，暂按不可用处理。请稍后再查。'

/** 订阅线路不可用的原因（LiveMeter.reason）。 */
const METER_ROWS: readonly CodeRow[] = [
  ['NOT_CONFIGURED', 'unavailable', 'route', 'check-subscription', '该线路尚未配置订阅凭据。请在 DSH 的 Smart Flash 设置中配置。'],
  ['PROVIDER_NOT_CONFIGURED', 'unavailable', 'route', 'check-subscription', METER_NOT_CONF],
  ['PROVIDER_REMOVED', 'unavailable', 'route', 'check-subscription', METER_NOT_CONF],
  ['METER_UNAVAILABLE', 'unavailable', 'route', 'wait', '该线路的用量暂时读不到，暂按不可用处理。请稍后再查。'],
  ['UNSUPPORTED_QUOTA_KIND', 'unavailable', 'route', 'wait', '该线路的用量暂时读不到，暂按不可用处理。请稍后再查。'],
  ['INCLUDED_USAGE_UNKNOWN', 'unavailable', 'route', 'check-subscription', '该线路的内含额度未知，暂按不可用处理。请在 DSH 核对订阅用量。'],
  ['PROTECTION_LINE', 'unavailable', 'route', 'wait', METER_PROTECTION],
  ['AT_PROTECTION_LINE', 'unavailable', 'route', 'wait', METER_PROTECTION],
  ['INSUFFICIENT_INCLUDED_ALLOWANCE', 'unavailable', 'route', 'check-subscription', '该线路的内含额度不足。请用户等额度窗口恢复，或在 DSH 换用其他可用线路。'],
  ['SUBSCRIPTION_EXHAUSTED', 'unavailable', 'route', 'check-subscription', METER_EXHAUSTED],
  ['QUOTA_EXCEEDED', 'unavailable', 'route', 'check-subscription', METER_EXHAUSTED],
  ['INSUFFICIENT_CREDITS', 'unavailable', 'route', 'check-subscription', METER_EXHAUSTED],
  ['QUOTA_LOW', 'unavailable', 'route', 'check-subscription', METER_EXHAUSTED],
  ['FLASH_1214_NOT_CONFIRMED', 'unavailable', 'route', 'check-subscription', '尚未确认 Flash 1214 快照。请在 DSH 核对该线路的模型配置。'],
  ['MODEL_NOT_CONFIGURED', 'unavailable', 'route', 'check-subscription', '供应商没有配置该模型。请在 DSH 的接入设置中核对。'],
  ['PROVIDER_CHANGED', 'unavailable', 'route', 'check-subscription', '供应商配置已变化。请在 DSH 重新核对接入设置。'],
  ['INVALID_PROVIDER_BINDING', 'unavailable', 'route', 'check-subscription', '供应商配置无效。请在 DSH 的接入设置中修正。'],
  ['UNAPPROVED_PROVIDER_TARGET', 'unavailable', 'route', 'check-subscription', '供应商地址不在允许范围内，已拒绝使用。请在 DSH 核对接入设置。'],
  ['PAYG_NOT_APPROVED', 'unavailable', 'route', 'check-subscription', '这条付费线路未启用。请用户在 DSH 选用订阅线路。'],
  ['INSUFFICIENT_BALANCE', 'unavailable', 'route', 'check-subscription', '该线路余额不足，已暂停。请用户在服务商充值，或在 DSH 换用其他可用线路。'],
  ['PAYMENT_REQUIRED', 'unavailable', 'route', 'check-subscription', '该线路需要付款或余额不足（402），已暂停。请用户在服务商充值，或在 DSH 换用其他可用线路。'],
  ['HTTP_401', 'unavailable', 'route', 'check-subscription', METER_AUTH],
  ['SERVICE_HTTP_401', 'unavailable', 'route', 'check-subscription', METER_AUTH],
  ['UNAUTHORIZED', 'unavailable', 'route', 'check-subscription', METER_AUTH],
  ['INVALID_API_KEY', 'unavailable', 'route', 'check-subscription', METER_AUTH],
  ['INVALID_CREDENTIAL', 'unavailable', 'route', 'check-subscription', METER_AUTH],
  ['AUTH_FAILED', 'unavailable', 'route', 'check-subscription', METER_AUTH],
  ['HTTP_402', 'unavailable', 'route', 'check-subscription', METER_BALANCE],
  ['SERVICE_HTTP_402', 'unavailable', 'route', 'check-subscription', METER_BALANCE],
  ['HTTP_403', 'unavailable', 'route', 'check-subscription', METER_FORBIDDEN],
  ['SERVICE_HTTP_403', 'unavailable', 'route', 'check-subscription', METER_FORBIDDEN],
  ['FORBIDDEN', 'unavailable', 'route', 'check-subscription', METER_FORBIDDEN],
  ['PERMISSION_DENIED', 'unavailable', 'route', 'check-subscription', METER_FORBIDDEN],
  ['REGION_UNAVAILABLE', 'unavailable', 'route', 'check-subscription', METER_REGION],
  ['HTTP_404', 'unavailable', 'route', 'check-subscription', METER_MODEL],
  ['SERVICE_HTTP_404', 'unavailable', 'route', 'check-subscription', METER_MODEL],
  ['RATE_LIMITED', 'unavailable', 'route', 'retry-later', METER_RATE],
  ['HTTP_429', 'unavailable', 'route', 'retry-later', METER_RATE],
  ['SERVICE_HTTP_429', 'unavailable', 'route', 'retry-later', METER_RATE],
  ['MODEL_NOT_FOUND', 'unavailable', 'route', 'check-subscription', '该线路未找到对应模型（404），已暂停。请用户到 DSH「设置 → 模型」核对模型名，改好后点 ↻ 刷新恢复。'],
  ['HTTP_500', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['HTTP_502', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['HTTP_503', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['HTTP_504', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['SERVICE_HTTP_500', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['SERVICE_HTTP_502', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['SERVICE_HTTP_503', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['SERVICE_HTTP_504', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['UPSTREAM_UNAVAILABLE', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['STREAM_CLOSED', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['LINE_FAULT', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['ROUTE_FAULT', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['EMPTY_RESPONSE', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['CONNECTION_RESET', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['ECONNRESET', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['NETWORK_ERROR', 'unavailable', 'route', 'retry-later', METER_FAULT],
  ['TIMEOUT', 'unavailable', 'route', 'wait', METER_TIMEOUT],
  ['UPSTREAM_TIMEOUT', 'unavailable', 'route', 'wait', METER_TIMEOUT],
]

/** 不针对某个错误码的固定文案。 */
const TEXT = {
  confirmPairing: '配对正等待本人确认。请本人在 DSH「桥接」面板输入客户端显示的配对码。',
  pair: '尚未配对。请从 DSH「桥接」面板复制完整连接名发起配对，由本人在 DSH 确认。',
  hostInactive: '没有检测到运行中的 DSH 订阅宿主。请先打开 DSH Desktop 并启用 Smart Flash，再配对。',
  hostUnconfirmed: '无法确认 DSH 宿主是否在运行。请在 DSH 中确认 Smart Flash 已启用，再配对。',
  hostStarting: 'DSH 宿主正在启动。请稍候再查。',
  hostNotReady: 'DSH Host 尚未就绪。请在 DSH「桥接」面板查看宿主状态。',
  hostUnavailable: 'DSH 宿主当前不可用。请确认 DSH 已打开，且 Smart Flash 与该会话的桥接都已启用。',
  linkLost: '连接已丢失。请重新配对；连上后先按原任务号查询，不要重发。',
  linkUnverified: '无法确认连接是否可用（检查超时或失败）。请稍后再查连接状态；不要因此重发任务。',
  flashMissing: 'Smart Flash 执行能力未载入，不能执行任务。请在 DSH 中启用 Smart Flash 插件。',
  workerLost: '独立执行进程已断开。请重启 Bridge，然后先按原任务号查询，不要重发。',
  queued: '任务在排队，尚未发出。请稍后按原任务号查询，不要重复提交。',
  waitingHuman: '任务在等待审批、回复或额度恢复。请在 DSH 查看等待原因。',
  waitingTool: '任务在等待工具返回。请稍后按原任务号查询。',
  outputting: '任务正在输出。请稍后按原任务号查询结果。',
  noFirstOutput: '任务已发出，还没有首个有效输出。请稍后按原任务号查询，不要重复提交。',
  running: '任务正在执行。请稍后按原任务号查询，不要重复提交。',
  stalled: '任务已有一段时间没有实质进展（心跳不算进展）。请在 DSH 查看会话是否卡住；需要停止时手动取消，不要重发。',
  overdue: '任务已超过截止时间仍未结束。请先在 DSH 核对实际状态，不要重发。',
  linkUnconfirmed: '执行连接没有确认，任务可能仍在运行。请先在 DSH 核对实际状态，不要重发。',
  cancelling: '已请求取消，正在等待执行端确认停止。不要重复提交。',
  cancelStuck: '取消迟迟没有得到确认。请在 DSH 核对任务是否仍在运行，必要时人工停止，不要重发。',
  completed: '任务已完成。',
  failed: '任务失败。请在 DSH 查看失败原因，再人工决定是否重新发起。',
  cancelled: '任务已停下。停下之前做过的部分不会撤回，要重做，先请用户到 DSH 核对。',
  uncertain: '任务结果不明：可能已执行，也可能没有。请在 DSH 核对实际结果，不要重发。',
  stopConfirmed: '本人已确认停止，结果仍不明。不要重发原任务。',
  routeBlocked: '所选线路当前不可用。请在 DSH 查看订阅状态，或改选其他线路。',
  routesBlocked: '两条订阅线路当前都不可用。请在 DSH 查看订阅状态。',
  ready: '连接正常。需要时可按原任务号查询任务。',
  readOnly: '连接正常（只读）。需要发送时，请本人重新配对并允许发送。',
  // 以下与 health-report.ts 的 NEXT 同文：本文件不做运行时 import，由考题核对两边一致。
  incompatible: '当前 DeepSeek Harness 版本的接口已变化。为免影响 DSH，桥接器已安全暂停。请用户更新 Harness Bridge。',
  rememberedHostFull: 'DSH 端连接位已满，这个对话暂时连不上。请关掉几个不用的 T3 对话后再试，不用重新配对。',
  sessionBusy: '会话忙：请等当前回合结束；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingApproval: '会话正等用户审批：DSH 桌面正在等用户在弹窗里批准或拒绝工具调用；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingQuestion: '会话正等用户回答：DSH 桌面正在等用户在弹窗里回答问题；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingOther: '会话正等用户确认：DSH 桌面有待用户确认的弹窗；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingApprovalNoClient: '会话等待确认（当前无前端窗口）：DSH 桌面正在等用户在弹窗里批准或拒绝工具调用，请用户先打开 DSH 窗口；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingQuestionNoClient: '会话等待确认（当前无前端窗口）：DSH 桌面正在等用户在弹窗里回答问题，请用户先打开 DSH 窗口；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingOtherNoClient: '会话等待确认（当前无前端窗口）：DSH 桌面有待用户确认的弹窗，请用户先打开 DSH 窗口；已提交的任务按原任务号查状态，不要重发。',
  jobWaitingApproval: '任务正等用户审批：请在 DSH 弹窗里批准或拒绝工具调用；按原任务号查询，不要重发。',
  jobWaitingQuestion: '任务正等用户回答：请在 DSH 弹窗里回答问题；按原任务号查询，不要重发。',
  jobWaitingOther: '任务正等用户确认：请在 DSH 处理待确认弹窗；按原任务号查询，不要重发。',
  jobWaitingNoClient: '任务等待确认（当前无前端窗口）：请先打开 DSH 窗口处理弹窗；按原任务号查询，不要重发。',
  sessionReview: '会话有待核实任务：请用户在 DSH 按原任务号核对，确认已停止后再解除暂停。不要重发。',
  quotaUsedUp: '订阅额度用完了，现在发单会被拒：请用户等额度恢复，或在 DSH 换用其他订阅。已有任务按原任务号查询。',
  noSubscription: '还没接入订阅账号，现在发单会被拒：请用户到 DSH「设置 → 模型」添加。',
  workRoutesRestricted: '当前工作线路过滤未放行任何订阅线路，请用户在 DSH 检查工作线路设置。放行后再发单。',
  flashOutdated: '桥暂不派单：请用户把 Smart Flash 升级到 0.6.13 或更新；已是新版就重开 DSH。',
  bridgeOutdated: 'DSH 里的 Bridge 是旧版，没有确认任务只用订阅额度，可能扣官方余额，桥先不派单：请用户升级 DSH 里的 Bridge 和 Smart Flash。',
  waitingForLines: '线路暂时都不可用，任务将排队等待线路恢复。已有任务按原任务号查询，不要重发。',
  regionUnavailable: '当前地区或网络不可用，现在发单会被拒：请用户检查网络或代理地区设置，或改用其他可用线路。已有任务按原任务号查询。',
  sessionUnavailable: '已连接，但会话当前不能接收新任务：请用户在 DSH 桥接面板查看原因；已有任务按原任务号查询。',
  unrecognized: '出现无法识别的错误。请导出本报告供排查；结果不明时不要重发。',
  unknown: '信息不足，无法判断问题所在。请先确认 Bridge 工具已载入，再查询连接状态。',
} as const

type CodeEntry = { stage: DiagnosticStage; breakpoint: DiagnosticBreakpoint | null; action: DiagnosticAction; text: string }
const toMap = (rows: readonly CodeRow[]): ReadonlyMap<string, CodeEntry> =>
  new Map(rows.map(([code, stage, breakpoint, action, text]) => [code, { stage, breakpoint, action, text }]))
const COMMAND_CODES = toMap(COMMAND_ROWS)
const METER_CODES = toMap(METER_ROWS)

export type DiagnosticCatalogEntry = Readonly<{ scope: 'command' | 'meter' } & CodeEntry & { code: string }>
/** 可识别的错误码与各自唯一的下一步（供健康诊断、排障脚本与契约对照复用同一措辞）。 */
export const DIAGNOSTIC_CATALOG: readonly DiagnosticCatalogEntry[] = Object.freeze([
  ...COMMAND_ROWS.map(([code, stage, breakpoint, action, text]) => Object.freeze({ scope: 'command' as const, code, stage, breakpoint, action, text })),
  ...METER_ROWS.map(([code, stage, breakpoint, action, text]) => Object.freeze({ scope: 'meter' as const, code, stage, breakpoint, action, text })),
])
/** `next.text` 只可能取这些固定文案之一（供文案评审与测试核对）。 */
export const DIAGNOSTIC_TEXTS: readonly string[] = Object.freeze([
  ...new Set([...COMMAND_ROWS.map(row => row[4]), ...METER_ROWS.map(row => row[4]), ...Object.values(TEXT)]),
])

/** Look up the fixed Chinese next-step text for a canonical or hyphenated public command/job error code. */
export function diagnosticNextForCode(code: string | undefined): string | undefined {
  if (typeof code !== 'string' || code.length === 0 || code.length > 64) return undefined
  const direct = COMMAND_CODES.get(code) ?? METER_CODES.get(code)
  if (direct !== undefined) return direct.text
  if (/^[A-Z0-9_-]{2,64}$/.test(code)) {
    const normalized = code.replaceAll('-', '_')
    return (COMMAND_CODES.get(normalized) ?? METER_CODES.get(normalized))?.text
  }
  return undefined
}

// ———————————————————————————— 读取 ————————————————————————————

type Fields = Readonly<Record<string, unknown>>

const MAX_SCAN_STEPS = 1024
const MAX_STEPS = 32
const MAX_ERRORS = 16
const MAX_CAPABILITIES = 32
const MAX_WINDOWS = 6

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 自有数据属性：不触发 getter，不沿原型链。 */
function own(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined
}

/** 数组的前 max 项（按自有数据属性读取）；不是数组时为 undefined。 */
function items(value: unknown, max: number): { list: unknown[]; more: boolean } | undefined {
  if (!Array.isArray(value)) return undefined
  const length = own(value, 'length')
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return undefined
  const list: unknown[] = []
  for (let i = 0; i < Math.min(length, max); i++) list.push(own(value, String(i)))
  return { list, more: length > max }
}

const bool = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null)

function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null
}

/** 有限、非负、不超过安全整数的毫秒值。 */
const millis = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null

const counter = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null

// ———————————————————————————— 筛查 ————————————————————————————

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ID_SHAPE = /^[A-Za-z0-9_.:-]{1,100}$/
const ENDPOINT_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** 常见令牌前缀：命中即不导出。 */
const SECRET_LIKE = /^(?:sk|pk|rk)[-_]|^(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs]|hf|npm|pypi|whsec)[-_]|^(?:AKIA|ASIA|AIDA|AROA|AIza|LTAI|AKLT|eyJ)|^SG\.|bearer/i
/** 不带分隔的长串（密钥、哈希）与长数字串（电话、证件号）。 */
const OPAQUE_RUN = /[A-Za-z0-9]{25,}|\d{7,}/
// A separator can be part of a phone number or PIN; qualifiers may precede it.
// Preserve dated request labels (req_2026.12.16:a) rather than flattening an entire ID.
const DATE_PART = /^(?:19|20)\d{2}([.:-]|_)(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])$/
/** A digit run that could identify a person (phone, PIN, document number). Linear and length-capped. */
export function privateNumber(value: string): boolean {
  if (value.length > 256) return true
  const hasLetter = /[A-Za-z]/.test(value)
  const hasKeyword = /(?:^|[_.:-])(?:pin|otp|code|verification|passcode|pair|auth)[_.:-]*/i.test(value)
  if (hasLetter && !hasKeyword) {
    // A four-digit group only counts next to a PIN/OTP keyword or in digit-only text.
    for (const [part] of value.matchAll(/\d+(?:[_.:-]+\d+)*/g)) {
      if (DATE_PART.test(part)) continue
      if (part.replace(/\D/g, '').length >= 6) return true
    }
    return false
  }
  for (const [part] of value.matchAll(/\d+(?:[_.:-]+\d+)*/g)) {
    if (DATE_PART.test(part)) continue
    if (part.replace(/\D/g, '').length >= 4) return true
  }
  return false
}
/** 域名或 IPv4 是位置而不是代号。 */
const HOST_LIKE = /\.[A-Za-z]{2,}$|^\d{1,3}(?:\.\d{1,3}){3}$/
// A prerelease or build tag is free text and has carried a user name; only the usual channel words pass.
const SEMVER = /^v?\d{1,4}\.\d{1,4}\.\d{1,6}(?:-(?:alpha|beta|rc|sim|dev|next|canary)(?:[.-]?\d{1,6}){0,2})?$/
const VERSION = new RegExp(`^dev$|${SEMVER.source}`)
const CAPABILITY_ID = /^[a-z][a-z0-9-]{0,31}(?:\.[a-z][a-z0-9-]{0,31}){0,3}$/
const WINDOW_KEY = /^[A-Za-z0-9_-]{1,24}$/
const WINDOW_STATUS = /^[a-z][a-z_-]{0,23}$/

/** 预发布或构建段里也不许夹带令牌样的内容。 */
const VERSION_SECRET = /[A-Za-z0-9]{25,}|(?:^|[^A-Za-z])(?:sk|pk|rk)[-_]|bearer|eyJ/i

function sensitive(value: string): boolean {
  return SECRET_LIKE.test(value) || OPAQUE_RUN.test(value) || privateNumber(value)
}

/** 版本号：semver 形状（Bridge 自身还可以是未发布的 `dev`），且不像令牌。 */
function validVersion(value: unknown, allowDev: boolean): value is string {
  return typeof value === 'string' && (allowDev ? VERSION : SEMVER).test(value) && !VERSION_SECRET.test(value)
}

// ———————————————————————————— 汇总 ————————————————————————————

type Recorder = {
  errors: { source: DiagnosticSource; code: string }[]
  unrecognized: number
  withheld: Set<string>
  anomalies: Set<string>
}

/** 只读任务元数据沿用命令允许的长度；随机 UUID 可用，其余筛掉令牌、PIN 和长数字串。 */
export function isShareableRequestId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 100) return false
  return UUID.test(value) || ID_SHAPE.test(value) && !sensitive(value)
}

/** 可导出的诊断仍只保留不超过 64 个字符的安全编号。 */
export function isDiagnosticId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && isShareableRequestId(value)
}

function correlationId(value: unknown, field: string, r: Recorder): string | null {
  if (value === undefined || value === null) return null
  if (isDiagnosticId(value)) return UUID.test(value) ? value.toLowerCase() : value
  r.withheld.add(field)
  return null
}

/** 端点代号（如 go-1）：不是令牌、长串、域名或 IP。 */
function endpointCode(value: unknown, field: string, r: Recorder): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' && value.length <= 64 && ENDPOINT_SHAPE.test(value) && !sensitive(value) && !HOST_LIKE.test(value)) return value
  r.withheld.add(field)
  return null
}

/** 记录一个错误值：认得的进 errors（去重），认不得的只计数。返回认得的码。 */
function noteError(r: Recorder, source: DiagnosticSource, value: unknown, table: ReadonlyMap<string, CodeEntry> = COMMAND_CODES): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'string' && value.length <= 64) {
    const key = table.has(value) ? value : (/^[A-Z0-9_-]{2,64}$/.test(value) ? value.replaceAll('-', '_') : undefined)
    if (key !== undefined && table.has(key)) {
      if (r.errors.length < MAX_ERRORS && !r.errors.some(e => e.source === source && e.code === key)) r.errors.push({ source, code: key })
      return key
    }
  }
  r.unrecognized++
  return null
}

/** 工具失败回执 `{error:{code,reason,message}}`：只有 reason 可能是可识别的码。 */
function failedReply(value: Fields, source: DiagnosticSource, r: Recorder): { code: string | null } | undefined {
  const error = own(value, 'error')
  if (!isFields(error)) return undefined
  const reason = own(error, 'reason')
  if (reason === undefined || reason === null || reason === '') {
    r.unrecognized++
    return { code: null }
  }
  return { code: noteError(r, source, reason) }
}

// ———————————————————————————— 各部分 ————————————————————————————

type Section<T> = { facts: T | null; replyCode: string | null; provided: boolean }

function readConnection(raw: unknown, r: Recorder): Section<ConnectionFacts> & { versions: { bridge: string | null; flash: string | null } } {
  const versions = { bridge: null as string | null, flash: null as string | null }
  if (!isFields(raw)) return { facts: null, replyCode: null, provided: raw !== undefined && raw !== null, versions }
  const reply = failedReply(raw, 'connection', r)
  if (reply !== undefined) return { facts: null, replyCode: reply.code, provided: true, versions }

  const diagnostics = own(raw, 'diagnostics')
  const diag = isFields(diagnostics) ? diagnostics : undefined
  const routerValue = own(raw, 'router')
  const router = isFields(routerValue) ? routerValue : undefined
  const pick = (key: string): unknown => {
    const inner = diag === undefined ? undefined : own(diag, key)
    return inner !== undefined ? inner : own(raw, key)
  }

  let capabilities: ConnectionFacts['capabilities'] = null
  const listed = items(pick('capabilities'), MAX_CAPABILITIES)
  if (listed !== undefined) {
    capabilities = []
    if (listed.more) r.withheld.add('connection.capabilities')
    for (const item of listed.list) {
      const id = isFields(item) ? own(item, 'id') : undefined
      const available = isFields(item) ? own(item, 'available') : undefined
      const version = isFields(item) ? own(item, 'version') : undefined
      if (typeof id !== 'string' || !CAPABILITY_ID.test(id) || typeof available !== 'boolean'
        || capabilities.some(c => c.id === id)) {
        r.withheld.add('connection.capabilities')
        continue
      }
      const known = validVersion(version, false)
      if (!known && version !== undefined && version !== null) r.withheld.add('connection.capabilities')
      capabilities.push({ id, available, version: known ? version : null })
    }
  } else if (pick('capabilities') !== undefined) {
    r.withheld.add('connection.capabilities')
  }

  // 版本：先认 diagnostics 里的，再认宿主自报的；有值但格式不对记为 withheld，不猜。
  for (const candidate of [diag && own(diag, 'version'), diag && own(diag, 'bridgeVersion'), own(raw, 'bridgeVersion'), own(raw, 'version')]) {
    if (candidate === undefined || candidate === null) continue
    if (validVersion(candidate, true)) {
      versions.bridge = candidate
      break
    }
    r.withheld.add('versions.bridge')
  }
  if (versions.bridge !== null) r.withheld.delete('versions.bridge')
  versions.flash = capabilities?.find(c => c.id === FLASH_CAPABILITY)?.version ?? null

  const write = bool(own(raw, 'write'))
  const error = own(raw, 'error')
  const facts: ConnectionFacts = {
    state: diag === undefined ? null : oneOf(HEALTH_STATES, own(diag, 'state')),
    target: oneOf(TARGETS, own(raw, 'target')),
    mode: oneOf(MODES, own(raw, 'mode')),
    simulation: bool(own(raw, 'simulation')),
    paired: bool(own(raw, 'paired')),
    pending: bool(own(raw, 'pending')),
    ready: bool(own(raw, 'ready')),
    canSend: write !== null ? write : bool(own(raw, 'allowSend')),
    canSendNow: bool(own(raw, 'canSendNow')),
    sessionState: oneOf(SESSION_STATES, own(raw, 'sessionState')),
    remembered: bool(own(raw, 'remembered')),
    connected: bool(own(raw, 'connected')),
    host: router === undefined ? null : oneOf(HOST_STATES, own(router, 'host')),
    panelSeen: router === undefined ? null : bool(own(router, 'panelSeen')),
    requestSeen: router === undefined ? null : bool(own(router, 'requestSeen')),
    flashAvailable: bool(pick('flashAvailable')),
    capabilities,
    error: noteError(r, 'connection', error),
  }
  const waitingForUser = oneOf(WAITING_FOR_USER, own(raw, 'waitingForUser'))
  if (waitingForUser !== null && facts.paired !== false && facts.pending !== true
    && (facts.state === null || facts.state === 'ready' || facts.state === 'read-only')
    && (error == null || error === '')) {
    facts.waitingForUser = waitingForUser
    if (own(raw, 'waitingNoClient') === true) facts.waitingNoClient = true
  }
  const livePairedDesktop = facts.target === 'desktop' && facts.mode === 'subscription' && facts.simulation === false
    && facts.paired === true && facts.pending !== true && facts.ready === true
    && (error == null || error === '')
  if (livePairedDesktop && (facts.state === null || facts.state === 'ready' || facts.state === 'read-only')) {
    const available = counter(own(raw, 'availableLines'))
    if (available !== null) facts.availableLines = available
    const dshBusy = bool(own(raw, 'dshBusy'))
    if (dshBusy !== null) facts.dshBusy = dshBusy
  }
  if (livePairedDesktop && write === true
    && (!Object.hasOwn(raw, 'allowSend') || own(raw, 'allowSend') === true)
    && (facts.state === null || facts.state === 'ready')
    && facts.sessionState === 'review-required' && facts.canSendNow === false) {
    const busy = bool(own(raw, 'sessionBusy'))
    if (busy !== null) facts.sessionBusy = busy
  }
  return { facts, replyCode: null, provided: true, versions }
}

function readJob(raw: unknown, r: Recorder): Section<JobFacts> {
  if (!isFields(raw)) return { facts: null, replyCode: null, provided: raw !== undefined && raw !== null }
  const reply = failedReply(raw, 'job', r)
  if (reply !== undefined) return { facts: null, replyCode: reply.code, provided: true }
  const state = oneOf(TASK_STATES, own(raw, 'state'))
  const activityValue = own(raw, 'activity')
  let activity: JobFacts['activity'] = null
  if (isFields(activityValue)) {
    const kind = oneOf(ACTIVITY_KINDS, own(activityValue, 'kind'))
    const action = oneOf(ACTIVITY_ACTIONS, own(activityValue, 'action'))
    if (kind !== null && action !== null) activity = { kind, action }
  }
  const startedAt = millis(own(raw, 'startedAt'))
  const updatedAt = millis(own(raw, 'updatedAt'))
  const ended = state !== null && (TERMINAL_PHASES as readonly string[]).includes(state)
  // Client supplied correlation text is never part of a portable diagnostic.
  // Even a syntactically ordinary label can contain a personal identifier.
  if (own(raw, 'requestId') != null) r.withheld.add('job.requestId')
  const waitingForUser = state === 'running' ? oneOf(WAITING_FOR_USER, own(raw, 'waitingForUser')) : null
  const waitingNoClient = waitingForUser !== null && own(raw, 'waitingNoClient') === true
  const facts: JobFacts = {
    id: correlationId(own(raw, 'id'), 'job.id', r),
    requestId: null,
    state,
    ...(state === 'uncertain' && own(raw, 'reviewed') === true ? { reviewed: true } : {}),
    activity,
    simulation: bool(own(raw, 'simulation')),
    lastSeq: counter(own(raw, 'lastSeq')),
    durationMs: ended && startedAt !== null && updatedAt !== null && updatedAt >= startedAt ? updatedAt - startedAt : null,
    error: noteError(r, 'job', own(raw, 'error')),
    ...(waitingForUser !== null ? { waitingForUser } : {}),
    ...(waitingNoClient ? { waitingNoClient: true as const } : {}),
  }
  return { facts, replyCode: null, provided: true }
}

/** 读到的时间线；缺哪些阶段要等知道任务状态后才能定。 */
type RawTrace = {
  base: Omit<TraceFacts, 'missing' | 'gap'>
  present: ReadonlySet<TracePhase>
  broken: boolean
}

function readTrace(raw: unknown, r: Recorder): Section<RawTrace> {
  if (!isFields(raw)) return { facts: null, replyCode: null, provided: raw !== undefined && raw !== null }
  const reply = failedReply(raw, 'trace', r)
  if (reply !== undefined) return { facts: null, replyCode: reply.code, provided: true }

  let broken = own(raw, 'gap') === true
  let dropped = 0
  const valid: { phase: TracePhase; at: number }[] = []
  const scanned = items(own(raw, 'steps'), MAX_SCAN_STEPS)
  if (scanned === undefined) broken = true
  else {
    if (scanned.more) broken = true
    for (const step of scanned.list) {
      const phaseValue = isFields(step) ? own(step, 'phase') : undefined
      const phase = oneOf(TRACE_PHASES, phaseValue)
      const at = isFields(step) ? millis(own(step, 'at')) : null
      if (phase === null) {
        dropped++
        // 未知但成形的阶段名只是丢弃；损坏的条目说明时间线本身有缺口。
        if (typeof phaseValue !== 'string') broken = true
        continue
      }
      if (at === null) {
        dropped++
        broken = true
        continue
      }
      valid.push({ phase, at })
    }
  }
  valid.sort((a, b) => a.at - b.at)
  if (valid.length > MAX_STEPS) {
    // 最近的阶段说明任务停在哪里；更早的超出部分是缺口。
    dropped += valid.length - MAX_STEPS
    valid.splice(0, valid.length - MAX_STEPS)
    broken = true
    r.anomalies.add('steps-truncated')
  }

  const first = new Map<TracePhase, number>()
  for (const { phase, at } of valid) {
    if (first.has(phase)) r.anomalies.add('duplicate-phase')
    else first.set(phase, at)
  }
  const terminals = TERMINAL_PHASES.filter(phase => first.has(phase))
  if (terminals.length > 1) r.anomalies.add('multiple-terminal')
  const end = terminals.length === 0 ? undefined : Math.min(...terminals.map(phase => first.get(phase)!))
  const span = (from: number | undefined, to: number | undefined): number | null => {
    if (from === undefined || to === undefined) return null
    if (to < from) {
      r.anomalies.add('steps-out-of-order')
      return null
    }
    return to - from
  }
  const start = valid[0]?.at ?? 0
  return {
    facts: {
      base: {
        id: correlationId(own(raw, 'id'), 'trace.id', r),
        ...(own(raw,'endpoint')===undefined?{}:{endpoint:endpointCode(own(raw,'endpoint'),'trace.endpoint',r)}),
        state: oneOf(TASK_STATES, own(raw, 'state')),
        steps: valid.map(({ phase, at }) => ({ phase, offsetMs: at - start })),
        segments: {
          queueMs: span(first.get('queued'), first.get('running')),
          firstOutputMs: span(first.get('running'), first.get('first-output')),
          finishMs: span(first.get('first-output'), end),
          cancelMs: span(first.get('cancelling'), end),
          totalMs: span(first.get('queued'), end),
        },
        dropped,
        error: noteError(r, 'trace', own(raw, 'error')),
      },
      present: new Set(first.keys()),
      broken,
    },
    replyCode: null,
    provided: true,
  }
}

/** 按任务所处状态应当记录到的阶段。状态未知时只能确定任务必然先排队。 */
function expectedPhases(state: DiagnosticTaskState | null, present: ReadonlySet<TracePhase>): TracePhase[] {
  const expected: TracePhase[] = ['queued']
  const started = state === 'running' || state === 'cancelling' || state === 'completed'
    || present.has('running') || present.has('first-output') || present.has('cancelling')
  if (started) expected.push('running')
  if (state === 'completed') expected.push('first-output', 'completed')
  if (state === 'cancelling') expected.push('cancelling')
  if (state === 'failed' || state === 'cancelled' || state === 'uncertain') expected.push(state)
  return expected.filter(phase => !present.has(phase))
}

function readRoute(raw: unknown, r: Recorder): Section<RouteFacts> {
  if (!isFields(raw)) return { facts: null, replyCode: null, provided: raw !== undefined && raw !== null }
  const reply = failedReply(raw, 'route', r)
  if (reply !== undefined) return { facts: null, replyCode: reply.code, provided: true }
  const meters: RouteFacts['meters'] = []
  const metersValue = own(raw, 'meters')
  if (isFields(metersValue)) {
    const keys: string[] = []
    const seen = new Set<string>()
    for (const r of ROUTES) {
      if (Object.hasOwn(metersValue, r) && !seen.has(r)) {
        seen.add(r)
        keys.push(r)
      }
    }
    if (keys.length < MAX_ROUTE_METERS) {
      for (const r of Object.keys(metersValue)) {
        if (keys.length >= MAX_ROUTE_METERS) break
        if (seen.has(r) || !isDiagRoute(r)) continue
        seen.add(r)
        keys.push(r)
      }
    }
    for (const route of keys) {
      const meter = own(metersValue, route)
      if (!isFields(meter)) continue
      const eligible = bool(own(meter, 'eligible'))
      if (eligible === null) continue
      const windows: RouteFacts['meters'][number]['windows'] = []
      for (const item of items(own(meter, 'windows'), MAX_WINDOWS)?.list ?? []) {
        const key = isFields(item) ? own(item, 'key') : undefined
        const percent = isFields(item) ? own(item, 'percent') : undefined
        const status = isFields(item) ? own(item, 'status') : undefined
        if (typeof key !== 'string' || !WINDOW_KEY.test(key) || typeof percent !== 'number'
          || !Number.isFinite(percent) || percent < 0 || percent > 100) {
          r.withheld.add('route.meters')
          continue
        }
        windows.push({ key, percent, status: typeof status === 'string' && WINDOW_STATUS.test(status) ? status : null })
      }
      meters.push({
        route: route as RouteFacts['meters'][number]['route'],
        eligible,
        reason: eligible ? null : noteError(r, 'route', own(meter, 'meterReasonCode') ?? own(meter, 'reason'), METER_CODES),
        windows,
      })
    }
  }
  const rawMode = own(raw, 'mode')
  const routes = own(raw, 'subscriptionRoutes')
  const facts: RouteFacts = {
    ...(own(raw, 'workRoutesRestricted') === true && Array.isArray(routes) && routes.length === 0 ? { workRoutesRestricted: true } : {}),
    simulation: bool(own(raw, 'simulation')),
    pick: (oneOf(PICKS, rawMode) ?? (isDiagRoute(rawMode) ? rawMode : null)) as RouteFacts['pick'],
    lastEndpoint: endpointCode(own(raw, 'lastUsed') ?? (own(raw,'protocol') === undefined ? own(raw,'active') : undefined), 'route.lastEndpoint', r),
    meters,
  }
  return { facts, replyCode: null, provided: true }
}

// ———————————————————————————— 下一步 ————————————————————————————

type Candidate = { rank: number; stage: DiagnosticStage; breakpoint: DiagnosticBreakpoint | null; next: DiagnosticNext }

function rank(stage: DiagnosticStage, breakpoint: DiagnosticBreakpoint | null, action: DiagnosticAction): number {
  switch (stage) {
    case 'waiting-human': return 1
    case 'not-connected': case 'connection-lost': return 2
    case 'result-unverified': return 3
    case 'unavailable': return breakpoint === 'route' ? 7 : 4
    case 'failed': return 5
    case 'waiting-response': return action === 'wait' ? 9 : 6
    case 'waiting-slot': return 8
    // 认不出的错误排在已识别的问题之后、单纯的等待之前。
    case 'unknown': return action === 'report' ? 7.5 : 13
    case 'ok': return 11
  }
}

function candidate(stage: DiagnosticStage, breakpoint: DiagnosticBreakpoint | null, action: DiagnosticAction,
  code: string | null, text: string, order?: number): Candidate {
  return { rank: order ?? rank(stage, breakpoint, action), stage, breakpoint, next: { action, code, text } }
}

function fromCode(code: string, table: ReadonlyMap<string, CodeEntry> = COMMAND_CODES): Candidate | undefined {
  const row = table.get(code)
  return row === undefined ? undefined : candidate(row.stage, row.breakpoint, row.action, code, row.text)
}

/** 原始字段给出的判断在前；健康检查的结论（state）随后补上，同级时前者的具体原因优先。 */
function connectionCandidates(c: ConnectionFacts): Candidate[] {
  if (c.state === 'incompatible') return [candidate('unavailable', 'host', 'check-version', null, TEXT.incompatible)]
  const out: Candidate[] = []
  // 已记住本机但连不上 DSH 或连接位已满：保留本机授权语义，绝不引导重新配对。
  if (c.paired === false && c.pending !== true) {
    if (c.error === 'LINK_UNAVAILABLE') {
      const row = COMMAND_CODES.get('LINK_UNAVAILABLE')!
      out.push(candidate(row.stage, row.breakpoint, row.action, 'LINK_UNAVAILABLE', row.text, 2))
    } else if (c.remembered === true && c.error === 'E_LINK_BUSY') {
      out.push(candidate('waiting-slot', 'connection', 'retry-later', 'E_LINK_BUSY', TEXT.rememberedHostFull, 2))
    }
  }
  // 未连上且宿主已停：先让宿主起来，配对排在其后（与健康检查的判定顺序一致）。
  if (c.state === 'unavailable' && c.paired !== true && c.pending !== true) {
    out.push(candidate('unavailable', 'host', 'check-dsh', null, TEXT.hostUnavailable, 2))
  }
  out.push(...rawConnectionCandidates(c))
  const rememberedLinkWait = c.paired === false && (c.error === 'LINK_UNAVAILABLE' || (c.remembered === true && c.error === 'E_LINK_BUSY'))
  switch (c.state) {
    case 'disconnected':
      if (!rememberedLinkWait) out.push(candidate('connection-lost', 'connection', 'pair', null, TEXT.linkLost))
      break
    case 'unavailable': out.push(candidate('unavailable', 'host', 'check-dsh', null, TEXT.hostUnavailable)); break
    case 'loaded': case 'unpaired': out.push(candidate('not-connected', 'connection', 'pair', null, TEXT.pair)); break
    case 'unknown': out.push(candidate('unknown', 'connection', 'check-connection', null, TEXT.linkUnverified)); break
  }
  return out
}

function rawConnectionCandidates(c: ConnectionFacts): Candidate[] {
  const out: Candidate[] = []
  if (c.pending === true) {
    out.push(candidate('waiting-human', 'connection', 'confirm-pairing', null, TEXT.confirmPairing))
    return out
  }
  if (c.paired === false) {
    const coded = c.error === null ? undefined : fromCode(c.error)
    if (coded !== undefined) out.push(coded)
    // 宿主没起来时配对必然失败：先让宿主起来。
    else if (c.host === 'inactive') out.push(candidate('unavailable', 'host', 'check-dsh', null, TEXT.hostInactive))
    else if (c.host === 'not-confirmed') out.push(candidate('unavailable', 'host', 'check-dsh', null, TEXT.hostUnconfirmed))
    else if (c.host === 'starting') out.push(candidate('unavailable', 'host', 'wait', null, TEXT.hostStarting))
    else out.push(candidate('not-connected', 'connection', 'pair', null, TEXT.pair))
    return out
  }
  if (c.target === 'acp' && c.connected === false) out.push(candidate('connection-lost', 'host', 'restart-bridge', null, TEXT.workerLost))
  if (c.ready === false) out.push(candidate('unavailable', 'host', 'check-dsh', null, TEXT.hostNotReady))
  if (c.flashAvailable === false) out.push(candidate('unavailable', 'host', 'check-dsh', null, TEXT.flashMissing))
  if (c.error !== null) {
    const coded = fromCode(c.error)
    if (coded !== undefined) out.push(coded)
  }
  // 健康检查没有确认连接时（未就绪、已断、不可用、待配对），不报“连接正常”。
  const confirmed = c.state === null || c.state === 'ready' || c.state === 'read-only'
  const linked = c.ready === true || c.paired === true || (c.target === 'acp' && c.connected === true)
  if (linked && confirmed) out.push(linkedCandidate(c))
  return out
}

/** 连着时的末位判断：只读 > 会话此刻接不了新任务 > 正常，与 health-report.ts 和 doctor 的先后一致。 */
function linkedCandidate(c: ConnectionFacts): Candidate {
  if (c.canSend === false || c.state === 'read-only') return candidate('ok', null, 'none', null, TEXT.readOnly, 12)
  if (c.canSendNow === true && c.availableLines === 0) return candidate('waiting-slot', 'route', 'wait', null, TEXT.waitingForLines, 12)
  if (c.canSendNow !== false || (c.remembered === true && c.sessionState === 'session-not-live')) {
    return candidate('ok', null, 'none', null, TEXT.ready, 12)
  }
  if (c.sessionState === 'busy') {
    if (c.waitingForUser === 'approval') return candidate('waiting-human', 'job', 'check-dsh', null, c.waitingNoClient ? TEXT.sessionWaitingApprovalNoClient : TEXT.sessionWaitingApproval, 12)
    if (c.waitingForUser === 'question') return candidate('waiting-human', 'job', 'check-dsh', null, c.waitingNoClient ? TEXT.sessionWaitingQuestionNoClient : TEXT.sessionWaitingQuestion, 12)
    if (c.waitingForUser === 'other') return candidate('waiting-human', 'job', 'check-dsh', null, c.waitingNoClient ? TEXT.sessionWaitingOtherNoClient : TEXT.sessionWaitingOther, 12)
    return candidate('waiting-slot', 'job', 'wait', null, TEXT.sessionBusy, 12)
  }
  if (c.sessionState === 'review-required') return candidate('result-unverified', 'job', 'reconcile', null, TEXT.sessionReview, 12)
  if (c.sessionState === 'subscription-exhausted') return candidate('unavailable', 'route', 'check-subscription', null, TEXT.quotaUsedUp, 12)
  if (c.sessionState === 'work-routes-restricted') return candidate('unavailable', 'route', 'check-subscription', null, TEXT.workRoutesRestricted, 12)
  if (c.sessionState === 'smart-flash-outdated') return candidate('unavailable', 'host', 'check-version', null, TEXT.flashOutdated, 12)
  if (c.sessionState === 'bridge-outdated') return candidate('unavailable', 'host', 'check-version', null, TEXT.bridgeOutdated, 12)
  if (c.sessionState === 'subscription-not-configured') return candidate('unavailable', 'route', 'check-subscription', null, TEXT.noSubscription, 12)
  if (c.sessionState === 'region-unavailable') return candidate('unavailable', 'route', 'check-subscription', null, TEXT.regionUnavailable, 12)
  return candidate('unavailable', 'host', 'check-dsh', null, TEXT.sessionUnavailable, 12)
}

/** 任务按所处状态给一步。确认停止不改变原任务的结果。 */
function jobCandidate(state: DiagnosticTaskState, activity: JobFacts['activity'], code: string | null,
  firstOutput: boolean | null, reviewed?: true, waitingForUser?: JobFacts['waitingForUser'], waitingNoClient?: true): Candidate {
  const row = code === null ? undefined : COMMAND_CODES.get(code)
  const kind = activity?.kind
  switch (state) {
    case 'completed':
      return candidate('ok', null, 'none', null, TEXT.completed)
    case 'failed':
      if (row === undefined) return candidate('failed', 'job', 'check-dsh', null, TEXT.failed)
      return candidate(row.stage === 'result-unverified' ? 'result-unverified' : 'failed', 'job', row.action, code, row.text)
    case 'cancelled':
      if (row === undefined) return candidate('ok', null, 'none', null, TEXT.cancelled)
      return candidate(row.action === 'none' ? 'ok' : 'failed', row.action === 'none' ? null : 'job', row.action, code, row.text)
    case 'uncertain':
      if (reviewed) return candidate('result-unverified', 'job', 'none', code, TEXT.stopConfirmed)
      // 只用本身就是“结果待核”的措辞；其余码一律回到核对原任务，不给任何可能被理解为再提交的步骤。
      if (row !== undefined && row.stage === 'result-unverified') return candidate('result-unverified', 'job', row.action, code, row.text)
      return candidate('result-unverified', 'job', 'reconcile', code, TEXT.uncertain)
    case 'queued':
      if (kind === 'waiting' && activity?.action === 'report') return candidate('waiting-human', 'job', 'check-dsh', null, TEXT.waitingHuman)
      return candidate('waiting-slot', 'job', 'wait', null, TEXT.queued)
    case 'cancelling':
      if (kind === 'stalled' || kind === 'overdue' || kind === 'disconnected') {
        return candidate('waiting-response', 'job', 'reconcile', null, TEXT.cancelStuck)
      }
      return candidate('waiting-response', 'job', 'wait', null, TEXT.cancelling)
    case 'running':
      if (kind === 'overdue') return candidate('waiting-response', 'job', 'reconcile', null, TEXT.overdue)
      if (kind === 'disconnected') return candidate('connection-lost', 'job', 'reconcile', null, TEXT.linkUnconfirmed)
      if (waitingForUser !== undefined) {
        if (waitingNoClient) return candidate('waiting-human', 'job', 'check-dsh', null, TEXT.jobWaitingNoClient)
        if (waitingForUser === 'approval') return candidate('waiting-human', 'job', 'check-dsh', null, TEXT.jobWaitingApproval)
        if (waitingForUser === 'question') return candidate('waiting-human', 'job', 'check-dsh', null, TEXT.jobWaitingQuestion)
        return candidate('waiting-human', 'job', 'check-dsh', null, TEXT.jobWaitingOther)
      }
      if (kind === 'stalled') return candidate('waiting-response', 'job', 'check-dsh', null, TEXT.stalled)
      if (kind === 'waiting') {
        return activity?.action === 'report'
          ? candidate('waiting-human', 'job', 'check-dsh', null, TEXT.waitingHuman)
          : candidate('waiting-response', 'job', 'wait', null, TEXT.waitingTool)
      }
      if (firstOutput === true) return candidate('waiting-response', 'job', 'wait', null, TEXT.outputting)
      if (firstOutput === false) return candidate('waiting-response', 'job', 'wait', null, TEXT.noFirstOutput)
      return candidate('waiting-response', 'job', 'wait', null, TEXT.running)
  }
}

function routeCandidate(route: RouteFacts): Candidate | undefined {
  if (route.workRoutesRestricted) return candidate('unavailable', 'route', 'check-subscription', null, TEXT.workRoutesRestricted)
  const blocked = (reason: string | null, both: boolean): Candidate => {
    const row = reason === null ? undefined : METER_CODES.get(reason)
    if (both) return candidate('unavailable', 'route', row?.action ?? 'check-subscription', reason, TEXT.routesBlocked)
    return row === undefined
      ? candidate('unavailable', 'route', 'check-subscription', null, TEXT.routeBlocked)
      : candidate('unavailable', 'route', row.action, reason, row.text)
  }
  if (route.pick !== null && route.pick !== 'auto') {
    const meter = route.meters.find(m => m.route === route.pick)
    return meter !== undefined && !meter.eligible ? blocked(meter.reason, false) : undefined
  }
  if (route.pick === 'auto') {
    // 所有已知线路都报告了且都不可用才算；只报告部分时不替另一条下结论。
    const extras = route.meters.filter(m => !(ROUTES as readonly string[]).includes(m.route))
    if (extras.some(m => m.eligible)) return undefined
    const known = ROUTES.map(name => route.meters.find(m => m.route === name))
    if (known.every(m => m !== undefined && !m.eligible) && extras.every(m => !m.eligible)) {
      return blocked([...known, ...extras].map(m => m!.reason).find(reason => reason !== null) ?? null, true)
    }
  }
  return undefined
}

// ———————————————————————————— 入口 ————————————————————————————

/**
 * 生成一份只含白名单字段的诊断报告。见文件头说明。
 * @param input - `{health, job, trace, route}`，任一项可缺省；其他类型的输入得到 stage `unknown` 的报告。
 */
export function diagnosticReport(input: unknown): DiagnosticReport {
  const r: Recorder = { errors: [], unrecognized: 0, withheld: new Set(), anomalies: new Set() }
  /** 读入时抛错（异常的 getter、代理）只让该部分作废，不让整份报告失败。 */
  const guarded = <T>(read: () => T, fallback: T): T => {
    try {
      return read()
    } catch {
      r.anomalies.add('unreadable-input')
      return fallback
    }
  }
  const root = guarded(() => (isFields(input) ? input : undefined), undefined)
  const part = (key: string): unknown => (root === undefined ? undefined : guarded(() => own(root, key), undefined))

  const healthRaw = part('health')
  const jobRaw = part('job')
  let traceRaw = part('trace')
  if ((traceRaw === undefined || traceRaw === null) && isFields(jobRaw)) traceRaw = guarded(() => own(jobRaw, 'trace'), undefined)
  const routeRaw = part('route')

  const versionsFallback = { bridge: null, flash: null }
  const health = guarded(() => readConnection(healthRaw, r), { facts: null, replyCode: null, provided: true, versions: versionsFallback })
  const job = guarded(() => readJob(jobRaw, r), { facts: null, replyCode: null, provided: true })
  const rawTrace = guarded(() => readTrace(traceRaw, r), { facts: null, replyCode: null, provided: true })
  const route = guarded(() => readRoute(routeRaw, r), { facts: null, replyCode: null, provided: true })

  // 时间线完整性依赖任务状态：优先用任务记录，其次用时间线自报的状态。
  const jobState = job.facts?.state ?? null
  let trace: TraceFacts | null = null
  if (rawTrace.facts !== null) {
    const { base, present, broken } = rawTrace.facts
    const missing = expectedPhases(jobState ?? base.state, present)
    trace = { ...base, missing, gap: broken || base.steps.length === 0 || missing.length > 0 }
    if (job.facts?.id && base.id && job.facts.id !== base.id) r.anomalies.add('trace-id-mismatch')
    if (jobState !== null && base.state !== null && jobState !== base.state) r.anomalies.add('trace-state-mismatch')
  }

  const flags = [health.facts?.simulation, job.facts?.simulation, route.facts?.simulation].filter((v): v is boolean => typeof v === 'boolean')
  if (flags.includes(true) && flags.includes(false)) r.anomalies.add('simulation-mismatch')
  const simulation = flags.length === 0 ? null : flags.includes(true)

  // 候选的下一步：各层各给出自己的判断，取最靠前的一条。
  const candidates: Candidate[] = []
  const push = (c: Candidate | undefined) => {
    if (c !== undefined) candidates.push(c)
  }
  if (health.replyCode !== null) push(fromCode(health.replyCode))
  if (health.facts !== null) candidates.push(...connectionCandidates(health.facts))
  if (job.replyCode !== null) push(fromCode(job.replyCode))
  if (rawTrace.replyCode !== null) push(fromCode(rawTrace.replyCode))
  const state = jobState ?? trace?.state ?? null
  if (state !== null) {
    const firstOutput = trace === null ? null : trace.steps.some(s => s.phase === 'first-output') ? true : trace.gap ? null : false
    push(jobCandidate(state, job.facts?.activity ?? null, job.facts?.error ?? trace?.error ?? null, firstOutput, job.facts?.reviewed, job.facts?.waitingForUser, job.facts?.waitingNoClient))
  }
  if (route.replyCode !== null) push(fromCode(route.replyCode))
  const routeIssue = route.facts === null ? undefined : routeCandidate(route.facts)
  push(routeIssue)
  if (r.unrecognized > 0) push(candidate('unknown', null, 'report', null, TEXT.unrecognized))

  let chosen = candidates.reduce<Candidate | undefined>((best, c) => (best === undefined || c.rank < best.rank ? c : best), undefined)
  // 执行端拒绝且所选线路不可用时，线路就是原因：给线路的那一步。
  if (chosen?.next.code === 'TURN_REFUSED' && routeIssue !== undefined && routeIssue.next.action === 'check-subscription') chosen = routeIssue
  chosen ??= candidate('unknown', null, 'check-connection', null, TEXT.unknown)

  const missing: string[] = []
  if (!health.provided) missing.push('health')
  if (!job.provided) missing.push('job')
  if (!rawTrace.provided) missing.push('trace')
  if (!route.provided) missing.push('route')
  // 健康回执读到了却没有版本，才单独记缺版本；健康回执本身缺失时已记 health。
  if (health.facts !== null && health.versions.bridge === null && !r.withheld.has('versions.bridge')) missing.push('versions.bridge')

  return {
    format: DIAGNOSTIC_FORMAT,
    versions: { bridge: health.versions.bridge, flash: health.versions.flash },
    simulation,
    stage: chosen.stage,
    breakpoint: chosen.breakpoint,
    next: { ...chosen.next },
    connection: health.facts,
    job: job.facts,
    trace,
    route: route.facts,
    errors: r.errors,
    unrecognizedErrors: r.unrecognized,
    missing,
    withheld: [...r.withheld].sort(),
    anomalies: [...r.anomalies].sort(),
  }
}

// ———————————————————————————— 导出上限 ————————————————————————————

/** doctor --report 连接和任务诊断部分的 UTF-8 硬字节上限（含末尾换行）。 */
export const MAX_DIAGNOSTIC_EXPORT_BYTES = 64 * 1024

/** doctor --report 附加的脱敏诊断 JSON。超过上限就抛 RangeError，由调用方报错，不写出残缺的文件。 */
export function diagnosticExportJson(report: unknown): string {
  const text = JSON.stringify(report, null, 2) + '\n'
  if (new TextEncoder().encode(text).byteLength > MAX_DIAGNOSTIC_EXPORT_BYTES) throw new RangeError('DIAGNOSTIC_TOO_LARGE')
  return text
}
