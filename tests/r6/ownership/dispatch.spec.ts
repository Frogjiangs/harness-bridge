import {join,resolve} from 'node:path'
import {createRequire,registerHooks} from 'node:module'
import {pathToFileURL} from 'node:url'
import {expect,it,vi} from 'vitest'
import {SessionId} from '@deepseek-ai/dsh-session'
import {hostFixture,textReply,GO_MODEL,OLLAMA_MODEL} from '../../../../dsh-smart-flash/tests/r6/service/host-fixture.ts'
import * as Bridge from '../../../src/live-index.ts'
import {subscriptionsOf} from '../../../src/live-service.ts'
import {enrollDevice} from '../../../src/remembered-device.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {JobStore} from '../../../src/store.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {'ownership-title':true}
}

it('records each main admission before any text, including a real handover; auxiliary, cancel and event eviction never reassign it',async()=>{
  const sid='dispatch-probe',scope='live:'+sid
  const gates=Array.from({length:4},()=>Promise.withResolvers<void>())
  const host=await hostFixture(async({body},i)=>{
    await gates[i]!.promise
    if(i===0)return Response.json({error:{message:'capacity',type:'rate_limit_error'}},{status:429})
    return textReply(body.model,'offline answer')
  })
  vi.stubEnv('HOME',host.home);vi.stubEnv('USERPROFILE',host.home)
  const dir=join(host.home,'state','harness-bridge')
  enrollDevice(dir,sid,true)
  const db=new JobStore(join(dir,Bridge.LIVE_JOBS_FILE),{maxEventsPerJob:2}),client=new RememberedClient(dir)
  try{
    const sandbox=new URL('../../../node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js',import.meta.url).href
    const {SandboxPolicyService}=await import(/* @vite-ignore */ sandbox)
    await host.ctx.plugin(SandboxPolicyService,{mode:'read-only',workspaceRoot:host.home})
    const release=process.env.R6_OWNERSHIP_RELEASE
    if(release){
      const files=['smart-flash','bridge'].map(part=>resolve(release,part,'lib','index.js'))
      const entries=files.map(file=>pathToFileURL(file).href)
      const peers=registerHooks({resolve(id,context,next){
        return next(id,entries.includes(context.parentURL??'')&&id.startsWith('@deepseek-ai/')
          ? {...context,parentURL:import.meta.url}:context)
      }})
      try{
        const load=createRequire(import.meta.url)
        for(const file of files)expect((await host.ctx.plugin(load(file))).state).toBe(2)
      }finally{peers.deregister()}
    }else{
      const flash=new URL('../../../../dsh-smart-flash/subscription/index.ts',import.meta.url).href
      await host.ctx.plugin(await import(/* @vite-ignore */ flash))
      await host.ctx.plugin(Bridge)
    }
    const agent=await host.create(sid)
    const submit=async (requestId:string)=>(await client.handle({kind:'submit',requestId,text:'fixture'}) as {id:string}).id
    const trace=async(id:string)=>(await client.handle({kind:'status',id,trace:true}) as {trace:{endpoint?:string;steps:{phase:string}[]}}).trace
    const markers=(id:string)=>db.events(scope,id).filter(e=>e.type==='status.route').map(e=>(e.data as {endpoint:string}).endpoint)

    const first=await submit('handover')
    const mains:string[]=[]
    const endpointAt=(i:number)=>{
      const model=host.requests[i]?.body.model
      expect([GO_MODEL,OLLAMA_MODEL]).toContain(model)
      return model===GO_MODEL?'go-1':'ollama-1'
    }
    for(const i of [0,1]){
      await expect.poll(()=>host.requests.length,{timeout:4000}).toBe(i+1)
      const endpoint=endpointAt(i);mains.push(endpoint)
      const t=await trace(first)
      expect(t.endpoint).toBe(endpoint)
      expect(t.steps.map(s=>s.phase)).not.toContain('first-output')
      gates[i]!.resolve()
    }
    await expect(client.handle({kind:'wait',id:first,until:'terminal',timeoutMs:3000})).resolves.toMatchObject({job:{state:'completed'}})
    expect(new Set(mains).size).toBe(2)
    expect(markers(first)).toEqual(mains) // no duplicate at return
    const receipt=db.get(scope,first)

    // The actual Smart Flash observer excludes an admitted title call. It is
    // neither a third main dispatch nor a write to the previous job.
    const seen:string[]=[]
    const stop=subscriptionsOf(host.ctx)!.observeDispatch!(sid,(_route,id)=>seen.push(id))
    const title=await host.ctx.llm.prepareCall({provider:'smart-flash-live',model:'flash-1214',maxTokens:32})
    gates[2]!.resolve()
    for await(const _ of title.stream({...title.config,sessionId:SessionId(sid),purpose:'ownership-title',
      messages:[{role:'user',content:[{type:'text',text:'fixture'}]}]})){}
    expect(host.requests).toHaveLength(3)
    expect(seen).toEqual([])
    stop()
    expect(db.get(scope,first)).toEqual(receipt)

    const second=await submit('cancel-in-flight')
    await expect.poll(()=>host.requests.length).toBe(4)
    const endpoint=endpointAt(3)
    expect((await trace(second)).endpoint).toBe(endpoint)
    // Exercise retention without generating a thousand model tokens.
    for(let i=0;i<3;i++)db.append(scope,second,'progress',{count:i})
    expect(markers(second)).toEqual([])
    await expect(client.handle({kind:'cancel',id:second})).resolves.toMatchObject({state:'cancelling'})
    // The offline wire still doesn't acknowledge the abort, but Smart Flash (0.2.25, P0-7) stops
    // waiting for it, so the turn confirms the cancel well before the bridge's 4 s deadline.
    await expect(client.handle({kind:'wait',id:second,until:'terminal',timeoutMs:6500}))
      .resolves.toMatchObject({job:{state:'cancelled'}})
    expect(db.timeline(scope,second)).toMatchObject({job:{state:'cancelled'},endpoint})
    expect(db.timeline(scope,second)!.phases.firstOutputAt).toBeUndefined()
    const frozen=db.get(scope,second)
    expect(frozen!.error).toBeUndefined()
    gates[3]!.resolve()
    await agent.whenIdle()
    expect(db.get(scope,second)).toEqual(frozen)
    expect(host.requests).toHaveLength(4) // the late reply is dropped, not resent
  }finally{
    for(const gate of gates)gate.resolve()
    client.close()
    db.close()
    await host.close()
  }
})
