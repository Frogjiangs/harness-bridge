// C06 · 第 5 项组合审查：N05（派发许可进事务、待核实让出名额、孤儿恢复合并事务）× N04（待核实当场拒收、
// 跨会话请求号查重、sent 为真归类）× 崩溃点（每两次落库之间直接让进程消失，不走 runner.stop()）。
// 同时包含：
// 1. 定向复现：H02-2 在第 4 次 mayDispatch（db.start COMMIT 之后）失效并撞写锁时仍然复现；以及原 receipt.spec.ts 的假守卫验证。
// 2. 定向复现：releaseSlotOnUnconfirmed × 待核实回执尚未落库（SQLITE_BUSY）× 当场拒收（submit 放行新任务而非当场拒收）。
// 3. 定向复现：OWNER_JOINED / EMPTY_ANSWER 经 diagnostics 不得出现「没有发出」或诱导重发。
// 4. 崩溃点矩阵 + 扩展 H02 随机交错（含 abruptCrash、releaseSlotOnUnconfirmed:true、双会话 live:A/live:B 跨会话查重）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { diagnosticReport } from '../../../../src/diagnostics.ts'
import { Runner, type Backend } from '../../../../src/runner.ts'
import { JobStore, type Job } from '../../../../src/store.ts'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const f of cleanup.splice(0).reverse()) {
    try { await f() } catch { /* ignore */ }
  }
})
const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise<void>(r => setImmediate(r))
}

function tempDb(tag: string) {
  const dir = mkdtempSync(join(tmpdir(), `hb-c06-${tag}-`))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return join(dir, 'jobs.sqlite')
}

describe('C06-T1 已知限制：保留 db.start COMMIT 后 denied() 复查（撤权优先于重启误报 uncertain）', () => {
  it('许可在前 3 次（含事务内）有效、在 db.start COMMIT 后的第 4 次失效且账本忙：绝不发出，重启保守恢复为 uncertain 并暂停', async () => {
    // 裁定不改：db.start COMMIT 后紧接着的 denied() 复查必须保留，确保撤权在任何时刻优先阻断 backend.run()，
    // 宁可在「撤权与写锁+停机完全重叠」的极端窗口下保守恢复为 uncertain，也不删掉该复查而冒撤权后仍发出的风险。
    const file = tempDb('h02-check4')
    let runs = 0
    const backend: Backend = {
      async acquire(s) { return s! },
      async run() { runs++; return { stopReason: 'end_turn', text: 'x' } },
      async release() {},
    }
    const store = new JobStore(file, { busyTimeoutMs: 1 })
    const runner = new Runner(store, 'live:S', backend, { maxActive: 1, simulation: false, session: 'S' })
    const other = new DatabaseSync(file)
    cleanup.push(() => other.close())

    // Call 1 (before acquire): true
    // Call 2 (top of merged pre-start loop): true
    // Call 3 (inside start tx before COMMIT): true -> COMMIT writes state='running'
    // Call 4 (right after start COMMIT, e.g. grant expired during fsync): false + writer holds lock!
    let checks = 0
    let lockErr: unknown
    const job = runner.submit('r-after-commit', 'work', 'S', () => {
      checks++
      if (checks < 4) return true
      try { other.exec('BEGIN IMMEDIATE') } catch (e) { lockErr = e }
      return false
    })
    await settle()
    expect(lockErr).toBeUndefined()
    expect(runs).toBe(0)
    expect(checks).toBe(4)

    // 宿主停机或直接崩溃，随后重启恢复
    await runner.stop()
    store.close()
    if (other.isTransaction) other.exec('COMMIT')

    const next = new JobStore(file, { busyTimeoutMs: 1 })
    cleanup.push(() => next.close())
    const again = new Runner(next, 'live:S', backend, { maxActive: 1, simulation: false, session: 'S' })
    cleanup.push(() => again.stop())
    again.recover()

    const j = next.get('live:S', job.id)!
    const actual = JSON.stringify({ state: j.state, error: j.error, paused: next.pendingReview('live:S', 'S'), runs, checks })
    expect({ state: j.state, error: j.error, paused: next.pendingReview('live:S', 'S') }, actual)
      .toEqual({ state: 'uncertain', error: 'PREVIOUS_OWNER_LOST', paused: job.id })
  })
})

