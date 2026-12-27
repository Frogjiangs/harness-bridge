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
 *    link error) and the activation records under the DSH home, newest format
 *    first: the bridge's own `state/harness-bridge/activation.json` (A01), else
 *    Smart Flash 0.2.1's `state/smart-flash-subscriptions/activation.json`. A
 *    record can at most say `loaded`. One whose process is gone, that predates
 *    this boot or whose process cannot be checked never does.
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
import { PARALLEL_MAX, WORKER_QUEUE, type Command } from './protocol.ts'

declare const __HB_VERSION__: string | undefined
/** This connector's version (the release define, or `dev` for an unreleased build). */
export const CONNECTOR_VERSION = typeof __HB_VERSION__ === 'string' && __HB_VERSION__.length > 0 ? __HB_VERSION__ : 'dev'
/** Appended to `next` when the DSH plugin's reported version is lower than this connector's. */
export const UPGRADE_PLUGIN = 'DSH 里的桥比当前连接器旧，请升级 DSH 里的桥；如果是特意退回旧版，重开 T3 对话就行。'
/** Appended to `next` when this connector's version is lower than the DSH plugin's. */
export const UPGRADE_CONNECTOR = 'DSH 的桥已经更新，重开这个 T3 对话就能用上新版。'

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

/** Every value `diagnostics.state` takes. */
export const DIAGNOSTIC_STATES = ['unavailable', 'unknown', 'loaded', 'unpaired', 'read-only', 'ready', 'disconnected'] as const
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

export const MANUAL_PAIR = '需临时连接时，启动不带 --remembered 的 dsh-bridge.mjs；在 DSH 桥接面板启用连接，复制完整连接名，调用 bridge_pair 由本人确认。'

/** The grant is still there: once DSH is open, or done starting, the link comes back by itself. */
const COMES_BACK = '连不上 DSH，多半是没打开或还在启动。请用户打开 DSH Desktop，已记住的授权会自动接上，不用重新配对。DSH 已经开着的话，请在原会话的「桥接」里确认桥接没有停用。'
/** Remembered-device pipe is at its concurrent T3 dialog limit; closing unused T3 dialogs frees slots without re-pairing. */
const PEERS_FULL = 'DSH 端的连接位已满，这个 T3 对话连不上。请用户关掉几个不用的 T3 对话后再试，不用重新配对。'

