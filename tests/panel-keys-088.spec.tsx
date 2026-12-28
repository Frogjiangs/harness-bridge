// @vitest-environment jsdom
/**
 * 0.4.88 桥接面板焦点稳定、统一 Esc 次序、窄屏子页往返与排队时间线防折叠回归考题。
 */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeJob, BridgeView } from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, completedTrace, enabledLiveView, mountRealDock, openManage, press, settleMicrotasks, textOf,
  typeNative,
} from './suites/first-run/harness.tsx'

const MAIN = 'pk-main-session'
const INTRO_KEY = 'harness-bridge:parallel-intro-0219'

async function sendKey(target: EventTarget, init: KeyboardEventInit): Promise<KeyboardEvent> {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  await act(async () => {
    target.dispatchEvent(ev)
    await settleMicrotasks()
  })
  return ev
}

async function advancePoll(ms = 2000): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    await settleMicrotasks()
  })
}

function runningTrace(id: string, start: number) {
  return {
    id,
    state: 'running',
    endpoint: 'go',
    steps: [
      { phase: 'queued', at: start },
      { phase: 'running', at: start + 100 },
      { phase: 'first-output', at: start + 400 },
    ],
  }
}

function makeJobs(): BridgeJob[] {
  return [
    {
      id: 'SF-run-1', state: 'running', updatedAt: T0 - 5_000, startedAt: T0 - 15_000,
      sessionId: 'w-1', worker: true, trace: runningTrace('SF-run-1', T0 - 15_000),
    },
    {
      id: 'SF-run-2', state: 'running', updatedAt: T0 - 8_000, startedAt: T0 - 18_000,
      sessionId: MAIN, worker: false, trace: runningTrace('SF-run-2', T0 - 18_000),
    },
    {
      id: 'SF-done-1', state: 'completed', updatedAt: T0 - 60_000, startedAt: T0 - 90_000,
      sessionId: 'w-idle', worker: true, trace: { ...completedTrace('SF-done-1', T0 - 90_000), endpoint: 'go' },
    },
    {
      id: 'SF-done-2', state: 'completed', updatedAt: T0 - 120_000, startedAt: T0 - 150_000,
      sessionId: MAIN, worker: false, trace: { ...completedTrace('SF-done-2', T0 - 150_000), endpoint: 'ollama' },
    },
    {
      id: 'SF-done-3', state: 'completed', updatedAt: T0 - 180_000, startedAt: T0 - 210_000,
      sessionId: MAIN, worker: false, trace: { ...completedTrace('SF-done-3', T0 - 210_000), endpoint: 'go' },
    },
    {
      id: 'SF-done-4', state: 'completed', updatedAt: T0 - 240_000, startedAt: T0 - 270_000,
      sessionId: MAIN, worker: false, trace: { ...completedTrace('SF-done-4', T0 - 270_000), endpoint: 'go' },
    },
  ]
}

function makeView(over: Partial<BridgeView> = {}): BridgeView {
  return enabledLiveView({
    sessionId: MAIN,
    connected: true,
    allowSend: true,
    remembered: true,
    rememberVersion: 1,
    remember: {
      grant: { sessionId: MAIN, sessionLabel: '日常开发', isCurrentSession: true, write: true, rememberedAt: T0 - 3600_000 },
      hasCompletedJob: true,
      eligible: true,
      needsRememberedArg: false,
    },
    parallel: { enabled: true, max: 2, effective: 2, available: true, running: 2, queued: 0, folders: false },
    workers: [
      { sessionId: 'w-1', title: '工作会话1', state: 'running' },
      { sessionId: 'w-idle', title: '工作会话2', state: 'idle' },
    ],
    jobs: makeJobs(),
    ...over,
  })
}

