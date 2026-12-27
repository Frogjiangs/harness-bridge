/**
 * Pure data model, public error catalog, redaction helpers, and timeline builder for TraceView.
 *
 * Zero runtime or type dependencies on `@deepseek-ai/*`, React, the DOM, CSS, or Node built-ins:
 * - Only reads own properties `id`, `state`, `steps` (`phase`, `at`), `error`, `gap`, and `endpoint`.
 * - Whitelists canonical phases and known public error codes (Smart Flash 0.6.11 + Bridge 0.4.96);
 *   arbitrary unmapped strings (prompts, reasoning, paths, credentials) are never echoed.
 * - Separates waiting (`queued`, pre-start `waiting`) from execution (`running`, post-start `waiting`,
 *   `first-output`, terminal).
 * - Missing or invalid timestamps (`<= 0`, `NaN`, non-finite, clock skew) are explicitly marked as
 *   unknown and never shown as `0`.
 * - Timeouts are never presented as success, even when paired with `completed`.
 * - Uncertain or unknown states never encourage resending; users are directed to verify in DSH first.
 */

// Keep the standalone trace reader dependency-free. The panel installs its
// translator once. Each call reads the current locale, including after a toggle.
let translate = (text: string): string => text
export function setTraceLocalizer(fn: (text: string) => string): void {
  translate = fn
}

export type TracePhase =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'first-output'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'uncertain'
  | 'cancelled'

export interface TraceStep {
  phase: string
  at: number
}

export interface JobTrace {
  id: string
  state: string
  steps: Array<TraceStep>
  error?: string
  gap?: boolean
  endpoint?: string
}

export interface ReadonlyJobTrace {
  readonly id: string
  readonly state: string
  readonly steps: readonly TraceStep[]
  readonly error?: string
  readonly gap?: boolean
  readonly endpoint?: string
}

export type Tone = 'ok' | 'info' | 'warn' | 'err' | 'muted'
export type NormalizedState = TracePhase | 'timeout' | 'unknown'
export type TerminalPhase = 'completed' | 'failed' | 'uncertain' | 'cancelled'
export type StepKind = 'done' | 'ok' | 'active' | 'warn' | 'err' | 'muted' | 'pending' | 'missing' | 'skipped'
export type ExecPresence = 'entered' | 'never-entered' | 'unknown'

export interface ErrorSpec {
  readonly label: string
  readonly next: string
  readonly timeout?: true
  readonly preExec?: true
}

export interface ErrorFact {
  readonly known: boolean
  /** Public catalog or HTTP code only; unmapped raw strings are never kept. */
  readonly code: string | null
  readonly label: string
  readonly next: string
  readonly timeout: boolean
  readonly preExec: boolean
}

interface Milestone {
  seen: boolean
  at: number | null
}

export interface TimelineRow {
  readonly key: string
  readonly title: string
  readonly bucket: string
  readonly kind: StepKind
  readonly at: number | null
  readonly timeLabel: string
  readonly detail: string
}

export interface MetricItem {
  readonly key: string
  readonly label: string
  readonly value: string
  readonly tone?: Tone
}

export interface SummaryChip {
  readonly label: string
  readonly tone: Tone
}

export interface TraceModel {
  readonly safeId: string | null
  readonly state: NormalizedState
  readonly effectiveState: NormalizedState
  readonly statusLabel: string
  readonly tone: Tone
  readonly gap: boolean
  readonly isTimeout: boolean
  readonly hasConflict: boolean
  readonly digest: readonly string[]
  readonly metrics: readonly MetricItem[]
  readonly rows: readonly TimelineRow[]
  readonly errorStage: string | null
  readonly errorFact: ErrorFact | null
  readonly nextStep: string
  readonly nextTone: Tone
  readonly badges: readonly SummaryChip[]
  readonly compactFacts: readonly string[]
  readonly stuckKey: string | null
  readonly stuckStage: string | null
}

export const MAX_STEPS = 512
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/
const SECRET_PREFIX_RE = /^(?:(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs]|hf|npm|whsec)[-_]|(?:AKIA|ASIA|AIDA|AROA|AIza|eyJ|LTAI|AKLT))/i
/** Shorter wording for the compact details, per the 0.2.16 copy table. */
export const COMPACT_CAUSE: ReadonlyMap<string, string> = new Map([
  ['CANCEL_NOT_CONFIRMED', '取消没有得到确认'],
])
const ENDPOINT_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/@-]{0,63}$/
const HTTP_CODE_RE = /^(?:SERVICE_)?HTTP_(\d{3})$/

const VALID_PHASES: ReadonlySet<TracePhase> = new Set([
  'queued',
  'running',
  'waiting',
  'first-output',
  'cancelling',
  'completed',
  'failed',
  'uncertain',
  'cancelled',
])

const TERMINAL_PHASES: ReadonlySet<TerminalPhase> = new Set([
  'completed',
  'failed',
  'uncertain',
  'cancelled',
])

const TIMEOUT_STATES: ReadonlySet<string> = new Set([
  'timeout',
  'timed_out',
  'timed-out',
  'overdue',
])

const SPEC_AUTH: ErrorSpec = {
  label: '密钥失效',
  next: '该线路密钥无效或已失效，已暂停。请到 DSH「设置 → 模型」检查并更新密钥，改好后点 ↻ 刷新恢复。',
  preExec: true,
}

const SPEC_BILLING: ErrorSpec = {
  label: '余额不足',
  next: '该线路余额不足，已暂停。请在服务商充值或在 DSH 切换其他可用订阅线路。',
  preExec: true,
}

const SPEC_PERMISSION: ErrorSpec = {
  label: '没权限',
  next: '该线路账户没权限，已暂停。请在 DSH 检查账户权限或切换其他可用订阅线路。',
  preExec: true,
}

const SPEC_MODEL_NOT_FOUND: ErrorSpec = {
  label: '模型名不对',
  next: '该线路模型名不对，已暂停。请到 DSH「设置 → 模型」核对模型名，改好后点 ↻ 刷新恢复。',
  preExec: true,
}

const SPEC_QUOTA: ErrorSpec = {
  label: '订阅额度已用完',
  next: '当前线路额度已用完，桥接不会自动扣费；请等恢复后再试。',
  preExec: true,
}

const SPEC_PROTECTION_LINE: ErrorSpec = {
  label: '已到保护线',
  next: '当前订阅线路已到额度保护线，暂不继续派发。请等额度恢复或换用其他订阅线路。',
  preExec: true,
}

const SPEC_RATE_LIMITED: ErrorSpec = {
  label: '限流中',
  next: '当前线路限流中，请等恢复后再确认重试，避免连续重发。',
}

const SPEC_HTTP_408: ErrorSpec = {
  label: '上游响应超时（HTTP 408）',
  next: '上游响应超时，结果未知。请勿自动重发，先在 DSH 核对是否已有输出。',
  timeout: true,
}

const SPEC_HTTP_429: ErrorSpec = {
  label: '上游服务限流（HTTP 429）',
  next: '当前线路触发限流，请等待冷却后再确认重试，避免连续重发。',
}

const SPEC_HTTP_500: ErrorSpec = {
  label: '上游服务内部异常（HTTP 500）',
  next: '上游服务返回异常，请先在 DSH 核对是否已有部分输出，稍后再决定是否重试。',
}

const SPEC_HTTP_502: ErrorSpec = {
  label: '上游网关异常（HTTP 502）',
  next: '上游网关暂时不可用，请先在 DSH 核对是否已有部分输出，稍后再决定是否重试。',
}

const SPEC_HTTP_503: ErrorSpec = {
  label: '上游服务暂时不可用（HTTP 503）',
  next: '上游服务暂时不可用，请先在 DSH 核对是否已有部分输出，稍后再决定是否重试。',
}

const SPEC_HTTP_504: ErrorSpec = {
  label: '上游网关超时（HTTP 504）',
  next: '上游网关响应超时，结果未知。请勿自动重发，先在 DSH 核对是否已有输出。',
  timeout: true,
}

const SPEC_LINE_FAULT: ErrorSpec = {
  label: '线路暂时故障',
  next: '该订阅线路暂时故障，请勿盲目重发，先在 DSH 核对是否已有部分输出或步骤执行。',
}

const SPEC_NETWORK_ERROR: ErrorSpec = {
  label: '网络连接异常',
  next: '网络连接异常，请检查网络或代理，并先在 DSH 核对实际状态，不要重发。',
}

const SPEC_CONNECTION_RESET: ErrorSpec = {
  label: '上游连接被重置',
  next: '上游连接在确认结束前被重置，结果可能不明。请勿重发，先在 DSH 核对是否已有输出。',
}

/**
 * Public whitelist of bridge / desktop / subscription error codes (Smart Flash 0.6.11 + Bridge 0.4.96).
 * Unlisted strings are never echoed verbatim into the UI.
 */
