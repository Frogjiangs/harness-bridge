// @vitest-environment jsdom
/**
 * 0.4.88 设置页「Harness Bridge · 本地桥接」卡片稳定性考题：
 * 1. 保存中展示新选值，不弹回旧值；失败后回到原值并说明原因。
 * 2. 已有内容时刷新失败只出一行提示，不顶掉整张卡片和「正在保存…」。
 * 3. 刷新成功拿到新状态后，与当前状态对不上的旧保存提示收掉；仍相符的刚保存成功提示留着；读失败时上一次保存结果照旧留着。
 * 4. 并行未开启时，下拉框显示的上限与点开开关实际发出的上限一致。
 * 5. 状态行不重复出现「已记住本机」。
 */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView, PanelAction } from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, enabledLiveView, mountRealDock, press, settleMicrotasks, textOf,
  type RemoteResponder,
} from './suites/first-run/harness.tsx'

type Reply = Awaited<ReturnType<RemoteResponder>>

const A = 'settings-card-088-a'
const B = 'settings-card-088-b'

const carrier = (said: string) =>
  Object.assign(new Error('client api: harnessBridge/request failed: ' + said), { code: 'gateway/internal' })
const refused = (code: string) => Object.assign(new Error(code), { code: 'gateway/internal' })

function makeView(sessionId: string, over: Partial<BridgeView> = {}): BridgeView {
  return enabledLiveView({
    sessionId,
    connected: true,
    allowSend: true,
    remembered: true,
    remember: {
      grant: { sessionId, isCurrentSession: true, write: true, rememberedAt: T0 - 60_000 },
      hasCompletedJob: true,
      eligible: true,
      needsRememberedArg: false,
    },
    parallel: { enabled: true, max: 2, effective: 2, available: true, running: 0, queued: 0, folders: false },
    ...over,
  })
}

async function selectMax(select: HTMLSelectElement, val: string): Promise<void> {
  await act(async () => {
    select.value = val
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await settleMicrotasks()
  })
}

async function mountCard(respond: RemoteResponder, initialSession = A) {
  const host = await mountRealDock({ respond })
  onTestFinished(() => host.dispose())
  const dock = host.registrations.find(r => r.def.name === 'conversation.input.right')!
  const settings = host.registrations.find(r => r.def.name === 'settings.section')!
  const show = async (sessionId: string) => {
    await act(async () => {
      host.root.render(<>
        <dock.Component {...dock.def.inject(sessionId)} />
        <settings.Component {...settings.def.inject('')} />
      </>)
      await settleMicrotasks()
    })
  }
  await show(initialSession)
  const live = () => host.container.querySelector<HTMLElement>('[data-hb="settings-live"]')!
  const limit = () => live().querySelector<HTMLSelectElement>('select.hb-parallel-max')
  const sw = () => live().querySelector<HTMLInputElement>('input.hb-parallel-switch')
  const statusHead = () => live().querySelector<HTMLElement>('.hb-settings-status')!
  const hostErr = () => live().querySelector<HTMLElement>('[data-hb="settings-host-error"]')
  const notice = () => [...live().querySelectorAll<HTMLElement>('.hb-notice')]
    .filter(el => el.getAttribute('data-hb') !== 'settings-host-error')
  const writes = () => host.calls.filter(c => c.action.kind !== 'read')
  return { host, show, live, limit, sw, statusHead, hostErr, notice, writes }
}

beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('0.4.88 设置页桥接卡片保存与刷新稳定性', () => {
  it('1a. 改「最多几个」保存中立刻显示新选值，中途刷新或切换会话再切回也不弹回旧值', async () => {
    let viewA = makeView(A)
    const viewB = makeView(B, {
      parallel: { enabled: true, max: 6, effective: 6, available: true, running: 0, queued: 0, folders: false },
    })
    let pending: PromiseWithResolvers<Reply> | null = null
    const card = await mountCard(async (sessionId, action) => {
      if (action.kind === 'read') return { ok: true, value: sessionId === A ? viewA : viewB }
      if (action.kind === 'parallel' && sessionId === A && pending) return pending.promise
      throw new Error('非预期操作 ' + action.kind)
    })
    onTestFinished(() => { pending?.resolve({ ok: true, value: viewA }) })

    expect(card.limit()?.value).toBe('2')
    pending = Promise.withResolvers<Reply>()
    await selectMax(card.limit()!, '8')

    // 保存中立刻显示新值 8，不弹回 2
    expect(card.limit()?.value).toBe('8')
    expect(card.limit()?.disabled).toBe(true)
    expect(card.sw()?.disabled).toBe(true)
    expect(textOf(card.live())).toContain('正在保存')

    // 保存中手动刷新拿到旧快照（max=2），仍保持新选值 8
    await press(buttonNamed(card.live(), '刷新状态'))
    expect(card.limit()?.value).toBe('8')
    expect(card.limit()?.disabled).toBe(true)
    expect(textOf(card.live())).toContain('正在保存')

    // 切到 B 再切回 A，A 仍在保存 8 中，不弹回 2
    await card.show(B)
    expect(card.limit()?.value).toBe('6')
    await card.show(A)
    expect(card.limit()?.value).toBe('8')
    expect(card.limit()?.disabled).toBe(true)
    expect(textOf(card.live())).toContain('正在保存')

    // 保存最终成功
    viewA = makeView(A, {
      parallel: { enabled: true, max: 8, effective: 2, available: true, running: 0, queued: 0, folders: false },
    })
    await act(async () => {
      pending!.resolve({ ok: true, value: viewA })
      pending = null
      await settleMicrotasks()
    })
    expect(card.limit()?.value).toBe('8')
    expect(card.limit()?.disabled).toBe(false)
    expect(textOf(card.live())).toContain('已保存：最多同时用 8 个工作会话。')
  })

  it.each([
    ['宿主拒绝', () => ({ reject: refused('NOT_ENABLED') }), '没改成：桥接尚未启用，请先在桥接面板里启用。'],
    ['连接中断', () => ({ reject: carrier('Failed to fetch') }), '结果未确认，请刷新核对。'],
    ['宿主未确认新值', (v: BridgeView) => ({ resolve: { ok: true as const, value: v } }), '没改成：DSH 没有确认这次改动。'],
  ])('1b. 改「最多几个」保存中显示新值，%s后回到原值并说清楚', async (_kind, outcome, expectedAlert) => {
    const viewA = makeView(A)
    let pending: PromiseWithResolvers<Reply> | null = null
    const card = await mountCard(async (_sessionId, action) => {
      if (action.kind === 'read') return { ok: true, value: viewA }
      if (action.kind === 'parallel' && pending) return pending.promise
      throw new Error('非预期操作 ' + action.kind)
    })
    onTestFinished(() => { pending?.resolve({ ok: true, value: viewA }) })

    pending = Promise.withResolvers<Reply>()
    await selectMax(card.limit()!, '8')
    expect(card.limit()?.value).toBe('8')
    expect(card.limit()?.disabled).toBe(true)

    await act(async () => {
      const res = outcome(viewA)
      if ('resolve' in res) pending!.resolve(res.resolve)
      else pending!.reject(res.reject)
      pending = null
      await settleMicrotasks()
    })

    expect(card.limit()?.value).toBe('2')
    expect(card.limit()?.disabled).toBe(false)
    expect(textOf(card.live().querySelector('[role="alert"]')!)).toBe(expectedAlert)
  })

  it('1c. 开关并行在保存中显示新状态，保存失败后回到原状态并说清楚', async () => {
    const viewA = makeView(A)
    const pending = Promise.withResolvers<Reply>()
    const card = await mountCard(async (_sessionId, action) => {
      if (action.kind === 'read') return { ok: true, value: viewA }
      if (action.kind === 'parallel') return pending.promise
      throw new Error('非预期操作 ' + action.kind)
    })
    onTestFinished(() => { pending.resolve({ ok: true, value: viewA }) })

    await press(card.sw()!)
    expect(card.sw()?.checked).toBe(false)
    expect(card.sw()?.disabled).toBe(true)

    await act(async () => {
      pending.reject(refused('SESSION_BUSY'))
      await settleMicrotasks()
    })
    expect(card.sw()?.checked).toBe(true)
    expect(card.sw()?.disabled).toBe(false)
    expect(textOf(card.live().querySelector('[role="alert"]')!)).toBe('没改成：会话正忙，请等当前回合空闲后再试。')
  })

  it('2. 已有内容且正在保存时刷新失败，只出一行提示，不顶掉卡片与「正在保存…」；后续保存或刷新成功即清除', async () => {
    let viewA = makeView(A)
    let nextReadError: Error | null = null
    let pending: PromiseWithResolvers<Reply> | null = null
    const card = await mountCard(async (_sessionId, action) => {
      if (action.kind === 'read') {
        if (nextReadError) {
          const err = nextReadError
          nextReadError = null
          throw err
        }
        return { ok: true, value: viewA }
      }
      if (action.kind === 'parallel' && pending) return pending.promise
      throw new Error('非预期操作 ' + action.kind)
    })
    onTestFinished(() => { pending?.resolve({ ok: true, value: viewA }) })

    pending = Promise.withResolvers<Reply>()
    await selectMax(card.limit()!, '8')

    // 保存中点击刷新且读失败
    nextReadError = carrier('Failed to fetch')
    await press(buttonNamed(card.live(), '刷新状态'))

    // 整张卡片与「正在保存…」都在，下拉框仍保持 8，且仅多出一行刷新失败提示
    expect(card.live().querySelector('[data-hb="settings-status"]')).not.toBeNull()
    expect(card.limit()?.value).toBe('8')
    expect(card.limit()?.disabled).toBe(true)
    expect(textOf(card.live())).toContain('正在保存')
    expect(card.hostErr()).not.toBeNull()
    expect(textOf(card.hostErr()!)).toContain('刷新失败')
    expect(textOf(card.hostErr()!)).toContain('没收到 DSH 的答复，请稍后重试。')
    expect(buttonNamed(card.live(), '刷新状态').disabled).toBe(false)

    // 保存最终成功后，刷新失败提示自动清除
    viewA = makeView(A, {
      parallel: { enabled: true, max: 8, effective: 2, available: true, running: 0, queued: 0, folders: false },
    })
    await act(async () => {
      pending!.resolve({ ok: true, value: viewA })
      pending = null
      await settleMicrotasks()
    })
    expect(card.hostErr()).toBeNull()
    expect(card.limit()?.value).toBe('8')

    // 非保存态已有内容时刷新失败，同样不顶掉卡片，再次刷新成功后清掉提示
    nextReadError = carrier('Failed to fetch')
    await press(buttonNamed(card.live(), '刷新状态'))
    expect(card.limit()?.value).toBe('8')
    expect(card.hostErr()).not.toBeNull()
    expect(textOf(card.hostErr()!)).toContain('刷新失败')

    viewA = makeView(A, {
      parallel: { enabled: true, max: 6, effective: 2, available: true, running: 0, queued: 0, folders: false },
    })
    await press(buttonNamed(card.live(), '刷新状态'))
    expect(card.hostErr()).toBeNull()
    expect(card.limit()?.value).toBe('6')
  })

  it('2b. 已有内容时刷新超过 15 秒超时，不顶掉卡片，只出一行超时提示，迟到成功回执到来后恢复', async () => {
    let viewA = makeView(A)
    let pendingRead: PromiseWithResolvers<Reply> | null = null
    const card = await mountCard(async (_sessionId, action) => {
      if (action.kind === 'read') {
        if (pendingRead) return pendingRead.promise
        return { ok: true, value: viewA }
      }
      throw new Error('非预期操作 ' + action.kind)
    })
    onTestFinished(() => { pendingRead?.resolve({ ok: true, value: viewA }) })

    pendingRead = Promise.withResolvers<Reply>()
    await press(buttonNamed(card.live(), '刷新状态'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
      await settleMicrotasks()
    })
    expect(card.limit()?.value).toBe('2')
    expect(buttonNamed(card.live(), '刷新状态').disabled).toBe(false)
    expect(textOf(card.hostErr()!)).toContain('等了 15 秒还没收到 DSH 的答复')

    viewA = makeView(A, {
      parallel: { enabled: true, max: 6, effective: 2, available: true, running: 0, queued: 0, folders: false },
    })
    await act(async () => {
      pendingRead!.resolve({ ok: true, value: viewA })
      pendingRead = null
      await settleMicrotasks()
    })
    expect(card.hostErr()).toBeNull()
    expect(card.limit()?.value).toBe('6')
  })

  it('3a. 刷新成功后，与当前状态一致的刚保存成功提示留着；状态变了对不上的提示收掉', async () => {
    let viewA = makeView(A)
    const card = await mountCard(async (_sessionId, action) => {
      if (action.kind === 'parallel') {
        viewA = makeView(A, {
          parallel: { ...viewA.parallel!, enabled: action.enabled, max: action.max },
        })
      }
      return { ok: true, value: viewA }
    })

    // 保存 2 -> 8 成功
    await selectMax(card.limit()!, '8')
    expect(card.notice().map(textOf)).toEqual(['已保存：最多同时用 8 个工作会话。'])

    // 刷新拿到的还是 max=8：刚保存成功的那句留着
    await press(buttonNamed(card.live(), '刷新状态'))
    expect(card.limit()?.value).toBe('8')
    expect(card.notice().map(textOf)).toEqual(['已保存：最多同时用 8 个工作会话。'])

    // 外部改成了 max=4，刷新拿到新状态：旧「最多同时用 8 个」对不上，收掉
    viewA = makeView(A, { parallel: { ...viewA.parallel!, enabled: true, max: 4 } })
    await press(buttonNamed(card.live(), '刷新状态'))
    expect(card.limit()?.value).toBe('4')
    expect(card.notice()).toHaveLength(0)

    // 关闭并行成功 -> 刷新仍是关闭：留着；外部重新打开 -> 刷新对不上：收掉
    await press(card.sw()!)
    expect(card.notice().map(textOf)).toEqual(['已关闭同时派多笔。在跑的会做完，不再新建会话。'])
    await press(buttonNamed(card.live(), '刷新状态'))
    expect(card.notice().map(textOf)).toEqual(['已关闭同时派多笔。在跑的会做完，不再新建会话。'])
    viewA = makeView(A, { parallel: { ...viewA.parallel!, enabled: true, max: 4 } })
    await press(buttonNamed(card.live(), '刷新状态'))
    expect(card.sw()?.checked).toBe(true)
    expect(card.notice()).toHaveLength(0)
  })

  it('3b. 保存失败后读失败仍保留上次保存结果；刷新成功拿到新状态后收掉过期错误提示', async () => {
    const viewA = makeView(A)
    let nextSaveError: Error | null = null
    let nextReadError: Error | null = null
    const card = await mountCard(async (_sessionId, action) => {
      if (action.kind === 'read') {
        if (nextReadError) {
          const err = nextReadError
          nextReadError = null
          throw err
        }
        return { ok: true, value: viewA }
      }
      if (nextSaveError) {
        const err = nextSaveError
        nextSaveError = null
        throw err
      }
      return { ok: true, value: viewA }
    })

    // 宿主拒绝 NOT_ENABLED -> 刷新失败：保留旧保存结果且不顶掉卡片
    nextSaveError = refused('NOT_ENABLED')
    await selectMax(card.limit()!, '6')
    expect(card.notice().map(textOf)).toEqual(['没改成：桥接尚未启用，请先在桥接面板里启用。'])

    nextReadError = carrier('Failed to fetch')
    await press(buttonNamed(card.live(), '刷新状态'))
    expect(card.limit()?.value).toBe('2')
    expect(textOf(card.hostErr()!)).toContain('没收到 DSH 的答复，请稍后重试。')
    expect(card.notice().map(textOf)).toEqual(['没改成：桥接尚未启用，请先在桥接面板里启用。'])

    // 随后刷新成功拿到正常状态 -> 刷新失败与过期保存错误都收掉
    await press(buttonNamed(card.live(), '刷新状态'))
    expect(card.hostErr()).toBeNull()
    expect(card.notice()).toHaveLength(0)

    // 保存遇断网（结果未确认）-> 刷新成功核对后，旧的「结果未确认」收掉
    nextSaveError = carrier('Failed to fetch')
    await selectMax(card.limit()!, '6')
    expect(card.notice().map(textOf)).toEqual(['结果未确认，请刷新核对。'])
    await press(buttonNamed(card.live(), '刷新状态'))
    expect(card.notice()).toHaveLength(0)
  })

  it('4. 并行没开时（含 max=0 和已有上限），下拉框显示的数与点开开关实际发出的 max 一致', async () => {
    const sent: PanelAction[] = []
    let viewA = makeView(A, {
      parallel: { enabled: false, max: 0, effective: 0, available: true, running: 0, queued: 0, folders: false },
    })
    let viewB = makeView(B, {
      parallel: { enabled: false, max: 6, effective: 0, available: true, running: 0, queued: 0, folders: false },
    })
    const card = await mountCard(async (sessionId, action) => {
      if (action.kind === 'parallel') {
        sent.push(action)
        if (sessionId === A) viewA = makeView(A, { parallel: { ...viewA.parallel!, enabled: action.enabled, max: action.max } })
        else viewB = makeView(B, { parallel: { ...viewB.parallel!, enabled: action.enabled, max: action.max } })
      }
      return { ok: true, value: sessionId === A ? viewA : viewB }
    })

    // max=0 关闭态：显示 4，点开开关发出 max:4
    expect(card.sw()?.checked).toBe(false)
    expect(card.limit()?.disabled).toBe(true)
    const shownA = Number(card.limit()?.value)
    expect(shownA).toBe(4)
    await press(card.sw()!)
    expect(sent[0]).toEqual({ kind: 'parallel', enabled: true, max: shownA })
    expect(card.limit()?.value).toBe('4')

    // max=6 关闭态：显示 6，点开开关发出 max:6
    await card.show(B)
    const shownB = Number(card.limit()?.value)
    expect(shownB).toBe(6)
    await press(card.sw()!)
    expect(sent[1]).toEqual({ kind: 'parallel', enabled: true, max: shownB })
    expect(card.limit()?.value).toBe('6')
  })

  it('5. 状态行不重复出现「已记住本机」，未含该词的已记住状态仍保留一次', async () => {
    const readOnlyRemembered = makeView(A, {
      connected: false,
      allowSend: false,
      remembered: true,
      remember: {
        grant: { sessionId: A, isCurrentSession: true, write: false, rememberedAt: T0 - 60_000 },
        hasCompletedJob: true,
        eligible: true,
        needsRememberedArg: false,
      },
      parallel: { enabled: false, max: 0, effective: 0, available: false, running: 0, queued: 0, folders: false },
    })
    const connectedRemembered = makeView(B, {
      connected: true,
      allowSend: true,
      remembered: true,
    })
    const card = await mountCard(async sessionId => ({
      ok: true,
      value: sessionId === A ? readOnlyRemembered : connectedRemembered,
    }))

    // 只读未连：chip 已写「已记住本机 · 只能查看」，整行「已记住本机」只出现 1 次
    const headA = textOf(card.statusHead())
    expect(headA).toContain('已记住本机 · 只能查看')
    expect(headA.match(/已记住本机/g) ?? []).toHaveLength(1)

    // 已连接可发单：chip 不含「已记住本机」，整行仍保留 1 次「已记住本机」
    await card.show(B)
    const headB = textOf(card.statusHead())
    expect(headB).toContain('已连接 T3')
    expect(headB.match(/已记住本机/g) ?? []).toHaveLength(1)
  })
})
