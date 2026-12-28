import { describe, expect, it } from 'vitest'
import { createDesktopHealth, NEXT } from '../../../src/health-report.ts'

const desktop = {
  target: 'desktop', subscriptionOnly: true, mode: 'subscription', simulation: false, ready: true, write: true,
  paired: true, remembered: true, allowSend: true, flashAvailable: true,
}
const held = { ...desktop, sessionState: 'review-required', canSendNow: false }
const parallel = { enabled: true, max: 3, running: 0, queued: 0 }

async function project(answer: Record<string, unknown>, next: string) {
  const requests: unknown[] = []
  const health = createDesktopHealth({
    async handle(command) {
      requests.push(command)
      return { ...answer }
    },
  }, {
    rememberedMode: true, home: () => 'fixture',
    probes: { read: () => undefined, alive: () => false, bootedAt: () => 0 },
  })
  const reply = await health()
  expect(requests).toStrictEqual([{ kind: 'health' }])
  expect(reply.diagnostics).toMatchObject({ next })
  expect(reply.canSendNow).toBe(answer.canSendNow)
  return reply
}

describe('bridge_health · 待核实主会话的忙闲', () => {
  it.each([true, false])('原样报告 sessionBusy=%s，仍需核实旧任务', async sessionBusy => {
    const reply = await project({ ...held, sessionBusy, parallel }, NEXT.mainReviewParallel)
    expect(reply).toMatchObject({ sessionBusy, sessionState: 'review-required', canSendNow: false })
  })

  it('没有并行位置也保留明确的空闲状态', async () => {
    const reply = await project({ ...held, sessionBusy: false }, NEXT.sessionReview)
    expect(reply.sessionBusy).toBe(false)
  })

  it('旧版不报告忙闲时保留未知', async () => {
    expect(await project(held, NEXT.sessionReview)).not.toHaveProperty('sessionBusy')
  })

  it.each(['false', 'true', 0, 1, null, { busy: true }])('不转换非布尔值 %j', async sessionBusy => {
    expect(await project({ ...held, sessionBusy }, NEXT.sessionReview)).not.toHaveProperty('sessionBusy')
  })

  it('缺少 canSendNow 时不推断主会话已暂停', async () => {
    const reply = await project({ ...desktop, sessionState: 'review-required', sessionBusy: true }, NEXT.ready)
    expect(reply).not.toHaveProperty('canSendNow')
    expect(reply).not.toHaveProperty('sessionBusy')
  })

  it('会话不能发送但没有给出原因时不报告空闲', async () => {
    const reply = await project({ ...desktop, canSendNow: false, sessionBusy: false }, NEXT.sessionUnavailable)
    expect(reply).not.toHaveProperty('sessionBusy')
  })

  it.each([
    { change: { sessionState: 'session-not-live' }, next: NEXT.coldSession },
    { change: { sessionState: 'session-not-live', canSendNow: true }, next: NEXT.coldSession },
    { change: { sessionState: 'session-closed' }, next: NEXT.sessionUnavailable },
    { change: { sessionState: 'busy' }, next: NEXT.sessionBusy },
    { change: { sessionState: 'busy', parallel }, next: NEXT.mainBusyParallel },
    { change: { canSendNow: true }, next: NEXT.ready },
    { change: { canSendNow: 0 }, next: NEXT.ready },
    { change: { write: false }, next: NEXT.rememberedReadOnly },
    { change: { allowSend: false }, next: NEXT.sessionReview },
    { change: { paired: false }, next: NEXT.noRecord },
    { change: { paired: 'true' }, next: NEXT.sessionReview },
    { change: { ready: false }, next: NEXT.rememberedProbeFailed },
    { change: { simulation: true }, next: NEXT.rememberedProbeFailed },
    { change: { mode: 'api' }, next: NEXT.rememberedProbeFailed },
    { change: { target: 'standalone' }, next: NEXT.rememberedProbeFailed },
  ])('不透出 sessionBusy，保留原提示 $change', async ({ change, next }) => {
    const reply = await project({ ...held, sessionBusy: true, ...change }, next)
    expect(reply).not.toHaveProperty('sessionBusy')
  })
})
