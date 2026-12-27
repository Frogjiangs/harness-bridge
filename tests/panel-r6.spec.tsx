// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BridgePanel,
  type BridgeView,
  type HostDiagnostics,
  type JobTrace,
  type PanelAction,
} from '../src/client/BridgePanel.tsx'
import { DESKTOP_CODES, ROUTE_BLOCKED_CODE, TASK_CODES } from '../src/desktop-agent.ts'
import { LIVE_CODES } from '../src/live-agent.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const LINK = 'dsh-0123456789abcdef01234567'
const T0 = Date.UTC(2026, 11, 16, 2, 0, 0)

const baseView = (over: Partial<BridgeView> = {}): BridgeView => ({
  sessionId: 'mock-r6-session',
  simulation: false,
  available: true,
  busy: false,
  provider: 'smart-flash-live',
  model: 'flash-1214',
  enabled: false,
  alias: '',
  connected: false,
  allowSend: false,
  jobs: [],
  ...over,
})

const enabledView = (over: Partial<BridgeView> = {}): BridgeView =>
  baseView({ enabled: true, alias: LINK, ...over })

type SendFn = (a: PanelAction) => Promise<BridgeView | void>
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  document.head.querySelectorAll('style[data-r6-test]').forEach(el => el.remove())
  vi.restoreAllMocks()
})

function mount(initial: BridgeView, impl: SendFn = async () => {}) {
  let current = initial
  const send = vi.fn(async (action: PanelAction) => (await impl(action)) ?? current)
  const close = vi.fn<() => void>()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (v: BridgeView) => {
    current = v
    act(() => root.render(<BridgePanel view={v} send={send} close={close} />))
  }
  render(initial)
  cleanups.push(() => act(() => root.unmount()))
  return { host, send, close, render }
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
const textOf = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const all = [...scope.querySelectorAll('button')]
  const hit = all.find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name)
  if (!hit) throw new Error(`没有按钮「${name}」，现有：${all.map(b => b.textContent?.trim()).join(' / ')}`)
  return hit
}

function hasButton(scope: ParentNode, name: string): boolean {
  return [...scope.querySelectorAll('button')].some(b => b.textContent?.trim() === name)
}

function fieldLabelled(scope: ParentNode, label: string): HTMLInputElement {
  const el = [...scope.querySelectorAll('label')].find(l => l.textContent?.includes(label))
  const input = el?.htmlFor ? document.getElementById(el.htmlFor) : el?.querySelector('input')
  if (!(input instanceof HTMLInputElement)) throw new Error(`没有输入框「${label}」`)
  return input
}

async function press(el: HTMLElement) {
  await act(async () => {
    el.click()
    await tick()
  })
}

/** 0.2.3: disconnecting, revoking and disabling sit behind 「管理连接」 in the footer. */
async function openManage(scope: ParentNode) {
  const toggle = buttonNamed(scope, '管理连接')
  if (toggle.getAttribute('aria-expanded') !== 'true') await press(toggle)
}

function reactProps(el: Element): Record<string, ((e: unknown) => void) | undefined> {
  const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))
  if (!key) throw new Error('missing React props on element')
  return (el as unknown as Record<string, Record<string, ((e: unknown) => void) | undefined>>)[key]!
}

function typeInto(input: HTMLInputElement, value: string, trusted = false) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  act(() => {
    setValue?.call(input, value)
    if (trusted) {
      reactProps(input).onChange?.({
        currentTarget: input,
        target: input,
        nativeEvent: { isTrusted: true } as Event,
      })
    } else {
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
}

function trustedClick(el: HTMLElement) {
  return act(async () => {
    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      const setChecked = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set
      setChecked?.call(el, !el.checked)
      reactProps(el).onChange?.({
        currentTarget: el,
        target: el,
        nativeEvent: { isTrusted: true } as Event,
      })
    } else {
      reactProps(el).onClick?.({
        currentTarget: el,
        target: el,
        nativeEvent: { isTrusted: true } as Event,
      })
    }
    await tick()
  })
}

function dispatchKey(target: EventTarget, key: string, opts: { isComposing?: boolean; keyCode?: number } = {}) {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    isComposing: opts.isComposing ?? false,
  })
  if (opts.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
  act(() => { target.dispatchEvent(ev) })
  return ev
}

