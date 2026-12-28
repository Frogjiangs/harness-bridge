// @vitest-environment jsdom
// 整份复制到测试副本的 harness-bridge/tests/close-many.spec.tsx，与 review-batch-active-075.spec.tsx 同级。
// 检验 076 的调用顺序和显示范围，不规定关闭面板是否应该终止批次。
import { act } from 'react'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, mountRealDock, press, settleMicrotasks, textOf,
  type RemoteResponder,
} from './suites/first-run/harness.tsx'

const source = 'main-077-a'
const other = 'main-077-b'
const first = 'a0770001'
const second = 'a0770002'
const otherJob = 'b0770001'
// 沿用模拟线路，jsdom 的普通点击即可确认，不伪造可信事件。
const base = { simulation: true, provider: 'smart-flash', connected: true, allowSend: true }

function sourceView(...reviewed: string[]) {
  const jobs = [first, second].map((id, i) => ({
    id, sessionId: 'worker-' + id, worker: true, state: 'uncertain',
    startedAt: T0 - 1000, updatedAt: T0 - i, needsReview: !reviewed.includes(id),
    ...(reviewed.includes(id) ? { reviewed: true } : {}),
  }))
  return enabledLiveView({
    ...base, sessionId: source, jobs,
    workers: jobs.map(job => ({
      sessionId: job.sessionId, title: '原会话 ' + job.id, state: job.needsReview ? 'review' : 'idle',
    } as const)),
  })
}

type Reply = Awaited<ReturnType<RemoteResponder>>

describe.each(['关闭面板', '切换会话'])('批量核实第一笔未返回时%s', leave => {
  it.each(['成功', '失败'])('第一笔随后%s，第二笔仍发往原会话，另一会话不显示旧任务或反馈', async outcome => {
    const one = Promise.withResolvers<Reply>()
    const two = Promise.withResolvers<Reply>()
    const otherView = enabledLiveView({
      ...base, sessionId: other, jobs: [{ id: otherJob, state: 'completed', updatedAt: T0 }],
    })
    const dock = await mountRealDock({
      sessionId: source,
      respond: async (sessionId, action) => {
        if (action.kind === 'read') return { ok: true, value: sessionId === other ? otherView : sourceView() }
        if (action.kind === 'reconcile' && action.id === first) return one.promise
        if (action.kind === 'reconcile' && action.id === second) return two.promise
        throw new Error('非预期操作 ' + action.kind)
      },
    })
    onTestFinished(() => dock.dispose())

    const writes = () => dock.calls.filter(({ action }) => action.kind !== 'read')
    const request = (id: string) => ({ sessionId: source, action: { kind: 'reconcile', id } })
    const expectClosed = () => {
      expect(dock.dialog().hasAttribute('open')).toBe(false)
      expect(dock.dialog().querySelector('[data-hb="panel"]')).toBeNull()
      expect(dock.trigger().getAttribute('aria-expanded')).toBe('false')
    }
    const expectOther = () => {
      const dialog = dock.dialog()
      expect(dialog.hasAttribute('open')).toBe(true)
      expect(dialog.closest('.hb-dock')?.getAttribute('data-session')).toBe(other)
      expect([...dialog.querySelectorAll('li:not([hidden]) .hb-job-id')].map(textOf)).toEqual([otherJob])
      expect(dialog.querySelector('.hb-feedback .hb-notice, [role="alert"], [data-hb="needs-review"]')).toBeNull()
      expect(textOf(dialog)).not.toMatch(/a077000[12]|正在放开|已放开|笔未解除|会话正忙/)
    }
    const openOther = async () => {
      await dock.renderSession(other)
      await dock.openModal()
    }

    await dock.openModal()
    await press(buttonNamed(dock.dialog(), '批量核实…'))
    const rows = dock.dialog().querySelectorAll('ul[aria-label="本次解除"] code')
    expect([...rows].map(textOf)).toEqual([first, second])
    expect(writes()).toEqual([])
    await press(buttonNamed(dock.dialog(), '解除 2 个会话的暂停'))
    expect(textOf(dock.dialog())).toContain('正在放开 2 个会话')
    expect(writes()).toEqual([request(first)])

    const closed = leave === '关闭面板'
    if (closed) await press(buttonNamed(dock.dialog(), '关闭面板'))
    else await openOther()
    const expectAfterLeaving = closed ? expectClosed : expectOther
    expectAfterLeaving()
    expect(writes()).toEqual([request(first)])

    // 分开交回两笔，在第二笔仍未返回时也检查一次，避免最终画面掩盖第一笔回流。
    const success = outcome === '成功'
    await act(async () => {
      one.resolve(success ? { ok: true, value: sourceView(first) } : { ok: false, error: new Error('SESSION_BUSY') })
      await settleMicrotasks()
    })
    expect.soft(writes()).toEqual([request(first), request(second)])
    expectAfterLeaving()
    await act(async () => {
      two.resolve({ ok: true, value: success ? sourceView(first, second) : sourceView(second) })
      await settleMicrotasks()
    })
    expectAfterLeaving()
    if (closed) {
      await openOther()
      expectOther()
    }
    expect(writes()).toEqual([request(first), request(second)])
  })
})
