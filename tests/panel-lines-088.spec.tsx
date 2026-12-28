// @vitest-environment jsdom
/**
 * 0.4.88 · panel-lines：桥接面板同一屏文字不打架、不重复。
 * 1. 已记住本机未连接且未开并行时，会话忙碌顶部标橙「已记住本机 · 忙碌中」；开了并行顶部仍「随时可用」。
 * 2. 只有一笔待核实时，同一屏只出现一个「去对话查看」（刷新失败时任务行兜底保留）。
 * 3. 面板与中英文操作指南的授权状态、配对复选框用词一致。
 * 4. 「规则」按并行 / 自己选文件夹的实际状态写；同一屏里「仅当前会话」最多出现一次。
 * 5. 未启用桥接且没有历史任务时，不露空「任务」区；有历史任务或已启用后正常显示。
 * 6. 点「刷新状态」拿到新状态后，收掉「已复制…」等非错误提示；出错提示留着。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  BridgePanel, bridgeStatusSummary, type BridgeView, type PanelAction,
} from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, enabledLiveView, fieldLabelled, kvValue, liveView, mountRealDock, openManage,
  press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

const ID = 'panel-lines-088'
const INTRO_KEY = 'harness-bridge:parallel-intro-0219'

const SNIPPET = JSON.stringify({
  mcpServers: { 'dsh-bridge': { command: 'node', args: ['dsh-bridge.mjs', '--remembered'] } },
}, null, 2)

beforeEach(() => {
  vi.useFakeTimers({ now: T0 })
  localStorage.setItem(INTRO_KEY, '1')
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function rememberedView(over: Partial<BridgeView> = {}): BridgeView {
  return enabledLiveView({
    sessionId: ID,
    connected: true,
    allowSend: true,
    remembered: true,
    rememberVersion: 1,
    remember: {
      grant: { sessionId: ID, sessionLabel: '日常开发', isCurrentSession: true, write: true, rememberedAt: T0 - 60_000 },
      hasCompletedJob: true,
      eligible: true,
      needsRememberedArg: true,
      t3ConfigSnippet: SNIPPET,
    },
    parallel: { enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0, folders: false },
    ...over,
  })
}

async function openDetails(scope: ParentNode, title: string): Promise<HTMLDetailsElement> {
  const target = [...scope.querySelectorAll<HTMLDetailsElement>('details.hb-details')]
    .find(d => textOf(d.querySelector('summary') ?? d) === title)
  if (!target) throw new Error(`找不到折叠项「${title}」`)
  if (!target.open) {
    await act(async () => {
      target.open = true
      target.dispatchEvent(new Event('toggle'))
      await settleMicrotasks()
    })
  }
  return target
}

function mountDirect(
  initial: BridgeView,
  opts: { refreshError?: string; openSession?: (id: string) => boolean; close?: () => void } = {},
) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const close = vi.fn(opts.close ?? (() => {}))
  const openSession = vi.fn(opts.openSession ?? (() => true))
  const send = vi.fn(async (_: PanelAction) => initial)
  act(() => {
    root.render(
      <BridgePanel
        view={initial}
        send={send}
        close={close}
        refreshError={opts.refreshError}
        openSession={opts.openSession ? openSession : undefined}
      />,
    )
  })
  onTestFinished(() => {
    act(() => root.unmount())
    host.remove()
  })
  return { host, close, openSession, send }
}

describe('1. 已记住本机未连接时，顶部状态与正文忙碌提示一致', () => {
  it.each< { label: string; over: Partial<BridgeView> } >([
    {
      label: '未开并行 + 会话忙碌 + 1 笔在跑',
      over: {
        connected: false,
        busy: true,
        parallel: { enabled: false, max: 2, effective: 0, available: true, running: 0, queued: 0, folders: false },
        jobs: [{ id: 'SF-solo-1', state: 'running', updatedAt: T0, sessionId: ID }],
      },
    },
    {
      label: '未开并行 + 用户正在主会话发消息（无桥接任务）',
      over: {
        connected: false,
        busy: true,
        available: false,
        reason: 'busy',
        parallel: { enabled: false, max: 2, effective: 0, available: true, running: 0, queued: 0, folders: false },
        jobs: [],
      },
    },
  ])('$label：顶部亮橙说「已记住本机 · 忙碌中」，不再绿标「随时可用」', async ({ over }) => {
    const view = rememberedView(over)
    const dock = await mountRealDock({
      sessionId: ID,
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()

    const chip = dock.dialog().querySelector('.hb-header .hb-chip')!
    expect(textOf(chip)).toBe('已记住本机 · 忙碌中')
    expect(chip.className).toContain('hb-tone--warn')
    expect(chip.className).not.toContain('hb-tone--ok')
    expect(textOf(dock.dialog().querySelector('.hb-header')!)).not.toContain('随时可用')
    expect(textOf(dock.dialog())).toContain('会话忙碌')
    expect(bridgeStatusSummary(view)).toEqual({ label: '已记住本机 · 忙碌中', tone: 'warn' })
  })

  it('开了并行且主会话正忙时，仍可另开会话派任务，顶部保持绿标「随时可用 · T3 发单时自动连上」', async () => {
    const view = rememberedView({
      connected: false,
      busy: true,
      available: false,
      reason: 'busy',
      parallel: { enabled: true, max: 4, effective: 2, available: true, running: 1, queued: 0, folders: false },
      jobs: [{ id: 'SF-par-1', state: 'running', updatedAt: T0, sessionId: 'w-1', worker: true }],
    })
    const dock = await mountRealDock({
      sessionId: ID,
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()

    const chip = dock.dialog().querySelector('.hb-header .hb-chip')!
    expect(textOf(chip)).toBe('随时可用 · T3 发单时自动连上')
    expect(chip.className).toContain('hb-tone--ok')
    expect(textOf(dock.dialog())).toContain('主会话忙碌')
    expect(bridgeStatusSummary(view)).toEqual({ label: '随时可用 · T3 发单时自动连上', tone: 'ok' })
  })
})

describe('2. 只有一笔待核实时，同一屏只出现一个「去对话查看」', () => {
  const goButtons = (scope: ParentNode) =>
    [...scope.querySelectorAll<HTMLButtonElement>('button')].filter(b => textOf(b) === '去对话查看')

  it('主会话单笔待核实：整屏只有 1 个「去对话查看」，点它直接关面板回对话', async () => {
    const { host, close } = mountDirect(rememberedView({
      jobs: [{ id: 'SF-rev-main', state: 'uncertain', needsReview: true, error: 'PREVIOUS_OWNER_LOST', updatedAt: T0 }],
    }))
    const btns = goButtons(host)
    expect(btns).toHaveLength(1)
    await press(btns[0]!)
    expect(close).toHaveBeenCalledOnce()
  })

  it('工作会话单笔待核实：整屏只有 1 个「去对话查看」，点它切到该工作会话', async () => {
    const { host, close, openSession } = mountDirect(rememberedView({
      workers: [{ sessionId: 'w-rev', title: 'T3 · 登录核对', state: 'review' }],
      jobs: [{ id: 'SF-rev-w', state: 'uncertain', needsReview: true, error: 'PREVIOUS_OWNER_LOST', updatedAt: T0, sessionId: 'w-rev', worker: true }],
    }), { openSession: () => true })
    const btns = goButtons(host)
    expect(btns).toHaveLength(1)
    await press(btns[0]!)
    expect(openSession).toHaveBeenCalledWith('w-rev')
    expect(close).toHaveBeenCalledOnce()
  })

  it('刷新失败遮住顶部提示条时，任务行仍保留「去对话查看」，不会一个都没有', () => {
    const { host } = mountDirect(rememberedView({
      jobs: [{ id: 'SF-rev-err', state: 'uncertain', needsReview: true, error: 'PREVIOUS_OWNER_LOST', updatedAt: T0 }],
    }), { refreshError: '没收到 DSH 的答复' })
    expect(goButtons(host)).toHaveLength(1)
  })

  it('两笔待核实时顶部出「批量核实…」，两行各自保留「去对话查看」', () => {
    const { host } = mountDirect(rememberedView({
      workers: [
        { sessionId: 'w-1', title: '工作会话1', state: 'review' },
        { sessionId: 'w-2', title: '工作会话2', state: 'review' },
      ],
      jobs: [
        { id: 'SF-rev-1', state: 'uncertain', needsReview: true, updatedAt: T0, sessionId: 'w-1', worker: true },
        { id: 'SF-rev-2', state: 'uncertain', needsReview: true, updatedAt: T0 - 1000, sessionId: 'w-2', worker: true },
      ],
    }))
    expect(goButtons(host)).toHaveLength(2)
    expect(buttonNamed(host, '批量核实…').disabled).toBe(false)
  })
})

describe('3. 全面板与说明书统一「可发单」，配对复选框保持「允许 T3 发送和取消任务」', () => {
  it('连接与授权、管理连接概要、改权限单选和结果提示统一写「可发单」，不再出现「可以派任务」', async () => {
    let current = rememberedView()
    const dock = await mountRealDock({
      sessionId: ID,
      async respond(_id, action) {
        if (action.kind === 'remember') {
          current = rememberedView({
            allowSend: action.allowSend,
            remember: {
              ...current.remember!,
              grant: { ...current.remember!.grant!, write: action.allowSend },
            },
          })
        }
        return { ok: true, value: current }
      },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dlg = dock.dialog()
    await openDetails(dlg, '连接与授权')
    await openManage(dlg)

    expect(textOf(dlg.querySelector('.hb-header .hb-chip')!)).toBe('已连接 T3 · 可发单')
    expect(kvValue(dlg, '权限')).toContain('可发单')
    expect(kvValue(dlg, '记住权限')).toBe('可发单')
    expect(textOf(dlg)).not.toContain('可以派任务')

    await press(buttonNamed(dlg, '改权限'))
    const form = dlg.querySelector('[data-hb-remember-form="permission"]')!
    expect(textOf(form)).not.toContain('可以派任务')
    const writeRadio = fieldLabelled(form, '可发单')
    await press(writeRadio)
    await press(dlg.querySelector<HTMLElement>('[data-hb-action="confirm-remember"]')!)
    expect(textOf(dlg.querySelector('.hb-feedback')!)).toContain('可发单')
    expect(textOf(dlg)).not.toContain('可以派任务')
  })

  it('配对输码框的复选框默认不勾选', () => {
    const { host } = mountDirect(enabledLiveView({ sessionId: ID, pending: { id: 'p-1', code: '482913' } }))
    expect(fieldLabelled(host, '允许这个工具发送和取消任务').checked).toBe(false)
    expect(textOf(host)).toContain('勾选后这个工具可发单')

  })

  it('English guide names the connection status and the pairing checkbox', () => {
    const guide = readFileSync(resolve(process.cwd(), 'docs/LIVE-BRIDGE.md'), 'utf8')
    expect(guide).toContain('Can send jobs')
    expect(guide).toContain('Allow this tool to send and cancel tasks')
  })

  it('中文操作指南区分授权状态和配对复选框', () => {
    const guide = readFileSync(resolve(process.cwd(), 'docs/LIVE-BRIDGE.zh-CN.md'), 'utf8')
    expect(guide).toContain('可发单')
    expect(guide).toContain('允许这个工具发送和取消任务')
    expect(guide).not.toContain('可以派任务')
  })
})

describe('4. 「规则」按实际状态写，同一屏里「仅当前会话」最多说一次', () => {
  async function openAll(view: BridgeView) {
    const dock = await mountRealDock({
      sessionId: ID,
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dlg = dock.dialog()
    await openDetails(dlg, '连接与授权')
    const rules = await openDetails(dlg, '规则')
    return { dlg, rules }
  }

  it('未开并行：规则写仅限当前会话，整屏「仅当前会话」只出现 1 次', async () => {
    const { dlg, rules } = await openAll(rememberedView({
      parallel: { enabled: false, max: 4, effective: 0, available: true, running: 0, queued: 0, folders: false },
    }))
    expect(textOf(rules)).toContain('仅限当前会话')
    expect(textOf(dlg).match(/仅当前会话/g) ?? []).toHaveLength(1)
  })

  it('已开并行、未开自己选文件夹：规则不再写「仅限当前会话」，且整屏「仅当前会话」只出现 1 次', async () => {
    const { dlg, rules } = await openAll(rememberedView({
      parallel: { enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0, folders: false },
    }))
    expect(textOf(rules)).not.toContain('仅限当前会话')
    expect(textOf(rules)).toContain('同时派多笔')
    expect(textOf(dlg).match(/仅当前会话/g) ?? []).toHaveLength(1)
  })

  it('已开并行和「T3 可以自己选文件夹」：规则写清可自己选文件夹，整屏不出现「仅当前会话」也不重复范围', async () => {
    const { dlg, rules } = await openAll(rememberedView({
      parallel: { enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0, folders: true },
    }))
    expect(textOf(rules)).not.toContain('仅限当前会话')
    expect(textOf(rules)).toContain('自己选文件夹')
    expect(textOf(dlg)).not.toContain('仅当前会话')
    expect(textOf(dlg).match(/当前会话和 T3 自己开的会话/g) ?? []).toHaveLength(1)
  })
})

describe('5. 未启用桥接且没有历史任务时，不先露空「任务」区', () => {
  it.each([
    ['未启用且可启用', liveView({ sessionId: ID, enabled: false, jobs: [] })],
    ['未启用且未切到智能订阅模型', liveView({ sessionId: ID, enabled: false, available: false, provider: 'other', model: 'm1', jobs: [] })],
  ])('%s：不渲染空任务区', async (_label, view) => {
    const dock = await mountRealDock({
      sessionId: ID,
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    expect(dock.dialog().querySelector('.hb-jobs-section')).toBeNull()
    expect(textOf(dock.dialog())).not.toContain('还没有任务')
  })

  it('未启用但有历史任务时，仍展示任务区', async () => {
    const view = liveView({
      sessionId: ID,
      enabled: false,
      jobs: [{ id: 'SF-hist-1', state: 'completed', updatedAt: T0 }],
    })
    const dock = await mountRealDock({
      sessionId: ID,
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    expect(dock.dialog().querySelector('.hb-jobs-section')).not.toBeNull()
    expect(textOf(dock.dialog())).toContain('SF-hist-1')
  })

  it('启用后即使暂无任务，仍展示空任务提示', async () => {
    const view = enabledLiveView({ sessionId: ID, jobs: [] })
    const dock = await mountRealDock({
      sessionId: ID,
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    expect(dock.dialog().querySelector('.hb-jobs-section')).not.toBeNull()
    expect(textOf(dock.dialog())).toContain('还没有任务')
  })
})

describe('6. 点「刷新状态」拿到新状态后收掉复制等非错误提示，出错提示留着', () => {
  it('复制 T3 配置后点刷新成功收掉「已复制T3 配置。」；刷新失败时不收掉', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    onTestFinished(() => { Reflect.deleteProperty(navigator, 'clipboard') })

    const view = rememberedView()
    let failNextRead = true
    let reads = 0
    const dock = await mountRealDock({
      sessionId: ID,
      async respond(_id, action) {
        if (action.kind === 'read' && ++reads > 1 && failNextRead) {
          throw new Error('HOST_NOT_LOADED')
        }
        return { ok: true, value: view }
      },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dlg = dock.dialog()
    await openManage(dlg)
    await press(buttonNamed(dlg, '复制T3 配置'))
    expect(textOf(dlg.querySelector('.hb-feedback')!)).toContain('已复制T3 配置。')

    // 刷新失败：旧提示保留并显示刷新失败
    await press(buttonNamed(dlg, '刷新状态'))
    expect(textOf(dlg)).toContain('刷新失败')
    expect(textOf(dlg.querySelector('.hb-feedback')!)).toContain('已复制T3 配置。')

    // 刷新拿到新状态：旧「已复制…」提示收掉
    failNextRead = false
    await press(buttonNamed(dlg, '刷新状态'))
    expect(textOf(dlg.querySelector('.hb-feedback')!)).not.toContain('已复制')
  })

  it('复制完整连接名后点刷新拿到新状态，「已复制完整连接名。」一并收掉', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    onTestFinished(() => { Reflect.deleteProperty(navigator, 'clipboard') })

    const view = enabledLiveView({ sessionId: ID, connected: false })
    const dock = await mountRealDock({
      sessionId: ID,
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dlg = dock.dialog()
    await press(buttonNamed(dlg, '复制连接名'))
    expect(textOf(dlg)).toContain('已复制完整连接名。')

    await press(buttonNamed(dlg, '刷新状态'))
    expect(textOf(dlg)).not.toContain('已复制完整连接名。')
  })

  it('出错提示在点刷新拿到新状态后继续留着', async () => {
    const view = rememberedView()
    const dock = await mountRealDock({
      sessionId: ID,
      async respond(_id, action) {
        if (action.kind === 'disable') throw new Error('CLOSED')
        return { ok: true, value: view }
      },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dlg = dock.dialog()
    await openManage(dlg)
    await press(buttonNamed(dlg, '停用并撤销全部授权'))
    await press(buttonNamed(dlg, '确认停用'))
    expect(textOf(dlg.querySelector('[role="alert"]')!)).toContain('停用桥接：桥接插件没在运行')

    await press(buttonNamed(dlg, '刷新状态'))
    expect(textOf(dlg.querySelector('[role="alert"]')!)).toContain('停用桥接：桥接插件没在运行')
  })
})
