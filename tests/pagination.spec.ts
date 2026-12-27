/**
 * JobStore 分页交叉边界测试（黑盒，仅依据公开合成合同）
 *   new JobStore(':memory:', { maxEventsPerJob: 1000 })
 *   create(scope, requestId, fingerprint, now?) -> { job: { id }, created }
 *   append(scope, id, 'progress', { step }, progress?, now?) -> seq
 *   events(scope, id, after?, limit?) -> { seq, data }[]   // after 为严格大于
 * 固定种子；3 个工作域共用同一 requestId，交错写 300–800 条进度；
 * 页长 1/7/99/100 下分页不丢、不重、不串；同载荷重查不再创建；不同 fingerprint 冲突且不改旧记录。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { JobStore } from '../src/store.ts';

type Store = InstanceType<typeof JobStore>;
type Scope = (typeof SCOPES)[number];
type PerScope<T> = Record<Scope, T>;
type Rng = () => number;
interface Ev {
  seq: number;
  step: number;
}
interface Plan {
  counts: PerScope<number>;
  schedule: readonly Scope[];
}
interface World {
  store: Store;
  ids: PerScope<string>;
  expected: PerScope<Ev[]>;
  clock: () => number;
}

const SEED = 0x5eed2026;
const T0 = Date.UTC(2026, 0, 1); // 逻辑时钟：每次操作 +1ms，与真实时间无关
const MAX_EVENTS = 1000;
const LIMITS = [1, 7, 99, 100] as const;
const SCOPES = ['ws-alpha', 'ws-beta', 'ws-gamma'] as const;
const REQUEST_ID = 'req-shared-0001';
const SLOW = 30_000;
const fingerprintOf = (scope: Scope): string => `fp:${scope}:v1`;

// ---------- 工具 ----------
function check(cond: boolean, msg: () => string): asserts cond {
  if (!cond) throw new Error(msg());
}
function at<T>(xs: readonly T[], i: number): T {
  const v = xs[i];
  check(v !== undefined, () => `下标 ${i} 越界（长度 ${xs.length}）`);
  return v;
}
const last = <T>(xs: readonly T[]): T => at(xs, xs.length - 1);
function perScope<T>(make: (scope: Scope) => T): PerScope<T> {
  const out = {} as PerScope<T>;
  for (const s of SCOPES) out[s] = make(s);
  return out;
}
function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(xs: readonly T[], rng: Rng): T => at(xs, Math.floor(rng() * xs.length));

// ---------- 固定种子工作负载 ----------
function makePlan(seed: number, fixed?: PerScope<number>): Plan {
  const rng = mulberry32(seed);
  const counts = fixed ?? perScope(() => 300 + Math.floor(rng() * 501)); // [300, 800]
  const schedule: Scope[] = [];
  for (const s of SCOPES) for (let i = 0; i < counts[s]; i++) schedule.push(s);
  for (let i = schedule.length - 1; i > 0; i--) {
    // Fisher–Yates：三域写入随机交错
    const j = Math.floor(rng() * (i + 1));
    const tmp = at(schedule, i);
    schedule[i] = at(schedule, j);
    schedule[j] = tmp;
  }
  return { counts, schedule };
}
const SEEDED = makePlan(SEED);
// 693=7·99、700=7·100、300=3·100：每个页长都同时覆盖整除与不整除的尾页
const ALIGNED = makePlan(SEED ^ 0x0b0b, { 'ws-alpha': 693, 'ws-beta': 700, 'ws-gamma': 300 });
const PLANS: Array<[string, Plan]> = [
  ['seeded', SEEDED],
  ['aligned 693/700/300', ALIGNED],
];

// ---------- Store 与读写 ----------
const opened: Store[] = [];
afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});
function openStore(): Store {
  const store = new JobStore(':memory:', { maxEventsPerJob: MAX_EVENTS });
  opened.push(store);
  return store;
}
function makeClock(): () => number {
  let t = T0;
  return () => ++t;
}

function createJobs(store: Store, clock: () => number, fp: (s: Scope) => string = fingerprintOf): PerScope<string> {
  return perScope((scope) => {
    const res = store.create(scope, REQUEST_ID, fp(scope), clock());
    expect(res.created, `${scope} 首次 create 应新建`).toBe(true);
    expect(typeof res.job.id === 'string' && res.job.id.length > 0, `${scope} job.id`).toBe(true);
    return res.job.id;
  });
}

function writeInterleaved(
  store: Store,
  ids: PerScope<string>,
  plan: Plan,
  clock: () => number,
  onWrite?: (scope: Scope) => void,
): PerScope<Ev[]> {
  const expected = perScope<Ev[]>(() => []);
  let step = 0;
  for (const scope of plan.schedule) {
    step += 1; // 全局唯一：任何串入他域的事件都能按 step 认出来
    const seq = store.append(scope, ids[scope], 'progress', { step }, true, clock());
    const own = expected[scope];
    const prev = own[own.length - 1];
    check(Number.isSafeInteger(seq), () => `append 应返回整数 seq，得到 ${String(seq)}`);
    check(prev === undefined || seq > prev.seq, () => `${scope} seq 未严格递增：${String(prev?.seq)} -> ${seq}`);
    own.push({ seq, step });
    onWrite?.(scope);
  }
  return expected;
}

function build(plan: Plan): World {
  const store = openStore();
  const clock = makeClock();
  const ids = createJobs(store, clock);
  return { store, ids, clock, expected: writeInterleaved(store, ids, plan, clock) };
}

function stepOf(data: unknown): number {
  if (typeof data === 'object' && data !== null && 'step' in data && typeof data.step === 'number') return data.step;
  throw new Error(`事件 data 不是 {step:number}：${JSON.stringify(data)}`);
}
function readPage(store: Store, scope: Scope, id: string, after: number | undefined, limit: number): Ev[] {
  const raw = store.events(scope, id, after, limit);
  check(Array.isArray(raw), () => `events(${scope}) 应返回数组`);
  return raw.map((e) => ({ seq: e.seq, step: stepOf(e.data) }));
}
function checkPage(page: readonly Ev[], after: number | undefined, limit: number, where: string): void {
  check(page.length <= limit, () => `${where}：页长 ${page.length} 超过 limit`);
  let prev = after;
  for (const e of page) {
    check(Number.isSafeInteger(e.seq), () => `${where}：seq 非整数 ${String(e.seq)}`);
    check(prev === undefined || e.seq > prev, () => `${where}：seq ${e.seq} 未严格大于 ${String(prev)}`);
    prev = e.seq;
  }
}
function readAll(store: Store, scope: Scope, id: string, limit = 100): Ev[] {
  const out: Ev[] = [];
  let after: number | undefined;
  for (let guard = 0; guard < 10_000; guard++) {
    const page = readPage(store, scope, id, after, limit);
    checkPage(page, after, limit, `readAll ${scope}`);
    if (page.length === 0) return out;
    out.push(...page);
    after = last(page).seq;
  }
  throw new Error(`readAll ${scope} 未终止`);
}

/** 先给出简短的 丢/重/串 诊断，再做逐条（seq+step+顺序）全等比较。 */
function expectStream(got: readonly Ev[], expected: PerScope<Ev[]>, scope: Scope, label: string): void {
  const want = expected[scope];
  const wantSteps = new Set(want.map((e) => e.step));
  const gotSteps = new Set(got.map((e) => e.step));
  const foreign = new Set(SCOPES.filter((s) => s !== scope).flatMap((s) => expected[s].map((e) => e.step)));
  const seen = new Set<number>();
  const duplicated: Ev[] = [];
  for (const e of got) {
    if (seen.has(e.seq)) duplicated.push(e);
    seen.add(e.seq);
  }
  expect(
    {
      missing: want.filter((e) => !gotSteps.has(e.step)).slice(0, 20),
      duplicated: duplicated.slice(0, 20),
      foreign: got.filter((e) => foreign.has(e.step)).slice(0, 20),
      unknown: got.filter((e) => !wantSteps.has(e.step) && !foreign.has(e.step)).slice(0, 20),
    },
    `${label}：丢/重/串`,
  ).toEqual({ missing: [], duplicated: [], foreign: [], unknown: [] });
  expect(got, `${label}：顺序与内容`).toEqual(want);
}

