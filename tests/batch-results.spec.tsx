// @vitest-environment jsdom
import { expect, it, onTestFinished } from 'vitest'
import { T0, buttonNamed, enabledLiveView, liveView, mountRealDock, openManage, press, textOf } from './suites/first-run/harness.tsx'

const ids = ['a0780001', 'a0780002', 'a0780003']
const binding = 'binding-078-a'
type Result = { id: string; state: 'released' | 'held' | 'failed' }

function view(released: string[] = []) {
  const jobs = ids.map((id, i) => ({
    id, sessionId: `worker-${id}`, worker: true, state: 'uncertain', startedAt: T0 - 1000, updatedAt: T0 - i,
    needsReview: !released.includes(id), ...(released.includes(id) ? { reviewed: true } : {}),
  }))
  const base = enabledLiveView({
    simulation: true, provider: 'smart-flash', connected: true, allowSend: true, jobs,
    workers: jobs.map(job => ({
      sessionId: job.sessionId, title: `会话 ${job.id}`, state: job.needsReview ? 'review' : 'idle',
    } as const)),
  })
  return { ...base, reviewBatch: binding }
}

async function submit(reply: (ReturnType<typeof view> & { reviewResults?: Result[] }) | null) {
  const initial = view()
  const dock = await mountRealDock({
    sessionId: initial.sessionId,
    respond: async (_, action) => {
      if (action.kind === 'read') return { ok: true, value: initial }
      if (reply === null) throw new Error('连接中断')
      return { ok: true, value: reply }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  await press(buttonNamed(dialog, '批量核实…'))
  await press(buttonNamed(dialog, '解除 3 个会话的暂停'))

  // 把所有写请求一起比，重复发整批或退回逐笔都会失败。
  expect(dock.calls.filter(({ action }) => action.kind !== 'read')).toStrictEqual([
    { sessionId: initial.sessionId, action: { kind: 'reconcile-batch', binding, ids } },
  ])
  const notice = dialog.querySelector('.hb-feedback .hb-notice')
  expect(notice).not.toBeNull()
  expect(notice!.classList.contains('hb-tone--ok')).toBe(false)
  const text = textOf(notice!)
  if (!reply) {
    expect(buttonNamed(dialog, '批量核实…').disabled).toBe(true)
    await press(buttonNamed(dialog, '刷新状态'))
    expect(buttonNamed(dialog, '批量核实…').disabled).toBe(false)
    expect(dock.calls.filter(({ action }) => action.kind !== 'read')).toHaveLength(1)
  }
  return text
}

it('一次批量回执分别报出一笔放开、一笔跳过和一笔未解除', async () => {
  // 后两笔都还在待核实名单中，只有回执能区分跳过和失败。
  const notice = await submit({
    ...view([ids[0]]),
    reviewResults: [
      { id: ids[0], state: 'released' },
      { id: ids[1], state: 'held' },
      { id: ids[2], state: 'failed' },
    ],
  })
  expect(notice).toContain('已放开 1/3 个会话')
  expect(notice).toContain('跳过 1 个')
  expect(notice).toContain('2 个仍暂停')
  expect(notice).toContain('刷新')
})

// 即使快照中三笔都已解禁，也不能用快照补齐或替代本批回执。
const released: Result[] = ids.map(id => ({ id, state: 'released' }))
it('第一笔确认后仍有同会话的另一笔待查，不报该会话已经放开', async () => {
  const next = view(ids)
  next.jobs.push({ ...next.jobs[0]!, id: 'next-held', needsReview: true, reviewed: false })
  const notice = await submit({ ...next, reviewResults: released })
  expect(notice).toContain('已放开 2/3 个会话')
  expect(notice).toContain('另有任务待核实')
  expect(notice).not.toContain('已放开 3 个会话')
})
it('名单打开时停用桥接，不提交名单也不盖住停用结果', async () => {
  const initial = view()
  const dock = await mountRealDock({
    sessionId: initial.sessionId,
    async respond(_, action) {
      if (action.kind === 'read') return { ok: true, value: initial }
      if (action.kind === 'disable') return { ok: true, value: liveView({ sessionId: initial.sessionId }) }
      throw Error('停用期间不应解除暂停')
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  await press(buttonNamed(dialog, '批量核实…'))
  await openManage(dialog)
  await press(buttonNamed(dialog, '停用桥接'))
  await press(buttonNamed(dialog, '确认停用'))
  expect(dock.calls.map(c => c.action.kind)).toEqual(['read', 'disable'])
  expect(textOf(dialog)).toContain('已停用桥接')
  expect(textOf(dialog)).not.toContain('重新打开名单')
})
it.each([
  { reason: '回复丢失', reply: null },
  { reason: '视图没有逐笔结果', reply: view(ids) },
  { reason: '缺少第三笔', reply: { ...view(ids), reviewResults: released.slice(0, 2) } },
  { reason: '回执笔数相同但第三笔任务号不符', reply: {
    ...view(ids), reviewResults: [...released.slice(0, 2), { ...released[2], id: 'a0780004' }],
  } },
  { reason: '主会话相同但绑定已换', reply: {
    ...view(ids), reviewBatch: 'binding-078-b', reviewResults: released,
  } },
])('$reason 时只提示核对，不报解除结果也不逐笔重发', async ({ reply }) => {
  const notice = await submit(reply)
  expect(notice).toContain('核对')
  expect(notice).not.toMatch(/已放开|已解除|已跳过|\d+\s*笔未解除/)
})
