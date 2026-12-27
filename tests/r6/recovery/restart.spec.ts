/**
 * R6 · B03 · A bridge owner hard-killed in its own OS process mid-flight; the next owner reopens its journal.
 * Old ids are only ever read: batch status and cancel and idempotent resubmits dispatch nothing, before or after
 * recover(); recover() concludes only what it can prove; an unverified conclusion holds its session across
 * restarts until the owner acknowledges it, and only that one is freed; only then can its request run again.
 */
import {randomUUID} from 'node:crypto'
import {afterEach,expect,it} from 'vitest'
import {jobs} from '../../../src/job-api.ts'
import type {BatchReply,JobTrace} from '../../../src/protocol.ts'
import {OWNER,READER,asItem,batch,desk,labelsOf,settle,single,stable,summary,type View} from './manual.ts'
import {OwnerProcess,cleanup,journalFile,reopen,rows} from './kit.ts'

afterEach(cleanup)

/** Scope A's jobs in the killed process, with the session each was submitted for. */
const SESSION:Readonly<Record<string,string|undefined>>={
  'obey.done':'s-done','obey.run':'s-run','report.unc':'s-unc','ignore.cxl':'s-cxl',
  'obey.acq':'s-slow','obey.run2':'s-run','obey.fill':undefined,'obey.q1':'s-q1',
}
const OLD=Object.keys(SESSION)
/** What the killed owner had recorded for each, in OLD order. */
const AT_KILL=[
  ['obey.done','completed'],['obey.run','running'],['report.unc','uncertain:CANCEL_NOT_CONFIRMED'],['ignore.cxl','cancelling'],
  ['obey.acq','queued'],['obey.run2','queued'],['obey.fill','running'],['obey.q1','queued'],
]
/** Sessions an unverified receipt holds after recover(), by the label holding it (obey.fill ran on the backend's auto-1). */
const HOLDS:Readonly<Record<string,string|null>>={
  's-run':'obey.run','s-unc':'report.unc','s-cxl':'ignore.cxl','auto-1':'obey.fill','s-done':null,'s-q1':null,'s-slow':null,
}
const DAY=86_400_000
const resubmit=(runner:ReturnType<typeof reopen>['runner'],label:string)=>runner.submit(`rq-${label}`,label,SESSION[label])

/**
 * Process 1 builds every kind of job on a real journal, scope A and scope B, then the OS kills it: confirmed;
 * running with output; cancel reported unconfirmed; cancel requested and awaited; acquiring; queued behind its
 * own session; running on a backend-chosen session; queued for capacity; and scope B's running job.
 */
async function interrupted(file:string){
  const owner=await OwnerProcess.start(file,{scopes:['A','B'],maxActive:4,cancelMs:60_000,slow:['s-slow']})
  const id:Record<string,string>={}
  const submit=async(label:string,scope='A',sessionId=SESSION[label])=>{
    id[label]=(await owner.call<{id:string}>('submit',{scope,requestId:`rq-${label}`,text:label,sessionId})).id
    await owner.call('settle')
  }
  const turn=async(op:'output'|'finish',label:string)=>{await owner.call(op,{scope:'A',label});await owner.call('settle')}
  const cancel=async(label:string)=>{
    await owner.call('jobs',{scope:'A',as:'owner',command:{kind:'cancel',ids:[id[label]]}})
    await owner.call('settle')
  }
  await submit('obey.done');await turn('output','obey.done');await turn('finish','obey.done')
  await submit('obey.run');await turn('output','obey.run')
  await submit('report.unc');await cancel('report.unc')
  await submit('ignore.cxl');await turn('output','ignore.cxl');await cancel('ignore.cxl')
  for(const label of ['obey.acq','obey.run2','obey.fill','obey.q1'])await submit(label)
  await submit('obey.foreign','B','s-run')
  const ids=OLD.map(label=>id[label]!)
  const view=await owner.call<BatchReply<View>>('jobs',{scope:'A',as:'owner',command:{kind:'status',ids}})
  const sent=(await owner.call<string[]>('log',{scope:'A'})).filter(line=>line.startsWith('run:'))
  await owner.kill()
  const labels=labelsOf(id)
  expect(summary(view,labels)).toEqual(AT_KILL)
  expect(sent).toEqual(['run:obey.done','run:obey.run','run:report.unc','run:ignore.cxl','run:obey.fill'])
  return {id,ids,view,labels,foreign:id['obey.foreign']!}
}

