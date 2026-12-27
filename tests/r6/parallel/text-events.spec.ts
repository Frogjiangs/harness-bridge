/**
 * S05 · 文本事件合并（runner.ts）：同一步里第一段立刻落盘，之后最多每秒一条，字数累计不丢；
 * 步骤切换和结束时补齐；持续输出时「最近进展」至少每秒前进一次，不会被判成无进展。
 */
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Runner,TEXT_EVERY_MS,type Backend} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'

const cleanups:Array<()=>unknown>=[]
afterEach(async()=>{while(cleanups.length)await cleanups.pop()?.()})

function open(backend:Backend){
  const dir=mkdtempSync(join(tmpdir(),'p01-text-'))
  const db=new JobStore(join(dir,'jobs.sqlite'))
  const runner=new Runner(db,'live:s',backend,{maxActive:1,simulation:false,session:'s'})
  cleanups.push(async()=>{await runner.stop();db.close();rmSync(dir,{recursive:true,force:true,maxRetries:3})})
  return {db,runner}
}
type Event={type:string;data:{chars?:number}}
const texts=(runner:Runner,id:string)=>(runner.events(id,0,100) as unknown as Event[]).filter(e=>e.type==='text')
const total=(list:Event[])=>list.reduce((n,e)=>n+(e.data.chars??0),0)

describe('文本事件合并',()=>{
  it('几百段只落几条，字数不丢；步骤切换和结束时补齐',async()=>{
    const {runner}=open({acquire:async s=>s!,run:async(_s,_t,_sig,emit)=>{
      emit('progress',{phase:'started'})
      for(let i=0;i<500;i++)emit('text',{chars:3})
      emit('progress',{phase:'step'})
      for(let i=0;i<300;i++)emit('text',{chars:2})
      return {stopReason:'end_turn',text:'好了'}
    }})
    const job=runner.submit('t-1','写一段长回答','s')
    await vi.waitFor(()=>expect(runner.status(job.id).state).toBe('completed'))
    const list=texts(runner,job.id)
    expect(list.length).toBeLessThanOrEqual(4)
    expect(total(list)).toBe(500*3+300*2)
    // Order kept: the first step's text is all written before the step boundary.
    const all=runner.events(job.id,0,100) as unknown as Event[]
    const boundary=all.findIndex(e=>e.type==='progress'&&JSON.stringify(e.data).includes('step'))
    expect(total(all.slice(0,boundary).filter(e=>e.type==='text'))).toBe(1500)
  })

  it('长时间持续输出：约每秒一条，最近进展时间始终在一秒多以内',async()=>{
    let stop=false,emitted=0
    const {db,runner}=open({acquire:async s=>s!,run:async(_s,_t,signal,emit)=>{
      emit('progress',{phase:'started'})
      const end=Date.now()+3_500
      while(Date.now()<end&&!signal.aborted){emit('text',{chars:5});emitted++;await new Promise(r=>setTimeout(r,40))}
      stop=true
      return {stopReason:'end_turn',text:'好了'}
    }})
    const job=runner.submit('t-2','持续输出','s')
    let worst=0
    await vi.waitFor(()=>expect(runner.status(job.id).state).toBe('running'))
    await new Promise(r=>setTimeout(r,200))
    while(!stop){
      const row=db.get('live:s',job.id)!
      worst=Math.max(worst,Date.now()-row.lastProgressAt)
      expect(runner.status(job.id).activity).not.toMatchObject({state:'stalled'})
      await new Promise(r=>setTimeout(r,100))
    }
    await vi.waitFor(()=>expect(runner.status(job.id).state).toBe('completed'))
    const list=texts(runner,job.id)
    expect(worst).toBeLessThanOrEqual(TEXT_EVERY_MS+300)
    expect(list.length).toBeGreaterThanOrEqual(3)
    expect(list.length).toBeLessThanOrEqual(6)
    expect(total(list)).toBe(emitted*5)
  })
})
