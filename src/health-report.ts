/**
 * A06 · Health diagnostics for the daily DSH Desktop connector
 * (subscription-cli.ts). `bridge_health` keeps every field it returned before,
 * `router` included, and adds
 *
 *   diagnostics: { state, next, version?, flashAvailable?, capabilities? }
 *
 * `state` is one of {@link DIAGNOSTIC_STATES}; `next` is the one action to take
 * now, in Chinese (see {@link NEXT}). Evidence, strongest first:
 *
 * 1. Paired: the host's own reply to `{kind:'health'}` over the verified local
 *    link, i.e. DesktopClient's existing mechanism. Only that reply can make the
 *    state `ready` or `read-only`; its failure makes it `disconnected` or
 *    `unknown`, never `ready`.
 * 2. Not paired: the client's own state (a pending pairing, the last pairing or
 *    link error) and the activation records under the DSH home: the bridge's own
 *    `state/harness-bridge/activation.json` (A01) can at most say `loaded`, and
 *    Smart Flash's `state/smart-flash-subscriptions/activation.json` only that
 *    Smart Flash runs. One whose process is gone, that predates this boot or
 *    whose process cannot be checked says neither.
 *
 * A health call reads the activation records and makes at most one health RPC.
 * The remembered client may open an already authorized link on demand. The
 * call never asks for new authorization or submits work, and the host does not extend an
 * authorization for a health request (desktop.ts touches the idle deadline for
 * every other command). `diagnostics` never names the pairing code, the
 * connection name, a path, a PID, a message or a credential.
 */
import { readFileSync, statSync } from 'node:fs'
import { uptime } from 'node:os'
import { join } from 'node:path'
import { defaultDshHome } from './dsh-home.ts'
import { parseMismatch } from './host-compat.ts'
import { BRIDGE_OUTDATED, FLASH_OUTDATED, PARALLEL_MAX, quotaOnly, WORKER_QUEUE, type Command } from './protocol.ts'

declare const __HB_VERSION__: string | undefined
/** This connector's version (the release define, or `dev` for an unreleased build). */
export const CONNECTOR_VERSION = typeof __HB_VERSION__ === 'string' && __HB_VERSION__.length > 0 ? __HB_VERSION__ : 'dev'
/** Appended to `next` when the DSH plugin's reported version is lower than this connector's. */
export const UPGRADE_PLUGIN = 'DSH 里的桥比当前连接器旧，请用户升级 DSH 里的桥；如果是特意退回旧版，可以忽略这条提醒。'
/** Appended to `next` when this connector's version is lower than the DSH plugin's. */
export const UPGRADE_CONNECTOR = 'DSH 的桥已经更新，请用户重开这个对话来用上新版。如果仍提示旧版，请用户在 DSH 面板的「连接其他编程工具」里重新添加一次。'

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

/** Every value `diagnostics.state` takes. */
export const DIAGNOSTIC_STATES = ['unavailable', 'unknown', 'loaded', 'unpaired', 'read-only', 'ready', 'disconnected', 'incompatible'] as const
export type DiagnosticState = (typeof DIAGNOSTIC_STATES)[number]

/** One host capability, as the bridge reports it. */
export type Capability = { id: string; available: boolean; version?: string }

/** What `bridge_health` adds: only these keys, only validated values. */
export type Diagnostics = {
  state: DiagnosticState
  /** The one action to take now. */
  next: string
  /** The bridge host's version, from the peer or a live A01 record. */
  version?: string
  /** Whether Smart Flash can serve, when the evidence says so. */
  flashAvailable?: boolean
  /** Host capabilities, from the peer or a live A01 record. */
  capabilities?: Capability[]
}

export const MANUAL_PAIR = '需临时连接时，启动不带 --remembered 的 dsh-bridge.mjs；请用户在 DSH 桥接面板启用连接，复制完整连接名，再用它调用 bridge_pair，由本人确认。'

/** The grant is still there: once DSH is open, or done starting, the link comes back by itself. */
const COMES_BACK = '连不上 DSH，多半是没打开或还在启动。请用户打开 DSH Desktop，已记住的授权会自动接上，不用重新配对。DSH 已经开着的话，请在原会话的「桥接」里确认桥接没有停用。'
/** Remembered-device pipe is at its concurrent T3 dialog limit; closing unused T3 dialogs frees slots without re-pairing. */
const PEERS_FULL = 'DSH 端的连接位已满，这个 T3 对话连不上。请用户关掉几个不用的 T3 对话后再试，不用重新配对。'

