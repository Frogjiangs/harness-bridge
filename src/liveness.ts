/**
 * harness-bridge · 任务活性分类
 *
 * 纯函数：无 I/O、不读系统时钟、不修改入参。时间一律为 UTC epoch 毫秒，`now` 由调用方注入。
 * 时间戳 ≤ 0 或非有限数视为“缺失”；晚于 now 的时间戳（时钟偏差）按“刚刚”处理，不产生负时长。
 *
 * 判定优先级（自上而下，先命中先返回；同 KIND_PRECEDENCE）：
 *  1. terminal     state 为 completed / failed / cancelled 或本人已确认停止的 uncertain → none
 *                  尊重终态：忽略截止时间、心跳、等待、进展等一切活性信号。
 *  2. overdue      有 deadlineAt 且 now > deadlineAt（恰好等于不算）→ reconcile
 *  3. disconnected state 为未核实的 uncertain 或无法识别 → reconcile；
 *                  或有心跳源（lastHeartbeatAt > 0）且 now − lastHeartbeatAt > lostMs → reconcile。
 *                  lastHeartbeatAt = 0 表示无心跳源，永不判失联。
 *  4. waiting      waitingFor 有值 → permission / user / quota: report，tool: none
 *                  显式等待不计为无进展（优先于 stalled）。
 *  5. stalled      running / cancelling 且 now − max(startedAt, lastProgressAt) > stallMs → report
 *                  只认实质进展：lastHeartbeatAt 与 updatedAt（可能随心跳写入而刷新）都不重置进展时钟。
 *  6. running      running / cancelling 的其余情况 → none
 *  7. quiet        queued：尚未开始，本就不期望进展 → none
 *
 * 安全约束：overdue / disconnected 只给 reconcile（先核对实际状态），绝不指示自动重发——
 * 断线或超时时请求可能已经执行，盲目重发会造成重复执行。
 * 调用方约定：等待结束（审批通过、工具返回、用户回复、配额恢复）时请刷新 lastProgressAt，
 * 否则等待时长会被计入“无进展”。
 */

export const DEFAULT_STALL_MS = 120_000; // 超过 120s 无实质进展 → stalled
export const DEFAULT_LOST_MS = 15_000; // 超过 15s 未收到 transport 心跳 → disconnected

export type WaitingFor = 'permission' | 'tool' | 'quota' | 'user' | 'route' | 'session';
export type ActivityKind = 'quiet' | 'running' | 'waiting' | 'stalled' | 'disconnected' | 'overdue' | 'terminal';
export type ActivityAction = 'none' | 'report' | 'reconcile';

export interface ActivitySnapshot {
  /** queued | running | cancelling | completed | failed | cancelled | uncertain */
  state: string;
  /** 本人已确认这条任务停止，原结果仍不明。 */
  reviewed?: boolean;
  startedAt: number;
  updatedAt: number;
  lastProgressAt: number;
  /** 0 = 无心跳源 */
  lastHeartbeatAt: number;
  waitingFor?: WaitingFor;
  deadlineAt?: number;
}

export interface ActivityPolicy {
  stallMs?: number;
  lostMs?: number;
}

export interface Activity {
  kind: ActivityKind;
  message: string;
  action: ActivityAction;
}

/** 判定顺序（先命中先返回）。 */
export const KIND_PRECEDENCE: readonly ActivityKind[] = [
  'terminal',
  'overdue',
  'disconnected',
  'waiting',
  'stalled',
  'running',
  'quiet',
];

const TERMINAL = new Map<string, string>([
  ['completed', '任务已完成（终态），无需操作。'],
  ['failed', '任务已失败（终态）。如需再次执行，请先确认失败原因再人工重新发起，切勿自动重发。'],
  ['cancelled', '任务已停下（终态）。停下之前做过的部分不会撤回，要重做，先请用户到 DSH 核对。'],
]);

interface WaitInfo {
  label: string;
  tip: string;
  action: ActivityAction;
}

const WAITING = new Map<string, WaitInfo>([
  ['permission', { label: '权限审批', tip: '请尽快处理审批请求。', action: 'report' }],
  ['user', { label: '你的回复', tip: '请查看并回复。', action: 'report' }],
  ['quota', { label: '额度/速率限制恢复', tip: '若长时间未恢复，请检查账户额度。', action: 'report' }],
  ['tool', { label: '工具执行返回', tip: '无需操作。', action: 'none' }],
  // 订阅线路排队（名额、额度查询、限流后重试）：请求尚未发出，取消立即生效。
  ['route', { label: '订阅线路空出', tip: '无需操作；要停可以直接取消。', action: 'none' }],
  // 会话当前正忙（用户本轮尚未结束）：请求尚未发出，取消立即生效。
  ['session', { label: '用户当前这一轮结束', tip: '无需操作；要停可以直接取消。', action: 'none' }],
]);
const OTHER_WAIT: WaitInfo = { label: '外部条件', tip: '请留意等待原因。', action: 'report' };

const LIVE = new Set(['queued', 'running', 'cancelling']);
const NO_RESEND = '请勿自动重发：任务实际可能已在执行或已完成，';

