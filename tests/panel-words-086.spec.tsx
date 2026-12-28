// @vitest-environment jsdom
/** 0.4.86：面板和设置页把宿主、网关报的错说成中文；没见过的错也先说中文，原文放括号里。 */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView, PanelAction } from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, enabledLiveView, liveView, mountRealDock, openManage, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

const ID = 'panel-words-086'
beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

/** What DSH's own gateway client makes of a carrier fault (dsh-api-gateway, carrierFailure). */
const carrier = (said: string) =>
  Object.assign(new Error('client api: harnessBridge/request failed: ' + said), { code: 'gateway/internal' })
/** What a host refusal looks like by the time it reaches the panel. */
const refused = (message: string) => Object.assign(new Error(message), { code: 'gateway/internal' })
const LOST = [
  ['连不上宿主', carrier('Failed to fetch')],
  ['宿主接口还没起来', carrier('transport failure for /api/harnessBridge/request: HTTP 404')],
  ['宿主内部出错', carrier('transport failure for /api/harnessBridge/request: HTTP 500')],
  ['连接已经撤回', new Error('client api: harnessBridge/request has no active Connection')],
] as const

const remembered = (over: Partial<BridgeView> = {}) => enabledLiveView({
  sessionId: ID, connected: true, allowSend: true, remembered: true,
  remember: {
    grant: { sessionId: ID, isCurrentSession: true, write: true, rememberedAt: T0 - 60_000 },
    hasCompletedJob: true, eligible: true, needsRememberedArg: false,
  },
  parallel: { enabled: true, max: 2, running: 0, queued: 0, folders: false },
  ...over,
})