/** 三个域的游标轮转推进（每轮各取一页），直到各自读到空页。 */
function drainRoundRobin(world: World, limit: number): PerScope<Ev[][]> {
  const pages = perScope<Ev[][]>(() => []);
  const cursor = perScope<number | undefined>(() => undefined);
  const active = new Set<Scope>(SCOPES);
  let budget = SCOPES.reduce((n, s) => n + world.expected[s].length + 1, 0) * 2;
  while (active.size > 0) {
    for (const scope of SCOPES) {
      if (!active.has(scope)) continue;
      check(--budget >= 0, () => `limit=${limit}：翻页次数异常，疑似游标不前进`);
      const after = cursor[scope];
      const page = readPage(world.store, scope, world.ids[scope], after, limit);
      checkPage(page, after, limit, `${scope} after=${String(after)} limit=${limit}`);
      if (page.length === 0) {
        active.delete(scope);
      } else {
        pages[scope].push(page);
        cursor[scope] = last(page).seq;
      }
    }
  }
  return pages;
}

// ---------- 测试 ----------
describe('固定种子工作负载', () => {
  it('可复现；每域 300–800 条且不超单 job 上限，合计超过上限；写入充分交错', () => {
    expect(makePlan(SEED)).toEqual(SEEDED);
    for (const plan of [SEEDED, ALIGNED]) {
      let total = 0;
      for (const s of SCOPES) {
        expect(plan.counts[s]).toBeGreaterThanOrEqual(300);
        expect(plan.counts[s]).toBeLessThanOrEqual(800);
        total += plan.counts[s];
      }
      expect(plan.schedule).toHaveLength(total);
      expect(total).toBeGreaterThan(MAX_EVENTS); // 上限若被错误地按全局计，会在这里暴露为丢事件
      let switches = 0;
      for (let i = 1; i < plan.schedule.length; i++) if (plan.schedule[i] !== plan.schedule[i - 1]) switches++;
      expect(switches).toBeGreaterThan(total / 3);
    }
  });
});

