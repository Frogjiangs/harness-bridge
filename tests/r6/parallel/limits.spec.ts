import { describe, expect, it } from 'vitest'
import { PARALLEL_LIMIT } from '../../../src/client/BridgePanel.tsx'
import { PARALLEL_MAX as PANEL_MAX } from '../../../src/client/remote.ts'
import { MAX_ACTIVE } from '../../../src/runner.ts'
import { PARALLEL_MAX, WORKER_QUEUE, WORKER_QUEUE_PER_PEER, parseSetting } from '../../../src/workers.ts'

// 12-17 14:06：只放开了一处上限，排队器那处没跟着放，记住本机的连接整个打不开。
describe('并行上限的几处数字互相对得上', () => {
  it('排队器装得下「主会话一笔＋全部工作会话」；面板和宿主认同一个上限', () => {
    expect(1 + PARALLEL_MAX).toBeLessThanOrEqual(MAX_ACTIVE)
    expect([PANEL_MAX, PARALLEL_LIMIT]).toEqual([PARALLEL_MAX, PARALLEL_MAX])
    expect(WORKER_QUEUE_PER_PEER).toBeLessThanOrEqual(WORKER_QUEUE)
  })
  it('没设过还是 4 个；存过的「不限」和旧的数字都原样读回', () => {
    expect(parseSetting(undefined)).toEqual({ enabled: true, max: 4 })
    for (const max of [9999, 8, 4, 0]) {
      expect(parseSetting(JSON.stringify({ enabled: true, max }))).toEqual({ enabled: true, max })
    }
  })
})