/** The `next` texts: one per cause, each a single recovery or usage step. */
export const NEXT = {
  ready: '已连接且可发单：用 bridge_submit 发单，结果按原任务编号用 bridge_status 或 bridge_wait 查询。',
  sessionBusy: '会话忙：请等当前回合结束；已提交的任务按原任务号查状态，不要重发。',
  sessionReview: '会话有待核实任务：请在 DSH 按原任务号核对并确认已停止，再解除会话暂停。不要重发。',
  mainBusyParallel: '主会话正忙，请等当前回合结束。已有任务按原任务号查，不要换 requestId 重发。独立的新任务可用 sessionId:"new" 另开工作会话。',
  mainReviewParallel: '主会话有旧任务待核实。请用户在 DSH 主会话点「桥接」，按原任务号核对，本人确认已停再解除暂停。原号用 bridge_list 查，不要换 requestId 重发。独立的新任务可用 sessionId:"new" 另开工作会话。',
  sessionUnavailable: '已连接，但会话当前不能接收新任务：请在 DSH 桥接面板查看原因；已有任务按原任务号查询。',
  quotaUsedUp: '订阅额度用完了，现在发单会被拒：请用户等额度恢复，或在 DSH 换用其他订阅。已有任务按原任务号查询。',
  noSubscription: '还没接入订阅账号，现在发单会被拒：请用户到 DSH「设置 → 模型」添加。',
  regionUnavailable: '当前地区或网络不可用，现在发单会被拒：请用户检查网络或代理地区设置，或改用其他可用线路。已有任务按原任务号查询。',
  permissionBypass: '会话当前是完全权限，不能收任务：请用户在 DSH 改为「只能查看」或「工作区内修改」。已有任务按原任务号查询。',
  coldSession: '已授权的会话尚未打开：查旧任务直接用原任务号，发新任务时会按需打开会话。',
  /** Said after any other advice while the owner has the official balance on. */
  officialBalance: '官方余额开着：订阅满了或用不了时，任务会走官方余额，按量扣费。',
  readyWithoutFlash: '已连接且有发送许可，但 Smart Flash 当前不可用，发单会被拒绝：先在 DSH 启用 Smart Flash，再查 bridge_health。',
  readOnly: '此连接只能查看：需要发单时先 bridge_disconnect，再由本人在 DSH 重新配对并勾选允许发送。',
  readOnlyWithoutFlash: '此连接只能查看，Smart Flash 也不可用：如需发单，先在 DSH 启用 Smart Flash。',
  loaded: 'Bridge 已在 DSH 载入：在要用的会话打开桥接面板启用连接，复制完整连接名后调用 bridge_pair。',
  loadedWithoutFlash: 'Bridge 已载入，Smart Flash 当前不可用：只读诊断仍可用；要启用手工连接，先在 DSH 启用 Smart Flash。',
  loadedLegacy: 'DSH 已载入 Smart Flash：在会话的桥接面板启用连接，复制完整连接名后调用 bridge_pair（看不到桥接面板时先在 DSH 启用 Harness Bridge）。',
  flashOnly: '只确认了 Smart Flash：请在 DSH 确认已启用 Harness Bridge，再查 bridge_health。',
  confirmCode: '配对等待本人确认：请用户在 DSH 桥接面板输入这六位码，要让 T3 发任务就同时勾选「允许 T3 发送和取消任务」，再确认；等用户回复后再调用一次 bridge_connection 查看结果，不要循环查询。',
  pairRefused: '配对未获确认（被拒绝或超时）：如仍需连接，重新 bridge_pair，并请本人在 DSH 及时核对确认。',
  noListener: '这个连接名当前没有会话在监听：在 DSH 会话的桥接面板重新启用连接，复制新的完整连接名后再 bridge_pair。',
  hostFull: 'DSH 端的连接位已满，或另一个配对正在等本人确认：请用户在 DSH 的桥接面板处理掉那个配对请求，或断开不再使用的 T3 连接，再重新 bridge_pair。',
  handshake: '握手失败：确认 T3 连接器与 DSH 中的 Bridge 为同一版本后，重新 bridge_pair。',
  unverifiedPeer: '对方未通过 DSH 实时 Bridge 校验：只使用日用 DSH 桥接面板显示的完整连接名重新 bridge_pair。',
  pairClosed: '配对过程中连接被关闭：确认该会话仍打开且已启用桥接，再重新 bridge_pair。',
  badAlias: '连接名无效：从 DSH 桥接面板复制完整连接名后重新 bridge_pair。',
  pairFailed: '上次配对未完成：从 DSH 桥接面板复制完整连接名后重新 bridge_pair。',
  deviceKey: '本机与 DSH 记录的设备密钥不一致，旧授权不能沿用：请本人在 DSH 核对后重新 bridge_pair。',
  closedHere: '本端已断开连接：需要继续时用桥接面板上的完整连接名重新 bridge_pair，并由本人在 DSH 确认。',
  linkLost: '连接已断开：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
  grantUnreachable: COMES_BACK + '已有任务按原编号查询，不要重发。',
  rememberedRequired: '本机授权没有了（撤销过、停用过桥接，或还没记住过）：请用户在 DSH 原会话点「桥接」→「管理连接」→「记住这台电脑」，之后会自动接上。没有这个按钮就先按 bridge_pair 的说明配对一次。先按原任务编号查询，不要重发。',
  rememberedReadOnly: '本机授权只能查看：需要发单时，请用户在原会话点「桥接」→「管理连接」→「改权限」，选「可发单」。',
  rememberedDetached: '这个对话主动断开过，本机授权还在：重开 T3 对话就会自动连上，不用重新配对。',
  rememberedHostFull: PEERS_FULL,
  rememberedProbeFailed: '已记住的连接未通过健康检查：在 DSH 核对本机授权及两端版本后再查 bridge_health。',
  revokedByOwner: '授权已被本人在 DSH 撤回：如需继续，请本人重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
  expired: '授权已到期：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
  authLost: '授权已失效（被撤回或已到期）：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
  hostClosedLink: 'DSH 端已关闭这条连接（会话停用了桥接或已关闭）：在会话的桥接面板重新启用连接，用新的完整连接名重新 bridge_pair。',
  hostExited: 'DSH Desktop 没在运行：请用户打开它，再查 bridge_health。记住过本机的会自动接上，不用重新配对。',
  bridgeClosed: 'Harness Bridge 已在 DSH 停用：在 DSH 重新启用 Harness Bridge 后再查 bridge_health。',
  flashClosed: 'Smart Flash 已在 DSH 停用，旧版 Bridge 随之停止：在 DSH 启用 Smart Flash 与 Harness Bridge 后再查 bridge_health。',
  unreachable: '连接名对应的 DSH 会话不可达：打开 DSH Desktop 并在会话的桥接面板启用连接后，用新的完整连接名重新 bridge_pair。',
  wrongPeer: '所连对象不是日用 DSH 的实时 Bridge：先 bridge_disconnect，再用日用 DSH 桥接面板的完整连接名重新配对。',
  hostNotReady: 'DSH 报告 Bridge 暂未就绪：稍后再查 bridge_health，期间不要发单。',
  noRecord: '当前 DSH_HOME 下没有 Bridge 载入记录：打开 DSH Desktop 并启用 Harness Bridge 后再查 bridge_health。',
  unconfirmed: '无法确认 Bridge 是否已在 DSH 载入：在 DSH Desktop 确认 Harness Bridge 已启用后再查 bridge_health。',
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
/** Smart Flash 0.2.1's record, the only one an older install writes. */
export const LEGACY_ACTIVATION = ['state', 'smart-flash-subscriptions', 'activation.json'] as const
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
    return true
  } catch (error) {
    // EPERM: a process holds the pid but cannot be checked (another user, elevated).
    return (error as { code?: unknown } | null)?.code === 'EPERM' ? undefined : false
  }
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
export type HostStatus = 'loaded' | 'closed' | 'exited' | 'unverified' | 'unreadable' | 'absent' | 'flash-only'
export type HostEvidence = {
  status: HostStatus
  /** `bridge`: A01's record. `legacy`: the activation file owned by Smart Flash. */
  source?: 'bridge' | 'legacy'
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
  if (!validPid(pid) || !isTime(at) || (phase !== 'ready' && phase !== 'closed') || version === undefined || typeof flash !== 'boolean') {
    return { status: 'unreadable', source: 'bridge' }
  }
  const live = liveness(pid, at, probes)
  if (live !== 'alive') return { status: live, source: 'bridge' }
  if (phase === 'closed') {
    // Bridge's old capability snapshot has ended. Only a separate, live
    // record from this same Host can tell us whether Flash is still active.
    const result: HostEvidence = { status: 'closed', source: 'bridge', version }
    const flashRecord = load(join(home, ...LEGACY_ACTIVATION), probes)
    if (flashRecord.kind === 'record' && own(flashRecord.value, 'pid') === pid) {
      const current = legacyRecord(flashRecord.value, probes)
      if (current.status === 'flash-only') result.flashAvailable = current.flashAvailable
    }
    return result
  }
  const capabilities = capabilitiesOf(own(value, 'capabilities'))
  return { status: 'loaded', source: 'bridge', version, flashAvailable: flash, ...(capabilities === undefined ? {} : { capabilities }) }
}

