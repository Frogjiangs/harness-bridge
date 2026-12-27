// S06-S · 资源。反复派 200 笔：会话（桥持有的）、监听器、定时器、句柄不累积；上限中途变小（已出队的跑完，之后按新上限）、
// 变成 0（= 关开关：没发出的立即 NOT_SENT，在跑的跑完）；订阅名额很少时工作会话保底 1 个、用户自己的对话最多等一次请求（裁定 1、6）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { userMessage } from '../../agent/live-fixture.ts'
import { C, hold, openBridge, sleep, steps, tag, type Bridge, type BridgeOptions } from './kit.ts'

vi.setConfig({ testTimeout: 120_000 })
const open: Bridge[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(b => b.close())) })

function resources() {
  const counts: Record<string, number> = {}
  for (const kind of process.getActiveResourcesInfo()) counts[kind] = (counts[kind] ?? 0) + 1
  return counts
}

describe('S06-S1 反复派 200 笔不累积', () => {
  it('200 笔 new（每批 8 笔、上限 4）：每笔只发一次；结束后句柄、定时器回到基线；30 分钟后桥放掉工作会话', async () => {
    let clock = Date.now()
    const b = await openBridge({ parallel: { enabled: true, max: 4 }, now: () => clock })
    open.push(b)
    // 预热一笔，让懒加载的东西先就位。
    const warm = await b.submit('s06-s1-warm', 's1-warm', C.NEW)
    await b.settle([warm.id])
    await sleep(100)
    const base = resources()
    const ids: string[] = []
    for (let batch = 0; batch < 25; batch++) {
      const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => b.submit(`s06-s1-${batch}-${i}`, `s1-${batch}-${i}`, C.NEW)))
      ids.push(...rs.map(r => r.id))
      const jobs = await b.settle(rs.map(r => r.id), 30_000)
      expect(jobs.map(j => j?.state)).toEqual(Array(8).fill('completed'))
    }
    for (let batch = 0; batch < 25; batch++) for (let i = 0; i < 8; i++) expect(b.sendsOf(`s1-${batch}-${i}`), `s1-${batch}-${i}`).toHaveLength(1)
    await sleep(300)
    const after = resources()
    for (const kind of new Set([...Object.keys(base), ...Object.keys(after)])) {
      expect(after[kind] ?? 0, `${kind}: ${base[kind] ?? 0} → ${after[kind] ?? 0}`).toBeLessThanOrEqual((base[kind] ?? 0) + 2)
    }
    const health = await b.health()
    expect(health.parallel).toMatchObject({ running: 0, queued: 0 })
    // 30 分钟没有后续：桥从内存里放掉（账本记 released，或面板不再列为在用）；绝不删除 DSH 会话。
    // 宿主每 10 秒（真实时间）按传入的时钟查一次：拨过 30 分钟，再等过一个检查周期。
    clock += C.IDLE_MS + 60_000
    const agents = b.host.ctx.get('agents') as unknown as { get(id: unknown): unknown }
    const loaded = () => b.created().filter(id => agents.get(SessionId(id)) !== undefined).length
    // Archiving ~200 sessions takes seconds of its own on a busy machine: wait for it, up to a bound.
    for (const end = Date.now() + 40_000; Date.now() < end && loaded() > 4;) await sleep(250)
    // 内存：闲置 30 分钟的工作会话从 DSH 内存里卸出（归档），不删除。
    expect.soft(loaded(), '30 分钟后仍加载在 DSH 里的工作会话').toBeLessThanOrEqual(4)
    // 记账：面板和桥的工作会话清单不随历史无限变长（放掉的不再逐条列出、逐条去 DSH 读标题）。
    const rows = ((await b.control({ kind: 'read' })).workers ?? []) as Array<{ state: string }>
    expect.soft(rows.length, `30 分钟后面板仍逐条列出的工作会话（${JSON.stringify(Object.entries(rows.reduce((m: Record<string, number>, w) => (m[w.state] = (m[w.state] ?? 0) + 1, m), {})))}）`).toBeLessThanOrEqual(4)
    expect(b.created().length, '每笔 new 一个工作会话').toBe(201)
  // 200 new sessions take about a minute on a busy machine, more than this file's 120 s default allows.
  }, 300_000)
})