describe('R6 短路径启用、等待码说明与配对自动滚入不抢焦点', () => {
  it('快捷填入别名一步填好后可立即启用，且不预设密码框', async () => {
    const { host, send } = mount(baseView(), async a => a.kind === 'enable' ? enabledView() : baseView())
    expect(buttonNamed(host, '启用桥接').disabled).toBe(true)
    await press(buttonNamed(host, '日常调试'))
    expect(fieldLabelled(host, '会话别名').value).toBe('日常调试')
    expect(buttonNamed(host, '启用桥接').disabled).toBe(false)
    await press(buttonNamed(host, '启用桥接'))
    expect(send).toHaveBeenCalledWith({ kind: 'enable', alias: '日常调试' })
  })

  it('无待配对请求时说明输入框只在 T3 持续申请期间出现（10 分钟等待码）', () => {
    const { host } = mount(enabledView())
    const text = textOf(host)
    expect(text).toContain('T3 发起配对后，这里会出现输码框')
    expect(text).toContain('10 分钟')
    expect(hasButton(host, '确认配对')).toBe(false)
  })

  it('配对申请到达时自动滚动进可见范围，但不抢占当前焦点', () => {
    const scrollSpy = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollSpy,
    })
    const { host, render } = mount(enabledView())
    const refreshBtn = buttonNamed(host, '刷新状态')
    act(() => { refreshBtn.focus() })
    expect(document.activeElement).toBe(refreshBtn)
    expect(scrollSpy).not.toHaveBeenCalled()

    render(enabledView({ pending: { id: 'req-live-1', code: '654321' } }))
    expect(scrollSpy).toHaveBeenCalledTimes(1)
    expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }))
    expect(document.activeElement).toBe(refreshBtn)
    expect(textOf(host)).not.toContain('654321')
    expect(textOf(host)).toContain('10 分钟')
  })
})

describe('R6 Live 配对可选 12 小时保持连接与默认时长边界', () => {
  const pending = { id: 'req-ext-1', code: '318429' }

  it('live 表单显示未勾选的「本次保持连接 12 小时」；未勾选时不传 extended 字段', async () => {
    const { host, send } = mount(
      enabledView({ pending }),
      async () => enabledView({ connected: true, allowSend: false }),
    )
    const extBox = fieldLabelled(host, '本次保持连接 12 小时')
    expect(extBox.checked).toBe(false)
    expect(textOf(host)).toContain('空闲 5 分钟 / 累计 30 分钟')
    expect(textOf(host)).toContain('断开、停用或 DSH 重启即失效')
    expect(textOf(host)).toContain('本人可随时撤销')

    typeInto(fieldLabelled(host, 'T3 显示的校验码'), '318429', true)
    await trustedClick(buttonNamed(host, '确认配对'))
    expect(send).toHaveBeenCalledTimes(1)
    const sent = send.mock.calls[0]?.[0]
    expect(sent).toEqual({ kind: 'pair', id: 'req-ext-1', accept: true, allowSend: false })
    expect('extended' in (sent as Record<string, unknown>)).toBe(false)
  })

  it('勾选「本次保持连接 12 小时」仅提交 extended:true，不放宽发单授权且由宿主回执核实', async () => {
    const { host, send, render } = mount(
      enabledView({ pending }),
      async () => enabledView({ connected: true, allowSend: false, extended: true, expiresAt: Date.now() + 12 * 3_600_000 }),
    )
    const sendBox = fieldLabelled(host, '允许 T3 发送和取消任务')
    const extBox = fieldLabelled(host, '本次保持连接 12 小时')
    expect(sendBox.checked).toBe(false)
    expect(extBox.checked).toBe(false)

    typeInto(fieldLabelled(host, 'T3 显示的校验码'), '318429', true)
    await trustedClick(extBox)
    expect(extBox.checked).toBe(true)
    // Checking 12h does NOT silently check allowSend.
    expect(sendBox.checked).toBe(false)

    await trustedClick(buttonNamed(host, '确认配对'))
    expect(send).toHaveBeenCalledWith({ kind: 'pair', id: 'req-ext-1', accept: true, allowSend: false, extended: true })
    expect(textOf(host)).toContain('本次保持连接 12 小时')

    render(enabledView({ connected: true, allowSend: false, extended: true, expiresAt: Date.now() + 12 * 3_600_000 }))
    const connectedText = textOf(host)
    expect(connectedText).toContain('本次保持 12 小时')
    expect(connectedText).toContain('断开、停用或重启即失效')
    expect(connectedText).toMatch(/约 12 小时后/)
  })

  it('脚本触发的非信任事件在 live 模式下清空校验码、发送权限与 12 小时勾选', async () => {
    const { host, send } = mount(enabledView({ pending }))
    typeInto(fieldLabelled(host, 'T3 显示的校验码'), '318429', true)
    await trustedClick(fieldLabelled(host, '本次保持连接 12 小时'))
    expect(fieldLabelled(host, '本次保持连接 12 小时').checked).toBe(true)

    // Untrusted script click on confirm wipes every draft field.
    await press(buttonNamed(host, '确认配对'))
    expect(send).not.toHaveBeenCalled()
    expect(fieldLabelled(host, 'T3 显示的校验码').value).toBe('')
    expect(fieldLabelled(host, '本次保持连接 12 小时').checked).toBe(false)
    expect(fieldLabelled(host, '允许 T3 发送和取消任务').checked).toBe(false)
    expect(textOf(host)).toContain('检测到不是你亲手完成的输入或点击')
  })

  it('模拟模式不展示 12 小时保持勾选；已连接默认模式明确展示 5 分钟 / 30 分钟时长', () => {
    const sim = mount(enabledView({ simulation: true, provider: 'smart-flash', pending }))
    expect(textOf(sim.host)).not.toContain('本次保持连接 12 小时')

    const liveDefault = mount(enabledView({ connected: true, allowSend: false, expiresAt: Date.now() + 25 * 60_000 }))
    expect(textOf(liveDefault.host)).toContain('默认（空闲 5 分钟 / 累计 30 分钟）')
    expect(textOf(liveDefault.host)).toContain('约 25 分钟后')
  })

  it('勾选 12 小时后若拒绝或请求被替换则不传 extended 且自动重置；宿主未确认 extended 时如实报错', async () => {
    const { host, send, render } = mount(
      enabledView({ pending }),
      async () => enabledView({ connected: true, allowSend: false }),
    )
    const extBox = () => fieldLabelled(host, '本次保持连接 12 小时')
    await trustedClick(extBox())
    expect(extBox().checked).toBe(true)

    // Replaced request resets the 12h opt-in back to unchecked.
    render(enabledView({ pending: { id: 'req-ext-2', code: '849201' } }))
    expect(extBox().checked).toBe(false)

    // Rejecting while checked must never attach extended.
    await trustedClick(extBox())
    await press(buttonNamed(host, '拒绝'))
    const rejectSent = send.mock.calls.at(-1)?.[0]
    expect(rejectSent).toEqual({ kind: 'pair', id: 'req-ext-2', accept: false, allowSend: false })
    expect('extended' in (rejectSent as Record<string, unknown>)).toBe(false)

    // If host does not confirm extended: true, panel must not claim 12h succeeded.
    typeInto(fieldLabelled(host, 'T3 显示的校验码'), '849201', true)
    await trustedClick(buttonNamed(host, '确认配对'))
    expect(textOf(host)).toContain('确认配对：结果未确认，请刷新核对。')
  })
})