describe.each(PLANS)('三域轮转翻页 · %s', (_name, plan) => {
  it.each(LIMITS)(
    'limit=%i：after 严格大于，整页/尾页长度精确，不丢不重不串',
    (limit) => {
      const world = build(plan);
      const pages = drainRoundRobin(world, limit);
      for (const scope of SCOPES) {
        const n = plan.counts[scope];
        const sizes = Array.from({ length: Math.ceil(n / limit) }, (_, i) => Math.min(limit, n - i * limit));
        expect(
          pages[scope].map((p) => p.length),
          `${scope} 各页长度`,
        ).toEqual(sizes);
        expectStream(pages[scope].flat(), world.expected, scope, `${scope} limit=${limit}`);
      }
    },
    SLOW,
  );
});

describe('边写边翻页（追尾游标）', () => {
  it.each(LIMITS)(
    'limit=%i：写入间隙随机穿插翻页，游标续读仍不丢不重不串',
    (limit) => {
      const store = openStore();
      const clock = makeClock();
      const ids = createJobs(store, clock);
      const rng = mulberry32(SEED ^ Math.imul(limit, 0x9e3779b1));
      const cursor = perScope<number | undefined>(() => undefined);
      const got = perScope<Ev[]>(() => []);
      const pull = (scope: Scope): number => {
        const after = cursor[scope];
        const page = readPage(store, scope, ids[scope], after, limit);
        checkPage(page, after, limit, `tail ${scope} after=${String(after)} limit=${limit}`);
        got[scope].push(...page);
        if (page.length > 0) cursor[scope] = last(page).seq;
        return page.length;
      };
      let midReads = 0;
      const expected = writeInterleaved(store, ids, SEEDED, clock, () => {
        if (rng() < 0.2) {
          midReads++;
          pull(pick(SCOPES, rng));
        }
      });
      for (const scope of SCOPES) {
        let guard = expected[scope].length + 2;
        while (pull(scope) > 0) check(--guard > 0, () => `tail ${scope}：收尾翻页未终止`);
      }
      expect(midReads).toBeGreaterThan(50);
      for (const scope of SCOPES) expectStream(got[scope], expected, scope, `tail ${scope} limit=${limit}`);
    },
    SLOW,
  );
});

