import { expect, it } from 'vitest'
import { diagnosticReport } from '../../../src/diagnostics.ts'

const held = {
  target: 'desktop', mode: 'subscription', simulation: false,
  paired: true, write: true, ready: true, diagnostics: { state: 'ready' },
  sessionState: 'review-required', canSendNow: false,
}

it.each([true, false])('主会话 sessionBusy=%s 只补充忙闲，仍须核实原任务', sessionBusy => {
  const before = diagnosticReport({ health: held })
  expect(before.connection).not.toHaveProperty('sessionBusy')
  expect(before).toMatchObject({
    stage: 'result-unverified', breakpoint: 'job', next: { action: 'reconcile' },
    connection: { sessionState: 'review-required', canSendNow: false },
  })
  const health = { ...held, sessionBusy, sessionId: 'fixture-main', alias: 'fixture-alias' }
  expect(diagnosticReport({ health })).toStrictEqual({
    ...before, connection: { ...before.connection, sessionBusy },
  })
})

it('只取健康回包自有的布尔值，不执行访问器，也不从其他字段猜忙闲', () => {
  let reads = 0
  const before = diagnosticReport({ health: held })
  for (const health of [
    { ...held, sessionBusy: 'false' }, { ...held, sessionBusy: 1 }, { ...held, sessionBusy: null },
    { ...held, diagnostics: { state: 'ready', sessionBusy: true } },
    Object.assign(Object.create({ sessionBusy: true }), held),
    { ...held, get sessionBusy() { reads++; return true } },
  ]) expect(diagnosticReport({ health })).toStrictEqual(before)
  expect(reads).toBe(0)
})

it.each([
  { write: false }, { write: undefined, allowSend: true }, { allowSend: false },
  { paired: false }, { paired: undefined }, { pending: true }, { ready: false },
  { diagnostics: { state: 'read-only' } }, { diagnostics: { state: 'unavailable' } },
  { target: 'acp' }, { mode: 'simulation' }, { simulation: true },
  { sessionState: 'busy' }, { canSendNow: true },
])('不满足待核实桌面订阅条件时不透露忙闲 %j', override => {
  const health = { ...held, ...override }
  const before = diagnosticReport({ health })
  expect(before.connection).not.toHaveProperty('sessionBusy')
  for (const sessionBusy of [true, false]) {
    expect(diagnosticReport({ health: { ...health, sessionBusy } })).toStrictEqual(before)
  }
})
