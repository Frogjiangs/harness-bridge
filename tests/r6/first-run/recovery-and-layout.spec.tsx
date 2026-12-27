// @vitest-environment jsdom
/**
 * R6 B09 / C06 · Disconnect/timeout recovery, Chinese IME & keyboard safety,
 * scrollable modal layout, theme/narrow/no-drag CSS contract, and diagnostics
 * discoverability on the real mounted `client/index.tsx` + `remote.ts` +
 * `BridgePanel` + `TraceView` stack.
 *
 * - Zero mocked UI child components, zero mocked `remote.ts`.
 * - Zero forged `isTrusted` events, zero real submissions.
 */
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BridgeView, JobTrace } from '../../../src/client/BridgePanel.tsx'
import {
  FULL_HOST_NO_FLASH,
  FULL_HOST_READY,
  T0,
  buttonNamed,
  completedTrace,
  dispatchKey,
  enabledLiveView,
  endIme,
  fieldLabelled,
  hasButton,
  kvValue,
  liveView,
  loadMergedClientCss,
  mountRealDock,
  openManage,
  press,
  settleMicrotasks,
  startIme,
  textOf,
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

describe('B09 · 断线、到期、超时与恢复提示（含真实 TraceView 与通道错误）', () => {
  it('面板打开期间授权过期断开：区分到期与完成，明确提示不会静默重授且复用原编号', async () => {
    vi.useFakeTimers()
    let state: BridgeView = enabledLiveView({
      connected: true,
      allowSend: true,
      expiresAt: Date.now() - 5_000,
    })
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      respond: async () => ({ ok: true, value: state }),
    })

    await dock.openModal()
    expect(textOf(dock.dialog())).toContain('授权已到期')
    expect(textOf(dock.dialog())).toContain('授权已失效')

    state = enabledLiveView({ connected: false, allowSend: false })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS)
      await settleMicrotasks()
    })

    const text = textOf(dock.dialog())
    expect(text).toContain('当前已断开 · 授权失效')
    expect(text).toContain('不会静默重授')
    expect(text).toContain('复用原编号')
    expect(text).toContain('勿重发')
  })

  it('上次任务完成后短客户端退出 vs 仍有在途任务时断线：给出不同且不误导的恢复提示', async () => {
    const cleanDock = await createDock({
      sessionId: 'r6-clean-done',
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          sessionId: 'r6-clean-done',
          connected: false,
          jobs: [{ id: 'SF-done-1', state: 'completed', updatedAt: T0 }],
        }),
      }),
    })
    await cleanDock.openModal()
    const cleanText = textOf(cleanDock.dialog())
    expect(cleanText).toContain('当前已断开')
    expect(cleanText).toContain('上次成功')
    expect(cleanText).toContain('SF-done-1')
    expect(cleanText).toContain('上次任务已完成，当前连接已结束')
    expect(cleanText).toContain('无需重发已完成任务')

    const activeDock = await createDock({
      sessionId: 'r6-mid-flight',
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          sessionId: 'r6-mid-flight',
          connected: false,
          jobs: [{ id: 'SF-active-1', state: 'running', updatedAt: T0 + 200 }],
        }),
      }),
    })
    await activeDock.openModal()
    const activeText = textOf(activeDock.dialog())
    expect(activeText).toContain('T3 没连着，仍有任务在跑。断开不等于完成，以任务状态为准。')
    expect(activeText).toContain('当前已断开，仍有任务未结束')
    expect(activeText).toContain('勿换号重发')
  })

  it('真实内嵌 TraceView：超时不计为成功、缺失时间戳标未知不按 0 计、私密原始错误被屏蔽', async () => {
    const traces: JobTrace[] = [
      {
        id: 'SF-timeout-conflict',
        state: 'completed',
        error: 'TIMEOUT',
        steps: [
          { phase: 'queued', at: T0 },
          { phase: 'running', at: T0 + 150 },
          { phase: 'completed', at: T0 + 12_000 },
        ],
      },
      {
        id: 'SF-gap-missing',
        state: 'uncertain',
        error: 'E_LINK_TIMEOUT',
        gap: true,
        steps: [
          { phase: 'queued', at: 0 },
          { phase: 'running', at: T0 + 300 },
        ],
      },
      {
        id: 'SF-secret-err',
        state: 'failed',
        error: 'raw secret prompt Bearer sk-supersecret9999999 C:\\Users\\bob\\private.txt',
        steps: [
          { phase: 'queued', at: T0 },
          { phase: 'failed', at: T0 + 50 },
        ],
      },
    ]

    const dock = await createDock({
      sessionId: 'r6-trace-recovery',
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          sessionId: 'r6-trace-recovery',
          connected: true,
          jobs: traces.map((trace, i) => ({
            id: trace.id,
            state: trace.state,
            updatedAt: T0 + (3 - i) * 1000,
            trace,
          })),
        }),
      }),
    })

    await dock.openModal()
    const traceRoots = [...dock.dialog().querySelectorAll('.hb-trace')]
    expect(traceRoots).toHaveLength(3)

    // 1. completed + TIMEOUT 冲突：绝不显示为成功，展开后明确指引先核对不重发
    const toggle0 = traceRoots[0]!.querySelector('button.hb-trace-toggle') as HTMLButtonElement
    // 收起时一行不画状态，冲突在展开后的说明里给出
    expect(textOf(traceRoots[0]!)).not.toContain('成功')
    await press(toggle0)
    expect(textOf(traceRoots[0]!)).toContain('记录包含超时，不能视作成功。请勿自动重发')

    // 2. 缺失/非法时间戳（at: 0）与 gap：标为「未知」，不得伪造成 0 ms
    const toggle1 = traceRoots[1]!.querySelector('button.hb-trace-toggle') as HTMLButtonElement
    await press(toggle1)
    const gapText = textOf(traceRoots[1]!)
    expect(gapText).toContain('中间有记录缺失')
    expect(gapText).toContain('不按 0 计')
    expect(gapText).toContain('本地连接响应超时')
    expect(gapText).toContain('请勿重发')
    expect(gapText).not.toContain('0 ms')

    // 3. 未公开原始错误字串：TraceView 必须按白名单隐藏原始正文、密钥与路径
    const toggle2 = traceRoots[2]!.querySelector('button.hb-trace-toggle') as HTMLButtonElement
    await press(toggle2)
    const secretText = textOf(traceRoots[2]!)
    expect(secretText).toContain('未公开错误原因（原始详情已隐藏）')
    expect(secretText).not.toContain('sk-supersecret9999999')
    expect(secretText).not.toContain('raw secret prompt')
    expect(secretText).not.toContain('bob')
  })

  it('真实 remote.ts 通道与宿主错误处理：未加载可重试、非回环/非所有者拒绝、畸形诊断字段不阻塞控制', async () => {
    let scenario: 'ok' | 'owner' | 'unavailable' | 'malformed-diag' | 'wrong-session' = 'ok'
    const dock = await createDock({
      sessionId: 'r6-channel-session',
      remoteMounted: false,
      async respond(sessionId) {
        if (scenario === 'owner') {
          return {
            ok: false,
            error: Object.assign(new Error('denied'), { code: 'harness-bridge/local-owner-required' }),
          }
        }
        if (scenario === 'unavailable') {
          return {
            ok: false,
            error: Object.assign(new Error('closed'), { code: 'harness-bridge/session-unavailable' }),
          }
        }
        if (scenario === 'wrong-session') {
          return { ok: true, value: enabledLiveView({ sessionId: 'other-session-id' }) }
        }
        if (scenario === 'malformed-diag') {
          return {
            ok: true,
            value: {
              ...enabledLiveView({ sessionId, connected: true }),
              host: { bridgeVersion: 123, flashAvailable: 'yes', capabilities: null },
              jobs: [
                {
                  id: 'SF-good-1',
                  state: 'completed',
                  updatedAt: T0,
                  // trace.id 与 job.id 不一致：parseView 必须剔除而不崩溃
                  trace: { id: 'SF-other-job', state: 'completed', steps: [] },
                },
              ],
            },
          }
        }
        return { ok: true, value: enabledLiveView({ sessionId, connected: true }) }
      },
    })

    // 1. 宿主未挂载 -> 显示未加载告警与「重试」按钮
    await dock.openModal()
    expect(dock.dialog().querySelector('[role="alert"]')?.textContent).toContain('桥接插件没在运行')
    expect(buttonNamed(dock.dialog(), '重试').disabled).toBe(false)
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接 · 不可用')

    // 2. 非回环远程连接 -> remote.ts 拒绝且 index.tsx 给出中文提示
    dock.setLoopback(false)
    await press(buttonNamed(dock.dialog(), '重试'))
    expect(dock.dialog().querySelector('[role="alert"]')?.textContent).toContain('桥接仅限本机 DSH 连接')

    // 3. 恢复回环并挂载宿主，先测 local-owner-required 与 session-unavailable
    dock.setLoopback(true)
    dock.setRemoteMounted(true)
    scenario = 'owner'
    await press(buttonNamed(dock.dialog(), '重试'))
    expect(dock.dialog().querySelector('[role="alert"]')?.textContent).toContain('仅本机 DSH 所有者经本地连接可以控制桥接')

    scenario = 'unavailable'
    await press(buttonNamed(dock.dialog(), '重试'))
    expect(dock.dialog().querySelector('[role="alert"]')?.textContent).toContain('当前会话未在宿主中打开')

    // 4. 跨会话响应被 parseView 拒绝，绝不渲染他人会话内容
    scenario = 'wrong-session'
    await press(buttonNamed(dock.dialog(), '重试'))
    expect(dock.dialog().querySelector('.hb-panel')).toBeNull()
    expect(dock.dialog().querySelector('[role="alert"]')).not.toBeNull()

    // 5. 畸形 host / 错配 trace.id 被 parseView 静默剥离，不阻塞核心控制面板
    scenario = 'malformed-diag'
    await press(buttonNamed(dock.dialog(), '重试'))
    expect(dock.dialog().querySelector('.hb-panel')).not.toBeNull()
    expect(dock.dialog().querySelector('.hb-host')).toBeNull()
    expect(dock.dialog().querySelector('.hb-trace')).toBeNull()
    expect(textOf(dock.dialog())).toContain('SF-good-1')
    await openManage(dock.dialog())
    expect(hasButton(dock.dialog(), '断开连接')).toBe(true)
  })

  it('会话权限不符与忙碌状态：permission-bypass / permission-unverified / busy-reconnect 提示明确', async () => {
    let state: BridgeView = liveView({ available: false, reason: 'permission-bypass' })
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      respond: async () => ({ ok: true, value: state }),
    })

    await dock.openModal()
    expect(textOf(dock.dialog())).toContain('完全权限')
    expect(textOf(dock.dialog())).toContain('换成「只能查看」或「工作区内修改」')
    expect(textOf(dock.dialog())).not.toContain('danger-full-access')
    expect(buttonNamed(dock.dialog(), '启用桥接').disabled).toBe(true)

    state = liveView({ available: false, reason: 'permission-unverified' })
    await press(buttonNamed(dock.dialog(), '刷新状态'))
    expect(textOf(dock.dialog())).toContain('未能核实当前会话的工具权限')

    // 已启用且会话正忙：仍允许查看、配对或在 DSH 取消已有任务，不显示红色「桥接不可用」
    state = enabledLiveView({
      available: false,
      busy: true,
      reason: 'busy',
      pending: { id: 'req-busy', code: '246810' },
    })
    await press(buttonNamed(dock.dialog(), '刷新状态'))
    const busyText = textOf(dock.dialog())
    expect(busyText).toContain('可以配对、查看或在 DSH 取消已有任务；空闲后才能发送新任务')
    expect(busyText).not.toContain('桥接不可用')
    expect(hasButton(dock.dialog(), '拒绝')).toBe(true)
  })

  it('真实 live-agent.ts 拒绝码（subscription-unavailable / subscription-reloaded / effort-not-supported / bridge-unloaded）均输出中文原因与下一步', async () => {
    let reason = 'subscription-unavailable'
    const dock = await createDock({
      sessionId: 'r6-live-reasons',
      respond: async () => ({
        ok: true,
        value: liveView({ sessionId: 'r6-live-reasons', available: false, reason, host: undefined }),
      }),
    })

    await dock.openModal()
    for (const [code, expectedText, expectedNext] of [
      ['subscription-unavailable', '订阅服务未加载', '启用 Smart Flash'],
      ['subscription-reloaded', '订阅服务已重载', '不要重发'],
      ['effort-not-supported', '该模型不支持当前推理强度', '选 Low、High 或 Max'],
      ['bridge-unloaded', '桥接已停止', '按原任务号查询'],
    ] as const) {
      reason = code
      await press(buttonNamed(dock.dialog(), '刷新状态'))
      const text = textOf(dock.dialog())
      expect(text).toContain(expectedText)
      expect(text).toContain(expectedNext)
      expect(text).not.toContain(code)
    }
  })
})