describe('after 严格大于（任意游标）', () => {
  it(
    '命中已有 seq / seq±1 / 他域 seq / 0 / 末尾与越界：恰好返回 seq>after 的前 limit 条',
    () => {
      const world = build(SEEDED);
      const rng = mulberry32(SEED ^ 0x00a5a5a5);
      const maxSeq = Math.max(...SCOPES.map((s) => last(world.expected[s]).seq));
      for (const scope of SCOPES) {
        const own = world.expected[scope];
        const foreignSeqs = SCOPES.filter((s) => s !== scope).flatMap((s) => world.expected[s].map((e) => e.seq));
        const cursors = new Set<number>([0, at(own, 0).seq, last(own).seq, maxSeq, maxSeq + 1, maxSeq + 10_000]);
        for (let k = 0; k < 48; k++) {
          const hit = pick(own, rng).seq;
          cursors.add(hit); // 精确命中：该条本身必须被排除
          cursors.add(hit + 1);
          if (hit - 1 >= 0) cursors.add(hit - 1);
          cursors.add(pick(foreignSeqs, rng)); // 他域游标值只按数值比较，不得带入他域事件
        }
        for (const after of cursors) {
          for (const limit of LIMITS) {
            const want = own.filter((e) => e.seq > after).slice(0, limit);
            expect(readPage(world.store, scope, world.ids[scope], after, limit), `${scope} after=${after} limit=${limit}`).toEqual(want);
          }
        }
        expect(readPage(world.store, scope, world.ids[scope], last(own).seq, 100), `${scope} 读到末尾`).toEqual([]);
      }
    },
    SLOW,
  );
});