describe('R6 本机单会话长期记住设备（view.remembered）', () => {
  it('remembered 且未连接时明确显示「已记住本机 · 仅当前会话」、自动连接说明、提供「撤销本机授权」且不提示输码或到期', async () => {
    const { host, send } = mount(
      enabledView({
        remembered: true,
        connected: false,
        allowSend: true,
        expiresAt: Date.now() + 60_000,
        jobs: [{ id: 'SF-ccf4d5aa', state: 'completed', updatedAt: T0 }],
      }),
      async a => a.kind === 'disconnect' ? enabledView({ remembered: false, connected: false }) : enabledView({ remembered: true }),
    )
    const text = textOf(host)
    expect(text).toContain('已记住本机 · 仅当前会话')
    expect(text).toContain('随时可用 · T3 发单时自动连上')
    expect(text).toContain('SF-ccf4d5aa')
    expect(text).not.toContain('校验码输入框')
    expect(text).not.toContain('调用 bridge_pair')
    expect(text).not.toContain('空闲 5 分钟')
    expect(text).not.toContain('本次保持连接 12 小时')
    expect(text).not.toContain('到期')

    await openManage(host)
    expect(textOf(host)).not.toContain('到期')
    const revoke = buttonNamed(host, '撤销本机授权')
    await press(revoke)
    expect(send).not.toHaveBeenCalled()
    await press(buttonNamed(host, '确认撤销'))
    expect(send).toHaveBeenCalledWith({ kind: 'disconnect' })
    expect(textOf(host)).toContain('已撤销本机授权并断开连接')
    expect(textOf(host)).toContain('手动配对')
    expect(textOf(host)).toContain('原任务号')
  })

  it('remembered 且已连接时隐藏到期提示；停用桥接明确提示同时撤销本机授权', async () => {
    const { host, send } = mount(
      enabledView({ remembered: true, connected: true, allowSend: false, expiresAt: Date.now() - 5000 }),
      async a => a.kind === 'disable' ? baseView({ enabled: false, remembered: false }) : enabledView({ remembered: true }),
    )
    const text = textOf(host)
    expect(text).toContain('已记住本机 · 仅当前会话')
    expect(text).not.toContain('到期')
    expect(text).not.toContain('授权已失效')
    await openManage(host)
    expect(hasButton(host, '撤销本机授权')).toBe(true)
    expect(hasButton(host, '断开连接')).toBe(false)

    await press(buttonNamed(host, '停用桥接'))
    expect(send).not.toHaveBeenCalled()
    await press(buttonNamed(host, '确认停用'))
    expect(send).toHaveBeenCalledWith({ kind: 'disable' })
    expect(textOf(host)).toContain('已停用桥接并撤销本机授权')
  })
})