describe('S06-S2 上限中途变小、变成 0', () => {
  it('4 → 2：在跑的做完，之后同时在跑的不超过 2；→ 0：不再派新的，排着的不建会话', async () => {
    const b = await openBridge({ parallel: { enabled: true, max: 4 } })
    open.push(b)
    const tags = Array.from({ length: 10 }, (_, i) => `s2-${i}`)
    const gates = new Map(tags.map(t => [t, Promise.withResolvers<void>()]))
    for (const t of tags) b.on(t, hold(t, gates.get(t)!.promise))
    const rs = []
    for (const t of tags) rs.push(await b.submit(`s06-${t}`, t, C.NEW))
    await vi.waitFor(() => expect(tags.filter(t => b.sendsOf(t).length > 0)).toHaveLength(4))
    await b.setParallel(true, 2)
    const released = new Set<string>()
    const release = (t: string) => { gates.get(t)!.resolve(); released.add(t) }
    const running = () => tags.filter(t => b.sendsOf(t).length > 0 && !released.has(t)).length
    // 放掉 3 笔：此后同时在跑的应降到 ≤ 2。
    const started = tags.filter(t => b.sendsOf(t).length > 0)
    for (const t of started.slice(0, 3)) release(t)
    await sleep(600)
    expect(running(), '上限改成 2 后同时在跑').toBeLessThanOrEqual(2)
    await b.setParallel(true, 0)
    const createdAtZero = b.created().length
    const sentAtZero = tags.filter(t => b.sendsOf(t).length > 0).length
    for (const t of tags) if (b.sendsOf(t).length > 0 && !released.has(t)) release(t)
    await sleep(1500)
    expect(b.created().length, '上限 0 之后又建了会话').toBe(createdAtZero)
    expect(tags.filter(t => b.sendsOf(t).length > 0).length, '上限 0 之后又派了新的').toBe(sentAtZero)
    // 上限 0 = 关掉开关（CONTRACT 补充 1）：排着的记 NOT_SENT。
    const rows = new Map(b.journal().map(j => [j.requestId, j]))
    for (const t of tags) if (b.sendsOf(t).length === 0) expect(`${rows.get(`s06-${t}`)?.state}/${rows.get(`s06-${t}`)?.error}`, t).toBe('cancelled/NOT_SENT')
    // 在跑的让它跑完（裁定 3），不被撤成 NOT_SENT / cancelled。
    for (const t of tags) if (b.sendsOf(t).length > 0) expect(rows.get(`s06-${t}`)?.state, t).toBe('completed')
    const health = await b.health()
    expect(health.parallel?.enabled === false || health.parallel?.max === 0, JSON.stringify(health.parallel)).toBe(true)
    void rs
  })
})

/**
 * 裁定 1：订阅总并发为 1、0 或读不到时，工作会话保底 1 个；名额按每次模型请求借还、先来先得，
 * 所以 T3 的长任务（多次模型请求）占着唯一的名额时，用户自己的请求最多等 T3 在途的那一次请求结束。
 */
