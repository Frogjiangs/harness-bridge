/**
 * N04 tail checks:
 * 1. Bound-session Runner refuses new submits up front with SESSION_MUST_RECONCILE and the blocking
 *    job id, allows replaying registered requestIds, and carries the job id through local-link to MCP.
 * 2. Runner event payload() restricts values per key (known statuses/states/phases including thinking,
 *    known routes, numeric-only counters, boolean simulated) and drops arbitrary strings.
 */
import {randomUUID} from 'node:crypto'
import {afterEach,describe,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {createDesktopFixture,type DesktopFixture} from '../../desktop-fixture.ts'
import {installDesktop} from '../../../src/desktop.ts'
import {DesktopClient} from '../../../src/desktop-client.ts'
import {parseView,request,type PanelAction} from '../../../src/client/remote.ts'
import {connectLocal,listenLocal} from '../../../src/local-link.ts'
import {createServer} from '../../../src/mcp.ts'
import {reconcileError,Runner,type Backend} from '../../../src/runner.ts'
import {JobStore,JobStoreError} from '../../../src/store.ts'
import {closeAll,harness,settle} from './kit.ts'

const clients:Client[]=[]
const cleanups:Array<()=>Promise<void>>=[]
afterEach(async()=>{
  for(const c of clients.splice(0))await c.close()
  while(cleanups.length)await cleanups.pop()!()
  await closeAll()
})

async function mcpClient(handle:Parameters<typeof createServer>[0],desktopOnly=true){
  const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
  await createServer(handle,desktopOnly).connect(serverSide)
  const client=new Client({name:'n04-test',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  clients.push(client)
  await client.connect(clientSide)
  return async(name:string,args:Record<string,unknown>={})=>{
    const r=await client.callTool({name,arguments:args},{timeout:10_000}) as CallToolResult
    const text=(r.content[0] as {text:string}).text
    return {isError:r.isError===true,text,json:JSON.parse(text)}
  }
}

describe('bound-session SESSION_MUST_RECONCILE refusal',()=>{
  it('refuses a new requestId up front with blocking jobId while keeping registered replays and conflicts',async()=>{
    const h=harness({maxActive:1,session:'sess-a'})
    const first=h.runner.submit('r-1','first task','sess-a')
    await settle()
    h.turn(0).finish('end_turn','')
    await settle()
    expect(h.runner.status(first.id)).toMatchObject({state:'uncertain',error:'NO_CONFIRMED_ANSWER'})

    let caught:unknown
    try{h.runner.submit('r-2','next task','sess-a')}catch(e){caught=e}
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe('SESSION_MUST_RECONCILE')
    expect((caught as {jobId?:string;code?:string}).jobId).toBe(first.id)
    expect((caught as {code?:string}).code).toBe(`job:${first.id}`)
    expect(h.runner.hasRequest('r-2')).toBe(false)

    // Registered requestId replay still returns the original receipt; changed input still reports conflict.
    expect(h.runner.submit('r-1','first task','sess-a')).toMatchObject({id:first.id,state:'uncertain'})
    let conflict:unknown
    try{h.runner.submit('r-1','different input','sess-a')}catch(e){conflict=e}
    expect(conflict).toBeInstanceOf(JobStoreError)
    expect((conflict as JobStoreError).code).toBe('conflict')

    // After owner acknowledgement, new work is accepted again.
    h.runner.acknowledge(first.id)
    const after=h.runner.submit('r-2','next task','sess-a')
    expect(after.state).toBe('queued')
    await settle()
    h.turn(1).finish('end_turn','done')
    await settle()
    expect(h.runner.status(after.id)).toMatchObject({state:'completed',result:'done'})
  })

  it('carries the blocking jobId over local-link into MCP error replies without changing older fallback',async()=>{
    const blockingId=randomUUID()
    const alias=`n04-${randomUUID().slice(0,12)}`
    const server=await listenLocal({
      name:alias,
      onPair:async()=>true,
      handle:async(_peer,body)=>{
        const cmd=body as {requestId?:string}
        if(cmd.requestId==='legacy')throw Error('SESSION_MUST_RECONCILE')
        throw reconcileError(blockingId)
      },
    })
    cleanups.push(()=>server.close())
    const conn=await connectLocal({name:alias,onCode:()=>{}})
    cleanups.push(async()=>{conn.close()})
    const call=await mcpClient(cmd=>conn.request(cmd))

    const refused=await call('bridge_submit',{requestId:'new-1',text:'hello'})
    expect(refused.isError).toBe(true)
    expect(refused.json.error).toMatchObject({
      code:'bridge_command_failed',
      reason:'SESSION_MUST_RECONCILE',
      jobId:blockingId,
    })
    expect(refused.json.error.message).toContain(`请用户先在 DSH 核对任务 ${blockingId}，确认已停止后在桥接面板解除暂停，再提交`)

    const legacy=await call('bridge_submit',{requestId:'legacy',text:'hello'})
    expect(legacy.isError).toBe(true)
    expect(legacy.json.error).toMatchObject({code:'bridge_command_failed',reason:'SESSION_MUST_RECONCILE'})
    expect(legacy.json.error).not.toHaveProperty('jobId')
  })

  it('propagates the blocking jobId from desktop host to MCP over a real paired DesktopClient',async()=>{
    const gate={entered:Promise.withResolvers<void>(),release:Promise.withResolvers<void>()}
    const db=new JobStore(':memory:')
    const dc=new DesktopClient()
    let fixture:DesktopFixture|undefined
    cleanups.push(async()=>{gate.release.resolve();dc.close();await fixture?.close();db.close()})
    fixture=await createDesktopFixture(async(host,studio)=>{
      await host.plugin({inject:['llm','agents','typert','typertGateway','connection','sessions'],apply(ctx){
        ctx.on('agent/pre-step',async({signal},next)=>{
          gate.entered.resolve()
          if(!signal.aborted)await Promise.race([gate.release.promise,new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}))])
          return next()
        })
        installDesktop(ctx,studio,db)
      }})
    })
    const panel=async(a:PanelAction={kind:'read'})=>parseView(await request(fixture!.client,fixture!.sessionId,a),fixture!.sessionId)
    const {alias}=await panel({kind:'enable',alias:`n04-${randomUUID().slice(0,8)}`})
    const pair=async()=>{
      const challenge=await dc.handle({kind:'pair',alias}) as {code:string}
      await expect.poll(async()=>(await panel()).pending?.code).toBe(challenge.code)
      const screen=await panel()
      await panel({kind:'pair',id:screen.pending!.id,accept:true,allowSend:true})
      await expect.poll(async()=>(await dc.handle({kind:'connection'}) as {paired:boolean}).paired).toBe(true)
    }
    await pair()
    const call=await mcpClient(cmd=>dc.handle(cmd))
    const first=await call('bridge_submit',{requestId:'orig-1',text:'测试挂起'})
    expect(first.isError).toBe(false)
    await gate.entered.promise
    await panel({kind:'disconnect'})
    gate.release.resolve()
    await expect.poll(async()=>(await panel()).busy).toBe(false)
    await pair()

    const blocked=await call('bridge_submit',{requestId:'next-1',text:'新任务'})
    expect(blocked.isError).toBe(true)
    expect(blocked.json.error).toMatchObject({
      code:'bridge_command_failed',
      reason:'SESSION_MUST_RECONCILE',
      jobId:first.json.id,
    })
    expect(blocked.json.error.message).toContain(`请用户先在 DSH 核对任务 ${first.json.id}，确认已停止后在桥接面板解除暂停，再提交`)
    // Existing requestId still returns its original receipt.
    const replay=await call('bridge_submit',{requestId:'orig-1',text:'测试挂起'})
    expect(replay.isError).toBe(false)
    expect(replay.json).toMatchObject({id:first.json.id,state:'uncertain'})
  },30_000)
})

