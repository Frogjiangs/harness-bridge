import {it,expect,afterEach} from 'vitest'
import {createDesktopFixture,type DesktopFixture} from './desktop-fixture.ts'
import {installDesktop, IDLE_MS, ABSOLUTE_MS} from '../src/desktop.ts'
import {DesktopClient} from '../src/desktop-client.ts'
import {JobStore} from '../src/store.ts'
import {request,parseView,type PanelAction} from '../src/client/remote.ts'
import {challenge,listenerIdentity,verifyIdentity} from '../src/identity.ts'
import {listenLocal} from '../src/local-link.ts'
import {TERMINAL} from '../src/protocol.ts'

let fixture:DesktopFixture|undefined
let db:JobStore
let c:DesktopClient
let now=Date.now()
async function setup(gate?:{entered:PromiseWithResolvers<void>;release:PromiseWithResolvers<void>}){
 db=new JobStore(':memory:');c=new DesktopClient()
 fixture=await createDesktopFixture(async (host,studio)=>{
   await host.plugin({inject:['llm','agents','typert','typertGateway','connection','sessions'],apply(ctx){
     if(gate)ctx.on('agent/pre-step',async({signal},next)=>{
       gate.entered.resolve()
       if(!signal.aborted)await Promise.race([gate.release.promise,new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}))])
       return next()
     })
     installDesktop(ctx,studio,db,()=>now)
   }})
 })
 const f=fixture
 const panel=async (a:PanelAction={kind:'read'})=>parseView(await request(f.client,f.sessionId,a),f.sessionId)
 const view=await panel()
 expect(view.available).toBe(true);expect(view.enabled).toBe(false)
 const {alias}=await panel({kind:'enable',alias:'qa-'+crypto.randomUUID().slice(0,8)})
 const pair=async (write=false)=>{
   const challenge=await c.handle({kind:'pair',alias}) as any
   expect(challenge.code).toMatch(/^\d{6}$/)
   await expect.poll(async()=>(await panel()).pending?.code).toBe(challenge.code)
   const screen=await panel()
   expect(screen.pending?.code).toBe(challenge.code)
   await expect(c.handle({kind:'submit',requestId:'denied',text:'before approval'})).rejects.toThrow()
   await panel({kind:'pair',id:screen.pending!.id,accept:true,allowSend:write})
   await expect.poll(async()=> (await c.handle({kind:'connection'}) as any).paired).toBe(true)
   return screen.pending!.id
 }
 return {panel,pair,alias}
}
afterEach(async()=>{c?.close();await fixture?.close();fixture=undefined;db?.close()})
it('desktop → owner RPC → local encrypted peer → real active DSH session → Smart Flash receipt',async()=>{
 const {panel,pair}=await setup()
 const old=await pair(false)
 expect(await c.handle({kind:'route'})).toMatchObject({simulation:true})
 await expect(c.handle({kind:'submit',requestId:'denied',text:'readonly'})).rejects.toThrow()
 await expect(c.handle({kind:'route',pick:'go'})).rejects.toThrow()
 await panel({kind:'disconnect'})
 expect((await c.handle({kind:'connection'}) as any).paired).toBe(false)
 await pair(true)
 await expect(panel({kind:'pair',id:old,accept:true,allowSend:true})).rejects.toThrow()
 await expect(c.handle({kind:'submit',requestId:'forbidden',text:'/permission auto'})).rejects.toThrow()
 await expect(c.handle({kind:'submit',requestId:'cross',sessionId:'some-other-session',text:'x'})).rejects.toThrow()
 expect(await c.handle({kind:'route',pick:'ollama'})).toMatchObject({fixed:'ollama'})
 const submission={kind:'submit',requestId:'synthetic1',text:'只测试模拟通路。'} as const
 const ack=await c.handle(submission) as any
 expect(ack.state).toBe('queued')
 let result=ack,after=0
 for(let i=0;i<10&&!TERMINAL.has(result.state);i++){
  const w=await c.handle({kind:'wait',id:ack.id,after,timeoutMs:1500}) as any;result=w.job;after=w.cursor
 }
 expect(result.state).toBe('completed')
 expect(result.result).toContain('Ollama')
 expect((await c.handle(submission) as any).id).toBe(ack.id)
 expect((await panel()).jobs).toHaveLength(1)
 await panel({kind:'disable'})
 expect((await c.handle({kind:'connection'}) as any).paired).toBe(false)
 expect(fixture!.studio.get(fixture!.sessionId).view().log.map(x=>x.route)).toEqual(['ollama'])
})
it('same code for different handshakes cannot authorize, and both expiry bounds apply',async()=>{
 const {panel,pair}=await setup()
 await pair(true)
 now+=IDLE_MS+1
 expect((await panel()).connected).toBe(false)
 // The client still has the old pipe and has not run a cleanup command.
 await pair(true)
 for(let t=0;t<ABSOLUTE_MS;t+=IDLE_MS-1000){
    now+=IDLE_MS-1000
    try{await c.handle({kind:'route'})}catch{break}
 }
 expect((await panel()).connected).toBe(false)
})
it('reconnects while an accepted turn is busy; no new task slips in and a duplicate only reports status',async()=>{
 const gate={entered:Promise.withResolvers<void>(),release:Promise.withResolvers<void>()}
 const {pair,panel}=await setup(gate)
 try{
   await pair(true)
   const submit={kind:'submit',requestId:'held',text:'测试忙时恢复'} as const
   const ack=await c.handle(submit) as any
   await gate.entered.promise
   expect((await panel()).reason).toBe('busy')
   c.close()
   await expect.poll(async()=>(await panel()).connected).toBe(false)
   await pair(true)
   expect(await c.handle(submit)).toMatchObject({id:ack.id,state:'running'})
   await expect(c.handle({...submit,requestId:'other'})).rejects.toThrow('SESSION_BUSY')
   gate.release.resolve()
   await expect.poll(async()=>(await c.handle({kind:'status',id:ack.id}) as any).state).toBe('completed')
   expect((await panel()).jobs).toHaveLength(1)
 }finally{gate.release.resolve()}
})
it('owner revocation during work keeps an explicit hold across re-pair until local review',async()=>{
 const gate={entered:Promise.withResolvers<void>(),release:Promise.withResolvers<void>()}
 const {pair,panel}=await setup(gate)
 try{
   await pair(true)
   const job=await c.handle({kind:'submit',requestId:'pending',text:'测试撤回'}) as any
   await gate.entered.promise
   await panel({kind:'disconnect'})
   gate.release.resolve()
   await expect.poll(async()=>(await panel()).busy).toBe(false)
   await pair(true)
   expect((await panel()).jobs[0]).toMatchObject({id:job.id,state:'uncertain',needsReview:true})
   const next={kind:'submit',requestId:'different',text:'已核实后的新委托'} as const
   await expect(c.handle(next)).rejects.toThrow('SESSION_MUST_RECONCILE')
   await expect(c.handle({kind:'reconcile',id:job.id} as any)).rejects.toThrow('BAD_COMMAND')
   await panel({kind:'reconcile',id:job.id})
   expect(await c.handle({kind:'status',id:job.id})).toMatchObject({state:'uncertain'})
   const after=await c.handle(next) as any
   await expect.poll(async()=>(await c.handle({kind:'status',id:after.id}) as any).state).toBe('completed')
 }finally{gate.release.resolve()}
})
it('does not poison a desktop session when a body is refused before sending',async()=>{
 const {pair,panel}=await setup()
 await pair(true)
 const bad=await c.handle({kind:'submit',requestId:'escape',text:'\x1b[31m'}) as any
 await expect.poll(async()=>(await c.handle({kind:'status',id:bad.id}) as any).state).toBe('failed')
 expect((await panel()).jobs[0]?.needsReview).toBe(false)
 const good=await c.handle({kind:'submit',requestId:'clear',text:'下一条普通文本'}) as any
 await expect.poll(async()=>(await c.handle({kind:'status',id:good.id}) as any).state).toBe('completed')
})
it('rejects an alias impostor that silently accepts its own handshake',async()=>{
 const good=listenerIdentity('identitycheck'),fake=listenerIdentity('identitycheck')
 const code='123456',nonce=challenge()
 expect(verifyIdentity(good.alias,nonce,code,good.prove(nonce,code))).toBe(true)
 expect(verifyIdentity(good.alias,nonce,code,fake.prove(nonce,code))).toBe(false)
 expect(verifyIdentity(good.alias,nonce,code,good.prove(challenge(),code))).toBe(false)
 let business=0
 const server=await listenLocal({name:good.alias,onPair:async()=>true,handle:async(_id,q:any)=>{
   if(q.kind==='identity')return fake.prove(q.nonce,code)
   business++;return {simulation:true,write:true}
 }})
 c=new DesktopClient()
 try{
   await c.handle({kind:'pair',alias:good.alias})
   await expect.poll(async()=>(await c.handle({kind:'connection'}) as any).pending).toBe(false)
   await expect(c.handle({kind:'submit',requestId:'private',text:'never leave'})).rejects.toThrow()
   expect(business).toBe(0)
 }finally{await server.close()}
})
