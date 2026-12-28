import {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {afterEach,expect,it,vi} from 'vitest'
import {JobStore} from '../../../src/store.ts'
import {closeAll,harness,journal,settle} from '../tasks/kit.ts'
import {OWNER,single} from '../recovery/manual.ts'

afterEach(async()=>{vi.useRealTimers();await closeAll()})

it('a single busy cancel leaves eight terminal waits parked and serves another session without the 5 s SQLite wait',async()=>{
  const h=harness(),other=harness({file:h.file,store:h.store,scope:'other'})
  const job=h.runner.submit('original','work','alpha'),second=other.runner.submit('peer','work','beta')
  await settle()
  const waits=Array.from({length:8},()=>h.runner.wait(job.id,0,15_000,'terminal'))
  const lock=new DatabaseSync(h.file)
  try{
    lock.exec('BEGIN IMMEDIATE')
    const start=performance.now()
    const control=new Promise<number>(resolve=>setImmediate(()=>{
      expect(other.runner.status(second.id).state).toBe('running')
      resolve(Math.round(performance.now()-start))
    }))
    const reply=await single(h.runner,'cancel',job.id,OWNER),cancelMs=Math.round(performance.now()-start)
    const peerMs=await control
    console.info('locked single cancel / other session (ms):',cancelMs,peerMs)
    expect({reason:reply.ok?'unexpected success':reply.error,aborted:h.turn(0).signal.aborted,
      state:h.runner.status(job.id).state,responsive:Math.max(cancelMs,peerMs)<1000}).toEqual({
      reason:'JOURNAL_BUSY',aborted:false,state:'running',responsive:true,
    })
  }finally{lock.close()}
  expect(await single(h.runner,'cancel',job.id,OWNER)).toMatchObject({ok:true,value:{id:job.id,state:'cancelling'}})
  h.turn(0).finish('cancelled')
  expect((await Promise.all(waits)).map(w=>w.job.state)).toEqual(Array(8).fill('cancelled'))
  expect(h.runs()).toEqual(['alpha'])
})

it('reads a replay under lock, rejects changed input, and never accepts or secretly retries a new request or an unwritten cancel',async()=>{
  const h=harness({maxActive:1}),r=h.runner
  const old=r.submit('old','work','alpha'),queued=r.submit('queued','later','beta')
  await settle()
  const lock=new DatabaseSync(h.file)
  try{
    lock.exec('BEGIN IMMEDIATE')
    const start=performance.now(),seq=r.status(old.id).lastSeq
    expect(r.submit('old','work','alpha')).toMatchObject({id:old.id,state:'running'})
    expect(()=>r.submit('old','changed','alpha')).toThrow(/different input/)
    expect(()=>r.submit('new','fresh','gamma')).toThrow('JOURNAL_BUSY')
    expect(r.hasRequest('new')).toBe(false)
    expect(()=>r.cancel(queued.id)).toThrow('JOURNAL_BUSY')
    h.turn(0).emit('progress',{count:1})
    expect(r.status(old.id).lastSeq).toBe(seq)
    expect(r.status(queued.id).state).toBe('queued')
    expect(performance.now()-start).toBeLessThan(1000)
  }finally{lock.close()}
  h.turn(0).emit('progress',{count:2});h.turn(0).finish('end_turn','one');await settle()
  expect(r.status(queued.id).state).toBe('running')
  expect(r.hasRequest('new')).toBe(false)
  const fresh=r.submit('new','fresh','gamma')
  expect(r.submit('new','fresh','gamma').id).toBe(fresh.id)
  h.turn(1).finish('end_turn','two');await settle();h.turn(2).finish('end_turn','three');await settle()
  expect(h.runs()).toEqual(['alpha','beta','gamma'])
})

it('keeps an accepted turn queued and ordered if admission meets a writer; another can be withdrawn without a second acquisition or a send',async()=>{
  const file=journal(),h=harness({gate:true,file,store:new JobStore(file,{busyTimeoutMs:40})}),r=h.runner
  const first=r.submit('first','one','alpha'),next=r.submit('next','two','alpha'),other=r.submit('other','three','beta')
  await settle()
  const lock=new DatabaseSync(h.file)
  try{
    lock.exec('BEGIN IMMEDIATE')
    const start=performance.now()
    h.acquiring[0]!.resolve();h.acquiring[1]!.resolve()
    await settle()
    expect(performance.now()-start).toBeLessThan(1000)
    await delay(110) // spans multiple 40 ms SQLite budgets, inside the original task deadline
    expect(r.submit('first','one','alpha')).toMatchObject({id:first.id,state:'queued',lastSeq:0})
    expect(r.status(next.id).state).toBe('queued')
    expect(()=>r.cancel(other.id)).toThrow('JOURNAL_BUSY')
    expect(h.runs()).toEqual([])
  }finally{lock.close()}
  expect(r.cancel(other.id).state).toBe('cancelled')
  await vi.waitFor(()=>expect(h.runs()).toEqual(['alpha']))
  expect(r.status(first.id)).toMatchObject({state:'running',lastSeq:1})
  h.turn(0).finish('end_turn','done');await settle()
  h.acquiring[2]!.resolve();await settle()
  expect(h.runs()).toEqual(['alpha','alpha'])
  expect(h.log.filter(s=>s.startsWith('acquire:'))).toEqual(['acquire:alpha','acquire:beta','acquire:alpha'])
  expect(h.log.filter(s=>s==='release:beta')).toHaveLength(1)
  expect(r.status(next.id).state).toBe('running')
})

it('the original execution deadline still withdraws a turn waiting for admission, even while the journal is locked',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
  const h=harness({gate:true,timeoutMs:80}),r=h.runner
  const waiting=r.submit('timed','unsent','alpha')
  await settle()
  const lock=new DatabaseSync(h.file)
  try{
    lock.exec('BEGIN IMMEDIATE');h.acquiring[0]!.resolve()
    await vi.advanceTimersByTimeAsync(85);await settle()
    expect(h.log).toEqual(['acquire:alpha','release:alpha'])
    expect(r.status(waiting.id)).toMatchObject({state:'queued',lastSeq:0})
  }finally{lock.close()}
  await vi.advanceTimersByTimeAsync(1500)
  expect(r.submit('timed','unsent','alpha')).toMatchObject({id:waiting.id,state:'cancelled',error:'TIMEOUT'})
  expect(h.runs()).toEqual([])
})