/** The `next` texts: one per cause, each a single recovery or usage step. */
export const NEXT = {
  incompatible: '当前 DeepSeek Harness 版本的接口已变化。为免影响 DSH，桥接器已安全暂停。请用户更新 Harness Bridge。',
  ready: '已连接且可发单：用 bridge_submit 发单，结果按原任务编号用 bridge_status 或 bridge_wait 查询。',
  sessionBusy: '会话忙：请等当前回合结束；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingApproval: '会话正等用户审批：DSH 桌面正在等用户在弹窗里批准或拒绝工具调用；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingQuestion: '会话正等用户回答：DSH 桌面正在等用户在弹窗里回答问题；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingOther: '会话正等用户确认：DSH 桌面有待用户确认的弹窗；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingApprovalNoClient: '会话等待确认（当前无前端窗口）：DSH 桌面正在等用户在弹窗里批准或拒绝工具调用，请用户先打开 DSH 窗口；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingQuestionNoClient: '会话等待确认（当前无前端窗口）：DSH 桌面正在等用户在弹窗里回答问题，请用户先打开 DSH 窗口；已提交的任务按原任务号查状态，不要重发。',
  sessionWaitingOtherNoClient: '会话等待确认（当前无前端窗口）：DSH 桌面有待用户确认的弹窗，请用户先打开 DSH 窗口；已提交的任务按原任务号查状态，不要重发。',
  sessionReview: '会话有待核实任务：请用户在 DSH 按原任务号核对，确认已停止后再解除暂停。不要重发。',
  mainBusyParallel: '主会话正忙，请等当前回合结束。已有任务按原任务号查，不要换 requestId 重发。独立的新任务可用 sessionId:"new" 另开工作会话。',
  mainReviewParallel: '主会话有旧任务待核实。请用户在 DSH 主会话点「桥接」，按原任务号核对，本人确认已停再解除暂停。原号用 bridge_list 查，不要换 requestId 重发。独立的新任务可用 sessionId:"new" 另开工作会话。',
  sessionUnavailable: '已连接，但会话当前不能接收新任务：请用户在 DSH 桥接面板查看原因；已有任务按原任务号查询。',
  quotaUsedUp: '订阅额度用完了，现在发单会被拒：请用户等额度恢复，或在 DSH 换用其他订阅。已有任务按原任务号查询。',
  noSubscription: '还没接入订阅账号，现在发单会被拒：请用户到 DSH「设置 → 模型」添加。',
  workRoutesRestricted: '当前工作线路过滤未放行任何订阅线路，请用户在 DSH 检查工作线路设置。放行后再发单。',
  waitingForLines: '线路暂时都不可用，任务将排队等待线路恢复。已有任务按原任务号查询，不要重发。',
  regionUnavailable: '当前地区或网络不可用，现在发单会被拒：请用户检查网络或代理地区设置，或改用其他可用线路。已有任务按原任务号查询。',
  permissionBypass: '会话当前是完全权限，不能收任务：请用户在 DSH 改为「仅可查看」或「工作区内修改」。已有任务按原任务号查询。',
  coldSession: '已授权的会话尚未打开：可以直接发新任务，DSH 会先打开会话，核对模型和权限后再执行。查旧任务用原任务号。',
  flashOutdated: FLASH_OUTDATED,
  bridgeOutdated: BRIDGE_OUTDATED,
  readyWithoutFlash: '已连接且有发送许可，但 Smart Flash 当前不可用，发单会被拒绝：请用户在 DSH 启用 Smart Flash，再查 bridge_health。',
  readOnly: '此连接只能查看：需要发单时先 bridge_disconnect，再由本人在 DSH 重新配对并勾选允许发送。',
  readOnlyWithoutFlash: '此连接只能查看，Smart Flash 也不可用：如需发单，请用户先在 DSH 启用 Smart Flash。',
  loaded: 'Bridge 已在 DSH 载入：请用户在要用的会话打开桥接面板启用连接，复制完整连接名，再用它调用 bridge_pair。',
  loadedWithoutFlash: 'Bridge 已载入，Smart Flash 当前不可用：只读诊断仍可用；要启用手工连接，请用户先在 DSH 启用 Smart Flash。',
  flashOnly: '只确认了 Smart Flash：请用户在 DSH 确认已启用 Harness Bridge，再查 bridge_health。',
  confirmCode: '配对等待本人确认：请用户在 DSH 桥接面板输入这六位码，要让这个工具发任务就同时勾选「允许这个工具发送和取消任务」，再确认；等用户回复后再调用一次 bridge_connection 查看结果，不要循环查询。',
  pairRefused: '配对未获确认（被拒绝或超时）：如仍需连接，重新 bridge_pair，并请本人在 DSH 及时核对确认。',
  noListener: '这个连接名当前没有会话在监听：请用户在 DSH 会话的桥接面板重新启用连接，复制新的完整连接名，再用它 bridge_pair。',
  hostFull: 'DSH 端的连接位已满，或另一个配对正在等本人确认：请用户在 DSH 的桥接面板处理掉那个配对请求，或断开不再使用的 T3 连接，再重新 bridge_pair。',
  handshake: '握手失败：确认 T3 连接器与 DSH 中的 Bridge 为同一版本后，重新 bridge_pair。',
  unverifiedPeer: '对方未通过 DSH 实时 Bridge 校验：请用户从日用 DSH 的桥接面板复制完整连接名，只用它重新 bridge_pair。',
  pairClosed: '配对过程中连接被关闭：请用户确认该会话仍打开且已启用桥接，再重新 bridge_pair。',
  badAlias: '连接名无效：请用户从 DSH 桥接面板复制完整连接名，再用它重新 bridge_pair。',
  pairFailed: '上次配对未完成：请用户从 DSH 桥接面板复制完整连接名，再用它重新 bridge_pair。',
  deviceKey: '本机与 DSH 记录的设备密钥不一致，旧授权不能沿用：请本人在 DSH 核对后重新 bridge_pair。',
  closedHere: '本端已断开连接：需要继续时用桥接面板上的完整连接名重新 bridge_pair，并由本人在 DSH 确认。',
  linkLost: '连接已断开：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
  grantUnreachable: COMES_BACK + '已有任务按原编号查询，不要重发。',
  rememberedRequired: '本机授权没有了（撤销过、停用过桥接或没记住过）：请用户在 DSH 原会话点「桥接」→「管理连接」→「记住这台电脑」，带 --profile 的在「桥接」里重新授权。没有按钮就先不带 --remembered 配对，完成一笔任务。先按原任务编号查询，不要重发。',
  rememberedReadOnly: '本机授权只能查看：需要发单时，请用户在原会话点「桥接」→「管理连接」→「改权限」，选「可发单」。',
  rememberedDetached: '这个对话主动断开过，本机授权还在：重开 T3 对话就会自动连上，不用重新配对。',
  rememberedHostFull: PEERS_FULL,
  rememberedProbeFailed: '已记住的连接未通过健康检查：请用户在 DSH 核对本机授权及两端版本，再查 bridge_health。',
  revokedByOwner: '授权已被本人在 DSH 撤回：如需继续，请本人重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
  expired: '授权已到期：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
  authLost: '授权已失效（被撤回或已到期）：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
  hostClosedLink: 'DSH 端已关闭这条连接（会话停用了桥接或已关闭）：请用户在会话的桥接面板重新启用连接，再用新的完整连接名重新 bridge_pair。',
  hostExited: 'DSH Desktop 没在运行：请用户打开它，再查 bridge_health。记住过本机的会自动接上，不用重新配对。',
  bridgeClosed: 'Harness Bridge 已在 DSH 停用：请用户在 DSH 重新启用 Harness Bridge，再查 bridge_health。',
  unreachable: '连接名对应的 DSH 会话不可达：请用户打开 DSH Desktop 并在会话的桥接面板启用连接，再用新的完整连接名重新 bridge_pair。',
  wrongPeer: '所连对象不是日用 DSH 的实时 Bridge：先 bridge_disconnect，再请用户从日用 DSH 的桥接面板复制完整连接名，用它重新配对。',
  hostNotReady: 'DSH 报告 Bridge 暂未就绪：稍后再查 bridge_health，期间不要发单。',
  noRecord: '当前 DSH_HOME 下没有 Bridge 载入记录：请用户打开 DSH Desktop 并启用 Harness Bridge，再查 bridge_health。',
  unconfirmed: '无法确认 Bridge 是否已在 DSH 载入：请用户在 DSH Desktop 确认 Harness Bridge 已启用，再查 bridge_health。',
  journalBusy: '任务记录暂时被占用：稍后按原任务号查询，不要重发任务。',
  probeTimeout: 'DSH 未按时回复健康查询：稍后再查 bridge_health；在途任务按原编号查询，不要重发。',
  probeBusy: '本连接的请求位已满（多为长等待占用）：先结束多余的 bridge_wait 或等进行中的请求返回，再查 bridge_health；不要重发任务。',
  probeFailed: '健康查询没有得到有效回复：先 bridge_disconnect，再请本人在 DSH 重新配对；之后按原任务编号查询。',
} as const satisfies Record<string, string>

