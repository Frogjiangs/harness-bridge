/**
 * 0.2.21 C2 (P2-2): live-agent's subscription-exhausted preflight only inspects
 * subscription routes — an enabled payg route with `quotaUnknown: true` must never
 * hide that all subscription routes are exhausted.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { LIVE_CODES, liveDesktopAgent } from '../../../src/live-agent.ts'
import { liveRoute } from '../../../src/live-service.ts'
import { openLiveHost, type LiveHost } from './live-fixture.ts'

const hosts: LiveHost[] = []
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(h => h.close()))
})

describe('0.2.21 C2 · subscription-only exhausted preflight ignores payg lines', () => {
  it('reports subscription-exhausted even when payg lines with quotaUnknown are enabled', async () => {
    const host = await openLiveHost()
    hosts.push(host)
    await host.open('s-payg-ex')
    const now = Date.now()

    // 1. With subscriptionRoutes provided by 0.2.21 Flash (including a custom unknown-billing payg route)
    let viewPayload: Record<string, unknown> = {
      apiVersion: 1,
      pick: 'custom-payg',
      subscriptionRoutes: ['go', 'ollama'],
      meters: {
        go: { eligible: false, checkedAt: now, windows: [{ key: 'rolling', percent: 100, status: 'rate-limited', resetsAt: new Date(now + 3_600_000).toISOString() }] },
        ollama: { eligible: false, checkedAt: now, includedUsd: 0, allowanceUsd: 20 },
        'custom-payg': { eligible: true, checkedAt: now, quotaUnknown: true },
        'deepseek-api': { eligible: true, checkedAt: now, quotaUnknown: true },
      },
    }
    const stub = {
      apiVersion: 1 as const,
      view: () => viewPayload,
      pick: () => {},
      owns: () => false,
    }
    const agent = liveDesktopAgent(host.ctx, () => stub as never)
    expect(agent.inspect('s-payg-ex')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })
    // liveRoute preserves validated subscriptionRoutes for the panel too.
    expect((liveRoute(viewPayload) as { subscriptionRoutes?: string[] }).subscriptionRoutes).toEqual(['go', 'ollama'])

    // 2. Without subscriptionRoutes (older Flash): built-in payg routes (deepseek-api / openrouter) still ignored!
    viewPayload = {
      apiVersion: 1,
      pick: 'auto',
      meters: {
        go: { eligible: false, checkedAt: now },
        ollama: { eligible: false, checkedAt: now },
        'deepseek-api': { eligible: true, checkedAt: now, quotaUnknown: true },
        openrouter: { eligible: true, checkedAt: now, quotaUnknown: true },
      },
    }
    expect(agent.inspect('s-payg-ex')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })

    // 3. A 3rd SUBSCRIPTION route (qwen-token-plan-cn) with quotaUnknown keeps available: true.
    viewPayload = {
      apiVersion: 1,
      pick: 'auto',
      subscriptionRoutes: ['go', 'ollama', 'qwen-token-plan-cn'],
      meters: {
        go: { eligible: false, checkedAt: now },
        ollama: { eligible: false, checkedAt: now },
        'qwen-token-plan-cn': { eligible: true, checkedAt: now, quotaUnknown: true },
      },
    }
    expect(agent.inspect('s-payg-ex')).toMatchObject({ available: true })
  })

  it('reports subscription-not-configured when Smart Flash names no enabled subscription route at all', async () => {
    const host = await openLiveHost()
    hosts.push(host)
    await host.open('s-none')
    const now = Date.now()
    let payload: Record<string, unknown> = { apiVersion: 1, pick: 'auto', subscriptionRoutes: [],
      meters: { go: { eligible: false, checkedAt: now, reason: 'PROVIDER_NOT_CONFIGURED' }, 'deepseek-api': { eligible: true, checkedAt: now, quotaUnknown: true } } }
    const agent = liveDesktopAgent(host.ctx, () => ({ apiVersion: 1 as const, view: () => payload, pick: () => {}, owns: () => false }) as never)
    expect(agent.inspect('s-none')).toMatchObject({ available: false, reason: LIVE_CODES.NOT_CONFIGURED })
    // One enabled line is enough to be available again.
    payload = { ...payload, subscriptionRoutes: ['go'], meters: { go: { eligible: true, checkedAt: now, windows: [{ key: 'rolling', percent: 10, status: 'ok' }] } } }
    expect(agent.inspect('s-none')).toMatchObject({ available: true })
  })
})
