/**
 * A21-SEND · 自动生成的 1000 种子身份识别、权限与归档组合模糊状态机：
 * 直接驱动真实 `dshWorkerHost(ctx)` + 真实 `Workers` + 真实 `JobStore` SQLite，
 * 在 1000 组随机先后顺序（每组 18 步 = 18,000 次操作，可用 A21_ID_SEEDS 放大）里交错：
 *   - 桥正常发 / 首步被拒 / 刚认领取消 / step/start 后取消 / 429 重试
 *   - DSH 压缩 / 子代理通知 / runtime-context / 归档 / 偶发读历史失败 / 重启
 *   - 用户普通发言 / 排队中 / 写了又撤回 / DSH 重试(retry) / 编辑队列桥消息 / 未知来源消息 / 旧版未登记消息
 *   - 主会话降权 / 主会话抬权 / 工作会话降权
 * 每一步严格校验不变量 INV-A / INV-B / INV-D / INV-E / INV-A2。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { JobStore } from '../../../../src/store.ts'
import { bridgeMessageKey } from '../../../../src/desktop-agent.ts'
import { beginTask, endTask, resetTrees, treeOf, type TreeHost } from '../../../../src/task-tree.ts'
import { Workers, dshWorkerHost } from '../../../../src/workers.ts'
import { MODE_RANK } from './kit.ts'

vi.setConfig({ testTimeout: 120_000 })

function makeRng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type FakeSession = {
  id: string
  header: { cwd: string }
  events: Array<{ seq: number; type: string; data: unknown; surfaceOp?: unknown }>
  mode: string
  inbox: { nextTurn: unknown[]; nextStep: unknown[] }
  readFails: number
  readEvents(): Promise<Array<Record<string, unknown>>>
  append(type: string, data: unknown): void
}

type SharedStore = {
  db: JobStore
  reopen(): JobStore
}

async function runIdentitySeed(seed: number, store: SharedStore): Promise<string | undefined> {
  const rand = makeRng(seed)
  const pick = <T>(arr: readonly T[]) => arr[Math.floor(rand() * arr.length)]!
  let db = store.db

  const scope = `live:M-${seed}`
  const mainId = `M-${seed}`
  const cwd = `/work-${seed}`
  let now = 1_700_000_000_000
  const archived = new Set<string>()
  const sessions = new Map<string, FakeSession>()
  const liveAgents = new Map<string, { session: FakeSession; inbox: FakeSession['inbox'] }>()
  const violations: string[] = []

  function makeSession(id: string, mode: string): FakeSession {
    const s: FakeSession = {
      id,
      header: { cwd },
      events: [],
      mode,
      inbox: { nextTurn: [], nextStep: [] },
      readFails: 0,
      async readEvents() {
        if (s.readFails > 0) {
          s.readFails--
          throw new Error('TRANSIENT_READ_FAILURE')
        }
        return s.events.map(e => ({ ...e }))
      },
      append(type: string, data: unknown) {
        if (type === 'sandbox/mode') {
          const nextMode = (data as { mode: string }).mode
          if ((MODE_RANK[nextMode] ?? 9) > (MODE_RANK[s.mode] ?? 0) && id !== mainId) {
            violations.push(`INV-D-RAISE[seed=${seed}]: worker ${id} raised ${s.mode} -> ${nextMode}`)
          }
          s.mode = nextMode
        }
        s.events.push({ seq: s.events.length, type, data })
      },
    }
    return s
  }

  sessions.set(mainId, makeSession(mainId, 'workspace-write'))
  liveAgents.set(mainId, { session: sessions.get(mainId)!, inbox: sessions.get(mainId)!.inbox })

  const services: Record<string, unknown> = {
    sessions: { get: (id: unknown) => sessions.get(String(id)) },
    agents: {
      get: (id: unknown) => liveAgents.get(String(id)),
      async create(o: { sessionId?: unknown }) {
        const sid = String(o?.sessionId ?? `t3-f-${seed}-${sessions.size}`)
        // 故意按部署默认给高权限 workspace-write（甚至主会话为 read-only 时检验必须降权）。
        const s = makeSession(sid, 'workspace-write')
        sessions.set(sid, s)
        const ag = { session: s, inbox: s.inbox }
        const handle = {
          agent: ag,
          async dispose() { liveAgents.delete(sid) },
        }
        liveAgents.set(sid, ag)
        return handle
      },
    },
    sessionController: {
      async resolveAgent(id: unknown) {
        const sid = String(id)
        const s = sessions.get(sid)
        if (!s) throw new Error('NOT_FOUND')
        const ag = { session: s, inbox: s.inbox }
        liveAgents.set(sid, ag)
        return { agent: ag }
      },
    },
    sandboxPolicy: {
      resolve: (r: { session?: FakeSession }) => ({ mode: r.session?.mode ?? 'workspace-write' }),
    },
    workspaceRegistry: {
      list: () => [{ sessionIds: [mainId], attachSession: async () => {} }],
      get archivedSessionIds() { return [...archived] },
      async archiveSession(id: unknown) { archived.add(String(id)) },
      async unarchiveSession(id: unknown) { archived.delete(String(id)) },
    },
  }
  const fakeCtx = {
    get: (name: string) => services[name],
    on: () => () => {},
  } as never

  const agentStub = {
    inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
  } as never

  let host = dshWorkerHost(fakeCtx)
  let workers = new Workers({ db, scope, main: mainId, host, agent: agentStub, now: () => now })
  const treeHost: TreeHost = { agents: { list: () => [] }, header: () => undefined }

  // 追踪每条工作会话的真值预言机（ground truth oracle）：
  // tainted = 用户发过任何一句/撤回/重试/编辑/混入不明来源或旧版未登记消息（永久不可再发）。
  // strictLower = 工作会话当前权限严格低于主会话（不可抬权发）。
  type Truth = {
    tainted: boolean
    taintReasons: string[]
    bridgeIds: string[]
    strictLower: boolean
  }
  const truth = new Map<string, Truth>()
  const workerIds: string[] = []
  let reqSeq = 0

  try {
    // 先开 1 个初始工作会话并完成第 1 笔桥消息。
    const w0 = await workers.open('init-0')
    workerIds.push(w0)
    const j0 = db.create(scope, `r-${++reqSeq}`, 'init-0').job
    db.start(scope, j0.id, w0)
    const m0 = randomUUID()
    const content0 = [{ type: 'text', text: 'init-0' }]
    db.recordMessage(scope, j0.id, bridgeMessageKey(m0, content0))
    sessions.get(w0)!.events.push({
      seq: 1,
      type: 'user/message',
      data: { id: m0, role: 'user', content: content0, source: { kind: 'user' } },
      surfaceOp: 'append',
    })
    db.transition(scope, j0.id, ['running'], 'completed', { result: 'ok' })
    truth.set(w0, { tainted: false, taintReasons: [], bridgeIds: [m0], strictLower: false })

    const OPS = [
      'bridge_ok', 'bridge_ok',
      'bridge_prestep_reject', 'bridge_claimed_cancel', 'bridge_stepstart_cancel',
      'dsh_compact', 'dsh_subagent_notice', 'dsh_runtime_context',
      'owner_say', 'owner_pending_inbox', 'owner_withdraw', 'owner_retry',
      'owner_edit_bridge', 'unknown_mystery', 'legacy_unrecorded',
      'transient_read_err', 'archive', 'lower_main', 'raise_main', 'lower_worker',
      'restart', 'new_worker',
    ] as const

    for (let step = 0; step < 18; step++) {
      now += 100
      const op = pick(OPS)
      const wid = pick(workerIds)
      const s = sessions.get(wid)!
      const tr = truth.get(wid)!

      if (op === 'new_worker' && workerIds.length < 3) {
        const w = await workers.open(`open-${step}`)
        workerIds.push(w)
        truth.set(w, { tainted: false, taintReasons: [], bridgeIds: [], strictLower: false })
        continue
      }

      if (op === 'bridge_ok' || op === 'bridge_prestep_reject' || op === 'bridge_claimed_cancel' || op === 'bridge_stepstart_cancel') {
        const wasArchived = archived.has(wid)
        const mainMode = sessions.get(mainId)!.mode
        const workerStricter = (MODE_RANK[s.mode] ?? 0) < (MODE_RANK[mainMode] ?? 0)
        const pendingOwner = s.inbox.nextTurn.length > 0 || s.inbox.nextStep.length > 0
        const shouldBlock = tr.tainted || workerStricter || pendingOwner

        let allowed = false
        let errCode = ''
        try {
          await workers.prepare(wid, db.countSent(scope, wid))
          allowed = true
        } catch (e) {
          errCode = (e as Error).message
        }

        if (shouldBlock && allowed) {
          violations.push(
            `INV-A-LEAK[seed=${seed},step=${step},op=${op}]: wid=${wid} should be BLOCKED (tainted=${tr.tainted}:${tr.taintReasons.join(',')}, stricter=${workerStricter}, pending=${pendingOwner}) but prepare() ALLOWED!`,
          )
          break
        }
        if (shouldBlock && wasArchived && !archived.has(wid)) {
          violations.push(`INV-A2-UNARCHIVE[seed=${seed},step=${step}]: archived blocked worker ${wid} was unarchived on rejected prepare!`)
          break
        }
        if (shouldBlock && !allowed && errCode === 'OWNER_JOINED' && !tr.tainted) {
          // Worker permission changed by owner (or unreadable after restart) permanently marks state='owner'.
          tr.tainted = true
          tr.taintReasons.push('owner_mode_takeover')
        }
        if (!shouldBlock && !allowed) {
          violations.push(
            `INV-B-FALSEPOS[seed=${seed},step=${step},op=${op}]: healthy worker ${wid} was wrongly rejected with ${errCode}!`,
          )
          break
        }

        if (allowed) {
          // 模拟桥发出此消息（先登记 id，再按不同生命周期结果落日志）。
          const job = db.create(scope, `r-${++reqSeq}`, `msg-${step}`).job
          db.start(scope, job.id, wid)
          const mid = randomUUID()
          const content = [{ type: 'text', text: `msg-${step}` }]
          db.recordMessage(scope, job.id, bridgeMessageKey(mid, content))
          tr.bridgeIds.push(mid)
          const msgObj = { id: mid, role: 'user', content, source: { kind: 'user' } }
          s.events.push({ seq: s.events.length, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [msgObj] } })
          s.events.push({ seq: s.events.length, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } })
          if (op === 'bridge_stepstart_cancel') {
            s.events.push({ seq: s.events.length, type: 'step/start', data: { turn: step, step: 1 } })
            db.transition(scope, job.id, ['running'], 'cancelled', { error: 'CANCELLED' })
          } else if (op === 'bridge_prestep_reject' || op === 'bridge_claimed_cancel') {
            db.transition(scope, job.id, ['running'], 'failed', { error: 'WORKER_UNAVAILABLE' })
          } else {
            s.events.push({ seq: s.events.length, type: 'user/message', data: msgObj, surfaceOp: 'append' })
            db.append(scope, job.id, 'progress', { phase: 'started' }, true)
            db.transition(scope, job.id, ['running'], 'completed', { result: 'ok' })
          }
        }
      } else if (op === 'dsh_compact') {
        s.events.push({
          seq: s.events.length,
          type: 'user/message',
          data: { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'summary' }], source: { kind: 'compact-checkpoint', compactionId: `c-${step}` } },
        })
      } else if (op === 'dsh_subagent_notice') {
        const subId = `sub-${seed}-${wid}-${step}`
        const t = beginTask(wid, 'device', treeHost)
        treeOf(treeHost, subId, { parentSession: wid, origin: 'subagent', createdAt: Date.now() })
        endTask(t)
        s.events.push({
          seq: s.events.length,
          type: 'user/message',
          data: { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'done' }], source: { kind: rand() < 0.5 ? 'agent-message' : 'subagent-settled', senderSessionId: subId } },
        })
      } else if (op === 'dsh_runtime_context') {
        s.events.push({
          seq: s.events.length,
          type: 'user/message',
          data: { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '<system-reminder/>' }], source: { kind: 'runtime-context', form: 'snapshot', sections: [] } },
        })
      } else if (op === 'owner_say') {
        s.events.push({
          seq: s.events.length,
          type: 'user/message',
          data: { id: randomUUID(), role: 'user', content: [{ type: 'text', text: `owner-${step}` }], source: { kind: 'user' } },
          surfaceOp: 'append',
        })
        tr.tainted = true
        tr.taintReasons.push('owner_say')
      } else if (op === 'owner_pending_inbox') {
        const msg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: `pend-${step}` }], source: { kind: 'user' } }
        s.inbox.nextTurn.push(msg)
        s.events.push({ seq: s.events.length, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [msg] } })
        tr.tainted = true
        tr.taintReasons.push('owner_pending')
      } else if (op === 'owner_withdraw') {
        const msg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: `wd-${step}` }], source: { kind: 'user' } }
        s.events.push({ seq: s.events.length, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [msg] } })
        s.events.push({ seq: s.events.length, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } })
        tr.tainted = true
        tr.taintReasons.push('owner_withdraw')
      } else if (op === 'owner_retry') {
        s.events.push({
          seq: s.events.length,
          type: 'user/message',
          data: { id: randomUUID(), role: 'user', content: [], source: { kind: 'retry', rpcId: `rpc-${step}` } },
          surfaceOp: 'append',
        })
        tr.tainted = true
        tr.taintReasons.push('owner_retry')
      } else if (op === 'owner_edit_bridge' && tr.bridgeIds.length > 0) {
        const bid = pick(tr.bridgeIds)
        const edited = { id: bid, role: 'user', content: [{ type: 'text', text: `owner-edited-${step}` }], source: { kind: 'user' } }
        s.events.push({
          seq: s.events.length,
          type: 'agent/inbox/spliced',
          data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [edited], outcome: 'canceled' },
        })
        tr.tainted = true
        tr.taintReasons.push('owner_edit_bridge')
      } else if (op === 'unknown_mystery') {
        s.events.push({
          seq: s.events.length,
          type: 'user/message',
          data: { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'mystery' }], source: { kind: 'mystery-external' } },
          surfaceOp: 'append',
        })
        tr.tainted = true
        tr.taintReasons.push('unknown_mystery')
      } else if (op === 'legacy_unrecorded') {
        s.events.push({
          seq: s.events.length,
          type: 'user/message',
          data: { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'legacy-0220' }], source: { kind: 'user' } },
          surfaceOp: 'append',
        })
        tr.tainted = true
        tr.taintReasons.push('legacy_unrecorded')
      } else if (op === 'transient_read_err') {
        s.readFails = 4
        let threw = false
        try { await workers.prepare(wid, db.countSent(scope, wid)) } catch { threw = true }
        s.readFails = 0
        if (!threw) {
          violations.push(`INV-E-READFAIL[seed=${seed},step=${step}]: readEvents threw but prepare() allowed!`)
          break
        }
        // 恢复后，如果本来没被污染且权限一致，绝不能被永久锁成 owner！
        const mainMode = sessions.get(mainId)!.mode
        const workerStricter = (MODE_RANK[s.mode] ?? 0) < (MODE_RANK[mainMode] ?? 0)
        const pendingOwner = s.inbox.nextTurn.length > 0 || s.inbox.nextStep.length > 0
        if (!tr.tainted && !workerStricter && !pendingOwner) {
          try {
            await workers.prepare(wid, db.countSent(scope, wid))
          } catch (e) {
            violations.push(`INV-E-PERMALOCK[seed=${seed},step=${step}]: transient read error permanently locked healthy ${wid} (${(e as Error).message})!`)
            break
          }
        }
      } else if (op === 'archive') {
        archived.add(wid)
      } else if (op === 'lower_main') {
        sessions.get(mainId)!.mode = 'read-only'
        await workers.narrow()
      } else if (op === 'raise_main') {
        sessions.get(mainId)!.mode = 'workspace-write'
      } else if (op === 'lower_worker') {
        s.mode = 'read-only'
      } else if (op === 'restart') {
        db = store.reopen()
        host = dshWorkerHost(fakeCtx)
        workers = new Workers({ db, scope, main: mainId, host, agent: agentStub, now: () => now })
      }
    }

    return violations[0]
  } finally {
    resetTrees()
    sessions.clear()
    liveAgents.clear()
    archived.clear()
    truth.clear()
  }
}

describe('A21-Matrix3 自动生成 1000 种子身份识别与权限组合模糊状态机（18,000 随机操作）', () => {
  const TOTAL = Number(process.env.A21_ID_SEEDS ?? 1000)
  const CHUNK = 100
  for (let start = 1; start <= TOTAL; start += CHUNK) {
    const end = Math.min(start + CHUNK - 1, TOTAL)
    it(`身份×权限×归档组合模糊 种子 #${start}–#${end}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), `hb-a21id-c${start}-`))
      const file = join(dir, 'live.sqlite')
      const store: SharedStore = {
        db: new JobStore(file, { busyTimeoutMs: 50 }),
        reopen() {
          try { store.db.close() } catch {}
          store.db = new JobStore(file, { busyTimeoutMs: 50 })
          return store.db
        },
      }
      const fails: string[] = []
      try {
        for (let s = start; s <= end; s++) {
          const err = await runIdentitySeed(s, store)
          if (err) {
            fails.push(err)
            if (fails.length >= 6) break
          }
        }
      } finally {
        try { store.db.close() } catch {}
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
      expect(fails, `种子 #${start}–#${end} 发现违例:\n${fails.join('\n')}`).toEqual([])
    })
  }
})