describe('C06 · 中文输入法、键盘安全（Enter 防误触）与三层 Esc 焦点恢复', () => {
  it('中文输入法在会话别名中组字期间不误报、不禁用 Enter 上屏、Esc 不关面板；组字完成后正常启用且非组字 Enter 不提交', async () => {
    let state: BridgeView = liveView()
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      async respond(sessionId, action) {
        if (action.kind === 'enable') state = enabledLiveView({ sessionId })
        return { ok: true, value: state }
      },
    })

    await dock.openModal()
    const aliasInput = fieldLabelled(dock.dialog(), '会话别名')

    // 开始中文 IME 组字（即使拼音草稿形似 sk- 也不得弹出错误告警）
    await startIme(aliasInput)
    await typeNative(aliasInput, 'sk-zhongwen')
    expect(dock.dialog().querySelector('[role="alert"]')).toBeNull()
    expect(buttonNamed(dock.dialog(), '启用桥接').disabled).toBe(true)

    // 组字期间按 Enter 必须留给输入法上屏（不 preventDefault），且绝不提交
    const imeEnter = await dispatchKey(aliasInput, 'Enter', { isComposing: true, keyCode: 229 })
    expect(imeEnter.defaultPrevented).toBe(false)
    expect(dock.calls.some(c => c.action.kind === 'enable')).toBe(false)

    // 组字期间按 Esc 取消候选，不得关闭对话框
    await dispatchKey(aliasInput, 'Escape', { isComposing: true, keyCode: 229 })
    expect(dock.dialog().hasAttribute('open')).toBe(true)

    // 结束组字后提交中文别名，此时按 Enter 必须被 preventDefault 且不自动启用
    await endIme(aliasInput, '中文调试会话')
    expect(buttonNamed(dock.dialog(), '启用桥接').disabled).toBe(false)
    const plainEnter = await dispatchKey(aliasInput, 'Enter')
    expect(plainEnter.defaultPrevented).toBe(true)
    expect(dock.calls.some(c => c.action.kind === 'enable')).toBe(false)

    // 显式点击「启用桥接」才发送中文别名
    await press(buttonNamed(dock.dialog(), '启用桥接'))
    expect(dock.calls.at(-1)?.action).toEqual({ kind: 'enable', alias: '中文调试会话' })
  })

  it('配对框键盘安全：live 下所有输入框与复选框按 Enter 均 preventDefault；simulation 下全角数字与 IME 校验不误触确认', async () => {
    let state: BridgeView = enabledLiveView({
      pending: { id: 'req-live-kbd', code: '518294' },
    })
    const dock = await createDock({
      sessionId: 'r6-first-run-session',
      async respond(sessionId, action) {
        if (action.kind === 'pair') {
          if (action.accept) throw new Error('TEST GUARD: must not accept pairing in keyboard test')
          state = enabledLiveView({ sessionId, pending: undefined })
        }
        return { ok: true, value: state }
      },
    })

    await dock.openModal()
    const codeInput = fieldLabelled(dock.dialog(), 'T3 显示的校验码')
    const sendBox = fieldLabelled(dock.dialog(), '允许 T3 发送和取消任务')
    const extBox = fieldLabelled(dock.dialog(), '本次保持连接 12 小时')

    expect((await dispatchKey(codeInput, 'Enter')).defaultPrevented).toBe(true)
    expect((await dispatchKey(sendBox, 'Enter')).defaultPrevented).toBe(true)
    expect((await dispatchKey(extBox, 'Enter')).defaultPrevented).toBe(true)

    // live 模式下 IME Esc 不关对话框
    await dispatchKey(codeInput, 'Escape', { isComposing: true, keyCode: 229 })
    expect(dock.dialog().hasAttribute('open')).toBe(true)
    expect(dock.calls.some(c => c.action.kind === 'pair')).toBe(false)

    // 切换为模拟态测试全角数字/连字符与 IME 提示（绝不伪造 isTrusted，也绝不点击确认配对）
    state = enabledLiveView({
      simulation: true,
      provider: 'smart-flash',
      pending: { id: 'req-sim-ime', code: '482913' },
    })
    await press(buttonNamed(dock.dialog(), '刷新状态'))

    const simCode = fieldLabelled(dock.dialog(), 'T3 显示的校验码')
    await typeNative(simCode, '4829')
    expect(textOf(dock.dialog())).toContain('已输入 4/6 位。')
    expect(buttonNamed(dock.dialog(), '确认配对').disabled).toBe(true)

    await typeNative(simCode, '482-914')
    expect(textOf(dock.dialog())).toContain('校验码不一致')
    expect(buttonNamed(dock.dialog(), '确认配对').disabled).toBe(true)

    await startIme(simCode)
    await typeNative(simCode, '482913')
    expect(textOf(dock.dialog())).toContain('输入法组字中…')
    expect(buttonNamed(dock.dialog(), '确认配对').disabled).toBe(true)
    await dispatchKey(simCode, 'Escape', { isComposing: true, keyCode: 229 })
    expect(dock.dialog().hasAttribute('open')).toBe(true)

    // 结束组字输入全角数字：匹配后按 Enter 依然绝不误触确认配对
    await endIme(simCode, '４８２９１３')
    expect(textOf(dock.dialog())).toContain('校验码一致。')
    expect(buttonNamed(dock.dialog(), '确认配对').disabled).toBe(false)
    expect((await dispatchKey(simCode, 'Enter')).defaultPrevented).toBe(true)
    expect(dock.calls.some(c => c.action.kind === 'pair')).toBe(false)

    // 用「拒绝」正常结束，不触发任何 accept
    await press(buttonNamed(dock.dialog(), '拒绝'))
    expect(dock.calls.at(-1)?.action).toEqual({ kind: 'pair', id: 'req-sim-ime', accept: false, allowSend: false })
  })

  it('三层 Esc 栈（TraceView → 内联确认 → 对话框）逐层退回，关闭对话框后焦点回到入口按钮', async () => {
    const dock = await createDock({
      sessionId: 'r6-esc-stack',
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          sessionId: 'r6-esc-stack',
          connected: true,
          allowSend: true,
          jobs: [{
            id: 'SF-esc-1',
            state: 'running',
            updatedAt: T0 + 300,
            trace: {
              id: 'SF-esc-1',
              state: 'running',
              steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 100 }],
            },
          }],
        }),
      }),
    })

    await dock.openModal()
    const traceToggle = dock.dialog().querySelector('button.hb-trace-toggle') as HTMLButtonElement
    await press(traceToggle)
    expect(traceToggle.getAttribute('aria-expanded')).toBe('true')
    await press(buttonNamed(dock.dialog(), '取消任务'))
    expect(hasButton(dock.dialog(), '确认取消')).toBe(true)

    // 第 1 次 Esc（位于 TraceView 内部）：仅收起时间线、归还焦点给时间线按钮，不关确认也不关对话框
    const traceRegion = dock.dialog().querySelector('.hb-trace-detail, .hb-trace-body') as HTMLElement
    await dispatchKey(traceRegion, 'Escape')
    expect(traceToggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(traceToggle)
    expect(hasButton(dock.dialog(), '确认取消')).toBe(true)
    expect(dock.dialog().hasAttribute('open')).toBe(true)

    // 第 2 次 Esc（位于时间线按钮上，现已收起）：冒泡到 BridgePanel 仅退回内联取消确认，不关对话框
    await dispatchKey(traceToggle, 'Escape')
    expect(hasButton(dock.dialog(), '确认取消')).toBe(false)
    expect(dock.dialog().hasAttribute('open')).toBe(true)

    // 第 3 次 Esc（在 dialog 上）：关闭对话框并把焦点归还给「桥接」入口按钮
    await dispatchKey(dock.dialog(), 'Escape')
    expect(dock.dialog().hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(dock.trigger())
  })

  it('切换会话与卸载插件：清空原会话弹窗与迟到响应，卸载后移除样式表并停止轮询', async () => {
    vi.useFakeTimers()
    let releaseAlpha: ((value: unknown) => void) | undefined
    const dock = await createDock({
      sessionId: 'session-alpha',
      async respond(sessionId) {
        if (sessionId === 'session-alpha' && releaseAlpha !== undefined) {
          return { ok: true, value: await new Promise(resolve => { releaseAlpha = resolve }) }
        }
        return { ok: true, value: enabledLiveView({ sessionId, alias: `link-${sessionId}` }) }
      },
    })

    expect(document.head.querySelector('style[data-harness-bridge]')).not.toBeNull()
    await dock.openModal()
    expect(textOf(dock.dialog())).toContain('link-session-alpha')

    // 让下一次 alpha 轮询挂起
    releaseAlpha = () => {}
    await act(async () => {
      await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS)
      await settleMicrotasks()
    })

    // 切到 session-beta：原弹窗关闭，不沿用 alpha 状态
    await dock.renderSession('session-beta')
    expect(dock.dialog().hasAttribute('open')).toBe(false)
    expect(dock.container.querySelector('[data-session]')?.getAttribute('data-session')).toBe('session-beta')
    expect(dock.trigger().querySelector('.hb-open-text')?.textContent).toBe('桥接')

    // 释放迟到的 alpha 响应：不得污染 beta
    await act(async () => {
      releaseAlpha?.(enabledLiveView({ sessionId: 'session-alpha', alias: 'stale-alpha' }))
      await settleMicrotasks()
    })
    expect(dock.dialog().hasAttribute('open')).toBe(false)

    // 卸载插件后移除样式表、注销插槽并停止所有轮询
    await dock.openModal()
    const callsBeforeDispose = dock.calls.length
    await dock.dispose()
    expect(document.head.querySelector('style[data-harness-bridge]')).toBeNull()
    expect(dock.registrations.every(r => r.disposed)).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS * 5)
      await settleMicrotasks()
    })
    expect(dock.calls.length).toBe(callsBeforeDispose)
  })
})