const LEGACY_LIVE = new Set(['ready', 'panel', 'request'])

/** Smart Flash 0.2.1: `{version, pid, at, mode:'subscription', phase, registered, panel, admitted}`. */
function legacyRecord(value: Fields, probes: HostProbes): HostEvidence {
  const pid = own(value, 'pid')
  const phase = own(value, 'phase')
  const at = own(value, 'at')
  if (own(value, 'mode') !== 'subscription' || !validPid(pid) || typeof phase !== 'string' || (phase !== 'closed' && !LEGACY_LIVE.has(phase))) {
    return { status: 'unreadable', source: 'legacy' }
  }
  const live = liveness(pid, isTime(at) ? at : undefined, probes)
  if (live !== 'alive') return { status: live, source: 'legacy' }
  // Since 0.2.2 Flash can run without Bridge. Only the old bundled versions
  // are a fallback for an absent Bridge record, including after rollback.
  const version = versionOf(own(value, 'version'))
  if (version !== '0.2.0' && version !== '0.2.1') {
    return { status: 'flash-only', source: 'legacy', flashAvailable: phase !== 'closed' }
  }
  // Its version is Smart Flash's own, not the bridge's: it is not reported as `version`.
  return phase === 'closed'
    ? { status: 'closed', source: 'legacy', flashAvailable: false }
    : { status: 'loaded', source: 'legacy', flashAvailable: true }
}

function evaluate(path: string, source: 'bridge' | 'legacy', read: (value: Fields, probes: HostProbes) => HostEvidence, probes: HostProbes): HostEvidence {
  const loaded = load(path, probes)
  if (loaded.kind === 'absent') return { status: 'absent', source }
  if (loaded.kind === 'invalid') return { status: 'unreadable', source }
  return read(loaded.value, probes)
}

