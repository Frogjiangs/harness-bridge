/**
 * Deterministic synthetic pressure for Runner + JobStore (see docs/pressure.md).
 * No sleeps, no network, no real backend: every backend outcome is a hand-controlled promise,
 * completion order comes from a fixed-seed PRNG, and the only timer that matters (cancel grace)
 * is driven by fake setTimeout. settle() drains microtasks with a real setImmediate.
 */
import {describe,it,expect,afterEach,vi} from 'vitest'
import {Runner,type Backend} from '../src/runner.ts'
import {JobStore} from '../src/store.ts'
import {publicAnswer} from '../src/safe-event.ts'
import {TERMINAL} from '../src/protocol.ts'

type End={stopReason:string;text:string}
type Deferred<T>={promise:Promise<T>;resolve:(v:T)=>void;reject:(e:unknown)=>void}
function deferred<T>():Deferred<T>{
 let resolve!:(v:T)=>void,reject!:(e:unknown)=>void
 const promise=new Promise<T>((a,b)=>{resolve=a;reject=b})
 return {promise,resolve,reject}
}
async function settle(){for(let i=0;i<4;i++)await new Promise<void>(r=>setImmediate(r))}
/** mulberry32: a fixed seed gives the same completion order on every run. */
function rng(seed:number){
 return()=>{seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}
}
const prompt=(i:number)=>`SECRET prompt #${i}: summarize the private notes of customer ${i}`
const answer=(i:number)=>`answer ${i}`
const indexOf=(text:string)=>Number(/#(\d+):/.exec(text)?.[1]??-1)
/** Anything from the prompt, the hidden reasoning or the raw deltas must never reach a public surface. */
const LEAK=/SECRET|private notes|customer \d|reasoning/

type Outcome='end_turn'|'cancelled'|'max_tokens'|'empty'|'throw'
type Call={index:number;session:string;signal:AbortSignal;emit:(type:string,data:unknown,progress?:boolean)=>void;
 end:Deferred<End>;open:boolean;abandoned:boolean}

const opened:Runner[]=[]
const stores=new Set<JobStore>()
afterEach(async()=>{
 vi.useRealTimers()
 for(const runner of opened.splice(0))await runner.stop()
 for(const store of stores)store.close()
 stores.clear()
})

function harness(o:{maxActive:number;maxQueued?:number;cancelMs?:number;scope?:string;store?:JobStore;pool?:string;gate?:boolean}){
 const store=o.store??new JobStore(':memory:')
 stores.add(store)
 const calls:Call[]=[],violations:string[]=[],gates:Deferred<void>[]=[]
 const busy=new Map<string,number>()
 let acquires=0,serial=0,peak=0
  /** A timed-out run still counts until the backend actually stops. */
  const inflight=()=>calls.filter(c=>c.open)
 const backend:Backend={
  async acquire(session){
   acquires++
   if(o.gate){const g=deferred<void>();gates.push(g);await g.promise}
   return session??o.pool??`s-${++serial}`
  },
  run(session,text,signal,emit){
   const index=indexOf(text)
   if((busy.get(session)??0)>0)violations.push(`session ${session} overlapped`)
   busy.set(session,(busy.get(session)??0)+1)
   const call:Call={index,session,signal,emit,end:deferred<End>(),open:true,abandoned:false}
   calls.push(call)
   const now=inflight().length
   if(now>o.maxActive)violations.push(`in-flight ${now}>${o.maxActive}`)
   peak=Math.max(peak,now)
   // Progress: only metadata may survive; content fields and private event types must be dropped.
   emit('text',{characters:text.length,text,delta:`SECRET delta ${index}`})
   emit('status',{status:'working',count:index,prompt:text})
   emit('thought',{reasoning:`SECRET reasoning ${index}`})
   return call.end.promise
  },
 }
 const runner=new Runner(store,o.scope??'pressure',backend,
  {maxActive:o.maxActive,maxQueued:o.maxQueued??128,cancelMs:o.cancelMs??50,timeoutMs:600000})
 opened.push(runner)
 function finish(c:Call,how:Outcome){
  if(!c.open)throw Error('finished twice')
  c.open=false
  busy.set(c.session,busy.get(c.session)!-1)
  if(how==='throw')c.end.reject(Error('TRANSPORT_RESET'))
  else c.end.resolve({stopReason:how==='empty'?'end_turn':how,text:how==='empty'?'  ':answer(c.index)})
 }
 async function drain(how:Outcome='end_turn'){
  for(;;){await settle();const live=inflight();if(!live.length)return;for(const c of live)finish(c,how)}
 }
 return {runner,store,calls,gates,violations,finish,inflight,drain,get acquires(){return acquires},get peak(){return peak}}
}
function publicSurfaces(r:Runner,ids:Iterable<string>){
 const out:unknown[]=[r.list(500)]
 for(const id of ids)out.push(r.status(id),r.events(id,0,1000))
 return JSON.stringify(out)
}

describe('capacity matrix: independent submissions',()=>{
 it('only capacities 1..10000 are accepted',()=>{
  const store=new JobStore(':memory:');stores.add(store)
  const backend:Backend={acquire:async()=>'x',run:async()=>({stopReason:'end_turn',text:'x'})}
  for(const bad of [0,10_001,2.5,-1])expect(()=>new Runner(store,'cap',backend,{maxActive:bad})).toThrow('INVALID_CAPACITY')
  expect(()=>new Runner(store,'cap',backend,{maxActive:10_000})).not.toThrow()
 })
 const outcome=(i:number):Outcome=>i%10===3?'throw':i%10===6?'max_tokens':i%10===8?'empty':'end_turn'
 for(const maxActive of [1,4,16,35])for(const total of [50,100]){
  it(`maxActive=${maxActive} × ${total}: one acceptance per requestId, capacity held, every job verifiably terminal`,async()=>{
   const h=harness({maxActive})
   const random=rng(maxActive*1009+total)
   const ids:string[]=[]
   for(let i=0;i<total;i++){
    const first=h.runner.submit(`req-${i}`,prompt(i))
    expect(first.state).toBe('queued')
    expect(h.runner.submit(`req-${i}`,prompt(i)).id).toBe(first.id)
    ids.push(first.id)
   }
   expect(new Set(ids).size).toBe(total)
   expect(()=>h.runner.submit('req-0',prompt(0)+' changed')).toThrow()
   let finished=0
   for(;;){
    await settle()
    const live=h.inflight()
    expect(live.length).toBe(Math.min(maxActive,total-finished))
    if(!live.length)break
    for(const c of live){
     expect(h.runner.status(ids[c.index]!).state).toBe('running')
     expect(h.runner.submit(`req-${c.index}`,prompt(c.index)).id).toBe(ids[c.index])
    }
    const batch=live.filter(()=>random()<0.5)
    for(const c of batch.length?batch:[live.at(-1)!]){h.finish(c,outcome(c.index));finished++}
   }
   expect(h.violations).toEqual([])
   expect(h.peak).toBe(Math.min(maxActive,total))
   expect(h.calls.length).toBe(total)
   expect(h.acquires).toBe(total)
   expect(new Set(h.calls.map(c=>c.index)).size).toBe(total)
   for(let i=0;i<total;i++){
    const s=h.runner.status(ids[i]!)
    expect(TERMINAL.has(s.state)).toBe(true)
    const o=outcome(i)
    if(o==='end_turn')expect(s).toMatchObject({state:'completed',result:publicAnswer(answer(i))})
    else if(o==='max_tokens'){
     expect(s).toMatchObject({state:'completed',truncated:true,truncatedReason:'max_tokens'})
     expect(s.result).toContain(publicAnswer(answer(i)))
    }else{
     expect(s).toMatchObject({state:'uncertain',error:o==='throw'?'TRANSPORT_RESET':'NO_CONFIRMED_ANSWER'})
     expect(s.result??undefined).toBeUndefined()
    }
    expect((await h.runner.wait(ids[i]!,0,1000)).job.state).toBe(s.state)
   }
   for(let i=0;i<total;i++)expect(h.runner.submit(`req-${i}`,prompt(i)).id).toBe(ids[i])
   await settle()
   expect(h.calls.length).toBe(total)
   const events=h.runner.events(ids[0]!,0,1000)
   expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({type:'text',data:{characters:prompt(0).length}}),
    expect.objectContaining({type:'status',data:{status:'working',count:0}})]))
   expect(events.some(e=>/thought|reason/.test(e.type))).toBe(false)
   expect(publicSurfaces(h.runner,ids)).not.toMatch(LEAK)
  })
 }
 it('a burst beyond maxQueued rejects overflow with QUEUE_FULL without persisting, and allows retry after drain',async()=>{
  const h=harness({maxActive:4,maxQueued:16})
  const first=Array.from({length:16},(_,i)=>h.runner.submit(`req-${i}`,prompt(i)))
  expect(first.every(s=>s.state==='queued')).toBe(true)
  for(let i=16;i<50;i++){
   expect(()=>h.runner.submit(`req-${i}`,prompt(i))).toThrow('QUEUE_FULL')
   expect(h.runner.hasRequest(`req-${i}`)).toBe(false)
  }
  await h.drain()
  expect(h.calls.length).toBe(16)
  // After drain, previously rejected requestIds can be submitted and complete cleanly.
  const retried=h.runner.submit('req-16',prompt(16))
  expect(retried.state).toBe('queued')
  await h.drain()
  expect(h.runner.status(retried.id).state).toBe('completed')
  expect(h.calls.length).toBe(17)
  expect(h.violations).toEqual([])
 })
})

