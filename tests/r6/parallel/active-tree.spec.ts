import { afterEach, expect, it } from 'vitest'
import {
  beginTask, endTask, hasDelegated, overFollow, resetTrees, reviewActivity, stepOf, stopTree, treeOf, type TreeHost,
} from '../../../src/task-tree.ts'

afterEach(resetTrees)

const root = 'main-1', other = 'main-10'

function session(id: string, parentSession?: string) {
  const header = parentSession === undefined ? {} : { parentSession, origin: 'subagent', createdAt: Date.now() }
  return {
    session: { id, title: '同名会话', header },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    turn: { last: 0, open: false },
    jobs: [] as Array<{ id: string; startedAt: number; running: boolean; stopping?: boolean }>,
  }
}

function fixture() {
  const live = new Map([root, other].map(id => [id, session(id)]))
  const host: TreeHost = {
    agents: { list: () => [...live.values()] as unknown as ReturnType<TreeHost['agents']['list']> },
    header: id => live.get(id)?.session.header,
    turn: id => live.get(id)?.turn,
    jobs: id => live.get(id)?.jobs ?? [],
  }
  function open(id: string) {
    const agent = live.get(id)!
    agent.status = 'running'
    agent.turn.open = true
    return ++agent.turn.last
  }
  function close(id: string) {
    const agent = live.get(id)!
    agent.status = 'idle'
    agent.turn.open = false
    overFollow(id)
  }
  function start(id = root) {
    const tree = beginTask(id, 'device', host)
    const turn = open(id)
    tree.message = `bridge-${id}-${turn}`
    expect(stepOf(host, id, turn, 1, [{ message: tree.message }])).toBe(tree)
    return tree
  }
  function finish(tree: ReturnType<typeof beginTask>) {
    endTask(tree)
    close(tree.root)
  }
  function child(id: string, parent = root) {
    live.set(id, session(id, parent))
    open(id)
    treeOf(host, id) // desktop's agent/created listener runs before the parent turn closes.
  }
  return { host, live, open, close, start, finish, child }
}

it('子任务处理消息、停放、再开工、关闭，逐次按当前状态判断', () => {
  const { host, live, start, finish, child, close, open } = fixture()
  const tree = start()
  child('sub')
  expect(treeOf(host, 'sub')).toBe(tree)
  finish(tree)
  expect(reviewActivity(root)).toBe('working')
  close('sub')
  expect(reviewActivity(root)).toBe('retained')
  open('sub')
  expect(reviewActivity(root)).toBe('working')
  live.delete('sub')
  expect(reviewActivity(root)).toBe('idle')
})

it('停放的子任务和同一会话的新任务都不能遮住仍在工作的孙任务', () => {
  const { host, live, start, finish, child, close } = fixture()
  const tree = start()
  child('sub')
  child('nested', 'sub')
  expect(treeOf(host, 'nested')).toBe(tree)
  close('sub')
  finish(tree)
  finish(start())
  expect(reviewActivity(root)).toBe('working')
  live.delete('nested')
  expect(reviewActivity(root)).toBe('retained')
})

it('同名的另一会话有桥任务，本人也在当前会话派了任务，互不串算', () => {
  const { host, start, finish, child, open, close } = fixture()
  finish(start())
  const elsewhere = start(other)
  child('elsewhere', other)
  expect(treeOf(host, 'elsewhere')).toBe(elsewhere)
  finish(elsewhere)
  expect(stepOf(host, root, open(root), 1, [{ message: 'owner' }])).toBeUndefined()
  child('personal')
  expect(treeOf(host, 'personal')).toBeUndefined()
  expect(reviewActivity(other)).toBe('working')
  expect(reviewActivity(root)).toBe('idle')
  close('elsewhere')
  expect(reviewActivity(other)).toBe('retained')
  expect(reviewActivity(root)).toBe('idle')
})

it('已关闭的子任务交回结果，只有它唤醒的回合还开着时才算工作中', () => {
  const { host, live, start, finish, child, open, close } = fixture()
  const tree = start()
  child('sub')
  finish(tree)
  live.delete('sub')
  expect(reviewActivity(root)).toBe('idle')
  expect(stepOf(host, root, open(root), 1, [{ session: 'sub', settled: true }])).toBe(tree)
  expect(reviewActivity(root)).toBe('working')
  close(root)
  expect(reviewActivity(root)).toBe('idle')
  expect(stepOf(host, root, open(root), 1, [{ message: 'owner' }])).toBeUndefined()
  expect(reviewActivity(root)).toBe('idle')
})

it('常驻服务只算保留，本人前后启动的命令和同名会话的命令都不算', () => {
  const { live, start, finish } = fixture()
  finish(start(other))
  const jobs = live.get(root)!.jobs
  const tree = start()
  const server = { id: 'server', startedAt: tree.from, running: true }
  jobs.push({ id: 'prior', startedAt: tree.from - 1, running: true }, server)
  finish(tree)
  jobs.push({ id: 'later', startedAt: tree.to + 1, running: true })
  expect(reviewActivity(other)).toBe('idle')
  expect(reviewActivity(root)).toBe('retained')
  expect(hasDelegated(root)).toBe(false)
  server.running = false
  Object.assign(server, { stopping: true })
  expect(reviewActivity(root)).toBe('retained')
  Object.assign(server, { stopping: false })
  expect(reviewActivity(root)).toBe('idle')
})

it('交回结果期间不能提前确认，已停放的子会话和已撤权的旧任务不会锁住核实', () => {
  const { host, start, child, finish, close, open } = fixture()
  const old = start()
  child('child')
  finish(old)
  close('child')
  host.handingBack = () => true
  expect(reviewActivity(root)).toBe('working')
  host.handingBack = () => false
  expect(reviewActivity(root)).toBe('retained')
  expect(hasDelegated(root)).toBe(true)
  finish(start())
  open('child')
  expect(reviewActivity(root)).toBe('working')
  stopTree(old)
  expect(reviewActivity(root)).toBe('idle')
  expect(hasDelegated(root)).toBe(false)
})

it('构建运行时只算保留，交回结果唤醒会话才算工作中，本人接手后不再算', () => {
  const { host, live, start, finish, open } = fixture()
  const tree = start()
  const build = { id: 'build', startedAt: tree.from, running: true }
  live.get(root)!.jobs.push(build)
  finish(tree)
  expect(reviewActivity(root)).toBe('retained')
  build.running = false
  expect(reviewActivity(root)).toBe('idle')
  const turn = open(root)
  expect(stepOf(host, root, turn, 1, [{ job: build.id }])).toBe(tree)
  expect(reviewActivity(root)).toBe('working')
  expect(stepOf(host, root, turn, 2, [{ message: 'owner' }])).toBeUndefined()
  expect(reviewActivity(root)).toBe('idle')
})
