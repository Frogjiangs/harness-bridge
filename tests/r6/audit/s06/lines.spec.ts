// S06-L · 裁定 6 的总并发来源：Smart Flash 0.2.19 投影里的 lines（dsh-smart-flash/subscription/bridge-port.ts project()）。
// 只算启用的订阅线路当前上限；停用的、按量付费的、计费未知的都不算；全不算时不给 lines（宿主按读不到处理，保底 1）。
import { describe, expect, it } from 'vitest'
import { SubscriptionDispatches } from '../../../../../dsh-smart-flash/subscription/bridge-port.ts'

type Channel = { id: string; billing: string; enabled: boolean; limit: number }
const project = (channels: Channel[] | undefined) =>
  new SubscriptionDispatches().project(undefined, { pick: 'auto', meters: {}, channels } as never) as { lines?: number }
const ch = (id: string, billing: string, enabled: boolean, limit: number): Channel => ({ id, billing, enabled, limit })

describe('S06-L 投影里的 lines', () => {
  it('只算启用的订阅线路', () => {
    expect(project([ch('go', 'subscription', true, 1), ch('ollama', 'subscription', false, 3), ch('official', 'payg', true, 2)]).lines).toBe(1)
    expect(project([ch('go', 'subscription', true, 2), ch('ollama', 'subscription', true, 3)]).lines).toBe(5)
    expect(project([ch('go', 'subscription', true, 2), ch('x', 'unknown', true, 4)]).lines).toBe(2)
  })
  it('没有可算的线路：不给 lines', () => {
    expect(project([ch('go', 'subscription', false, 2), ch('official', 'payg', true, 2)]).lines).toBeUndefined()
    expect(project(undefined).lines).toBeUndefined()
    expect(project([]).lines).toBeUndefined()
  })
})
