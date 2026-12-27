// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, onTestFinished } from 'vitest'
import { BridgePanel, type BridgeView } from '../../../src/client/BridgePanel.tsx'
import { enabledLiveView, textOf } from '../first-run/harness.tsx'

const notice = '[data-hb="official-notice"]'
const enabledCopy = /官方余额\s*已(?:开|启用)|已(?:开启|启用)\s*官方余额/
const payg = { eligible: true, quotaUnknown: true, billing: 'payg' }
const route = {
  simulation: false, protocol: 1 as const, mode: 'auto', subscriptionRoutes: ['go'],
  meters: {
    go: { eligible: false, checkedAt: Date.now(), windows: [{ key: 'rolling', percent: 92, status: 'ok' }] },
    'deepseek-api': payg, 'custom-payg': payg,
  },
}
const on = { ...route, officialBalanceEnabled: true }

function mountPanel() {
  const host = document.createElement('div')
  const root = createRoot(host)
  onTestFinished(() => { act(() => root.unmount()) })
  return (route: BridgeView['route'], simulation = false) => {
    const view = enabledLiveView({ connected: true, allowSend: true, route, simulation })
    act(() => root.render(<BridgePanel view={view} send={async () => view} close={() => {}} />))
    return host.querySelector('.hb-usage')!
  }
}

describe('订阅剩余 · 官方余额提示', () => {
  it('当前路由明确开启时，即使没有用量读数也提示 T3 任务可能扣费', () => {
    const render = mountPanel()
    const warning = render({ ...on, meters: {} }).querySelector(notice)
    expect(warning).not.toBeNull()
    expect(textOf(warning!)).toMatch(enabledCopy)
    expect(textOf(warning!)).toMatch(/T3.*任务.*可能.*(?:扣费|扣款|费用)/)
  })

  it('开启官方余额后，按量线路不显示为可用订阅', () => {
    const render = mountPanel()
    const meters = render(on).querySelector('.hb-meters')!
    expect(textOf(meters)).toContain('OpenCode Go')
    expect(textOf(meters)).not.toMatch(/DeepSeek 官方|deepseek-api|custom-payg/)
    expect(meters.querySelector('.hb-chip.hb-tone--ok')).toBeNull()
  })

  it.each([
    { label: '未报告开关', next: route },
    { label: '已关闭', next: { ...route, officialBalanceEnabled: false } },
    { label: '未拿到路由', next: undefined },
    { label: '字符串 true', next: { ...route, officialBalanceEnabled: 'true' } },
    { label: '数字 1', next: { ...route, officialBalanceEnabled: 1 } },
    { label: '模拟面板', next: on, simulation: true },
    { label: '模拟路由', next: { ...on, simulation: true } },
    { label: '模拟读数', next: { ...on, meters: { go: { ...route.meters.go, simulated: true } } } },
  ])('$label 时不沿用上次的开启提示', ({ next, simulation }) => {
    const render = mountPanel()
    expect(render(on).querySelector(notice)).not.toBeNull()
    const usage = render(next as BridgeView['route'], simulation)
    expect(usage.querySelector(notice)).toBeNull()
    expect(textOf(usage)).not.toMatch(enabledCopy)
  })
})