describe('C06 · 滚动区、深浅主题/窄窗/标题栏防拖/防挤模型菜单与诊断发现性', () => {
  it('合并注入真实 bridge.css + trace.css：全部类名与选择器严格 hb- 隔离，具备防拖、滚区、窄窗、主题与高对比规则', () => {
    const { files, css } = loadMergedClientCss()
    expect(files).toEqual(['bridge.css', 'trace.css'])

    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(stripped).not.toMatch(/@import|url\(/i)

    // 每条非 @ 规则的选择器必须限定在 .hb- 类名内
    const preludes = [...stripped.matchAll(/([^{};]+)\{/g)]
      .map(m => (m[1] ?? '').trim())
      .filter(p => !p.startsWith('@'))
    expect(preludes.length).toBeGreaterThan(60)
    for (const prelude of preludes) {
      for (const selector of prelude.split(',').map(s => s.trim())) {
        expect(selector, selector).toMatch(/\.hb-/)
        for (const [, cls] of selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) {
          expect(cls, selector).toMatch(/^hb-/)
        }
      }
    }

    // 标题栏拖动区保护（-webkit-app-region: no-drag）
    expect(stripped).toMatch(/\.hb-dock\s*\{[^}]*-webkit-app-region:\s*no-drag/)
    expect(stripped).toMatch(/\.hb-open\s*\{[^}]*-webkit-app-region:\s*no-drag/)
    expect(stripped).toMatch(/\.hb-modal\s*\{[^}]*-webkit-app-region:\s*no-drag/)

    // 模态滚动区与窄窗/缩放约束（不撑破窗口、保留标题栏上下余量）
    expect(stripped).toMatch(/\.hb-modal\s*\{[^}]*inline-size:\s*min\(34rem,\s*calc\(100vw - 16px\)\)/)
    expect(stripped).toMatch(/\.hb-modal\s*\{[^}]*max-block-size:\s*calc\(100dvh - 96px\)/)
    expect(stripped).toMatch(/\.hb-modal\s*\{[^}]*overflow:\s*auto/)
    expect(stripped).toMatch(/\.hb-modal\s*\{[^}]*overscroll-behavior:\s*contain/)

    // 紧凑 28px 入口与 40rem 窄窗收敛：不挤掉原生模型菜单
    expect(stripped).toMatch(/\.hb-dock\s*\{[^}]*flex:\s*0 1 auto/)
    expect(stripped).toMatch(/\.hb-open\s*\{[^}]*block-size:\s*28px/)
    expect(stripped).toMatch(/\.hb-open\s*\{[^}]*max-inline-size:\s*11rem/)
    expect(stripped).toMatch(/\.hb-open-text\s*\{[^}]*text-overflow:\s*ellipsis/)
    expect(stripped).toMatch(/@media\s*\(max-width:\s*40rem\)\s*\{[^}]*\.hb-open\s*\{[^}]*max-inline-size:\s*7\.5rem/)

    // 窄屏、触控、减动效、深浅主题与 Windows 高对比度
    expect(stripped).toMatch(/@media\s*\(max-width:\s*30rem\)/)
    expect(stripped).toMatch(/@media\s*\(max-width:\s*20rem\)/)
    expect(stripped).toMatch(/@media\s*\(pointer:\s*coarse\)/)
    expect(stripped).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/)
    // 0.2.16 (V02-1): no `light dark` fallback, so an unset --hb-color-scheme inherits DSH's own scheme, not Windows'.
    expect(stripped).toMatch(/color-scheme:\s*var\(--hb-color-scheme\)/)
    expect(stripped).not.toMatch(/color-scheme:\s*var\(--hb-color-scheme,\s*light dark\)/)
    expect(stripped).toMatch(/--dsw-alias-bg-layer-2/)
    expect(stripped).toMatch(/light-dark\(/)
    expect(stripped).toMatch(/@supports not \(color: light-dark\(/)
    expect(stripped).toMatch(/prefers-color-scheme:\s*dark/)
    expect(stripped).toMatch(/forced-colors:\s*active/)
  })

  it('缺 Smart Flash 时宿主诊断完整展示全部 10 项原生与订阅能力、脱敏凭据/路径并保持全部 DOM 类名 hb- 前缀', async () => {
    const dock = await createDock({
      sessionId: 'r6-no-flash',
      respond: async () => ({
        ok: true,
        value: liveView({
          sessionId: 'r6-no-flash',
          available: false,
          reason: 'flash-unavailable',
          host: FULL_HOST_NO_FLASH,
          jobs: [{
            id: 'SF-err-1',
            state: 'failed',
            updatedAt: T0,
            error: 'https://internal.example/v1 Bearer sk-secretkey99999 C:\\Users\\alice\\secret.json',
          }],
        }),
      }),
    })

    // 插槽注册位置：conversation.input.right order 96（靠右不抢模型选择器）
    const dockReg = dock.registrations.find(r => r.def.name === 'conversation.input.right')
    expect(dockReg?.def.order).toBe(96)

    await dock.openModal()
    // 验证已注入合并后的真实 CSS
    const sheet = document.head.querySelector('style[data-harness-bridge]')
    expect(sheet?.textContent).toContain('.hb-panel')
    expect(sheet?.textContent).toContain('.hb-trace')

    // 深浅主题切换自定义属性无异常
    const panel = dock.dialog().querySelector('.hb-panel') as HTMLElement
    panel.style.setProperty('--hb-color-scheme', 'light')
    expect(panel.style.getPropertyValue('--hb-color-scheme')).toBe('light')
    panel.style.setProperty('--hb-color-scheme', 'dark')
    expect(panel.style.getPropertyValue('--hb-color-scheme')).toBe('dark')

    const text = textOf(dock.dialog())
    expect(text).toContain('Smart Flash 未加载')
    expect(text).toContain('宿主诊断')
    expect(text).toContain('0.2.2')
    expect(text).toContain('Smart Flash 订阅执行')
    expect(text).toContain('本机桥接')
    expect(text).toContain('模型适配器')
    expect(text).toContain('宿主通信')
    expect(text).toContain('插件管理')
    expect(dock.dialog().querySelectorAll('.hb-cap')).toHaveLength(10)
    expect(text).not.toContain('先换模型')

    // 敏感信息脱敏：链接、凭据、用户目录均不得出现原文
    expect(text).not.toContain('internal.example')
    expect(text).not.toContain('sk-secretkey99999')
    expect(text).not.toContain('alice')
    expect(text).toContain('[链接已隐藏]')
    expect(text).toContain('[凭据已隐藏]')
    expect(text).toContain('[用户目录]')

    // DOM 安全与类名隔离
    const allClasses = [...dock.container.querySelectorAll('[class]')].flatMap(el => [...el.classList])
    expect(allClasses.length).toBeGreaterThan(25)
    expect(allClasses.filter(c => !c.startsWith('hb-'))).toEqual([])
    expect(dock.container.querySelector('input[type="password"]')).toBeNull()
  })

  it('长任务列表（25 条截断至 20 条）下滚动区完整保留宿主诊断、智能路由与全部关键按钮均可触发', async () => {
    let disconnected = false
    const jobs = Array.from({ length: 25 }, (_, i) => ({
      id: `SF-hist-${String(i + 1).padStart(2, '0')}`,
      state: i === 0 ? 'running' : 'completed',
      updatedAt: T0 + (25 - i) * 1000,
      trace: i === 0
        ? { id: 'SF-hist-01', state: 'running', steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 100 }] }
        : i === 1
          ? completedTrace('SF-hist-02', T0)
          : undefined,
    }))

    const dock = await createDock({
      sessionId: 'r6-long-list',
      async respond(_sessionId, action) {
        if (action.kind === 'disconnect') disconnected = true
        return {
          ok: true,
          value: enabledLiveView({
            sessionId: 'r6-long-list',
            connected: !disconnected,
            allowSend: !disconnected,
            host: FULL_HOST_READY,
            jobs,
            route: {
              simulation: false,
              protocol: 1,
              mode: 'auto',
              active: 'go-1',
              lastUsed: 'go-1',
              lastReceipt: { route: 'go', endpointId: 'go-1', state: 'ok' },
              meters: { go: { eligible: true, checkedAt: T0 } },
            } as BridgeView['route'],
          }),
        }
      },
    })

    await dock.openModal()
    // 上限 20 条 + 截断提示
    expect(dock.dialog().querySelectorAll('li.hb-job')).toHaveLength(20)
    expect(textOf(dock.dialog())).toContain('另有 5 个更早的任务没显示')
    // 宿主诊断与智能路由均已挂载于可滚动对话框内
    expect(dock.dialog().querySelector('.hb-host')).not.toBeNull()
    expect(textOf(dock.dialog())).toContain('智能路由（只读）')
    expect(kvValue(dock.dialog(), '在途')).toBe('go-1')

    // 关键按钮均可正常触发：展开时间线、刷新状态、断开连接、关闭面板
    const toggles = [...dock.dialog().querySelectorAll('button.hb-trace-toggle')] as HTMLButtonElement[]
    expect(toggles).toHaveLength(2)
    await press(toggles[1]!)
    expect(toggles[1]!.getAttribute('aria-expanded')).toBe('true')

    await press(buttonNamed(dock.dialog(), '刷新状态'))
    expect(textOf(dock.dialog())).toContain('状态已刷新。')
    // The expanded timeline survived the refresh: nothing was remounted.
    expect(toggles[1]!.getAttribute('aria-expanded')).toBe('true')

    await openManage(dock.dialog())
    await press(buttonNamed(dock.dialog(), '断开连接'))
    expect(textOf(dock.dialog())).toContain('已断开 T3 连接。')

    await press(buttonNamed(dock.dialog(), '关闭面板'))
    expect(dock.dialog().hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(dock.trigger())
  })
})
