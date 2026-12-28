import {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {afterEach,expect,it,vi} from 'vitest'
import {JobStore} from '../../../src/store.ts'
import {MAX_BATCH} from '../../../src/protocol.ts'
import {OWNER,batch,desk} from '../recovery/manual.ts'
import {closeAll,harness,journal,settle} from '../tasks/kit.ts'

afterEach(async()=>{vi.useRealTimers();await closeAll()})

it('keeps the original review and the control lane through the 4 s confirmation window and the 5 s SQLite write budget',async()=>{
  const h=harness({cancelMs:4_000}),r=h.runner
  const old=r.submit('old','work','alpha'),peer=r.submit('peer','other','beta')
  await settle()
  expect(r.cancel(old.id).state).toBe('cancelling')
  const lock=new DatabaseSync(h.file),start=performance.now()
  let controlMs:number
  try{
    lock.exec('BEGIN IMMEDIATE')
    await delay(4_100)
    expect(r.status(peer.id).state).toBe('running')
    controlMs=performance.now()-start
    // The writer outlasts both production budgets. Release and deliver the late stop
    // in the same turn, before a scheduled retry can possibly take the journal.
    await delay(Math.max(0,9_150-controlMs))
  }finally{lock.close()}
  h.turn(0).finish('cancelled')
  h.turn(1).finish('end_turn','peer answer')
  await settle()
  const next=r.submit('next','another','alpha')
  await settle()
  // Let a wrongly admitted turn expose its actual terminal receipt.
  for(const turn of h.turns.filter(t=>t.open))turn.finish('end_turn','should not run')
  const follow=(await r.wait(next.id,0,1500,'terminal')).job
  const original=(await r.wait(old.id,0,1500,'terminal')).job
  expect({
    original:original.state,reason:original.error,review:h.store.pendingReview(h.scope,'alpha')===old.id,
    sameSession:follow.state,sameReason:follow.error,sends:h.runs(),peer:r.status(peer.id).state,
    controlBeforeWriterRelease:controlMs<7_000,
  }).toEqual({
    original:'uncertain',reason:'CANCEL_NOT_CONFIRMED',review:true,
    sameSession:'failed',sameReason:'SESSION_MUST_RECONCILE',sends:['alpha','beta'],peer:'completed',
    controlBeforeWriterRelease:true,
  })
  expect(r.submit('old','work','alpha')).toMatchObject({id:old.id,state:'uncertain'})
  r.acknowledge(old.id)
  const admitted=r.submit('reviewed','now allowed','alpha')
  await settle();h.turn(2).finish('end_turn','reviewed')
  expect((await r.wait(admitted.id,0,1000,'terminal')).job.state).toBe('completed')
},20_000)

function timed(options:{maxActive?:number;timeoutMs?:number}={}){
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
  const file=journal()
  return harness({file,store:new JobStore(file),cancelMs:40,...options})
}

it('keeps a late answer out when the backend stops before unlock, while a different session can query and cancel on its own authority',async()=>{
  const h=timed(),r=h.runner,old=r.submit('old','work','alpha')
  const same=r.submit('same','wait behind the first','alpha'),peer=r.submit('peer','work','beta')
  await settle();r.cancel(old.id)
  const waiter=r.wait(old.id,0,10_000,'terminal')
  const lock=new DatabaseSync(h.file)
  try{
    lock.exec('BEGIN IMMEDIATE')
    await vi.advanceTimersByTimeAsync(41)
    const seq=r.status(old.id).lastSeq
    h.turn(0).emit('answer',{chars:10})
    h.turn(0).finish('end_turn','late answer')
    await settle()
    expect(r.status(old.id)).toMatchObject({state:'cancelling',lastSeq:seq})
    expect(()=>r.acknowledge(old.id)).toThrow('REVIEW_NOT_READY')
    expect(r.status(same.id).state).toBe('queued')
    const ids=[peer.id,old.id]
    expect((await batch(r,'status',ids,desk('beta'))).items).toEqual([
      {id:peer.id,ok:true,value:expect.objectContaining({state:'running'})},{id:old.id,ok:false,error:'UNKNOWN_JOB'},
    ])
    expect((await batch(r,'cancel',ids,desk('beta'))).items).toEqual([
      {id:peer.id,ok:false,error:'ITEM_FAILED'},{id:old.id,ok:false,error:'UNKNOWN_JOB'},
    ])
    expect(h.turn(1).signal.aborted).toBe(false)
  }finally{lock.close()}
  await vi.advanceTimersByTimeAsync(1500);await settle()
  const job=(await waiter).job
  expect(job).toMatchObject({id:old.id,state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
  expect(job.result).toBeUndefined()
  expect(r.status(same.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
  expect(h.store.pendingReview(h.scope,'alpha')).toBe(old.id)
  expect((await batch(r,'cancel',[peer.id],desk('beta'))).items[0]).toMatchObject({ok:true,value:{state:'cancelling'}})
  h.turn(1).finish('cancelled');await settle()
  expect(r.status(peer.id).state).toBe('cancelled')
  expect(h.runs()).toEqual(['alpha','beta'])
})

it('commits the hold after unlock even if the worker never comes back; neither a slot nor owner review is released early',async()=>{
  const h=timed({maxActive:1}),r=h.runner,old=r.submit('old','work','alpha'),other=r.submit('other','separate','beta')
  await settle();r.cancel(old.id)
  const lock=new DatabaseSync(h.file)
  try{lock.exec('BEGIN IMMEDIATE');await vi.advanceTimersByTimeAsync(500)}finally{lock.close()}
  await vi.advanceTimersByTimeAsync(1500)
  const reader=new JobStore(h.file)
  try{
    expect(reader.pendingReview(h.scope,'alpha')).toBe(old.id)
    expect(reader.get(h.scope,old.id)).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
  }finally{reader.close()}
  expect(r.submit('old','work','alpha').id).toBe(old.id)
  expect(()=>r.submit('old','different','alpha')).toThrow(/different input/)
  expect(()=>r.acknowledge(old.id)).toThrow('REVIEW_NOT_READY')
  expect(r.status(other.id).state).toBe('queued')
  expect(h.runs()).toEqual(['alpha'])
  h.turn(0).finish('cancelled');await settle()
  expect(r.status(other.id).state).toBe('running')
  r.acknowledge(old.id)
  expect(r.submit('old','work','alpha')).toMatchObject({id:old.id,state:'uncertain'})
  expect(h.runs()).toEqual(['alpha','beta'])
})

it.each([
  {reply:'cancelled',state:'cancelled',result:undefined},
  {reply:'end_turn',state:'completed',result:'actual answer'},
  {reply:'refusal',state:'failed',result:undefined},
])('persists a timely $reply on the original row rather than confusing lock delay with a missing receipt',async({reply,state,result})=>{
  const h=timed(),r=h.runner,old=r.submit('old','once','alpha'),next=r.submit('next','ordered','alpha')
  await settle();r.cancel(old.id)
  const lock=new DatabaseSync(h.file)
  try{
    lock.exec('BEGIN IMMEDIATE')
    h.turn(0).finish(reply,'actual answer');await settle()
    await vi.advanceTimersByTimeAsync(250)
    expect(r.status(old.id).state).toBe('cancelling')
    expect(r.status(next.id).state).toBe('queued')
  }finally{lock.close()}
  await vi.advanceTimersByTimeAsync(1500);await settle()
  const receipt=r.submit('old','once','alpha')
  expect(receipt).toMatchObject({id:old.id,state})
  expect(receipt.result).toBe(result)
  expect(h.store.pendingReview(h.scope,'alpha')).toBeUndefined()
  expect(r.status(next.id).state).toBe('running')
  expect(h.runs()).toEqual(['alpha','alpha'])
})

it('aborts on the execution deadline even if the cancelling write is locked; a later caller cannot extend the confirmation window',async()=>{
  const h=timed({timeoutMs:100}),r=h.runner,old=r.submit('old','work','alpha')
  await settle()
  const lock=new DatabaseSync(h.file)
  try{
    lock.exec('BEGIN IMMEDIATE')
    await vi.advanceTimersByTimeAsync(125)
    expect(h.turn(0).signal.aborted).toBe(true)
    expect(r.status(old.id).state).toBe('running')
  }finally{lock.close()}
  expect(r.cancel(old.id).state).toBe('cancelling')
  await vi.advanceTimersByTimeAsync(15)
  expect(r.status(old.id)).toMatchObject({state:'uncertain',error:'TIMEOUT_UNCONFIRMED'})
  expect(()=>r.acknowledge(old.id)).toThrow('REVIEW_NOT_READY')
  h.turn(0).finish('end_turn','too late');await settle()
  expect(h.runs()).toEqual(['alpha'])
})

it('hands a locked shutdown to exclusive recovery; a late old callback and an original-number replay send nothing',async()=>{
  const h=timed({maxActive:1}),unlockOwner=h.store.claimScope(h.scope)
  const old=h.runner.submit('old','work','alpha'),queued=h.runner.submit('queued','not sent','beta')
  await settle();h.runner.cancel(old.id)
  const lock=new DatabaseSync(h.file)
  const writes=vi.spyOn(h.store,'transition')
  try{
    lock.exec('BEGIN IMMEDIATE');await vi.advanceTimersByTimeAsync(50)
    const waiting=h.runner.wait(old.id,0,10_000,'terminal'),start=performance.now()
    await h.runner.stop()
    expect(performance.now()-start).toBeLessThan(2000)
    expect((await waiting).job.state).toBe('cancelling')
    expect(()=>h.runner.submit('no','after stop','alpha')).toThrow('BRIDGE_STOPPED')
    writes.mockClear()
  }finally{lock.close();unlockOwner();h.store.close()}
  const next=harness({file:h.file,scope:h.scope}),release=next.store.claimScope(h.scope)
  try{
    next.runner.recover()
    const original=next.runner.submit('old','work','alpha')
    expect(original).toMatchObject({id:old.id,state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
    expect(next.runner.status(queued.id)).toMatchObject({state:'cancelled',error:'NOT_SENT'})
    h.turn(0).finish('cancelled')
    await vi.advanceTimersByTimeAsync(2000);await settle()
    expect(writes).not.toHaveBeenCalled()
    expect(next.runner.status(old.id)).toMatchObject({id:old.id,state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
    const blocked=next.runner.submit('blocked','before review','alpha')
    await settle()
    expect(next.runner.status(blocked.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
    expect(next.runs()).toEqual([])
    next.runner.acknowledge(old.id)
    const after=next.runner.submit('after','after review','alpha')
    await settle();next.turn(0).finish('end_turn','safe');await settle()
    expect(next.runner.status(after.id).state).toBe('completed')
    expect(next.runs()).toEqual(['alpha'])
  }finally{await next.runner.stop();release()}
})

it('a progress callback inside a full cancel batch does not restore the per-item SQLite busy wait',async()=>{
  const file=journal(),h=harness({file,store:new JobStore(file,{busyTimeoutMs:250})}),r=h.runner
  const first=r.submit('first','work','alpha')
  const rest=Array.from({length:MAX_BATCH-1},(_,i)=>r.submit('other-'+i,'work','beta').id)
  await settle()
  const lock=new DatabaseSync(h.file)
  try{
    h.turn(0).signal.addEventListener('abort',()=>{
      h.turn(0).emit('progress',{count:1})
      lock.exec('BEGIN IMMEDIATE')
    },{once:true})
    const start=performance.now()
    const {items}=await batch(r,'cancel',[first.id,...rest],OWNER)
    expect(performance.now()-start).toBeLessThan(1500) // per-item waits would exceed 7 s
    expect(items).toEqual([
      {id:first.id,ok:true,value:expect.objectContaining({state:'cancelling'})},
      ...rest.map(id=>({id,ok:false,error:'ITEM_FAILED'})),
    ])
    expect(h.turn(1).signal.aborted).toBe(false)
  }finally{lock.close()}
})