describe('session exclusivity under load',()=>{
 it('100 submissions over 5 named sessions at maxActive=35: one run per session at a time, FIFO per session',async()=>{
  const h=harness({maxActive:35})
  const sessions=['sess-a','sess-b','sess-c','sess-d','sess-e']
  const ids=Array.from({length:100},(_,i)=>h.runner.submit(`req-${i}`,prompt(i),sessions[i%5]).id)
  const done=new Map(sessions.map(s=>[s,0]))
  const random=rng(5)
  for(;;){
   await settle()
   const live=h.inflight()
   expect(live.length).toBe(sessions.filter(s=>done.get(s)!<20).length)
   if(!live.length)break
   for(const c of live)expect(c.index).toBe(sessions.indexOf(c.session)+5*done.get(c.session)!)
   const batch=live.filter(()=>random()<0.5)
   for(const c of batch.length?batch:[live[0]!]){h.finish(c,'end_turn');done.set(c.session,done.get(c.session)!+1)}
  }
  expect(h.violations).toEqual([])
  for(const [k,s] of sessions.entries())
   expect(h.calls.filter(c=>c.session===s).map(c=>c.index)).toEqual(Array.from({length:20},(_,j)=>k+5*j))
  for(const [i,id] of ids.entries())expect(h.runner.status(id)).toMatchObject({state:'completed',sessionId:sessions[i%5]})
 })
 it('a backend-chosen session already in use is never run twice: later jobs fail SESSION_BUSY unsent',async()=>{
  const h=harness({maxActive:35,pool:'pool-1'})
  const ids=Array.from({length:50},(_,i)=>h.runner.submit(`req-${i}`,prompt(i)).id)
  await settle()
  expect(h.calls.map(c=>c.index)).toEqual([0])
  expect(h.acquires).toBe(50)
  for(const id of ids.slice(1))expect(h.runner.status(id)).toMatchObject({state:'failed',error:'SESSION_BUSY'})
  h.finish(h.calls[0]!,'end_turn');await settle()
  expect(h.runner.status(ids[0]!).state).toBe('completed')
  expect(h.violations).toEqual([])
 })
})

