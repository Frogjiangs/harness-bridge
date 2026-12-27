/**
 * C02 · a later step of a task loses its route after earlier steps already ran.
 * H03 made the agent know that (task.sent, stoppedText); H10 added
 * SMART_FLASH_LIVE_NO_ROUTE to the runner's "specific" list and gave it a
 * "not sent, submit again" text. Together T3 is told to resubmit work that ran.
 * Red = finding open.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { DesktopAgent } from '../../../../src/desktop-agent.ts'
import { liveDesktopAgent } from '../../../../src/live-agent.ts'
import { subscriptionsOf } from '../../../../src/live-service.ts'
import { Runner, type Backend } from '../../../../src/runner.ts'
import { JobStore } from '../../../../src/store.ts'
import { DIAGNOSTIC_CATALOG } from '../../../../src/diagnostics.ts'
import { never, openLiveHost, recorder, toolStep, type LiveHost } from '../../agent/live-fixture.ts'

vi.setConfig({ testTimeout: 20_000 })

const opened: LiveHost[] = []
afterEach(async () => { await Promise.all(opened.splice(0).map(host => host.close())) })

async function setup() {
  const host = await openLiveHost()
  opened.push(host)
  let bridge: DesktopAgent | undefined
  const fiber: Fiber = host.ctx.plugin({
    name: 'harness-bridge-live(c02)',
    inject: ['llm', 'sessions', 'agents'],
    apply(ctx: Context) { bridge = liveDesktopAgent(ctx, () => subscriptionsOf(ctx)) },
  })
  await fiber
  if (bridge === undefined) throw new Error('bridge did not install')
  return { host, bridge }
}

/** The runner's job and the diagnostics text T3 is given for one agent result. */
async function told(result: { stopReason: string; text: string; code?: string }) {
  const store = new JobStore(':memory:')
  const backend: Backend = { async acquire(s) { return s ?? 's-two' }, run: async () => result }
  const runner = new Runner(store, 'live:s-two', backend, { maxActive: 1, timeoutMs: 60_000, session: 's-two' })
  const job = runner.submit('r-1', '改文件然后汇报')
  await vi.waitFor(() => expect(['failed', 'uncertain', 'completed']).toContain(runner.status(job.id).state))
  const final = runner.status(job.id)
  await runner.stop(); store.close()
  const row = DIAGNOSTIC_CATALOG.find(entry => entry.code === final.error)
  return `${final.state}/${final.error}: ${row?.text ?? '(no row)'}`
}

describe('C02 · no route on a later step', () => {
  it('unit: the agent result of a later-step no-route (desktop-agent.ts finish → case error) is not told "not sent, submit again"', async () => {
    // desktop-agent.ts finish(): case 'error' settles with failureText(code) and the provider's code,
    // whatever task.sent says. This is that result for a turn whose step 1 already ran a tool.
    const text = await told({ stopReason: 'error', text: '[desktop-agent] 本次任务失败（SMART_FLASH_LIVE_NO_ROUTE），未自动重放；如需重试请重新提交。', code: 'SMART_FLASH_LIVE_NO_ROUTE' })
    expect(text).not.toMatch(/没有发出/)
    expect(text).not.toMatch(/再提交|作为新任务提交/)
  })

  it('step 1 ran a tool, step 2 had no route: T3 must not be told "not sent, submit again"', async () => {
    const { host, bridge } = await setup()
    await host.open('s-two')
    host.go.script('s-two', toolStep(undefined, '先改文件'))
    // Black box: from step 2 on the router has no line to hand out at all (it throws, as a router with nothing left
    // does), whatever Smart Flash then tries inside. A wire frame carrying Smart Flash's own code is not "no route" to
    // a Smart Flash that treats it as one more line error and tries another line (0.3.0 rule 2).
    let mains = 0
    host.knobs.slot = async (id, _signal, purpose) => {
      if (id === 's-two' && purpose === undefined && ++mains >= 2) throw new Error('当前没有可用的订阅线路')
    }
    const rec = recorder()
    const result = await bridge.run('s-two', '改文件然后汇报', never(), rec.emit)
    const actual = JSON.stringify({ result, sends: host.go.sendsFor('s-two').length, events: rec.events })
    // Step 1 went out and its tool call was executed by DSH.
    expect(host.go.sendsFor('s-two').length, actual).toBeGreaterThanOrEqual(1)
    expect(rec.text(), actual).toBe('先改文件')

    // What the runner makes of exactly this agent result.
    const store = new JobStore(':memory:')
    const backend: Backend = { async acquire(s) { return s ?? 's-two' }, run: async () => result }
    const runner = new Runner(store, 'live:s-two', backend, { maxActive: 1, timeoutMs: 60_000, session: 's-two' })
    const job = runner.submit('r-1', '改文件然后汇报')
    await vi.waitFor(() => expect(['failed', 'uncertain', 'completed']).toContain(runner.status(job.id).state))
    const final = runner.status(job.id)
    await runner.stop(); store.close()

    const row = DIAGNOSTIC_CATALOG.find(entry => entry.code === final.error)
    const told = `${final.state}/${final.error}: ${row?.text ?? '(no row)'}`
    // The task already executed a step: the advice must not say nothing went out, nor invite a resubmission.
    expect(told, actual).not.toMatch(/没有发出/)
    expect(told, actual).not.toMatch(/再提交|作为新任务提交/)
  })
})