async function userWaitsAtMostOneRequest(b: Bridge, label: string, longTasks = 1) {
  const n = 6, stepMs = 250
  const tags = Array.from({ length: longTasks }, (_, i) => `${label}-long${i}`)
  for (const t of tags) b.on(t, steps(t, n, stepMs, () => b.sendsOf(t).length))
  const rs = []
  for (const t of tags) rs.push(await b.submit(`s06-${t}`, t, C.NEW))
  const t3 = () => tags.flatMap(t => b.sendsOf(t))
  // 等 T3 至少已经发到第 2 次请求，此刻正有一次在途。
  await vi.waitFor(() => expect(t3().length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
  const own = await b.openOwn(`s06-${label}-own`)
  const at = Date.now()
  own.followup(userMessage(`用户自己的问题 ${tag(`${label}-own`)}`))
  await vi.waitFor(() => expect(b.sendsOf(`${label}-own`)).toHaveLength(1), { timeout: 10_000 })
  const userSent = b.sendsOf(`${label}-own`)[0]!.at
  const between = t3().filter(s => s.at > at && s.at < userSent).map(s => `${s.tag}#${s.step}@${s.at - at}ms`)
  expect(between, '用户等的不止 T3 在途的那一次请求').toEqual([])
  expect(userSent - at, '用户等的时间超过一次请求').toBeLessThan(stepMs + 400)
  const jobs = await b.settle(rs.map(r => r.id), 60_000)
  expect(jobs.map(j => j?.state)).toEqual(tags.map(() => 'completed'))
  return { at, userSent }
}

describe('S06-S3 订阅名额很少时：工作会话保底 1 个，用户自己的对话最多等一次请求', () => {
  for (const [name, options] of [
    ['总并发 1（一条启用的订阅线路，上限 1）', { flashLines: [{ route: 'go', limit: 1, enabled: true }] }],
    ['读不到总并发（视图里没有线路信息），实际名额 1', { flashLines: null, capacity: 1 }],
  ] as Array<[string, BridgeOptions]>) {
    it(name, async () => {
      const b = await openBridge({ parallel: { enabled: true, max: 4 }, ...options })
      open.push(b)
      expect((await b.health()).parallel?.max, '保底 1 个').toBe(1)
      await userWaitsAtMostOneRequest(b, name.startsWith('总') ? 's3a' : 's3b')
      expect(b.host.paid.calls.length + b.host.official.calls.length).toBe(0)
    })
  }

  it('总并发 0（订阅线路全停用）：生效上限仍报 1', async () => {
    const b = await openBridge({ parallel: { enabled: true, max: 4 }, flashLines: [{ route: 'go', limit: 2, enabled: false }, { route: 'ollama', limit: 3, enabled: false }], capacity: 1 })
    open.push(b)
    expect((await b.health()).parallel?.max).toBe(1)
  })

  it('裁定 6：停用的订阅线路、按量付费线路不计入总并发（go 1 启用 + ollama 3 停用 + 官方按量 2）→ 生效 1', async () => {
    const b = await openBridge({
      parallel: { enabled: true, max: 8 },
      flashLines: [{ route: 'go', limit: 1, enabled: true }, { route: 'ollama', limit: 3, enabled: false }, { route: 'official', limit: 2, enabled: true }],
    })
    open.push(b)
    expect((await b.health()).parallel?.max, '总并发应是 1（只算启用的订阅线路）').toBe(1)
    // 3 笔长任务：同一时刻只该有 1 个工作会话在发；用户仍最多等一次请求。
    const { userSent } = await userWaitsAtMostOneRequest(b, 's3c', 3)
    const first = (t: string) => b.sendsOf(t)[0]?.at ?? Infinity
    const last = (t: string) => b.sendsOf(t).at(-1)?.at ?? -Infinity
    const tags = ['s3c-long0', 's3c-long1', 's3c-long2']
    const overlapping = tags.filter(t => tags.some(u => u !== t && first(u) < last(t) && first(t) < last(u)))
    expect(overlapping, '生效上限 1 时工作会话的请求时段互相重叠').toEqual([])
    expect(b.host.paid.calls.length + b.host.official.calls.length, '按量付费线路被用了').toBe(0)
    void userSent
  })

  it('总并发 2：生效上限 1；用户自己的对话拿第 2 个名额，不等 T3', async () => {
    const b = await openBridge({ parallel: { enabled: true, max: 4 }, flashTotal: 2 })
    open.push(b)
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    b.on('s3d-0', hold('s3d-0', gates[0]!.promise))
    b.on('s3d-1', hold('s3d-1', gates[1]!.promise))
    const r0 = await b.submit('s06-s3d-0', 's3d-0', C.NEW)
    const r1 = await b.submit('s06-s3d-1', 's3d-1', C.NEW)
    await vi.waitFor(() => expect(b.sendsOf('s3d-0').length + b.sendsOf('s3d-1').length).toBe(1))
    await sleep(300)
    expect(b.sendsOf('s3d-0').length + b.sendsOf('s3d-1').length, '生效上限应是 1').toBe(1)
    expect((await b.health()).parallel?.max).toBe(1)
    const agent = await b.openOwn('s06-s3d-own')
    const at = Date.now()
    agent.followup(userMessage(`用户自己的问题 ${tag('s3d-own')}`))
    await vi.waitFor(() => expect(b.sendsOf('s3d-own')).toHaveLength(1), { timeout: 3000 })
    expect(b.sendsOf('s3d-own')[0]!.at - at).toBeLessThan(400)
    gates.forEach(g => g.resolve())
    await b.settle([r0.id, r1.id])
  })
})
