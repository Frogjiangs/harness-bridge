import {DatabaseSync} from 'node:sqlite'
import {dirname} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {createDesktopHost,type DesktopPort} from '../../../src/desktop.ts'
import {connectLocal,type LocalConnection} from '../../../src/local-link.ts'
import {enrollDevice} from '../../../src/remembered-device.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {JobStore} from '../../../src/store.ts'
import {createDesktopFixture} from '../../desktop-fixture.ts'
import {closeAll,harness,journal,settle} from '../tasks/kit.ts'

const cleanup:Array<()=>Promise<void>>=[]
afterEach(async()=>{try{for(const close of cleanup.splice(0))await close()}finally{await closeAll()}})

async function fixture(run?:DesktopPort['agent']['run'],remembered=false){
  const file=journal(),dir=dirname(file),db=new JobStore(file),prefix=remembered?'live:':'desktop:'
  const sends:string[]=[]
  const f=await createDesktopFixture(async()=>{})
  if(remembered)enrollDevice(dir,f.sessionId,true)
  const port:DesktopPort={live:remembered,scope:prefix,
    agent:{inspect:()=>({available:true,busy:false,model:'fixture',provider:'local'}),
      run:async(s,text,signal,emit)=>{sends.push(text);return run?run(s,text,signal,emit):{stopReason:'end_turn',text:'done'}}},
    route:async()=>({}),snapshot:async()=>undefined}
  let host!:ReturnType<typeof createDesktopHost>
  await f.host.plugin({inject:['llm','agents','sessions','typert','typertGateway','connection'],async apply(ctx){
    host=createDesktopHost(ctx,port,db,Date.now,remembered?dir:undefined);await host.restored
  }})
  const clients:Array<{close():void}>=[]
  cleanup.push(async()=>{for(const c of clients)c.close();try{await f.close()}finally{db.close()}})
  async function pair(session=f.sessionId){
    let view=await host.control(session,{kind:'read'})
    if(!view.enabled)view=await host.control(session,{kind:'enable',alias:'paired'})
    const connecting=connectLocal({name:view.alias,onCode:()=>{}})
    let pending=''
    await vi.waitFor(async()=>{pending=(await host.control(session,{kind:'read'})).pending?.id??'';expect(pending).not.toBe('')})
    await host.control(session,{kind:'pair',id:pending,accept:true,allowSend:true})
    const client=await connecting;clients.push(client);return client
  }
  function device(){const c=new RememberedClient(dir);clients.push(c);return c}
  return {file,db,target:f.sessionId,scope:prefix+f.sessionId,host,sends,pair,device}
}

// Use the committed registration as the barrier. The real start transaction,
// retry, socket lifetime and terminal write all run unchanged against a disk journal.
function lockAfterReceipt(h:Awaited<ReturnType<typeof fixture>>){
  const lock=new DatabaseSync(h.file),create=h.db.create.bind(h.db)
  vi.spyOn(h.db,'create').mockImplementationOnce((...args)=>{
    const result=create(...args);if(result.created)lock.exec('BEGIN IMMEDIATE');return result
  })
  return lock
}
const first={kind:'submit',requestId:'original',text:'original work'} as const
type View={id:string;state:string;error?:string}

