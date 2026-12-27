/** 0.4.86：bridge_health 说清 DSH 里有没有对话在跑（含用户自己的）。升级脚本靠它决定能不能退 DSH；和能不能派活无关。 */
import { expect, it, vi } from 'vitest'
import { createDesktopHealth } from '../src/health-report.ts'
import { openBridge } from './r6/audit/s06/kit.ts'

it('别的对话在跑时说 dshBusy，停了就不忙，主会话照样能派活', async ({ onTestFinished }) => {
  const b = await openBridge({ flashTotal: 3 })
  onTestFinished(() => b.close())
  const health = createDesktopHealth({ handle: command => b.call(command) }, { rememberedMode: true, home: () => b.dir })
  expect(await health()).toMatchObject({ dshBusy: false, canSendNow: true })

  const agents = b.host.ctx.agents, real = agents.list.bind(agents)
  let others: Array<{ status: string }> = [{ status: 'idle' }, { status: 'running' }]
  const list = vi.spyOn(agents, 'list').mockImplementation(() => [...real(), ...others] as never)
  onTestFinished(() => { list.mockRestore() })
  expect(await health()).toMatchObject({ dshBusy: true, canSendNow: true })
  others = [{ status: 'idle' }]
  expect(await health()).toMatchObject({ dshBusy: false, canSendNow: true })

  list.mockImplementation(() => { throw new Error('closing') })
  const unknown = await health()
  expect(unknown).not.toHaveProperty('dshBusy')
})