describe('R6 断开与上次成功区分、权限不符与缺 Flash 宿主诊断', () => {
  it('明确区分当前已断开和上一次任务成功，并给出重新连接下一步', () => {
    const { host } = mount(enabledView({
      connected: false,
      jobs: [{ id: 'SF-ccf4d5aa', state: 'completed', updatedAt: T0 }],
    }))
    const text = textOf(host)
    expect(text).toContain('当前已断开')
    expect(text).toContain('上次成功')
    expect(text).toContain('SF-ccf4d5aa')
    expect(text).toContain('上次任务已完成，当前连接已结束')
    expect(text).toContain('重新连接')
    expect(text).toContain('无需重发已完成任务')
  })

  it('已连接变为过期断开时明确提示授权失效与下一步，不静默重授', () => {
    const { host, render } = mount(enabledView({
      connected: true,
      allowSend: true,
      expiresAt: Date.now() - 10_000,
    }))
    expect(textOf(host)).toContain('授权已到期')
    expect(textOf(host)).toContain('授权已失效')

    render(enabledView({ connected: false, allowSend: false }))
    const text = textOf(host)
    expect(text).toContain('当前已断开 · 授权失效')
    expect(text).toContain('不会静默重授')
    expect(text).toContain('复用原编号')
  })

  it('会话权限不符（permission-bypass / permission-unverified）与只读权限不符都说清下一步', () => {
    const { host, render } = mount(baseView({ available: false, reason: 'permission-bypass' }))
    expect(textOf(host)).toContain('完全权限')
    expect(textOf(host)).toContain('换成「只能查看」或「工作区内修改」')
    expect(textOf(host)).not.toContain('danger-full-access')

    render(baseView({ available: false, reason: 'permission-unverified' }))
    expect(textOf(host)).toContain('未能核实当前会话的工具权限')

    render(enabledView({ connected: true, allowSend: false }))
    expect(textOf(host)).toContain('只能查看')
    expect(textOf(host)).toContain('先「断开连接」后重新配对并勾选发送权限')
  })

  it('缺 Flash 时仍展示宿主版本与可用只读诊断能力，且脱敏路径和凭据', () => {
    const hostInfo: HostDiagnostics = {
      bridgeVersion: '0.2.2',
      flashAvailable: false,
      capabilities: [
        { id: 'bridge-core', available: true, version: '0.2.2' },
        { id: 'native-inspection', available: true, version: '1.0.0' },
        { id: 'smart-flash', available: false },
      ],
    }
    const { host } = mount(baseView({
      available: false,
      reason: 'simulation-unverified',
      host: hostInfo,
      jobs: [{ id: 'job-err', state: 'failed', updatedAt: T0, error: 'Bearer sk-secret123456789 C:\\Users\\alice\\key.txt' }],
    }))
    const text = textOf(host)
    expect(text).toContain('Smart Flash 未加载')
    expect(text).toContain('宿主诊断')
    expect(text).toContain('0.2.2')
    expect(text).toContain('bridge-core')
    expect(text).toContain('native-inspection')
    expect(text).toContain('1.0.0')
    expect(text).toContain('可用')
    expect(text).toContain('未加载')
    // Must not stack redundant "先换模型" banner when Flash isn't loaded.
    expect(text).not.toContain('先换模型')
    // Secrets and user directories must be redacted.
    expect(text).not.toContain('sk-secret123456789')
    expect(text).not.toContain('alice')
    expect(text).toContain('[凭据已隐藏]')
    expect(text).toContain('[用户目录]')
  })
})