export const ERROR_CATALOG: ReadonlyMap<string, ErrorSpec> = new Map<string, ErrorSpec>([
  // Timeouts — never treated as success
  ['TIMEOUT', {
    label: '执行超时',
    next: '任务已超时，不计为成功。请先在 DSH 核对已有输出与会话状态，切勿盲目重发。',
    timeout: true,
  }],
  ['TIMED_OUT', {
    label: '执行超时',
    next: '任务已超时，不计为成功。请先在 DSH 核对已有输出与会话状态，切勿盲目重发。',
    timeout: true,
  }],
  ['TIMEOUT_UNCONFIRMED', {
    label: '超时且取消未确认',
    next: '任务已超时且尚未收到 DSH 停止确认，不计为成功。请勿重发，先在 DSH 核对任务是否仍在运行及已有输出。',
    timeout: true,
  }],
  ['E_LINK_TIMEOUT', {
    label: '本地连接响应超时',
    next: '本地通道超时，任务实际结果未知，不计为成功。请勿重发，先按原任务号查询或在 DSH 核对。',
    timeout: true,
  }],
  ['ETIMEDOUT', {
    label: '连接超时',
    next: '连接超时，不计为成功。请勿重发，先按原任务号查询或在 DSH 核对结果。',
    timeout: true,
  }],
  ['UND_ERR_CONNECT_TIMEOUT', {
    label: '上游连接超时',
    next: '连接上游服务超时，不计为成功。请检查网络或代理，勿自动重发，先在 DSH 核对状态。',
    timeout: true,
  }],
  ['DEADLINE_EXCEEDED', {
    label: '已超过截止时间',
    next: '任务超过截止时间，不计为成功。请勿重发，先在 DSH 核对实际结果。',
    timeout: true,
  }],
  ['WAIT_TIMEOUT', {
    label: '等待事件超时',
    next: '仅等待回执超时，不代表任务成功或失败。请按原任务号查询或在 DSH 核对状态，不要重发。',
    timeout: true,
  }],
  ['REQUEST_TIMEOUT', {
    label: '请求执行超时',
    next: '请求超时，不计为成功。请勿自动重发，先在 DSH 核对是否已有输出。',
    timeout: true,
  }],
  ['UPSTREAM_TIMEOUT', {
    label: '上游响应超时',
    next: '上游响应超时，不计为成功。请勿自动重发，先在 DSH 核对是否已有输出。',
    timeout: true,
  }],
  ['MODEL_TIMEOUT', {
    label: '模型响应超时',
    next: '模型响应超时，不计为成功。请勿自动重发，先在 DSH 核对是否已有输出。',
    timeout: true,
  }],
  ['EXECUTION_TIMEOUT', {
    label: '执行阶段超时',
    next: '执行阶段超时，不计为成功。请勿自动重发，先在 DSH 核对是否已有输出。',
    timeout: true,
  }],

  // Uncertain / unconfirmed / interrupted states — never encourage resending
  ['CANCEL_NOT_CONFIRMED', {
    label: '取消没有得到确认',
    next: '取消请求已发出但没有得到确认，任务可能仍在运行。请勿重发，先在 DSH 核对任务已停止再操作。',
  }],
  ['PREVIOUS_OWNER_LOST', {
    label: 'DSH 中途退出过，这笔不知道做完没有',
    next: 'DSH 退出前这笔已经发出去，可能做完了也可能停在半路。先到对话里看它停了没有，确认停了再解除暂停，不要重发。',
  }],
  ['NO_CONFIRMED_ANSWER', {
    label: '未收到已确认的最终回答',
    next: '运行结束但未收到可确认的最终回答。请勿重发，先在 DSH 当前会话查看实际内容。',
  }],
  ['NO_PUBLIC_RESULT', {
    label: '未产出可公开的结果',
    next: '任务未返回可公开展示的文本结果。请勿重发，先在 DSH 当前会话中核对输出。',
  }],
  ['DISCONNECTED', {
    label: '本地连接中断',
    next: '连接断开不等于任务失败或完成。请勿重发，恢复连接后按原任务号查询或在 DSH 核对。',
  }],
  ['E_LINK_CLOSED', {
    label: '本地连接已关闭',
    next: '连接已关闭，不代表在途任务已完成或取消。请勿重发，按原任务号或在 DSH 核对结果。',
  }],
  ['E_LINK_DISCONNECTED', {
    label: '本地连接已断开',
    next: '本地连接已断开，不代表在途任务已完成或取消。请勿重发，恢复连接后按原任务号或在 DSH 核对结果。',
  }],
  ['LINK_LOST', {
    label: '本地连接已丢失',
    next: '连接已丢失，不代表在途任务已完成。请勿重发，重新配对后按原任务号或在 DSH 核对结果。',
  }],
  ['E_LINK_UNAVAILABLE', {
    label: '本地连接不可达',
    next: '当前无法连接到本地通道。请先检查 DSH 运行状态并按原任务号核对，切勿重发。',
  }],
  ['BRIDGE_CLOSED', {
    label: '桥接已关闭',
    next: '桥接关闭不等于在途任务已撤销。请勿重发，先在 DSH 会话中核对已有输出。',
  }],
  ['BRIDGE_STOPPED', {
    label: '桥接已停止',
    next: '桥接已停止，不代表在途任务已完成。请勿重发，先在 DSH 会话中核对状态。',
  }],
  ['BRIDGE_CLOSING', {
    label: '桥接正在关闭',
    next: '桥接正在关闭。请勿重发，先在 DSH 会话中核对已有输出。',
  }],
  ['BRIDGE_UNLOADED', {
    label: '桥接已卸载，结果待核实',
    next: '桥接在执行期间卸载，已发出的请求结果待核实。请重新启用后在 DSH 按原任务号核对结果，不要重发。',
  }],
  ['ACP_DISCONNECTED', {
    label: '执行进程中断，结果待核实',
    next: '执行进程退出时任务仍在执行，结果不明。请先核对实际结果，不要重发。',
  }],
  ['ACP_STOP_UNCONFIRMED', {
    label: '执行进程未确认停止',
    next: '执行进程没有确认停止，任务可能仍在运行。请先核对实际结果，不要重发。',
  }],
  ['WORKER_DISCONNECTED', {
    label: '执行进程已断开',
    next: '执行进程已断开，任务未发出。请重启桥接后再提交。',
    preExec: true,
  }],
  ['ACP_HANDSHAKE_FAILED', {
    label: '执行进程握手失败',
    next: '执行进程握手失败，任务未发出。请检查本地环境后重启桥接。',
    preExec: true,
  }],
  ['DEVICE_DETACHED', {
    label: '已记住的连接已断开',
    next: '已记住的连接已断开。请重新启动连接器后按原任务号核对，不要重发。',
  }],
  ['CLOSED', {
    label: '桥接正在关闭',
    next: '桥接正在关闭。请勿重发，先在 DSH 会话中核对已有输出。',
  }],
  ['PAIR_REVOKED', {
    label: '配对授权已撤销',
    next: '授权已撤销，在途任务请先在 DSH 核对结果；如需继续请重新配对，切勿盲目重发。',
  }],
  ['E_LINK_REVOKED', {
    label: '配对连接已被撤销',
    next: '连接已被撤销，在途任务请先在 DSH 核对；如需继续请重新配对，不要直接重发。',
  }],
  ['PAIR_EXPIRED', {
    label: '配对授权已过期',
    next: '授权已过期，原任务不会自动重发。请重新配对后按原任务号查询，切勿直接重发。',
  }],

  // Pre-execution refusals / queue / session / auth / host
  ['NOT_SENT', {
    label: '任务在发送执行前已停止',
    next: '任务尚未进入执行即已停止。如需执行，可在确认会话状态后新建请求。',
    preExec: true,
  }],
  ['JOURNAL_BUSY', {
    label: '任务记录暂时被占用',
    next: '任务记录暂时正忙。请稍后按原任务号核对，不要换号重发。',
    preExec: true,
  }],
  ['JOURNAL_UNAVAILABLE', {
    label: '任务记录写不进去，这个任务没有发出',
    next: '任务记录写不进去，这个任务没有发出。请检查磁盘空间和权限，再作为新任务提交。',
    preExec: true,
  }],
  ['TEXT_TOO_LONG', {
    label: '任务文本超过长度上限',
    next: '任务文本超过长度上限，本次未提交。请精简文本或拆成多个任务再提交。',
    preExec: true,
  }],
  ['WORKER_UNAVAILABLE', {
    label: 'DSH 没能新建工作会话，这笔没有发出',
    next: 'DSH 没能新建工作会话，这笔没有发出。不要往主会话补发需要上文的活；可以另开新的工作会话，把需要的上文写进去，换新请求号再提交。',
    preExec: true,
  }],
  ['PARALLEL_OFF', {
    label: '同时派多笔已关闭，这笔没有发出',
    next: '当前连接不能同时派多笔（开关已关闭，或仅限只能查看、临时配对），这笔没有发出。可以在 DSH 开启并行，或只发单笔任务。',
    preExec: true,
  }],
  ['FOLDERS_OFF', {
    label: '「T3 可以自己选文件夹」已关，这笔没有继续',
    next: '要让 T3 在别的文件夹里干活，请到桥接面板的「连接与授权」里打开「T3 可以自己选文件夹」。',
  }],
  ['FOLDER_NOT_FOUND', {
    label: '找不到 T3 指定的文件夹，这笔没有发出',
    next: 'T3 指定的文件夹不存在或打不开，这笔没有发出。请让 T3 核对完整路径后重新提交。',
    preExec: true,
  }],
  ['FOLDER_NOT_ALLOWED', {
    label: '这个文件夹不能交给 T3，这笔没有发出',
    next: '整个硬盘、整个用户文件夹、放设置的文件夹（比如 .claude）、DSH 和系统的文件夹、网络位置都不能指定，这笔没有发出。请让 T3 换成具体的项目文件夹。',
    preExec: true,
  }],
  ['OWNER_JOINED', {
    label: '已执行，用户中途加了话',
    next: '用户在中途加了话，后面的回答不转给 T3。请到 DSH 对话里查看完整结果，不要自动重发。',
  }],
  ['EMPTY_ANSWER', {
    label: '已执行，但没有给出正文',
    next: '本轮已执行但未返回可公开正文。请先到 DSH 对话里核对回答，不要直接重提。',
  }],
  ['REQUEST_USED_ELSEWHERE', {
    label: '这个请求号在另一个会话里用过，这次没有提交',
    next: '这个请求号在另一个会话里用过，这次没有提交。',
    preExec: true,
  }],
  ['QUEUE_FULL', {
    label: '任务队列已满',
    next: '队列已满，本次请求未被受理。请等待现有任务完成后再试。',
    preExec: true,
  }],
  ['SESSION_BUSY', {
    label: '等会话空闲超时，未发出',
    next: '等会话空闲超过了时限，没有发出。要继续，请换一个新的请求号再交。',
    preExec: true,
  }],
  ['BUSY', {
    label: '当前会话正忙',
    next: '会话正忙，请等待当前轮次空闲后再操作。',
    preExec: true,
  }],
  ['SESSION_MUST_RECONCILE', {
    label: '会话存在待核实任务，已暂停接收新任务',
    next: '请先在 DSH 核实此前不确定任务已停止并解除会话暂停，再发起新任务。',
    preExec: true,
  }],
  ['SESSION_NOT_READY', {
    label: '目标会话未就绪',
    next: '请在 DSH 确认目标根会话已打开且处于可用状态后再试。',
    preExec: true,
  }],
  ['SESSION_NOT_LIVE', {
    label: '会话未在运行',
    next: '请在 DSH 打开目标会话后再试。',
    preExec: true,
  }],
  ['SESSION_CLOSED', {
    label: '会话已关闭',
    next: '原会话已关闭，请在 DSH 确认会话状态后再操作。',
  }],
  ['SESSION_MISMATCH', {
    label: '目标会话不匹配',
    next: '请求会话与当前绑定会话不一致，请核对当前打开的 DSH 会话。',
    preExec: true,
  }],
  ['NOT_ROOT_SESSION', {
    label: '仅支持根会话（子代理会话不可用）',
    next: '请切换回普通根会话后再使用桥接。',
    preExec: true,
  }],
  ['NOT_ORDINARY_SESSION', {
    label: '当前会话类型不支持桥接',
    next: '请切换至普通根会话后再试。',
    preExec: true,
  }],
  ['UNPAIRED', {
    label: '尚未完成配对',
    next: '请先在 DSH 面板完成本会话配对后再操作。',
    preExec: true,
  }],
  ['PAIR_REQUIRED', {
    label: '尚未完成配对',
    next: '请先在 DSH 面板完成本会话配对后再操作。',
    preExec: true,
  }],
  ['LINK_FAILED', {
    label: '配对连接未完成',
    next: '配对未能完成，请重新发起配对并在 DSH 面板确认。',
    preExec: true,
  }],
  ['STALE_PAIR', {
    label: '配对请求已失效',
    next: '请重新发起配对，并由本人在 DSH 面板输入最新六位校验码。',
    preExec: true,
  }],
  ['E_LINK_REJECTED', {
    label: '配对请求被拒绝或超时未确认',
    next: '请确认由本人发起后重新配对，并在 DSH 面板核对校验码。',
    preExec: true,
  }],
  ['READ_ONLY', {
    label: '当前连接为只读权限',
    next: '只读连接仅可查看状态；如需发送或取消，请断开后重新配对并手动勾选发送权限。',
    preExec: true,
  }],
  ['NOT_AUTHORIZED', {
    label: '操作未获当前连接授权',
    next: '当前连接无权执行此操作，请检查配对权限设置。',
    preExec: true,
  }],
  ['ACTION_NOT_ALLOWED', {
    label: '当前连接不允许该操作',
    next: '该请求超出桥接允许范围，请确认发送权限及输入类型。',
    preExec: true,
  }],
  ['LOCAL_CONTROL_ONLY', {
    label: '仅限本机控制端操作',
    next: '该控制动作只能在 DSH 本机面板执行。',
    preExec: true,
  }],
  ['BOUND_SESSION_ONLY', {
    label: '仅允许操作已绑定的当前会话',
    next: '桥接仅作用于已配对的单个会话，请勿跨会话提交。',
    preExec: true,
  }],
  ['NOT_ENABLED', {
    label: '当前会话尚未启用桥接',
    next: '请先在 DSH 面板启用当前会话的桥接。',
    preExec: true,
  }],
  ['ALREADY_ENABLED', {
    label: '当前会话已启用桥接',
    next: '请刷新面板状态并使用已有连接名配对。',
    preExec: true,
  }],
  ['FLASH_UNAVAILABLE', {
    label: 'Smart Flash 未加载',
    next: '当前未加载 Smart Flash 插件，暂无法执行真实订阅任务。请在 DSH 启用后点 ↻ 刷新。',
    preExec: true,
  }],
  ['HOST_NOT_LOADED', {
    label: '桥接宿主未加载',
    next: '请确认 DSH 已启用 Harness Bridge 插件并刷新或重启后再试。',
    preExec: true,
  }],
  ['CAPABILITY_UNAVAILABLE', {
    label: '宿主缺少执行所需能力',
    next: '当前宿主缺少执行任务所需能力，请在 DSH 诊断中核对并启用后点 ↻ 刷新。',
    preExec: true,
  }],
  ['E_LINK_BUSY', {
    label: '本地通道请求繁忙',
    next: '当前通道繁忙，请稍后按原任务号查询状态，不要重复提交。',
  }],
  ['TOO_MANY_SUBSCRIBERS', {
    label: '同时等待该任务的订阅过多',
    next: '请减少重复等待并按原任务号查询状态。',
  }],
  ['E_LINK_CANCELLED', {
    label: '本地连接请求已取消',
    next: '通道请求已取消；如任务可能已受理，请先按原任务号核对状态。',
  }],
  ['E_LINK_PROTOCOL', {
    label: '本地通道协议校验失败',
    next: '本地加密通道校验失败，请重新建立连接后按原任务号核对。',
  }],
  ['E_LINK_FRAME', {
    label: '本地通道数据帧异常',
    next: '通信帧大小或格式超出限制，请按原任务号核对状态。',
  }],
  ['E_LINK_REMOTE', {
    label: '对端返回执行异常',
    next: '执行端返回异常，请先在 DSH 核对实际状态，不要盲目重发。',
  }],
  ['E_LINK_IN_USE', {
    label: '本地通道名称已被占用',
    next: '请检查是否有其他实例占用同一连接名，或更换会话别名后重试。',
    preExec: true,
  }],
  ['E_LINK_NAME', {
    label: '本地连接名格式无效',
    next: '请使用面板生成的完整连接名重新配对。',
    preExec: true,
  }],
  ['E_LINK_OPTIONS', {
    label: '连接参数无效',
    next: '请检查调用参数后重试。',
    preExec: true,
  }],
  ['SECURITY_DISABLED', {
    label: '宿主缺少桥接所需的安全接口',
    next: '当前宿主环境未提供完整安全边界，暂无法通过桥接执行。',
    preExec: true,
  }],
  ['PERMISSION_BYPASS', {
    label: '会话权限为「完全权限」，已被拦截',
    next: '请在 DSH 将本会话权限切回「只能查看」或「工作区内修改」后再试。',
    preExec: true,
  }],
  ['PERMISSION_UNVERIFIED', {
    label: '未能核实会话权限',
    next: '请在 DSH 把会话权限设为「只能查看」或「工作区内修改」后再试。',
    preExec: true,
  }],
  ['EFFORT_NOT_SUPPORTED', {
    label: '当前模型不支持指定推理强度',
    next: '请在 DSH 模型菜单选 Low、High 或 Max 后再试。',
    preExec: true,
  }],

  // Route, model, subscription & Smart Flash 0.6.11 live adapter codes
  ['ROUTE_CHANGED', {
    label: '会话模型或线路已切换，请求被拦截',
    next: '请在 DSH 确认已选择允许的智能订阅模型，核对会话后再决定是否重新提交。',
  }],
  ['DESKTOP_AGENT_ROUTE_BLOCKED', {
    label: '目标线路不在许可范围内，已提前拦截',
    next: '请检查会话所选模型线路是否符合桥接许可策略。',
  }],
  ['NOT_SIMULATION_ROUTE', {
    label: '当前模型不在桥接服务范围内',
    next: '请在 DSH 模型选择中切换至受支持的模型后再试。',
    preExec: true,
  }],
  ['SIMULATION_UNVERIFIED', {
    label: '未能核实当前模型线路',
    next: '请刷新面板并确认对应订阅或模拟插件已正常加载。',
    preExec: true,
  }],
  ['ROUTE_UNAVAILABLE', {
    label: '路由服务暂不可用',
    next: '请检查 Smart Flash 订阅服务是否已加载且线路可用。',
    preExec: true,
  }],
  ['ROUTE_REFUSED', {
    label: '路由切换请求被拒绝',
    next: '请确认所选线路处于可用状态且会话空闲。',
    preExec: true,
  }],
  ['INVALID_ROUTE', {
    label: '指定的线路无效',
    next: 'T3 只能指定订阅线路或自动模式。只想用订阅，请确认 Smart Flash 的官方余额已关闭。',
    preExec: true,
  }],
  ['LIVE_VIEW_INVALID', {
    label: '订阅状态视图无效',
    next: '未能读取有效的 Smart Flash 订阅视图，请刷新面板或在 DSH 查看 Smart Flash 状态。',
    preExec: true,
  }],
  ['SUBSCRIPTION_UNAVAILABLE', {
    label: '订阅服务未加载或暂不可用',
    next: '请确认 Smart Flash 订阅插件已启用后再试。',
    preExec: true,
  }],
  ['SMART_FLASH_SUBSCRIPTION_UNAVAILABLE', {
    label: '订阅服务未加载或暂不可用',
    next: '请确认 Smart Flash 订阅插件已启用后再试。',
    preExec: true,
  }],
  ['SUBSCRIPTION_RELOADED', {
    label: 'Smart Flash 已重载',
    next: 'Smart Flash 在执行期间重载，请先在 DSH 按原任务号核对结果，不要重发。',
  }],
  ['SUBSCRIPTION_EXHAUSTED', {
    label: '订阅额度已用完',
    next: '订阅额度已用完，请等待额度窗口恢复或在 DSH 换用其他订阅线路；如前面已有步骤执行，请先在 DSH 核对。',
  }],
  ['MODE_NARROWED', {
    label: '权限中途调低，任务已停下',
    next: '你调低了会话权限，这笔任务和它派出的子代理一起停了。前面的步骤可能已经执行，请先到对话里核对。',
  }],
  ['SUBSCRIPTION_ONLY', {
    label: '当前线路不能用于这笔任务',
    next: '请先在 DSH 核对任务进度。只用订阅时，在 Smart Flash 关闭官方余额并选用订阅线路。',
  }],
  ['SUBSCRIPTION_NOT_CONFIGURED', {
    label: '还没接入订阅账号',
    next: '请先到 DSH「设置 → 模型」添加订阅账号后再试。',
    preExec: true,
  }],
  ['PROVIDER_NOT_CONFIGURED', {
    label: '还没接入订阅账号',
    next: '请先到 DSH「设置 → 模型」添加订阅账号后再试。',
    preExec: true,
  }],
  ['PROVIDER_REMOVED', {
    label: '供应商已从 DSH 移除',
    next: '该线路对应的供应商已从 DSH 移除。请到 DSH「设置 → 模型」重新配置或换用其他订阅线路。',
    preExec: true,
  }],
  ['SMART_FLASH_LIVE_NO_ROUTE', {
    label: '当前没有可用的订阅线路',
    next: '请在 DSH 打开 Smart Flash 查看线路状态；如前面已有步骤执行，请先在 DSH 核对，不要直接重提。',
  }],
  ['SMART_FLASH_LIVE_BUSY', {
    label: '上一条请求尚未结束',
    next: '当前会话上一条订阅请求尚未结束，本次未发出。请等它结束后再试。',
    preExec: true,
  }],
  ['SMART_FLASH_LIVE_CLOSED', {
    label: '智能订阅已停用或更新',
    next: '智能订阅在执行期间停用或更新，任务已停止且不会自动重发。请勿重发，先在 DSH 核对结果。',
  }],
  ['SMART_FLASH_LIVE_BROKEN', {
    label: '订阅线路输出中途断开',
    next: '订阅线路在回答中途断开，结果待核实。请勿重发，先在 DSH 核对是否已有输出。',
  }],
  ['SMART_FLASH_LIVE_DIRECT_STREAM', {
    label: '请求未经过订阅路由器，已拦截',
    next: '请求未经过 Smart Flash 订阅路由器，已被安全拦截。请刷新面板并在 DSH 检查插件状态。',
    preExec: true,
  }],
  ['SMART_FLASH_LIVE_NO_SESSION', {
    label: '请求缺少会话标识，已拦截',
    next: '请求缺少关联的 DSH 会话标识，未被发出。请在 DSH 核对会话状态后再试。',
    preExec: true,
  }],
  ['SMART_FLASH_LIVE_CAPABILITY', {
    label: '请求能力超出订阅线路范围',
    next: '当前请求所需能力超出所选订阅线路的支持范围，未被发出。请在 DSH 核对模型与设置。',
    preExec: true,
  }],
  ['SMART_FLASH_LIVE_HISTORY', {
    label: '会话历史不能切换到该订阅线路',
    next: '当前会话历史无法回放到该订阅线路，本次未发出。请换回原线路或在 DSH 新开会话后再试。',
    preExec: true,
  }],
  ['SMART_FLASH_LIVE_ENDPOINT', {
    label: '目标端点不在已许可的订阅范围内',
    next: '目标端点不在 Smart Flash 许可的订阅范围内，已被拦截。请在 DSH 核对订阅配置。',
    preExec: true,
  }],
  ['SMART_FLASH_LIVE_UNLICENSED', {
    label: '实际请求与订阅租约不匹配，已拦截',
    next: '物理发送与订阅租约不匹配，已被安全拦截。请先在 DSH 核对会话状态，不要重发。',
    preExec: true,
  }],
  ['SMART_FLASH_LIVE_NOT_ADMITTED', {
    label: '订阅线路准入校验未通过',
    next: '订阅线路在发出前未通过准入校验，本次未发出。请刷新 Smart Flash 线路状态后再试。',
    preExec: true,
  }],
  ['SMART_FLASH_LIVE_UNVERIFIED', {
    label: '订阅响应未通过安全校验',
    next: '订阅响应未通过安全校验，结果待核实。请勿重发，先在 DSH 核对会话内容。',
  }],
  ['NOT_CONFIGURED', {
    label: '未接入订阅账号',
    next: '请先到 DSH「设置 → 模型」添加订阅账号后再试。',
    preExec: true,
  }],
  ['METER_UNAVAILABLE', {
    label: '读取失败 · 点 ↻ 重试',
    next: '订阅用量暂时读不到，请点 ↻ 重试后再操作。',
    preExec: true,
  }],
  ['INCLUDED_USAGE_UNKNOWN', {
    label: '额度查不到',
    next: '暂无法确认剩余额度，请点 ↻ 刷新后再试。',
    preExec: true,
  }],
  ['INSUFFICIENT_INCLUDED_ALLOWANCE', {
    label: '订阅额度已用完',
    next: '请等额度恢复或换用其他订阅线路。只用订阅时，请保持 Smart Flash 的官方余额关闭。',
    preExec: true,
  }],
  ['QUOTA_EXCEEDED', SPEC_QUOTA],
  ['QUOTA', SPEC_QUOTA],
  ['ACCOUNT_QUOTA', SPEC_QUOTA],
  ['INSUFFICIENT_CREDITS', SPEC_QUOTA],
  ['QUOTA_LOW', SPEC_QUOTA],
  ['PROTECTION_LINE', SPEC_PROTECTION_LINE],
  ['AT_PROTECTION_LINE', SPEC_PROTECTION_LINE],
  ['RATE_LIMITED', SPEC_RATE_LIMITED],
  ['RATE_LIMIT', SPEC_RATE_LIMITED],

  // Auth, billing, permission, region, model & HTTP status codes
  ['HTTP_401', SPEC_AUTH],
  ['SERVICE_HTTP_401', SPEC_AUTH],
  ['AUTH', SPEC_AUTH],
  ['AUTH_FAILED', SPEC_AUTH],
  ['UNAUTHORIZED', SPEC_AUTH],
  ['INVALID_API_KEY', SPEC_AUTH],
  ['INVALID_CREDENTIAL', SPEC_AUTH],
  ['MISSING_CREDENTIAL', {
    label: '未填写密钥',
    next: '该线路尚未填写密钥或格式有误，已暂停。请到 DSH「设置 → 模型」核对密钥，改好后点 ↻ 刷新恢复。',
    preExec: true,
  }],
  ['ACCOUNT_SIGN_IN_REQUIRED', {
    label: 'DeepSeek 登录已过期',
    next: 'DeepSeek 账号登录已过期，官方余额已暂停。请重新登录 DeepSeek 账号后再试。',
    preExec: true,
  }],
  ['ACCOUNT_SIGNED_OUT', {
    label: 'DeepSeek 账号已退出登录',
    next: 'DeepSeek 账号已退出登录，官方余额暂不可用。请重新登录 DeepSeek 账号后再试。',
    preExec: true,
  }],
  ['HTTP_402', SPEC_BILLING],
  ['SERVICE_HTTP_402', SPEC_BILLING],
  ['INSUFFICIENT_BALANCE', SPEC_BILLING],
  ['PAYMENT_REQUIRED', SPEC_BILLING],
  ['BILLING', SPEC_BILLING],
  ['OFFICIAL_BALANCE_INSUFFICIENT', {
    label: '官方余额不足',
    next: 'DeepSeek 官方余额不足，已暂停。请在官方账户充值或在 DSH 切换其他可用订阅线路。',
    preExec: true,
  }],
  ['PAYG_NOT_APPROVED', {
    label: '按量付费未启用',
    next: '该按量付费线路未启用，桥接不会自动扣费。请改用订阅线路，或在 DSH 核对 Smart Flash 设置。',
    preExec: true,
  }],
  ['HTTP_403', SPEC_PERMISSION],
  ['SERVICE_HTTP_403', SPEC_PERMISSION],
  ['FORBIDDEN', SPEC_PERMISSION],
  ['PERMISSION_DENIED', SPEC_PERMISSION],
  ['REGION_UNAVAILABLE', {
    label: '没权限（地区不可用）',
    next: '该线路所在工作区未开放当前地区权限，已暂停。请到服务商工作区隐私设置允许全球节点，或在 DSH 切换其他可用订阅线路，处理后点 ↻ 刷新。',
    preExec: true,
  }],
  ['HTTP_404', SPEC_MODEL_NOT_FOUND],
  ['SERVICE_HTTP_404', SPEC_MODEL_NOT_FOUND],
  ['MODEL_NOT_FOUND', SPEC_MODEL_NOT_FOUND],
  ['HTTP_408', SPEC_HTTP_408],
  ['SERVICE_HTTP_408', SPEC_HTTP_408],
  ['HTTP_429', SPEC_HTTP_429],
  ['SERVICE_HTTP_429', SPEC_HTTP_429],
  ['HTTP_500', SPEC_HTTP_500],
  ['SERVICE_HTTP_500', SPEC_HTTP_500],
  ['HTTP_502', SPEC_HTTP_502],
  ['SERVICE_HTTP_502', SPEC_HTTP_502],
  ['HTTP_503', SPEC_HTTP_503],
  ['SERVICE_HTTP_503', SPEC_HTTP_503],
  ['HTTP_504', SPEC_HTTP_504],
  ['SERVICE_HTTP_504', SPEC_HTTP_504],

  // Upstream transport / fault / empty response / execution errors
  ['UPSTREAM_UNAVAILABLE', {
    label: '上游服务暂时不可用',
    next: '上游服务暂时不可用或连接失败。请先在 DSH 核对是否已有部分步骤执行，稍后再决定是否换新请求号重发。',
  }],
  ['ROUTE_FAULT', SPEC_LINE_FAULT],
  ['LINE_FAULT', SPEC_LINE_FAULT],
  ['NETWORK_ERROR', SPEC_NETWORK_ERROR],
  ['NETWORK', SPEC_NETWORK_ERROR],
  ['CONNECT', {
    label: '无法连接到服务商',
    next: '未能连接到服务商，任务未发出。请检查网络或代理后再试。',
    preExec: true,
  }],
  ['TRANSPORT', {
    label: '网络传输异常',
    next: '网络传输中断或连不上服务商，请勿重发，先检查网络并在 DSH 核对实际状态。',
  }],
  ['CONNECTION_RESET', SPEC_CONNECTION_RESET],
  ['ECONNRESET', SPEC_CONNECTION_RESET],
  ['EMPTY_RESPONSE', {
    label: '上游未返回有效回答',
    next: '上游服务未返回有效正文即结束。请勿重发，先在 DSH 对话里核对实际内容。',
  }],
  ['INVALID_TOOL_ARGUMENTS', {
    label: '模型调用工具参数不完整',
    next: '模型调用工具时缺少必要参数，该步未执行。请勿重发，先在 DSH 核对当前会话状态。',
  }],
  ['SERVER', {
    label: '上游服务内部异常',
    next: '上游服务返回异常，请勿重发，先在 DSH 核对是否已有部分输出。',
  }],
  ['PI_AI_ERROR', {
    label: '上游模型接口异常',
    next: '上游模型接口返回异常，请勿重发，先在 DSH 核对是否已有部分输出。',
  }],
  ['ABORTED', {
    label: '请求已中止',
    next: '本次请求在执行过程中被中止。请勿重发，先在 DSH 核对已有输出与状态。',
  }],
  ['CONTEXT_WINDOW_EXCEEDED', {
    label: '输入超出模型上下文长度上限',
    next: '当前输入超过模型上下文上限。请精简任务文本或新开会话后再提交。',
    preExec: true,
  }],
  ['STREAM_CLOSED', {
    label: '上游输出流中途断开',
    next: '上游连接在确认结束前断开，结果未知。请勿自动重发，先在 DSH 核对是否已有输出。',
  }],
  ['FLASH_1214_NOT_CONFIRMED', {
    label: '未确认 Flash 1214 模型快照',
    next: '请在 DSH 核对 Smart Flash 订阅配置与模型绑定。',
    preExec: true,
  }],
  ['MODEL_NOT_CONFIGURED', {
    label: '供应商未配置该模型',
    next: '请在 DSH 检查供应商模型配置。',
    preExec: true,
  }],
  ['PROVIDER_CHANGED', {
    label: '供应商配置已发生变化',
    next: '请刷新并核对供应商配置后再试。',
    preExec: true,
  }],
  ['INVALID_PROVIDER_BINDING', {
    label: '供应商绑定配置无效',
    next: '请在 DSH 修正供应商绑定配置后再试。',
    preExec: true,
  }],
  ['UNAPPROVED_PROVIDER_TARGET', {
    label: '供应商目标不在允许范围内',
    next: '请求已被策略拦截，请检查供应商目标配置。',
    preExec: true,
  }],
  ['TURN_REFUSED', {
    label: '本轮请求被策略拒绝',
    next: '本次请求未被执行，请确认输入与会话条件后再决定是否重新提交。',
    preExec: true,
  }],
  ['TURN_NOT_ENTERED', {
    label: '请求未能进入执行轮次',
    next: '本轮未进入执行，请核对会话状态后决定是否重新提交。',
    preExec: true,
  }],
  ['DISCARDED_BY_HOST', {
    label: '请求在排队时被宿主丢弃',
    next: '请求未进入执行即被宿主丢弃，请确认会话状态后再试。',
    preExec: true,
  }],
  ['CONTROL_NOT_ACCEPTED', {
    label: '桥接不接受斜杠控制指令',
    next: '请改用普通文本提问，控制指令请在 DSH 面板操作。',
    preExec: true,
  }],
  ['INVALID_REQUEST', {
    label: '请求格式不符合校验要求',
    next: '请检查请求内容是否为有效纯文本并在长度限制内。',
    preExec: true,
  }],
  ['TURN_FAILED', {
    label: '本轮执行失败',
    next: '任务执行失败，桥接不会自动重发。请先在 DSH 核对会话记录，再决定是否重新提交。',
  }],
  ['BACKEND_ERROR', {
    label: '执行后端发生异常',
    next: '执行端异常结束，桥接不会自动重发。请先在 DSH 核对实际输出与会话状态。',
  }],
  ['SUBMIT', {
    label: '提交至会话队列失败',
    next: '提交时发生异常，请先在 DSH 确认该请求未进入会话后再决定是否重试。',
  }],
  ['WITHDRAW_FAILED', {
    label: '未能确认撤回排队消息',
    next: '请勿重发，先在 DSH 当前会话核对排队消息与输出状态。',
  }],
  ['UNKNOWN_JOB', {
    label: '未找到对应任务记录',
    next: '请核对任务编号及当前打开的会话是否正确。',
  }],
  ['UNKNOWN', {
    label: '未知错误',
    next: '发生未知错误，请勿自动重发，先在 DSH 核对会话实际结果。',
  }],
])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

function validTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function safeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || !SAFE_ID_RE.test(trimmed) || SECRET_PREFIX_RE.test(trimmed)) return null
  return trimmed
}

export function safeEndpoint(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || !ENDPOINT_RE.test(trimmed) || SECRET_PREFIX_RE.test(trimmed)) return null
  return trimmed
}

export function resolveCompactEndpoint(endpoint: unknown, trace: unknown): string | null {
  return safeEndpoint(endpoint) ?? (isRecord(trace) ? safeEndpoint(own(trace, 'endpoint')) : null)
}

function normalizePhase(value: unknown): TracePhase | null {
  if (typeof value !== 'string') return null
  const key = value.trim().toLowerCase()
  return VALID_PHASES.has(key as TracePhase) ? (key as TracePhase) : null
}

function normalizeState(value: unknown): NormalizedState {
  if (typeof value !== 'string') return 'unknown'
  const key = value.trim().toLowerCase()
  if (VALID_PHASES.has(key as TracePhase)) return key as TracePhase
  if (TIMEOUT_STATES.has(key)) return 'timeout'
  return 'unknown'
}

export function normalizeErrorCode(raw: string): string {
  return raw.trim().toUpperCase().replaceAll('-', '_')
}

export function traceErrorLabel(code: string): string | undefined {
  const label = ERROR_CATALOG.get(normalizeErrorCode(code))?.label
  return label === undefined ? undefined : translate(label)
}

