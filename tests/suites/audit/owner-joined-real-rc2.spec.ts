/**
 * 0.2.25 · harness-bridge 离线常备回归单测
 *
 * 固化 2026-12-17 在真实 DSH 0.3.0-rc.2 工作会话上抓到的会话事件序列，以及
 * `dshWorkerHost().userMessageIds` / `Workers.ownerCheck` / `bridgeMessageKey`
 * 的 OWNER_JOINED 防护不变量：
 *
 * (a) 真实首轮事件序列（sandbox/mode、approval/policy、inbox/spliced、session/title、
 *     user/message、runtime-context / skill-catalog / time-context）后，同会话续派必须通过。
 * (b) 真人在同一会话新发一条未登记的 user/message：立即 OWNER_JOINED 并标为 owner。
 * (c) 真人编辑已入队的 bridge 消息（同 id、content 改变、指纹不符）：立即 OWNER_JOINED。
 * (d) 非白名单来源（user-approval / working-directory / retry / 缺失 source）：立即 OWNER_JOINED。
 * (e) agent/inbox/spliced 中曾插入后被撤回的真人消息：仍须 OWNER_JOINED。
 * (f) inbox.nextTurn / inbox.nextStep 仅含 SYSTEM_SOURCES 时 pendingInput=false，出现
 *     未知/真人来源时为 true。
 *
 * 纯离线：不联网、不起真实 DSH 进程、不读写真实会话；使用临时 JobStore + 假 DSH 上下文。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bridgeMessageKey } from '../../../src/desktop-agent.ts'
import { JobStore } from '../../../src/store.ts'
import { SYSTEM_SOURCES, Workers, dshWorkerHost, type WorkerHost } from '../../../src/workers.ts'

const SCOPE = 'live:rc2-main'
const MAIN = 'rc2-main'
const W = 't3-rc2-worker'
const CWD = '/work/project'
const BRIDGE_ID = 'msg-bridge-rc2-0001'
const BRIDGE_CONTENT = [{ type: 'text', text: '真实首轮任务：检查工作区并汇报' }]
const BRIDGE_KEY = bridgeMessageKey(BRIDGE_ID, BRIDGE_CONTENT)

const tempDirs: string[] = []
const stores: JobStore[] = []

afterEach(() => {
  for (const s of stores.splice(0)) {
    try { s.close() } catch { /* already closed */ }
  }
  for (const d of tempDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* still in use */ }
  }
})

type SessionEvent = { type: string; data?: unknown }
type InboxMessage = { id?: string; role?: string; source?: { kind?: unknown }; content?: unknown }

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-owner-joined-rc2-'))
  tempDirs.push(dir)
  const db = new JobStore(join(dir, 'bridge.sqlite'))
  stores.push(db)

  const events: SessionEvent[] = []
  const inbox: { nextTurn: InboxMessage[]; nextStep: InboxMessage[] } = { nextTurn: [], nextStep: [] }
  const workerLog = {
    header: { cwd: CWD },
    get seq() { return events.length },
    async readEvents(from = 0, to?: number) {
      return events.slice(from, to).map((e, i) => ({ seq: from + i, ...e }))
    },
    async append(type: string, data: unknown) { events.push({ type, data }) },
  }
  const mainLog = {
    header: { cwd: CWD },
    seq: 0,
    async readEvents() { return [] },
    async append() { /* not used */ },
  }
  const workerAgent = { id: W, status: 'idle', session: workerLog, inbox }
  const mainAgent = { id: MAIN, status: 'idle', session: mainLog, inbox: { nextTurn: [], nextStep: [] } }
  const agents = new Map<string, unknown>([[W, workerAgent], [MAIN, mainAgent]])
  const sessions = new Map<string, unknown>([[W, workerLog], [MAIN, mainLog]])
  const warns: string[] = []
  const mode = 'workspace-write'
  const ctx = {
    logger: { warn: (msg: string) => warns.push(msg) },
    get: (name: string) => {
      if (name === 'agents') return { get: (id: unknown) => agents.get(String(id)) }
      if (name === 'sessions') return { get: (id: unknown) => sessions.get(String(id)) }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode }) }
      return undefined
    },
  } as unknown as Parameters<typeof dshWorkerHost>[0]

  const host: WorkerHost = dshWorkerHost(ctx)
  const desktopAgent = {
    inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
  } as never
  db.addWorker(SCOPE, W, Date.now())
  const workers = new Workers({ db, scope: SCOPE, main: MAIN, host, agent: desktopAgent })

  let seq = 0
  const journal = (messageKey: string, sessionId = W) => {
    const n = ++seq
    const { job } = db.create(SCOPE, `req-rc2-${n}`, `fp-rc2-${n}`)
    expect(db.start(SCOPE, job.id, sessionId)).toBe(true)
    expect(db.recordMessage(SCOPE, job.id, messageKey), `journal bridge key ${messageKey}`).toBe(true)
    db.append(SCOPE, job.id, 'progress', { status: 'started' }, true)
  }

  return { db, events, inbox, host, workers, warns, journal }
}

