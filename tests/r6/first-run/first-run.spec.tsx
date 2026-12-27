// @vitest-environment jsdom
/**
 * R6 B09 · First-run & returning-user walkthroughs on the real mounted
 * `client/index.tsx` + `remote.ts` + `BridgePanel` + `TraceView` stack.
 *
 * - Zero mocked UI child components, zero mocked `remote.ts`.
 * - Zero forged `isTrusted` events, zero real task submissions.
 */
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BridgeView, PanelAction } from '../../../src/client/BridgePanel.tsx'
import {
  LINK_NAME,
  StepTracker,
  T0,
  buttonNamed,
  completedTrace,
  dispatchKey,
  enabledLiveView,
  fieldLabelled,
  hasButton,
  kvValue,
  liveView,
  mountRealDock,
  openManage,
  press,
  settleMicrotasks,
  textOf,
  traceMetric,
  typeNative,
  type MountedDock,
} from './harness.tsx'

const docks: MountedDock[] = []

afterEach(async () => {
  while (docks.length > 0) {
    await docks.pop()?.dispose()
  }
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function createDock(opts: Parameters<typeof mountRealDock>[0]): Promise<MountedDock> {
  const dock = await mountRealDock(opts)
  docks.push(dock)
  return dock
}

describe('B09 · 流程一：普通用户未配对 → 启用 → 复制连接名 → 请求到达 → 拒绝/替换', () => {
  it('真实挂载入口到拒绝配对全流程：记录必需步数、等待码不泄露、合成事件被 isTrusted 拦截且拒绝仅需 1 步', async () => {
    vi.useFakeTimers()
    const scrollSpy = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollSpy,
    })

    const clipboardWrite = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWrite },
    })

    let state: BridgeView = liveView()
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      async respond(sessionId, action) {
        if (action.kind === 'enable') {
          state = enabledLiveView({ sessionId })
        } else if (action.kind === 'pair') {
          if (action.accept) {
            throw new Error('TEST GUARD: synthetic live accept must never reach host')
          }
          state = enabledLiveView({ sessionId, pending: undefined })
        }
        return { ok: true, value: state }
      },
    })

    // 初始未点击前零轮询、入口仅展示紧凑标签
    expect(dock.calls).toHaveLength(0)
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接')
    expect(dock.trigger().getAttribute('aria-haspopup')).toBe('dialog')
    expect(dock.trigger().getAttribute('aria-expanded')).toBe('false')
    expect(dock.dialog().hasAttribute('open')).toBe(false)

    // 第 1 步：点击「桥接」打开对话框
    const tracker = new StepTracker()
    await dock.openModal(tracker)
    expect(dock.dialog().hasAttribute('open')).toBe(true)
    expect(dock.trigger().getAttribute('aria-expanded')).toBe('true')
    expect(dock.calls.map(c => c.action)).toEqual([{ kind: 'read' }])

    const initialText = textOf(dock.dialog())
    expect(initialText).toContain('真实订阅 · 仅当前会话')
    expect(initialText).toContain('Flash 1214 · 智能订阅')
    expect(initialText).toContain('已关闭（默认）')
    expect(initialText).toContain('未连接')
    expect(hasButton(dock.dialog(), '确认配对')).toBe(false)
    expect(buttonNamed(dock.dialog(), '启用桥接').disabled).toBe(true)

    // 校验别名保护：疑似密钥或超长别名不得启用
    const aliasInput = fieldLabelled(dock.dialog(), '会话别名')
    await typeNative(aliasInput, 'sk-fake000000000000')
    expect(dock.dialog().querySelector('[role="alert"]')?.textContent).toContain('这看起来像密钥或令牌')
    expect(buttonNamed(dock.dialog(), '启用桥接').disabled).toBe(true)
    await typeNative(aliasInput, '测'.repeat(33))
    expect(textOf(dock.dialog())).toContain('别名最多 32 个字符')
    expect(buttonNamed(dock.dialog(), '启用桥接').disabled).toBe(true)

    // 第 2 步：一键快捷填入「日常调试」
    await press(buttonNamed(dock.dialog(), '日常调试'), tracker)
    expect(aliasInput.value).toBe('日常调试')
    expect(buttonNamed(dock.dialog(), '启用桥接').disabled).toBe(false)

    // 第 3 步：点击「启用桥接」
    await press(buttonNamed(dock.dialog(), '启用桥接'), tracker)
    expect(dock.calls.at(-1)?.action).toEqual({ kind: 'enable', alias: '日常调试' })
    expect(textOf(dock.dialog())).toContain('已启用桥接。')
    expect(textOf(dock.dialog())).toContain(LINK_NAME)
    expect(textOf(dock.dialog())).toContain('T3 发起配对后，这里会出现输码框（约 10 分钟有效）')
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 等待配对')

    // 第 4 步：点击「复制连接名」（剪贴板成功路径）
    await press(buttonNamed(dock.dialog(), '复制连接名'), tracker)
    expect(clipboardWrite).toHaveBeenCalledWith(LINK_NAME)
    expect(textOf(dock.dialog())).toContain('已复制完整连接名。')
    // 首次启用并拿到连接名共需 4 次点击（开面板 -> 快捷别名 -> 启用 -> 复制）
    expect(tracker.count).toBe(4)

    // 剪贴板不可用时的降级选中路径（WebView 拒绝剪贴板）
    clipboardWrite.mockRejectedValueOnce(new Error('clipboard denied'))
    await press(buttonNamed(dock.dialog(), '复制连接名'))
    expect(textOf(dock.dialog())).toContain('已选中完整连接名，请按 Ctrl+C 复制。')
    expect(window.getSelection()?.toString()).toBe(LINK_NAME)

    // 模拟 T3 发起 bridge_pair，轮询发现待确认请求：自动滚入可见区但不抢占当前焦点
    const refreshBtn = buttonNamed(dock.dialog(), '刷新状态')
    act(() => { refreshBtn.focus() })
    expect(document.activeElement).toBe(refreshBtn)

    state = enabledLiveView({
      sessionId: 'r6-first-run-session',
      pending: { id: 'pair-req-1', code: '739154' },
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS)
      await settleMicrotasks()
    })

    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 待确认配对')
    expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }))
    expect(document.activeElement).toBe(refreshBtn)

    // 面板绝不泄露 6 位校验码；默认只读、默认不勾选 12 小时；确认按钮禁用
    const promptText = textOf(dock.dialog())
    expect(promptText).toContain('T3 请求配对')
    expect(promptText).toContain('等待码有效约 10 分钟')
    expect(promptText).not.toContain('739154')
    expect(fieldLabelled(dock.dialog(), '允许 T3 发送和取消任务').checked).toBe(false)
    expect(fieldLabelled(dock.dialog(), '本次保持连接 12 小时').checked).toBe(false)
    expect(buttonNamed(dock.dialog(), '确认配对').disabled).toBe(true)

    // 安全边界：绝不伪造 isTrusted。真实 live 模式下合成输入/勾选/点击会被 byPerson 拦截清空
    const codeInput = fieldLabelled(dock.dialog(), 'T3 显示的校验码')
    await typeNative(codeInput, '739154')
    expect(codeInput.value).toBe('')
    expect(textOf(dock.dialog())).toContain('检测到不是你亲手完成的输入或点击，已清空')
    await press(fieldLabelled(dock.dialog(), '允许 T3 发送和取消任务'))
    expect(fieldLabelled(dock.dialog(), '允许 T3 发送和取消任务').checked).toBe(false)
    await press(fieldLabelled(dock.dialog(), '本次保持连接 12 小时'))
    expect(fieldLabelled(dock.dialog(), '本次保持连接 12 小时').checked).toBe(false)
    expect(buttonNamed(dock.dialog(), '确认配对').disabled).toBe(true)

    // 拒绝配对不需要输码也不需要 isTrusted，1 步即可拒绝且绝不携带 extended
    const rejectTracker = new StepTracker()
    await press(buttonNamed(dock.dialog(), '拒绝'), rejectTracker)
    expect(rejectTracker.count).toBe(1)
    const pairCall = dock.calls.find(c => c.action.kind === 'pair')?.action
    expect(pairCall).toEqual({ kind: 'pair', id: 'pair-req-1', accept: false, allowSend: false })
    expect('extended' in (pairCall as Record<string, unknown>)).toBe(false)
    expect(textOf(dock.dialog())).toContain('已拒绝该配对请求。')
    expect(hasButton(dock.dialog(), '确认配对')).toBe(false)
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 等待配对')
  })

  it('配对请求被新请求替换时重置旧提示与内联确认，绝不把旧交互带到新请求', async () => {
    vi.useFakeTimers()
    let state = enabledLiveView({
      pending: { id: 'req-old', code: '112233' },
      jobs: [{ id: 'job-run-old', state: 'running', updatedAt: T0 }],
    })
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      respond: async () => ({ ok: true, value: state }),
    })

    await dock.openModal()
    // 触发旧的反馈和任务取消确认
    await press(buttonNamed(dock.dialog(), '取消任务'))
    expect(hasButton(dock.dialog(), '确认取消')).toBe(true)

    // 轮询收到新配对请求 req-new：旧内联确认应自动关闭
    state = enabledLiveView({
      pending: { id: 'req-new', code: '998877' },
      jobs: [{ id: 'job-run-old', state: 'running', updatedAt: T0 }],
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS)
      await settleMicrotasks()
    })
    expect(hasButton(dock.dialog(), '确认取消')).toBe(false)
    expect(textOf(dock.dialog())).not.toContain('998877')
    expect(textOf(dock.dialog())).not.toContain('112233')
  })

  it('子代理会话不显示桥接入口且零请求；设置页说明可见且包含真实订阅与安全边界', async () => {
    const dock = await createDock({
      sessionId: 'subagent-child-1',
      subagents: new Set(['subagent-child-1']),
      respond: async () => ({ ok: true, value: liveView({ sessionId: 'subagent-child-1' }) }),
    })
    expect(dock.container.innerHTML).toBe('')
    expect(dock.calls).toHaveLength(0)

    await dock.renderSettings()
    const help = textOf(dock.container)
    expect(help).toContain('Harness Bridge · 本地会话桥接')
    expect(help).toContain('Flash 1214 · 智能订阅')
    expect(help).toContain('等待码约 10 分钟')
    expect(help).toContain('本次保持连接 12 小时')
    expect(help).toContain('仅本机 DSH 所有者')
    expect(help).toContain('子代理会话不显示入口')
  })
})