export function classifyError(raw: unknown): ErrorFact | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null

  const upper = normalizeErrorCode(trimmed)
  const known = ERROR_CATALOG.get(upper)
  if (known !== undefined) {
    return {
      known: true,
      code: upper,
      label: translate(known.label),
      next: translate(known.next),
      timeout: known.timeout === true,
      preExec: known.preExec === true,
    }
  }

  const http = HTTP_CODE_RE.exec(upper)
  if (http !== null) {
    const code = Number(http[1])
    if (code === 408 || code === 504) {
      return {
        known: true,
        code: upper,
        label: translate(`上游服务超时（HTTP ${code}）`),
        next: translate('上游服务响应超时，不计为成功。请勿自动重发，先在 DSH 核对是否已有输出。'),
        timeout: true,
        preExec: false,
      }
    }
    if (code === 429) {
      return {
        known: true,
        code: upper,
        label: translate('上游服务限流（HTTP 429）'),
        next: translate('当前线路触发限流，请等待冷却后确认再试，避免连续重发。'),
        timeout: false,
        preExec: false,
      }
    }
    if (code === 401 || code === 403) {
      return {
        known: true,
        code: upper,
        label: translate(`上游鉴权失败（HTTP ${code}）`),
        next: translate('上游鉴权未通过，请在 DSH 检查订阅凭据配置。'),
        timeout: false,
        preExec: true,
      }
    }
    if (code >= 500 && code <= 599) {
      return {
        known: true,
        code: upper,
        label: translate(`上游服务异常（HTTP ${code}）`),
        next: translate('上游服务返回异常，请先在 DSH 核对是否已有部分输出，再手动决定是否重试。'),
        timeout: false,
        preExec: false,
      }
    }
    if (code >= 400 && code <= 499) {
      return {
        known: true,
        code: upper,
        label: translate(`上游请求被拒绝（HTTP ${code}）`),
        next: translate('上游拒绝了本次请求，请核对配置与输入后再决定是否重新提交。'),
        timeout: false,
        preExec: false,
      }
    }
  }

  return {
    known: false,
    code: null,
    label: translate('未公开错误原因（原始详情已隐藏）'),
    next: translate('发生未归类错误，原始信息已按隐私规则隐藏。请勿自动重发，先在 DSH 核对会话实际状态。'),
    timeout: false,
    preExec: false,
  }
}