/** What the remembered connector answers when the link itself refuses (src/mcp.ts). */
export const REMEMBERED_TIPS = {
  manualPair: MANUAL_PAIR, required: NEXT.rememberedRequired, readOnly: NEXT.rememberedReadOnly,
  unreachable: NEXT.grantUnreachable, notSent: COMES_BACK + '本次没有提交，接上后用原 requestId 和相同文本再交。',
  hostFull: NEXT.rememberedHostFull,
  hostFullNotSent: PEERS_FULL + '本次没有提交，有空位后用原 requestId 和相同文本再交。',
} as const

// ---------------------------------------------------------------------------
// Activation records
// ---------------------------------------------------------------------------

/** The bridge's own record (A01), relative to the DSH home. */
export const BRIDGE_ACTIVATION = ['state', 'harness-bridge', 'activation.json'] as const
/** Smart Flash's own record. */
export const FLASH_ACTIVATION = ['state', 'smart-flash-subscriptions', 'activation.json'] as const
/** A record written longer than this before the current boot is from an earlier boot (clock slack). */
export const BOOT_SLACK_MS = 10 * 60_000
const MAX_RECORD_BYTES = 64 * 1024

/** What the machine can tell about a record. Tests replace these. */
export type HostProbes = {
  /** `true` running, `false` gone, `undefined` exists but cannot be checked. */
  alive(pid: number): boolean | undefined
  /** When this machine booted, epoch ms. */
  bootedAt(): number
  /** The file's text, or `undefined` when it does not exist. Any other failure throws. */
  read(path: string): string | undefined
}

function processAlive(pid: number): boolean | undefined {
  // This connector never writes a record, so its own pid is a reused one.
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
  } catch (error) {
    // EPERM: a process holds the pid but cannot be checked (another user, elevated).
    return (error as { code?: unknown } | null)?.code === 'EPERM' ? undefined : false
  }
  if (process.platform === 'linux') try {
    // A crashed process answers until its parent collects it. Its state follows the name, which may hold spaces and brackets.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return !/^ [ZX]/.test(stat.slice(stat.lastIndexOf(')') + 1))
  } catch { /* Nothing more to go by. */ }
  return true
}

function readRecord(path: string): string | undefined {
  let size: number
  try {
    size = statSync(path).size
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') return undefined
    throw error
  }
  if (size > MAX_RECORD_BYTES) throw Error('RECORD_TOO_LARGE')
  return readFileSync(path, 'utf8')
}

export const defaultProbes: HostProbes = {
  alive: processAlive,
  bootedAt: () => Date.now() - uptime() * 1000,
  read: readRecord,
}

/**
 * What the activation records say about the host right now.
 * - `loaded` / `closed`: a live process reports the plugin loaded / unloaded;
 * - `exited`: the recorded process is gone, or the record predates this boot;
 * - `unverified`: a process holds the pid but cannot be checked;
 * - `unreadable`: a record exists but is not a valid one;
 * - `absent`: there is no record;
 * - `flash-only`: the only current record belongs to the independent Flash plugin.
 * Facts are present only for a live record (`loaded`, or `closed` for what it says).
 */
export type HostStatus = 'loaded' | 'closed' | 'incompatible' | 'exited' | 'unverified' | 'unreadable' | 'absent' | 'flash-only'
export type HostEvidence = {
  status: HostStatus
  version?: string
  flashAvailable?: boolean
  capabilities?: Capability[]
}

type Fields = Readonly<Record<string, unknown>>

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Own properties only: nothing inherited is ever read.
function own(value: Fields, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined
}

function validPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** The same bounds A01 writes and reads (live-service.ts). */
const VERSION = /^[0-9A-Za-z.+-]{1,64}$/
const CAPABILITY_ID = /^[a-z][a-z0-9-]{0,31}(?:\.[a-z][a-z0-9-]{0,31}){0,3}$/
const MAX_CAPABILITIES = 32

function versionOf(value: unknown): string | undefined {
  return typeof value === 'string' && VERSION.test(value) ? value : undefined
}

/** Valid entries only, first of each id, at most {@link MAX_CAPABILITIES}; `undefined` when not a list. */
function capabilitiesOf(value: unknown): Capability[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: Capability[] = []
  for (const item of value) {
    if (out.length === MAX_CAPABILITIES) break
    if (!isFields(item)) continue
    const id = own(item, 'id')
    const available = own(item, 'available')
    if (typeof id !== 'string' || !CAPABILITY_ID.test(id) || typeof available !== 'boolean') continue
    if (out.some(capability => capability.id === id)) continue
    const version = versionOf(own(item, 'version'))
    out.push(version === undefined ? { id, available } : { id, available, version })
  }
  return out
}

type Liveness = 'alive' | 'exited' | 'unverified'

function liveness(pid: number, at: number | undefined, probes: HostProbes): Liveness {
  // A pid from an earlier boot may now name any process: never trust it.
  if (at !== undefined && at + BOOT_SLACK_MS < probes.bootedAt()) return 'exited'
  const alive = probes.alive(pid)
  return alive === true ? 'alive' : alive === false ? 'exited' : 'unverified'
}

type Loaded = { kind: 'absent' } | { kind: 'invalid' } | { kind: 'record'; value: Fields }

/** One retry covers a reader that met a writer mid-way. */
function load(path: string, probes: HostProbes): Loaded {
  for (let attempt = 0; attempt < 2; attempt++) {
    let text: string | undefined
    try {
      text = probes.read(path)
    } catch {
      continue
    }
    if (text === undefined) return { kind: 'absent' }
    try {
      const value: unknown = JSON.parse(text)
      return isFields(value) ? { kind: 'record', value } : { kind: 'invalid' }
    } catch {
      continue
    }
  }
  return { kind: 'invalid' }
}