describe('Runner event payload whitelist',()=>{
  it('restricts string keys to known enums and count keys to non-negative safe integers',async()=>{
    const store=new JobStore(':memory:')
    const backend:Backend={
      acquire:async()=>'s-1',
      async run(_sid,_text,_signal,emit){
        // Legitimate events from desktop, ACP/safe-event, and independent sidecar.
        emit('progress',{phase:'thinking',status:'thinking'})
        emit('progress',{phase:'started',status:'blocked-request'})
        emit('tool_call',{status:'pending',kind:'execute',input:'toolarg_canary_lc'})
        emit('tool_call_update',{status:'in_progress',action:'shell_exec'})
        emit('status',{state:'toolarg_canary_lc',status:'telemetry_unavailable',count:3})
        emit('status',{state:'running',status:'working'})
        emit('usage_update',{used:120,size:4096,input:80,output:40})
        emit('usage',{used:'bad_str',size:-1,count:1.5,input:true,output:'secret_lc'})
        emit('route',{route:'ollama',active:'go',attempts:2,simulated:true,endpoint:'go-1'})
        emit('route',{route:'paid_cloud',active:'custom_route',simulated:'yes',attempts:'two'})
        emit('progress',{phase:'unknown_phase',status:'unknown_status',state:'unknown_state'})
        return {stopReason:'end_turn',text:'ok'}
      },
    }
    const runner=new Runner(store,'payload-check',backend,{maxActive:1,session:'s-1'})
    try{
      const ack=runner.submit('p-1','check')
      const done=await runner.wait(ack.id,0,5_000,'terminal')
      expect(done.job.state).toBe('completed')
      const rows=runner.events(ack.id,0,100).map(e=>({type:e.type,data:e.data}))
      expect(rows).toEqual([
        {type:'status',data:{status:'running'}},
        {type:'progress',data:{phase:'thinking',status:'thinking'}},
        {type:'progress',data:{phase:'started',status:'blocked-request'}},
        {type:'tool',data:{status:'pending'}},
        {type:'tool.update',data:{status:'in_progress'}},
        {type:'status',data:{status:'telemetry_unavailable',count:3}},
        {type:'status',data:{state:'running',status:'working'}},
        {type:'usage',data:{used:120,size:4096,input:80,output:40}},
        {type:'usage',data:{}},
        {type:'status.route',data:{route:'ollama',active:'go',attempts:2,simulated:true,endpoint:'go-1'}},
        {type:'status.route',data:{}},
        {type:'progress',data:{}},
      ])
      expect(JSON.stringify(rows)).not.toMatch(/toolarg_canary_lc|shell_exec|execute|bad_str|secret_lc|paid_cloud|custom_route|unknown_/)
    }finally{await runner.stop();store.close()}
  })
})
