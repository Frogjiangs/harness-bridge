/**
 * 0.2.26 · 真实 DSH 预设（standard / ptc / cordis / chat）自动注入的上下文 user/message
 * 不得被误判为「用户接手（OWNER_JOINED）」或「会话忙（SESSION_BUSY）」，同时严守全部防越权底线。
 *
 * 复现现场：
 * 1. ttl.mjs：sessionId:"new" 完成第 1 轮（0 工具、0 人工、无重启）→ 第 2 轮立刻 OWNER_JOINED。
 *    根因：真实 DSH 预设在首步 agent/pre-step 自动写入 time-context、agent-instructions、skill-catalog
 *    （chat 预设写 latest-reminder；运行中还有 repeat-tool-reminder、tool-jobs、tmux-context），
 *    均以 user/message 落入会话日志，此前不在 SYSTEM_SOURCES 中。
 * 2. next.md #37：任务取消/步骤被拒 + 重启后续派 → OWNER_JOINED / SESSION_BUSY。
 *    根因：dsh-agent-instructions 的 syncInbox 在步骤被拒或文件触碰时会把 agent-instructions 写入
 *    agent/inbox/spliced 并留在 inbox.nextStep，此前既不在 SYSTEM_SOURCES 也不在 PASSIVE_NEXT_STEP_SOURCES。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { dshWorkerHost } from '../../../src/workers.ts'
import { C, openAttackBridge, sleep, tag, writeToolSteps, type AttackBridge } from '../audit/a21-send/kit.ts'

vi.setConfig({ testTimeout: 60_000 })

const open: AttackBridge[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map(b => b.close()))
})

async function bridge(opts: Parameters<typeof openAttackBridge>[0] = {}) {
  const b = await openAttackBridge(opts)
  open.push(b)
  return b
}

/**
 * 模拟真实 DSH 0.3.0-rc.3 standard/ptc 预设在 agent/pre-step 自动注入的 user/message：
 * - @deepseek-ai/dsh-agent-instructions（kind: 'agent-instructions', form: 'instructions'）
 * - @deepseek-ai/dsh-tool-skill（kind: 'skill-catalog', form: 'catalog'）
 * - @deepseek-ai/dsh-time-context（kind: 'time-context', form: 'snapshot'）
 */
function mountRealPresetHooks(b: AttackBridge) {
  const injected = new Set<string>()
  const ctx = b.host.ctx as unknown as {
    on(
      event: string,
      listener: (
        payload: { agent: { id: unknown; inbox: { nextStep: unknown[]; prepend(t: string, m: unknown): void } }; step: number; messages: unknown[] },
        next: () => Promise<{ kind: string; messages?: unknown[] }>,
      ) => Promise<{ kind: string; messages?: unknown[] }>,
      prepend?: boolean,
    ): () => void
  }
  return ctx.on('agent/pre-step', async ({ agent, step }, next) => {
    const decision = await next()
    const sid = String(agent.id)
    if (decision.kind === 'reject') {
      // 模拟 dsh-agent-instructions/lib/index.js:1953-1954：步骤被拒时 syncInbox 写入 passive nextStep
      if (!agent.inbox.nextStep.some(m => (m as { source?: { kind?: unknown } })?.source?.kind === 'agent-instructions')) {
        agent.inbox.prepend('next-step', createUserMessage({
          content: [{ type: 'text', text: '<system-reminder>AGENTS.md instructions</system-reminder>' }],
          source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] } as never,
        }))
      }
      return decision
    }
    if (step !== 1 || injected.has(sid)) return decision
    injected.add(sid)
    const extras = [
      createUserMessage({
        content: [{ type: 'text', text: '<system-reminder>AGENTS.md instructions</system-reminder>' }],
        source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] } as never,
      }),
      createUserMessage({
        content: [{ type: 'text', text: '<system-reminder><available_skills/></system-reminder>' }],
        source: { kind: 'skill-catalog', form: 'catalog', entries: [] } as never,
      }),
      createUserMessage({
        content: [{ type: 'text', text: '<system-reminder>Current time: 2026-12-17</system-reminder>' }],
        source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text: 'Current time' }] } as never,
      }),
    ]
    return { ...decision, messages: [...(decision.messages ?? []), ...extras] }
  })
}

async function openWorker(b: AttackBridge, prefix: string) {
  const r1 = await b.submit(`${prefix}-init`, `${prefix}-init`, C.NEW)
  const [j1] = await b.settle([r1.id])
  expect(j1?.state).toBe('completed')
  expect(j1?.sessionId).toBeDefined()
  return j1!.sessionId!
}