/** A01: `{bridgeVersion, flashAvailable, capabilities, pid, at, phase:'ready'|'closed'}`. */
function bridgeRecord(value: Fields, probes: HostProbes, home: string): HostEvidence {
  const pid = own(value, 'pid')
  const at = own(value, 'at')
  const phase = own(value, 'phase')
  const version = versionOf(own(value, 'bridgeVersion'))
  const flash = own(value, 'flashAvailable')
  if (!validPid(pid) || !isTime(at) || (phase !== 'ready' && phase !== 'closed' && phase !== 'incompatible') || version === undefined || typeof flash !== 'boolean') {
    return { status: 'unreadable' }
  }
  const live = liveness(pid, at, probes)
  if (live !== 'alive') return { status: live }
  if (phase === 'incompatible') {
    const list = own(value, 'capabilities')
    if (flash || !Array.isArray(list) || list.length || !parseMismatch(own(value, 'hostVersion'), own(value, 'missingCapabilities'))) {
      return { status: 'unreadable' }
    }
    return { status: 'incompatible', version }
  }
  if (phase === 'closed') {
    // Bridge's old capability snapshot has ended. Only a separate, live
    // record from this same Host can tell us whether Flash is still active.
    const result: HostEvidence = { status: 'closed', version }
    const other = load(join(home, ...FLASH_ACTIVATION), probes)
    if (other.kind === 'record' && own(other.value, 'pid') === pid) {
      const current = flashRecord(other.value, probes)
      if (current.status === 'flash-only') result.flashAvailable = current.flashAvailable
    }
    return result
  }
  const capabilities = capabilitiesOf(own(value, 'capabilities'))
  return { status: 'loaded', version, flashAvailable: flash, ...(capabilities === undefined ? {} : { capabilities }) }
}

const FLASH_LIVE = new Set(['ready', 'panel', 'request'])

/** Smart Flash: `{version, pid, at, mode:'subscription', phase, registered, panel, admitted}`. It runs without the bridge too. */
function flashRecord(value: Fields, probes: HostProbes): HostEvidence {
  const pid = own(value, 'pid')
  const phase = own(value, 'phase')
  const at = own(value, 'at')
  if (own(value, 'mode') !== 'subscription' || !validPid(pid) || typeof phase !== 'string' || (phase !== 'closed' && !FLASH_LIVE.has(phase))) {
    return { status: 'unreadable' }
  }
  const live = liveness(pid, isTime(at) ? at : undefined, probes)
  if (live !== 'alive') return { status: live }
  return { status: 'flash-only', flashAvailable: phase !== 'closed' }
}

function evaluate(path: string, read: (value: Fields, probes: HostProbes) => HostEvidence, probes: HostProbes): HostEvidence {
  const loaded = load(path, probes)
  if (loaded.kind === 'absent') return { status: 'absent' }
  if (loaded.kind === 'invalid') return { status: 'unreadable' }
  return read(loaded.value, probes)
}

/**
 * The host as its activation records describe it. A01's record decides when its
 * process is alive (`loaded` or `closed`); otherwise a live Smart Flash record
 * gives `flash-only`. Failing both, the least conclusive finding is reported.
 * @param home - the DSH home.
 * @param probes - process and file probes.
 */
export function hostEvidence(home: string, probes: HostProbes = defaultProbes): HostEvidence {
  try {
    const bridge = evaluate(join(home, ...BRIDGE_ACTIVATION), value => bridgeRecord(value, probes, home), probes)
    if (bridge.status === 'loaded' || bridge.status === 'closed' || bridge.status === 'incompatible') return bridge
    const flash = evaluate(join(home, ...FLASH_ACTIVATION), flashRecord, probes)
    if (flash.status === 'flash-only') return flash
    for (const status of ['unverified', 'unreadable', 'exited'] as const) {
      if (bridge.status === status || flash.status === status) return { status }
    }
    return { status: 'absent' }
  } catch {
    return { status: 'unreadable' }
  }
}

export type RouterHealth =
  | { host: 'inactive' }
  | { host: 'not-confirmed' }
  | { host: 'started' | 'starting'; panelSeen: boolean; requestSeen: boolean }

/**
 * The `router` field `bridge_health` has always carried: a coarse reading of
 * Smart Flash's own record, not an authorization signal. Same values as before;
 * a pid from an earlier boot now reads `not-confirmed` like any other gone pid.
 * @param home - the DSH home.
 * @param probes - process and file probes.
 */
export function routerHealth(home: string, probes: HostProbes = defaultProbes): RouterHealth {
  try {
    const text = probes.read(join(home, ...FLASH_ACTIVATION))
    if (text === undefined) return { host: 'not-confirmed' }
    const record = JSON.parse(text)
    if (record.mode !== 'subscription' || !Number.isSafeInteger(record.pid) || record.pid <= 0 || record.phase === 'closed') return { host: 'inactive' }
    if (liveness(record.pid, isTime(record.at) ? record.at : undefined, probes) !== 'alive') return { host: 'not-confirmed' }
    return { host: record.registered === true ? 'started' : 'starting', panelSeen: record.panel === true, requestSeen: record.admitted === true }
  } catch {
    return { host: 'not-confirmed' }
  }
}

// ---------------------------------------------------------------------------
// Diagnosis
// ---------------------------------------------------------------------------

/**
 * The DesktopClient state that matters here (never its code or connection name).
 * `ended` is the client's stable reason why there is no link (desktop-client.ts
 * `LinkEnd`); a client without it is read by `error` alone.
 */
export type ClientView = { paired: boolean; pending: boolean; error?: string; ended?: string }
/** The peer probe: the host's reply, or the failure's code and finer reason. */
export type ProbeResult = { ok: true; reply: unknown } | { ok: false; code?: string; reason?: string }
export type DiagnoseInput = { host: HostEvidence; client?: ClientView; probe?: ProbeResult; rememberedMode?: boolean; connectorVersion?: string }

type Facts = Pick<Diagnostics, 'version' | 'flashAvailable' | 'capabilities'>

/** Link failures after which the link can carry nothing more (desktop-client.ts drops it). */
const LINK_LOSS: ReadonlySet<string> = new Set(['E_LINK_REVOKED', 'E_LINK_CLOSED', 'E_LINK_UNAVAILABLE', 'E_LINK_PROTOCOL', 'E_LINK_CANCELLED', 'E_LINK_DISCONNECTED'])
/** The host no longer accepts this peer: revoked or expired (local-link), unknown or expired (desktop.ts permit). */
const AUTH_LOST: ReadonlySet<string> = new Set(['E_LINK_REVOKED', 'PAIR_EXPIRED', 'UNPAIRED'])
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseSemver(value: string | undefined): { core: [number, number, number]; pre?: string[] } | undefined {
  if (value === undefined) return undefined
  const m = SEMVER.exec(value)
  if (!m) return undefined
  const pre = m[4]?.split('.')
  // Unreleased dev builds never trigger version-mismatch reminders.
  if (pre?.some(part => /^dev\d*$/i.test(part))) return undefined
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], ...(pre === undefined ? {} : { pre }) }
}