describe('B09 · 流程二：已记住本机（remembered）无需输码、自动重连与随时撤销', () => {
  it('已记住本机未连接时展示「随时可用 · T3 发单时自动连上」、零输码提示、零过期噪音；连上后状态一致，撤销在「管理连接」中两步可达', async () => {
    vi.useFakeTimers()
    let state: BridgeView = enabledLiveView({
      remembered: true,
      connected: false,
      allowSend: true,
      // 即便宿主带入过去时间戳，已记住本机也不得误报「授权已到期」
      expiresAt: Date.now() - 60_000,
      jobs: [{ id: 'SF-ccf4d5aa', state: 'completed', updatedAt: T0, trace: completedTrace('SF-ccf4d5aa', T0) }],
    })

    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      async respond(_sessionId, action) {
        if (action.kind === 'disconnect') {
          // Matches real `desktop.ts`: revoking a remembered device also disables the binding (`enabled: false`).
          state = liveView({ enabled: false, remembered: false, connected: false, allowSend: false, jobs: state.jobs })
        } else if (action.kind === 'disable') {
          state = liveView({ enabled: false, remembered: false, connected: false, allowSend: false, jobs: state.jobs })
        }
        return { ok: true, value: state }
      },
    })

    await dock.openModal()
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 已记住本机')
    // The hover title is on the label; the button's own name never repeats a phrase.
    expect(dock.trigger().querySelector('.hb-open-text')?.getAttribute('title')).toContain('T3 任务桥接：让 T3 往这个会话派活 · 已记住本机')
    expect(dock.trigger().hasAttribute('title')).toBe(false)
    expect(textOf(dock.trigger()).match(/已记住本机/g)).toHaveLength(1)

    const text = textOf(dock.dialog())
    expect(text).toContain('已记住本机 · 仅当前会话')
    // U1: ready on demand is the primary state; "no active client" is only the supplement.
    expect(text).toContain('随时可用 · T3 发单时自动连上')
    expect(text).toContain('现在没有 T3 连着')
    expect(text).not.toContain('当前未连接')
    expect(text).not.toContain('当前已断开')
    expect(text).toContain('可发单')
    expect(text).toContain('上次成功')
    expect(text).toContain('随时可用 · T3 发单时自动连上')
    // 绝不出现要求输码、bridge_pair、5 分钟/30 分钟/12 小时或过期字样
    expect(text).not.toContain('校验码输入框')
    expect(text).not.toContain('调用 bridge_pair')
    expect(text).not.toContain('空闲 5 分钟')
    expect(text).not.toContain('本次保持连接 12 小时')
    expect(text).not.toContain('授权已到期')
    expect(text).not.toContain('授权已失效')
    // Management stays out of the way until asked for; then revoke is there and disconnect is not.
    expect(hasButton(dock.dialog(), '撤销本机授权')).toBe(false)
    expect(hasButton(dock.dialog(), '管理连接')).toBe(true)
    await openManage(dock.dialog())
    expect(hasButton(dock.dialog(), '撤销本机授权')).toBe(true)
    expect(hasButton(dock.dialog(), '断开连接')).toBe(false)
    await dispatchKey(buttonNamed(dock.dialog(), '撤销本机授权'), 'Escape')
    expect(dock.dialog().hasAttribute('open')).toBe(true)
    expect(hasButton(dock.dialog(), '撤销本机授权')).toBe(false)
    expect(document.activeElement).toBe(buttonNamed(dock.dialog(), '管理连接'))

    // T3 下次自动连接上后，轮询更新为已连接，依然无过期提示
    state = { ...state, connected: true }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS)
      await settleMicrotasks()
    })
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 已连接')
    expect(textOf(dock.dialog())).toContain('已连接')
    expect(textOf(dock.dialog())).toContain('已记住本机 · 仅当前会话')
    expect(textOf(dock.dialog())).toContain('可发单')
    expect(textOf(dock.dialog())).not.toContain('到期')

    // 3 步：「管理连接」→「撤销本机授权」→「确认撤销」（危险操作需就地二次确认）
    const revokeTracker = new StepTracker()
    await openManage(dock.dialog(), revokeTracker)
    await press(buttonNamed(dock.dialog(), '撤销本机授权'), revokeTracker)
    await press(buttonNamed(dock.dialog(), '确认撤销'), revokeTracker)
    expect(revokeTracker.count).toBe(3)
    expect(dock.calls.at(-1)?.action).toEqual({ kind: 'disconnect' })
    expect(textOf(dock.dialog())).toContain('已撤销本机授权并断开连接')
    expect(hasButton(dock.dialog(), '撤销本机授权')).toBe(false)
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接')
  })

  it('已记住本机点击「停用桥接」同时撤销长期授权并停止后台轮询', async () => {
    vi.useFakeTimers()
    let state: BridgeView = enabledLiveView({
      remembered: true,
      connected: true,
      allowSend: false,
    })
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      async respond(_sessionId, action) {
        if (action.kind === 'disable') {
          state = liveView({ enabled: false, remembered: false, connected: false, allowSend: false })
        }
        return { ok: true, value: state }
      },
    })

    await dock.openModal()
    expect(textOf(dock.dialog())).toContain('只能查看')
    await openManage(dock.dialog())
    await press(buttonNamed(dock.dialog(), '停用桥接'))
    await press(buttonNamed(dock.dialog(), '确认停用'))
    expect(textOf(dock.dialog())).toContain('已停用桥接并撤销本机授权')

    const callsAfterDisable = dock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS * 5)
      await settleMicrotasks()
    })
    expect(dock.calls.length).toBe(callsAfterDisable)
  })
})

