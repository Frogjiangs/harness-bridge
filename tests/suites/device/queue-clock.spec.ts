import {it, expect, vi} from 'vitest'
import {JobStore} from '../../../src/store.ts'
import {Runner} from '../../../src/runner.ts'
import {diagnosticReport} from '../../../src/diagnostics.ts'

it('charges the decision deadline to the execution slot, not time behind an earlier job', async () => {
  vi.useFakeTimers({toFake:['Date']})
  const t0=Date.UTC(2026,11,16)
  vi.setSystemTime(t0)
  const db=new JobStore(':memory:')
  const steps=[Promise.withResolvers<void>(),Promise.withResolvers<void>()]
  const stops=[Promise.withResolvers<void>(),Promise.withResolvers<void>()]
  const runner=new Runner(db,'queue-clock',{
    async acquire(id){return id!},
    async run(id){
      const i=Number(id);steps[i]!.resolve()
      await stops[i]!.promise
      return {stopReason:'completed',text:'done'}
    }
  },{maxActive:1,timeoutMs:10000})
  try{
    runner.submit('first','one','0')
    const b=runner.submit('second','two','1')
    await steps[0]!.promise
    vi.setSystemTime(t0+7500)
    stops[0]!.resolve()
    await steps[1]!.promise
    vi.setSystemTime(t0+11500)
    expect(runner.status(b.id).activity.kind).toBe('running')
    vi.setSystemTime(t0+17501)
    expect(runner.status(b.id).activity.kind).toBe('overdue')
    stops[1]!.resolve()
    expect((await runner.wait(b.id,0,500,'terminal')).job.state).toBe('completed')
  }finally{
    stops.forEach(s=>s.resolve())
    await runner.stop()
    db.close()
    vi.useRealTimers()
  }
})
it('a settled dispatch still has a last endpoint after active is cleared',()=>{
  const r=diagnosticReport({route:{mode:'go',protocol:1,lastUsed:'go-1',meters:{}}})
  expect(r.route?.lastEndpoint).toBe('go-1')
})
