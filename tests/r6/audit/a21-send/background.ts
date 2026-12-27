/**
 * T3 的活在后台留下的两样东西：子智能体用真实的 dsh-subagent 运行时（真实的激活、自然结束、叫醒父会话），
 * 只有 subagent 工具本身是照 dsh-tool-subagent 写的一层薄壳；后台命令是 DSH jobs 服务的替身，通知和 tool-jobs 发的一样。
 */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AttackBridge, Behavior } from './kit.ts'

export const uid = (p: string) => `${p}-${Math.random().toString(36).slice(2, 7)}`

type Subagents = {
  registerProvider(provider: unknown): () => void
  startActivation(spec: Record<string, unknown>): Promise<{ childId: unknown; name: string }>
}

/** 真实 DSH 的子智能体运行时 + 进程内后台子智能体 + 和 dsh-tool-subagent 一样的 subagent 工具。返回陆续派出的会话号。 */
export async function withSubagents(b: AttackBridge): Promise<string[]> {
  const started: string[] = []
  // 后台子智能体要能续跑，DSH 要求有会话持久化（真实 DSH 一直有）。
  await b.host.ctx.plugin(JsonlPersistence as never, { root: mkdtempSync(join(tmpdir(), 'hb-background-')), compression: 'none' } as never)
  // 夹具的工作目录服务只够普通会话用；子智能体建好时 DSH 要给它定工作目录（这里沿用会话自己的）。
  const proxy = b.host.ctx.get('workingDirectory' as never) as unknown as Record<PropertyKey, unknown>
  const workingDirectory = (proxy[Symbol.for('cordis.original')] ?? proxy) as { set?: unknown }
  workingDirectory.set ??= async () => {}
  await b.host.ctx.plugin(SubagentRuntime as never, {} as never)
  await b.host.ctx.plugin({
    name: uid('background-subagents'),
    inject: ['subagents', 'tools'],
    apply(ctx: Context) {
      const subagents = (ctx as unknown as { subagents: Subagents }).subagents
      // 和 dsh-subagent-spawn-in-process 一样：本进程里起一个新会话跑子智能体。
      ctx.effect(() => subagents.registerProvider({
        name: 'spawn', inheritsParentContext: false, continuable: true,
        capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
      }), 'background: spawn provider')
      const tools = (ctx as unknown as { tools: { register(t: unknown): () => void } }).tools
      ctx.effect(() => tools.register(defineTool({
        name: 'subagent',
        description: 'Start a background subagent and return its name at once.',
        parameters: { description: { type: 'string', required: true }, prompt: { type: 'string', required: true } },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { kind: { type: 'string' }, name: { type: 'string' } } },
          render: (_args: unknown, value: { name: string }) => [{ type: 'text', text: `started ${value.name}` }],
        },
        async execute(args: { description: string; prompt: string }, exec: { agent: unknown; signal: AbortSignal }) {
          const activation = await subagents.startActivation({
            provider: 'spawn', label: args.description, prompt: [{ type: 'text', text: args.prompt }],
            parent: exec.agent, signal: exec.signal, delivery: 'parent',
          })
          started.push(String(activation.childId))
          return { kind: 'activation', name: activation.name }
        },
      } as never)), 'background: subagent tool')
    },
  })
  return started
}

/** DSH 的 jobs 服务替身：只有这里用到的 list / kill，和 tool-jobs 一样的完成通知。 */
export function jobsService(b: AttackBridge) {
  const store: Array<{ id: string; owner: string; status: string; startedAt: number }> = []
  const ctx = b.host.ctx as unknown as { provide?(name: string): unknown; set(name: string, value: unknown): unknown }
  try { ctx.provide?.('jobs') } catch { /* already there */ }
  ctx.set('jobs', {
    list: (owner: string) => store.filter(job => job.owner === owner),
    kill: (id: string, owner: string) => { const job = store.find(j => j.id === id && j.owner === owner); if (job) job.status = 'stopping' },
  })
  const statusOf = (id: string) => store.find(job => job.id === id)?.status
  return {
    statusOf,
    start(owner: string) { const id = uid('pwsh'); store.push({ id, owner, status: 'running', startedAt: Date.now() }); return id },
    finish(id: string, text: string) {
      const job = store.find(j => j.id === id)!
      job.status = 'exited'
      const agent = b.agentOf(job.owner)
      const message = createUserMessage({
        content: [{ type: 'text', text: `background job ${id} (pwsh: build) finished [status: exited]. Read its output with job_output. ${text}` }],
        source: { kind: 'tool-jobs', form: 'notice', summary: 'pwsh build finished' } as never,
      })
      if (agent.status === 'idle') agent.followup(message); else agent.inject(message)
    },
  }
}

export const text = (t: string): StreamChunk[] => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: t },
  { type: 'block-end', index: 0, block: { type: 'text', text: t } },
] as StreamChunk[]
export const calls = (...list: Array<[name: string, args: Record<string, unknown>]>): StreamChunk[] => list.flatMap(([name, args], i) => [
  { type: 'block-start', index: 1 + i, blockType: 'tool-call' },
  { type: 'block-end', index: 1 + i, block: { type: 'tool-call', id: uid('call'), name, arguments: JSON.stringify(args) } },
]) as unknown as StreamChunk[]
export const end = (kind: 'stop' | 'tool-calls'): StreamChunk[] => [
  { type: 'usage', usage: { inputTokens: 100, outputTokens: 10 } },
  { type: 'finish', reason: { kind } },
] as StreamChunk[]
export const abortable = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
})

/** 子智能体：干 steps 步活（每步 stepMs），最后的结论里带上叫醒父会话那一轮要用的标签。 */
export function works(b: AttackBridge, t: string, steps: number, stepMs: number, closing: string): Behavior {
  return async function* (options) {
    const n = b.sendsOf(t).length
    await abortable(stepMs, options.signal)
    options.signal?.throwIfAborted()
    if (n <= steps) {
      yield* text(`第 ${n} 步`)
      yield* calls(['write_probe', { tag: `${t}#${n}` }])
      yield* end('tool-calls')
      return
    }
    yield* text(closing)
    yield* end('stop')
  }
}