export function formatClock(at: number): string {
  const date = new Date(at)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  const ms = String(date.getMilliseconds()).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${ms}`
}

export function formatClockShort(at: number): string {
  return formatClock(at).slice(0, 8)
}

export function formatDuration(ms: number): string {
  if (ms === 0) return '<1 ms'
  if (ms < 1_000) return `${Math.round(ms)} ms`
  if (ms < 60_000) {
    const sec = ms / 1_000
    const text = (sec < 10 ? sec.toFixed(2) : sec.toFixed(1)).replace(/\.?0+$/, '')
    return translate(`${text} 秒`)
  }
  const totalSec = Math.floor(ms / 1_000)
  const hours = Math.floor(totalSec / 3_600)
  const minutes = Math.floor((totalSec % 3_600) / 60)
  const seconds = totalSec % 60
  if (hours > 0) {
    if (minutes > 0 && seconds > 0) return translate(`${hours} 小时 ${minutes} 分 ${seconds} 秒`)
    if (minutes > 0) return translate(`${hours} 小时 ${minutes} 分`)
    return translate(`${hours} 小时`)
  }
  return seconds > 0 ? translate(`${minutes} 分 ${seconds} 秒`) : translate(`${minutes} 分`)
}

type DiffResult =
  | { kind: 'ok'; ms: number; text: string }
  | { kind: 'skew'; text: string }
  | { kind: 'missing'; text: string }

function diffMs(start: number | null, end: number | null): DiffResult {
  if (start === null || end === null) return { kind: 'missing', text: '未知' }
  const delta = end - start
  if (!Number.isFinite(delta) || delta < 0) return { kind: 'skew', text: '未知（时间异常）' }
  return { kind: 'ok', ms: delta, text: formatDuration(delta) }
}

function pickEarliest(current: Milestone, at: number | null): Milestone {
  if (!current.seen) return { seen: true, at }
  if (at === null) return current
  if (current.at === null || at < current.at) return { seen: true, at }
  return current
}

function pickLatest(current: Milestone, at: number | null): Milestone {
  if (!current.seen) return { seen: true, at }
  if (at === null) return current
  if (current.at === null || at >= current.at) return { seen: true, at }
  return current
}

export function formatWait(ms: number): string {
  if (ms < 1_000) return translate('已等 <1 秒')
  if (ms < 120_000) return translate(`已等 ${Math.round(ms / 1_000)} 秒`)
  return translate(`已等 ${formatDuration(ms)}`)
}

export function buildTraceModel(raw: unknown, now = Date.now(), stopConfirmed = false): TraceModel | null {
  if (!isRecord(raw)) return null

  const id = safeId(own(raw, 'id'))
  const state = normalizeState(own(raw, 'state'))
  const confirmed = stopConfirmed && state === 'uncertain'
  const gap = own(raw, 'gap') === true
  const errorFact = classifyError(own(raw, 'error'))

  let queued: Milestone = { seen: false, at: null }
  let running: Milestone = { seen: false, at: null }
  let firstOutput: Milestone = { seen: false, at: null }
  let waiting: Milestone = { seen: false, at: null }
  let runningIndex = -1
  let waitingIndex = -1
  let cancelling: Milestone = { seen: false, at: null }
  let terminal: Milestone = { seen: false, at: null }
  let terminalPhase: TerminalPhase | null = null
  const terminalByPhase = new Map<TerminalPhase, Milestone>()

  const rawSteps = own(raw, 'steps')
  if (Array.isArray(rawSteps)) {
    const limit = Math.min(rawSteps.length, MAX_STEPS)
    for (let i = 0; i < limit; i++) {
      const entry = rawSteps[i]
      if (!isRecord(entry)) continue
      const phase = normalizePhase(own(entry, 'phase'))
      if (phase === null) continue
      const at = validTimestamp(own(entry, 'at'))
      switch (phase) {
        case 'queued':
          queued = pickEarliest(queued, at)
          break
        case 'running':
          if (runningIndex < 0) runningIndex = i
          running = pickEarliest(running, at)
          break
        case 'first-output':
          firstOutput = pickEarliest(firstOutput, at)
          break
        case 'waiting':
          if (waitingIndex < 0) waitingIndex = i
          waiting = pickEarliest(waiting, at)
          break
        case 'cancelling':
          cancelling = pickEarliest(cancelling, at)
          break
        case 'completed':
        case 'failed':
        case 'uncertain':
        case 'cancelled': {
          const prev = terminalByPhase.get(phase) ?? { seen: false, at: null }
          terminalByPhase.set(phase, pickLatest(prev, at))
          const nextTerminal = pickLatest(terminal, at)
          if (!terminal.seen || at === null || terminal.at === null || at >= terminal.at) {
            terminalPhase = phase
          }
          terminal = nextTerminal
          break
        }
      }
    }
  }

  // Prefer the terminal milestone matching trace.state when present among recorded steps.
  if (TERMINAL_PHASES.has(state as TerminalPhase)) {
    const matched = terminalByPhase.get(state as TerminalPhase)
    if (matched !== undefined) {
      terminal = matched
      terminalPhase = state as TerminalPhase
    }
  }

  const isTimeout = state === 'timeout' || errorFact?.timeout === true
  const hasTerminalConflict =
    state === 'completed'
    && (terminalByPhase.has('failed') || terminalByPhase.has('uncertain') || terminalByPhase.has('cancelled'))
  const hasConflict = state === 'completed' && (isTimeout || errorFact !== null || hasTerminalConflict)

  const execPresence: ExecPresence =
    running.seen || firstOutput.seen || state === 'running' || state === 'first-output'
      ? 'entered'
      : state === 'queued'
        ? 'never-entered'
        : (state === 'failed' || state === 'cancelled')
            && !cancelling.seen
            && !gap
            && (queued.seen || errorFact?.preExec === true)
          ? 'never-entered'
          : 'unknown'

  const isActive = state === 'queued' || state === 'running' || state === 'first-output' || state === 'cancelling'

  // 1. Effective status label & tone (timeout is never ok / success)
  let statusLabel: string
  let tone: Tone
  if (isTimeout) {
    if (state === 'completed' || terminalByPhase.has('completed')) {
      statusLabel = '已超时（不计为成功）'
      tone = 'warn'
    } else if (state === 'uncertain') {
      statusLabel = '超时 · 结果不确定'
      tone = 'warn'
    } else if (state === 'failed') {
      statusLabel = '超时失败'
      tone = 'err'
    } else if (state === 'cancelled') {
      statusLabel = '超时已停止'
      tone = 'warn'
    } else {
      statusLabel = '已超时（待核实）'
      tone = 'warn'
    }
  } else if (state === 'completed') {
    if (hasConflict) {
      statusLabel = '已结束（含异常，待核实）'
      tone = 'warn'
    } else {
      statusLabel = '已完成'
      tone = 'ok'
    }
  } else if (state === 'failed') {
    statusLabel = '失败'
    tone = 'err'
  } else if (state === 'cancelled') {
    statusLabel = '已取消'
    tone = 'muted'
  } else if (state === 'uncertain') {
    statusLabel = '结果不确定'
    tone = 'warn'
  } else if (state === 'cancelling') {
    statusLabel = '正在停'
    tone = 'warn'
  } else if (state === 'first-output') {
    statusLabel = '已出首字'
    tone = 'info'
  } else if (state === 'running') {
    statusLabel = firstOutput.seen ? '执行中 · 已出首字' : '执行中'
    tone = 'info'
  } else if (state === 'queued') {
    statusLabel = '排队中'
    tone = 'muted'
  } else {
    statusLabel = '状态未知'
    tone = 'warn'
  }

  // 2. Duration metrics (strictly separating queue wait vs execution; missing is never 0)
  const queueDiff = queued.at !== null && running.at !== null
    ? diffMs(queued.at, running.at)
    : execPresence === 'never-entered' && !isActive && queued.at !== null && terminal.at !== null
      ? diffMs(queued.at, terminal.at)
      : { kind: 'missing' as const, text: '未知' }

  const queueMetricValue = queueDiff.kind !== 'missing'
    ? queueDiff.text
    : state === 'queued' && execPresence === 'never-entered'
      ? '排队中'
      : '未知'

  const firstOutputDiff = diffMs(running.at, firstOutput.at)
  const firstOutputMetricValue = firstOutputDiff.kind !== 'missing'
    ? firstOutputDiff.text
    : firstOutput.seen
      ? '已到达（耗时未知）'
      : execPresence === 'never-entered'
        ? (state === 'queued' ? '未开始' : '未进入')
        : (state === 'running' || state === 'cancelling')
          ? (gap ? '未知（有空缺）' : '尚未输出')
          : (gap ? '未知（有空缺）' : '未知')

  const execDiff = diffMs(running.at, terminal.at)
  const execMetricValue = execDiff.kind !== 'missing'
    ? execDiff.text
    : execPresence === 'never-entered'
      ? (state === 'queued' ? '未开始' : '未进入')
      : (state === 'running' || state === 'first-output' || state === 'cancelling')
        ? '执行中'
        : '未知'

  const totalDiff = diffMs(queued.at, terminal.at)
  const totalMetricValue = totalDiff.kind !== 'missing'
    ? totalDiff.text
    : isActive
      ? '进行中'
      : '未知'

  const metrics: MetricItem[] = [
    { key: 'queue', label: '排队等待', value: queueMetricValue, tone: queueDiff.kind === 'skew' ? 'warn' : undefined },
    { key: 'first-output', label: '首个输出', value: firstOutputMetricValue, tone: firstOutputDiff.kind === 'skew' ? 'warn' : undefined },
    { key: 'exec', label: '执行耗时', value: execMetricValue, tone: execDiff.kind === 'skew' ? 'warn' : undefined },
    { key: 'total', label: '全程总计', value: totalMetricValue, tone: totalDiff.kind === 'skew' ? 'warn' : undefined },
  ]

  // 3. Compact summary digest shown on collapsed toggle bar
  const digest: string[] = []
  if (queueDiff.kind === 'ok') digest.push(`排队 ${queueDiff.text}`)
  else if (state === 'queued') digest.push('尚未开始执行')
  else digest.push('排队 未知')

  if (firstOutputDiff.kind === 'ok') digest.push(`首响 ${firstOutputDiff.text}`)
  else if (state === 'running' && !firstOutput.seen) digest.push('等待首个输出')
  else if (execPresence === 'never-entered' && !isActive) digest.push('未进入执行')

  if (execDiff.kind === 'ok') digest.push(`执行 ${execDiff.text}`)
  else if (isTimeout) digest.push('不计为成功')
  else if (state === 'uncertain' || state === 'unknown') digest.push(confirmed ? '已确认停止' : '勿重发 · 待核实')
  else if (state === 'cancelling') digest.push('等待取消确认')

  // 3b. Compact row facts: key durations only; missing reads 未记录, never 0
  const compactFacts: string[] = []
  if (queueDiff.kind === 'ok') compactFacts.push(`排队 ${queueDiff.text}`)
  else if (state === 'queued' && execPresence === 'never-entered') {
    if (queued.at === null) compactFacts.push('排队 未记录')
    else {
      const waitMs = now - queued.at
      compactFacts.push(Number.isFinite(waitMs) && waitMs >= 0 ? formatWait(waitMs) : '排队 时间有误')
    }
  } else if (queueDiff.kind === 'skew') compactFacts.push('排队 时间有误')
  else compactFacts.push('排队 未记录')

  if (execDiff.kind === 'ok') compactFacts.push(`执行 ${execDiff.text}`)
  else if (isActive && firstOutputDiff.kind === 'ok') compactFacts.push(`首字 ${firstOutputDiff.text}`)
  else if (execPresence === 'never-entered') {
    if (!isActive) compactFacts.push('未开始执行')
  } else if (isActive) compactFacts.push(firstOutput.seen ? '已出首字' : '等待首字')
  else if (execDiff.kind === 'skew') compactFacts.push('执行 时间有误')
  else compactFacts.push('执行 未记录')

  // 4. Badges beside status
  const badges: SummaryChip[] = []
  if (gap) badges.push({ label: '记录有空缺', tone: 'warn' })

  // 5. Chronological timeline rows
  const rows: TimelineRow[] = []

  const waitingBeforeRunning = waiting.seen && (
    !running.seen
    || (waiting.at !== null && running.at !== null
      ? (waiting.at < running.at || (waiting.at === running.at && waitingIndex >= 0 && runningIndex >= 0 && waitingIndex < runningIndex))
      : waitingIndex >= 0 && (runningIndex < 0 || waitingIndex < runningIndex))
  )

  // Row 1: queued
  if (queued.seen) {
    rows.push({
      key: 'queued',
      title: '排队',
      bucket: '等待',
      kind: state === 'queued' && !waitingBeforeRunning && !running.seen && !terminal.seen ? 'active' : 'done',
      at: queued.at,
      timeLabel: queued.at !== null ? formatClock(queued.at) : '时间未知',
      detail: state === 'queued' && !waitingBeforeRunning ? '排队等空位，还没开始执行' : '已进入等待队列',
    })
  } else {
    rows.push({
      key: 'queued',
      title: '排队',
      bucket: '等待',
      kind: 'missing',
      at: null,
      timeLabel: gap ? '未知（记录空缺）' : '未记录',
      detail: '缺少排队时间戳，不按 0 计',
    })
  }

  // Row 1b: waiting for the user's current turn to finish before execution starts (Bridge 0.2.18).
  if (waitingBeforeRunning) {
    rows.push({
      key: 'waiting',
      title: '等会话空闲',
      bucket: '等待',
      kind: state === 'queued' && !running.seen && !terminal.seen ? 'active' : 'done',
      at: waiting.at,
      timeLabel: waiting.at !== null ? formatClock(waiting.at) : '时间未知',
      detail: '这一阶段在等用户当前这一轮结束，等待时间不算卡住。',
    })
  }

  // Row 2: running
  if (running.seen) {
    const runningDetail = queueDiff.kind === 'ok'
      ? `排队耗时 ${queueDiff.text} 后进入执行`
      : queueDiff.kind === 'skew'
        ? '已进入执行（排队耗时异常，按未知处理）'
        : '已进入 DSH 执行（排队耗时未知）'
    rows.push({
      key: 'running',
      title: '开始执行',
      bucket: '执行',
      kind: state === 'running' && !(waiting.seen && !waitingBeforeRunning) && !firstOutput.seen && !cancelling.seen && !terminal.seen ? 'active' : 'done',
      at: running.at,
      timeLabel: running.at !== null ? formatClock(running.at) : '时间未知',
      detail: runningDetail,
    })
  } else if (execPresence === 'never-entered') {
    rows.push({
      key: 'running',
      title: '开始执行',
      bucket: '执行',
      kind: state === 'queued' ? 'pending' : 'skipped',
      at: null,
      timeLabel: state === 'queued' ? '尚未开始' : '未进入',
      detail: state === 'queued' ? '等待排队结束进入执行' : '任务在排队阶段终止，未进入模型执行',
    })
  } else {
    rows.push({
      key: 'running',
      title: '开始执行',
      bucket: '执行',
      kind: 'missing',
      at: null,
      timeLabel: gap ? '未知（记录空缺）' : '未记录',
      detail: '缺少开始执行时间，等待与执行边界未知',
    })
  }

  // Row 2b: a wait for a subscription line (Bridge 0.2.18), shown only when one was recorded after start.
  if (waiting.seen && !waitingBeforeRunning) {
    rows.push({
      key: 'waiting',
      title: '等线路',
      bucket: '执行',
      kind: state === 'running' && !firstOutput.seen && !cancelling.seen && !terminal.seen ? 'active' : 'done',
      at: waiting.at,
      timeLabel: waiting.at !== null ? formatClock(waiting.at) : '时间未知',
      detail: '这一阶段在等订阅线路空出、查完额度或解除限流，等待时间不算卡住。',
    })
  }

  // Row 3: first-output
  if (firstOutput.seen) {
    const outputDetail = firstOutputDiff.kind === 'ok'
      ? `首响耗时 ${firstOutputDiff.text}（自开始执行起）`
      : firstOutputDiff.kind === 'skew'
        ? '已收到首个有效输出（首响耗时异常，按未知处理）'
        : '已收到首个有效输出（首响耗时未知）'
    rows.push({
      key: 'first-output',
      title: '首个输出',
      bucket: '执行',
      kind: (state === 'first-output' || (state === 'running' && !cancelling.seen && !terminal.seen)) ? 'active' : 'done',
      at: firstOutput.at,
      timeLabel: firstOutput.at !== null ? formatClock(firstOutput.at) : '时间未知',
      detail: outputDetail,
    })
  } else if (execPresence === 'never-entered') {
    rows.push({
      key: 'first-output',
      title: '首个输出',
      bucket: '执行',
      kind: state === 'queued' ? 'pending' : 'skipped',
      at: null,
      timeLabel: state === 'queued' ? '尚未开始' : '未进入',
      detail: state === 'queued' ? '进入执行后等待首个有效输出' : '未进入执行，无输出阶段',
    })
  } else if (state === 'running' || state === 'cancelling') {
    rows.push({
      key: 'first-output',
      title: '首个输出',
      bucket: '执行',
      kind: 'pending',
      at: null,
      timeLabel: gap ? '未知（记录空缺）' : '尚未输出',
      detail: '等待首个有效模型输出（心跳不计为输出）',
    })
  } else {
    rows.push({
      key: 'first-output',
      title: '首个输出',
      bucket: '执行',
      kind: 'missing',
      at: null,
      timeLabel: gap ? '未知（记录空缺）' : '未记录',
      detail: '缺少首个有效输出记录，不按 0 计',
    })
  }

  // Row 4 (optional): cancelling
  if (cancelling.seen || state === 'cancelling') {
    const anchor = firstOutput.at ?? running.at ?? queued.at
    const cancelDelta = diffMs(anchor, cancelling.at)
    rows.push({
      key: 'cancelling',
      title: '请求取消',
      bucket: '取消',
      kind: state === 'cancelling' && !terminal.seen ? 'active' : 'warn',
      at: cancelling.at,
      timeLabel: cancelling.at !== null ? formatClock(cancelling.at) : '时间未知',
      detail: cancelDelta.kind === 'ok'
        ? `距上一阶段 ${cancelDelta.text} 发起取消，等 DSH 确认停下`
        : '已请求取消，等 DSH 确认停下',
    })
  }

  // Row 5: terminal / end
  const prevEndAnchor = cancelling.at ?? firstOutput.at ?? running.at ?? queued.at
  const tailDiff = diffMs(prevEndAnchor, terminal.at)

  if (isTimeout) {
    const title = state === 'completed' || terminalByPhase.has('completed')
      ? '超时未确认（不计为成功）'
      : state === 'failed'
        ? '超时失败'
        : state === 'cancelled'
          ? '超时已停止'
          : confirmed ? '已超时（结果不明）' : '已超时（待核实）'
    const tailText = tailDiff.kind === 'ok' ? `末段耗时 ${tailDiff.text}；` : ''
    rows.push({
      key: 'terminal',
      title,
      bucket: '异常结束',
      kind: state === 'failed' ? 'err' : 'warn',
      at: terminal.at,
      timeLabel: terminal.at !== null ? formatClock(terminal.at) : terminal.seen || confirmed ? '时间未知' : '待核实',
      detail: `${tailText}已记录超时，不计为成功`,
    })
  } else if (state === 'completed' && !hasConflict) {
    const detail = firstOutput.at !== null && tailDiff.kind === 'ok'
      ? `收尾生成 ${tailDiff.text}`
      : execDiff.kind === 'ok'
        ? `执行阶段共 ${execDiff.text}`
        : '任务已完成（部分阶段耗时未知）'
    rows.push({
      key: 'terminal',
      title: '已完成',
      bucket: '结束',
      kind: 'ok',
      at: terminal.at,
      timeLabel: terminal.at !== null ? formatClock(terminal.at) : '时间未知',
      detail,
    })
  } else if (state === 'completed' && hasConflict) {
    rows.push({
      key: 'terminal',
      title: '结束（含异常记录）',
      bucket: '待核实',
      kind: 'warn',
      at: terminal.at,
      timeLabel: terminal.at !== null ? formatClock(terminal.at) : '时间未知',
      detail: '同时存在结束与错误/冲突记录，不直接视作成功',
    })
  } else if (state === 'failed') {
    const where = execPresence === 'never-entered'
      ? '排队阶段失败'
      : firstOutput.seen
        ? '首个输出后失败'
        : running.seen
          ? '执行阶段失败（未记录首个输出）'
          : '任务失败'
    const tailText = tailDiff.kind === 'ok' ? `（距上一阶段 ${tailDiff.text}）` : ''
    rows.push({
      key: 'terminal',
      title: '失败',
      bucket: '结束',
      kind: 'err',
      at: terminal.at,
      timeLabel: terminal.at !== null ? formatClock(terminal.at) : '时间未知',
      detail: `${where}${tailText}`,
    })
  } else if (state === 'cancelled') {
    const detail = cancelling.at !== null && tailDiff.kind === 'ok'
      ? `等待取消确认 ${tailDiff.text} 后停止`
      : execPresence === 'never-entered'
        ? (queueDiff.kind === 'ok' ? `排队 ${queueDiff.text} 后取消，未进入执行` : '开始执行前已取消')
        : 'DSH 已确认停下'
    rows.push({
      key: 'terminal',
      title: '已取消',
      bucket: '结束',
      kind: 'muted',
      at: terminal.at,
      timeLabel: terminal.at !== null ? formatClock(terminal.at) : '时间未知',
      detail,
    })
  } else if (state === 'uncertain') {
    const detail = cancelling.at !== null && tailDiff.kind === 'ok'
      ? `请求取消 ${tailDiff.text} 后仍未确认结果${confirmed ? '' : '，请勿重发'}`
      : `无法确认是否已执行或完成${confirmed ? '' : '，请先在 DSH 核对，勿重发'}`
    rows.push({
      key: 'terminal',
      title: '结果不确定',
      bucket: confirmed ? '已确认停止' : '待核实',
      kind: 'warn',
      at: terminal.at,
      timeLabel: terminal.at !== null ? formatClock(terminal.at) : '时间未知',
      detail,
    })
  } else if (state === 'unknown') {
    rows.push({
      key: 'terminal',
      title: '状态未知',
      bucket: '待核实',
      kind: 'warn',
      at: terminal.at,
      timeLabel: terminal.at !== null ? formatClock(terminal.at) : '时间未知',
      detail: '状态未在已知清单内，请勿重发，先在 DSH 核对',
    })
  } else {
    rows.push({
      key: 'terminal',
      title: '结束',
      bucket: '结束',
      kind: 'pending',
      at: null,
      timeLabel: '尚未结束',
      detail: state === 'cancelling' ? '等 DSH 确认停下' : '任务尚未到达终态',
    })
  }

  // 6. Error stage (when an error or timeout is present)
  let errorStage: string | null = null
  if (errorFact !== null || isTimeout || hasConflict) {
    if (cancelling.seen || state === 'cancelling') {
      errorStage = '取消确认阶段'
    } else if (firstOutput.seen) {
      errorStage = '执行收尾阶段（已收到首个输出后）'
    } else if (running.seen || state === 'running') {
      errorStage = '执行阶段（尚未收到首个输出）'
    } else if (execPresence === 'never-entered') {
      errorStage = '排队/受理阶段（未进入执行）'
    } else {
      errorStage = '阶段未知（记录不足）'
    }
  }

  // 7. Next-step guidance — never encourages resending on unknown/uncertain/timeout/active states
  let nextStep: string
  let nextTone: Tone
  if (confirmed) {
    nextTone = 'muted'
    nextStep = '已确认停止，结果仍不明，不会自动重发。'
  } else if (isTimeout) {
    nextTone = state === 'failed' ? 'err' : 'warn'
    if (state === 'completed' || terminalByPhase.has('completed')) {
      nextStep = '记录包含超时，不能视作成功。请勿自动重发，先在 DSH 当前会话核对真实输出。'
    } else if (state === 'cancelled') {
      nextStep = '任务因超时已停止，不计为成功。请先在 DSH 核对是否已有输出，确认后再决定是否新建请求。'
    } else if (state === 'failed') {
      nextStep = '任务因超时失败，不计为成功。请先在 DSH 核对是否已有部分输出，排查耗时阶段后再手动决定是否重新提交。'
    } else {
      nextStep = errorFact?.next ?? '任务已超时，不计为成功。请勿重发，先按原任务号查询或在 DSH 核对实际状态。'
    }
  } else if (hasConflict) {
    nextTone = 'warn'
    nextStep = '任务同时存在结束与异常记录，不直接视作成功。请勿重发，先在 DSH 当前会话核对实际输出。'
  } else if (state === 'completed') {
    nextTone = gap ? 'warn' : 'ok'
    nextStep = gap
      ? '任务已完成，但时间线存在空缺；请在当前 DSH 会话核对最终回复。'
      : '任务已完成，可在当前 DSH 会话中查看最终回复。'
  } else if (state === 'uncertain') {
    nextTone = 'warn'
    nextStep = errorFact?.next ?? '结果不确定：任务可能已在 DSH 执行或产出内容。请勿重发，先在 DSH 核对实际结果与运行状态。'
  } else if (state === 'unknown') {
    nextTone = 'warn'
    nextStep = '当前状态未知：请勿重发或再次提交，先按原任务号查询并在 DSH 核对实际状态。'
  } else if (state === 'cancelling') {
    nextTone = 'warn'
    nextStep = '已发送取消请求，等 DSH 确认停下。确认前请勿重发，可稍后刷新状态。'
  } else if (state === 'queued') {
    nextTone = 'muted'
    nextStep = '排队等空位，还没开始执行。请勿重复提交；如需停止可在上方取消。'
  } else if (state === 'first-output' || (state === 'running' && firstOutput.seen)) {
    nextTone = 'info'
    nextStep = '已收到首个有效输出，正在继续生成。请等待结束或刷新状态，不要重复提交。'
  } else if (state === 'running') {
    nextTone = 'info'
    nextStep = '已进入执行，正在等待首个有效输出。请稍候或刷新状态，不要重复提交；如需停止可手动取消。'
  } else if (state === 'cancelled') {
    nextTone = 'muted'
    nextStep = errorFact?.next ?? '任务已取消并确认停止。如需继续，请先核对会话内容后再新建请求。'
  } else {
    // failed
    nextTone = 'err'
    nextStep = errorFact?.next ?? '任务执行失败，桥接不会自动重发。请先在 DSH 核对原因与会话记录，再手动决定是否重新提交。'
  }

  // 8. Where a failed or unresolved task stopped, for the compact details
  let stuckKey: string | null = null
  let stuckStage: string | null = null
  if (state === 'failed' || state === 'uncertain' || state === 'unknown' || isTimeout || hasConflict) {
    if (cancelling.seen) {
      stuckKey = 'cancelling'
      stuckStage = '请求取消之后'
    } else if (firstOutput.seen) {
      stuckKey = 'first-output'
      stuckStage = '出首字之后'
    } else if (running.seen) {
      stuckKey = 'running'
      stuckStage = '开始执行之后，出首字之前'
    } else if (execPresence === 'never-entered' || queued.seen) {
      stuckKey = 'queued'
      stuckStage = '排队中，还没开始执行'
    } else {
      stuckStage = '记录不全，看不出停在哪一步'
    }
  }

  const effectiveState: NormalizedState = isTimeout
    ? 'timeout'
    : hasConflict
      ? 'uncertain'
      : state

  return {
    safeId: id,
    state,
    effectiveState,
    statusLabel: translate(statusLabel),
    tone,
    gap,
    isTimeout,
    hasConflict,
    digest: digest.map(translate),
    metrics: metrics.map(m => ({ ...m, label: translate(m.label), value: translate(m.value) })),
    rows: rows.map(row => ({
      ...row, title: translate(row.title), bucket: translate(row.bucket),
      timeLabel: translate(row.timeLabel), detail: translate(row.detail),
    })),
    errorStage: errorStage && translate(errorStage),
    errorFact: errorFact ?? (isTimeout
      ? {
          known: true,
          code: null,
          label: translate('状态报告已超时（不计为成功）'),
          next: translate(nextStep),
          timeout: true,
          preExec: false,
        }
      : hasTerminalConflict && terminalPhase !== null
        ? {
            known: true,
            code: null,
            label: translate('时间线终态与任务状态不一致'),
            next: translate(nextStep),
            timeout: false,
            preExec: false,
          }
        : null),
    nextStep: translate(nextStep),
    nextTone,
    badges: badges.map(b => ({ ...b, label: translate(b.label) })),
    compactFacts: compactFacts.map(translate),
    stuckKey,
    stuckStage: stuckStage && translate(stuckStage),
  }
}
