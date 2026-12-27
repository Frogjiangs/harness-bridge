/**
 * R6 · B03 · Batch status and cancel over a real SQLite journal: two scopes' runners on one file, hand-driven
 * turns. The mix: confirmed, running, cancel requested, cancel unconfirmed (its turn still going), acquiring,
 * queued for capacity, queued behind its own session, another scope's running job, an id that never existed.
 * Each id is answered on its own; a batch equals the single forms issued in the same turn, side effects
 * included, and nothing a batch cancelled is dispatched afterwards.
 */
import {randomUUID} from 'node:crypto'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import type {BatchReply} from '../../../src/protocol.ts'
import type {Runner} from '../../../src/runner.ts'
import type {JobStore} from '../../../src/store.ts'
import {ManualBackend,OWNER,READER,asItem,batch,desk,relabel,settle,single,stable,summary,type View} from './manual.ts'
import {cleanup,journalFile,openJournal,rows,startRunner} from './kit.ts'

const CANCEL_MS=1000
/** Each A label's named session: `obey.q2` waits behind `obey.run` on s-b, `obey.q1` for a free slot. */
const SESSION:Readonly<Record<string,string>>={
  'obey.done':'s-a','obey.run':'s-b','ignore.cxl':'s-c','ignore.unc':'s-d','obey.mine':'s-a',
  'obey.acq':'s-slow','obey.q1':'s-e','obey.q2':'s-b',
}
const OWN=Object.keys(SESSION)
/** Interleaved on purpose: refusals between successes, the acquiring job before the queued one its slot could go to. */
const ORDER=['obey.q2','ghost','obey.done','ignore.unc','obey.foreign','ignore.cxl','obey.acq','obey.run','obey.q1','obey.mine']
type World={db:JobStore;a:ManualBackend;b:ManualBackend;A:Runner;B:Runner;id:Record<string,string>;labels:Map<string,string>}

beforeEach(()=>{vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})})
afterEach(async()=>{await cleanup();vi.useRealTimers()})

/** n identical worlds, each on its own journal file, built in lockstep on one fake clock. */
async function worlds(n:number):Promise<World[]>{
  const all=Array.from({length:n},():World=>{
    const db=openJournal(journalFile()),a=new ManualBackend(['s-slow']),b=new ManualBackend()
    return {db,a,b,A:startRunner(db,'A',a,{maxActive:5,cancelMs:CANCEL_MS}),B:startRunner(db,'B',b),id:{},labels:new Map()}
  })
  const name=(w:World,label:string,id:string)=>{w.id[label]=id;w.labels.set(id,label)}
  const put=(w:World,label:string)=>name(w,label,w.A.submit(`rq-${label}`,label,SESSION[label]).id)
  for(const w of all)put(w,'obey.done')
  await settle()
  for(const w of all){w.a.output('obey.done');w.a.finish('obey.done')}
  await settle()
  for(const w of all)for(const label of OWN.slice(1))put(w,label)
  await settle()
  // Cancel requested and never confirmed: the receipt turns uncertain while the turn keeps its slot and session.
  for(const w of all)w.A.cancel(w.id['ignore.unc']!)
  vi.advanceTimersByTime(CANCEL_MS)
  await settle()
  // Cancel requested, confirmation still awaited.
  for(const w of all)w.A.cancel(w.id['ignore.cxl']!)
  for(const w of all){name(w,'obey.foreign',w.B.submit('rq-foreign','obey.foreign','s-b').id);name(w,'ghost',randomUUID())}
  await settle()
  for(const w of all){
    expect(Object.fromEntries([...OWN.map(label=>[label,w.A.status(w.id[label]!).state]),['obey.foreign',w.B.status(w.id['obey.foreign']!).state]])).toEqual({
      'obey.done':'completed','obey.run':'running','ignore.cxl':'cancelling','ignore.unc':'uncertain','obey.mine':'running',
      'obey.acq':'queued','obey.q1':'queued','obey.q2':'queued','obey.foreign':'running',
    })
  }
  return all
}
const ids=(w:World,labels:readonly string[]=ORDER)=>labels.map(label=>w.id[label]!)
/** Every row of the world, both scopes. */
const journal=(w:World)=>[...rows(w.db,'A',ids(w,OWN)),...rows(w.db,'B',[w.id['obey.foreign']!])]
const entry=(reply:BatchReply<View>,id:string)=>reply.items.find(item=>item.id===id)