it('rejects QUEUE_FULL without writing the journal, never orphaning a queued receipt even under lock',async()=>{
  const h=harness({maxActive:1,maxQueued:1}),r=h.runner
  r.submit('live','one','alpha');await settle()
  const waiting=r.submit('waiting','two','beta')
  const lock=new DatabaseSync(h.file)
  try{
    lock.exec('BEGIN IMMEDIATE')
    expect(()=>r.submit('full','three','gamma')).toThrow('QUEUE_FULL')
    expect(r.hasRequest('full')).toBe(false)
    expect(r.status(waiting.id).state).toBe('queued')
  }finally{lock.close()}
  h.turn(0).finish('end_turn','ok');await settle()
  expect(h.runs()).toEqual(['alpha','beta'])
  const retried=r.submit('full','three','gamma')
  expect(retried.state).toBe('queued')
})

it('a busy review acknowledgement never clears the session hold',async()=>{
  const h=harness(),r=h.runner,old=r.submit('old','once','alpha')
  await settle();h.turn(0).finish('cancel_unconfirmed');await settle()
  const lock=new DatabaseSync(h.file)
  try{
    lock.exec('BEGIN IMMEDIATE')
    const start=performance.now()
    expect(()=>r.acknowledge(old.id)).toThrow('JOURNAL_BUSY')
    expect(performance.now()-start).toBeLessThan(1000)
    expect(h.store.pendingReview(h.scope,'alpha')).toBe(old.id)
  }finally{lock.close()}
  r.acknowledge(old.id);expect(h.store.pendingReview(h.scope,'alpha')).toBeUndefined()
})