async function panel(view: BridgeView, fail: (action: PanelAction, reads: number) => Error | undefined) {
  let reads = 0
  const dock = await mountRealDock({
    sessionId: ID,
    async respond(_id, action) {
      const error = fail(action, action.kind === 'read' ? ++reads : reads)
      if (error) throw error
      return { ok: true, value: view }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  return dock
}
const alertOf = (scope: ParentNode) => {
  const found = [...scope.querySelectorAll('[role="alert"]')].map(textOf).filter(Boolean)
  expect(found).toHaveLength(1)
  return found[0]!
}
const english = /client api|gateway|failed|fetch|HTTP \d|Connection|transport/i

describe('答复没回来：说没读到，或者结果未确认', () => {
  it.each(LOST)('首次打开时%s', async (_label, error) => {
    const dock = await panel(remembered(), () => error)
    expect(alertOf(dock.dialog())).toBe('没收到 DSH 的答复，请稍后重试。')
    expect(textOf(dock.dialog())).not.toMatch(english)
    expect(buttonNamed(dock.dialog(), '重试').disabled).toBe(false)
  })
  it.each(LOST)('停用时%s，请人刷新核对', async (_label, error) => {
    const dock = await panel(remembered(), action => action.kind === 'disable' ? error : undefined)
    await openManage(dock.dialog())
    await press(buttonNamed(dock.dialog(), '停用并撤销全部授权'))
    await press(buttonNamed(dock.dialog(), '确认停用'))
    expect(alertOf(dock.dialog())).toBe('停用桥接：结果未确认，请刷新核对。')
  })
})

describe('没见过的错：先说中文，原文放括号里', () => {
  const RAW = 'cannot read session holds: disk I/O error'
  it('首次打开', async () => {
    const dock = await panel(remembered(), () => refused(RAW))
    expect(alertOf(dock.dialog())).toBe(`DSH 报错，原因未知（${RAW}）。`)
  })
  it('手动刷新', async () => {
    const dock = await panel(remembered(), (_a, reads) => reads > 1 ? refused(RAW) : undefined)
    await press(buttonNamed(dock.dialog(), '刷新状态'))
    expect(alertOf(dock.dialog())).toBe(`刷新失败：DSH 报错，原因未知（${RAW}）。`)
  })
  it('启用', async () => {
    const dock = await panel(liveView({ sessionId: ID }), a => a.kind === 'enable' ? refused('could not open the local link') : undefined)
    await press(buttonNamed(dock.dialog(), '日常调试'))
    await press(buttonNamed(dock.dialog(), '启用桥接'))
    expect(alertOf(dock.dialog())).toBe('启用桥接：DSH 报错，原因未知（could not open the local link）。')
  })
  it('原文里的目录和链接照旧隐去', async () => {
    const dock = await panel(remembered(), () => refused("EPERM: operation not permitted, rename 'C:\\Users\\someone\\.dsh\\x'"))
    expect(alertOf(dock.dialog())).toContain('原因未知（EPERM')
    expect(alertOf(dock.dialog())).not.toContain('someone')
  })
  it.each([
    ['引号里的中文路径', "EPERM: operation not permitted, rename 'C:\\Users\\张三\\.dsh\\x'"],
    ['没引号的中文路径', 'cannot open C:\\Users\\张三\\项目\\x.db'],
    ['很长的英文', 'x'.repeat(400)],
  ])('原文是%s时，照样先说中文，括号也收得住', async (_label, raw) => {
    const dock = await panel(remembered(), a => a.kind === 'enable' || a.kind === 'disable' ? refused(raw) : undefined)
    await openManage(dock.dialog())
    await press(buttonNamed(dock.dialog(), '停用并撤销全部授权'))
    await press(buttonNamed(dock.dialog(), '确认停用'))
    expect(alertOf(dock.dialog())).toMatch(/^停用桥接：DSH 报错，原因未知（.+）。$/)
    expect(alertOf(dock.dialog())).not.toContain('张三')
  })
})

describe('会碰到的代号都有中文', () => {
  const toggle = (dock: { dialog(): HTMLDialogElement }, label: RegExp) => {
    const row = [...dock.dialog().querySelectorAll('label')].find(l => label.test(textOf(l)))
    const input = row?.querySelector<HTMLInputElement>('input[role="switch"]')
    if (!input) throw new Error('没找到开关 ' + label)
    return input
  }
  it('没记住本机时改开关，不再说成「同时派多笔已关闭」', async () => {
    const dock = await panel(remembered(), a => a.kind === 'folders' || a.kind === 'parallel' ? refused('PARALLEL_OFF') : undefined)
    await openManage(dock.dialog())
    await press(toggle(dock, /自己选文件夹/))
    const text = textOf(dock.dialog())
    expect(text).toContain('没改成：这个会话没有记住本机，这个开关用不了。')
    expect(text).not.toContain('同时派多笔已关闭')
  })
  it.each(LOST)('改开关时%s，不说没改成，也不说已恢复', async (_label, error) => {
    const dock = await panel(remembered(), a => a.kind === 'folders' ? error : undefined)
    await openManage(dock.dialog())
    await press(toggle(dock, /自己选文件夹/))
    expect(alertOf(dock.dialog())).toBe('结果未确认，请刷新核对。')
  })
  it('拒绝已经失效的配对请求：说清楚已失效，不叫人刷新重试', async () => {
    const dock = await panel(remembered({ pending: { id: 'pair-1', code: '482913' } }), a => a.kind === 'pair' ? refused('STALE_PAIR') : undefined)
    await press(buttonNamed(dock.dialog(), '拒绝'))
    expect(alertOf(dock.dialog())).toBe('拒绝配对：这个配对请求已失效。要连接请让工具重新发起配对。')
  })
  it('任务记录正忙时只请人等一等，不提不存在的原任务', async () => {
    const dock = await panel(remembered(), () => refused('JOURNAL_BUSY'))
    expect(alertOf(dock.dialog())).toBe('任务记录正忙，请等一两秒再试。')
  })
  it('要取消的任务已经不在了', async () => {
    const job = { id: 'SF-086', requestId: 'r-086', state: 'running' as const, submittedAt: T0 - 60_000 }
    const dock = await panel(remembered({ jobs: [job] as unknown as BridgeView['jobs'] }), a => a.kind === 'cancel' ? refused('UNKNOWN_JOB') : undefined)
    await press(buttonNamed(dock.dialog(), '取消'))
    await press(buttonNamed(dock.dialog(), '确认取消'))
    expect(textOf(dock.dialog())).toContain('取消请求：没找到这笔任务的记录，可能已经清理。')
    expect(textOf(dock.dialog())).not.toContain('UNKNOWN_JOB')
  })
  it.each([
    ['NOT_SIMULATION_ROUTE', '更改记住权限：当前模型不是「Flash 1214 · 智能订阅」。'],
    ['SIMULATION_UNVERIFIED', '更改记住权限：未能核实「Flash 1214 · 智能订阅」线路。'],
  ])('改记住权限时模型已切走（%s）', async (code, said) => {
    const dock = await panel(remembered(), a => a.kind === 'remember' ? refused(code) : undefined)
    await openManage(dock.dialog())
    await press(buttonNamed(dock.dialog(), '改权限'))
    await press(dock.dialog().querySelector<HTMLElement>('[data-hb-action="confirm-remember"]')!)
    expect(alertOf(dock.dialog())).toBe(said)
    expect(textOf(dock.dialog())).not.toContain(code)
  })
})

it.each([
  ['not-simulation-route', '当前模型不是「Flash 1214 · 智能订阅」', '在模型菜单换成它，再点 ↻ 刷新。'],
  ['permission-bypass', '会话权限是「完全权限」', '把本会话权限换成「仅可查看」或「工作区内修改」，再点 ↻ 刷新。'],
])('用不了时（%s）说原因和一个下一步，不提面板上没有字的按钮', async (reason, why, next) => {
  const dock = await panel(liveView({ sessionId: ID, available: false, reason }), () => undefined)
  expect(textOf(dock.dialog())).toContain(why)
  expect(textOf(dock.dialog())).toContain(next)
  expect(textOf(dock.dialog())).not.toContain('点「刷新状态」')
})

it('宿主还缺一块时，面板正文说缺什么，不露代号', async () => {
  const dock = await panel(liveView({ sessionId: ID, available: false, reason: 'security-disabled: agents' }), () => undefined)
  expect(textOf(dock.dialog())).toContain('宿主缺少桥接所需的安全接口')
  expect(textOf(dock.dialog())).not.toMatch(/security-disabled|原因未知/)
})

describe('插件正在重新加载时，不叫人去查插件开没开', () => {
  it.each(['gateway/service-unavailable', 'harness-bridge/not-loaded'])('停用时 %s', async code => {
    const dock = await panel(remembered(), a => a.kind === 'disable' ? Object.assign(new Error('unavailable'), { code }) : undefined)
    await openManage(dock.dialog())
    await press(buttonNamed(dock.dialog(), '停用并撤销全部授权'))
    await press(buttonNamed(dock.dialog(), '确认停用'))
    expect(alertOf(dock.dialog())).toBe('停用桥接：桥接插件没在运行，可能正在重新加载，请稍后再试。')
  })
})

describe('设置页', () => {
  async function settings(fail: (action: PanelAction, reads: number) => Error | undefined) {
    let reads = 0
    const host = await mountRealDock({
      async respond(_id, action) {
        const error = fail(action, action.kind === 'read' ? ++reads : reads)
        if (error) throw error
        return { ok: true, value: remembered() }
      },
    })
    onTestFinished(() => host.dispose())
    const dock = host.registrations.find(r => r.def.name === 'conversation.input.right')!
    const card = host.registrations.find(r => r.def.name === 'settings.section')!
    await act(async () => {
      host.root.render(<><dock.Component {...dock.def.inject(ID)} /><card.Component {...card.def.inject('')} /></>)
      await settleMicrotasks()
    })
    const live = host.container.querySelector<HTMLElement>('[data-hb="settings-live"]')!
    const save = () => press(live.querySelector<HTMLInputElement>('input[role="switch"]')!)
    return { live, save }
  }

  it('没读到时只说原因，不把别的问题都说成拿不到宿主服务', async () => {
    const { live } = await settings(() => Object.assign(new Error('x'), { code: 'harness-bridge/session-unavailable' }))
    expect(textOf(live)).toContain('当前会话未在宿主中打开，请回到会话后重试。')
    expect(textOf(live)).not.toContain('拿不到桥接宿主服务')
  })
  it('宿主拒绝保存时说没改成，不说结果未确认', async () => {
    const { live, save } = await settings(a => a.kind === 'parallel' ? refused('NOT_ENABLED') : undefined)
    await save()
    expect(alertOf(live)).toBe('没改成：桥接尚未启用，请先在桥接面板里启用。')
  })
  it('保存失败后又读取失败，两句都留着', async () => {
    const { live, save } = await settings((a, reads) => a.kind === 'parallel' ? refused('NOT_ENABLED') : reads > 1 ? carrier('Failed to fetch') : undefined)
    await save()
    await press(buttonNamed(live, '刷新状态'))
    expect(textOf(live)).toContain('没收到 DSH 的答复，请稍后重试。')
    expect(textOf(live)).toContain('没改成：桥接尚未启用')
  })
})