it('batch status answers each id on its own and in order, equal to the single form, for owner, read-only and desktop connections',async()=>{
  const [w]=await worlds(1) as [World]
  const list=ids(w),before=journal(w),calls=[...w.a.log,...w.b.log]
  const seen=new Map<string,BatchReply<View>>()
  for(const [name,as] of [['owner',OWNER],['reader',READER],['desk',desk('s-a')]] as const){
    // One synchronous turn: nothing of the runner runs between the batch and the singles.
    const whole=batch(w.A,'status',list,as),ones=list.map(id=>single(w.A,'status',id,as))
    const reply=await whole
    expect(reply.items.map(item=>item.id)).toEqual(list)
    expect(stable(reply.items)).toEqual(stable((await Promise.all(ones)).map((one,k)=>asItem(list[k]!,one))))
    seen.set(name,reply)
  }
  const owner=seen.get('owner')!,reader=seen.get('reader')!,paired=seen.get('desk')!
  expect(summary(owner,w.labels)).toEqual([
    ['obey.q2','queued'],['ghost','UNKNOWN_JOB'],['obey.done','completed'],['ignore.unc','uncertain:CANCEL_NOT_CONFIRMED'],
    ['obey.foreign','UNKNOWN_JOB'],['ignore.cxl','cancelling'],['obey.acq','queued'],['obey.run','running'],['obey.q1','queued'],['obey.mine','running'],
  ])
  // Read-only: the same entries, never an answer.
  const done=w.id['obey.done']!
  expect(entry(owner,done)).toMatchObject({ok:true,value:{result:expect.stringContaining('answer')}})
  const {result:_answer,...withheld}=(entry(owner,done) as {value:View}).value
  expect(withheld).toMatchObject({requestId:expect.stringMatching(/^rq-/)})
  // 0.2.16: a read-only connection does not get the request id either.
  expect(stable(entry(reader,done))).toEqual(stable({id:done,ok:true,value:{...withheld,requestId:null}}))
  expect(JSON.stringify(reader)).not.toContain('"result"')
  // Desktop pairing bound to s-a: other sessions' recorded jobs, the other scope's job and a missing id are indistinguishable.
  for(const label of ['obey.run','ignore.cxl','ignore.unc','obey.foreign','ghost']){
    expect(entry(paired,w.id[label]!)).toEqual({id:w.id[label],ok:false,error:'UNKNOWN_JOB'})
  }
  for(const label of ['obey.done','obey.mine'])expect(entry(paired,w.id[label]!)).toMatchObject({ok:true,value:{sessionId:'s-a'}})
  // Reading moved nothing.
  expect(journal(w)).toEqual(before)
  expect([...w.a.log,...w.b.log]).toEqual(calls)
})

