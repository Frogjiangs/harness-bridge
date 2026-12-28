import {afterEach,expect,it} from 'vitest'
import {jobs} from '../src/job-api.ts'
import {closeAll,desk,kit,tick} from './suites/commands/kit.ts'

afterEach(closeAll)

it('reports a confirmed stop on the original uncertain receipt without replaying or rewriting it',async()=>{
  const k=kit(),r=k.runner('A','same')
  const {id}=r.submit('original','work','same')
  await tick()
  k.turn(0).finish('cancel_unconfirmed')
  await tick()
  const before=r.status(id),row=k.store.get('A',id),events=r.events(id),trace=r.trace(id)
  expect(before).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED',activity:{action:'reconcile'}})
  expect(before).not.toHaveProperty('reviewed')
  expect(events.length).toBeGreaterThan(0)

  r.acknowledge(id)
  const status=await jobs(r,{kind:'status',id},desk('same'))
  expect(status).toMatchObject({id,state:'uncertain',error:before.error,reviewed:true,activity:{
    action:'none',message:expect.stringMatching(/已确认停止.*结果仍不明.*勿重发/),
  }})
  expect(r.status(id).activity.message).not.toMatch(/请.*核对|解除暂停|会话.*可用|可以继续/)
  expect(await jobs(r,{kind:'wait',id,until:'terminal'},desk('same'))).toMatchObject({job:status})
  expect(await jobs(r,{kind:'list',requestId:'original'},desk('same'))).toMatchObject([
    {id,reviewed:true,activity:{action:'none'}},
  ])
  expect(r.submit('original','work','same')).toEqual(status)
  await tick()
  expect(k.turns).toHaveLength(1)
  expect(k.store.get('A',id)).toEqual(row)
  expect(r.events(id)).toEqual(events)
  expect(r.trace(id)).toEqual(trace)
})

it('matches the reviewed job itself even with multiple uncertain receipts in one session',()=>{
  const k=kit(),r=k.runner('A','same')
  const [first,second]=['first','second'].map(key=>{
    const {id}=k.store.create('A',key,'fp').job
    k.store.transition('A',id,['queued'],'running',{sessionId:'same'})
    k.store.transition('A',id,['running'],'uncertain',{error:'PREVIOUS_OWNER_LOST'})
    return id
  })
  const pending=r.status(second)
  expect(pending).not.toHaveProperty('reviewed')
  expect(pending.activity.action).toBe('reconcile')
  expect(k.store.acknowledge('B',first)).toBe(false)
  expect(r.status(first)).not.toHaveProperty('reviewed')
  r.acknowledge(first)
  expect(r.list()).toMatchObject([pending,{id:first,reviewed:true,activity:{action:'none'}}])
  expect(r.listOpen()).toEqual([pending])
  expect(()=>r.submit('next','new work','same')).toThrow('SESSION_MUST_RECONCILE')
})
