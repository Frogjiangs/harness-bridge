import {it, expect} from 'vitest'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {runInNewContext} from 'node:vm'
import {fileURLToPath} from 'node:url'
import {createDesktopFixture} from './desktop-fixture.ts'
import {request, parseView} from '../src/client/remote.ts'
import {DesktopClient} from '../src/desktop-client.ts'

const bundle=it.runIf(process.env.HB_CHECK_BUNDLE==='1')
const path=(part:string)=>fileURLToPath(new URL('../lib/'+part+'.js',import.meta.url))
bundle('production DSH plugin entry registers its own simulator, answers owner RPC and withdraws the listener', async()=>{
 const built=await import(/* @vite-ignore */path('index'))
 const f=await createDesktopFixture({async installBundle(host){await host.plugin(built)}})
 const panel=async (a:unknown)=>parseView(await request(f.client,f.sessionId,a),f.sessionId)
 const client=new DesktopClient()
 try{
   expect(await panel({kind:'read'})).toMatchObject({enabled:false,simulation:true,available:true})
   const name=(await panel({kind:'enable',alias:'我的测试会话'})).alias
   expect(name).toMatch(/^dsh-[a-f0-9]{24}$/)
   const offer=await client.handle({kind:'pair',alias:name}) as any
   await expect.poll(async()=>(await panel({kind:'read'})).pending?.code).toBe(offer.code)
   const p=(await panel({kind:'read'})).pending!
   await panel({kind:'pair',id:p.id,allowSend:true,accept:true})
   await expect.poll(async()=>(await client.handle({kind:'connection'}) as any).paired).toBe(true)
   const job=await client.handle({kind:'submit',requestId:'bundle',text:'仅模拟一问'}) as any
   await expect.poll(async()=>(await client.handle({kind:'status',id:job.id}) as any).state).toBe('completed')
   await f.agent.whenIdle()
   const next=await client.handle({kind:'submit',requestId:'second',text:'再发一轮短消息'}) as any
   const receipt=await client.handle({kind:'wait',until:'terminal',id:next.id,timeoutMs:5000}) as any
   expect(receipt.job.state).toBe('completed')
   const events=[...await f.agent.session.readEvents()]
   const input=events.filter(e=>e.type==='assistant/message').map(e=>{
     const u=e.data.usage!
     return u.inputTokens+(u.cacheReadTokens??0)+(u.cacheWriteTokens??0)
   })
   expect(input).toHaveLength(2)
   expect(input[0]).toBeGreaterThan(0)
   expect(input[1]).toBeGreaterThan(input[0])
   expect(input[1]).toBeLessThan(16_384)
   await f.close()
   expect(await client.handle({kind:'connection'})).toMatchObject({paired:false})
 }finally{client.close();await f.close()}
})
bundle('client artifact registers lazily under its manifest id, with no Node dependency',()=>{
 const pkg=JSON.parse(readFileSync('package.json','utf8'))
 let entry:any
 const source=readFileSync(path('client'),'utf8')
 runInNewContext(source,{window:{__ModuleLoader__:{load(o:any){entry=o}}}})
 expect(entry.id).toBe(pkg.name)
 const loader=createRequire(import.meta.url)
 const face=entry.factory((id:string)=>{expect(['react','react/jsx-runtime']).toContain(id);return loader(id)})
 expect(face.inject).toEqual(expect.arrayContaining(['slots','remote','sessions']))
 expect(face.apply).toBeTypeOf('function')
 expect(source).toContain('.hb-modal')
 expect(source).not.toContain('__BRIDGE_CSS__')
 const external=[...readFileSync(path('index'),'utf8').matchAll(/from "(@deepseek-ai\/[^"/]+)/g)].map(m=>m[1])
 for(const name of external)expect(pkg.peerDependencies[name],name).toBe(name==='@deepseek-ai/cordis'?'^4.2.0':'^0.3.0-rc.2 || ^0.4.0-rc.1')
})