describe('R6 任务行内嵌真实 TraceView', () => {
  it('任务含 trace 时嵌入 A12 具名 TraceView 并可展开查看阶段与空缺提示，且所有类名保持 hb- 前缀', async () => {
    const trace: JobTrace = {
      id: 'job-trace-1',
      state: 'completed',
      steps: [
        { phase: 'queued', at: T0 },
        { phase: 'running', at: T0 + 120 },
        { phase: 'first-output', at: T0 + 480 },
        { phase: 'completed', at: T0 + 1806 },
      ],
      gap: true,
    }
    const { host } = mount(enabledView({
      connected: true,
      jobs: [
        { id: 'job-trace-1', state: 'completed', updatedAt: T0 + 1806, trace },
        { id: 'job-no-trace', state: 'completed', updatedAt: T0 },
      ],
    }))
    const traces = host.querySelectorAll('.hb-trace')
    expect(traces).toHaveLength(1)
    const toggle = traces[0]?.querySelector('button.hb-trace-toggle') as HTMLButtonElement
    expect(toggle).toBeInstanceOf(HTMLButtonElement)
    await press(toggle)
    expect(textOf(traces[0]!)).toContain('中间有记录缺失')
    expect(textOf(traces[0]!)).toContain('排队')
    expect(textOf(traces[0]!)).toContain('首个输出')
    expect(textOf(traces[0]!)).toContain('首字耗时 360 ms')

    const tokens = [...host.querySelectorAll('[class]')].flatMap(el => [...el.classList])
    expect(tokens.filter(t => !t.startsWith('hb-'))).toEqual([])
  })
})

describe('R6 键盘安全、Esc 分层、中文输入法与主题/窄窗样式', () => {
  it('Enter 在别名框、校验码框与复选框中均不会误触确认；确认弹开时焦点落在安全按钮且 Esc 先退回确认', async () => {
    const pending = { id: 'req-kbd-1', code: '902145' }
    const { host, send, close, render } = mount(baseView())
    const aliasInput = fieldLabelled(host, '会话别名')
    typeInto(aliasInput, '键盘测试')
    const enterAlias = dispatchKey(aliasInput, 'Enter')
    expect(enterAlias.defaultPrevented).toBe(true)
    expect(send).not.toHaveBeenCalled()

    render(enabledView({
      pending,
      jobs: [{ id: 'job-run-1', state: 'running', updatedAt: T0 }],
    }))
    const codeInput = fieldLabelled(host, 'T3 显示的校验码')
    typeInto(codeInput, '902145', true)
    expect(buttonNamed(host, '确认配对').disabled).toBe(false)
    const enterCode = dispatchKey(codeInput, 'Enter')
    expect(enterCode.defaultPrevented).toBe(true)
    expect(send).not.toHaveBeenCalled()

    const enterSendBox = dispatchKey(fieldLabelled(host, '允许 T3 发送和取消任务'), 'Enter')
    expect(enterSendBox.defaultPrevented).toBe(true)
    const enterExtBox = dispatchKey(fieldLabelled(host, '本次保持连接 12 小时'), 'Enter')
    expect(enterExtBox.defaultPrevented).toBe(true)
    expect(send).not.toHaveBeenCalled()

    // Opening inline cancel confirmation focuses the safe "保留任务" button, not "确认取消".
    await press(buttonNamed(host, '取消任务'))
    expect(document.activeElement).toBe(buttonNamed(host, '保留任务'))
    // Esc closes the inline confirmation first without closing the panel.
    const esc = dispatchKey(host.querySelector('.hb-panel')!, 'Escape')
    expect(esc.defaultPrevented).toBe(true)
    expect(close).not.toHaveBeenCalled()
    expect(hasButton(host, '确认取消')).toBe(false)
  })

  it('中文输入法组字期间不误报错误、不启用确认、Esc 不关闭面板；组字完成后正常生效', async () => {
    const { host, send, render } = mount(baseView(), async () => enabledView())
    const aliasInput = fieldLabelled(host, '会话别名')
    act(() => { aliasInput.dispatchEvent(new Event('compositionstart', { bubbles: true })) })
    typeInto(aliasInput, 'sk-pin')
    // No premature alert during IME composition; enable stays disabled.
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(buttonNamed(host, '启用桥接').disabled).toBe(true)

    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    act(() => {
      setValue?.call(aliasInput, '中文调试会话')
      aliasInput.dispatchEvent(new Event('compositionend', { bubbles: true }))
    })
    expect(buttonNamed(host, '启用桥接').disabled).toBe(false)
    await press(buttonNamed(host, '启用桥接'))
    expect(send).toHaveBeenCalledWith({ kind: 'enable', alias: '中文调试会话' })

    // PairPrompt IME test (simulation mode so synthetic composition events are accepted).
    render(enabledView({ simulation: true, provider: 'smart-flash', pending: { id: 'req-ime', code: '482913' } }))
    const codeInput = fieldLabelled(host, 'T3 显示的校验码')
    act(() => { codeInput.dispatchEvent(new Event('compositionstart', { bubbles: true })) })
    typeInto(codeInput, '482913')
    expect(textOf(host)).toContain('输入法组字中')
    expect(buttonNamed(host, '确认配对').disabled).toBe(true)
    // Escape during IME composition stops propagation so dialog stays open.
    const escIme = dispatchKey(codeInput, 'Escape', { isComposing: true, keyCode: 229 })
    expect(escIme.defaultPrevented).toBe(false)

    act(() => {
      setValue?.call(codeInput, '４８２９１３')
      codeInput.dispatchEvent(new Event('compositionend', { bubbles: true }))
    })
    expect(textOf(host)).toContain('校验码一致')
    expect(buttonNamed(host, '确认配对').disabled).toBe(false)
  })

  it('深浅主题切换、高对比与窄窗/防遮挡样式在隔离 jsdom 中可注入且结构完整', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/client/bridge.css'), 'utf8')
    const style = document.createElement('style')
    style.dataset.r6Test = ''
    style.textContent = css
    document.head.append(style)

    const { host } = mount(enabledView({
      connected: true,
      allowSend: false,
      host: { bridgeVersion: '0.2.2', flashAvailable: true, capabilities: [{ id: 'bridge-core', available: true }] },
    }))
    const panel = host.querySelector('.hb-panel') as HTMLElement
    // Pin light then dark schemes via CSS custom property cleanly.
    panel.style.setProperty('--hb-color-scheme', 'light')
    expect(panel.style.getPropertyValue('--hb-color-scheme')).toBe('light')
    panel.style.setProperty('--hb-color-scheme', 'dark')
    expect(panel.style.getPropertyValue('--hb-color-scheme')).toBe('dark')

    // Verify native DSH tokens, narrow-window, non-drag titlebar protection and compact dock rules.
    expect(css).toContain('--dsw-alias-bg-layer-2')
    expect(css).toContain('-webkit-app-region: no-drag')
    expect(css).toMatch(/@media\s*\(max-width:\s*40rem\)/)
    expect(css).toMatch(/@media\s*\(max-width:\s*30rem\)/)
    expect(css).toMatch(/\.hb-open\s*\{[^}]*max-inline-size:/)
    expect(css).toMatch(/\.hb-modal\s*\{[^}]*inline-size:\s*min\(34rem,\s*calc\(100vw - 16px\)\)/)
  })
})

