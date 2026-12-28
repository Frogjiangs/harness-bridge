// @vitest-environment jsdom
import { act } from 'react'
import { expect, it, onTestFinished } from 'vitest'
import type { BridgeView } from '../src/client/remote.ts'
import {
  T0, buttonNamed, dispatchKey, enabledLiveView, hasButton, mountRealDock, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

const open = '批量核实…'
const batchGroup = '[role="group"][aria-label="核实会话"]'
const startedAt = new Date(2026, 11, 14, 9, 5, 7).getTime()

function review(id: string, flags: { backgroundActive?: boolean; stopping?: boolean } = {}) {
  return {
    id, sessionId: `worker-${id}`, worker: true, state: 'uncertain', needsReview: true,
    startedAt, updatedAt: T0, ...flags,
  }
}

type Review = BridgeView['jobs'][number]

async function openPanel(initial: Review[], afterSend?: (remaining: Review[]) => Review[]) {
  let jobs = initial
  // 模拟面板允许 jsdom 原生点击确认，批量操作仍走面板和远端请求夹具。
  const base = enabledLiveView({
    simulation: true, provider: 'smart-flash', connected: true, allowSend: true,
  })
  const dock = await mountRealDock({
    sessionId: base.sessionId,
    respond: async (_, action) => {
      if (action.kind === 'reconcile') {
        jobs = jobs.filter(job => job.id !== action.id)
        if (afterSend) jobs = afterSend(jobs)
      }
      const workers = jobs.flatMap(({ worker, sessionId, id, needsReview }) => worker && sessionId
        ? [{ sessionId, title: `会话 ${id.toUpperCase()}`, state: needsReview ? 'review' as const : 'idle' as const }]
        : [])
      return { ok: true, value: { ...base, workers, jobs } }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  const click = (name: string) => press(buttonNamed(dialog, name))
  const sentInOrder = () => dock.calls.flatMap(({ action }) => action.kind === 'reconcile' ? [action.id] : [])
  return {
    click, sentInOrder, sent: () => sentInOrder().sort(),
    dialog, setJobs(next: Review[]) { jobs = next },
    expectLists(ready: string[], held: string[] = []) {
      const group = dialog.querySelector(batchGroup)!
      expect(group).not.toBeNull()
      // 只查确认框。逐行核对原顺序和任务号，连打开后才出现的任务也不能混进来。
      const expectRows = (label: string, ids: string[]) => {
        const rows = group.querySelectorAll(`:is(ul:not([role]), ol:not([role]), [role="list"])[aria-label="${label}"] li`)
        expect(rows).toHaveLength(ids.length)
        ids.forEach((id, i) => {
          const row = textOf(rows[i])
          expect(row).toContain(id === 'm' ? '本会话' : `会话 ${id.toUpperCase()}`)
          expect(row).toContain('12/14 09:05:07')
          expect(row.match(/\b[a-z]\b/g)).toEqual([id])
        })
      }
      expectRows('本次解除', ready)
      expectRows('这次不放开', held)
      expect(group.querySelectorAll('li')).toHaveLength(ready.length + held.length)
      const label = ready.length ? `解除 ${ready.length} 个会话的暂停` : '等待核实'
      expect([...group.querySelectorAll('button')].map(textOf)).toEqual(['取消', label])
      const action = buttonNamed(group, label)
      expect(action.disabled).toBe(ready.length === 0)
      return action
    },
    async refresh(next: Review[], { busy = false } = {}) {
      jobs = next
      base.busy = busy
      const before = dock.calls.length
      await click('刷新状态')
      expect(dock.calls.slice(before).some(({ action }) => action.kind === 'read')).toBe(true)
    },
  }
}

it('顶部批量核实只解除可确认的任务，跳过后台活跃和正在停的任务', async () => {
  const { click, expectLists, sent } = await openPanel([
    review('a'), review('b', { backgroundActive: true }),
    review('c', { stopping: true }), review('d', { backgroundActive: false }),
  ])
  await click(open)
  expect(sent()).toEqual([])
  await press(expectLists(['a', 'd']))
  expect(sent()).toEqual(['a', 'd'])
})

it('确认框打开后有一笔后台变活跃，只解除原名单里仍可确认的任务', async () => {
  const { click, refresh, expectLists, sent } = await openPanel([review('a'), review('b'), review('c')])
  await click(open)
  expectLists(['a', 'b', 'c'])
  await refresh([review('c'), review('a', { backgroundActive: true }), review('b')])
  expect(sent()).toEqual([])
  await press(expectLists(['b', 'c'], ['a']))
  expect(sent()).toEqual(['b', 'c'])
})

it('新出现、后台刚结束和刚停下的任务都要等下一次亲自确认', async () => {
  const { click, refresh, expectLists, sent } = await openPanel([
    review('a'), review('b'), review('c', { backgroundActive: true }), review('d', { stopping: true }),
  ])
  await click(open)
  expectLists(['a', 'b'])
  await refresh([review('e'), review('d'), review('c', { backgroundActive: false }), review('b'), review('a')])
  expect(sent()).toEqual([])
  await press(expectLists(['a', 'b']))
  expect(sent()).toEqual(['a', 'b'])
  await click(open)
  expect(sent()).toEqual(['a', 'b'])
  await press(expectLists(['e', 'd', 'c']))
  expect(sent()).toEqual(['a', 'b', 'c', 'd', 'e'])
})

it('第一笔回执显示余下任务的后台已变活跃，立即跳过余下任务', async () => {
  const { click, expectLists, sent } = await openPanel([review('a'), review('b')], remaining =>
    remaining.map(job => ({ ...job, backgroundActive: true })))
  await click(open)
  await press(expectLists(['a', 'b']))
  expect(sent()).toHaveLength(1)
  expect(['a', 'b']).toContain(sent()[0])
})

it('全部都在后台运行或正在停时，顶部批量操作不发送解除请求', async () => {
  const { dialog, click, sent } = await openPanel([
    review('a', { backgroundActive: true }), review('b', { stopping: true }),
  ])
  if (hasButton(dialog, open)) {
    expect(buttonNamed(dialog, open).disabled).toBe(true)
    await click(open)
  }
  expect(dialog.querySelector(batchGroup)).toBeNull()
  expect(sent()).toEqual([])
})

it('确认框打开后原名单全部变为后台活跃，旧确认也不能解除任何一笔', async () => {
  const { click, refresh, expectLists, sent } = await openPanel([review('a'), review('b')])
  await click(open)
  expectLists(['a', 'b'])
  await refresh([review('a', { backgroundActive: true }), review('b', { backgroundActive: true })])
  await press(expectLists([], ['a', 'b']))
  expect(sent()).toEqual([])
})

it('同一批里 a 的后台先活跃又停下，仍列在这次不放开里，只解除 b', async () => {
  const { click, refresh, expectLists, sent } = await openPanel([review('a'), review('b')])
  await click(open)
  expectLists(['a', 'b'])
  await refresh([review('a', { backgroundActive: true }), review('b')])
  expectLists(['b'], ['a'])
  await refresh([review('a', { backgroundActive: false }), review('b')])
  const action = expectLists(['b'], ['a'])
  expect(sent()).toEqual([])
  await press(action)
  expect(sent()).toEqual(['b'])
})

it('打开后主会话变忙，保留 m 的暂停，只解除空闲工作会话的 w', async () => {
  const main = { id: 'm', state: 'uncertain', needsReview: true, startedAt, updatedAt: T0 }
  const jobs = [main, review('w')]
  const { click, refresh, expectLists, sent } = await openPanel(jobs)
  await click(open)
  expectLists(['m', 'w'])
  await refresh(jobs, { busy: true })
  const action = expectLists(['w'], ['m'])
  expect(sent()).toEqual([])
  await press(action)
  expect(sent()).toEqual(['w'])
})

it('a 已在别处核实，刷新后从两份名单中移除，确认只解除 b', async () => {
  const { click, refresh, expectLists, sent } = await openPanel([review('a'), review('b')])
  await click(open)
  expectLists(['a', 'b'])
  await refresh([{ ...review('a'), needsReview: false, reviewed: true }, review('b')])
  const action = expectLists(['b'])
  expect(sent()).toEqual([])
  await press(action)
  expect(sent()).toEqual(['b'])
})

it('第一笔回执中 c 变活跃，第二笔回执中又停下，本批仍不解除 c', async () => {
  const { click, expectLists, sentInOrder } = await openPanel([review('a'), review('b'), review('c')], remaining =>
    remaining.map(job => job.id === 'c' ? { ...job, backgroundActive: remaining.length === 2 } : job))
  await click(open)
  const action = expectLists(['a', 'b', 'c'])
  expect(sentInOrder()).toEqual([])
  await press(action)
  expect(sentInOrder()).toEqual(['a', 'b'])
})

it('解除 a 后主机报告 b 的后台活跃，跳过 b 并继续解除 c，汇总两笔成功和一笔跳过', async () => {
  const { dialog, click, expectLists, sentInOrder } = await openPanel([review('a'), review('b'), review('c')], remaining =>
    remaining.map(job => job.id === 'b' ? { ...job, backgroundActive: true } : job))
  await click(open)
  await press(expectLists(['a', 'b', 'c']))

  expect(sentInOrder()).toEqual(['a', 'c'])
  const result = textOf(dialog)
  expect(result).toContain('已放开 2/3 个会话')
  expect(result).toContain('另有 1 个会话状态已变化，已跳过')
  const second = dialog.querySelector('[title="b"]')?.closest('li:not([hidden])')
  expect(second).toBeTruthy()
  expect(textOf(second!)).toContain('待核实')
  expect(textOf(second!)).toContain('后台子任务还在运行')
})

it('批量核实时 Shift+R 缩减名单保留确认焦点，全部不可确认时仍能按 Esc 返回面板', async () => {
  const { dialog, click, setJobs, expectLists, sent } = await openPanel([review('a'), review('b')])
  const panel = dialog.querySelector('[data-hb="panel"]')!
  const shiftR = async (next: Review[]) => {
    setJobs(next)
    const key = new KeyboardEvent('keydown', { key: 'R', shiftKey: true, bubbles: true, cancelable: true })
    await act(async () => {
      document.activeElement!.dispatchEvent(key)
      await settleMicrotasks()
    })
    expect(key.defaultPrevented).toBe(true)
  }

  await click(open)
  const action = expectLists(['a', 'b'])
  expect(document.activeElement).toBe(buttonNamed(action.closest(batchGroup)!, '取消'))
  act(() => action.focus())
  expect(document.activeElement).toBe(action)

  const active = review('a', { backgroundActive: true })
  await shiftR([active, review('b')])
  const reduced = expectLists(['b'], ['a'])
  expect(reduced.disabled).toBe(false)
  expect(document.activeElement).toBe(reduced)

  await shiftR([active, review('b', { backgroundActive: true })])
  expectLists([], ['a', 'b'])
  expect(panel.contains(document.activeElement)).toBe(true)
  // jsdom 可能让已禁用的按钮继续占着焦点。
  expect(document.activeElement?.matches(':disabled')).toBe(false)
  await dispatchKey(document.activeElement!, 'Escape')
  expect(dialog.querySelector(batchGroup)).toBeNull()
  expect(hasButton(dialog, '等待核实')).toBe(false)
  expect(dialog.hasAttribute('open')).toBe(true)
  expect(panel.contains(document.activeElement)).toBe(true)
  expect(sent()).toEqual([])
})