function rowOf(scope: ParentNode, id: string): HTMLLIElement {
  const hit = [...scope.querySelectorAll<HTMLLIElement>('li.hb-job')].find(li => textOf(li).includes(id))
  if (!hit) throw new Error(`未找到任务行 ${id}`)
  return hit
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 })
  localStorage.setItem(INTRO_KEY, '1')
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('panel-keys · 面板刷新保焦点、统一 Esc 次序、窄屏往返与排队展开', () => {
  it('1. 取消确认中目标自己完成或消失：清掉确认状态、焦点回该行或面板，Ctrl+F 与 Esc 一次生效', async () => {
    let current = makeView()
    const dock = await mountRealDock({
      sessionId: MAIN,
      async respond() { return { ok: true, value: current } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dlg = dock.dialog()

    // 1A: 确认取消 SF-run-1，2s 刷新后 SF-run-1 自己变成 completed
    await press(buttonNamed(rowOf(dlg, 'SF-run-1'), '取消'))
    expect(dlg.querySelector('.hb-confirm')).not.toBeNull()
    expect(document.activeElement).toBe(buttonNamed(dlg, '保留任务'))

    current = makeView({
      jobs: current.jobs.map(j => j.id === 'SF-run-1'
        ? { ...j, state: 'completed', updatedAt: T0 + 2_000, trace: completedTrace('SF-run-1', T0 - 15_000) }
        : j),
    })
    await advancePoll(2000)

    expect(dlg.querySelector('.hb-confirm')).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
    expect(rowOf(dlg, 'SF-run-1').contains(document.activeElement)).toBe(true)

    // 紧接着直接按 Ctrl+F 一次就能打开查找
    await sendKey(document.activeElement!, { key: 'f', ctrlKey: true })
    expect(dlg.querySelector('[data-hb="find-input"]')).not.toBeNull()
    expect(document.activeElement).toBe(dlg.querySelector('[data-hb="find-input"]'))

    // Esc 一次退出查找，再开管理连接后 Esc 一次就关管理连接（没有残留 confirming 空吞）
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.querySelector('[data-hb="find-input"]')).toBeNull()
    await openManage(dlg)
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(buttonNamed(dlg, '管理连接').getAttribute('aria-expanded')).toBe('false')

    // 1B: 确认取消 SF-run-2，2s 刷新后 SF-run-2 从列表消失
    await press(buttonNamed(rowOf(dlg, 'SF-run-2'), '取消'))
    expect(dlg.querySelector('.hb-confirm')).not.toBeNull()
    current = makeView({ jobs: current.jobs.filter(j => j.id !== 'SF-run-2') })
    await advancePoll(2000)

    expect(dlg.querySelector('.hb-confirm')).toBeNull()
    expect(document.activeElement).toBe(dlg.querySelector('.hb-panel'))

    // 直接按 Ctrl+F 一次打开查找，再按 Esc 一次关查找、再按一次关面板
    await sendKey(document.activeElement!, { key: 'f', ctrlKey: true })
    expect(dlg.querySelector('[data-hb="find-input"]')).not.toBeNull()
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.querySelector('[data-hb="find-input"]')).toBeNull()
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(dock.trigger())
  })

  it('2. 获焦行内按钮因刷新卸载时回到该行还在的按钮，整行消失回面板；焦点在别处或面板关闭绝不抢焦', async () => {
    const jWithTrace: BridgeJob = {
      id: 'SF-foc-trace', state: 'running', updatedAt: T0 + 1_000, trace: runningTrace('SF-foc-trace', T0),
    }
    const jNoTrace: BridgeJob = {
      id: 'SF-foc-plain', state: 'running', updatedAt: T0 + 500,
    }
    const jDrop: BridgeJob = {
      id: 'SF-foc-drop', state: 'completed', updatedAt: T0, trace: completedTrace('SF-foc-drop', T0 - 5_000),
    }
    let current = makeView({ jobs: [jWithTrace, jNoTrace, jDrop] })

    const outside = document.createElement('input')
    outside.setAttribute('data-external', 'true')
    document.body.append(outside)
    onTestFinished(() => outside.remove())

    const dock = await mountRealDock({
      sessionId: MAIN,
      async respond() { return { ok: true, value: current } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dlg = dock.dialog()

    // 2A: 有时间线的行焦点在「取消」，刷新变完成 -> 焦点回到该行还在的按钮（详情）
    const cancel1 = buttonNamed(rowOf(dlg, 'SF-foc-trace'), '取消')
    act(() => cancel1.focus())
    expect(document.activeElement).toBe(cancel1)
    current = makeView({
      jobs: [{ ...jWithTrace, state: 'completed', trace: completedTrace('SF-foc-trace', T0) }, jNoTrace, jDrop],
    })
    await advancePoll(2000)
    const row1 = rowOf(dlg, 'SF-foc-trace')
    expect(document.activeElement).toBeInstanceOf(HTMLButtonElement)
    expect(row1.contains(document.activeElement)).toBe(true)

    // 2B: 无时间线的行焦点在「取消」，刷新变完成 -> 焦点回到该行还在的按钮（复制）
    const cancel2 = buttonNamed(rowOf(dlg, 'SF-foc-plain'), '取消')
    act(() => cancel2.focus())
    current = makeView({
      jobs: [{ ...jWithTrace, state: 'completed', trace: completedTrace('SF-foc-trace', T0) }, { ...jNoTrace, state: 'completed' }, jDrop],
    })
    await advancePoll(2000)
    const row2 = rowOf(dlg, 'SF-foc-plain')
    expect(document.activeElement).toBeInstanceOf(HTMLButtonElement)
    expect(row2.contains(document.activeElement)).toBe(true)

    // 2C: 焦点在某行「详情」，刷新后整行消失 -> 焦点回到面板 .hb-panel
    const traceDrop = rowOf(dlg, 'SF-foc-drop').querySelector<HTMLButtonElement>('button.hb-trace-toggle')!
    act(() => traceDrop.focus())
    current = makeView({
      jobs: [{ ...jWithTrace, state: 'completed', trace: completedTrace('SF-foc-trace', T0) }, { ...jNoTrace, state: 'completed' }],
    })
    await advancePoll(2000)
    expect(document.activeElement).toBe(dlg.querySelector('.hb-panel'))

    // 2D: 焦点在面板外面的外部输入框时，2s 刷新把任务行改掉或移除，绝不抢焦点
    act(() => outside.focus())
    expect(document.activeElement).toBe(outside)
    current = makeView({ jobs: [] })
    await advancePoll(2000)
    expect(document.activeElement).toBe(outside)

    // 2E: 面板关闭后，焦点在外部输入框绝不抢焦
    await press(dlg.querySelector<HTMLButtonElement>('[data-hb="footer-close"]')!)
    expect(dlg.hasAttribute('open')).toBe(false)
    act(() => outside.focus())
    await advancePoll(4000)
    expect(document.activeElement).toBe(outside)
  })

  it('3. Esc 按统一次序从最里层逐层关闭：确认框 → 改权限小表单 → 管理连接 → 查找 → 面板（焦点在外部层也不越级或连关两层）', async () => {
    const view = makeView()
    const dock = await mountRealDock({
      sessionId: MAIN,
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dlg = dock.dialog()

    // 3A: 同时打开 查找 + 管理连接 + 改权限 + 停用确认
    await sendKey(document.activeElement!, { key: 'f', ctrlKey: true })
    const findInput = dlg.querySelector<HTMLInputElement>('[data-hb="find-input"]')!
    await typeNative(findInput, 'SF-run')
    await openManage(dlg)
    await press(dlg.querySelector<HTMLButtonElement>('[data-hb-action="change-permission"]')!)
    expect(dlg.querySelector('[data-hb-remember-form="permission"]')).not.toBeNull()
    await press(buttonNamed(dlg, '停用并撤销全部授权'))
    expect(dlg.querySelector('.hb-manage-confirm')).not.toBeNull()

    // 按住 Esc (repeat: true) 不应触发关闭
    await sendKey(document.activeElement!, { key: 'Escape', repeat: true })
    expect(dlg.querySelector('.hb-manage-confirm')).not.toBeNull()

    // Esc #1: 只关停用确认框，改权限、管理连接、查找仍在
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.querySelector('.hb-manage-confirm')).toBeNull()
    expect(dlg.querySelector('[data-hb-remember-form="permission"]')).not.toBeNull()
    expect(buttonNamed(dlg, '管理连接').getAttribute('aria-expanded')).toBe('true')
    expect(dlg.querySelector('[data-hb="find-input"]')).not.toBeNull()
    expect(document.activeElement).toBe(buttonNamed(dlg, '停用并撤销全部授权'))

    // Esc #2: 焦点此时在「停用桥接」（改权限表单外部！），只关改权限小表单，管理连接与查找仍在
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.querySelector('[data-hb-remember-form="permission"]')).toBeNull()
    expect(buttonNamed(dlg, '管理连接').getAttribute('aria-expanded')).toBe('true')
    expect(dlg.querySelector('[data-hb="find-input"]')).not.toBeNull()

    // Esc #3: 焦点移到面板外层（查找框）也按统一次序先关管理连接，再留查找
    act(() => findInput.focus())
    await sendKey(findInput, { key: 'Escape' })
    expect(buttonNamed(dlg, '管理连接').getAttribute('aria-expanded')).toBe('false')
    expect(dlg.querySelector<HTMLInputElement>('[data-hb="find-input"]')?.value).toBe('SF-run')
    expect(dlg.hasAttribute('open')).toBe(true)

    // Esc #4: 关查找，面板仍开
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.querySelector('[data-hb="find-input"]')).toBeNull()
    expect(dlg.hasAttribute('open')).toBe(true)

    // Esc #5: 关面板并还焦给触发器
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(dock.trigger())
  })

  it('4. 窄屏进管理连接子页再返回：Esc 不空吞，查找框文字与过滤一致，展开的时间线保留', async () => {
    const origMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query.includes('600px') || query.includes('520px'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    })
    onTestFinished(() => {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      })
    })

    const view = makeView()
    const dock = await mountRealDock({
      sessionId: MAIN,
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dlg = dock.dialog()

    // 展开 SF-run-1 时间线 + Ctrl+F 输入 SF-run
    const traceBtn = dlg.querySelector<HTMLButtonElement>('button.hb-trace-toggle[aria-label="任务 SF-run-1 详情"]')!
    await press(traceBtn)
    expect(traceBtn.getAttribute('aria-expanded')).toBe('true')
    await sendKey(traceBtn, { key: 'f', ctrlKey: true })
    const findInput = dlg.querySelector<HTMLInputElement>('[data-hb="find-input"]')!
    await typeNative(findInput, 'SF-run')
    expect(textOf(findInput.parentElement!)).toContain('匹配 2 条')

    // 进入窄屏管理连接子页并打开停用确认
    await press(buttonNamed(dlg, '管理连接'))
    expect(dlg.querySelector('.hb-manage--page')).not.toBeNull()
    await press(buttonNamed(dlg, '停用并撤销全部授权'))
    expect(dlg.querySelector('.hb-manage-confirm')).not.toBeNull()

    // Esc #1 必须先关停用确认，不空吞也不关子页
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.querySelector('.hb-manage-confirm')).toBeNull()
    expect(dlg.querySelector('.hb-manage--page')).not.toBeNull()

    // Esc #2 退出子页回正文：查找文字、过滤与展开的时间线必须都还在
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.querySelector('.hb-manage--page')).toBeNull()
    const findAfterEsc = dlg.querySelector<HTMLInputElement>('[data-hb="find-input"]')!
    expect(findAfterEsc).not.toBeNull()
    expect(findAfterEsc.value).toBe('SF-run')
    expect(textOf(findAfterEsc.parentElement!)).toContain('匹配 2 条')
    const traceAfterEsc = dlg.querySelector<HTMLButtonElement>('button.hb-trace-toggle[aria-label="任务 SF-run-1 详情"]')!
    expect(traceAfterEsc.getAttribute('aria-expanded')).toBe('true')

    // 再点「管理连接」进子页，然后点「← 返回」回正文：同样保留查找字、过滤与展开时间线
    await press(buttonNamed(dlg, '管理连接'))
    expect(dlg.querySelector('.hb-manage--page')).not.toBeNull()
    await press(dlg.querySelector<HTMLButtonElement>('[data-hb="manage-back"]')!)
    expect(dlg.querySelector('.hb-manage--page')).toBeNull()
    const findAfterBack = dlg.querySelector<HTMLInputElement>('[data-hb="find-input"]')!
    expect(findAfterBack.value).toBe('SF-run')
    expect(textOf(findAfterBack.parentElement!)).toContain('匹配 2 条')
    const traceAfterBack = dlg.querySelector<HTMLButtonElement>('button.hb-trace-toggle[aria-label="任务 SF-run-1 详情"]')!
    expect(traceAfterBack.getAttribute('aria-expanded')).toBe('true')
    expect(traceAfterBack.closest('.hb-trace')?.querySelector('.hb-trace-detail')).not.toBeNull()

    // 之后 Esc 一次关查找，再按一次关面板
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.querySelector('[data-hb="find-input"]')).toBeNull()
    await sendKey(document.activeElement!, { key: 'Escape' })
    expect(dlg.hasAttribute('open')).toBe(false)
  })

  it('5. 排队任务时间线展开时又来新排队任务，不把已展开的那笔折起', async () => {
    const q1: BridgeJob = {
      id: 'SF-q-1', state: 'queued', updatedAt: T0 + 1_000, position: 1,
      trace: { id: 'SF-q-1', state: 'queued', steps: [{ phase: 'queued', at: T0 + 1_000 }] },
    }
    const q2: BridgeJob = {
      id: 'SF-q-2', state: 'queued', updatedAt: T0 + 3_000, position: 2,
      trace: { id: 'SF-q-2', state: 'queued', steps: [{ phase: 'queued', at: T0 + 3_000 }] },
    }
    let current = makeView({
      parallel: { enabled: true, max: 2, effective: 2, available: true, running: 2, queued: 1, folders: false },
      jobs: [q1],
    })
    const dock = await mountRealDock({
      sessionId: MAIN,
      async respond() { return { ok: true, value: current } },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dlg = dock.dialog()

    const q1Toggle = dlg.querySelector<HTMLButtonElement>('button.hb-trace-toggle[aria-label="任务 SF-q-1 详情"]')!
    await press(q1Toggle)
    expect(q1Toggle.getAttribute('aria-expanded')).toBe('true')
    // 移焦离开该行，避免依赖 focusedJob
    act(() => buttonNamed(dlg, '刷新状态').focus())

    current = makeView({
      parallel: { enabled: true, max: 2, effective: 2, available: true, running: 2, queued: 2, folders: false },
      jobs: [q1, q2],
    })
    await advancePoll(2000)

    const q1Row = rowOf(dlg, 'SF-q-1')
    const q2Row = rowOf(dlg, 'SF-q-2')
    expect(q1Row.hidden).toBe(false)
    expect(q1Row.querySelector('button.hb-trace-toggle')?.getAttribute('aria-expanded')).toBe('true')
    expect(q2Row.hidden).toBe(true)

    // 手动收起时间线并移开焦点后，两笔排队可正常折叠
    const q1ToggleAfter = q1Row.querySelector<HTMLButtonElement>('button.hb-trace-toggle')!
    await press(q1ToggleAfter)
    expect(q1ToggleAfter.getAttribute('aria-expanded')).toBe('false')
    act(() => buttonNamed(dlg, '刷新状态').focus())
    expect(rowOf(dlg, 'SF-q-1').hidden).toBe(true)
    expect(rowOf(dlg, 'SF-q-2').hidden).toBe(true)
  })
})
