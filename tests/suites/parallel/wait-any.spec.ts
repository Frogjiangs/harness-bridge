/** 0.2.20 · Runner.waitAny：未知编号照样列在 done 里（UNKNOWN_JOB），但不结束等待；全部未知立刻返回。 */
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it} from 'vitest'
import {Runner} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'

const cleanups:Array<()=>unknown>=[]
afterEach(async()=>{while(cleanups.length)await cleanups.pop()?.()})

describe('Runner.waitAny',()=>{
  it('一个未知编号不提前返回；全部未知立刻返回',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'p01-waitany-'))
    const db=new JobStore(join(dir,'jobs.sqlite'))
    const runner=new Runner(db,'live:s',{acquire:async s=>s!,run:async()=>{await new Promise(r=>setTimeout(r,400));return {stopReason:'end_turn',text:'好了'}}},
      {maxActive:1,simulation:false,session:'s'})
    cleanups.push(async()=>{await runner.stop();db.close();rmSync(dir,{recursive:true,force:true,maxRetries:3})})
    const job=runner.submit('w-1','做一件事','s')
    const t0=Date.now()
    const reply=await runner.waitAny([job.id,'no-such-job'],5_000)
    expect(Date.now()-t0).toBeGreaterThanOrEqual(300)
    expect(reply.done).toEqual(expect.arrayContaining([expect.objectContaining({id:job.id,state:'completed'}),{id:'no-such-job',error:'UNKNOWN_JOB'}]))
    const t1=Date.now()
    const none=await runner.waitAny(['nope-1','nope-2'],5_000)
    expect(Date.now()-t1).toBeLessThan(200)
    expect(none.done).toHaveLength(2)
  })
})