it.each(['connected','disconnected','repaired'] as const)('a locked manual submission belongs to its original grant: %s',async(mode)=>{
  const h=await fixture(),a=await h.pair(),start=vi.spyOn(h.db,'start')
  let next:LocalConnection|undefined,ack!:View
  const lock=lockAfterReceipt(h)
  try{
    ack=await a.request(first) as View
    expect(ack.state).toBe('queued')
    await vi.waitFor(()=>expect(start).toHaveBeenCalledWith(h.scope,ack.id,h.target))
    if(mode!=='connected'){
      a.close()
      await vi.waitFor(async()=>expect((await h.host.control(h.target,{kind:'read'})).connected).toBe(false))
      if(mode==='repaired'){
        next=await h.pair()
        expect(await next.request(first)).toMatchObject({id:ack.id,state:'queued'}) // still locked; no grant transfer
      }
    }
  }finally{lock.close()}
  await vi.waitFor(()=>expect(['queued','running']).not.toContain(h.db.get(h.scope,ack.id)?.state))
  const old=h.db.get(h.scope,ack.id)!
  expect({state:old.state,reason:old.error,sends:h.sends,hold:h.db.pendingReview(h.scope,h.target)}).toEqual(
    mode==='connected'?{state:'completed',reason:undefined,sends:[first.text],hold:undefined}
      :{state:'cancelled',reason:'NOT_SENT',sends:[],hold:undefined})
  if(mode!=='connected'){
    expect(h.db.timeline(h.scope,ack.id)?.phases.runningAt).toBeUndefined()
    next??=await h.pair()
    expect(await next.request(first)).toMatchObject({id:ack.id,state:'cancelled',error:'NOT_SENT'})
    const fresh=await next.request({kind:'submit',requestId:'fresh',text:'new work'}) as View
    expect(await next.request({kind:'wait',id:fresh.id,until:'terminal',timeoutMs:1000})).toMatchObject({job:{state:'completed'}})
    expect(h.sends).toEqual(['new work'])
  }
})

it('ordinary disconnect withdraws queued work but leaves an already-dispatched turn and another binding alone',async()=>{
  const end=Promise.withResolvers<{stopReason:string;text:string}>()
  let aborted=0
  const h=await fixture(async(_s,text,signal)=>{
    if(text!=='in flight')return {stopReason:'end_turn',text:'done'}
    signal.addEventListener('abort',()=>aborted++,{once:true})
    return end.promise
  })
  const a=await h.pair(),b=await h.pair('other')
  const old=await a.request({kind:'submit',requestId:'sent',text:'in flight'}) as View
  await vi.waitFor(()=>expect(h.sends).toEqual(['in flight']))
  const queued=await a.request(first) as View
  a.close()
  await vi.waitFor(()=>expect(h.db.get(h.scope,queued.id)).toMatchObject({state:'cancelled',error:'NOT_SENT'}))
  expect(h.db.get(h.scope,old.id)?.state).toBe('running')
  const other=await b.request({kind:'submit',requestId:'other',text:'other work'}) as View
  await expect(b.request({kind:'wait',id:other.id,until:'terminal',timeoutMs:1000})).resolves.toMatchObject({job:{state:'completed'}})
  const replacement=await h.pair()
  expect(await replacement.request(first)).toMatchObject({id:queued.id,state:'cancelled',error:'NOT_SENT'})
  const fresh=await replacement.request({kind:'submit',requestId:'fresh',text:'fresh'}) as View
  expect(h.sends).toEqual(['in flight','other work']);expect(aborted).toBe(0)
  end.resolve({stopReason:'end_turn',text:'original answer'})
  expect(await replacement.request({kind:'wait',id:old.id,until:'terminal',timeoutMs:1000})).toMatchObject({job:{state:'completed',result:'original answer'}})
  expect(await replacement.request({kind:'wait',id:fresh.id,until:'terminal',timeoutMs:1000})).toMatchObject({job:{state:'completed'}})
  expect(h.sends).toEqual(['in flight','other work','fresh']);expect(aborted).toBe(0)
})

it('explicit revocation still aborts a dispatched turn; under a writer only its unsent follower gets NOT_SENT',async()=>{
  const end=Promise.withResolvers<{stopReason:string;text:string}>()
  let aborted=0
  const h=await fixture(async(_s,_t,signal)=>{
    signal.addEventListener('abort',()=>aborted++,{once:true});return end.promise
  })
  const a=await h.pair()
  const old=await a.request({kind:'submit',requestId:'sent',text:'already running'}) as View
  await vi.waitFor(()=>expect(h.sends).toEqual(['already running']))
  const lock=lockAfterReceipt(h)
  let unsent!:View
  try{
    unsent=await a.request(first) as View
    await h.host.control(h.target,{kind:'disconnect'})
    expect(aborted).toBe(1)
    expect(h.db.get(h.scope,unsent.id)?.state).toBe('queued')
    end.resolve({stopReason:'end_turn',text:'late answer'});await settle()
  }finally{lock.close()}
  await vi.waitFor(()=>expect(h.db.get(h.scope,old.id)).toMatchObject({state:'uncertain',error:'PAIR_REVOKED'}))
  expect(h.db.get(h.scope,unsent.id)).toMatchObject({state:'cancelled',error:'NOT_SENT'})
  expect(h.db.pendingReview(h.scope,h.target)).toBe(old.id)
  expect(h.db.get(h.scope,old.id)?.result).toBeUndefined()
  expect(h.sends).toEqual(['already running'])
})