it('after a hard kill every old id is only read: batch status and cancel and resubmits dispatch nothing, before or after recover()',async()=>{
  const file=journalFile()
  const old=await interrupted(file)
  const ghost=randomUUID()
  old.labels.set(ghost,'ghost')
  const all=[...old.ids,old.foreign,ghost]
  const {db,backend,runner:A}=reopen(file)
  // Before recover(): exactly the receipts the killed owner wrote, and reading or cancelling them writes nothing.
  const raw=rows(db,'A',old.ids),rawB=rows(db,'B',[old.foreign])
  expect(stable(await batch(A,'status',old.ids,OWNER))).toEqual(stable(old.view))
  expect(summary(await batch(A,'cancel',all,OWNER),old.labels)).toEqual([...AT_KILL,['obey.foreign','UNKNOWN_JOB'],['ghost','UNKNOWN_JOB']])
  for(const label of OLD)expect(resubmit(A,label).id).toBe(old.id[label])
  await expect(jobs(A,{kind:'submit',requestId:'rq-obey.q1',text:'obey.changed',sessionId:'s-q1'},OWNER)).rejects.toMatchObject({code:'conflict'})
  await settle()
  expect(backend.log).toEqual([])
  expect(A.hasInFlight()).toBe(false)
  expect(rows(db,'A',old.ids)).toEqual(raw)
  // recover(): never sent ends cancelled/NOT_SENT, possibly sent ends uncertain; concluded receipts and scope B stay as written.
  A.recover()
  expect(summary(await batch(A,'status',all,OWNER),old.labels)).toEqual([
    ['obey.done','completed'],['obey.run','uncertain:PREVIOUS_OWNER_LOST'],['report.unc','uncertain:CANCEL_NOT_CONFIRMED'],
    ['ignore.cxl','uncertain:PREVIOUS_OWNER_LOST'],['obey.acq','cancelled:NOT_SENT'],['obey.run2','cancelled:NOT_SENT'],
    ['obey.fill','uncertain:PREVIOUS_OWNER_LOST'],['obey.q1','cancelled:NOT_SENT'],['obey.foreign','UNKNOWN_JOB'],['ghost','UNKNOWN_JOB'],
  ])
  const after=rows(db,'A',old.ids)
  for(const label of ['obey.done','report.unc'])expect(after[OLD.indexOf(label)]).toEqual(raw[OLD.indexOf(label)])
  expect(after[0]?.result).toBe((old.view.items[0] as {value:View}).value.result)
  expect(rows(db,'B',[old.foreign])).toEqual(rawB)
  // After recover(): batch equals the single forms in one turn, status and cancel alike; cancel and resubmit only read.
  for(const kind of ['status','cancel'] as const){
    const whole=batch(A,kind,all,OWNER),ones=all.map(id=>single(A,kind,id,OWNER))
    const reply=await whole
    expect(stable(reply.items)).toEqual(stable((await Promise.all(ones)).map((one,k)=>asItem(all[k]!,one))))
  }
  for(const label of OLD)expect(stable(resubmit(A,label))).toEqual(stable(A.status(old.id[label]!)))
  // The single form keeps its trace: the phases the killed process stored, none invented.
  const {trace}=await jobs(A,{kind:'status',id:old.id['ignore.cxl']!,trace:true},OWNER) as {trace:JobTrace}
  expect(trace.steps.map(step=>step.phase)).toEqual(['queued','running','first-output','cancelling','uncertain'])
  expect(trace.gap).toBeUndefined()
  await settle()
  expect(backend.log).toEqual([])
  expect(rows(db,'A',old.ids)).toEqual(after)
})