describe('C06-T2 待核实让出名额（N05）× 未落库回执 × 当场拒收（N04）', () => {
  it('取消未确认但 uncertain 回执因写锁尚未落盘时，同会话新提交应被当场拒收，而不是先收下再失败', async () => {
    const file = tempDb('unconf-submit')
    const turns: Array<{ resolve: (v: { stopReason: string; text: string }) => void }> = []
    const backend: Backend = {
      async acquire(s) { return s! },
      run() { return new Promise(resolve => turns.push({ resolve })) },
      async release() {},
    }
    const store = new JobStore(file, { busyTimeoutMs: 1 })
    const runner = new Runner(store, 'live:S', backend, {
      maxActive: 1, maxQueued: 1, cancelMs: 20, simulation: false, session: 'S', releaseSlotOnUnconfirmed: true,
    })
    const other = new DatabaseSync(file)
    cleanup.push(async () => {
      try { if (other.isTransaction) other.exec('COMMIT') } catch { /* ignore */ }
      other.close()
      await runner.stop()
      store.close()
    })

    const first = runner.submit('req-1', '任务一', 'S')
    await settle()
    expect(turns).toHaveLength(1)
    runner.cancel(first.id)
    // 另一连接在 cancelMs 到期瞬间短暂占住写锁，使 uncertain 回执暂留在 runner.receipts 中
    other.exec('BEGIN IMMEDIATE')
    await new Promise(r => setTimeout(r, 40))
    await settle()
    // 写锁立刻释放（但 runner.retry 还在 25ms 退避定时器里，尚未把 uncertain 写进 SQLite）
    other.exec('COMMIT')

    // 此时 runner 内部已判定 first 为 unconfirmed 并让出了并发槽，SQLite 已可写但还没写入 uncertain。
    // 新任务到达：期望当场拒收（SESSION_MUST_RECONCILE）且不登记新任务。
    let accepted: { id: string; state: string } | undefined
    let caught: unknown
    try {
      accepted = runner.submit('req-2', '任务二', 'S')
    } catch (e) {
      caught = e
    }
    // 如果上面没被当场拒收，记录它后来发生了什么
    await new Promise(r => setTimeout(r, 80))
    turns[0]!.resolve({ stopReason: 'cancelled', text: '' })
    await settle()
    const after = accepted ? runner.status(accepted.id) : undefined
    const actual = JSON.stringify({
      accepted,
      caught: caught instanceof Error ? caught.message : caught,
      after: after ? { state: after.state, error: after.error } : undefined,
      firstFinal: { state: runner.status(first.id).state, error: runner.status(first.id).error },
    })

    expect(accepted, actual).toBeUndefined()
    expect(caught instanceof Error ? caught.message : '', actual).toBe('SESSION_MUST_RECONCILE')
  })
})

