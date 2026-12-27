import {it, expect, vi, afterEach} from 'vitest'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {Runner,type Backend} from '../src/runner.ts'
import {Independent} from '../src/independent.ts'
import {JobStore} from '../src/store.ts'
import {createBroker} from '../src/broker.ts'
const tick=()=>new Promise<void>(res=>setImmediate(res))
const dirs:string[]=[]
function paths(){
 const dir=mkdtempSync(join(tmpdir(),'hb-stop-'));dirs.push(dir)
 const root=join(dir,'work'),state=join(dir,'state')
 mkdirSync(root);mkdirSync(state)
 return {dir,root,state}
}
afterEach(()=>{
 vi.useRealTimers()
 for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true,maxRetries:3})
})
const ok={stopReason:'end_turn',text:'done'}
it('does not free capacity on cancel timeout or let an owner accept a still-live job',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
 const db=new JobStore(':memory:')
 const old=Promise.withResolvers<typeof ok>()
 let calls=0
 const runner=new Runner(db,'scope',{async acquire(id){return id!},run:async()=>++calls===1?old.promise:ok},
   {maxActive:1,cancelMs:15})
 try{
   const r=runner.submit('first','work','one')
   const later=runner.submit('second','other','two')
   await tick()
   runner.cancel(r.id)
   vi.advanceTimersByTime(30)
   await tick()
   expect(runner.status(r.id)).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
   expect(runner.status(later.id).state).toBe('queued')
   expect(()=>runner.acknowledge(r.id)).toThrow('REVIEW_NOT_READY')
   expect(calls).toBe(1)
   old.resolve(ok)
   await tick()
   expect(runner.status(r.id).state).toBe('uncertain')
   expect(runner.status(later.id).state).toBe('completed')
 }finally{await runner.stop();db.close()}
})
it('keeps a hold across owner shutdown and disk reopen; reviewing never replays or alters the old receipt',async()=>{
 const file=join(paths().state,'tasks.sqlite')
 const run=vi.fn<Backend['run']>(async()=>ok)
 run.mockImplementationOnce(async()=>new Promise(()=>{}))
 const backend={acquire:async()=> 'same',run}
 let db=new JobStore(file),r=new Runner(db,'A',backend)
 const old=r.submit('old','input','same')
 await tick();await r.stop();db.close()
 db=new JobStore(file);r=new Runner(db,'A',backend);r.recover()
 try{
   const blocked=r.submit('new','different','same')
   await tick()
   expect(r.status(blocked.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
   expect(db.pendingReview('A','same')).toBe(old.id)
   expect(db.pendingReview('B','same')).toBeUndefined()
   expect(db.acknowledge('B',old.id)).toBe(false)
   r.acknowledge(old.id)
   expect(r.submit('old','input','same')).toMatchObject({id:old.id,state:'uncertain'})
   expect(run).toHaveBeenCalledTimes(1)
   const next=r.submit('other','after review','same');await tick()
   expect(r.status(next.id).state).toBe('completed')
   expect(run).toHaveBeenCalledTimes(2)
 }finally{await r.stop();db.close()}
})
it('an append failure after the running CAS terminates before sending; explicit refusals do not lock the session',async()=>{
 const db=new JobStore(':memory:')
 const run=vi.fn<Backend['run']>(async()=>ok)
 run.mockResolvedValueOnce({stopReason:'refusal',text:'no'}).mockResolvedValueOnce({stopReason:'error',text:'partial'})
 const r=new Runner(db,'scope',{acquire:async()=>'same',run})
 try{
   vi.spyOn(db,'append').mockImplementationOnce(()=>{throw Error('WRITE_FAILED')})
   for(const [key,outcome] of [['one','WRITE_FAILED'],['two','TURN_REFUSED'],['three','TURN_FAILED']] as const){
     const job=r.submit(key,'test','same');await tick()
     expect(r.status(job.id)).toMatchObject({state:'failed',error:outcome})
   }
   const last=r.submit('four','work','same');await tick()
   expect(r.status(last.id).state).toBe('completed')
   expect(run).toHaveBeenCalledTimes(3)
 }finally{await r.stop();db.close()}
})
it('distinguishes the execution deadline from a user cancellation',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
 const db=new JobStore(':memory:')
 const r=new Runner(db,'scope',{acquire:async()=>'sid',run:async(_id,_text,signal)=>
   new Promise(resolve=>signal.addEventListener('abort',()=>resolve({stopReason:'cancelled',text:''})))},{timeoutMs:20})
 try{
   const task=r.submit('one','work');await tick()
   vi.advanceTimersByTime(21);await tick()
   expect(r.status(task.id)).toMatchObject({state:'cancelled',error:'TIMEOUT'})
 }finally{await r.stop();db.close()}
})
it('refuses nested workspace and state roots in both directions, and a second writer',async()=>{
 const {dir,state,root}=paths()
 expect(()=>createBroker({root,state:join(root,'private')})).toThrow('SEPARATE_STATE_REQUIRED')
 expect(()=>createBroker({root,state:dir})).toThrow('SEPARATE_STATE_REQUIRED')
 const a=createBroker({root,state})
 try{expect(()=>createBroker({root,state})).toThrow('STATE_IN_USE')}finally{await a.close()}
})
const peer=fileURLToPath(new URL('./fixtures/acp-peer.mjs',import.meta.url))
// timeoutMs also bounds initialize, which waits for node.exe to start (300-500 ms here, 2 s or more when busy).
const ACP_TIMEOUT=5_000
it('rebuilds after a failed handshake only for a new request and closes an unconfirmed ACP session',async()=>{
 const {dir,state,root}=paths(),hostPath=join(dir,'start.mjs')
 writeFileSync(hostPath,'process.exit(7)')
 const a=new Independent({root,state,hostPath,timeoutMs:ACP_TIMEOUT,onExit:()=>{}})
 try{
   await expect(a.acquire()).rejects.toThrow('ACP_HANDSHAKE_FAILED')
   writeFileSync(hostPath,'import '+JSON.stringify(pathToFileURL(peer).href))
   const sid=await a.acquire()
   const ctrl=new AbortController()
   const text=Promise.withResolvers<void>()
   const running=a.run(sid,'hang-ignore-cancel',ctrl.signal,()=>text.resolve())
   await text.promise;ctrl.abort()
   expect(await running).toMatchObject({stopReason:'cancel_unconfirmed'})
   expect(a.health().openSessions).toBe(0)
   expect(await a.acquire()).not.toEqual(sid)
 }finally{await a.dispose()}
})
it('withdraws the ACP worker if it acknowledges neither cancel nor session/close',async()=>{
 const {dir,state,root}=paths(),hostPath=join(dir,'start.mjs')
 writeFileSync(hostPath,'process.argv.push("--hang-close");await import('+JSON.stringify(pathToFileURL(peer).href)+')')
 const exit=vi.fn()
 const a=new Independent({root,state,hostPath,timeoutMs:ACP_TIMEOUT,onExit:exit})
 try{
   const sid=await a.acquire()
   const ctrl=new AbortController(),text=Promise.withResolvers<void>()
   const running=a.run(sid,'hang-ignore-cancel',ctrl.signal,()=>text.resolve())
   await text.promise;ctrl.abort()
   expect(await running).toMatchObject({stopReason:'cancel_unconfirmed'})
   expect(exit).toHaveBeenCalledOnce()
   await expect(a.acquire()).rejects.toThrow('WORKER_DISCONNECTED')
 }finally{await a.dispose()}
// Cancel and session/close each wait out ACP_TIMEOUT.
},30_000)
