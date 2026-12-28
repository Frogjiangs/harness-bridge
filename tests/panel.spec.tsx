// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Clearly fake fixtures: no real session, account, provider, alias or code.
const view = (over: Partial<BridgeView> = {}): BridgeView => ({
  sessionId: 'mock-session-a', available: true, busy: false, model: 'flash-1214', provider: 'smart-flash',
  enabled: false, alias: '', connected: false, allowSend: false, jobs: [], ...over,
})
const LINK = 'dsh-0123456789abcdef01234567'
const enabled = (over: Partial<BridgeView> = {}) => view({ enabled: true, alias: LINK, ...over })
const T0 = Date.UTC(2026, 11, 15, 12, 0, 0)

type SendFn = (a: PanelAction) => Promise<BridgeView | void>
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
})

function mount(initial: BridgeView, impl: SendFn = async () => {}) {
  let current = initial
  const send = vi.fn(async (action: PanelAction) => await impl(action) ?? current)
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
const textOf = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ')
const hasButton = (scope: ParentNode, name: string) =>
  [...scope.querySelectorAll('button')].some(b => b.textContent?.trim() === name)

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const all = [...scope.querySelectorAll('button')]
  const hit = all.find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name)
  if (!hit) throw new Error(`没有按钮「${name}」，现有：${all.map(b => b.textContent?.trim()).join(' / ')}`)
  return hit
}

function fieldLabelled(scope: ParentNode, label: string): HTMLInputElement {
  const el = [...scope.querySelectorAll('label')].find(l => l.textContent?.includes(label))
  const input = el?.htmlFor ? document.getElementById(el.htmlFor) : el?.querySelector('input')
  if (!(input instanceof HTMLInputElement)) throw new Error(`没有输入框「${label}」`)
  return input
}

function jobRow(scope: ParentNode, id: string): HTMLElement {
  const row = [...scope.querySelectorAll('li')].find(li => li.querySelector(`[title="${id}"]`))
  if (!row) throw new Error(`没有任务 ${id}`)
  return row
}

/** A click as the browser dispatches it, letting any send() continuation settle inside act. */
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