/** True only when both are valid non-dev semver and `older` is strictly lower than `newer`. */
export function isOlderVersion(older: string | undefined, newer: string | undefined): boolean {
  const a = parseSemver(older), b = parseSemver(newer)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a.core[i]! !== b.core[i]!) return a.core[i]! < b.core[i]!
  if (!a.pre && !b.pre) return false
  if (a.pre && !b.pre) return true
  if (!a.pre && b.pre) return false
  const len = Math.min(a.pre!.length, b.pre!.length)
  for (let i = 0; i < len; i++) {
    const x = a.pre![i]!, y = b.pre![i]!
    if (x === y) continue
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y)
    if (nx && ny) return Number(x) < Number(y)
    if (nx !== ny) return nx
    return x < y
  }
  return a.pre!.length < b.pre!.length
}

function versionHint(plugin: string | undefined, connector: string | undefined): string {
  if (isOlderVersion(plugin, connector)) return UPGRADE_PLUGIN
  if (isOlderVersion(connector, plugin)) return UPGRADE_CONNECTOR
  return ''
}

function make(state: DiagnosticState, next: string, facts: Facts = {}, connectorVersion?: string): Diagnostics {
  const out: Diagnostics = {
    state,
    next: `${next}${versionHint(facts.version, connectorVersion)}`,
  }
  if (facts.version !== undefined) out.version = facts.version
  if (facts.flashAvailable !== undefined) out.flashAvailable = facts.flashAvailable
  if (facts.capabilities !== undefined) out.capabilities = facts.capabilities.map(capability => ({ ...capability }))
  return out
}

function hostFacts(host: HostEvidence): Facts {
  if (host.status === 'flash-only') return { flashAvailable: host.flashAvailable }
  if (host.status !== 'loaded' && host.status !== 'closed') return {}
  const facts: Facts = {}
  if (host.version !== undefined) facts.version = host.version
  if (host.flashAvailable !== undefined) facts.flashAvailable = host.flashAvailable
  if (host.capabilities !== undefined) facts.capabilities = host.capabilities
  return facts
}

/** What the peer states about itself overrides the record, field by field. */
function peerFacts(reply: Fields): Facts {
  const facts: Facts = {}
  const version = versionOf(own(reply, 'bridgeVersion')) ?? versionOf(own(reply, 'version'))
  if (version !== undefined) facts.version = version
  const flash = own(reply, 'flashAvailable')
  if (typeof flash === 'boolean') facts.flashAvailable = flash
  const capabilities = capabilitiesOf(own(reply, 'capabilities'))
  if (capabilities !== undefined) facts.capabilities = capabilities
  return facts
}

/** When the host itself is down, starting it again comes before anything else. */
function hostDown(host: HostEvidence): string | undefined {
  if (host.status === 'exited') return NEXT.hostExited
  if (host.status === 'closed') return NEXT.bridgeClosed
  return undefined
}

/**
 * A remembered connection may queue independent work even when all slots are busy.
 * Older plugins omit parallel, and disabled hosts report no effective capacity.
 */
export function supportsNewWork(parallel: unknown): boolean {
  if (!isFields(parallel) || own(parallel, 'enabled') !== true) return false
  // Some older hosts only said whether the feature was enabled and the cap.
  // This advice describes queueing on a different session, not free slots.
  const max = own(parallel, 'max'), queued = own(parallel, 'queued')
  return typeof max === 'number' && Number.isSafeInteger(max) && max > 0 && max <= PARALLEL_MAX
    && (queued === undefined || (typeof queued === 'number' && Number.isSafeInteger(queued) && queued >= 0 && queued < WORKER_QUEUE))
}

export type WaitingForUserKind = 'approval' | 'question' | 'other'

function waitingForUserOf(value: unknown): WaitingForUserKind | undefined {
  return value === 'approval' || value === 'question' || value === 'other' ? value : undefined
}

function workerReviewCount(parallel: unknown): number {
  if (!isFields(parallel)) return 0
  const v = own(parallel, 'review')
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= PARALLEL_MAX ? v : 0
}

