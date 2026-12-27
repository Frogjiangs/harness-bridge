/** 0.4.92 · 额度说得准：没接账号、额度用完、开着官方余额时，bridge_health、发单的回话和面板说的是同一件事，也都是真的。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bridgeStatusSummary } from '../src/client/BridgePanel.tsx'
import { closeQuotaEnvs, openQuotaEnv, type QuotaEnv } from './quota-env.ts'

vi.setConfig({ testTimeout: 30_000 })
afterEach(closeQuotaEnvs)

const HOUR = 3_600_000
const usedUp = (now = Date.now()) => ({
  go: { eligible: false, checkedAt: now, windows: [{ key: 'rolling', percent: 100, status: 'rate-limited', resetsAt: new Date(now + 2 * HOUR).toISOString() }] },
  ollama: { eligible: false, checkedAt: now, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE', includedUsd: 0, allowanceUsd: 20 },
})
const fine = (now = Date.now()) => ({
  go: { eligible: true, checkedAt: now, windows: [{ key: 'rolling', percent: 20, status: 'ok', resetsAt: new Date(now + 2 * HOUR).toISOString() }] },
  ollama: { eligible: true, checkedAt: now, includedUsd: 15, allowanceUsd: 20 },
})
type Health = {
  canSendNow: boolean; sessionState?: string; officialBalance?: boolean
  parallel: { enabled: boolean; max: number }; diagnostics: { state: string; next: string }
}
const health = async (env: QuotaEnv) => (await env.call('bridge_health')).value as unknown as Health
const refusal = async (env: QuotaEnv, sessionId?: string) => {
  const reply = await env.call('bridge_submit', { requestId: `q-${sessionId ?? 'main'}`, text: '试一下', ...(sessionId ? { sessionId } : {}) })
  expect(reply.isError).toBe(true)
  return reply.value.error as { reason: string; message: string }
}
const sentNothing = (env: QuotaEnv) => {
  expect(env.bridge.host.sends()).toHaveLength(0)
  expect(env.bridge.host.official.calls).toHaveLength(0)
  expect(env.bridge.host.paid.calls).toHaveLength(0)
}

describe('订阅现在不能用', () => {
  it('一个订阅账号都没接：健康检查、发单和面板都说没接账号，不叫 T3 反复查健康，也不说还能派 1 个', async () => {
    const now = Date.now()
    const env = await openQuotaEnv({
      subscriptionRoutes: [],
      meters: { go: { eligible: false, checkedAt: now, reason: 'PROVIDER_NOT_CONFIGURED' }, ollama: { eligible: false, checkedAt: now, reason: 'NOT_CONFIGURED' } },
    })
    const told = await health(env)
    expect(told).toMatchObject({ canSendNow: false, sessionState: 'subscription-not-configured', parallel: { max: 0 } })
    expect(told.diagnostics.next).toMatch(/还没接入订阅账号.*设置 → 模型/)
    for (const to of [undefined, 'new']) {
      const { reason, message } = await refusal(env, to)
      expect(reason).toBe('SUBSCRIPTION_NOT_CONFIGURED')
      expect(message).toMatch(/还没接入订阅账号，任务没有发出.*设置 → 模型/)
    }
    const panel = await env.readPanel()
    expect(panel.chip).toBe('未接入')
    expect(panel.body).toContain('还没接入订阅账号')
    expect(panel.body).not.toContain('订阅服务还没返回用量')
    expect(panel.slots).toContain('暂无可用名额')
    sentNothing(env)
  })

  it('订阅额度都用完：同样 0 个名额，说清等恢复；官方余额没开时一个字都不提它', async () => {
    const env = await openQuotaEnv({ meters: usedUp() })
    const told = await health(env)
    expect(told).toMatchObject({ canSendNow: false, sessionState: 'subscription-exhausted', parallel: { max: 0 } })
    expect(told.diagnostics.next).toMatch(/订阅额度用完了.*等额度恢复/)
    expect(JSON.stringify(told)).not.toMatch(/官方余额|officialBalance/)
    for (const to of [undefined, 'new']) expect((await refusal(env, to)).reason).toBe('SUBSCRIPTION_EXHAUSTED')
    const panel = await env.readPanel()
    expect(panel.chip).toMatch(/^已用完 · 约 \d\d:\d\d 恢复$/)
    expect(panel.card).toBe(panel.chip)
    expect(panel.slots).toContain('暂无可用名额')
    sentNothing(env)
  })

  it('只是短时限流：任务照收、排着等线路，所以名额不能写成 0', async () => {
    const env = await openQuotaEnv()
    const told = await health(env)
    expect(told.canSendNow).toBe(true)
    expect(told.parallel.max).toBeGreaterThan(0)
    expect((await env.readPanel()).chip).toMatch(/^限流中/)
  })
})

describe('开着官方余额（只看不发，假服务）', () => {
  it('订阅用完：能发单，但健康检查和面板顶部都写明会扣费，不再写「已用完」', async () => {
    const env = await openQuotaEnv({ meters: { ...usedUp(), 'deepseek-api': { eligible: true, quotaUnknown: true, checkedAt: Date.now() } }, officialBalanceEnabled: true, lines: 2 })
    const told = await health(env)
    expect(told).toMatchObject({ canSendNow: true, officialBalance: true })
    expect(told.parallel.max).toBeGreaterThan(0)
    expect(told.diagnostics.next).toMatch(/官方余额开着.*扣费/)
    const panel = await env.readPanel()
    expect(panel.chip).toBe('走官方余额 · 会扣费')
    expect(panel.card).toBe('走官方余额 · 会扣费')
    expect(panel.officialNotice).toContain('官方余额已开启')
    // 主会话正跑着（宿主说 busy）也不变回「已用完」。
    expect(bridgeStatusSummary({ ...panel.view, available: false, busy: true, reason: 'busy' }).label).toBe('走官方余额 · 会扣费')
    sentNothing(env)
  })

  it('订阅还够用：照常「可发单」，只在健康检查里提一句满了会走官方余额', async () => {
    const env = await openQuotaEnv({ meters: fine(), officialBalanceEnabled: true, lines: 4 })
    const told = await health(env)
    expect(told).toMatchObject({ canSendNow: true, officialBalance: true })
    expect(told.diagnostics.next).toMatch(/^已连接且可发单.*官方余额开着/)
    expect((await env.readPanel()).chip).toBe('已连接 T3 · 可发单')
  })

  it('只接了一个订阅：没接的那个不出现，也不说它「未返回用量」', async () => {
    const env = await openQuotaEnv({ subscriptionRoutes: ['go'], meters: { go: fine().go! }, lines: 2 })
    const panel = await env.readPanel()
    expect(panel.chip).toBe('已连接 T3 · 可发单')
    expect(panel.body).toContain('OpenCode Go')
    expect(panel.body).not.toMatch(/Ollama|未返回用量/)
  })

  it('一个订阅都没接、只开了官方余额：不再写「未接入」，也不挡着启用', async () => {
    const env = await openQuotaEnv({
      subscriptionRoutes: [], officialBalanceEnabled: true, lines: 2,
      meters: { go: { eligible: false, checkedAt: Date.now(), reason: 'NOT_CONFIGURED' }, 'deepseek-api': { eligible: true, quotaUnknown: true, checkedAt: Date.now() } },
    })
    expect((await health(env)).canSendNow).toBe(true)
    const panel = await env.readPanel()
    expect(panel.chip).toBe('走官方余额 · 会扣费')
    expect(panel.body).not.toContain('还没接入订阅账号')
    expect(panel.body).toContain('没有订阅账号，任务都走官方余额')
    expect(panel.body).not.toContain('订阅服务还没返回用量')
  })
})