/** Typing: set the native value (bypassing React's tracker) and fire the input event React listens to. */
function typeInto(input: HTMLInputElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  act(() => {
    setValue?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** A send() the test settles by hand; resolve() lets the panel's continuation run inside act. */
function deferred() {
  let settle: () => void = () => {}
  const promise = new Promise<void>(ok => { settle = ok })
  return {
    promise,
    resolve: () => act(async () => {
      settle()
      await tick()
    }),
  }
}

describe('默认与空白状态', () => {
  it('默认关闭、只查状态：给出启用说明，不配对、不发送、不索取密钥', () => {
    const { host, send } = mount(view())
    const text = textOf(host)
    expect(text).toContain('已关闭（默认）')
    expect(text).toContain('未连接')
    expect(text).not.toContain('还没有任务')
    expect(host.querySelector('.hb-jobs-section')).toBeNull()
    expect(text).toContain('方便在 T3、Cursor 等工具里认出它')
    expect(hasButton(host, '确认配对')).toBe(false)
    expect(buttonNamed(host, '启用桥接').disabled).toBe(true)
    expect([...host.querySelectorAll('label')].map(l => l.textContent)).toEqual(['会话别名'])
    expect(host.querySelector('input[type="password"]')).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })

  it('没有会话时只显示空白说明和关闭按钮', async () => {
    const { host, close, send } = mount(view({ sessionId: '' }))
    expect(textOf(host)).toContain('没有当前会话')
    expect([...host.querySelectorAll('button')].map(b => b.getAttribute('aria-label'))).toEqual(['Switch to English', '关闭面板'])
    await press(buttonNamed(host, '关闭面板'))
    expect(close).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
  })

  it('渲染出的类名全部带 hb- 前缀，且没有密码框', () => {
    const busy = mount(enabled({
      provider: 'sf-mock-go', busy: true, available: false, reason: '模拟原因', connected: true, allowSend: true,
      expiresAt: Date.now() + 60_000, pending: { id: 'mock-req-9', code: '123456' },
      jobs: ['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'uncertain', 'paused']
        .map((state, i) => ({ id: `mock-job-${state}`, state, updatedAt: T0 + i, error: state === 'failed' ? '模拟错误' : undefined })),
      route: { mode: 'balanced', active: 'go', budget: { active: true, available: 1 }, meters: { go: { windows: [{ label: '5h', used: 0.1 }] } } },
    }))
    const fresh = mount(view())
    for (const host of [busy.host, fresh.host]) {
      const tokens = [...host.querySelectorAll('[class]')].flatMap(el => [...el.classList])
      expect(tokens.length).toBeGreaterThan(20)
      expect(tokens.filter(t => !t.startsWith('hb-'))).toEqual([])
      expect(host.querySelector('input[type="password"]')).toBeNull()
    }
  })
})

describe('启用、停用与断开', () => {
  it('启用需有效别名，发送去掉首尾空格的别名，主控确认后才报告成功', async () => {
    const pending = deferred()
    const { host, send, render } = mount(view(), () => pending.promise)
    typeInto(fieldLabelled(host, '会话别名'), '  前端会话  ')
    await press(buttonNamed(host, '启用桥接'))
    expect(send).toHaveBeenCalledWith({ kind: 'enable', alias: '前端会话' })
    expect(textOf(host)).toContain('正在启用桥接…')
    expect(buttonNamed(host, '正在启用…').disabled).toBe(true)
    expect(buttonNamed(host, '刷新状态').disabled).toBe(true)
    expect(buttonNamed(host, '关闭面板').disabled).toBe(false)

    expect(textOf(host)).not.toContain('已启用桥接。')
    render(enabled())
    await pending.resolve()
    expect(textOf(host)).toContain('已启用桥接。')
    expect(textOf(host)).toContain(LINK)
    // 0.2.19 ruling: the typed alias is shown before the generated connection name.
    expect(textOf(host)).toContain('前端会话 ·')
  })

  it('拒绝看起来像密钥的别名和过长的别名', async () => {
    const { host, send } = mount(view())
    typeInto(fieldLabelled(host, '会话别名'), 'sk-mock0000000000000000')
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('这看起来像密钥或令牌')
    await press(buttonNamed(host, '启用桥接'))
    expect(send).not.toHaveBeenCalled()
    typeInto(fieldLabelled(host, '会话别名'), '会'.repeat(33))
    expect(textOf(host)).toContain('别名最多 32 个字符')
    expect(buttonNamed(host, '启用桥接').disabled).toBe(true)
    typeInto(fieldLabelled(host, '会话别名'), 'my-project-frontend-main')
    expect(buttonNamed(host, '启用桥接').disabled).toBe(false)
  })

  it('断开与停用给出确定反馈；失败如实报告并解锁按钮', async () => {
    let fail = false
    const { host, send } = mount(enabled({ connected: true }), async action => {
      if (fail) throw new Error('主控离线')
      if (action.kind === 'disconnect') return enabled({ connected: false })
    })
    await openManage(host)
    await press(buttonNamed(host, '断开连接'))
    expect(send).toHaveBeenLastCalledWith({ kind: 'disconnect' })
    expect(textOf(host)).toContain('已断开连接。')
    // The region closes after the action, so nothing shifts under a second click.
    expect(hasButton(host, '停用桥接')).toBe(false)

    fail = true
    await openManage(host)
    await press(buttonNamed(host, '停用桥接'))
    await press(buttonNamed(host, '确认停用'))
    expect(send).toHaveBeenLastCalledWith({ kind: 'disable' })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('停用桥接：主控离线')
    expect(buttonNamed(host, '停用桥接').disabled).toBe(false)
  })

  it('视图先于 send 更新时立即确认成功', async () => {
    const pending = deferred()
    const { host, render } = mount(enabled({ connected: true }), () => pending.promise)
    await openManage(host)
    await press(buttonNamed(host, '断开连接'))
    render(enabled({ connected: false }))
    await pending.resolve()
    expect(textOf(host)).toContain('已断开连接。')
    expect(textOf(host)).not.toContain('结果未确认')
  })

  it('连续点击只发送一次', async () => {
    const pending = deferred()
    const { host, send } = mount(enabled({ connected: true }), () => pending.promise)
    await openManage(host)
    const button = buttonNamed(host, '断开连接')
    await act(async () => {
      button.click()
      button.click()
      await tick()
    })
    expect(send).toHaveBeenCalledTimes(1)
    await pending.resolve()
  })
})

describe('配对校验', () => {
  const pending = { id: 'mock-req-1', code: '482913' }

  it('只有输入与本会话请求一致的校验码才能确认；默认仅查状态', async () => {
    const { host, send } = mount(enabled({ pending }))
    expect(textOf(host)).not.toContain('482913')
    const confirm = () => buttonNamed(host, '确认配对')
    const code = fieldLabelled(host, '工具显示的校验码')
    expect(confirm().disabled).toBe(true)

    typeInto(code, '4829')
    expect(textOf(host)).toContain('已输入 4/6 位')
    expect(confirm().disabled).toBe(true)
    typeInto(code, '482 914')
    expect(textOf(host)).toContain('校验码不一致')
    expect(confirm().disabled).toBe(true)
    typeInto(code, '482-913')
    expect(textOf(host)).toContain('校验码一致')
    expect(confirm().disabled).toBe(false)

    expect(fieldLabelled(host, '允许这个工具发送和取消任务').checked).toBe(false)
    await press(confirm())
    expect(send).toHaveBeenCalledWith({ kind: 'pair', id: 'mock-req-1', accept: true, allowSend: false })
  })

  it('发送任务需手动勾选；全角数字也能核对', async () => {
    const { host, send } = mount(enabled({ pending }), async () => enabled({ connected: true, allowSend: true }))
    typeInto(fieldLabelled(host, '工具显示的校验码'), '４８２９１３')
    await press(fieldLabelled(host, '允许这个工具发送和取消任务'))
    await press(buttonNamed(host, '确认配对'))
    expect(send).toHaveBeenCalledWith({ kind: 'pair', id: 'mock-req-1', accept: true, allowSend: true })
    expect(textOf(host)).toContain('已确认配对：这个工具可以查看和取消任务')
  })

  it.each([
    enabled(),
    enabled({ connected: true, allowSend: true }),
  ])('配对请求消失仍须确认实际连接和权限', async reply => {
    const { host, render } = mount(enabled({ pending }), async () => reply)
    typeInto(fieldLabelled(host, '工具显示的校验码'), '482913')
    await press(buttonNamed(host, '确认配对'))
    expect(textOf(host)).toContain('确认配对：结果未确认，请刷新核对。')
    render(enabled({ connected: true }))
    expect(textOf(host)).not.toContain('已确认配对：')
  })

  it('请求被替换后重置，不替旧请求代签', () => {
    const { host, send, render } = mount(enabled({ pending }))
    typeInto(fieldLabelled(host, '工具显示的校验码'), '482913')
    expect(buttonNamed(host, '确认配对').disabled).toBe(false)

    render(enabled({ pending: { id: 'mock-req-2', code: '771204' } }))
    const code = fieldLabelled(host, '工具显示的校验码')
    expect(code.value).toBe('')
    expect(buttonNamed(host, '确认配对').disabled).toBe(true)
    typeInto(code, '482913')
    expect(buttonNamed(host, '确认配对').disabled).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })

  it('拒绝随时可用；忙碌、不可用或已停用时不能确认', async () => {
    const { host, send, render } = mount(enabled({ pending, busy: true }), async () => enabled())
    typeInto(fieldLabelled(host, '工具显示的校验码'), '482913')
    expect(textOf(host)).toContain('会话忙碌')
    expect(buttonNamed(host, '确认配对').disabled).toBe(true)
    render(enabled({ pending, available: false, reason: '模拟原因：模型不是 smart-flash' }))
    expect(buttonNamed(host, '确认配对').disabled).toBe(true)
    render(view({ pending }))
    expect(buttonNamed(host, '确认配对').disabled).toBe(true)
    render(enabled({ pending }))
    expect(buttonNamed(host, '确认配对').disabled).toBe(false)
    render(enabled({ pending, busy: true, available: false, reason: 'busy' }))
    expect(buttonNamed(host, '确认配对').disabled).toBe(false)
    expect(textOf(host)).toContain('空闲后才能发送新任务')
    expect(textOf(host)).not.toContain('桥接不可用')

    render(enabled({ pending, busy: true }))
    await press(buttonNamed(host, '拒绝'))
    expect(send).toHaveBeenCalledWith({ kind: 'pair', id: 'mock-req-1', accept: false, allowSend: false })
    expect(textOf(host)).toContain('已拒绝该配对请求。')
  })

  it('切换会话会清空草稿与反馈', async () => {
    const { host, render } = mount(enabled({ pending }), async () => {
      throw new Error('模拟失败')
    })
    typeInto(fieldLabelled(host, '工具显示的校验码'), '482913')
    await press(buttonNamed(host, '刷新状态'))
    expect(textOf(host)).toContain('刷新失败：模拟失败')

    render(enabled({ sessionId: 'mock-session-b', pending }))
    expect(fieldLabelled(host, '工具显示的校验码').value).toBe('')
    expect(textOf(host)).not.toContain('刷新失败')
    expect(buttonNamed(host, '确认配对').disabled).toBe(true)
  })

  it('格式异常的校验码只能拒绝', () => {
    const { host } = mount(enabled({ pending: { id: 'mock-req-3', code: '1' } }))
    expect(textOf(host)).toContain('校验码格式异常')
    expect(fieldLabelled(host, '工具显示的校验码').disabled).toBe(true)
    expect(buttonNamed(host, '确认配对').disabled).toBe(true)
    expect(buttonNamed(host, '拒绝').disabled).toBe(false)
  })
})

describe('任务与取消', () => {
  it('空列表说明仅查状态的连接不能提交任务', () => {
    const { host } = mount(enabled({ connected: true }))
    expect(textOf(host)).toContain('还没有任务。当前连接只能查看，这个工具不能发单。')
    expect(textOf(host)).toContain('只能查看')
  })

  it('取消需二次确认；运行时确认前显示「取消未确认」', async () => {
    const job = { id: 'mock-job-1', state: 'running', updatedAt: T0 }
    const live = (state: string) => enabled({ connected: true, allowSend: true, jobs: [{ ...job, state }] })
    const { host, send, render } = mount(live('running'))

    await press(buttonNamed(jobRow(host, 'mock-job-1'), '取消任务'))
    expect(textOf(jobRow(host, 'mock-job-1'))).toContain('确定取消这个任务？')
    await press(buttonNamed(jobRow(host, 'mock-job-1'), '保留任务'))
    expect(send).not.toHaveBeenCalled()

    await press(buttonNamed(jobRow(host, 'mock-job-1'), '取消任务'))
    await press(buttonNamed(jobRow(host, 'mock-job-1'), '确认取消'))
    expect(send).toHaveBeenCalledWith({ kind: 'cancel', id: 'mock-job-1' })
    expect(textOf(jobRow(host, 'mock-job-1'))).toContain('运行中')
    expect(textOf(jobRow(host, 'mock-job-1'))).toContain('取消未确认')

    render(live('cancelling'))
    expect(textOf(jobRow(host, 'mock-job-1'))).toContain('运行时已收到取消请求，正在停止')
    expect(hasButton(jobRow(host, 'mock-job-1'), '重新发送取消')).toBe(false)

    render(live('cancelled'))
    expect(textOf(jobRow(host, 'mock-job-1'))).toContain('已取消（运行时已确认）')
  })

  it('取消失败与取消前已完成都如实反馈', async () => {
    const queued = { id: 'mock-job-2', state: 'queued', updatedAt: T0 }
    const running = { id: 'mock-job-3', state: 'running', updatedAt: T0 + 1 }
    let fail = true
    const { host, render } = mount(enabled({ connected: true, allowSend: true, jobs: [queued, running] }), async () => {
      if (fail) throw new Error('运行时无响应')
    })
    await press(buttonNamed(jobRow(host, 'mock-job-2'), '取消任务'))
    await press(buttonNamed(jobRow(host, 'mock-job-2'), '确认取消'))
    expect(textOf(jobRow(host, 'mock-job-2'))).toContain('取消请求：运行时无响应')
    expect(hasButton(jobRow(host, 'mock-job-2'), '重新发送取消')).toBe(true)

    fail = false
    await press(buttonNamed(jobRow(host, 'mock-job-3'), '取消任务'))
    await press(buttonNamed(jobRow(host, 'mock-job-3'), '确认取消'))
    render(enabled({ connected: true, allowSend: true, jobs: [queued, { ...running, state: 'completed' }] }))
    expect(textOf(jobRow(host, 'mock-job-3'))).toContain('取消未生效：任务在取消前已完成')
  })

  it('终态、未知状态与错误清楚显示，只有排队或运行中的任务可取消', () => {
    const jobs = [
      { id: 'mock-job-ok', state: 'completed', updatedAt: T0 },
      { id: 'mock-job-bad', state: 'failed', updatedAt: T0 + 1, error: '模拟错误：上游 429' },
      { id: 'mock-job-unsure', state: 'uncertain', updatedAt: T0 + 2 },
      { id: 'mock-job-odd', state: 'paused', updatedAt: T0 + 3 },
      { id: 'mock-job-queued', state: 'queued', updatedAt: T0 + 4 },
    ]
    const { host } = mount(enabled({ jobs }))
    expect(textOf(jobRow(host, 'mock-job-ok'))).toContain('已完成')
    expect(textOf(jobRow(host, 'mock-job-bad'))).toContain('模拟错误：上游 429。')
    expect(textOf(jobRow(host, 'mock-job-unsure'))).toContain('待核实')
    expect(textOf(jobRow(host, 'mock-job-odd'))).toContain('未知状态（paused）')
    for (const id of ['mock-job-ok', 'mock-job-bad', 'mock-job-unsure', 'mock-job-odd']) {
      expect(hasButton(jobRow(host, id), '取消')).toBe(false)
    }
    expect(hasButton(jobRow(host, 'mock-job-queued'), '取消')).toBe(true)
    expect([...host.querySelectorAll('.hb-job-id')][0]?.textContent).toBe('mock-job-queued')
  })

  it('任务过多时只显示最近 20 个并说明', () => {
    const jobs = Array.from({ length: 25 }, (_, i) => ({ id: `mock-job-${i}`, state: 'completed', updatedAt: T0 + i }))
    const { host } = mount(enabled({ jobs }))
    expect(host.querySelectorAll('.hb-job')).toHaveLength(20)
    expect(textOf(host)).toContain('另有 5 个更早的任务没显示')
  })

  it('只有待核实的不确定任务可以二次确认解除暂停，原结果仍不确定', async () => {
    const review = { id: 'needs-review', state: 'uncertain', updatedAt: T0, needsReview: true }
    const old = { id: 'already-reviewed', state: 'uncertain', updatedAt: T0 - 1 }
    const { host, send, render } = mount(enabled({ jobs: [review, old] }), async () =>
      enabled({ jobs: [{ ...review, needsReview: false }, old] }))
    const row = () => jobRow(host, review.id)
    expect(hasButton(jobRow(host, old.id), '已停止，继续会话…')).toBe(false)
    expect(hasButton(row(), '我看过了，已停止')).toBe(false)
    await press(buttonNamed(row(), '已停止，继续会话…'))
    await press(buttonNamed(row(), '暂不解除'))
    expect(send).not.toHaveBeenCalled()
    await press(buttonNamed(row(), '已停止，继续会话…'))
    await press(buttonNamed(row(), '我看过了，已停止'))
    expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'reconcile', id: review.id })
    render(enabled({ jobs: [{ ...review, needsReview: false }, old] }))
    expect(textOf(row())).toContain('待核实')
    expect(textOf(host)).toContain('原任务已确认停止，结果仍不明，不会自动重发')
    expect(textOf(host)).not.toContain('原任务仍待核实')
    expect(hasButton(row(), '已停止，继续会话…')).toBe(false)
  })
})

describe('状态横幅与只读信息', () => {
  it('不可用与忙碌都清楚标出，并阻止启用', () => {
    const { host, render } = mount(view({ available: false, reason: '模拟原因：当前模型不是 smart-flash' }))
    expect(textOf(host)).toContain('桥接不可用：模拟原因：当前模型不是 smart-flash')
    typeInto(fieldLabelled(host, '会话别名'), '测试会话')
    expect(buttonNamed(host, '启用桥接').disabled).toBe(true)
    render(view({ busy: true }))
    expect(textOf(host)).toContain('会话忙碌')
    expect(buttonNamed(host, '启用桥接').disabled).toBe(true)
    render(view())
    expect(buttonNamed(host, '启用桥接').disabled).toBe(false)
  })

  it('已启用但未连接时使用主控返回的完整连接名配对，剪贴板不可用时可选中复制', async () => {
    const { host } = mount(enabled())
    expect(textOf(host)).toContain('点「复制连接名」，粘到 T3、Cursor 等工具的对话里，说“连上这个 DSH 会话”')
    expect(textOf(host)).toContain('工具会给出 6 位数字，由你本人在这里输入')
    await press(buttonNamed(host, '复制连接名'))
    expect(window.getSelection()?.toString()).toBe(LINK)
    expect(textOf(host)).toContain('请按 Ctrl+C 复制')
    await openManage(host)
    expect(hasButton(host, '断开连接')).toBe(false)
    expect(hasButton(host, '停用桥接')).toBe(true)
  })

  it('模拟数据有醒目标记，真实数据没有', () => {
    const { host, render } = mount(view({ simulation: true }))
    expect(host.querySelector('.hb-banner--sim')?.textContent).toContain('模拟数据')
    render(view({ route: { simulation: true, mode: 'balanced', meters: { go: { windows: [] } } } }))
    expect(textOf(host)).toContain('模拟数据')
    render(view())
    expect(textOf(host)).not.toContain('模拟数据')
  })

  it('按真实 Smart Flash 窗口、美元余额和人民币授权显示只读状态（0.2.3 起窗口显示剩余）', () => {
    const route = {
      mode: 'balanced', active: 'go', budget: { active: false, available: 0 },
      meters: {
        go: { windows: [{ label: '5h', used: 0.42, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] },
        ollama: { windows: [{ label: 'month', used: 0.15 }], includedUsd: 8.5, purchasedUsd: 2.01 },
        official: { windows: [], available: false, balanceCny: 13.6 },
      },
    }
    const { host, render } = mount(enabled({ connected: true, route }))
    const text = textOf(host)
    // Used 42% of the window leaves 58%; used 15% of the month leaves 85%.
    for (const part of ['订阅优先', 'OpenCode Go', '未授权', '5 小时 剩余 58%', '重置', '月 剩余 85%', '套餐余额 $8.50', '另购余额 $2.01', '不可用', '余额 ¥13.60']) {
      expect(text).toContain(part)
    }
    expect(text).not.toContain('已用 42%')
    const labels = [...host.querySelectorAll('button')].map(b => b.textContent?.trim() ?? '')
    expect(labels.filter(l => /付费|额度|批准|授权|充值|grant/i.test(l))).toEqual([])
    render(enabled({ connected: true, route: { ...route, budget: { active: true, available: 12.5 } } }))
    expect(textOf(host)).toContain('已授权 · 可用 ¥12.50')
  })

  it('说明 5 分钟空闲 / 30 分钟上限，并显示剩余时间', () => {
    const { host, render } = mount(enabled({ connected: true, expiresAt: Date.now() + 10 * 60_000 }))
    expect(textOf(host)).toContain('约 10 分钟后')
    expect(textOf(host)).toContain('连接空闲 5 分钟或累计 30 分钟自动断开')
    render(enabled({ connected: true, expiresAt: Date.now() - 60_000 }))
    expect(textOf(host)).toContain('到期，等待主控断开')
  })

  it('刷新发送 read 并报告结果；关闭只调用 close', async () => {
    const { host, send, close } = mount(view())
    await press(buttonNamed(host, '刷新状态'))
    expect(send).toHaveBeenCalledWith({ kind: 'read' })
    expect(textOf(host)).toContain('状态已刷新。')
    await press(buttonNamed(host, '关闭面板'))
    expect(close).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
  })
})
