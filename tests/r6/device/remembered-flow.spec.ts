import {afterEach, describe, expect, it} from 'vitest'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopFixture, type DesktopFixture} from '../../desktop-fixture.ts'
import {JobStore} from '../../../src/store.ts'
import {createDesktopHost, type DesktopPort} from '../../../src/desktop.ts'
import {enrollDevice,loadDevice} from '../../../src/remembered-device.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {request,parseView,type PanelAction} from '../../../src/client/remote.ts'

let root:string, db:JobStore, f:DesktopFixture
let service:ReturnType<typeof createDesktopHost>
let clients:RememberedClient[]=[]
const client=()=>{const c=new RememberedClient(root);clients.push(c);return c}
let clock=Date.now()
let admissions=0
async function start(write=true) {
  root=mkdtempSync(join(tmpdir(),'r6-local-device-'))
  db=new JobStore(join(root,'job.sqlite'))
  f=await createDesktopFixture(async()=>{})
  enrollDevice(root,f.sessionId,write)
  admissions=0
  let watch:((route:'go'|'ollama',endpoint:string)=>void)|undefined
  const port:DesktopPort={
    live:true,scope:'live:',
    observe(id,receive){
      expect(id).toBe(f.sessionId)
      watch=receive
      return ()=>{watch=undefined}
    },
    agent:{
      inspect:id=>({available:id===f.sessionId,busy:false,provider:'smart-flash-live',model:'flash-1214'}),
      async run(id,_text,_signal,emit){
        expect(id).toEqual(f.sessionId); admissions++
        watch?.('go','go-1')
        emit('progress',{phase:'started'})
        return {stopReason:'end_turn',text:'reply'}
      }
    },
    route:async id=>({mode:'auto',selected:id===f.sessionId}),
    snapshot:async()=>undefined
  }
  await f.host.plugin({inject:['llm','agents','sessions','typert','typertGateway','connection'],async apply(ctx){
    service=createDesktopHost(ctx,port,db,()=>clock,root)
    await service.restored
  }})
}
const panel=async (command:PanelAction={kind:'read'})=>parseView(await request(f.client,f.sessionId,command),f.sessionId)
afterEach(async()=>{
  for(const c of clients)c.close()
  clients=[]
  await f?.close()
  db?.close()
  if(root)rmSync(root,{recursive:true,force:true,maxRetries:3})
})
describe('R6. A device is scoped, reconnectable and revocable, not an immortal socket',()=>{
  it('owner sees the real permission and can unpair while clients are online',async()=>{
    await start()
    expect(await panel()).toMatchObject({connected:false,remembered:true,allowSend:true})
    const one=client(),two=client()
    for(const c of [one,two])expect(await c.handle({kind:'connection'})).toMatchObject({paired:true,remembered:true,allowSend:true})
    expect(await panel()).toMatchObject({connected:true,allowSend:true,remembered:true})
    clock+=15*3_600_000
    expect(await two.handle({kind:'route'})).toEqual({selected:true,mode:'auto'})
    const op={kind:'submit',requestId:'once',text:'packet'} as const
    const ack=await one.handle(op) as {id:string}
    const done=await two.handle({kind:'wait',id:ack.id,until:'terminal',timeoutMs:1000}) as {job:{state:string}}
    expect(done.job.state).toBe('completed')
    one.close()
    const again=client()
    expect(await again.handle(op)).toMatchObject({id:ack.id,state:'completed'})
    expect(admissions).toBe(1)
    const owner=await panel()
    expect(owner.jobs[0]?.trace?.steps.map(x=>x.phase)).toContain('completed')
    expect(owner.jobs[0]?.trace?.id).toBe(ack.id)
    expect(owner.jobs[0]?.trace?.endpoint).toBe('go-1')
    expect(await again.handle({kind:'status',id:ack.id,trace:true})).toMatchObject({trace:{endpoint:'go-1'}})
    expect(await panel({kind:'disconnect'})).toMatchObject({connected:false,allowSend:false})
    expect(loadDevice(root)).toBeUndefined()
    await expect(two.handle({kind:'submit',requestId:'later',text:'forbidden'})).rejects.toThrow()
    expect(await client().handle({kind:'connection'})).toMatchObject({paired:false})
    expect(admissions).toBe(1)
  })
  it('read-only survives reconnect without gaining authority; disable forgets the device',async()=>{
    await start(false)
    const c=client()
    expect(await c.handle({kind:'health'})).toMatchObject({remembered:true,allowSend:false,write:false})
    await expect(c.handle({kind:'submit',requestId:'no',text:'denied'})).rejects.toThrow()
    await expect(c.handle({kind:'route',pick:'go'})).rejects.toThrow()
    await expect(c.handle({kind:'route',sessionId:'wrong-session'})).rejects.toThrow()
    expect(admissions).toBe(0)
    c.close()
    expect(await client().handle({kind:'health'})).toMatchObject({remembered:true,write:false})
    await panel({kind:'disable'})
    expect(loadDevice(root)).toBeUndefined()
  })
  it('ordinary shutdown keeps the grant but only a live authenticated host can answer',async()=>{
    await start()
    const c=client()
    expect(await c.handle({kind:'connection'})).toMatchObject({paired:true})
    await service.close()
    expect(loadDevice(root)?.write).toBe(true)
    expect(await client().handle({kind:'health'})).toMatchObject({paired:false,ready:false,remembered:true})
    expect(admissions).toBe(0)
  })
})
