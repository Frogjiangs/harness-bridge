import {setImmediate as tick} from 'node:timers/promises'
import {expect,it,onTestFinished} from 'vitest'
import {Runner,type Backend} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'
import {ManualBackend} from '../recovery/manual.ts'

function setup(slots:number){
  const db=new JobStore(':memory:'),scope='test:line-wait'
  const backend=new ManualBackend()
  const emitters=new Map<string,Parameters<Backend['run']>[3]>()
  const runner=new Runner(db,scope,{
    acquire:s=>backend.acquire(s),
    release:s=>backend.release(s),
    run(s,text,signal,emit){
      emitters.set(text,emit)
      return backend.run(s,text,signal,emit)
    },
  },{simulation:true,session:'main',workers:{slots:()=>slots,maxQueued:8},releaseSlotOnUnconfirmed:true})
  onTestFinished(async()=>{
    await runner.stop()
    for(const label of emitters.keys())backend.finish(label)
    await tick()
    db.close()
  })

  const submit=(label:string)=>runner.submit(label,label,label).id
  function wait(label:string,reason:'capacity'|'quota_reset'='capacity'){
    emitters.get(label)!('wait',{state:'waiting',reason,route:'go',since:Date.now()},false)
  }
  function endWait(label:string){
    emitters.get(label)!('wait',{state:'ended'},false)
  }
  function check(expected:{running:number;waiting:number;queued:number;stopping?:number}){
    const snapshot=()=>({jobs:db.list(scope),sessions:runner.sessionsInUse(),calls:[...backend.log]})
    const before=snapshot()
    for(let i=0;i<2;i++){
      const {waiting=0,...counts}:ReturnType<Runner['workerCounts']>&{waiting?:number}=runner.workerCounts()
      expect({...counts,waiting}).toEqual({stopping:0,...expected})
    }
    expect(snapshot()).toEqual(before)
  }
  return {runner,backend,submit,wait,endWait,check}
}

it('等线路只计占位中的工作会话，主会话和排队任务不计，解除等待不放名额',async()=>{
  const {runner,backend,submit,wait,endWait,check}=setup(2)
  const main=submit('main'),a=submit('work-a'),b=submit('work-b'),next=submit('work-next')
  await tick()
  wait('main')
  expect(runner.status(main).waiting?.reason).toBe('capacity')
  expect(runner.status(next)).toMatchObject({state:'queued',position:1,waiting:{reason:'worker_slot'}})
  check({running:2,waiting:0,queued:1})

  wait('work-a')
  expect(runner.status(a)).toMatchObject({state:'running',waiting:{reason:'capacity'}})
  check({running:2,waiting:1,queued:1})
  wait('work-a','quota_reset')
  expect(runner.status(a).waiting?.reason).toBe('quota_reset')
  check({running:2,waiting:1,queued:1})
  wait('work-b')
  check({running:2,waiting:2,queued:1})
  endWait('work-a')
  expect(runner.status(a).waiting).toBeUndefined()
  check({running:2,waiting:1,queued:1})
  endWait('work-b')
  await tick()
  expect(runner.status(b).waiting).toBeUndefined()
  expect(runner.status(next).state).toBe('queued')
  expect(backend.count('acquire:work-next')).toBe(0)
  check({running:2,waiting:0,queued:1})

  backend.finish('work-a')
  await tick()
  expect(runner.status(next).state).toBe('running')
  expect(backend.count('run:work-next')).toBe(1)
  check({running:2,waiting:0,queued:0})
})

it('后端直接完成，没收到等待解除也不再计数',async()=>{
  const {runner,backend,submit,wait,check}=setup(1)
  const id=submit('work-done')
  await tick()
  wait('work-done')
  check({running:1,waiting:1,queued:0})
  backend.finish('work-done')
  await tick()
  expect(runner.status(id)).toMatchObject({state:'completed',result:'answer work-done'})
  check({running:0,waiting:0,queued:0})
})

it('取消后仍在等后端确认，迟到的线路通知不把它算回等待数',async()=>{
  const {runner,backend,submit,wait,check}=setup(1)
  const id=submit('ignore.cancel')
  await tick()
  wait('ignore.cancel')
  check({running:1,waiting:1,queued:0})
  expect(runner.cancel(id).state).toBe('cancelling')
  check({running:1,waiting:0,stopping:1,queued:0})
  wait('ignore.cancel')
  check({running:1,waiting:0,stopping:1,queued:0})
  backend.finish('ignore.cancel',{stopReason:'cancelled',text:''})
  await tick()
  expect(runner.status(id).state).toBe('cancelled')
  check({running:0,waiting:0,queued:0})
})

it('正在停的工作会话继续占位，等待数立即扣除，后端退出后才派下一笔',async()=>{
  const {runner,backend,submit,wait,check}=setup(1)
  const id=submit('ignore.stop'),next=submit('work-next')
  await tick()
  wait('ignore.stop')
  check({running:1,waiting:1,queued:1})
  runner.interruptSession('ignore.stop','PAIR_REVOKED')
  await tick()
  expect(backend.aborted('ignore.stop')).toBe(true)
  expect(runner.status(id).state).toBe('uncertain')
  expect(runner.status(next).state).toBe('queued')
  check({running:1,waiting:0,queued:1,stopping:1})
  backend.finish('ignore.stop',{stopReason:'cancelled',text:''})
  await tick()
  expect(runner.status(next).state).toBe('running')
  expect(backend.count('run:work-next')).toBe(1)
  check({running:1,waiting:0,queued:0})
})