describe('B09 · 流程三：只读 / 发送区分与已连接后两步内查结果与真实线路', () => {
  it('只读连接明确说明不可发单及升级发送的步骤', async () => {
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          connected: true,
          allowSend: false,
          expiresAt: Date.now() + 20 * 60_000,
        }),
      }),
    })

    await dock.openModal()
    const text = textOf(dock.dialog())
    expect(text).toContain('已连接 T3 · 只能查看')
    expect(text).toContain('只能查看')
    expect(text).toContain('默认（空闲 5 分钟 / 累计 30 分钟）')
    expect(text).toContain('先「断开连接」后重新配对并勾选发送权限')
    expect(text).toContain('当前连接只能查看，T3 不能发单。')
    expect(dock.dialog().querySelector('.hb-banner--armed')).toBeNull()
  })

  it('已连接可发单态：1 步打开即见结果摘要与真实线路，第 2 步展开 TraceView 看完整分段耗时（无需浏览器）', async () => {
    // A reading Smart Flash still trusts: checked a moment ago, window not yet reset.
    const checkedAt = Date.now() - 5_000
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          connected: true,
          allowSend: true,
          extended: true,
          expiresAt: Date.now() + 11 * 3_600_000,
          jobs: [
            {
              id: 'SF-ccf4d5aa',
              state: 'completed',
              updatedAt: T0 + 1806,
              trace: completedTrace('SF-ccf4d5aa', T0),
            },
          ],
          route: {
            simulation: false,
            protocol: 1,
            mode: 'auto',
            lastUsed: 'go-1',
            lastReceipt: { route: 'go', endpointId: 'go-1', state: 'ok', input: 420, output: 88 },
            auxiliary: { route: 'ollama', endpointId: 'ollama-title', purpose: 'title', state: 'ok' },
            meters: {
              go: {
                eligible: true,
                checkedAt,
                windows: [{ key: 'rolling', percent: 18, resetsAt: new Date(checkedAt + 3_600_000).toISOString(), status: 'ok' }],
              },
              ollama: {
                eligible: false,
                reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE',
                checkedAt,
              },
            },
          } as BridgeView['route'],
        }),
      }),
    })

    const tracker = new StepTracker()
    // 第 1 步：点击入口打开面板
    await dock.openModal(tracker)
    expect(tracker.count).toBe(1)

    const panelText = textOf(dock.dialog())
    // 发送态告警升级与 12 小时时长明确展示
    expect(textOf(dock.dialog().querySelector('.hb-header .hb-chip')!)).toBe('已连接 T3 · 可发单')
    expect(panelText).toContain('发单会用订阅额度')
    expect(panelText).toContain('本次保持 12 小时')
    expect(panelText).toContain('断开、停用或重启即失效')

    // 1 步内可见上次成功任务结果与真实线路/回执/用量（辅助请求不混入主任务）
    expect(kvValue(dock.dialog(), '上次成功')).toContain('SF-ccf4d5aa')
    expect(panelText).toContain('智能路由（只读）')
    expect(kvValue(dock.dialog(), '模式')).toBe('自动选择')
    expect(kvValue(dock.dialog(), '在途')).toBe('无')
    expect(kvValue(dock.dialog(), '最近派发')).toBe('go-1')
    expect(kvValue(dock.dialog(), '上次回执')).toBe('go-1 · 已完成')
    expect(panelText).toContain('OpenCode Go')
    // Go reports 18% used: 82% is left, and the bar shows what is left.
    expect(panelText).toContain('5 小时 剩余 82%')
    expect(panelText).not.toContain('读数已过期')
    expect(panelText).not.toContain('读数已过期')
    const goBar = dock.dialog().querySelector('.hb-meter .hb-bar-fill') as HTMLElement
    expect(goBar.style.width).toBe('82%')
    expect(panelText).toContain('Ollama Cloud')
    expect(panelText).toContain('已用完')
    // Ollama sent no balance: said so, never shown as US$0.00.
    expect(panelText).toContain('余额未报告')
    expect(panelText).not.toContain('US$0.00')
    expect(panelText).not.toContain('ollama-title')

    // 第 2 步：点击 TraceView 展开按钮查看排队与执行分离的完整时间线
    const traceToggle = dock.dialog().querySelector('button.hb-trace-toggle') as HTMLButtonElement
    expect(traceToggle).toBeInstanceOf(HTMLButtonElement)
    expect(traceToggle.getAttribute('aria-expanded')).toBe('false')
    await press(traceToggle, tracker, '展开时间线')
    expect(tracker.count).toBe(2)
    expect(traceToggle.getAttribute('aria-expanded')).toBe('true')

    const traceRoot = dock.dialog().querySelector('.hb-trace')!
    // 收起时一行给出排队与执行耗时；展开后分段给出首字耗时
    expect(textOf(traceRoot.querySelector('.hb-trace-line')!)).toContain('排队 120 ms')
    expect(textOf(traceRoot.querySelector('.hb-trace-line')!)).toContain('执行 1.69 秒')
    expect(textOf(traceRoot)).toContain('首字耗时 360 ms')
    expect(textOf(traceRoot)).toContain('任务已完成，可在当前 DSH 会话中查看最终回复。')
  })

  it('真实桥接模式下屏蔽带模拟标记的用量数据，且不展示付费预算字段', async () => {
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          connected: true,
          allowSend: false,
          route: {
            simulation: true,
            mode: 'auto',
            budget: { active: true, available: 99 },
            meters: { go: { simulated: true, windows: [{ label: '5h', used: 0.25 }] } },
          },
        }),
      }),
    })

    await dock.openModal()
    const text = textOf(dock.dialog())
    expect(text).toContain('这份用量没经订阅服务核实，先不显示。')
    expect(text).not.toContain('付费额度')
    expect(text).not.toContain('99')
  })
})

