/**
 * A failed quota read on one subscription line is not proof that the line is
 * exhausted: the bridge must accept work while Smart Flash re-reads it. Only a
 * fresh reading that every line is short of quota refuses immediately.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { LIVE_CODES, liveDesktopAgent } from '../../../src/live-agent.ts'
import { liveRoute, subscriptionsOf } from '../../../src/live-service.ts'
import { openLiveHost, never, type LiveHost } from './live-fixture.ts'

vi.setConfig({ testTimeout: 20_000 })

const opened: LiveHost[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map(host => host.close()))
})

async function setup() {
  const host = await openLiveHost()
  opened.push(host)
  let bridge: ReturnType<typeof liveDesktopAgent> | undefined
  const fiber: Fiber = host.ctx.plugin({
    name: 'harness-bridge-live(read-failed)',
    inject: ['llm', 'sessions', 'agents'],
    apply(ctx: Context) { bridge = liveDesktopAgent(ctx, () => subscriptionsOf(ctx)) },
  })
  await fiber
  if (bridge === undefined) throw new Error('bridge did not install')
  return { host, bridge }
}

function setMeters(host: LiveHost, meters: Record<string, unknown>) {
  const service = host.ctx.get('smartFlashSubscriptions' as never) as unknown as {
    view: (id: string) => object
    project: (id: string) => object
  }
  const view = service.view
  const project = service.project
  service.view = id => ({ ...view(id), meters })
  service.project = id => ({ ...project(id), meters })
}

describe('a failed quota read never reads as subscription-exhausted', () => {
  it('accepts work when one line failed to read and another is really exhausted', async () => {
    const { host, bridge } = await setup()
    await host.open('s-read-fail')
    const now = Date.now()
    const meters = {
      go: { eligible: false, readFailed: true, reason: '额度服务返回 HTTP 500', checkedAt: now },
      ollama: { eligible: false, includedUsd: 0, checkedAt: now },
    }
    setMeters(host, meters)
    expect(bridge.inspect('s-read-fail')).toMatchObject({ available: true })
    expect((liveRoute({ apiVersion: 1, pick: 'auto', meters }) as { meters: Record<string, unknown> }).meters.go)
      .toMatchObject({ readFailed: true })
    expect(await bridge.run('s-read-fail', '你好', never(), () => {}))
      .toMatchObject({ stopReason: 'end_turn' })
    expect(host.sends()).toHaveLength(1)
  })

  it('still refuses at once when two fresh readings both prove the quota is used up', async () => {
    const { host, bridge } = await setup()
    await host.open('s-really-exhausted')
    const now = Date.now()
    setMeters(host, {
      go: { eligible: false, reason: '订阅额度不足', checkedAt: now },
      ollama: { eligible: false, includedUsd: 0, checkedAt: now },
    })
    expect(bridge.inspect('s-really-exhausted')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })
    expect(await bridge.run('s-really-exhausted', '你好', never(), () => {}))
      .toMatchObject({ stopReason: 'refusal', code: LIVE_CODES.EXHAUSTED })
    expect(host.sends()).toHaveLength(0)
  })

  it('keeps the old behavior for unmarked readings from an older Smart Flash', async () => {
    const { host, bridge } = await setup()
    await host.open('s-old-reading')
    const now = Date.now()
    setMeters(host, {
      go: { eligible: false, reason: '额度服务返回 HTTP 500', checkedAt: now },
      ollama: { eligible: false, includedUsd: 0, checkedAt: now },
    })
    expect(bridge.inspect('s-old-reading')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })
    expect(await bridge.run('s-old-reading', '你好', never(), () => {}))
      .toMatchObject({ stopReason: 'refusal', code: LIVE_CODES.EXHAUSTED })
    expect(host.sends()).toHaveLength(0)
  })
})