it("unverified conclusions hold their sessions across two restarts; the owner's acknowledgement frees one session, and only that one",async()=>{
  const file=journalFile()
  const old=await interrupted(file)
  const {db,backend,runner:A}=reopen(file)
  A.recover()
  const holds=()=>Object.fromEntries(Object.keys(HOLDS).map(session=>[session,old.labels.get(db.pendingReview('A',session)??'')??null]))
  expect(holds()).toEqual(HOLDS)
  // Nothing a connection can send concludes a held receipt or frees its session.
  const held=['obey.run','report.unc','ignore.cxl','obey.fill'].map(label=>old.id[label]!)
  const raw=rows(db,'A',held)
  for(const as of [OWNER,READER,desk('s-run')]){
    await batch(A,'status',held,as)
    if(as.canWrite)await batch(A,'cancel',held,as)
    await jobs(A,{kind:'list'},as)
    for(const id of held){
      if(as.desktop&&A.status(id).sessionId!==as.sessionId){
        await expect(jobs(A,{kind:'wait',id,timeoutMs:0},as)).rejects.toThrow('UNKNOWN_JOB')
        await expect(jobs(A,{kind:'events',id},as)).rejects.toThrow('UNKNOWN_JOB')
        continue
      }
      await jobs(A,{kind:'wait',id,timeoutMs:0},as)
      await jobs(A,{kind:'events',id},as)
    }
  }
  for(const label of ['obey.run','report.unc','ignore.cxl','obey.fill'])resubmit(A,label)
  expect(rows(db,'A',held)).toEqual(raw)
  expect(holds()).toEqual(HOLDS)
  // A new job on a held session ends before it is acquired; one the backend would place on a held session, before it is sent.
  const named=A.submit('new-run','obey.new-run','s-run'),unnamed=A.submit('new-auto','obey.new-auto')
  await settle()
  expect(A.status(named.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
  expect(A.status(unnamed.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
  expect(backend.log).toEqual(['acquire:*','release:auto-1'])
  // A session whose work never reached the model is free.
  const fresh=A.submit('new-q1','obey.new-q1','s-q1')
  await settle();backend.finish('obey.new-q1');await settle()
  expect(A.status(fresh.id).state).toBe('completed')
  // The owner acknowledges one receipt: that session alone is free again, and the receipt stays exactly as recorded.
  const unc=old.id['report.unc']!,receipt=rows(db,'A',[unc])
  A.acknowledge(unc)
  expect(rows(db,'A',[unc])).toEqual(receipt)
  expect(holds()).toEqual({...HOLDS,'s-unc':null})
  const reuse=A.submit('new-unc','obey.new-unc','s-unc'),still=A.submit('new-cxl','obey.new-cxl','s-cxl')
  await settle();backend.finish('obey.new-unc');await settle()
  expect(A.status(reuse.id).state).toBe('completed')
  expect(A.status(still.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
  // The acknowledged request itself is still only answered.
  expect(resubmit(A,'report.unc')).toMatchObject({id:unc,state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
  expect(backend.sent()).toEqual(['run:obey.new-q1','run:obey.new-unc'])
  const kept=await batch(A,'status',old.ids,OWNER)
  await A.stop();db.close()
  // Second restart, in a fresh process: the same receipts and holds, the acknowledgement kept; scope B concludes its own job.
  const next=await OwnerProcess.start(file,{scopes:['A','B']})
  await next.call('recover',{scope:'A'});await next.call('recover',{scope:'B'})
  expect(stable(await next.call('jobs',{scope:'A',as:'owner',command:{kind:'status',ids:old.ids}}))).toEqual(stable(kept))
  for(const [session,label] of Object.entries({...HOLDS,'s-unc':null})){
    expect(await next.call('review',{scope:'A',session})).toBe(label===null?null:old.id[label])
  }
  const blocked=await next.call<{id:string}>('submit',{scope:'A',requestId:'next-run',text:'obey.next-run',sessionId:'s-run'})
  const freed=await next.call<{id:string}>('submit',{scope:'A',requestId:'next-unc',text:'obey.next-unc',sessionId:'s-unc'})
  await next.call('settle');await next.call('finish',{scope:'A',label:'obey.next-unc'});await next.call('settle')
  old.labels.set(blocked.id,'next-run');old.labels.set(freed.id,'next-unc')
  const seen=await next.call<BatchReply<View>>('jobs',{scope:'A',as:'owner',command:{kind:'status',ids:[blocked.id,freed.id,old.foreign]}})
  expect(summary(seen,old.labels)).toEqual([['next-run','failed:SESSION_MUST_RECONCILE'],['next-unc','completed'],['obey.foreign','UNKNOWN_JOB']])
  const theirs=await next.call<BatchReply<View>>('jobs',{scope:'B',as:'owner',command:{kind:'status',ids:[old.foreign]}})
  expect(summary(theirs,old.labels)).toEqual([['obey.foreign','uncertain:PREVIOUS_OWNER_LOST']])
  expect((await next.call<string[]>('log',{scope:'A'})).filter(line=>line.startsWith('run:'))).toEqual(['run:obey.next-unc'])
  await next.kill()
})

it('retention keeps every unverified receipt answering its request; once acknowledged it can be retired, and only then does its request run again, once',async()=>{
  const file=journalFile()
  const old=await interrupted(file)
  const {db,backend,runner:A}=reopen(file)
  A.recover()
  // Retention retires the concluded receipts (one confirmed, three never sent) and none of the unverified ones.
  expect(db.prune(Date.now()+DAY,'A')).toBe(4)
  expect(summary(await batch(A,'status',old.ids,OWNER),old.labels)).toEqual([
    ['obey.done','UNKNOWN_JOB'],['obey.run','uncertain:PREVIOUS_OWNER_LOST'],['report.unc','uncertain:CANCEL_NOT_CONFIRMED'],
    ['ignore.cxl','uncertain:PREVIOUS_OWNER_LOST'],['obey.acq','UNKNOWN_JOB'],['obey.run2','UNKNOWN_JOB'],
    ['obey.fill','uncertain:PREVIOUS_OWNER_LOST'],['obey.q1','UNKNOWN_JOB'],
  ])
  // Each kept receipt still answers its own request, so a retry is not a second send.
  for(const label of ['obey.run','report.unc','ignore.cxl','obey.fill'])expect(resubmit(A,label).id).toBe(old.id[label])
  await settle()
  expect(backend.log).toEqual([])
  // Acknowledged, it is retired like any concluded receipt; only then does the same request run again, and only once.
  A.acknowledge(old.id['report.unc']!)
  expect(db.prune(Date.now()+DAY,'A')).toBe(1)
  const again=resubmit(A,'report.unc')
  expect(again.id).not.toBe(old.id['report.unc'])
  await settle();backend.finish('report.unc');await settle()
  expect(A.status(again.id).state).toBe('completed')
  expect(resubmit(A,'report.unc').id).toBe(again.id)
  expect(backend.sent()).toEqual(['run:report.unc'])
  // The others are held as before.
  expect(db.pendingReview('A','s-run')).toBe(old.id['obey.run'])
  expect(db.pendingReview('A','s-cxl')).toBe(old.id['ignore.cxl'])
  expect(db.pendingReview('A','auto-1')).toBe(old.id['obey.fill'])
})
