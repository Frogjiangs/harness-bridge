import {describe,it,expect,afterEach} from 'vitest'
import {Runner,type Backend} from '../src/runner.ts'
import {JobStore} from '../src/store.ts'
const opened:{store:JobStore;runner:Runner}[]=[]
function fixture(limit=2){
 const store=new JobStore(':memory:')
 let n=0,started=0,cancels=0
 const ends:Array<(reason:string)=>void>=[]
 const backend:Backend={
   async acquire(session){ return session??'s-'+(++n) },
   async run(id,text,signal,emit){
     started++;emit('answer',{characters:5});emit('thought',{secret:'hidden'})
     return new Promise(resolve=>{
       signal.addEventListener('abort',()=>{cancels++},{once:true})
       ends.push(stopReason=>resolve({stopReason,text:'done'}))
     })
   },
 }
 const runner=new Runner(store,'test',backend,{maxActive:limit,cancelMs:60,timeoutMs:4000})
 opened.push({runner,store})
 return {runner,store,ends,get runs(){return started},get cancels(){return cancels}}
}
afterEach(async()=>{for(const x of opened.splice(0)){await x.runner.stop();x.store.close()}})
describe('asynchronous dispatch',()=>{
 it('ACK precedes the answer; concurrent calls start and same id is not a second request',async()=>{
   const f=fixture()
   const a=f.runner.submit('r-1','work'),b=f.runner.submit('r-2','review')
   expect(f.runner.submit('r-1','work').id).toBe(a.id)
   expect(()=>f.runner.submit('r-1','changed')).toThrow()
   await new Promise(setImmediate)
   expect(f.runs).toBe(2)
   const mark=f.runner.events(a.id).at(-1)!.seq
   const next=f.runner.wait(a.id,mark,1000)
   f.ends[0]!('end_turn');f.ends[1]!('end_turn')
   expect((await next).job.state).toBe('completed')
   expect(f.runner.status(b.id).result).toBe('done')
   expect(JSON.stringify(f.runner.events(a.id))).not.toContain('hidden')
 })
 it('cancels only the named job; cancellation is not acknowledged until the backend stops',async()=>{
   const f=fixture(1)
   const a=f.runner.submit('r1','x'),b=f.runner.submit('r2','x')
   await new Promise(setImmediate)
   expect(f.runner.cancel(b.id).state).toBe('cancelled')
   expect(f.runner.cancel(a.id).state).toBe('cancelling')
   expect(f.cancels).toBe(1)
   f.ends[0]!('cancelled')
   await new Promise(setImmediate)
   expect(f.runner.status(a.id).state).toBe('cancelled')
   expect(f.runs).toBe(1)
 })
 it('never resends an ambiguous request when the worker dies',async()=>{
   const f=fixture()
   const a=f.runner.submit('r-1','private input')
   await new Promise(setImmediate)
   f.runner.interrupt('TRANSPORT_LOST')
   expect(f.runner.status(a.id).state).toBe('uncertain')
   expect(f.runner.submit('r-1','private input').id).toBe(a.id)
   expect(f.runs).toBe(1)
   expect(JSON.stringify(f.runner.events(a.id))).not.toContain('private input')
 })
})
