// @vitest-environment jsdom
import { act } from 'react'
import { expect, it, onTestFinished } from 'vitest'
import {
  enabledLiveView, mountRealDock, press, settleMicrotasks, textOf, type RemoteResponder,
} from './suites/first-run/harness.tsx'

type Reply = Awaited<ReturnType<RemoteResponder>>
const A = 'settings-main-a'
const B = 'settings-main-b'

function state(sessionId: string, enabled = true): Reply {
  return { ok: true, value: enabledLiveView({
    sessionId, connected: true, allowSend: true, remembered: sessionId === B,
    parallel: { enabled, max: sessionId === A ? 2 : 6, running: 0, queued: 0 },
  }) }
}

const saveA = { sessionId: A, action: { kind: 'parallel', enabled: false, max: 2 } }
const saveB = { sessionId: B, action: { kind: 'parallel', enabled: false, max: 6 } }

async function mountSettings(respond: RemoteResponder) {
  const host = await mountRealDock({ respond })
  onTestFinished(() => host.dispose())
  const dock = host.registrations.find(r => r.def.name === 'conversation.input.right')!
  const settings = host.registrations.find(r => r.def.name === 'settings.section')!
  // 只切换输入栏的会话，设置页一直挂着，保留切换前发出的请求。
  const show = async (sessionId: string) => {
    await act(async () => {
      host.root.render(<>
        <dock.Component {...dock.def.inject(sessionId)} />
        <settings.Component {...settings.def.inject('')} />
      </>)
    })
    expect(host.calls).toContainEqual({ sessionId, action: { kind: 'read' } })
  }
  const live = () => host.container.querySelector<HTMLElement>('[data-hb="settings-live"]')!
  const toggle = () => live().querySelector<HTMLInputElement>('input[role="switch"]')
  const limit = () => live().querySelector<HTMLSelectElement>('select[aria-label="最多几个工作会话"]')
  const writes = () => host.calls.filter(c => c.action.kind !== 'read')
  await show(A)
  return { show, live, toggle, limit, writes }
}

it.each([
  ['保存', '成功'], ['保存', '失败'], ['读取', '成功'], ['读取', '失败'],
])('切到 B 后 A 的%s才%s，B 保留自己的并行设置和提示，下一次保存只用 B 的上限', async (operation, outcome) => {
  const old = Promise.withResolvers<Reply>()
  const saving = operation === '保存'
  const page = await mountSettings(async (id, action) => {
    if (id === A && action.kind === (saving ? 'parallel' : 'read')) return old.promise
    if (action.kind === 'read') return state(id)
    if (action.kind === 'parallel') return state(id, action.enabled)
    throw new Error('非预期操作 ' + action.kind)
  })
  if (saving) await press(page.toggle()!)
  const before = saving ? [saveA] : []
  expect(page.writes()).toEqual(before)
  await page.show(B)
  expect(page.limit()?.value).toBe('6')
  expect(page.toggle()?.checked).toBe(true)
  expect.soft(page.toggle()?.disabled).toBe(false)

  await act(async () => {
    old.resolve(outcome === '成功' ? state(A, false) : { ok: false, error: new Error('SESSION_BUSY') })
    await settleMicrotasks()
  })
  expect.soft(textOf(page.live())).toContain('已记住本机')
  expect.soft(page.live().querySelector('[role="alert"], .hb-notice, [data-hb="settings-host-error"]')).toBeNull()
  expect.soft(page.limit()?.value).toBe('6')
  const current = page.toggle()
  expect(current).not.toBeNull()
  expect.soft(current?.checked).toBe(true)
  expect(page.writes()).toEqual(before)
  await press(current!)
  expect(page.writes()).toEqual([...before, saveB])
})

it('B 自己正在保存时，A 的迟到回执不能提前解锁 B 或显示 A 的结果', async () => {
  const a = Promise.withResolvers<Reply>()
  const b = Promise.withResolvers<Reply>()
  const page = await mountSettings(async (id, action) => {
    if (action.kind === 'read') return state(id)
    if (action.kind === 'parallel') return id === A ? a.promise : b.promise
    throw new Error('非预期操作 ' + action.kind)
  })
  await press(page.toggle()!)
  await page.show(B)
  await press(page.toggle()!)
  expect(page.writes()).toEqual([saveA, saveB])
  await act(async () => {
    a.resolve(state(A, false))
    await settleMicrotasks()
  })
  expect(page.limit()?.value).toBe('6')
  expect(page.toggle()?.disabled).toBe(true)
  expect(page.live().querySelector('.hb-notice')).toBeNull()
  await act(async () => {
    b.resolve(state(B, false))
    await settleMicrotasks()
  })
  expect(page.toggle()?.disabled).toBe(false)
  expect(page.toggle()?.checked).toBe(false)
  expect(page.writes()).toEqual([saveA, saveB])
})

it('B 首次读取未返回时，不能用 A 的开关或上限改写 B；读完后可以正常保存', async () => {
  const firstB = Promise.withResolvers<Reply>()
  const page = await mountSettings(async (id, action) => {
    if (action.kind === 'read') return id === B ? firstB.promise : state(id)
    if (action.kind === 'parallel') return state(id, action.enabled)
    throw new Error('非预期操作 ' + action.kind)
  })
  expect(page.toggle()?.checked).toBe(true)
  expect(page.limit()?.value).toBe('2')
  await page.show(B)
  const stale = page.toggle()
  expect.soft(page.limit()?.matches(':enabled') ?? false).toBe(false)
  if (stale) await press(stale)
  expect.soft(page.writes()).toEqual([])

  await act(async () => {
    firstB.resolve(state(B))
    await settleMicrotasks()
  })
  expect(page.limit()?.value).toBe('6')
  await press(page.toggle()!)
  expect(page.writes()).toEqual([saveB])
})

it.each(['值不符', '回执丢失'])('保存后%s，保留可核对的设置，不报成功也不重交', async kind => {
  const page = await mountSettings(async (id, action) => {
    if (action.kind === 'parallel' && kind === '回执丢失') throw new Error('client api: harnessBridge/request failed: Failed to fetch')
    return state(id)
  })
  await press(page.toggle()!)
  expect(page.writes()).toEqual([saveA])
  expect(page.toggle()?.checked).toBe(true)
  expect(page.toggle()?.disabled).toBe(false)
  expect(textOf(page.live().querySelector('[role="alert"]')!)).toBe(kind === '值不符' ? '没改成：DSH 没有确认这次改动。' : '结果未确认，请刷新核对。')
  expect(textOf(page.live())).not.toContain('已关闭同时派多笔')
})