describe('create 幂等与冲突', () => {
  it(
    '同载荷重查不再创建；不同 fingerprint 冲突抛错，旧记录与事件不变，且不波及他域',
    () => {
      const world = build(SEEDED);
      const { store, ids, clock } = world;
      const snapshot = (): PerScope<Ev[]> => perScope((s) => readAll(store, s, ids[s]));
      const before = snapshot();
      for (const s of SCOPES) expect(before[s], `${s} 基线`).toEqual(world.expected[s]);

      for (const s of SCOPES) {
        for (let k = 1; k <= 3; k++) {
          const res = store.create(s, REQUEST_ID, fingerprintOf(s), clock());
          expect(res.created, `${s} 第 ${k} 次同载荷重查`).toBe(false);
          expect(res.job.id).toBe(ids[s]);
        }
      }

      // 冲突：陌生 fingerprint，以及其他域里"合法"的 fingerprint（校验必须按域）
      const [victim, ...others] = SCOPES;
      for (const bad of ['fp:tampered', ...others.map((s) => fingerprintOf(s))]) {
        expect(() => store.create(victim, REQUEST_ID, bad, clock()), `${victim} fp=${bad}`).toThrow();
        // 若第一次冲突改写了旧记录，第二次会变成"命中"而不再抛错
        expect(() => store.create(victim, REQUEST_ID, bad, clock()), `${victim} fp=${bad} 再试`).toThrow();
      }

      // 旧记录未被改写：原 fingerprint 仍命中原 job；他域不受影响
      for (const s of SCOPES) {
        const res = store.create(s, REQUEST_ID, fingerprintOf(s), clock());
        expect(res.created, `${s} 冲突后重查`).toBe(false);
        expect(res.job.id).toBe(ids[s]);
      }
      expect(snapshot(), '重查/冲突后各域事件流不变').toEqual(before);

      // 原 job 仍可续写，seq 继续严格递增，且只出现在本域
      const tail = last(before[victim]).seq;
      const seq = store.append(victim, ids[victim], 'progress', { step: 1_000_000 }, true, clock());
      expect(seq).toBeGreaterThan(tail);
      expect(readPage(store, victim, ids[victim], tail, 100)).toEqual([{ seq, step: 1_000_000 }]);
      for (const s of others) expect(readAll(store, s, ids[s])).toEqual(before[s]);
    },
    SLOW,
  );

  it('3 域同 requestId 且同 fingerprint：各自新建、各自重查命中、事件互不可见', () => {
    const store = openStore();
    const clock = makeClock();
    const shared = 'fp:shared:v1';
    const ids = createJobs(store, clock, () => shared);
    for (const s of SCOPES) {
      const res = store.create(s, REQUEST_ID, shared, clock());
      expect(res.created, `${s} 重查`).toBe(false);
      expect(res.job.id).toBe(ids[s]);
    }
    const marks = perScope((s) => {
      const step = 7_000 + SCOPES.indexOf(s);
      return { seq: store.append(s, ids[s], 'progress', { step }, true, clock()), step };
    });
    for (const s of SCOPES) expect(readAll(store, s, ids[s]), `${s} 只见本域`).toEqual([marks[s]]);
  });
});

describe('跨域隔离', () => {
  it(
    '他域拿本域 job id 读取/追加：读不到本域事件，写不进本域事件流',
    () => {
      const world = build(SEEDED);
      const { store, ids, clock } = world;
      const tryRead = (scope: Scope, id: string, limit: number): Ev[] => {
        let raw: ReturnType<Store['events']>;
        try {
          raw = store.events(scope, id, undefined, limit);
        } catch {
          return []; // 拒绝同样算不可见
        }
        return raw.map((e) => ({ seq: e.seq, step: stepOf(e.data) }));
      };
      const attempts: Array<{ owner: Scope; intruder: Scope; step: number }> = [];
      let marker = -1;
      for (const owner of SCOPES) {
        const ownerSteps = new Set(world.expected[owner].map((e) => e.step));
        for (const intruder of SCOPES) {
          if (intruder === owner) continue;
          for (const limit of LIMITS) {
            const seen = tryRead(intruder, ids[owner], limit);
            expect(seen.filter((e) => ownerSteps.has(e.step)), `${intruder} 读 ${owner} 的 job`).toEqual([]);
            if (ids[owner] !== ids[intruder]) expect(seen, `${intruder} 读 ${owner} 的 job`).toEqual([]);
          }
          const step = marker--;
          attempts.push({ owner, intruder, step });
          try {
            store.append(intruder, ids[owner], 'progress', { step }, true, clock());
          } catch {
            // 拒绝亦可；关键是不能落进 owner 的事件流
          }
        }
      }
      for (const s of SCOPES) {
        const stream = readAll(store, s, ids[s]);
        expect(stream.filter((e) => e.step > 0), `${s} 合法事件不变`).toEqual(world.expected[s]);
        // 仅当 id 恰与 intruder 自己的 job 相同（等价于自写）时，标记才可能出现在该域
        const allowed = new Set(attempts.filter((a) => a.intruder === s && ids[a.owner] === ids[s]).map((a) => a.step));
        expect(stream.filter((e) => e.step < 0 && !allowed.has(e.step)), `${s} 未被他域写入`).toEqual([]);
      }
    },
    SLOW,
  );
});