describe('B09 · 流程四：断开、两步取消任务与待核实任务的 isTrusted 保护', () => {
  it('活动任务两步取消：先聚焦安全项「保留任务」，确认后依次反馈取消未确认 → 停止中 → 已取消', async () => {
    vi.useFakeTimers()
    let jobState: 'running' | 'cancelling' | 'cancelled' = 'running'
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      async respond(_sessionId, action) {
        return {
          ok: true,
          value: enabledLiveView({
            connected: true,
            allowSend: true,
            jobs: [{
              id: 'SF-live-run-1',
              state: jobState,
              updatedAt: T0 + 500,
              trace: {
                id: 'SF-live-run-1',
                state: jobState,
                steps: [
                  { phase: 'queued', at: T0 },
                  { phase: 'running', at: T0 + 100 },
                  ...(jobState === 'cancelling' || jobState === 'cancelled'
                    ? [{ phase: 'cancelling', at: T0 + 400 }]
                    : []),
                  ...(jobState === 'cancelled' ? [{ phase: 'cancelled', at: T0 + 700 }] : []),
                ],
              },
            }],
          }),
        }
      },
    })

    await dock.openModal()
    // 第 1 步：点「取消任务」，内联确认默认把焦点落在安全的「保留任务」
    await press(buttonNamed(dock.dialog(), '取消任务'))
    expect(document.activeElement).toBe(buttonNamed(dock.dialog(), '保留任务'))

    // Esc 退出内联确认，对话框不关闭且不发 cancel 请求
    await dispatchKey(dock.dialog().querySelector('.hb-panel')!, 'Escape')
    expect(dock.dialog().hasAttribute('open')).toBe(true)
    expect(hasButton(dock.dialog(), '确认取消')).toBe(false)
    expect(dock.calls.some(c => c.action.kind === 'cancel')).toBe(false)

    // 再次打开并点「确认取消」：运行时尚未确认前必须明确提示「取消未确认」
    await press(buttonNamed(dock.dialog(), '取消任务'))
    await press(buttonNamed(dock.dialog(), '确认取消'))
    expect(dock.calls.at(-1)?.action).toEqual({ kind: 'cancel', id: 'SF-live-run-1' })
    expect(textOf(dock.dialog())).toContain('取消未确认：请求已送达主控，等待运行时确认。')
    expect(hasButton(dock.dialog(), '重新发送取消')).toBe(true)

    // 轮询变为 cancelling -> 取消中
    jobState = 'cancelling'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS)
      await settleMicrotasks()
    })
    expect(textOf(dock.dialog())).toContain('运行时已收到取消请求，正在停止…')
    expect(hasButton(dock.dialog(), '重新发送取消')).toBe(false)

    // 轮询变为 cancelled -> 已取消
    jobState = 'cancelled'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS)
      await settleMicrotasks()
    })
    expect(textOf(dock.dialog())).toContain('已取消（运行时已确认）。')
  })

  it('取消发出前任务已完成或取消 RPC 失败时均如实反馈', async () => {
    let mode: 'completed-race' | 'fail' = 'completed-race'
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      async respond(_sessionId, action) {
        if (action.kind === 'cancel') {
          if (mode === 'fail') return { ok: false, error: new Error('CLOSED') }
          return {
            ok: true,
            value: enabledLiveView({
              connected: true,
              allowSend: true,
              jobs: [
                { id: 'SF-race-1', state: 'completed', updatedAt: T0 + 900 },
                { id: 'SF-fail-2', state: 'queued', updatedAt: T0 + 100 },
              ],
            }),
          }
        }
        return {
          ok: true,
          value: enabledLiveView({
            connected: true,
            allowSend: true,
            jobs: [
              { id: 'SF-race-1', state: 'running', updatedAt: T0 + 200 },
              { id: 'SF-fail-2', state: 'queued', updatedAt: T0 + 100 },
            ],
          }),
        }
      },
    })

    await dock.openModal()
    const rows = [...dock.dialog().querySelectorAll('li.hb-job')]
    await press(buttonNamed(rows[0]!, '取消任务'))
    await press(buttonNamed(rows[0]!, '确认取消'))
    expect(textOf(dock.dialog())).toContain('取消未生效：任务在取消前已完成。')

    mode = 'fail'
    await press(buttonNamed(dock.dialog(), '取消任务'))
    await press(buttonNamed(dock.dialog(), '确认取消'))
    expect(textOf(dock.dialog())).toContain('取消请求：桥接插件没在运行')
  })

  it('待核实任务（uncertain + needsReview）解除暂停时焦点先落「暂不解除」，且合成点击被 isTrusted 拦截', async () => {
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          connected: false,
          jobs: [{
            id: 'SF-uncertain-1',
            state: 'uncertain',
            updatedAt: T0 + 300,
            needsReview: true,
            trace: {
              id: 'SF-uncertain-1',
              state: 'uncertain',
              error: 'PREVIOUS_OWNER_LOST',
              steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 80 }],
            },
          }],
        }),
      }),
    })

    await dock.openModal()
    expect(textOf(dock.dialog())).toContain('当前已断开，有待核实任务')
    expect(textOf(dock.dialog())).toContain('切勿重发')

    await press(buttonNamed(dock.dialog(), '已停止，继续会话…'))
    expect(document.activeElement).toBe(buttonNamed(dock.dialog(), '暂不解除'))

    // 不伪造 isTrusted：合成点击确认解除必须被拦截，绝不发 reconcile 请求
    await press(buttonNamed(dock.dialog(), '我看过了，已停止'))
    expect(dock.calls.some(c => c.action.kind === 'reconcile')).toBe(false)
    expect(textOf(dock.dialog())).toContain('只有你亲手点击才能解除暂停。')
  })
})