it('a remembered writer can finish an accepted submission after its last socket closes',async()=>{
  const h=await fixture(undefined,true),c=h.device()
  const lock=lockAfterReceipt(h)
  let ack!:View
  try{
    ack=await c.handle(first) as View
    expect(ack.state).toBe('queued');c.close()
    await vi.waitFor(async()=>expect(await h.host.control(h.target,{kind:'read'})).toMatchObject({connected:false,remembered:true}))
    expect(h.sends).toEqual([])
  }finally{lock.close()}
  await vi.waitFor(()=>expect(h.db.get(h.scope,ack.id)?.state).toBe('completed'))
  expect(await h.device().handle(first)).toMatchObject({id:ack.id,state:'completed'})
  expect(h.sends).toEqual([first.text])
})

it.each(['manual close','remembered revoke'] as const)('a locked %s leaves the original unsent on exclusive recovery, with no replay or review hold',async(mode)=>{
  const remembered=mode==='remembered revoke'
  const h=await fixture(undefined,remembered),start=vi.spyOn(h.db,'start')
  const c=remembered?h.device():await h.pair(),lock=lockAfterReceipt(h)
  let ack!:View
  try{
    ack=await ('handle' in c?c.handle(first):c.request(first)) as View
    await vi.waitFor(()=>expect(start).toHaveBeenCalledWith(h.scope,ack.id,h.target))
    if(remembered)await h.host.control(h.target,{kind:'disconnect'})
    else c.close()
    await h.host.close()
    expect(h.db.get(h.scope,ack.id)).toMatchObject({state:'queued',lastSeq:0})
    h.db.close()
  }finally{lock.close()}
  const next=harness({file:h.file,scope:h.scope,simulation:!remembered}),release=next.store.claimScope(next.scope)
  try{
    await next.runner.recoverAsync()
    expect(next.runner.submit(first.requestId,first.text,h.target)).toMatchObject({id:ack.id,state:'cancelled',error:'NOT_SENT'})
    expect(next.store.pendingReview(next.scope,h.target)).toBeUndefined()
    expect(next.runner.trace(ack.id).steps.map(s=>s.phase)).toEqual(['queued','cancelled'])
    expect(h.sends).toEqual([]);expect(next.runs()).toEqual([])
  }finally{await next.runner.stop();release()}
})

it('an exception from a dispatched backend is still uncertain even when its message says NOT_AUTHORIZED',async()=>{
  const h=await fixture(async()=>{throw Error('NOT_AUTHORIZED')}),a=await h.pair()
  const job=await a.request(first) as View
  expect(await a.request({kind:'wait',id:job.id,until:'terminal',timeoutMs:1000})).toMatchObject({
    job:{id:job.id,state:'uncertain',error:'NOT_AUTHORIZED'},
  })
  expect(await a.request(first)).toMatchObject({id:job.id,state:'uncertain'})
  expect(h.db.pendingReview(h.scope,h.target)).toBe(job.id)
  expect(h.sends).toEqual([first.text])
})

it('a grant lost across the journal commit cannot enter the backend',async()=>{
  const h=harness()
  let granted=true
  const start=h.store.start.bind(h.store)
  vi.spyOn(h.store,'start').mockImplementationOnce((...args)=>{
    const committed=start(...args);granted=false;return committed
  })
  const original=h.runner.submit('cross-commit','controlled','s',()=>granted)
  await settle()
  expect(h.runner.status(original.id)).toMatchObject({state:'cancelled',error:'NOT_SENT'})
  expect(h.store.pendingReview(h.scope,'s')).toBeUndefined()
  expect(h.runs()).toEqual([])
})