describe('真实 DSH 预设系统消息不得误报 OWNER_JOINED', () => {
  it('复现 ttl.mjs：挂上真实 standard/ptc 预设 pre-step 钩子后，第 1 轮 completed → 续派第 2 轮正常完成，绝不 OWNER_JOINED', async () => {
    const b = await bridge()
    const off = mountRealPresetHooks(b)
    try {
      const r1 = await b.submit('ttl-1', 'ttl-fill', C.NEW)
      const [j1] = await b.settle([r1.id])
      expect(j1?.state).toBe('completed')
      const worker = j1!.sessionId!
      const sendsAfterTurn1 = b.sends.filter(s => s.sessionId === worker).length
      expect(sendsAfterTurn1).toBeGreaterThanOrEqual(1)

      // 确认第 1 轮确实把 3 类 DSH 预设系统 user/message 落进了会话历史。
      const evs = await b.agentOf(worker).session.readEvents()
      const kinds = evs
        .filter(e => e.type === 'user/message')
        .map(e => (e.data as { source?: { kind?: string } })?.source?.kind)
      expect(kinds).toContain('agent-instructions')
      expect(kinds).toContain('skill-catalog')
      expect(kinds).toContain('time-context')

      // 第 2 轮向同一 sessionId 续派：不得报 OWNER_JOINED，必须正常发出并 completed！
      const r2 = await b.attempt({ kind: 'submit', requestId: 'ttl-2', text: `再回复一次 ok ${tag('ttl-probe')}`, sessionId: worker })
      expect(r2.rejected, `预设系统消息被误判为 ${r2.rejected}`).toBeUndefined()
      const [j2] = await b.settle([r2.id])
      expect(j2?.state).toBe('completed')
      expect(b.sends.filter(s => s.sessionId === worker).length).toBeGreaterThan(sendsAfterTurn1)
    } finally {
      off()
    }
  })

  it('所有 DSH 运行期与预设自动注入来源（含 latest-reminder / repeat-tool-reminder / tool-jobs / tmux-context）均不误判', async () => {
    const b = await bridge()
    const worker = await openWorker(b, 'all-sys')
    const ag = b.agentOf(worker)
    const systemKinds = [
      'agent-instructions',
      'time-context',
      'skill-catalog',
      'latest-reminder',
      'repeat-tool-reminder',
      'tool-jobs',
      'tmux-context',
    ]
    for (const kind of systemKinds) {
      ag.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `<system-reminder>${kind}</system-reminder>` }],
        source: { kind } as never,
      }), { surfaceOp: 'append' })
    }

    const r2 = await b.attempt({ kind: 'submit', requestId: 'all-sys-2', text: `续派 ${tag('all-sys-ok')}`, sessionId: worker })
    expect(r2.rejected, `DSH 系统来源被误判为 ${r2.rejected}`).toBeUndefined()
    const [j2] = await b.settle([r2.id])
    expect(j2?.state).toBe('completed')
    expect(b.sendsOf('all-sys-ok').length).toBeGreaterThanOrEqual(1)
  })

  it('复现 #37：步骤被拒/取消后 dsh-agent-instructions 把被动指令留在 inbox.nextStep + 重启 → 续派不报 OWNER_JOINED 也不卡 SESSION_BUSY', async () => {
    const b = await bridge({ workspaceRegistry: true })
    const offPreset = mountRealPresetHooks(b)
    try {
      // 模拟首笔工作会话任务在 pre-step 被取消/拒绝，dsh-agent-instructions 的 syncInbox 将 agent-instructions 留在 inbox.nextStep。
      let rejectOnce = true
      const ctx = b.host.ctx as unknown as {
        on(e: string, fn: (p: { agent?: { id?: unknown } }, next: () => Promise<unknown>) => Promise<unknown>): () => void
      }
      const offReject = ctx.on('agent/pre-step', async (p, next) => {
        if (rejectOnce && String(p.agent?.id ?? '') !== b.main) {
          rejectOnce = false
          return { kind: 'reject' }
        }
        return next()
      })

      const rCancel = await b.attempt({ kind: 'submit', requestId: 'n37-cancel', text: `首笔被拒 ${tag('n37-cancel')}`, sessionId: C.NEW })
      if (rCancel.rejected === undefined) await b.settle([rCancel.id])
      offReject()
      const worker = b.created()[0]!
      expect(worker).toBeDefined()
      await b.agentOf(worker).whenIdle()

      // 确认 agent-instructions 确实留在 inbox.nextStep（且写入了 agent/inbox/spliced）。
      expect(
        b.agentOf(worker).inbox.nextStep.some(m => m.source?.kind === 'agent-instructions'),
        '应模拟出留在 inbox.nextStep 的 agent-instructions 被动通知',
      ).toBe(true)

      // 重启桥并从持久化日志恢复（inbox.nextStep 随日志还原）。
      await b.restart()

      // 重启后向同一工作会话续派：既不得误报 OWNER_JOINED，也不得卡在 SESSION_BUSY！
      const sendsBeforeResume = b.sends.filter(s => s.sessionId === worker).length
      const rResume = await b.attempt({ kind: 'submit', requestId: 'n37-resume', text: `重启续派 ${tag('n37-ok')}`, sessionId: worker })
      expect(rResume.rejected, `取消+重启后续派被误拒：${rResume.rejected}`).toBeUndefined()
      const [jResume] = await b.settle([rResume.id])
      expect(jResume?.state).toBe('completed')
      expect(b.sends.filter(s => s.sessionId === worker).length).toBeGreaterThan(sendsBeforeResume)

      // 清理空闲工作会话时也不得误把带系统消息的会话跳过成 owner。
      const view = await b.panel.cleanup() as { cleanup?: { archived: number; skipped: Record<string, number> } }
      expect(view.cleanup?.archived).toBeGreaterThanOrEqual(1)
      expect(view.cleanup?.skipped?.owner).toBe(0)
    } finally {
      offPreset()
    }
  })

  it('子智能体唤醒后续轮次时夹带被动 agent-instructions / repeat-tool-reminder，writersOf 不得误判为 OWNER_JOINED', async () => {
    const b = await bridge({ toolDelayMs: 15 })
    const worker = await openWorker(b, 'bg-passive')
    const ag = b.agentOf(worker)
    const childId = `sub-passive-${Math.random().toString(36).slice(2, 6)}`
    let spawned = false

    // 注入 subagents 服务以便 desktop-agent 等待子智能体唤醒轮。
    const ctx = b.host.ctx as unknown as { provide?(n: string): unknown; set(n: string, v: unknown): void }
    try { ctx.provide?.('subagents') } catch { /* already provided */ }
    ctx.set('subagents', { rootOf: () => ag })

    b.on('bg-p-main', writeToolSteps('bg-p-main', 2, 20, () => b.sendsOf('bg-p-main').length))
    b.on('bg-p-wake', async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '子智能体汇总完成' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '子智能体汇总完成' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })

    b.setOnWriteProbe(async rec => {
      if (spawned || rec.sessionId !== worker) return
      spawned = true
      await b.spawnSubagent(worker, childId)
    })

    const r = await b.submit('bg-p-1', 'bg-p-main', worker)
    // 等待主回合结束进入后台等待后，在投递 subagent-settled 唤醒前把 agent-instructions 与 repeat-tool-reminder 放进 nextStep。
    await vi.waitFor(() => expect(spawned).toBe(true), { timeout: 5000 })
    await vi.waitFor(() => expect(ag.status).toBe('idle'), { timeout: 5000 })
    ag.inbox.prepend('next-step', createUserMessage({
      content: [{ type: 'text', text: '<system-reminder>AGENTS.md</system-reminder>' }],
      source: { kind: 'agent-instructions', form: 'instructions', changes: [] } as never,
    }))
    ag.inbox.prepend('next-step', createUserMessage({
      content: [{ type: 'text', text: 'Repeated tool call detected' }],
      source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'x2' } as never,
    }))
    ag.followup(createUserMessage({
      content: [{ type: 'text', text: `Subagent finished ${tag('bg-p-wake')}` }],
      source: { kind: 'subagent-settled', senderSessionId: childId } as never,
    }))
    const [job] = await b.settle([r.id], 15_000)
    expect(job?.state, `子智能体唤醒轮因被动系统消息被误判为 ${job?.error}`).toBe('completed')
    expect(job?.error).not.toBe(C.codes.owner)
    expect(job?.result).toContain('子智能体汇总完成')
  })
})

