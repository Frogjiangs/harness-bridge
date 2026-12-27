import { afterEach, expect, it, vi } from 'vitest'
import { treeHost } from '../src/desktop-agent.ts'
import { beginTask, endTask, hasDelegated, overFollow, resetTrees, reviewActivity, stepOf } from '../src/task-tree.ts'
import { openAttackBridge } from './r6/audit/a21-send/kit.ts'

afterEach(() => {
  resetTrees()
  vi.useRealTimers()
})

const root = 'main-1', runs = 128, unrelated = 32
const counters = () => ({ list: 0, jobs: 0, turn: 0 })

it('同一宿主先后运行 128 次，只需读一次列表，第一笔仍在运行的后台命令没有漏掉', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  let calls = counters()
  const main = { session: { id: root, header: {} }, status: 'idle' }
  const live = [main, ...Array.from({ length: unrelated }, (_, i) => ({
    session: { id: `other-${i}`, header: {} }, status: 'running',
  }))]
  const boundary = { lastTurn: 0, openTurnStartSeq: null as number | null }
  const desktop = {
    agents: {
      list() { calls.list++; return live },
      turnBoundaryOf() { calls.turn++; return boundary },
    },
    sessions: { get: (id: string) => live.find(agent => agent.session.id === id)?.session },
  } as unknown as Parameters<typeof treeHost>[0]
  const commands: Array<{ id: string; owner: string; startedAt: number; status: string }> = []
  const jobs = {
    list(owner: string) { calls.jobs++; return commands.filter(job => job.owner === owner) },
    kill() { throw new Error('查询不应停止命令') },
  }
  const host = treeHost(desktop, () => jobs)

  for (let turn = 1; turn <= runs; turn++) {
    // Separate start times keep the first command out of every later task's collection window.
    vi.setSystemTime(turn * 1000)
    const tree = beginTask(root, 'device', host)
    main.status = 'running'
    boundary.lastTurn = boundary.openTurnStartSeq = turn
    tree.message = `bridge-${turn}`
    expect(stepOf(host, root, turn, 1, [{ message: tree.message }])).toBe(tree)
    if (turn === 1) commands.push({ id: 'build', owner: root, startedAt: tree.from, status: 'running' })
    endTask(tree)
    main.status = 'idle'
    boundary.openTurnStartSeq = null
    overFollow(root)
    expect(tree.jobs.has('build')).toBe(turn === 1)
  }

  function measure<T>(query: (id: string) => T) {
    calls = counters()
    const result = query(root)
    return { result, ...calls }
  }
  expect(measure(reviewActivity)).toEqual({ result: 'retained', list: 1, jobs: 1, turn: 0 })
  expect(measure(hasDelegated)).toEqual({ result: false, list: 1, jobs: 0, turn: 0 })
  commands[0]!.status = 'completed'
  expect(measure(reviewActivity)).toEqual({ result: 'idle', list: 1, jobs: 1, turn: 0 })
})

it('实际桌面入口复用同一宿主，检查一次只读一次最新会话列表', async () => {
  const b = await openAttackBridge({ mainMode: 'workspace-write' })
  try {
    for (let i = 0; i < 5; i++) {
      const { id } = await b.submit('long-' + i, 'long-' + i, b.main)
      expect((await b.settle([id]))[0]).toMatchObject({ state: 'completed', sessionId: b.main })
    }
    const proxy = b.host.ctx.get('agents') as unknown as Record<PropertyKey, unknown>
    const actual = (proxy[Symbol.for('cordis.original')] ?? proxy) as { list(): readonly unknown[] }
    const list = vi.spyOn(actual, 'list')
    try {
      expect(reviewActivity(b.main)).toBe('idle')
      expect(list).toHaveBeenCalledTimes(1)
      expect(hasDelegated(b.main)).toBe(false)
      expect(list).toHaveBeenCalledTimes(2)
    } finally { list.mockRestore() }
  } finally { await b.close() }
})
