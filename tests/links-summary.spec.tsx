// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { BridgePanel, bridgeStatusSummary, type BridgeView } from '../src/client/BridgePanel.tsx'
import { parseView } from '../src/client/remote.ts'
import { T0, enabledLiveView, kvValue, textOf } from './suites/first-run/harness.tsx'

type Access = NonNullable<BridgeView['sessionLinks']>['manual']
const sessionId = 'links-summary-079'

function links(manual: Access, saved: Access, autoConnected = false): BridgeView {
  const remembered = autoConnected ? saved : 'off'
  const write = saved === 'write'
  // desktop.control 的旧字段优先取在线自动连接，其次手动，两边都不在线才取已保存授权。
  const allowSend = remembered !== 'off' || manual === 'off' ? write : manual === 'write'
  return enabledLiveView({
    sessionId, sessionLinks: { manual, remembered }, allowSend,
    connected: manual !== 'off' || remembered !== 'off',
    expiresAt: manual === 'off' ? undefined : Date.now() + 300_000,
    jobs: [{ id: 'SF-ccf4d5aa', sessionId, state: 'completed', updatedAt: T0 }],
    remembered: saved !== 'off', rememberVersion: 1,
    remember: {
      eligible: true, hasCompletedJob: true, canReRemember: true,
      needsRememberedArg: saved !== 'off' && (!autoConnected || manual !== 'off'),
      grant: saved === 'off' ? undefined : { sessionId, isCurrentSession: true, write, rememberedAt: T0 + 1000 },
    },
    // parallelView 保留用户的开关。只读授权拿不到并行名额，即使手动配对可发单。
    parallel: saved === 'off' ? undefined : {
      enabled: true, max: 4, available: write, effective: write ? 2 : 0, running: 0, queued: 0,
    },
  })
}

function header(input: BridgeView) {
  const view = parseView(input, sessionId)
  const summary = bridgeStatusSummary(view)
  const panel = document.createElement('div')
  panel.innerHTML = renderToStaticMarkup(<BridgePanel view={view} send={async () => view} close={() => {}} />)
  const chip = panel.querySelector('[data-hb="header"] .hb-status .hb-chip')!
  expect(textOf(chip)).toBe(summary.label)
  expect(chip.classList.contains(`hb-tone--${summary.tone}`)).toBe(true)
  return { panel, label: summary.label }
}

it.each([
  { manual: 'read', saved: 'off', online: false, permission: '只能查看', chipPermission: '只能查看' },
  { manual: 'write', saved: 'off', online: false, permission: '可发单', chipPermission: '可发单' },
  { manual: 'read', saved: 'write', online: false, permission: '可发单', chipPermission: '只能查看' },
  // 两路都在线但权限不同：顶栏只说权限不同，权限栏分开写。
  { manual: 'read', saved: 'write', online: true, permission: '记住本机可发单手动配对只能查看', chipPermission: '' },
  { manual: 'write', saved: 'read', online: true, permission: '记住本机只能查看手动配对可发单', chipPermission: '' },
  { manual: 'read', saved: 'read', online: true, permission: '只能查看', chipPermission: '只能查看' },
] as const)('手动 $manual，已记住 $saved，自动在线 $online 时，顶栏按在线连接显示 $chipPermission，权限栏为 $permission', ({
  manual, saved, online, permission, chipPermission,
}) => {
  const { panel, label } = header(links(manual, saved, online))
  expect(label).toBe(chipPermission ? `${online ? '已连接 T3' : '已连接'} · ${chipPermission}` : '已连接 · 权限不同')
  expect(kvValue(panel, '权限')).toContain(permission)
})

it('两路都没连，记住的发送授权仍允许自动连回，不冒报已连接', () => {
  const { panel, label } = header(links('off', 'write'))
  expect(label).toBe('随时可用 · T3 发单时自动连上')
  expect(kvValue(panel, '权限')).toContain('可发单')
})

it('两路都没连，只记住查看权限时不能提示可以发单', () => {
  const { panel, label } = header(links('off', 'read'))
  expect(kvValue(panel, '权限')).toContain('只能查看')
  expect(label).not.toMatch(/已连接 T3|发单时自动连上|可发单|可继续派/)
})

it.each([
  { manual: 'write', saved: 'read', online: true, expected: '已连接 · 忙碌中' },
  { manual: 'read', saved: 'write', online: true, expected: '已连接 · 权限不同' },
  // 自动连接派出主会话任务后离线，当前仅手动只读在线，顶栏按在线连接显示。
  { manual: 'read', saved: 'write', online: false, expected: '已连接 · 只能查看' },
] as const)('主会话在跑一笔，手动 $manual，已记住 $saved，自动在线 $online 时显示 $expected', ({
  manual, saved, online, expected,
}) => {
  const view = links(manual, saved, online)
  const { panel, label } = header({
    ...view, available: false, busy: true, reason: 'busy',
    jobs: [{ id: 'SF-ccf4d5ab', sessionId, state: 'running', updatedAt: Date.now() }, ...view.jobs],
  })
  expect(label).toBe(expected)
  expect(textOf(panel.querySelector('.hb-status-load')!)).toBe('在跑 1')
  expect(textOf(panel).includes('T3 可另开工作会话派新任务')).toBe(saved === 'write')
})