describe('cancellation scope under load',()=>{
 it('cancels exactly the named jobs among 50; unconfirmed cancel ends uncertain; other scopes cannot touch them',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
  const h=harness({maxActive:4,cancelMs:50})
  const ids=Array.from({length:50},(_,i)=>h.runner.submit(`req-${i}`,prompt(i)).id)
  await settle()
  expect(h.inflight().map(c=>c.index)).toEqual([0,1,2,3])
  const queuedTargets=[5,10,15,20,25,30,35,40,45]
  expect(h.runner.cancel(ids[0]!).state).toBe('cancelling')
  expect(h.runner.cancel(ids[2]!).state).toBe('cancelling')
  for(const i of queuedTargets)expect(h.runner.cancel(ids[i]!).state).toBe('cancelled')
  expect(h.runner.cancel(ids[0]!).state).toBe('cancelling')
  expect(h.runner.cancel(ids[5]!).state).toBe('cancelled')
  expect(h.calls.filter(c=>c.signal.aborted).map(c=>c.index)).toEqual([0,2])
  for(let i=0;i<50;i++)if(![0,2,...queuedTargets].includes(i))
   expect(h.runner.status(ids[i]!).state).toBe(i<4?'running':'queued')
  await settle()
  expect(h.calls.length).toBe(4)
  const other=harness({maxActive:1,store:h.store,scope:'other-scope'})
  expect(()=>other.runner.cancel(ids[1]!)).toThrow('UNKNOWN_JOB')
  expect(()=>other.runner.status(ids[1]!)).toThrow('UNKNOWN_JOB')
  expect(()=>h.runner.cancel('no-such-job')).toThrow('UNKNOWN_JOB')
  expect(h.runner.status(ids[1]!).state).toBe('running')
  expect(h.calls[1]!.signal.aborted).toBe(false)
  h.finish(h.calls[0]!,'cancelled')
  await settle()
  expect(h.runner.status(ids[0]!).state).toBe('cancelled')
  expect(h.inflight().map(c=>c.index)).toEqual([1,2,3,4])
  vi.advanceTimersByTime(50)
  await settle()
  expect(h.runner.status(ids[2]!)).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
  expect(h.inflight().map(c=>c.index)).toEqual([1,2,3,4])
  const before=h.runner.events(ids[2]!,0,1000).length
  h.calls[2]!.emit('text',{characters:1})
  h.finish(h.calls[2]!,'end_turn')
  await settle()
  expect(h.inflight().map(c=>c.index)).toEqual([1,3,4,6])
  expect(h.runner.status(ids[2]!)).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
  expect(h.runner.status(ids[2]!).result??undefined).toBeUndefined()
  expect(h.runner.events(ids[2]!,0,1000).length).toBe(before)
  await h.drain()
  const ran=new Set(h.calls.map(c=>c.index))
  for(const i of queuedTargets)expect(ran.has(i)).toBe(false)
  const final=ids.map(id=>h.runner.status(id).state)
  expect(final.filter(s=>s==='cancelled').length).toBe(1+queuedTargets.length)
  expect(final.filter(s=>s==='uncertain').length).toBe(1)
  expect(final.filter(s=>s==='completed').length).toBe(50-2-queuedTargets.length)
  expect(h.violations).toEqual([])
 })
 it('cancel before send never reaches backend.run, even when acquisition completes later',async()=>{
  const h=harness({maxActive:35,gate:true})
  const ids=Array.from({length:50},(_,i)=>h.runner.submit(`req-${i}`,prompt(i)).id)
  await settle()
  expect(h.gates.length).toBe(35)
  for(const [i,id] of ids.entries())if(i%2)expect(h.runner.cancel(id).state).toBe('cancelled')
  await settle()
  expect(h.gates.length).toBe(42)
  for(const g of h.gates)g.resolve()
  await settle()
  expect(h.calls.map(c=>c.index).sort((a,b)=>a-b)).toEqual(Array.from({length:25},(_,k)=>2*k))
  await h.drain()
  for(const [i,id] of ids.entries())expect(h.runner.status(id).state).toBe(i%2?'cancelled':'completed')
  expect(h.violations).toEqual([])
 })
})

