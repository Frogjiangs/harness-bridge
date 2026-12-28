// @vitest-environment jsdom
import { act } from 'react'
import { expect, it, onTestFinished } from 'vitest'
import type { BridgeView } from '../src/client/remote.ts'
import {
  T0, buttonNamed, enabledLiveView, mountRealDock, press, settleMicrotasks,
} from './suites/first-run/harness.tsx'

const binding = 'binding-078-first'
const group = '[role="group"][aria-label="核实会话"]'
type Job = BridgeView['jobs'][number]

function job(id: string, main = false): Job {
  return {
    id, state: 'uncertain', needsReview: true, startedAt: T0, updatedAt: T0,
    ...(!main && { worker: true, sessionId: `worker-${id}` }),
  }
}

function view(jobs: Job[], reviewBatch: string | undefined, busy = false): BridgeView {
  return enabledLiveView({
    simulation: true, provider: 'smart-flash', connected: true, allowSend: true, busy, jobs,
    ...(reviewBatch !== undefined && { reviewBatch }),
    workers: jobs.flatMap(({ sessionId, id, needsReview }) => sessionId
      ? [{ sessionId, title: `会话 ${id}`, state: needsReview ? 'review' as const : 'idle' as const }]
      : []),
  })
}

async function openBatch(jobs: Job[], pending?: Promise<void>) {
  let current = view(jobs, binding)
  const dock = await mountRealDock({
    sessionId: current.sessionId,
    async respond(_, action) {
      if (action.kind === 'read') return { ok: true, value: current }
      if (action.kind !== 'reconcile-batch') throw new Error(`不应发送 ${action.kind}`)
      await pending
      const { ids } = action
      current = view(current.jobs.map(item => ids.includes(item.id)
        ? { ...item, needsReview: false, reviewed: true } : item), current.reviewBatch, current.busy)
      const reviewResults = ids.map(id => ({ id, state: 'released' as const }))
      return { ok: true, value: { ...current, reviewResults } }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  const open = () => press(buttonNamed(dialog, '批量核实…'))
  const writes = () => dock.calls.map(call => call.action).filter(action => action.kind !== 'read')
  await open()
  expect(writes()).toEqual([])
  return {
    dialog, open, writes,
    async refresh(next: BridgeView) {
      current = next
      const before = dock.calls.length
      await press(buttonNamed(dialog, '刷新状态'))
      expect(dock.calls.slice(before).map(call => call.action.kind)).toContain('read')
      expect(writes()).toEqual([])
    },
    confirm(ready: string[], held: string[] = []) {
      const box = dialog.querySelector(group)!
      expect(box).not.toBeNull()
      const ids = (label: string) => [...box.querySelectorAll(`[aria-label="${label}"] li code`)]
        .map(el => el.getAttribute('title'))
      expect(ids('本次解除')).toEqual(ready)
      expect(ids('这次不放开')).toEqual(held)
      const button = buttonNamed(box, `解除 ${ready.length} 个会话的暂停`)
      expect(button.disabled).toBe(false)
      return button
    },
  }
}

it('打开后新任务不加入，已核实的退出，连点确认只发送一次当前名单里的完整任务号', async () => {
  const a = job('SF-078-a-full'), b = job('SF-078-b-full'), c = job('SF-078-c-full')
  const reply = Promise.withResolvers<void>()
  const { confirm, refresh, writes } = await openBatch([a, b, c], reply.promise)
  confirm([a.id, b.id, c.id])
  await refresh(view([job('new'), c, { ...b, needsReview: false, reviewed: true }, a], binding))
  const button = confirm([a.id, c.id])
  const expected = [{ kind: 'reconcile-batch', binding, ids: [a.id, c.id] }]
  try {
    // 同一轮连点，在 React 撤下按钮前触发第二次点击，回执仍挂起。
    await act(async () => {
      button.click()
      button.click()
      await settleMicrotasks()
    })
    expect(writes()).toStrictEqual(expected)
  } finally {
    await act(async () => {
      reply.resolve()
      await settleMicrotasks()
    })
  }
  expect(writes()).toStrictEqual(expected)
})

it('主会话变忙、工作会话后台活跃后再恢复，本批都不补入，只剩一笔仍走批量请求', async () => {
  const main = job('main', true), a = job('a'), b = job('b')
  const { confirm, refresh, writes } = await openBatch([main, a, b])
  confirm(['main', 'a', 'b'])
  await refresh(view([main, { ...a, backgroundActive: true }, b], binding, true))
  confirm(['b'], ['main', 'a'])
  await refresh(view([main, { ...a, backgroundActive: false }, b], binding))
  await press(confirm(['b'], ['main', 'a']))
  expect(writes()).toStrictEqual([{ kind: 'reconcile-batch', binding, ids: ['b'] }])
})

it.each([
  { change: '更换', next: 'binding-078-second' },
  { change: '消失', next: undefined },
])('确认前绑定标记$change，旧确认作废，不自动改为逐笔核实', async ({ next }) => {
  const jobs = [job('a'), job('b')]
  const { dialog, confirm, refresh, writes, open } = await openBatch(jobs)
  const old = confirm(['a', 'b'])
  await refresh(view(jobs, next))

  // 旧名单可以关闭，也可以留在面板上供查看，但不能再确认。
  const expectInvalid = () => {
    const box = dialog.querySelector(group)
    if (!box) return
    const cancel = buttonNamed(box, '取消')
    for (const button of box.querySelectorAll('button')) {
      if (button !== cancel) expect(button.disabled).toBe(true)
    }
    return cancel
  }
  let cancel = expectInvalid()
  await press(old)
  expect(writes()).toEqual([])

  // 即便任务号完全相同，也要重新打开名单并确认，才可使用当前绑定。
  const active = next ?? binding
  if (!next) {
    await refresh(view(jobs, active))
    cancel = expectInvalid()
  }
  if (cancel) await press(cancel)
  await open()
  const fresh = confirm(['a', 'b'])
  expect(writes()).toEqual([])
  await press(fresh)
  expect(writes()).toStrictEqual([{ kind: 'reconcile-batch', binding: active, ids: ['a', 'b'] }])
})