it('batch cancel equals the single forms issued in one turn on a twin journal: partial success, nothing it cancelled dispatched, the other scope untouched',async()=>{
  const [x,y]=await worlds(2) as [World,World]
  // Refused without effect first: read-only as a whole; a desktop pairing of a session that owns none of them, entry by entry.
  const before=journal(x),calls=[...x.a.log]
  await expect(batch(x.A,'cancel',ids(x),READER)).rejects.toThrow('READ_ONLY')
  const recorded=ids(x,['obey.done','obey.run','ignore.cxl','ignore.unc','obey.mine','obey.foreign','ghost'])
  expect((await batch(x.A,'cancel',recorded,desk('s-z'))).items).toEqual(recorded.map(id=>({id,ok:false,error:'UNKNOWN_JOB'})))
  expect(journal(x)).toEqual(before)
  expect(x.a.log).toEqual(calls)
  // Halfway through ignore.cxl's confirmation window, the batch in x; the same cancels one by one in y, in one synchronous turn.
  vi.advanceTimersByTime(CANCEL_MS/2)
  const whole=batch(x.A,'cancel',ids(x),OWNER),ones=ids(y).map(id=>single(y.A,'cancel',id,OWNER))
  const reply=await whole,each=(await Promise.all(ones)).map((one,k)=>asItem(ids(y)[k]!,one))
  expect(relabel(reply.items,x.labels)).toEqual(relabel(each,y.labels))
  expect(summary(reply,x.labels)).toEqual([
    ['obey.q2','cancelled:NOT_SENT'],['ghost','UNKNOWN_JOB'],['obey.done','completed'],['ignore.unc','uncertain:CANCEL_NOT_CONFIRMED'],
    ['obey.foreign','UNKNOWN_JOB'],['ignore.cxl','cancelling'],['obey.acq','cancelled:NOT_SENT'],['obey.run','cancelling'],['obey.q1','cancelled:NOT_SENT'],['obey.mine','cancelling'],
  ])
  // Everything after it agrees too, step by step: confirmations, the slow acquisition, the cancel timer, the late turns.
  const agree=()=>{
    expect(relabel(journal(x),x.labels)).toEqual(relabel(journal(y),y.labels))
    expect(x.a.log).toEqual(y.a.log)
  }
  await settle();agree()
  for(const w of [x,y])w.a.grant('s-slow')
  await settle();agree()
  // The window the first cancel opened closes on time: asking again never postpones an unconfirmed verdict.
  vi.advanceTimersByTime(CANCEL_MS/2)
  await settle();agree()
  expect(x.A.status(x.id['ignore.cxl']!)).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
  for(const w of [x,y]){w.a.finish('ignore.unc');w.a.finish('ignore.cxl')}
  await settle();agree()
  expect(summary(await batch(x.A,'status',ids(x),OWNER),x.labels)).toEqual([
    ['obey.q2','cancelled:NOT_SENT'],['ghost','UNKNOWN_JOB'],['obey.done','completed'],['ignore.unc','uncertain:CANCEL_NOT_CONFIRMED'],
    ['obey.foreign','UNKNOWN_JOB'],['ignore.cxl','uncertain:CANCEL_NOT_CONFIRMED'],['obey.acq','cancelled:NOT_SENT'],['obey.run','cancelled'],
    ['obey.q1','cancelled:NOT_SENT'],['obey.mine','cancelled'],
  ])
  // Nothing the batch cancelled reached the backend, and no cancel already requested was asked again.
  for(const call of ['run:obey.q1','run:obey.q2','run:obey.acq','acquire:s-e'])expect(x.a.count(call)).toBe(0)
  for(const call of ['abort:ignore.cxl','abort:ignore.unc','abort:obey.run','abort:obey.mine'])expect(x.a.count(call)).toBe(1)
  // The other scope's job on the same file was never touched.
  expect(x.B.status(x.id['obey.foreign']!).state).toBe('running')
  expect(x.b.aborted('obey.foreign')).toBe(false)
})

it("a desktop pairing's batch cancel acts on its bound session's jobs only; every other entry is UNKNOWN_JOB and moves nothing",async()=>{
  const [w]=await worlds(1) as [World]
  const list=ids(w,['obey.run','obey.mine','ghost','ignore.unc','obey.done','obey.foreign','ignore.cxl'])
  const untouched=ids(w,['obey.run','ignore.unc','ignore.cxl','obey.done'])
  const before=rows(w.db,'A',untouched),beforeB=rows(w.db,'B',[w.id['obey.foreign']!])
  const reply=await batch(w.A,'cancel',list,desk('s-a'))
  expect(summary(reply,w.labels)).toEqual([
    ['obey.run','UNKNOWN_JOB'],['obey.mine','cancelling'],['ghost','UNKNOWN_JOB'],['ignore.unc','UNKNOWN_JOB'],
    ['obey.done','completed'],['obey.foreign','UNKNOWN_JOB'],['ignore.cxl','UNKNOWN_JOB'],
  ])
  for(const item of reply.items.filter(item=>!item.ok))expect(item).toEqual({id:item.id,ok:false,error:'UNKNOWN_JOB'})
  await settle()
  expect(w.A.status(w.id['obey.mine']!).state).toBe('cancelled')
  expect(rows(w.db,'A',untouched)).toEqual(before)
  expect(rows(w.db,'B',[w.id['obey.foreign']!])).toEqual(beforeB)
  expect(w.a.count('abort:obey.run')).toBe(0)
  expect(w.a.count('abort:ignore.cxl')).toBe(1)
  // The single form refuses the same ids the same way.
  for(const id of ids(w,['obey.run','ignore.unc','ignore.cxl','obey.foreign','ghost'])){
    expect(await single(w.A,'cancel',id,desk('s-a'))).toMatchObject({ok:false,error:'UNKNOWN_JOB'})
  }
})