type Harness = ReturnType<typeof makeHarness>

/**
 * 真实 DSH 0.3.0-rc.2 首轮工作会话事件流：
 * sandbox/mode -> approval/policy(ask) -> approval/policy(never/delegation)
 * -> agent/inbox/spliced(inserted bridge user message) -> agent/inbox/spliced(removedCount:1, inserted:[])
 * -> session/title(source:user) -> user/message(source:user, bridgeMessageKey 一致)
 * -> user/message(runtime-context) -> user/message(skill-catalog) -> user/message(time-context)
 */
function seedRealRc2FirstTurn(
  h: Harness,
  opts: { id?: string; content?: unknown; journalKey?: string } = {},
) {
  const id = opts.id ?? BRIDGE_ID
  const content = opts.content ?? BRIDGE_CONTENT
  const message: InboxMessage = { id, role: 'user', source: { kind: 'user' }, content }
  h.events.push(
    { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
    { type: 'approval/policy', data: { policy: 'ask' } },
    { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    { type: 'agent/inbox/spliced', data: { inserted: [message] } },
    { type: 'agent/inbox/spliced', data: { removedCount: 1, inserted: [] } },
    { type: 'session/title', data: { title: 'T3 · 真实会话', source: { kind: 'user' } } },
    { type: 'user/message', data: message },
    {
      type: 'user/message',
      data: {
        id: 'msg-sys-runtime',
        role: 'user',
        source: { kind: 'runtime-context' },
        content: [{ type: 'text', text: '<system-reminder>runtime context</system-reminder>' }],
      },
    },
    {
      type: 'user/message',
      data: {
        id: 'msg-sys-skill',
        role: 'user',
        source: { kind: 'skill-catalog' },
        content: [{ type: 'text', text: '<system-reminder>skill catalog</system-reminder>' }],
      },
    },
    {
      type: 'user/message',
      data: {
        id: 'msg-sys-time',
        role: 'user',
        source: { kind: 'time-context' },
        content: [{ type: 'text', text: '<system-reminder>time context</system-reminder>' }],
      },
    },
  )
  h.journal(opts.journalKey ?? bridgeMessageKey(id, content))
  return message
}

function expectMarkedOwner(h: Harness, error: unknown) {
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toBe('OWNER_JOINED')
  expect(h.workers.state(W)).toBe('owner')
  expect(h.db.worker(SCOPE, W)?.state).toBe('owner')
  expect(h.workers.owns(W)).toBe(false)
  expect(h.workers.ready(W)).toBe('OWNER_JOINED')
}

describe('OWNER_JOINED 常备回归 · 真实 DSH 0.3.0-rc.2 会话事件序列', () => {
  it('(a) 真实首轮事件序列：桥消息按 bridgeMessageKey 登记，系统来源全部跳过，同会话续派通过（0 OWNER_JOINED）', async () => {
    const h = makeHarness()
    seedRealRc2FirstTurn(h)

    const ids = await h.host.userMessageIds!(W)
    expect(ids, '日志可读，且只含桥自己的 user 消息').toBeDefined()
    expect(ids!.length).toBeGreaterThan(0)
    expect(ids!.every(id => id === BRIDGE_KEY), `ids=${JSON.stringify(ids)} must all equal ${BRIDGE_KEY}`).toBe(true)
    expect(ids).not.toContain('')

    const mine = h.db.bridgeMessages(SCOPE, W)
    expect(mine.has(BRIDGE_KEY)).toBe(true)
    expect(BRIDGE_KEY.startsWith(`${BRIDGE_ID}.`)).toBe(true)
    expect(bridgeMessageKey(BRIDGE_ID, BRIDGE_CONTENT)).toBe(BRIDGE_KEY)

    await expect(h.workers.checkOwner(W, h.db.countSent(SCOPE, W))).resolves.toBeUndefined()
    expect(h.host.pendingInput!(W)).toBe(false)
    expect(h.workers.ready(W)).toBeUndefined()
    await expect(h.workers.prepare(W, h.db.countSent(SCOPE, W)), '同会话续派 MUST 通过').resolves.toBeUndefined()
    expect(h.workers.state(W)).toBe('active')
  })

  it('(b) 真人在同一会话新发一条未登记的 user/message：立刻 OWNER_JOINED 并标为 owner', async () => {
    const h = makeHarness()
    seedRealRc2FirstTurn(h)
    const ownerMessage = {
      id: 'msg-owner-rc2-0001',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '真人接管：我自己来' }],
    }
    h.events.push({ type: 'user/message', data: ownerMessage })

    const ids = await h.host.userMessageIds!(W)
    expect(ids).toContain(bridgeMessageKey(ownerMessage.id, ownerMessage.content))
    expect(ids).toContain(BRIDGE_KEY)

    const error = await h.workers.prepare(W, h.db.countSent(SCOPE, W)).then(
      () => undefined,
      (e: unknown) => e,
    )
    expectMarkedOwner(h, error)
  })

  it('(c) 真人编辑 bridge 消息（同 id、content 改变、指纹不符）：立刻 OWNER_JOINED（历史与已入队两种位置）', async () => {
    // c1: 历史中的桥消息被改成别的正文，id 不变、指纹不符。
    {
      const h = makeHarness()
      const editedContent = [{ type: 'text', text: '被真人改写过的内容' }]
      seedRealRc2FirstTurn(h, { content: editedContent, journalKey: BRIDGE_KEY })
      const editedKey = bridgeMessageKey(BRIDGE_ID, editedContent)
      expect(editedKey).not.toBe(BRIDGE_KEY)
      expect(h.db.bridgeMessages(SCOPE, W).has(editedKey)).toBe(false)

      const ids = await h.host.userMessageIds!(W)
      expect(ids).toContain(editedKey)
      expect(ids).not.toContain(BRIDGE_KEY)

      const error = await h.workers.prepare(W, h.db.countSent(SCOPE, W)).then(
        () => undefined,
        (e: unknown) => e,
      )
      expectMarkedOwner(h, error)
    }

    // c2: 第二笔桥消息还在 inbox.nextTurn（已入队），被真人改成同 id 另一 content。
    {
      const h = makeHarness()
      seedRealRc2FirstTurn(h)
      const queuedId = 'msg-bridge-rc2-0002'
      const original = [{ type: 'text', text: '第二笔原始任务' }]
      const edited = [{ type: 'text', text: '第二笔被真人编辑后的任务' }]
      h.journal(bridgeMessageKey(queuedId, original))
      const queuedEdited: InboxMessage = { id: queuedId, role: 'user', source: { kind: 'user' }, content: edited }
      h.events.push({ type: 'agent/inbox/spliced', data: { inserted: [queuedEdited] } })
      h.inbox.nextTurn.push(queuedEdited)

      expect(bridgeMessageKey(queuedId, edited)).not.toBe(bridgeMessageKey(queuedId, original))
      const ids = await h.host.userMessageIds!(W)
      expect(ids).toContain(bridgeMessageKey(queuedId, edited))
      expect(ids).not.toContain(bridgeMessageKey(queuedId, original))

      const error = await h.workers.prepare(W, h.db.countSent(SCOPE, W)).then(
        () => undefined,
        (e: unknown) => e,
      )
      expectMarkedOwner(h, error)
    }
  })

  it('(d) 非白名单来源（user-approval / working-directory / retry / 缺失 source）：立即 OWNER_JOINED', async () => {
    const cases: Array<{ name: string; source?: string }> = [
      { name: 'user-approval', source: 'user-approval' },
      { name: 'working-directory', source: 'working-directory' },
      { name: 'retry', source: 'retry' },
      { name: 'missing-source' },
    ]
    for (const c of cases) {
      const h = makeHarness()
      seedRealRc2FirstTurn(h)
      const body = `SENSITIVE_BODY_${c.name}_NEVER_LOGGED`
      const message: InboxMessage = {
        id: `msg-owner-source-${c.name}`,
        role: 'user',
        content: [{ type: 'text', text: body }],
        ...(c.source === undefined ? {} : { source: { kind: c.source } }),
      }
      h.events.push({ type: 'user/message', data: message })

      const ids = await h.host.userMessageIds!(W)
      expect(ids, `case ${c.name} must fail closed as ''`).toContain('')
      expect(ids).not.toContain(bridgeMessageKey(message.id!, message.content))
      // 诊断日志只可出现来源名，绝不泄露正文。
      expect(h.warns.every(w => !w.includes(body)), `case ${c.name} leaked body into warn`).toBe(true)

      const error = await h.workers.prepare(W, h.db.countSent(SCOPE, W)).then(
        () => undefined,
        (e: unknown) => e,
      )
      expectMarkedOwner(h, error)
    }
  })

  it('(e) agent/inbox/spliced 曾插入后被撤回的真人消息：仍必须 OWNER_JOINED', async () => {
    const h = makeHarness()
    seedRealRc2FirstTurn(h)
    const withdrawn: InboxMessage = {
      id: 'msg-owner-withdrawn-0001',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '真人输入后撤回' }],
    }
    h.events.push(
      { type: 'agent/inbox/spliced', data: { inserted: [withdrawn] } },
      { type: 'agent/inbox/spliced', data: { removedCount: 1, inserted: [] } },
    )
    // 已撤回：既不在待处理 inbox，也没有 user/message 落进历史。
    expect(h.inbox.nextTurn).toEqual([])
    expect(h.inbox.nextStep).toEqual([])
    expect(h.events.some(e => e.type === 'user/message' && (e.data as InboxMessage).id === withdrawn.id)).toBe(false)

    const ids = await h.host.userMessageIds!(W)
    expect(ids).toContain(bridgeMessageKey(withdrawn.id!, withdrawn.content))

    const error = await h.workers.prepare(W, h.db.countSent(SCOPE, W)).then(
      () => undefined,
      (e: unknown) => e,
    )
    expectMarkedOwner(h, error)
  })

  it('(f) inbox.nextTurn / inbox.nextStep 仅含 SYSTEM_SOURCES 时 pendingInput=false，出现未知/真人来源时为 true', async () => {
    const h = makeHarness()
    seedRealRc2FirstTurn(h)

    expect(h.host.pendingInput!(W)).toBe(false)

    // 全量 SYSTEM_SOURCES 分别放入 nextTurn / nextStep（含无 id 的系统消息）：都不算用户输入。
    const systemKinds = [...SYSTEM_SOURCES]
    systemKinds.forEach((kind, i) => {
      const msg = { id: `sys-${i}`, role: 'user', source: { kind }, content: [{ type: 'text', text: `<system-reminder>${kind}</system-reminder>` }] }
      if (i % 2 === 0) h.inbox.nextTurn.push(msg)
      else h.inbox.nextStep.push(msg)
    })
    expect(h.inbox.nextTurn.length).toBeGreaterThan(0)
    expect(h.inbox.nextStep.length).toBeGreaterThan(0)
    expect(h.host.pendingInput!(W), 'SYSTEM_SOURCES 不得触发 pendingInput').toBe(false)
    expect(h.workers.ready(W)).toBeUndefined()

    // nextTurn 出现真人来源 user：立即 true，ready 报 OWNER_JOINED 并标为 owner。
    const userMsg: InboxMessage = { id: 'inbox-owner-turn', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真人待处理输入' }] }
    h.inbox.nextTurn.push(userMsg)
    expect(h.host.pendingInput!(W)).toBe(true)
    expect(h.workers.ready(W)).toBe('OWNER_JOINED')
    expect(h.workers.state(W)).toBe('owner')
    h.inbox.nextTurn.pop()

    // 重置状态后验证 nextStep 的未知/非白名单/缺 source 来源同样为 true。
    for (const bad of [
      { id: 'inbox-bad-retry', source: { kind: 'retry' } },
      { id: 'inbox-bad-approval', source: { kind: 'user-approval' } },
      { id: 'inbox-bad-missing' },
      { id: 'inbox-bad-kind', source: { kind: 42 } },
    ] as InboxMessage[]) {
      h.inbox.nextStep.push(bad)
      expect(h.host.pendingInput!(W), `source=${JSON.stringify(bad.source)} must be pending`).toBe(true)
      h.inbox.nextStep.pop()
    }
    // 清空所有待处理后恢复 false。
    h.inbox.nextTurn.length = 0
    h.inbox.nextStep.length = 0
    expect(h.host.pendingInput!(W)).toBe(false)
  })
})