function fromReply(reply: unknown, facts: Facts, rememberedMode: boolean, connectorVersion: string): Diagnostics {
  // Never a simulation, another mode or an independent target: no fallback is offered.
  if (!isFields(reply) || own(reply, 'simulation') !== false || own(reply, 'mode') !== 'subscription' || own(reply, 'target') !== 'desktop') {
    return make('unavailable', rememberedMode ? NEXT.rememberedProbeFailed : NEXT.wrongPeer)
  }
  const merged: Facts = { ...facts, ...peerFacts(reply) }
  if (own(reply, 'ready') !== true) return make('unknown', NEXT.hostNotReady, merged, connectorVersion)
  if (own(reply, 'write') !== true) return make('read-only', merged.flashAvailable === false ? NEXT.readOnlyWithoutFlash
    : rememberedMode ? NEXT.rememberedReadOnly : NEXT.readOnly, merged, connectorVersion)
  // ready/write describe the link. A busy session keeps its grant but cannot
  // accept another turn. Older hosts omit canSendNow and keep their old advice.
  if (merged.flashAvailable === false) return make('ready', NEXT.readyWithoutFlash, merged, connectorVersion)
  const parallel = own(reply, 'parallel')
  const review = rememberedMode ? workerReviewCount(parallel) : 0
  // The connector sends such a plugin nothing, whatever its session is at, and not to a new work session either.
  if (!quotaOnly(reply)) return make('ready', NEXT.bridgeOutdated + (review > 0 ? `另有 ${review} 个工作会话待核实，接着问旧会话前先请用户核实。` : ''), merged)
  if (own(reply, 'canSendNow') === false) {
    const session = own(reply, 'sessionState')
    // Only the main session is paused: independent work may still go to a new work session.
    const side = rememberedMode && merged.flashAvailable === true && supportsNewWork(parallel)
    if (session === 'review-required') {
      const next = review > 0
        ? (side
          ? `主会话和 ${review} 个工作会话待核实：请用户在 DSH 主会话点「桥接」，按原任务号核对并本人确认已停再解除，不要换 requestId 重发。独立新任务可用 sessionId:"new" 另开，接着问旧会话前先核实。`
          : `主会话和 ${review} 个工作会话待核实：请用户在 DSH 按原任务号核对，确认已停止后再解除暂停，不要重发。`)
        : (side ? NEXT.mainReviewParallel : NEXT.sessionReview)
      return make('ready', next, merged, connectorVersion)
    }
    const suffix = review > 0 ? `另有 ${review} 个工作会话待核实，接着问旧会话前先请用户核实。` : ''
    if (session === 'busy') {
      const waiting = waitingForUserOf(own(reply, 'waitingForUser'))
      const noClient = waiting !== undefined && own(reply, 'waitingNoClient') === true
      if (side) {
        if (waiting !== undefined) {
          const lead = noClient
            ? (waiting === 'approval' ? '主会话等待确认（当前无前端窗口）：DSH 桌面正在等用户在弹窗里批准或拒绝工具调用，请用户先打开 DSH 窗口'
              : waiting === 'question' ? '主会话等待确认（当前无前端窗口）：DSH 桌面正在等用户在弹窗里回答问题，请用户先打开 DSH 窗口'
              : '主会话等待确认（当前无前端窗口）：DSH 桌面有待用户确认的弹窗，请用户先打开 DSH 窗口')
            : (waiting === 'approval' ? '主会话正等用户审批：DSH 桌面正在等用户在弹窗里批准或拒绝工具调用'
              : waiting === 'question' ? '主会话正等用户回答：DSH 桌面正在等用户在弹窗里回答问题'
              : '主会话正等用户确认：DSH 桌面有待用户确认的弹窗')
          return make('ready', review > 0
            ? `${lead}；另有 ${review} 个工作会话待核实，接着问旧会话前先请用户核实，不要换 requestId 重发。新任务可用 sessionId:"new" 另开。`
            : `${lead}。已有任务按原任务号查，不要换 requestId 重发。独立的新任务可用 sessionId:"new" 另开工作会话。`, merged, connectorVersion)
        }
        return make('ready', review > 0
          ? `主会话正忙，请等当前回合结束；另有 ${review} 个工作会话待核实，接着问旧会话前先请用户核实，不要换 requestId 重发。新任务可用 sessionId:"new" 另开。`
          : NEXT.mainBusyParallel, merged, connectorVersion)
      }
      const base = noClient
        ? (waiting === 'approval' ? NEXT.sessionWaitingApprovalNoClient
          : waiting === 'question' ? NEXT.sessionWaitingQuestionNoClient
          : NEXT.sessionWaitingOtherNoClient)
        : (waiting === 'approval' ? NEXT.sessionWaitingApproval
          : waiting === 'question' ? NEXT.sessionWaitingQuestion
          : waiting === 'other' ? NEXT.sessionWaitingOther
          : NEXT.sessionBusy)
      return make('ready', `${base}${suffix}`, merged, connectorVersion)
    }
    const base = session === 'subscription-exhausted' ? NEXT.quotaUsedUp
      : session === 'work-routes-restricted' ? NEXT.workRoutesRestricted
      : session === 'smart-flash-outdated' ? NEXT.flashOutdated
      : session === 'subscription-not-configured' ? NEXT.noSubscription
      : session === 'region-unavailable' ? NEXT.regionUnavailable
      : session === 'permission-bypass' ? NEXT.permissionBypass
      : rememberedMode && session === 'session-not-live' ? NEXT.coldSession : NEXT.sessionUnavailable
    return make('ready', `${base}${suffix}`, merged, connectorVersion)
  }
  if (own(reply, 'availableLines') === 0) {
    const suffix = review > 0 ? `另有 ${review} 个工作会话待核实，接着问旧会话前先请用户核实。` : ''
    return make('ready', NEXT.waitingForLines + suffix, merged, connectorVersion)
  }
  if (rememberedMode && own(reply, 'sessionState') === 'session-not-live') {
    return make('ready', NEXT.coldSession + (review > 0 ? `另有 ${review} 个工作会话待核实，接着问旧会话前先请用户核实。` : ''), merged, connectorVersion)
  }
  return make('ready', review > 0
    ? `已连接且可发单：新任务照常可以派，用 bridge_submit 发单；另有 ${review} 个工作会话待核实，接着问旧会话前先请用户在 DSH 核实，不要重发。`
    : NEXT.ready, merged, connectorVersion)
}

/** Why a link that was up went away, from the failure of a request on it. */
function lossNext(code: string, reason: string | undefined): string {
  if (code === 'E_LINK_REVOKED') return reason === 'expired' ? NEXT.expired : reason === 'revoked' ? NEXT.revokedByOwner : NEXT.authLost
  if (code === 'PAIR_EXPIRED') return NEXT.expired
  if (code === 'UNPAIRED') return NEXT.authLost
  if (code === 'E_LINK_CLOSED' && reason === 'closing') return NEXT.hostClosedLink
  return NEXT.linkLost
}

function fromFailure(code: string | undefined, reason: string | undefined, host: HostEvidence, facts: Facts, rememberedMode: boolean, connectorVersion: string): Diagnostics {
  if (code !== undefined && (LINK_LOSS.has(code) || AUTH_LOST.has(code))) {
    const down = hostDown(host)
    if (down !== undefined) return make('unavailable', down, facts, connectorVersion)
    const next = !rememberedMode ? lossNext(code, reason)
      : AUTH_LOST.has(code) || reason === 'device-key' ? NEXT.rememberedRequired : NEXT.grantUnreachable
    return make('disconnected', next, facts, connectorVersion)
  }
  if (code === 'JOURNAL_BUSY') return make('unknown', NEXT.journalBusy, facts, connectorVersion)
  if (code === 'E_LINK_TIMEOUT') return make('unknown', NEXT.probeTimeout, facts, connectorVersion)
  if (code === 'E_LINK_BUSY') {
    if (reason === 'busy' || reason === 'already-paired') {
      return make('disconnected', rememberedMode ? NEXT.rememberedHostFull : NEXT.hostFull, facts, connectorVersion)
    }
    return make('unknown', NEXT.probeBusy, facts, connectorVersion)
  }
  return make('unknown', rememberedMode ? NEXT.rememberedProbeFailed : NEXT.probeFailed, facts, connectorVersion)
}

/**
 * DesktopClient's stable reason why there is no link (`LinkEnd`), read while
 * the host is not known to be down. `undefined`: no verdict here (`cancelled`,
 * or a reason this reader does not know), so `error` and the records decide.
 * @param reason - `ended.reason`.
 * @param lost - the client lost a link it had (`error` is `LINK_LOST`) rather than failing to pair.
 */