describe('R6 客户端入口（index.tsx）Esc、焦点恢复、未加载提示与已记住本机标签', () => {
  type Entry = {
    name: string
    inject: string[]
    BRIDGE_POLL_MS: number
    apply(ctx: never): void
  }

  async function mountEntry(requestImpl: (ctx: unknown, sessionId: string, action: unknown) => Promise<unknown>) {
    vi.resetModules()
    vi.doMock('../src/client/remote.ts', async importOriginal => ({
      ...await importOriginal<typeof import('../src/client/remote.ts')>(),
      request: vi.fn(requestImpl),
    }))
    vi.stubGlobal('__BRIDGE_CSS__', '.hb-dock{display:inline-flex}')
    const entryPath = '../src/client/index.tsx'
    const entry = await import(/* @vite-ignore */ entryPath) as Entry
    const disposers: (() => void)[] = []
    let registeredDock: { def: { inject: (id: string) => object }; Component: ComponentType<object> } | undefined
    const ctx = {
      effect(fn: () => () => void) { disposers.push(fn()) },
      slots: {
        inject(_name: string, factory: () => () => void) { disposers.push(factory()) },
        register(def: { name: string; inject: (id: string) => object }, Component: ComponentType<object>) {
          if (def.name === 'conversation.input.right') registeredDock = { def, Component }
          return () => {}
        },
      },
      sessions: { subagentAddress: () => undefined },
    }
    entry.apply(ctx as never)
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    const { def, Component } = registeredDock!
    await act(async () => {
      root.render(<Component {...def.inject('r6-live-sess')} />)
      await tick()
    })
    cleanups.push(() => {
      act(() => root.unmount())
      for (const d of disposers.splice(0).reverse()) d()
      vi.unstubAllGlobals()
      vi.doUnmock('../src/client/remote.ts')
    })
    return { container }
  }

  it('Esc 关闭对话框并恢复焦点到入口按钮；中文组字期间 Esc 不关闭对话框', async () => {
    const { container } = await mountEntry(async (_ctx, sessionId) => enabledView({ sessionId }))
    const trigger = container.querySelector('button.hb-open') as HTMLButtonElement
    const dialog = container.querySelector('dialog.hb-modal') as HTMLDialogElement

    await press(trigger)
    expect(dialog.hasAttribute('open')).toBe(true)

    // During IME composition inside dialog, Esc does not close the dialog.
    act(() => { dialog.dispatchEvent(new Event('compositionstart', { bubbles: true })) })
    dispatchKey(dialog, 'Escape', { isComposing: true, keyCode: 229 })
    expect(dialog.hasAttribute('open')).toBe(true)

    // After composition ends, Esc closes the dialog and restores focus to trigger.
    act(() => { dialog.dispatchEvent(new Event('compositionend', { bubbles: true })) })
    dispatchKey(dialog, 'Escape')
    expect(dialog.hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('插件没在运行时照实说，可以重试；已记住本机未连接时入口按钮显示「桥接 · 已记住本机」', async () => {
    let loaded = false
    const { container } = await mountEntry(async (_ctx, sessionId) => {
      if (!loaded) throw new Error('Harness Bridge remote is not mounted')
      return enabledView({ sessionId, remembered: true, connected: false })
    })
    const trigger = container.querySelector('button.hb-open') as HTMLButtonElement
    await press(trigger)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('桥接插件没在运行')

    loaded = true
    const retry = container.querySelector('.hb-loading button') as HTMLButtonElement
    await press(retry)
    expect(trigger.querySelector('.hb-open-text')?.textContent).toBe('桥接 · 已记住本机')
    expect(textOf(container)).toContain('已记住本机 · 仅当前会话')
    expect(textOf(container)).toContain('撤销本机授权')
  })

  it('真实链路（index -> BridgePanel -> TraceView）中 Esc 先收起时间线再关对话框，且待核实确认焦点落安全按钮', async () => {
    const trace: JobTrace = {
      id: 'job-e2e-1',
      state: 'uncertain',
      steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 80 }],
    }
    const { container } = await mountEntry(async (_ctx, sessionId) =>
      enabledView({
        sessionId,
        connected: true,
        jobs: [{ id: 'job-e2e-1', state: 'uncertain', updatedAt: T0 + 80, needsReview: true, trace }],
      }),
    )
    const trigger = container.querySelector('button.hb-open') as HTMLButtonElement
    const dialog = container.querySelector('dialog.hb-modal') as HTMLDialogElement
    await press(trigger)
    expect(dialog.hasAttribute('open')).toBe(true)

    // Reconcile confirmation focuses safe "暂不解除" and Esc dismisses it without closing dialog.
    await press(buttonNamed(container, '已停止，继续会话…'))
    expect(document.activeElement).toBe(buttonNamed(container, '暂不解除'))
    dispatchKey(container.querySelector('.hb-panel')!, 'Escape')
    expect(dialog.hasAttribute('open')).toBe(true)
    expect(hasButton(container, '暂不解除')).toBe(false)

    // Expand real TraceView; first Esc collapses TraceView only, second Esc closes dialog and returns focus.
    const traceToggle = container.querySelector('button.hb-trace-toggle') as HTMLButtonElement
    await press(traceToggle)
    expect(traceToggle.getAttribute('aria-expanded')).toBe('true')
    dispatchKey(traceToggle, 'Escape')
    expect(traceToggle.getAttribute('aria-expanded')).toBe('false')
    expect(dialog.hasAttribute('open')).toBe(true)

    dispatchKey(dialog, 'Escape')
    expect(dialog.hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('订阅剩余的「剩余」仅给读屏，窄窗收成最紧单行且可展开，底栏双按钮样式统一', async () => {
    const route = {
      mode: 'auto',
      active: 'go-1',
      meters: {
        go: {
          eligible: true,
          checkedAt: T0 - 5_000,
          windows: [
            { key: 'rolling', percent: 88, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' },
            { key: 'weekly', percent: 30, resetsAt: new Date(T0 + 86_400_000).toISOString(), status: 'ok' },
            { key: 'monthly', percent: 15, resetsAt: new Date(T0 + 10 * 86_400_000).toISOString(), status: 'ok' },
          ],
        },
        ollama: {
          eligible: true,
          checkedAt: T0 - 5_000,
          includedUsd: 10,
          allowanceUsd: 20,
        },
      },
    }
    const wide = mount(enabledView({ connected: true, route }))
    const srPrefixes = [...wide.host.querySelectorAll('.hb-meter-value .hb-meter-prefix')].map(el => el.textContent)
    expect(srPrefixes).toEqual(['剩余 ', '剩余 ', '剩余 ', '剩余 '])
    const manageBtn = wide.host.querySelector('.hb-manage-toggle')!
    const closeBtn = wide.host.querySelector('.hb-footer-close')!
    expect(manageBtn.classList.contains('hb-btn--quiet')).toBe(false)
    expect(closeBtn.classList.contains('hb-btn--quiet')).toBe(false)

    const origMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q === '(max-width: 400px)',
      media: q,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia
    try {
      const narrow = mount(enabledView({ connected: true, route }))
      const toggles = [...narrow.host.querySelectorAll<HTMLButtonElement>('button.hb-meter-compact')]
      expect(toggles).toHaveLength(2)
      expect(textOf(toggles[0])).toContain('OpenCode Go')
      expect(textOf(toggles[0])).toContain('12%')
      expect(textOf(toggles[0])).toContain('5 小时')
      expect(narrow.host.querySelectorAll('.hb-meter-row')).toHaveLength(0)

      await press(toggles[0])
      expect(toggles[0].getAttribute('aria-expanded')).toBe('true')
      expect(narrow.host.querySelectorAll('.hb-meter-row')).toHaveLength(3)

      // Refreshing keeps the expanded provider open.
      narrow.render(enabledView({ connected: true, route: { ...route, active: 'go-1' } }))
      expect(toggles[0].getAttribute('aria-expanded')).toBe('true')
      expect(narrow.host.querySelectorAll('.hb-meter-row')).toHaveLength(3)
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  it('宿主所有原因码（大小写连字符/下划线两种写法）均有中文说明且界面不出现裸代码；未知码放小字；启用第 1 步无内部编号', () => {
    const desktopThrown = [
      'JOURNAL_BUSY', 'CLOSED', 'BRIDGE_CLOSING', 'E_LINK_REVOKED', 'UNPAIRED', 'PAIR_EXPIRED',
      'SESSION_BUSY', 'SESSION_NOT_READY', 'ACTION_NOT_ALLOWED', 'REQUEST_USED_ELSEWHERE',
      'SESSION_MUST_RECONCILE', 'INVALID_ALIAS', 'ALREADY_ENABLED', 'NOT_ENABLED', 'STALE_PAIR',
    ]
    const allCodes = Array.from(new Set([
      ...Object.values(LIVE_CODES),
      ...Object.values(DESKTOP_CODES),
      ROUTE_BLOCKED_CODE,
      ...Object.values(TASK_CODES),
      ...desktopThrown,
    ]))

    const { host, render } = mount(baseView({ available: false, reason: 'subscription-exhausted' }))
    const exhaustedBanner = textOf(host.querySelector('.hb-unavailable, .hb-banner')!)
    expect(exhaustedBanner).toContain('订阅额度已用完')
    expect(exhaustedBanner).not.toContain('subscription-exhausted')

    // Enable step 1 in both BridgePanel and index.tsx must not expose smart-flash-live/flash-1214.
    expect(textOf(host.querySelector('.hb-steps')!)).not.toContain('smart-flash-live/flash-1214')
    const entrySrc = readFileSync(resolve(__dirname, '../src/client/index.tsx'), 'utf8')
    expect(entrySrc).not.toContain('smart-flash-live/flash-1214')

    for (const raw of allCodes) {
      const kebab = raw.toLowerCase().replace(/_/g, '-')
      const snake = raw.toUpperCase().replace(/-/g, '_')
      for (const variant of new Set([raw, kebab, snake])) {
        render(baseView({ available: false, reason: variant }))
        const banner = host.querySelector('.hb-unavailable, .hb-banner')!
        const txt = textOf(banner)
        expect(txt, `variant=${variant}`).not.toBe('')
        expect(txt, `variant=${variant}`).not.toContain(variant)
        expect(txt, `variant=${variant}`).not.toContain(kebab)
        expect(txt, `variant=${variant}`).not.toContain(snake)
        expect(txt, `variant=${variant}`).not.toContain('原因未知')
      }
    }

    render(baseView({ available: false, reason: 'future-host-code' }))
    const unknownBanner = host.querySelector('.hb-unavailable, .hb-banner.hb-tone--err')!
    expect(textOf(unknownBanner)).toContain('原因未知，请重启 DSH 后再试')
    expect(textOf(unknownBanner.querySelector('.hb-dim.hb-mono')!)).toContain('future-host-code')
  })
})
