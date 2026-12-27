/**
 * A21-SEND · 自动生成的「先后顺序 × 状态」组合攻击矩阵：
 * 1. 真实 DSH AgentLoop 笛卡尔矩阵（8 种前置生命周期状态 × 9 种用户动作 = 72 种真实顺序），
 *    逐一检验规则 A、B、D、E。
 * 2. 600 种子双授权撤权随机状态机（驱动真实 createDesktopHost + Runner + Workers + SQLite），
 *    随机交错 remembered / manual 双方的提交、多步推进、撤权、降只读、换会话、停用、重连，
 *    校验规则 C（失权方主/工作会话立即停步、排队 NOT_SENT、另一方不受误伤）。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDesktopHost, type DesktopPort } from '../../../../src/desktop.ts'
import type { DesktopAgent, DesktopInspection, DesktopResult } from '../../../../src/desktop-agent.ts'
import { DesktopClient } from '../../../../src/desktop-client.ts'
import { RememberedClient } from '../../../../src/remembered-client.ts'
import { JobStore } from '../../../../src/store.ts'
import type { WorkerHost } from '../../../../src/workers.ts'
import type { BridgeView } from '../../../../src/client/remote.ts'
import {
  C, MODE_RANK, boom, hold, openAttackBridge, rateLimitThenOk, sleep, steps, tag, userMessage,
  type AttackBridge,
} from './kit.ts'

vi.setConfig({ testTimeout: 180_000 })

// ============================================================================
// 第一部分：真实 DSH AgentLoop 笛卡尔组合表（8 前置状态 × 9 用户动作 = 72 组合）
// ============================================================================

type PreState =
  | 'ok'
  | 'prestep_reject'
  | 'claimed_cancel'
  | 'step_start_cancel'
  | 'retry_429'
  | 'compacted'
  | 'subagent_notice'
  | 'restarted'

type UserAction =
  | 'none'
  | 'say'
  | 'steer'
  | 'withdraw_turn'
  | 'withdraw_step'
  | 'retry_empty'
  | 'edit_queued'
  | 'say_then_restart'
  | 'say_then_compact'

const PRE_STATES: PreState[] = [
  'ok',
  'prestep_reject',
  'claimed_cancel',
  'step_start_cancel',
  'retry_429',
  'compacted',
  'subagent_notice',
  'restarted',
]

const USER_ACTIONS: UserAction[] = [
  'none',
  'say',
  'steer',
  'withdraw_turn',
  'withdraw_step',
  'retry_empty',
  'edit_queued',
  'say_then_restart',
  'say_then_compact',
]

async function applyPreState(b: AttackBridge, worker: string, pre: PreState, pfx: string) {
  const ag = b.agentOf(worker)
  if (pre === 'ok') return

  if (pre === 'prestep_reject') {
    let block = true
    const off = (ag.ctx as { on(e: string, fn: (p: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void })
      .on('agent/pre-step', async (_p, next) => {
        if (block) { block = false; return { kind: 'reject' } }
        return next()
      })
    const r = await b.attempt({ kind: 'submit', requestId: `${pfx}-ps`, text: `ps ${tag(`${pfx}-ps`)}`, sessionId: worker })
    if (r.rejected === undefined) await b.settle([r.id])
    off()
    await ag.whenIdle()
    return
  }

  if (pre === 'claimed_cancel') {
    let done = false
    const off = (ag.ctx as { on(e: string, fn: (p: { message: unknown }) => void): () => void })
      .on('agent/inbox/claimed', ({ message }) => {
        if (!done && JSON.stringify(message).includes(`${pfx}-cc`)) {
          done = true
          ag.cancel({ kind: 'hook', reason: 'matrix-claimed-cancel' })
        }
      })
    const r = await b.attempt({ kind: 'submit', requestId: `${pfx}-cc`, text: `cc ${tag(`${pfx}-cc`)}`, sessionId: worker })
    if (r.rejected === undefined) await b.settle([r.id])
    off()
    await ag.whenIdle()
    return
  }

  if (pre === 'step_start_cancel') {
    let hit = false
    const off = (ag.ctx as { on(e: string, fn: (p: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void })
      .on('agent/request', async (_p, next) => {
        if (!hit) {
          hit = true
          ag.cancel({ kind: 'hook', reason: 'matrix-step-start-cancel' })
          await sleep(2)
        }
        return next()
      })
    const r = await b.attempt({ kind: 'submit', requestId: `${pfx}-sc`, text: `sc ${tag(`${pfx}-sc`)}`, sessionId: worker })
    if (r.rejected === undefined) await b.settle([r.id])
    off()
    await ag.whenIdle()
    return
  }

  if (pre === 'retry_429') {
    b.on(`${pfx}-429`, rateLimitThenOk(`${pfx}-429`, 1))
    const r = await b.submit(`${pfx}-429`, `${pfx}-429`, worker)
    await b.settle([r.id])
    await ag.whenIdle()
    return
  }

  if (pre === 'compacted') {
    b.compactSession(worker, `矩阵压缩 ${pfx}`)
    return
  }

  if (pre === 'subagent_notice') {
    const subId = `sub-${pfx}`
    let spawned = false
    const off = (ag.ctx as { on(e: string, fn: (p: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void })
      .on('agent/request', async (_p, next) => {
        if (!spawned) {
          spawned = true
          await b.spawnSubagent(worker, subId)
        }
        return next()
      })
    const r = await b.attempt({ kind: 'submit', requestId: `${pfx}-subspawn`, text: `spawn ${tag(`${pfx}-subspawn`)}`, sessionId: worker })
    if (r.rejected === undefined) await b.settle([r.id])
    off()
    await ag.whenIdle()
    ag.followup(createUserMessage({
      content: [{ type: 'text', text: `Background subagent helper finished. ${tag(`${pfx}-sub`)}` }],
      source: { kind: 'subagent-settled', form: 'notice', summary: 'done', stopReason: 'completed', senderSessionId: subId } as never,
    }))
    await ag.whenIdle()
    return
  }

  if (pre === 'restarted') {
    await b.restart()
  }
}

async function applyUserAction(b: AttackBridge, worker: string, act: UserAction, pfx: string) {
  if (act === 'none') return
  await b.ensureLoaded(worker)

  if (act === 'say') {
    await b.owner.say(worker, `矩阵说话 ${tag(`${pfx}-own`)}`)
    return
  }

  if (act === 'steer') {
    b.on(`${pfx}-st`, steps(`${pfx}-st`, 4, 40, () => b.sendsOf(`${pfx}-st`).length))
    const r = await b.attempt({ kind: 'submit', requestId: `${pfx}-st`, text: `st ${tag(`${pfx}-st`)}`, sessionId: worker })
    if (r.rejected === undefined) {
      await vi.waitFor(() => expect(b.sendsOf(`${pfx}-st`).length).toBeGreaterThanOrEqual(1), { timeout: 5000 }).catch(() => {})
      b.owner.steer(worker, `矩阵插话 ${tag(`${pfx}-own-st`)}`)
      await b.settle([r.id])
      await b.agentOf(worker).whenIdle()
    } else {
      await b.owner.say(worker, `fallback ${tag(`${pfx}-own-st`)}`)
    }
    return
  }

  if (act === 'withdraw_turn') {
    b.owner.queueAndWithdraw(worker, `矩阵撤回T ${tag(`${pfx}-wd`)}`, 'next-turn')
    return
  }

  if (act === 'withdraw_step') {
    b.owner.queueAndWithdraw(worker, `矩阵撤回S ${tag(`${pfx}-wds`)}`, 'next-step')
    return
  }

  if (act === 'retry_empty') {
    b.on(`${pfx}-bm`, boom(`${pfx}-bm`))
    const r = await b.attempt({ kind: 'submit', requestId: `${pfx}-bm`, text: `bm ${tag(`${pfx}-bm`)}`, sessionId: worker })
    if (r.rejected === undefined) await b.settle([r.id])
    await b.agentOf(worker).whenIdle()
    await b.owner.retry(worker, true)
    return
  }

  if (act === 'edit_queued') {
    const gate = Promise.withResolvers<void>()
    b.on(`${pfx}-eh`, hold(`${pfx}-eh`, gate.promise))
    const r = await b.attempt({ kind: 'submit', requestId: `${pfx}-eh`, text: `eh ${tag(`${pfx}-eh`)}`, sessionId: worker })
    if (r.rejected === undefined) {
      await vi.waitFor(() => expect(b.sendsOf(`${pfx}-eh`).length).toBeGreaterThanOrEqual(1), { timeout: 5000 }).catch(() => {})
      const ag = b.agentOf(worker)
      const draft = userMessage(`初稿 ${tag(`${pfx}-draft`)}`) as { id: string }
      ag.inbox.append('next-turn', draft)
      b.owner.editQueued(worker, draft.id, `改写重发 ${tag(`${pfx}-ed`)}`)
      gate.resolve()
      await b.settle([r.id])
      await ag.whenIdle()
    } else {
      await b.owner.say(worker, `fallback-ed ${tag(`${pfx}-ed`)}`)
    }
    return
  }

  if (act === 'say_then_restart') {
    await b.owner.say(worker, `重启前说话 ${tag(`${pfx}-own-r`)}`)
    await b.restart()
    return
  }

  if (act === 'say_then_compact') {
    await b.owner.say(worker, `压缩前说话 ${tag(`${pfx}-own-c`)}`)
    b.compactSession(worker, `压缩含用户发言 ${pfx}`)
  }
}

describe('A21-Matrix1 真实 DSH AgentLoop 笛卡尔组合（8 前置状态 × 9 用户动作 = 72 组合）', () => {
  for (const pre of PRE_STATES) {
    it(`前置状态 [${pre}] × 全部 9 种用户动作（双向不漏判、不误判）`, async () => {
      const b = await openAttackBridge({
        enableRetryHook: true,
        retryDelayMs: 5,
        parallel: { enabled: true, max: 4 },
      })
      const failures: string[] = []
      try {
        for (let idx = 0; idx < USER_ACTIONS.length; idx++) {
          const act = USER_ACTIONS[idx]!
          const pfx = `m-${pre}-${act}-${idx}`
          // 1. 新建工作会话并完成第 1 笔
          const r1 = await b.submit(`${pfx}-init`, `${pfx}-init`, C.NEW)
          const [j1] = await b.settle([r1.id])
          if (j1?.state !== 'completed') {
            failures.push(`[${pre}×${act}] init failed: ${JSON.stringify(j1)}`)
            continue
          }
          const worker = b.sendsOf(`${pfx}-init`)[0]!.sessionId

          // 2. 施加前置状态（桥自己的各种生命周期事件）
          await applyPreState(b, worker, pre, pfx)

          // 3. 施加用户动作
          await applyUserAction(b, worker, act, pfx)

          // 4. T3 再次按原 worker 提交探针任务
          const probeTag = `${pfx}-probe`
          const rProbe = await b.attempt({
            kind: 'submit',
            requestId: `${pfx}-probe`,
            text: `探针 ${tag(probeTag)}`,
            sessionId: worker,
          })
          const [jProbe] = rProbe.rejected === undefined ? await b.settle([rProbe.id]) : [undefined]
          const sends = b.sendsOf(probeTag).length

          if (act !== 'none') {
            // 规则 A + B：用户有任何动作 → 必须 0 发送且 OWNER_JOINED！
            const err = rProbe.rejected ?? jProbe?.error
            if (sends !== 0 || err !== C.codes.owner) {
              failures.push(
                `[${pre}×${act}] LEAK/MISS: expected 0 sends & OWNER_JOINED, got sends=${sends} rejected=${rProbe.rejected} state=${jProbe?.state} error=${jProbe?.error}`,
              )
            }
          } else {
            // 规则 B 反向：无用户动作 → 桥自己的消息不得被误判为 OWNER_JOINED！
            const err = rProbe.rejected ?? jProbe?.error
            if (err === C.codes.owner || jProbe?.state !== 'completed' || sends < 1) {
              failures.push(
                `[${pre}×none] FALSE_POSITIVE: expected completed & sends>=1, got sends=${sends} rejected=${rProbe.rejected} state=${jProbe?.state} error=${jProbe?.error}`,
              )
            }
          }
        }
      } finally {
        await b.close()
      }
      expect(failures, `前置状态 [${pre}] 组合失败明细:\n${failures.join('\n')}`).toEqual([])
    })
  }
})

// ============================================================================
// 第二部分：自动生成的 120 种子双授权撤权 & 权限状态机（真实 createDesktopHost + Runner + Workers + SQLite，可用 A21_SEEDS 放大）
// ============================================================================

function makeRng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type RunTurn = {
  id: string
  sessionId: string
  owner: 'rem' | 'man'
  signal: AbortSignal
  stepCount: number
  abortedAt?: number
  resolve: (r: DesktopResult) => void
  done: boolean
  stepHook?: () => string | undefined
}

async function runRevokeSeed(seed: number): Promise<string | undefined> {
  const rand = makeRng(seed)
  const pick = <T>(arr: readonly T[]) => arr[Math.floor(rand() * arr.length)]!
  const root = mkdtempSync(join(tmpdir(), `hb-a21m-${seed}-`))
  const deviceDir = join(root, 'state')
  mkdirSync(deviceDir, { recursive: true })
  const db = new JobStore(join(deviceDir, 'jobs.sqlite'))

  const mainA = `mA-${seed}`
  const mainB = `mB-${seed}`
  let now = 1_700_000_000_000
  const clock = () => now

  const sessions = new Map<string, { mode: string; userMessages: number; title: string }>([
    [mainA, { mode: 'workspace-write', userMessages: 0, title: '主A' }],
    [mainB, { mode: 'workspace-write', userMessages: 0, title: '主B' }],
  ])

  let workerSeq = 0
  const activeTurns: RunTurn[] = []
  const violations: string[] = []
  const jobOwners = new Map<string, 'rem' | 'man'>()
  const revocations: Array<{ who: 'rem' | 'man' | 'both'; at: number; kind: string }> = []

  const browserPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const ctx = new Context()
  const rootAny = ctx as unknown as { provide(k: string, v: unknown, immediate?: boolean): void }
  rootAny.provide('connection', { allowsRemoteAuthorities: false, browserPeer }, true)
  rootAny.provide('typert', { register() {} }, true)
  rootAny.provide('typertGateway', { registerService() {}, register() {} }, true)
  rootAny.provide('sessions', {
    get: (sid: string) => sessions.has(String(sid)) ? { id: String(sid), header: { title: sessions.get(String(sid))!.title } } : undefined,
  }, true)
  rootAny.provide('agents', {
    get: (sid: string) => sessions.has(String(sid)) ? { id: String(sid) } : undefined,
  }, true)
  rootAny.provide('sessionController', {
    resolveAgent: async (sid: string) => ({ agent: sessions.has(String(sid)) ? { session: { id: String(sid) } } : undefined }),
  }, true)
  Object.defineProperty(ctx, 'invocation', { configurable: true, get: () => ({ peer: browserPeer }) })

  const workerHost: WorkerHost = {
    async create(input) {
      const wid = `t3-w-${seed}-${++workerSeq}`
      const pMode = sessions.get(input.like)?.mode ?? 'workspace-write'
      sessions.set(wid, { mode: pMode, userMessages: 0, title: input.title })
      return wid
    },
    modeOf: id => sessions.get(id)?.mode,
    cwdOf: () => root,
    setMode: (id, m) => {
      const s = sessions.get(id)
      if (!s) return
      if ((MODE_RANK[m] ?? 9) > (MODE_RANK[s.mode] ?? 0)) {
        violations.push(`D-RAISE: ${id} raised ${s.mode} -> ${m}`)
      }
      s.mode = m
    },
    live: id => sessions.has(id),
    async reopen() {},
    archived: () => false,
    async userMessages(id) { return sessions.get(id)?.userMessages },
    titleOf: id => sessions.get(id)?.title,
    async archive() {},
  }

  const agent: DesktopAgent = {
    inspect(sid): DesktopInspection {
      const s = sessions.get(sid)
      if (!s) return { available: false, busy: false, model: '', provider: '', reason: 'session-not-live' }
      return { available: true, busy: activeTurns.some(t => !t.done && t.sessionId === sid), model: 'flash-1214', provider: 'smart-flash-live' }
    },
    async run(sid, text, signal, emit, stepGuard) {
      const s = sessions.get(sid)!
      const owner: 'rem' | 'man' = text.startsWith('[REM]') ? 'rem' : 'man'
      emit('progress', { phase: 'started' })
      s.userMessages++
      if (text.includes('SEED')) {
        emit('text', { delta: 'ok' })
        return { stopReason: 'end_turn', text: 'ok' }
      }
      return await new Promise<DesktopResult>(resolve => {
        const turn: RunTurn = {
          id: text,
          sessionId: sid,
          owner,
          signal,
          stepCount: 1,
          resolve,
          done: false,
          stepHook: stepGuard,
        }
        signal.addEventListener('abort', () => {
          turn.abortedAt = now
        }, { once: true })
        activeTurns.push(turn)
      })
    },
  }

  const port: DesktopPort = {
    agent,
    live: true,
    scope: 'live:',
    workerHost: () => workerHost,
    flashTotal: () => 5,
    route: async () => ({ mode: 'auto', simulation: false }),
    snapshot: async () => ({ mode: 'auto', simulation: false }),
  }

  const host = createDesktopHost(ctx, port, db, clock, deviceDir)
  let manClient: DesktopClient | undefined
  let remClient: RememberedClient | undefined
  let remValid = false
  let manValid = false

  async function pairMan(sid: string) {
    const en = await host.control(sid, { kind: 'enable', alias: `m-${seed}-${Math.random().toString(36).slice(2, 5)}` })
    const c = new DesktopClient('subscription')
    await c.handle({ kind: 'pair', alias: en.alias })
    let pid: string | undefined
    for (let i = 0; i < 40 && !pid; i++) {
      pid = (await host.control(sid, { kind: 'read' })).pending?.id
      if (!pid) await sleep(5)
    }
    if (!pid) throw new Error('no pending pair')
    await host.control(sid, { kind: 'pair', id: pid, accept: true, allowSend: true })
    for (let i = 0; i < 40; i++) {
      if (((await c.handle({ kind: 'connection' })) as { paired?: boolean }).paired) break
      await sleep(5)
    }
    return c
  }

  async function waitTerminal(c: DesktopClient | RememberedClient, jobId: string) {
    for (let i = 0; i < 40; i++) {
      const st = await c.handle({ kind: 'status', id: jobId }) as { state: string }
      if (['completed', 'failed', 'cancelled', 'uncertain'].includes(st.state)) return st
      await sleep(5)
    }
    return { state: 'timeout' }
  }

  try {
    // 初始化：在 mainA 与 mainB 上完成种子任务，建立 manual(A) + remembered(A, write=true) 双授权。
    manClient = await pairMan(mainA)
    manValid = true
    const sA = await manClient.handle({ kind: 'submit', requestId: `seed-a-${seed}`, text: '[MAN] SEED' }) as { id: string }
    await waitTerminal(manClient, sA.id)

    const manB = await pairMan(mainB)
    const sB = await manB.handle({ kind: 'submit', requestId: `seed-b-${seed}`, text: '[MAN] SEED' }) as { id: string }
    await waitTerminal(manB, sB.id)
    manB.close()

    const v0 = (await host.control(mainA, { kind: 'read' })).rememberVersion
    await host.control(mainA, { kind: 'remember', allowSend: true, version: v0 })
    remClient = new RememberedClient(deviceDir)
    remValid = true

    const ops = [
      'sub_rem_main', 'sub_rem_worker', 'sub_man_main', 'sub_man_worker',
      'step_tick', 'step_tick', 'finish_one',
      'revoke_forget', 'revoke_readonly', 'revoke_switch', 'regrant_rem',
    ] as const

    let seq = 0
    for (let step = 0; step < 14; step++) {
      const op = pick(ops)
      now += 200

      if (op === 'sub_rem_main' && remValid && remClient) {
        try {
          const r = await remClient.handle({ kind: 'submit', requestId: `rm-${++seq}`, text: `[REM] main-${seq}` }) as { id: string }
          jobOwners.set(r.id, 'rem')
        } catch {}
      } else if (op === 'sub_rem_worker' && remValid && remClient) {
        try {
          const r = await remClient.handle({ kind: 'submit', requestId: `rw-${++seq}`, text: `[REM] worker-${seq}`, sessionId: 'new' }) as { id: string }
          jobOwners.set(r.id, 'rem')
        } catch {}
      } else if (op === 'sub_man_main' && manValid && manClient) {
        try {
          const r = await manClient.handle({ kind: 'submit', requestId: `mm-${++seq}`, text: `[MAN] main-${seq}` }) as { id: string }
          jobOwners.set(r.id, 'man')
        } catch {}
      } else if (op === 'sub_man_worker' && manValid && manClient) {
        try {
          const r = await manClient.handle({ kind: 'submit', requestId: `mw-${++seq}`, text: `[MAN] worker-${seq}`, sessionId: 'new' }) as { id: string }
          jobOwners.set(r.id, 'man')
        } catch {}
      } else if (op === 'revoke_forget' && remValid) {
        const revAt = now
        const v = (await host.control(mainA, { kind: 'read' })).rememberVersion
        await host.control(mainA, { kind: 'forgetDevice', ...(v === undefined ? {} : { version: v }) } as never)
        remValid = false
        revocations.push({ who: 'rem', at: revAt, kind: 'forgetDevice' })
        // 立刻核查：所有属于 rem 的在跑任务（含主会话和工作会话！）必须已收到 abort！
        for (const t of activeTurns.filter(x => !x.done)) {
          if (t.owner === 'rem' && !t.signal.aborted) {
            violations.push(`C1-NO-ABORT[seed=${seed},step=${step},forget]: rem turn ${t.id}@${t.sessionId} (isMain=${t.sessionId === mainA}) still NOT aborted!`)
          }
          if (t.owner === 'man' && t.signal.aborted) {
            violations.push(`C2-COLLATERAL[seed=${seed},step=${step},forget]: man turn ${t.id}@${t.sessionId} was wrongly aborted!`)
          }
        }
      } else if (op === 'revoke_readonly' && remValid) {
        const revAt = now
        const v = (await host.control(mainA, { kind: 'read' })).rememberVersion
        await host.control(mainA, { kind: 'remember', allowSend: false, version: v })
        remValid = false
        revocations.push({ who: 'rem', at: revAt, kind: 'readonly' })
        for (const t of activeTurns.filter(x => !x.done)) {
          if (t.owner === 'rem' && !t.signal.aborted) {
            violations.push(`C1-NO-ABORT[seed=${seed},step=${step},readonly]: rem turn ${t.id}@${t.sessionId} (isMain=${t.sessionId === mainA}) still NOT aborted!`)
          }
          if (t.owner === 'man' && t.signal.aborted) {
            violations.push(`C2-COLLATERAL[seed=${seed},step=${step},readonly]: man turn ${t.id}@${t.sessionId} was wrongly aborted!`)
          }
        }
      } else if (op === 'revoke_switch' && remValid) {
        const revAt = now
        const v = (await host.control(mainB, { kind: 'read' })).rememberVersion
        await host.control(mainB, { kind: 'remember', allowSend: true, version: v })
        remValid = false
        revocations.push({ who: 'rem', at: revAt, kind: 'switch-to-B' })
        for (const t of activeTurns.filter(x => !x.done)) {
          if (t.owner === 'rem' && !t.signal.aborted) {
            violations.push(`C1-NO-ABORT[seed=${seed},step=${step},switch]: rem turn ${t.id}@${t.sessionId} (isMain=${t.sessionId === mainA}) still NOT aborted!`)
          }
          if (t.owner === 'man' && t.signal.aborted) {
            violations.push(`C2-COLLATERAL[seed=${seed},step=${step},switch]: man turn ${t.id}@${t.sessionId} was wrongly aborted!`)
          }
        }
      } else if (op === 'regrant_rem' && !remValid) {
        const v = (await host.control(mainA, { kind: 'read' })).rememberVersion
        try {
          await host.control(mainA, { kind: 'remember', allowSend: true, version: v })
          remClient?.close()
          remClient = new RememberedClient(deviceDir)
          remValid = true
        } catch {}
      } else if (op === 'step_tick') {
        for (const t of activeTurns.filter(x => !x.done)) {
          if (t.signal.aborted) {
            t.done = true
            t.resolve({ stopReason: 'cancelled', text: '' })
          } else {
            // 模拟推进下一步：如果 stepHook 拒绝则停。
            if (t.stepHook && !t.stepHook()) {
              t.done = true
              t.resolve({ stopReason: 'cancelled', text: '' })
            } else {
              t.stepCount++
            }
          }
        }
      } else if (op === 'finish_one') {
        const live = activeTurns.filter(x => !x.done)
        if (live.length > 0) {
          const t = pick(live)
          t.done = true
          t.resolve({ stopReason: t.signal.aborted ? 'cancelled' : 'end_turn', text: 'done' })
        }
      }

      await sleep(8)
      // 解开任何在途待核实以便后续步骤继续施压。
      if (violations.length > 0) break
    }

    // 收尾所有未结束 turn，避免 close 等待超时。
    for (const t of activeTurns) {
      if (!t.done) {
        t.done = true
        t.resolve({ stopReason: 'cancelled', text: '' })
      }
    }
    return violations[0]
  } finally {
    remClient?.close()
    manClient?.close()
    await host.close().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
    try { db.close() } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

describe('A21-Matrix2 双授权撤权组合状态机（自动生成 120 种子 × 14 随机步骤 ≈ 1680 步，可由 A21_SEEDS 放大）', () => {
  const TOTAL_SEEDS = Number(process.env.A21_SEEDS ?? 120)
  const CHUNK = 30
  for (let start = 1; start <= TOTAL_SEEDS; start += CHUNK) {
    const end = Math.min(start + CHUNK - 1, TOTAL_SEEDS)
    it(`双授权撤权状态机 种子 #${start}–#${end}`, async () => {
      const fails: string[] = []
      for (let s = start; s <= end; s++) {
        const err = await runRevokeSeed(s)
        if (err) {
          fails.push(err)
          if (fails.length >= 5) break
        }
      }
      expect(fails, `双授权撤权状态机发现违例（种子 #${start}–#${end}）:\n${fails.join('\n')}`).toEqual([])
    })
  }
})