describe('disconnect, owner loss and replay',()=>{
 it('after a transport loss, replaying all 100 requestIds resends nothing and late output is ignored',async()=>{
  const h=harness({maxActive:8})
  const ids=Array.from({length:100},(_,i)=>h.runner.submit(`req-${i}`,prompt(i)).id)
  await settle()
  for(const c of h.inflight().slice(0,3))h.finish(c,'end_turn')
  await settle()
  expect(h.calls.length).toBe(11)
  const severed=h.inflight()
  expect(severed.map(c=>c.index)).toEqual([3,4,5,6,7,8,9,10])
  h.runner.interrupt('TRANSPORT_LOST')
  await settle()
  for(const c of severed)expect(c.signal.aborted).toBe(true)
  const states=ids.map(id=>h.runner.status(id))
  for(let i=0;i<100;i++){
   if(i<3)expect(states[i]!.state).toBe('completed')
   else if(i<11)expect(states[i]).toMatchObject({state:'uncertain',error:'TRANSPORT_LOST'})
   else expect(states[i]).toMatchObject({state:'cancelled',error:'NOT_SENT'})
  }
  const eventsBefore=ids.map(id=>h.runner.events(id,0,1000).length)
  for(let round=0;round<2;round++)for(let i=0;i<100;i++)
   expect(h.runner.submit(`req-${i}`,prompt(i))).toMatchObject({id:ids[i],state:states[i]!.state})
  await settle()
  expect(h.calls.length).toBe(11)
  expect(h.acquires).toBe(11)
  for(const c of severed){c.emit('text',{characters:9});h.finish(c,'end_turn')}
  await settle()
  for(let i=0;i<100;i++){
   expect(h.runner.status(ids[i]!).state).toBe(states[i]!.state)
   expect(h.runner.events(ids[i]!,0,1000).length).toBe(eventsBefore[i])
  }
  expect(()=>h.runner.submit('req-5',prompt(5)+' edited')).toThrow()
  const retry=h.runner.submit('req-5-retry',prompt(5))
  expect(retry.id).not.toBe(ids[5])
  await settle()
  expect(h.calls.length).toBe(12)
  expect(publicSurfaces(h.runner,[...ids,retry.id])).not.toMatch(LEAK)
  expect(h.violations).toEqual([])
 })
 it('a new owner marks every sent unfinished job uncertain and every unsent one NOT_SENT, keeps finished ones, and never re-dispatches replays',async()=>{
  const store=new JobStore(':memory:')
  const a=harness({maxActive:4,store,scope:'owner'})
  const sessions=['sess-a','sess-b','sess-c']
  const ids=Array.from({length:50},(_,i)=>a.runner.submit(`req-${i}`,prompt(i),i<30?sessions[i%3]:undefined).id)
  await settle()
  expect(a.inflight().map(c=>c.index)).toEqual([0,1,2,30])
  a.finish(a.calls[0]!,'end_turn');a.finish(a.calls[3]!,'end_turn')
  await settle()
  expect(a.inflight().map(c=>c.index)).toEqual([1,2,3,31])
  const sent=new Set([1,2,3,31])
  const b=harness({maxActive:4,store,scope:'owner'})
  b.runner.recover()
  for(const [i,id] of ids.entries()){
   if(i===0||i===30)expect(b.runner.status(id).state).toBe('completed')
   else if(sent.has(i))expect(b.runner.status(id)).toMatchObject({state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
   // Still queued in the journal: the running CAS precedes every send, so it never reached the model.
   else expect(b.runner.status(id)).toMatchObject({state:'cancelled',error:'NOT_SENT'})
  }
  for(let i=0;i<50;i++)expect(b.runner.submit(`req-${i}`,prompt(i),i<30?sessions[i%3]:undefined).id).toBe(ids[i])
  await settle()
  expect(b.acquires).toBe(0)
  for(const s of sessions){
   const probe=b.runner.submit(`probe-${s}`,prompt(900),s)
   await settle()
   expect(b.runner.status(probe.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
  }
  expect(b.acquires).toBe(0)
  for(const c of a.inflight())a.finish(c,'end_turn')
  await settle()
  for(const [i,id] of ids.entries())if(i!==0&&i!==30)expect(b.runner.status(id).state).toBe(sent.has(i)?'uncertain':'cancelled')
  // The old owner, still alive, lost every CAS: none of its queued jobs reached the model.
  expect(a.calls.map(c=>c.index).sort((x,y)=>x-y)).toEqual([0,1,2,3,30,31])
  const fresh=b.runner.submit('fresh-1',prompt(901))
  await settle()
  expect(b.calls.map(c=>c.index)).toEqual([901])
  expect(b.runner.status(fresh.id).state).toBe('running')
  expect(publicSurfaces(b.runner,ids)).not.toMatch(LEAK)
 })
 it('recovery reaches every unfinished job even when 100 newer jobs exist in the scope (boundary)',async()=>{
  const store=new JobStore(':memory:')
  const a=harness({maxActive:2,store,scope:'owner'})
  const oldest=a.runner.submit('long-first',prompt(1000),'sess-long-a')
  await settle()
  for(let i=0;i<100;i++)a.runner.submit(`req-${i}`,prompt(i))
  for(;;){
   await settle()
   const live=a.inflight().filter(c=>c.index!==1000)
   if(!live.length)break
   for(const c of live)a.finish(c,'end_turn')
  }
  const newest=a.runner.submit('long-last',prompt(2000),'sess-long-b')
  await settle()
  expect(a.runner.status(oldest.id).state).toBe('running')
  expect(a.runner.status(newest.id).state).toBe('running')
  const b=harness({maxActive:2,store,scope:'owner'})
  b.runner.recover()
  expect(b.runner.status(newest.id)).toMatchObject({state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
  expect(b.runner.status(oldest.id)).toMatchObject({state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
  const probe=b.runner.submit('probe-long-a',prompt(3000),'sess-long-a')
  await settle()
  expect(b.runner.status(probe.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
  expect(b.acquires).toBe(0)
 })
})
