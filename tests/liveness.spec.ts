import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LOST_MS, DEFAULT_STALL_MS, KIND_PRECEDENCE, classifyActivity } from '../src/liveness.ts';
import type { ActivityKind, ActivitySnapshot, WaitingFor } from '../src/liveness.ts';

const SEC = 1_000;
const MIN = 60 * SEC;
const T0 = Date.UTC(2026, 11, 15, 8, 0, 0); // 合成基准时刻（UTC epoch ms）
const NO_RESEND = '请勿自动重发';
// The uncertain state now says it in the T3 wording (「不要重发（可能重复执行）」); either way it forbids a resend.
const ANY_NO_RESEND = /请勿自动重发|不要重发/;
const AFFIRMATIVE_RESEND = /(?<!请勿|切勿)自动重发|重新发送|重试/;

/** 合成快照：默认是 T0 启动、T0 有实质进展与心跳的 running 任务。 */
const snap = (over: Partial<ActivitySnapshot> = {}): ActivitySnapshot => ({
  state: 'running',
  startedAt: T0,
  updatedAt: T0,
  lastProgressAt: T0,
  lastHeartbeatAt: T0,
  ...over,
});

/** 假时钟：时间只由测试推进。 */
function fakeClock(start = T0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('classifyActivity', () => {
  it('默认阈值：无实质进展 120s、transport 心跳 15s，严格大于才触发', () => {
    expect(DEFAULT_STALL_MS).toBe(120 * SEC);
    expect(DEFAULT_LOST_MS).toBe(15 * SEC);
    const noHb = snap({ lastHeartbeatAt: 0 });
    expect(classifyActivity(noHb, T0 + 120 * SEC).kind).toBe('running');
    expect(classifyActivity(noHb, T0 + 120 * SEC + 1)).toMatchObject({ kind: 'stalled', action: 'report' });
    expect(classifyActivity(snap(), T0 + 15 * SEC).kind).toBe('running');
    expect(classifyActivity(snap(), T0 + 15 * SEC + 1)).toMatchObject({ kind: 'disconnected', action: 'reconcile' });
  });

  it('假时钟时间线：心跳不断但无进展 → stalled；进展恢复 → running；心跳中断 → disconnected', () => {
    const clock = fakeClock();
    const s = snap();
    for (let i = 0; i < 12; i++) {
      clock.advance(10 * SEC); // 每 10s 一次心跳，没有任何实质进展
      s.lastHeartbeatAt = clock.now();
    }
    expect(classifyActivity(s, clock.now()).kind).toBe('running'); // 恰好 120s
    clock.advance(1);
    const stalled = classifyActivity(s, clock.now());
    expect(stalled).toMatchObject({ kind: 'stalled', action: 'report' });
    expect(stalled.message).toContain('心跳');
    s.lastProgressAt = clock.now();
    expect(classifyActivity(s, clock.now())).toMatchObject({ kind: 'running', action: 'none' });
    clock.advance(16 * SEC);
    expect(classifyActivity(s, clock.now())).toMatchObject({ kind: 'disconnected', action: 'reconcile' });
  });

  it('心跳与 updatedAt 都不算实质进展', () => {
    const now = T0 + 121 * SEC;
    const r = classifyActivity(snap({ lastHeartbeatAt: now - SEC, updatedAt: now - SEC }), now);
    expect(r).toMatchObject({ kind: 'stalled', action: 'report' });
    expect(r.message).toContain('2 分 1 秒');
  });

  it('显式等待不误报为无进展，并按等待类型给出建议', () => {
    const now = T0 + 60 * MIN; // 已 1 小时无实质进展，心跳正常
    const cases: Array<[WaitingFor, 'report' | 'none', string]> = [
      ['permission', 'report', '审批'],
      ['user', 'report', '回复'],
      ['quota', 'report', '额度'],
      ['tool', 'none', '工具'],
    ];
    for (const [waitingFor, action, hint] of cases) {
      const r = classifyActivity(snap({ waitingFor, lastHeartbeatAt: now }), now);
      expect(r, waitingFor).toMatchObject({ kind: 'waiting', action });
      expect(r.message).toContain(hint);
      expect(r.message).toContain('不计为无进展');
    }
  });

  it('无心跳源（lastHeartbeatAt = 0）永不判失联，无进展照常判 stalled', () => {
    const now = T0 + 7 * 24 * 60 * MIN;
    expect(classifyActivity(snap({ lastHeartbeatAt: 0, lastProgressAt: now - SEC }), now).kind).toBe('running');
    expect(classifyActivity(snap({ lastHeartbeatAt: 0, state: 'queued' }), now).kind).toBe('quiet');
    const r = classifyActivity(snap({ lastHeartbeatAt: 0 }), now);
    expect(r.kind).toBe('stalled');
    expect(r.message).not.toContain('心跳');
  });

  it('终态最优先：忽略超时、心跳中断、等待与无进展', () => {
    const now = T0 + 60 * MIN;
    for (const state of ['completed', 'failed', 'cancelled']) {
      const s = snap({ state, deadlineAt: now - MIN, lastHeartbeatAt: now - 30 * MIN, waitingFor: 'user' });
      expect(classifyActivity(s, now), state).toMatchObject({ kind: 'terminal', action: 'none' });
    }
  });

  it('超时只核对不重发，并带上等待与失联上下文；恰好到截止时刻不算超时', () => {
    const now = T0 + 10 * MIN;
    const atDeadline = snap({ deadlineAt: now, lastProgressAt: now, lastHeartbeatAt: now });
    expect(classifyActivity(atDeadline, now).kind).toBe('running');
    const r = classifyActivity(
      snap({ deadlineAt: now - 3 * MIN, lastHeartbeatAt: now - MIN, waitingFor: 'permission' }),
      now,
    );
    expect(r).toMatchObject({ kind: 'overdue', action: 'reconcile' });
    for (const part of ['3 分钟', '权限审批', '心跳', '核对', NO_RESEND]) expect(r.message).toContain(part);
  });

  it('uncertain 与无法识别的状态按失联处理：只核对不重发', () => {
    const now = T0 + 5 * SEC;
    const u = classifyActivity(snap({ state: 'uncertain', lastProgressAt: now, lastHeartbeatAt: now }), now);
    expect(u).toMatchObject({ kind: 'disconnected', action: 'reconcile' });
    expect(u.message).toContain('不确定');
    expect(u.message).toMatch(ANY_NO_RESEND);
    expect(u.message).toContain('核对');
    const x = classifyActivity(snap({ state: 'paused' }), now);
    expect(x).toMatchObject({ kind: 'disconnected', action: 'reconcile' });
    expect(x.message).toContain('paused');
    expect(classifyActivity(snap({ state: 'uncertain', deadlineAt: now - 1 }), now).kind).toBe('overdue');
  });

  it('queued → quiet（不计无进展）；cancelling 正常 → running，卡住 → stalled', () => {
    const now = T0 + 30 * MIN;
    expect(classifyActivity(snap({ state: 'queued', lastHeartbeatAt: now }), now)).toMatchObject({
      kind: 'quiet',
      action: 'none',
    });
    const quota = classifyActivity(snap({ state: 'queued', lastHeartbeatAt: now, waitingFor: 'quota' }), now);
    expect(quota.kind).toBe('waiting');
    const c = classifyActivity(snap({ state: 'cancelling', lastHeartbeatAt: now, lastProgressAt: now - 5 * SEC }), now);
    expect(c).toMatchObject({ kind: 'running', action: 'none' });
    expect(c.message).toContain('取消');
    const stuck = classifyActivity(snap({ state: 'cancelling', lastHeartbeatAt: now }), now);
    expect(stuck).toMatchObject({ kind: 'stalled', action: 'report' });
    expect(stuck.message).toContain(NO_RESEND);
  });

  it('无进展从 max(startedAt, lastProgressAt) 起算；时间都缺失时不臆测 stalled', () => {
    const now = T0 + 10 * MIN;
    const base = { lastProgressAt: 0, lastHeartbeatAt: 0 };
    expect(classifyActivity(snap({ ...base, startedAt: now - 121 * SEC }), now).kind).toBe('stalled');
    const fresh = classifyActivity(snap({ ...base, startedAt: now - 5 * SEC }), now);
    expect(fresh.kind).toBe('running');
    expect(fresh.message).toContain('5 秒前启动');
    // 上一轮遗留、早于本次启动的旧进展不导致误判
    const restarted = snap({ startedAt: now - 5 * SEC, lastProgressAt: now - 60 * MIN, lastHeartbeatAt: 0 });
    expect(classifyActivity(restarted, now).kind).toBe('running');
    expect(classifyActivity(snap({ ...base, startedAt: 0 }), now).kind).toBe('running');
  });

  it('策略覆盖：自定义阈值生效，非法值回落默认，Infinity 关闭检测', () => {
    const now = T0 + 31 * SEC; // 进展与心跳都停在 T0
    expect(classifyActivity(snap(), now, { stallMs: 30 * SEC, lostMs: 60 * SEC }).kind).toBe('stalled');
    expect(classifyActivity(snap(), now, { stallMs: 0, lostMs: -1 }).kind).toBe('disconnected');
    expect(classifyActivity(snap(), now, { stallMs: Number.NaN, lostMs: Number.POSITIVE_INFINITY }).kind).toBe(
      'running',
    );
    const dayLater = T0 + 24 * 60 * MIN;
    expect(classifyActivity(snap({ lastHeartbeatAt: 0 }), dayLater, { stallMs: Number.POSITIVE_INFINITY }).kind).toBe(
      'running',
    );
  });

  it('时钟偏差与非法时间：无负时长、不抛错、不臆测告警', () => {
    const skewed = classifyActivity(snap({ lastProgressAt: T0 + 5 * SEC, lastHeartbeatAt: T0 + 5 * SEC }), T0);
    expect(skewed.kind).toBe('running');
    expect(skewed.message).not.toMatch(/-\d/);
    expect(classifyActivity(snap({ lastHeartbeatAt: Number.NaN }), T0 + 60 * MIN).kind).toBe('stalled');
    expect(classifyActivity(snap({ deadlineAt: T0 }), Number.NaN).kind).toBe('running');
  });

  it('纯函数：不读系统时钟、不修改入参', () => {
    vi.useFakeTimers();
    const s = Object.freeze(snap({ lastHeartbeatAt: 0 }));
    vi.setSystemTime(T0 + 365 * 24 * 60 * MIN);
    const a = classifyActivity(s, T0 + 5 * SEC);
    vi.setSystemTime(0);
    const b = classifyActivity(s, T0 + 5 * SEC);
    expect(a).toEqual(b);
    expect(a.kind).toBe('running');
  });

  it('优先级按 KIND_PRECEDENCE 逐层生效', () => {
    const now = T0 + 60 * MIN; // 默认进展停在 T0，已 1 小时无进展
    const lost = { lastHeartbeatAt: now - MIN };
    const ok = { lastHeartbeatAt: now };
    const steps: Array<[Partial<ActivitySnapshot>, ActivityKind]> = [
      [{ state: 'failed', deadlineAt: now - 1, waitingFor: 'user', ...lost }, 'terminal'],
      [{ deadlineAt: now - 1, waitingFor: 'user', ...lost }, 'overdue'],
      [{ waitingFor: 'user', ...lost }, 'disconnected'],
      [{ waitingFor: 'user', ...ok }, 'waiting'],
      [{ ...ok }, 'stalled'],
      [{ ...ok, lastProgressAt: now }, 'running'],
      [{ ...ok, state: 'queued' }, 'quiet'],
    ];
    expect(steps.map(([, kind]) => kind)).toEqual(KIND_PRECEDENCE);
    for (const [over, kind] of steps) expect(classifyActivity(snap(over), now).kind, JSON.stringify(over)).toBe(kind);
  });

  it('不变量扫描：断线/超时只 reconcile 且写明请勿自动重发；任何建议都不含自动重发；终态恒为 none', () => {
    const now = T0 + 60 * MIN;
    const terminal = ['completed', 'failed', 'cancelled'];
    const live = ['queued', 'running', 'cancelling'];
    const states = [...live, ...terminal, 'uncertain', 'weird'];
    const waits: Array<WaitingFor | undefined> = [undefined, 'permission', 'tool', 'quota', 'user'];
    const ages = [0, 10 * SEC, 16 * SEC, 121 * SEC, 60 * MIN];
    const deadlines = [undefined, now - 1, now + MIN];
    let n = 0;
    for (const state of states)
      for (const w of waits)
        for (const p of ages)
          for (const h of [...ages, null])
            for (const d of deadlines) {
              const s = snap({
                state,
                lastProgressAt: now - p,
                lastHeartbeatAt: h === null ? 0 : now - h,
                ...(w ? { waitingFor: w } : {}),
                ...(d === undefined ? {} : { deadlineAt: d }),
              });
              const r = classifyActivity(s, now);
              const ctx = JSON.stringify(s);
              n++;
              expect(r.message, ctx).not.toMatch(AFFIRMATIVE_RESEND);
              if (r.kind === 'disconnected' || r.kind === 'overdue') {
                expect(r.action, ctx).toBe('reconcile');
                expect(r.message, ctx).toMatch(ANY_NO_RESEND);
              }
              if (terminal.includes(state)) expect(r, ctx).toMatchObject({ kind: 'terminal', action: 'none' });
              else expect(r.kind, ctx).not.toBe('terminal');
              if (w && !terminal.includes(state)) expect(['overdue', 'disconnected', 'waiting'], ctx).toContain(r.kind);
              if (h === null && live.includes(state)) expect(r.kind, ctx).not.toBe('disconnected');
            }
    expect(n).toBe(8 * 5 * 5 * 6 * 3);
  });
});