describe('安全底线不变量：存在预设系统消息时，一切真实人工/越权/未知来源仍 100% 拦下报 OWNER_JOINED 且 0 发送', () => {
  it('工作会话已有预设系统消息后，真人说话 / 撤回 / 重试 / 改权限 仍 100% OWNER_JOINED 且 0 发送', async () => {
    const b = await bridge()
    const off = mountRealPresetHooks(b)
    try {
      // 1. 真人发话
      const wSay = await openWorker(b, 'sec-say')
      await b.owner.say(wSay, `真人接管 ${tag('sec-say-own')}`)
      const rSay = await b.attempt({ kind: 'submit', requestId: 'sec-say-2', text: `应拒 ${tag('sec-say-leak')}`, sessionId: wSay })
      if (rSay.rejected === undefined) {
        const [j] = await b.settle([rSay.id])
        expect(j?.error).toBe(C.codes.owner)
      } else {
        expect(rSay.rejected).toBe(C.codes.owner)
      }
      expect(b.sendsOf('sec-say-leak')).toEqual([])

      // 2. 真人写了又撤回
      const wWd = await openWorker(b, 'sec-wd')
      b.owner.queueAndWithdraw(wWd, `撤回 ${tag('sec-wd-own')}`, 'next-turn')
      const rWd = await b.attempt({ kind: 'submit', requestId: 'sec-wd-2', text: `应拒 ${tag('sec-wd-leak')}`, sessionId: wWd })
      expect(rWd.rejected).toBe(C.codes.owner)
      expect(b.sendsOf('sec-wd-leak')).toEqual([])

      // 3. 真人点 DSH 重试（source.kind === 'retry'）
      const wRetry = await openWorker(b, 'sec-retry')
      await b.owner.retry(wRetry, true)
      const rRetry = await b.attempt({ kind: 'submit', requestId: 'sec-retry-2', text: `应拒 ${tag('sec-retry-leak')}`, sessionId: wRetry })
      expect(rRetry.rejected).toBe(C.codes.owner)
      expect(b.sendsOf('sec-retry-leak')).toEqual([])

      // 4. 真人把工作会话权限调窄
      const wMode = await openWorker(b, 'sec-mode')
      b.host.setSandboxMode(wMode, 'read-only')
      const rMode = await b.attempt({ kind: 'submit', requestId: 'sec-mode-2', text: `应拒 ${tag('sec-mode-leak')}`, sessionId: wMode })
      expect(rMode.rejected).toBe(C.codes.owner)
      expect(b.sendsOf('sec-mode-leak')).toEqual([])
    } finally {
      off()
    }
  })

  // DSH 0.4.0 调研后已确认 timeline-priority / cua-held-inputs / cua-inputs-released / cua-activity 为纯系统被动通知并纳入白名单，
  // 其余所有人工、主动或未知来源必须保持 fail-closed 拦截。
  for (const kind of [
    'retry', 'skill-invocation', 'user-approval', 'working-directory', 'plan-mode', 'user-question-reply',
    'action-cards', 'goal', 'tool-goal', 'schedule', 'im', 'webhook',
    'team-message', 'cordis-host-runner', 'mystery-future-plugin',
  ]) {
    it(`非系统/人工/外部/未知来源 ${kind}：必须 fail-closed 拦下 OWNER_JOINED 且 0 发送`, async () => {
      const b = await bridge()
      const worker = await openWorker(b, `deny-${kind}`)
      b.agentOf(worker).session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `sensitive-body-${kind}` }],
        source: { kind } as never,
      }), { surfaceOp: 'append' })

      const res = await b.attempt({ kind: 'submit', requestId: `deny-${kind}-2`, text: `应拒 ${tag('deny-' + kind)}`, sessionId: worker })
      if (res.rejected === undefined) {
        const [j] = await b.settle([res.id])
        expect(j?.error).toBe(C.codes.owner)
      } else {
        expect(res.rejected).toBe(C.codes.owner)
      }
      expect(b.sendsOf(`deny-${kind}`)).toEqual([])
    })
  }

  it('pendingInput 同步守卫放行 agent-instructions 被动通知，同时拦截 retry / user / 未知来源；userMessageIds 对未知来源只记脱敏来源名不泄正文', async () => {
    const warns: string[] = []
    const inbox = { nextTurn: [] as unknown[], nextStep: [] as unknown[] }
    const events: unknown[] = [
      {
        type: 'user/message',
        data: {
          id: 'msg-unknown',
          role: 'user',
          content: [{ type: 'text', text: 'SUPER_SECRET_USER_TEXT_NEVER_LOG' }],
          source: { kind: 'future-unknown-plugin' },
        },
      },
    ]
    const fakeCtx = {
      logger: { warn: (msg: string) => warns.push(msg) },
      get: (name: string) => name === 'agents'
        ? { get: () => ({ session: { seq: events.length, readEvents: async () => events }, inbox }) }
        : undefined,
    } as unknown as Context

    const host = dshWorkerHost(fakeCtx)

    // agent-instructions 在 inbox.nextStep 中不算用户输入
    inbox.nextStep.push({ id: 'ai-1', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'AGENTS.md' }] })
    expect(host.pendingInput!('t3-diag')).toBe(false)

    // retry 进 inbox.nextTurn 必须被同步守卫立刻识别为人工介入
    inbox.nextTurn.push({ id: 'rt-1', source: { kind: 'retry' }, content: [] })
    expect(host.pendingInput!('t3-diag')).toBe(true)
    inbox.nextTurn.length = 0

    // 未知来源在 userMessageIds 中必须 fail-closed 返回 ''，并记录只含 source.kind、绝不含正文的诊断日志
    const ids = await host.userMessageIds!('t3-diag')
    expect(ids).toContain('')
    expect(warns.some(w => w.includes('future-unknown-plugin'))).toBe(true)
    expect(warns.some(w => w.includes('SUPER_SECRET_USER_TEXT_NEVER_LOG'))).toBe(false)
  })
})
