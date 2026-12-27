import {setImmediate as tick} from 'node:timers/promises'
import {expect,it,onTestFinished} from 'vitest'
import {Runner,type Backend} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'
import {rng} from '../audit/h02/model.ts'
import {ManualBackend} from '../recovery/manual.ts'

const paths=[
  ['wait','cancel','late','finish'],
  ['wait','resume','wait','finish'],
  ['wait','interrupt','finish'],
  ['wait','resume','cancel','finish'],
] as const
type Action=typeof paths[number][number]

it.each([73,20261226])('多任务交错时，等线路和正在停各占一席，后端结束才腾位（种子 %i）',async seed=>{
  const random=rng(seed),slots=3,total=12
  const db=new JobStore(':memory:'),backend=new ManualBackend()
  const active=new Map<string,Parameters<Backend['run']>[3]>()
  const runner=new Runner(db,'test:activity-mix',{
    acquire:s=>backend.acquire(s),
    release:s=>backend.release(s),
    run(s,label,signal,emit){
      active.set(label,emit)
      return backend.run(s,label,signal,emit).finally(()=>active.delete(label))
    },
  },{simulation:true,session:'main',workers:{slots:()=>slots,maxQueued:total},releaseSlotOnUnconfirmed:true,cancelMs:60_000})
  onTestFinished(async()=>{
    await runner.stop()
    for(const label of active.keys())backend.finish(label)
    await tick()
    db.close()
  })

  const jobs=Array.from({length:total},(_,i)=>{
    const label='ignore.mix-'+i
    const actions:Action[]=[...paths[i%paths.length]!]
    return {label,id:runner.submit(label,label,label).id,actions}
  })
  const waiting=new Set<string>(),stopping=new Set<string>()
  let finished=0
  async function check(step:string){
    await tick()
    // 只按手动放行次数算可开工总数。即使面板漏算占位，也能从后端发现提前派发。
    const admitted=Math.min(total,slots+finished)
    expect(backend.log.filter(line=>line.startsWith('acquire:')),step).toHaveLength(admitted)
    expect(backend.sent(),step).toHaveLength(admitted)
    expect(active.size,step).toBe(admitted-finished)
    expect(new Set([...active.keys()].filter(label=>backend.aborted(label))),step).toEqual(stopping)
    const {waiting:count=0,...counts}=runner.workerCounts()
    expect({...counts,waiting:count},step).toEqual({
      running:active.size,queued:total-admitted,waiting:waiting.size,stopping:stopping.size,
    })
    expect(count+counts.stopping,step).toBeLessThanOrEqual(counts.running)
  }

  async function advance({label,id,actions}:typeof jobs[number]){
    const action=actions.shift()!,emit=active.get(label)!
    switch(action){
      case 'wait': case 'late':
        emit('wait',{state:'waiting',reason:'capacity',route:'go',since:Date.now()},false)
        if(action==='wait')waiting.add(label)
        break
      case 'resume':
        emit('wait',{state:'ended'},false)
        waiting.delete(label)
        break
      case 'cancel': case 'interrupt':
        if(action==='cancel')expect(runner.cancel(id).state).toBe('cancelling')
        else runner.interruptSession(label,'PAIR_REVOKED')
        waiting.delete(label)
        stopping.add(label)
        runner.kick()
        break
      case 'finish':
        backend.finish(label,stopping.has(label)?{stopReason:'cancelled',text:''}:undefined)
        waiting.delete(label)
        stopping.delete(label)
        finished++
        break
    }
    await check(label+' '+action)
  }

  await check('submit')
  // 先让三席都等线路，再取消其中一笔并送迟到通知，保证每个种子都覆盖两类同时占满。
  for(const job of jobs.slice(0,slots))await advance(job)
  await advance(jobs[0]!)
  await advance(jobs[0]!)
  while(active.size){
    const choices=jobs.filter(job=>active.has(job.label))
    await advance(choices[Math.floor(random()*choices.length)]!)
  }
  expect(finished).toBe(total)
  expect(jobs.every(job=>job.actions.length===0)).toBe(true)
})
