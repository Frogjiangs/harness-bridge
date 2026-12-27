import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { createDesktopHealth, NEXT } from '../../../src/health-report.ts'
import { LIVE_SCOPE } from '../../../src/live-desktop.ts'
import { openBridge } from '../audit/s06/kit.ts'

it('旧任务待核实期间，主会话从忙转闲只改变忙闲读数，不解除暂停', async ({ onTestFinished }) => {
  const b = await openBridge({ flashTotal: 3 })
  onTestFinished(() => b.close())
  const session = b.host.ctx.sessions.get(SessionId(b.main))!
  const scope = LIVE_SCOPE + b.main
  const health = createDesktopHealth({
    handle: command => {
      expect(command).toStrictEqual({ kind: 'health' })
      return b.call(command)
    },
  }, { rememberedMode: true, home: () => b.dir })

  // 对照组。只在夹具里打开回合，不投递消息。没有待核实记录时，同一条查询能看出忙闲。
  expect(await health()).toMatchObject({ paired: true, write: true, canSendNow: true })
  expect(await health()).not.toHaveProperty('sessionBusy')
  session.append('turn/start', { turn: 1 })
  expect(await health()).toMatchObject({ canSendNow: false, sessionState: 'busy' })

  // 只给临时账本留一笔在途记录，让桥重开时自己判为待核实。
  const old = b.db.create(scope, 'before-restart', 'fixture').job
  b.db.transition(scope, old.id, ['queued'], 'running', { sessionId: b.main })
  await b.restart()
  const recovered = b.db.get(scope, old.id)
  expect(recovered).toMatchObject({ sessionId: b.main, state: 'uncertain', error: 'PREVIOUS_OWNER_LOST' })

  async function observe(busy: boolean) {
    // 宿主读数只作对照，不混入 T3 回包。
    const view = await b.installed.control(b.main, { kind: 'read' })
    expect(view).toMatchObject({ sessionId: b.main, busy, available: !busy })
    expect(view.jobs).toMatchObject([{ id: old.id, needsReview: true }])
    const report = await health()
    const connection = await b.call({ kind: 'connection' })
    for (const reply of [report, connection]) {
      expect(reply).toMatchObject({
        paired: true, remembered: true, ready: true, write: true, canSendNow: false,
        sessionState: 'review-required', sessionBusy: busy, parallel: { enabled: true, running: 0, queued: 0 },
      })
    }
    expect(report.diagnostics).toMatchObject({ state: 'ready', next: NEXT.mainReviewParallel })
    expect(b.db.pendingReview(scope, b.main)).toBe(old.id)
    expect(b.db.get(scope, old.id)).toStrictEqual(recovered)
    const withoutBusy = ({ sessionBusy: _, ...rest }: Record<string,unknown>) => rest
    return { report: withoutBusy(report), connection: withoutBusy(connection as Record<string,unknown>) }
  }

  const running = await observe(true)
  session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  const idle = await observe(false)
  expect(b.host.sends()).toEqual([])
  expect(idle).toStrictEqual(running)
}, 15_000)