function endedVerdict(reason: string, lost: boolean, host: HostEvidence, rememberedMode: boolean): [DiagnosticState, string] | undefined {
  if (rememberedMode) {
    switch (reason) {
      case 'closed': return ['disconnected', NEXT.rememberedDetached]
      case 'revoked':
      case 'expired':
      case 'device-key': return ['disconnected', NEXT.rememberedRequired]
      case 'host-closed':
      case 'link-lost':
      case 'unreachable':
      case 'protocol': return ['disconnected', NEXT.grantUnreachable]
      case 'busy': return ['disconnected', NEXT.rememberedHostFull]
      case 'unverified':
      case 'unexpected-peer': return ['unavailable', NEXT.rememberedProbeFailed]
      default: return undefined
    }
  }
  switch (reason) {
    case 'closed': return ['disconnected', NEXT.closedHere]
    case 'revoked': return ['disconnected', NEXT.revokedByOwner]
    case 'expired': return ['disconnected', NEXT.expired]
    case 'host-closed': return ['disconnected', NEXT.hostClosedLink]
    case 'link-lost': return ['disconnected', NEXT.linkLost]
    case 'protocol': return lost ? ['disconnected', NEXT.linkLost] : ['unpaired', NEXT.handshake]
    case 'rejected':
    case 'pair-timeout': return ['unpaired', NEXT.pairRefused]
    case 'unreachable': return host.status === 'loaded' ? ['unpaired', NEXT.noListener] : ['unavailable', NEXT.unreachable]
    case 'busy': return ['unpaired', NEXT.hostFull]
    case 'device-key': return ['unpaired', NEXT.deviceKey]
    case 'unverified':
    case 'unexpected-peer': return ['unpaired', NEXT.unverifiedPeer]
    default: return undefined
  }
}

/** The last pairing attempt failed with `error` while the host is not known to be down. */
function pairingNext(error: string): string {
  switch (error) {
    case 'E_LINK_REJECTED':
    case 'E_LINK_TIMEOUT':
      return NEXT.pairRefused
    case 'E_LINK_UNAVAILABLE':
      return NEXT.noListener
    case 'E_LINK_BUSY':
      return NEXT.hostFull
    case 'E_LINK_PROTOCOL':
      return NEXT.handshake
    case 'LINK_FAILED':
      // DesktopClient's code for a failed identity proof or a peer that is not the live desktop host.
      return NEXT.unverifiedPeer
    case 'E_LINK_CLOSED':
    case 'E_LINK_REVOKED':
      return NEXT.pairClosed
    case 'E_LINK_NAME':
    case 'E_LINK_OPTIONS':
      return NEXT.badAlias
    default:
      return NEXT.pairFailed
  }
}

/**
 * One state and one next step from the evidence. Pure: no I/O.
 * - A probe decides whenever there is one: its reply is the only way to
 *   `ready` / `read-only`; its failure is `disconnected` or `unknown`.
 * - Without a link: a pending pairing is `unpaired`; a host that is down is
 *   `unavailable`; then the client's `ended` reason; a lost link is
 *   `disconnected`; a failed pairing is `unpaired` (`unavailable` when nobody
 *   listens and no live record exists); otherwise a live record is `loaded`
 *   and anything else `unknown`.
 */
export function diagnose({ host, client, probe, rememberedMode = false, connectorVersion = CONNECTOR_VERSION }: DiagnoseInput): Diagnostics {
  if (host.status === 'incompatible') return make('incompatible', NEXT.incompatible, { version: host.version })
  const facts = hostFacts(host)
  const out = (state: DiagnosticState, next: string) => make(state, next, facts, connectorVersion)
  if (probe !== undefined) return probe.ok ? fromReply(probe.reply, facts, rememberedMode, connectorVersion)
    : fromFailure(probe.code, probe.reason, host, facts, rememberedMode, connectorVersion)
  // Paired without a probe answer: nothing confirms the link.
  if (client?.paired === true) return out('unknown', rememberedMode ? NEXT.rememberedProbeFailed : NEXT.probeFailed)
  if (client?.pending === true) return out('unpaired', NEXT.confirmCode)
  if (host.status === 'flash-only') return out('unknown', host.flashAvailable ? NEXT.flashOnly : NEXT.unconfirmed)
  const down = hostDown(host)
  if (down !== undefined) return out('unavailable', down)
  const error = client?.error
  if (error === 'JOURNAL_BUSY') return out('unknown', NEXT.journalBusy)
  if (error === 'DEVICE_DETACHED') return out('disconnected', NEXT.rememberedDetached)
  const pairNext = (next: string) => host.status === 'loaded' && facts.flashAvailable === false ? NEXT.loadedWithoutFlash : next
  const ended = client?.ended === undefined ? undefined : endedVerdict(client.ended, error === 'LINK_LOST', host, rememberedMode)
  if (ended !== undefined) return out(ended[0], pairNext(ended[1]))
  if (error === 'LINK_LOST') return out('disconnected', pairNext(NEXT.linkLost))
  // A wrapping client that holds a grant could not reach the host with it: re-pairing is not the step.
  if (error === 'LINK_UNAVAILABLE') return out('disconnected', NEXT.grantUnreachable)
  if (rememberedMode && error === 'E_LINK_BUSY') return out('disconnected', NEXT.rememberedHostFull)
  if (error !== undefined && error !== 'E_LINK_CANCELLED') {
    if (error === 'E_LINK_UNAVAILABLE' && host.status !== 'loaded') return out('unavailable', NEXT.unreachable)
    return out('unpaired', pairNext(pairingNext(error)))
  }
  if (host.status === 'loaded') return out('loaded', pairNext(rememberedMode ? NEXT.rememberedRequired : NEXT.loaded))
  return out('unknown', host.status === 'absent' ? NEXT.noRecord : NEXT.unconfirmed)
}

// ---------------------------------------------------------------------------
// bridge_health
// ---------------------------------------------------------------------------

/** What the health handler needs of the connector's client: DesktopClient, or a wrapper that passes `health` through. */
export type HealthClient = { handle(command: Command): Promise<unknown> }

export type HealthOptions = {
  /** The DSH home whose records are read. Default: `defaultDshHome()` (`$DSH_HOME` or `~/.dsh`), on every call. */
  home?: () => string
  /** Process and file probes (tests). */
  probes?: HostProbes
  /** By construction this connector cannot open a manual pairing prompt. */
  rememberedMode?: boolean
  /** Override this connector's version (tests). Default: {@link CONNECTOR_VERSION}. */
  connectorVersion?: string
}

const CODE = /^[A-Z][A-Z0-9_]{1,63}$/
const REASON = /^[a-z][a-z-]{0,31}$/

/**
 * The client's own snapshot, which it returns for `health` while it holds no
 * link: it says `paired`. The host's reply never does, and a wrapping client
 * that merges the host's reply into its state says `paired:true` with the
 * host's `ready:true`; both of those are the peer's answer, not a snapshot.
 */
function clientState(reply: unknown): Fields | undefined {
  if (!isFields(reply) || typeof own(reply, 'paired') !== 'boolean') return undefined
  return own(reply, 'paired') === true && own(reply, 'ready') === true ? undefined : reply
}

function clientView(state: Fields): ClientView {
  const error = own(state, 'error')
  const ended = own(state, 'ended')
  const reason = isFields(ended) ? own(ended, 'reason') : undefined
  return {
    paired: own(state, 'paired') === true,
    pending: own(state, 'pending') === true,
    ...(typeof error === 'string' && CODE.test(error) ? { error } : {}),
    ...(typeof reason === 'string' && REASON.test(reason) ? { ended: reason } : {}),
  }
}