/**
 * The host as its activation records describe it. A01's record decides when its
 * process is alive (`loaded` or `closed`); otherwise a live 0.2.1 Smart Flash
 * record does, which covers an install rolled back to 0.2.1 that still has an
 * old A01 record. Failing both, the least conclusive finding is reported.
 * @param home - the DSH home.
 * @param probes - process and file probes.
 */
export function hostEvidence(home: string, probes: HostProbes = defaultProbes): HostEvidence {
  try {
    const bridge = evaluate(join(home, ...BRIDGE_ACTIVATION), 'bridge', value => bridgeRecord(value, probes, home), probes)
    if (bridge.status === 'loaded' || bridge.status === 'closed') return bridge
    const legacy = evaluate(join(home, ...LEGACY_ACTIVATION), 'legacy', legacyRecord, probes)
    if (legacy.status === 'loaded' || legacy.status === 'closed' || legacy.status === 'flash-only') return legacy
    for (const status of ['unverified', 'unreadable', 'exited'] as const) {
      if (bridge.status === status) return bridge
      if (legacy.status === status) return legacy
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
    const text = probes.read(join(home, ...LEGACY_ACTIVATION))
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
  if (host.status === 'closed') return host.source === 'legacy' ? NEXT.flashClosed : NEXT.bridgeClosed
  return undefined
}

/**
 * A remembered connection may queue independent work even when all slots are busy.
 * Older plugins omit parallel, and disabled hosts report no effective capacity.
 */
function supportsNewWork(parallel: unknown): boolean {
  if (!isFields(parallel) || own(parallel, 'enabled') !== true) return false
  // Some older hosts only said whether the feature was enabled and the cap.
  // This advice describes queueing on a different session, not free slots.
  const max = own(parallel, 'max'), queued = own(parallel, 'queued')
  return typeof max === 'number' && Number.isSafeInteger(max) && max > 0 && max <= PARALLEL_MAX
    && (queued === undefined || (typeof queued === 'number' && Number.isSafeInteger(queued) && queued >= 0 && queued < WORKER_QUEUE))
}

function workerReviewCount(parallel: unknown): number {
  if (!isFields(parallel)) return 0
  const v = own(parallel, 'review')
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= PARALLEL_MAX ? v : 0
}

function fromReply(reply: unknown, facts: Facts, rememberedMode: boolean, connectorVersion: string): Diagnostics {
  const told = usable(reply, facts, rememberedMode, connectorVersion)
  if (told.state !== 'ready' || !isFields(reply) || own(reply, 'officialBalance') !== true
    || own(reply, 'officialBalanceServesT3') === false) return told
  // Keep any version-mismatch reminder at the very end so callers (e.g. doctor.mjs) can strip it cleanly.
  const hint = versionHint(told.version, connectorVersion)
  const next = hint && told.next.endsWith(hint)
    ? `${told.next.slice(0, -hint.length)}${NEXT.officialBalance}${hint}`
    : `${told.next}${NEXT.officialBalance}`
  return { ...told, next }
}

function usable(reply: unknown, facts: Facts, rememberedMode: boolean, connectorVersion: string): Diagnostics {
  // Never a simulation, another mode or an independent target: no fallback is offered.
  if (!isFields(reply) || own(reply, 'simulation') !== false || own(reply, 'mode') !== 'subscription' || own(reply, 'target') !== 'desktop') {
    return make('unavailable', rememberedMode ? NEXT.rememberedProbeFailed : NEXT.wrongPeer)
  }
  const merged = { ...facts, ...peerFacts(reply) }
  if (own(reply, 'ready') !== true) return make('unknown', NEXT.hostNotReady, merged, connectorVersion)
  if (own(reply, 'write') !== true) return make('read-only', merged.flashAvailable === false ? NEXT.readOnlyWithoutFlash
    : rememberedMode ? NEXT.rememberedReadOnly : NEXT.readOnly, merged, connectorVersion)
  // ready/write describe the link. A busy session keeps its grant but cannot
  // accept another turn. Older hosts omit canSendNow and keep their old advice.
  if (merged.flashAvailable === false) return make('ready', NEXT.readyWithoutFlash, merged, connectorVersion)
  const parallel = own(reply, 'parallel')
  const review = rememberedMode ? workerReviewCount(parallel) : 0
  if (own(reply, 'canSendNow') === false) {
    const session = own(reply, 'sessionState')
    // Only the main session is paused: independent work may still go to a new work session.
    const side = rememberedMode && merged.flashAvailable === true && supportsNewWork(parallel)
    if (session === 'review-required') {
      const next = review > 0
        ? (side
          ? `主会话和 ${review} 个工作会话待核实：请用户在 DSH 主会话点「桥接」，按原任务号核对并本人确认已停再解除，不要换 requestId 重发。独立新任务可用 sessionId:"new" 另开，接着问旧会话前先核实。`
          : `主会话和 ${review} 个工作会话待核实：请在 DSH 按原任务号核对并本人确认已停止，再解除会话暂停，不要重发。`)
        : (side ? NEXT.mainReviewParallel : NEXT.sessionReview)
      return make('ready', next, merged, connectorVersion)
    }
    const suffix = review > 0 ? `另有 ${review} 个工作会话待核实，接着问旧会话前先请用户核实。` : ''
    if (session === 'busy' && side) {
      return make('ready', review > 0
        ? `主会话正忙，请等当前回合结束；另有 ${review} 个工作会话待核实，接着问旧会话前先请用户核实，不要换 requestId 重发。新任务可用 sessionId:"new" 另开。`
        : NEXT.mainBusyParallel, merged, connectorVersion)
    }
    const base = session === 'busy' ? NEXT.sessionBusy
      : session === 'subscription-exhausted' ? NEXT.quotaUsedUp
      : session === 'subscription-not-configured' ? NEXT.noSubscription
      : session === 'region-unavailable' ? NEXT.regionUnavailable
      : session === 'permission-bypass' ? NEXT.permissionBypass
      : rememberedMode && session === 'session-not-live' ? NEXT.coldSession : NEXT.sessionUnavailable
    return make('ready', `${base}${suffix}`, merged, connectorVersion)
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
  if (host.status === 'loaded') return out('loaded', pairNext(rememberedMode ? NEXT.rememberedRequired
    : host.source === 'legacy' ? NEXT.loadedLegacy : NEXT.loaded))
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
 * The `bridge_health` handler of the desktop connector. Each call sends exactly
 * one `{kind:'health'}` through `client`, which answers from its own state
 * while it holds no link, then reads the activation records. The reply is the
 * old one (`client`'s answer and `router`) plus `diagnostics`. A probe exception
 * is still a tool error, with the original cause and a redacted diagnosis.
 * @param client - DesktopClient('subscription'), or a wrapper that passes `health` through unchanged.
 * @param options - home and probes.
 */
export function createDesktopHealth(client: HealthClient, options: HealthOptions = {}): () => Promise<Record<string, unknown>> {
  const probes = options.probes ?? defaultProbes
  const homeOf = options.home ?? defaultDshHome
  const rememberedMode = options.rememberedMode ?? false
  const connectorVersion = options.connectorVersion ?? CONNECTOR_VERSION
  return async function health() {
    let reply: unknown
    let failure: { cause: unknown } | undefined
    try {
      reply = await client.handle({ kind: 'health' })
    } catch (cause) {
      failure = { cause }
    }
    let home: string | undefined
    try {
      home = homeOf()
    } catch {
      home = undefined
    }
    const host = home === undefined ? { status: 'unreadable' as const } : hostEvidence(home, probes)
    if (failure !== undefined) {
      const diagnostics = diagnose({ host, probe: failureOf(failure.cause), rememberedMode, connectorVersion })
      throw new HealthProbeError(diagnostics, failure.cause)
    }
    const router = home === undefined ? { host: 'not-confirmed' as const } : routerHealth(home, probes)
    const state = clientState(reply)
    const diagnostics = diagnose(state === undefined ? { host, rememberedMode, connectorVersion, probe: { ok: true, reply } }
      : { host, rememberedMode, connectorVersion, client: clientView(state) })
    // diagnostics.capabilities is the validated copy (diagnostics.ts reads it first); do not send the list twice.
    const fields: Fields = isFields(reply) ? reply : {}
    const { capabilities: _raw, parallel, sessionBusy, ...rest } = fields
    // The optional activity flag describes a paired session with a review hold.
    const showBusy = diagnostics.state === 'ready' && Object.hasOwn(fields, 'sessionBusy') && typeof sessionBusy === 'boolean'
      && own(fields, 'paired') === true && own(fields, 'pending') !== true
      && (!Object.hasOwn(fields, 'allowSend') || fields.allowSend === true)
      && own(fields, 'sessionState') === 'review-required' && own(fields, 'canSendNow') === false
    return { ...(diagnostics.capabilities === undefined && _raw !== undefined ? { capabilities: _raw } : {}), ...rest,
      ...(showBusy ? { sessionBusy } : {}),
      ...(state === undefined ? { parallel: parallelView(parallel) } : {}), router, diagnostics }
  }
}