export function classifyActivity(s: ActivitySnapshot, now: number, policy?: ActivityPolicy): Activity {
  const stallMs = threshold(policy?.stallMs, DEFAULT_STALL_MS);
  const lostMs = threshold(policy?.lostMs, DEFAULT_LOST_MS);
  const raw = typeof s.state === 'string' ? s.state.trim() : '';
  const state = raw.toLowerCase();

  // 1. 终态：尊重终态，忽略一切活性信号。
  const done = TERMINAL.get(state);
  if (done !== undefined) return { kind: 'terminal', message: done, action: 'none' };
  if (state === 'uncertain' && s.reviewed === true) {
    return { kind: 'terminal', message: '这条任务已确认停止，执行结果仍不明。请勿重发。', action: 'none' };
  }

  const wait = s.waitingFor ? (WAITING.get(s.waitingFor) ?? OTHER_WAIT) : null;
  const hbAge = elapsed(now, s.lastHeartbeatAt); // null = 无心跳源，不做失联判断
  const lostFor = hbAge !== null && hbAge > lostMs ? hbAge : null;

  // 2. 超时：只核对，不重发。
  const overBy = elapsed(now, s.deadlineAt);
  if (overBy !== null && overBy > 0) {
    const notes =
      (wait ? `（仍在等待${wait.label}）` : '') +
      (lostFor !== null ? `，且已 ${fmt(lostFor)}未收到 transport 心跳` : '');
    const pending = state === 'queued' ? '任务仍在排队' : '任务仍未结束';
    return {
      kind: 'overdue',
      action: 'reconcile',
      message: `已超过截止时间 ${fmt(overBy)}，${pending}${notes}。${NO_RESEND}请先核对实际状态，再决定是否人工处理。`,
    };
  }

  // 3. 状态不确定 / 失联：只核对，不重发。
  if (state === 'uncertain') {
    return {
      kind: 'disconnected',
      action: 'reconcile',
      message: '结果不确定：任务可能已经执行。不要重发（可能重复执行）。请用户在 DSH 打开该会话核对这条任务的回答；处理前这个会话的新任务会被拒绝。',
    };
  }
  if (!LIVE.has(state)) {
    return {
      kind: 'disconnected',
      action: 'reconcile',
      message: `无法识别的任务状态「${raw.slice(0, 40)}」，按状态不确定处理。请勿自动重发，请先核对实际状态。`,
    };
  }
  if (lostFor !== null) {
    return {
      kind: 'disconnected',
      action: 'reconcile',
      message: `已 ${fmt(lostFor)}未收到 transport 心跳（阈值 ${fmt(lostMs)}），连接可能已中断。${NO_RESEND}待连接恢复后先核对实际状态。`,
    };
  }

  // 4. 显式等待：不计为无进展。
  if (wait) {
    return { kind: 'waiting', action: wait.action, message: `正在等待${wait.label}，${wait.tip}等待期间不计为无进展。` };
  }

  // 7. 排队：尚未开始，不期望进展。
  if (state === 'queued') return { kind: 'quiet', action: 'none', message: '排队中，尚未开始执行，无需操作。' };

  // 5 / 6. running / cancelling：只按实质进展（尚无进展时按启动时间）计时，心跳不算。
  const startedAt = stamp(s.startedAt);
  const progressAt = stamp(s.lastProgressAt);
  const idle = elapsed(now, Math.max(startedAt, progressAt));
  const cancelling = state === 'cancelling';
  if (idle !== null && idle > stallMs) {
    return {
      kind: 'stalled',
      action: 'report',
      message: cancelling
        ? `已请求取消，但已 ${fmt(idle)}没有任何进展（阈值 ${fmt(stallMs)}），取消可能卡住。请勿自动重发取消请求；请先核对任务实际状态，必要时人工终止。`
        : `已 ${fmt(idle)}没有实质进展（阈值 ${fmt(stallMs)}）。` +
          (hbAge !== null ? '心跳正常只说明连接还在，不代表任务在推进。' : '') +
          '建议查看最新输出或日志确认是否卡住；如需停止，请手动取消。',
    };
  }
  if (cancelling) return { kind: 'running', action: 'none', message: '正在取消，等待执行端确认结束。' };
  let message: string;
  if (idle === null) message = '运行中（时间信息不足，暂无法判断是否停滞）。';
  else if (progressAt > 0 && progressAt >= startedAt) message = `运行中，最近一次实质进展：${ago(idle)}。`;
  else message = `运行中，启动后暂无实质进展（${ago(idle)}启动）。`;
  return { kind: 'running', action: 'none', message };
}

/** 阈值：正数（含 Infinity，表示关闭该项检测）才生效，否则回落默认值。 */
function threshold(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && v > 0 ? v : fallback;
}

/** 时间戳：≤ 0 或非有限数视为缺失，返回 0。 */
function stamp(t: number | undefined): number {
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : 0;
}

/** now − t（不小于 0）；t 缺失或 now 无效时返回 null：无法判断，就不告警。 */
function elapsed(now: number, t: number | undefined): number | null {
  const at = stamp(t);
  return at > 0 && Number.isFinite(now) ? Math.max(0, now - at) : null;
}

/** 毫秒 → 中文时长，向下取整到秒，至少 1 秒。 */
function fmt(ms: number): string {
  const total = Math.max(1, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
  if (m > 0) return sec > 0 ? `${m} 分 ${sec} 秒` : `${m} 分钟`;
  return `${sec} 秒`;
}

function ago(ms: number): string {
  return ms < 1000 ? '刚刚' : `${fmt(ms)}前`;
}