/** Codes only: a host's remote code or message when it is one, never free text. */
function failureOf(error: unknown): { ok: false; code?: string; reason?: string } {
  const e = (error !== null && typeof error === 'object' ? error : {}) as { code?: unknown; remoteCode?: unknown; message?: unknown; reason?: unknown }
  let code = typeof e.code === 'string' && CODE.test(e.code) ? e.code : undefined
  if (code === undefined || code === 'E_LINK_REMOTE') {
    const named = [e.remoteCode, e.message].find((value): value is string => typeof value === 'string' && CODE.test(value))
    if (named !== undefined) code = named
  }
  const reason = typeof e.reason === 'string' && REASON.test(e.reason) ? e.reason : undefined
  return { ok: false, ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) }
}

/**
 * `parallel` as the plugin reports it, numbers and a flag only. A plugin that predates it
 * (0.2.18 and older) cannot run jobs side by side: `supported:false`.
 */
function parallelView(value: unknown) {
  if (!isFields(value)) return { enabled: false, max: 0, running: 0, queued: 0, supported: false }
  const count = (key: string, limit = PARALLEL_MAX) => {
    const v = own(value, key)
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= limit ? v : undefined
  }
  const running = count('running')
  const waiting = count('waiting') ?? 0, stopping = count('stopping') ?? 0, review = count('review') ?? 0
  const consistent = running !== undefined && waiting + stopping <= running
  return { enabled: own(value, 'enabled') === true,
    // An unknown occupancy cannot make every slot look free.
    max: running === undefined ? 0 : count('max') ?? 0,
    // Older hosts report the queue capability without reporting slot occupancy.
    ...(own(value, 'running') === undefined && supportsNewWork(value) ? { canOpenNew: true } : {}),
    running: running ?? 0, queued: count('queued', WORKER_QUEUE) ?? 0,
    ...(consistent && waiting ? { waiting } : {}),
    ...(consistent && stopping ? { stopping } : {}),
    ...(review ? { review } : {}),
    // Absent: a plugin that cannot open a work session in a folder T3 names.
    ...(typeof own(value, 'folders') === 'boolean' ? { folders: own(value, 'folders') } : {}) }
}

/** A failed health RPC keeps its original MCP error; only this projection is added. */
export class HealthProbeError extends Error {
  readonly diagnostics: Diagnostics

  constructor(diagnostics: Diagnostics, cause: unknown) {
    super('Desktop health probe failed', { cause })
    this.diagnostics = diagnostics
  }
}

/**
 * Read the activation record before either probe can reconnect a remembered
 * device. An incompatible host cannot answer. Otherwise pass connection
 * through unchanged and send one health request per health call. The reply is the
 * old one (`client`'s answer and `router`) plus `diagnostics`. A probe exception
 * is still a tool error, with the original cause and a redacted diagnosis.
 * @param client - DesktopClient('subscription'), or a wrapper that passes `health` through unchanged.
 * @param options - home and probes.
 */
export function createDesktopHealth(client: HealthClient, options: HealthOptions = {}) {
  const probes = options.probes ?? defaultProbes
  const homeOf = options.home ?? defaultDshHome
  const rememberedMode = options.rememberedMode ?? false
  const connectorVersion = options.connectorVersion ?? CONNECTOR_VERSION
  return async function health(kind: 'health' | 'connection' = 'health'): Promise<Record<string, unknown>> {
    let home: string | undefined
    try {
      home = homeOf()
    } catch {
      home = undefined
    }
    const host = home === undefined ? { status: 'unreadable' as const } : hostEvidence(home, probes)
    if (host.status === 'incompatible') {
      return { target: 'desktop', mode: 'subscription', simulation: false, paired: false, pending: false,
        ready: false, write: false, allowSend: false, canSendNow: false, diagnostics: diagnose({ host }) }
    }
    if (kind === 'connection') return client.handle({ kind }) as Promise<Record<string, unknown>>
    let reply: unknown
    let failure: { cause: unknown } | undefined
    try {
      reply = await client.handle({ kind: 'health' })
    } catch (cause) {
      failure = { cause }
    }
    if (failure !== undefined) {
      const diagnostics = diagnose({ host, probe: failureOf(failure.cause), rememberedMode, connectorVersion })
      throw new HealthProbeError(diagnostics, failure.cause)
    }
    const router = home === undefined ? { host: 'not-confirmed' as const } : routerHealth(home, probes)
    const state = clientState(reply)
    const diagnostics = diagnose(state === undefined ? { host, rememberedMode, connectorVersion, probe: { ok: true, reply } }
      : { host, rememberedMode, connectorVersion, client: clientView(state) })
    // diagnostics.capabilities is the validated copy (diagnostics.ts reads it first); do not send the list twice.
    // An older plugin says what its session could take; the connector sends it nothing.
    const refused = isFields(reply) && diagnostics.state === 'ready' && !quotaOnly(reply)
    const fields: Fields = !isFields(reply) ? {} : !refused ? reply
      : { ...reply, canSendNow: false, ...(own(reply, 'flashAvailable') === false ? {} : { sessionState: 'bridge-outdated' }) }
    const { capabilities: _raw, parallel, sessionBusy, waitingForUser: rawWaiting, waitingNoClient: rawNoClient, ...rest } = fields
    const waitingForUser = state === undefined && (diagnostics.state === 'ready' || diagnostics.state === 'read-only')
      ? waitingForUserOf(rawWaiting) : undefined
    const waitingNoClient = waitingForUser !== undefined && rawNoClient === true ? true : undefined
    // The optional activity flag describes a paired session with a review hold.
    const showBusy = diagnostics.state === 'ready' && Object.hasOwn(fields, 'sessionBusy') && typeof sessionBusy === 'boolean'
      && own(fields, 'paired') === true && own(fields, 'pending') !== true
      && (!Object.hasOwn(fields, 'allowSend') || fields.allowSend === true)
      && own(fields, 'sessionState') === 'review-required' && own(fields, 'canSendNow') === false
    return { ...(diagnostics.capabilities === undefined && _raw !== undefined ? { capabilities: _raw } : {}), ...rest,
      ...(showBusy ? { sessionBusy } : {}),
      ...(waitingForUser === undefined ? {} : { waitingForUser }),
      ...(waitingNoClient ? { waitingNoClient } : {}),
      ...(state === undefined ? { parallel: refused ? { ...parallelView(parallel), canOpenNew: false } : parallelView(parallel) } : {}), router, diagnostics }
  }
}