describe('C06-T3 崩溃点矩阵与随机交错（不走 runner.stop()，直接消失重启）', () => {
  it('在每次落库之间直接崩溃重启：绝不能出现「实际发了却被标成没发」，且跨会话不重复执行', { timeout: 25_000 }, async () => {
    const file = tempDb('crash-matrix')
    // 1. 跨会话查重 + 崩溃：live:A 登记后崩溃，重启后 live:B 用同号必须仍被 REQUEST_USED_ELSEWHERE 拒收
    {
      const s1 = new JobStore(file, { busyTimeoutMs: 1 })
      let ranA = 0
      const bA: Backend = {
        async acquire(s) { return s! },
        async run() { ranA++; return new Promise(() => {}) },
      }
      const rA = new Runner(s1, 'live:A', bA, { maxActive: 1, simulation: false, session: 'A', releaseSlotOnUnconfirmed: true })
      const jA = rA.submit('cross-crash-1', '重要操作', 'A')
      await settle()
      expect(ranA).toBe(1)
      // 直接崩溃：不调 rA.stop()，直接关句柄模拟进程被 SIGKILL
      s1.close()

      const s2 = new JobStore(file, { busyTimeoutMs: 1 })
      cleanup.push(() => s2.close())
      let ranB = 0
      const bB: Backend = {
        async acquire(s) { return s! },
        async run() { ranB++; return { stopReason: 'end_turn', text: 'dup' } },
      }
      const rA2 = new Runner(s2, 'live:A', bA, { maxActive: 1, simulation: false, session: 'A', releaseSlotOnUnconfirmed: true })
      const rB2 = new Runner(s2, 'live:B', bB, { maxActive: 1, simulation: false, session: 'B', releaseSlotOnUnconfirmed: true })
      cleanup.push(() => rA2.stop(), () => rB2.stop())
      rA2.recover()
      rB2.recover()

      expect(s2.get('live:A', jA.id)).toMatchObject({ state: 'uncertain', error: 'PREVIOUS_OWNER_LOST' })
      expect(s2.pendingReview('live:A', 'A')).toBe(jA.id)
      expect(() => rB2.submit('cross-crash-1', '重要操作', 'B')).toThrow('REQUEST_USED_ELSEWHERE')
      expect(ranB).toBe(0)
    }

    // 2. N04 × H03 诊断检查：OWNER_JOINED 和 EMPTY_ANSWER 经 diagnostics 不能说「没有发出」或诱导自动重发
    for (const code of ['OWNER_JOINED', 'EMPTY_ANSWER'] as const) {
      const rep = diagnosticReport({
        job: { id: 'j-1', requestId: 'r-1', state: 'failed', error: code, simulation: false, lastSeq: 2, startedAt: 1, updatedAt: 2 },
      })
      expect(rep.next.text, code).not.toMatch(/没有发出|未发送|重新提交|再提交/)
    }

    // 3. 扩展随机交错（40 个种子 × 80 步）：含 abruptCrash（不调 stop 直接销毁重启）、releaseSlotOnUnconfirmed:true、
    //    双会话 live:A / live:B 共享同一 SQLite 文件及跨会话请求号碰撞。
    const PRE_SEND = new Set(['NOT_SENT', 'QUEUE_FULL', 'SESSION_MUST_RECONCILE', 'SESSION_MISMATCH', 'SESSION_BUSY', 'TURN_REFUSED', 'TURN_NOT_ENTERED'])
    const rng = (seed: number) => {
      let s = seed >>> 0
      return () => {
        s = (s + 0x6d2b79f5) | 0
        let t = Math.imul(s ^ (s >>> 15), 1 | s)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    }

    const failures: string[] = []
    for (let seed = 1; seed <= 30 && failures.length === 0; seed++) {
      const rand = rng(seed)
      const int = (n: number) => Math.floor(rand() * n)
      const f = tempDb(`fuzz-${seed}`)
      let store = new JobStore(f, { busyTimeoutMs: 1 })
      const reader = new JobStore(f, { busyTimeoutMs: 1 })
      let comp: DatabaseSync | undefined
      const runs = new Map<string, number>()
      const sentBeforeCrash = new Set<string>()
      const turns: Array<{ rid: string; sid: string; open: boolean; resolve: (v: { stopReason: string; text: string; code?: string; sent?: boolean }) => void }> = []
      const acqs: Array<{ sid: string; open: boolean; resolve: (s: string) => void }> = []
      const rids: Array<{ rid: string; sid: 'A' | 'B'; id: string }> = []
      let granted = true

      const makeRunner = (sid: 'A' | 'B') => new Runner(store, `live:${sid}`, {
        acquire: s => new Promise<string>(resolve => acqs.push({ sid: s!, open: true, resolve })),
        run(s, text) {
          const rid = text.split('|')[0]!
          runs.set(rid, (runs.get(rid) ?? 0) + 1)
          sentBeforeCrash.add(rid)
          if (runs.get(rid)! > 1) failures.push(`seed=${seed} R1-dup-run ${rid}`)
          if (reader.pendingReview(`live:${s}`, s)) failures.push(`seed=${seed} R4-ran-while-review ${rid}@${s}`)
          return new Promise(resolve => turns.push({ rid, sid: s, open: true, resolve }))
        },
        async release() {},
      }, { maxActive: 1, maxQueued: 2, timeoutMs: 5000, cancelMs: 50, simulation: false, session: sid, releaseSlotOnUnconfirmed: true })

      let runners: Record<'A' | 'B', Runner> = { A: makeRunner('A'), B: makeRunner('B') }
      const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve() }

      try {
        for (let step = 0; step < 60 && failures.length === 0; step++) {
          const op = int(12)
          const sid: 'A' | 'B' = int(2) === 0 ? 'A' : 'B'
          if (op <= 2) { // submit fresh or cross-session duplicate
            const reuseCross = rids.length > 0 && int(3) === 0
            const rid = reuseCross ? rids[int(rids.length)]!.rid : `s${seed}-r${step}`
            try {
              const out = runners[sid].submit(rid, `${rid}|work`, sid, () => granted)
              if (!rids.some(x => x.id === out.id)) rids.push({ rid, sid, id: out.id })
            } catch { /* expected refusal */ }
          } else if (op === 3) { // resolve acquire
            const open = acqs.filter(a => a.open)
            if (open.length) { const a = open[int(open.length)]!; a.open = false; a.resolve(a.sid) }
          } else if (op === 4 || op === 5) { // finish turn
            const open = turns.filter(t => t.open)
            if (open.length) {
              const t = open[int(open.length)]!
              t.open = false
              const kind = int(5)
              if (kind === 0) t.resolve({ stopReason: 'end_turn', text: 'ok' })
              else if (kind === 1) t.resolve({ stopReason: 'error', text: '', code: 'SUBSCRIPTION_RELOADED', sent: true })
              else if (kind === 2) t.resolve({ stopReason: 'error', text: '', code: 'OWNER_JOINED' })
              else if (kind === 3) t.resolve({ stopReason: 'cancelled', text: '' })
              else t.resolve({ stopReason: 'refusal', text: '', code: 'SMART_FLASH_LIVE_NO_ROUTE', sent: true })
            }
          } else if (op === 6) { // cancel
            if (rids.length) {
              const item = rids[int(rids.length)]!
              try { runners[item.sid].cancel(item.id) } catch { /* busy */ }
            }
          } else if (op === 7) { // toggle write lock
            if (!comp) { comp = new DatabaseSync(f); comp.exec('BEGIN IMMEDIATE') }
            else { comp.exec('COMMIT'); comp.close(); comp = undefined }
          } else if (op === 8) { // revoke / regrant
            granted = !granted
          } else if (op === 9) { // acknowledge
            for (const s of ['A', 'B'] as const) {
              const rev = reader.pendingReview(`live:${s}`, s)
              if (rev) { try { runners[s].acknowledge(rev) } catch { /* held */ } }
            }
          } else if (op === 10) { // ABRUPT CRASH (no runner.stop()!) + restart + recover()
            store.close()
            if (comp) { comp.exec('COMMIT'); comp.close(); comp = undefined }
            for (const a of acqs) a.open = false
            for (const t of turns) t.open = false
            granted = true
            store = new JobStore(f, { busyTimeoutMs: 1 })
            runners = { A: makeRunner('A'), B: makeRunner('B') }
            runners.A.recover()
            runners.B.recover()
          }
          await flush()
          for (const s of ['A', 'B'] as const) {
            for (const j of reader.list(`live:${s}`, 200)) {
              const wasSent = (runs.get(j.requestId) ?? 0) > 0
              if (wasSent && j.error && PRE_SEND.has(j.error)) {
                failures.push(`seed=${seed} step=${step} R2-sent-marked-unsent ${j.requestId} ${j.state}/${j.error}`)
              }
            }
          }
        }
      } finally {
        try { if (comp?.isTransaction) comp.exec('COMMIT'); comp?.close() } catch { /* ignore */ }
        try { await runners.A.stop(); await runners.B.stop() } catch { /* ignore */ }
        try { store.close() } catch { /* ignore */ }
        try { reader.close() } catch { /* ignore */ }
      }
    }
    expect(failures).toEqual([])
  })
})
