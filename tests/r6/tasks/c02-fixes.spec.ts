/**
 * C02 follow-up regressions:
 * 1. Cross-session duplicate requestId refusal (REQUEST_USED_ELSEWHERE) on live scopes,
 *    zero cross-session disclosure, additive jobs_by_request index (0.2.15 compatible),
 *    and FIND_SUBMISSION / bridge_list caveat about switched/re-paired sessions.
 * 2. Sent mid-turn failures never classify as pre-send ("没有发出") or invite direct resubmission.
 * 3. Host refusal remoteCode survives real local-link into MCP (incl. SUBSCRIPTION_EXHAUSTED).
 * 4. Closing desktop host errors map to BRIDGE_CLOSING (not BACKEND_ERROR), and already-paired
 *    pairing attempts get their own message separate from pending-confirmation busy.
 */
import {randomBytes,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {afterEach,describe,expect,it,vi} from 'vitest'
import type {Context,Fiber} from '@deepseek-ai/cordis'
import type {StreamChunk} from '@deepseek-ai/dsh-llm'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {createDesktopFixture,type DesktopFixture} from '../../desktop-fixture.ts'
import {createDesktopHost,installDesktop,type DesktopPort} from '../../../src/desktop.ts'
import {TASK_CODES,type DesktopAgent} from '../../../src/desktop-agent.ts'
import {DesktopClient} from '../../../src/desktop-client.ts'
import {DIAGNOSTIC_CATALOG,diagnosticReport} from '../../../src/diagnostics.ts'
import {diagnose} from '../../../src/health-report.ts'
import {jobs} from '../../../src/job-api.ts'
import {liveDesktopAgent} from '../../../src/live-agent.ts'
import {subscriptionsOf} from '../../../src/live-service.ts'
import {connectLocal,listenLocal,LocalLinkError} from '../../../src/local-link.ts'
import {createServer} from '../../../src/mcp.ts'
import {Runner,type Backend} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'
import {parseView,request,type PanelAction} from '../../../src/client/remote.ts'
import {answer,never,openLiveHost,recorder,toolStep,userMessage,type LiveHost,type Script} from '../agent/live-fixture.ts'
import {closeAll,journal,settle} from './kit.ts'

const clients:Client[]=[]
const cleanups:Array<()=>unknown>=[]
afterEach(async()=>{
  for(const c of clients.splice(0))await c.close()
  while(cleanups.length>0)await cleanups.pop()?.()
  await closeAll()
})

async function mcp(handle:Parameters<typeof createServer>[0],desktopOnly=true){
  const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
  await createServer(handle,desktopOnly).connect(serverSide)
  const client=new Client({name:'c02-test',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  clients.push(client)
  await client.connect(clientSide)
  const call=async(name:string,args:Record<string,unknown>={})=>{
    const r=await client.callTool({name,arguments:args},{timeout:10_000}) as CallToolResult
    const text=(r.content[0] as {text:string}).text
    return {isError:r.isError===true,text,json:JSON.parse(text)}
  }
  return {client,call}
}

describe('1 · cross-session duplicate requestId (REQUEST_USED_ELSEWHERE)',()=>{
  it('refuses a live requestId used in another session without registering, executing, or leaking details',async()=>{
    const file=journal()
    const store=new JobStore(file)
    cleanups.push(()=>store.close())
    const runs:string[]=[]
    const backend:Backend={
      async acquire(s){return s!},
      run:async(s,text)=>{runs.push(`${s}:${text}`);return {stopReason:'end_turn',text:'done'}},
    }
    const a=new Runner(store,'live:secret-session-a',backend,{maxActive:1,simulation:false,session:'secret-session-a'})
    const b=new Runner(store,'live:session-b',backend,{maxActive:1,simulation:false,session:'session-b'})
    cleanups.push(()=>a.stop(),()=>b.stop())

    const opts=(sessionId:string)=>({canWrite:true,desktop:true,live:true,sessionId,route:async()=>({})})
    const first=await jobs(a,{kind:'submit',requestId:'fix-login',text:'修好登录'},opts('secret-session-a')) as {id:string}
    await settle(16)
    expect(runs).toEqual(['secret-session-a:修好登录'])

    // Same-session replay still returns original receipt.
    expect(await jobs(a,{kind:'submit',requestId:'fix-login',text:'修好登录'},opts('secret-session-a')))
      .toMatchObject({id:first.id,state:'completed'})

    // Another live session sees [] from bridge_list and gets REQUEST_USED_ELSEWHERE on submit.
    expect(await jobs(b,{kind:'list',requestId:'fix-login'},opts('session-b'))).toEqual([])
    const {client,call}=await mcp(cmd=>jobs(b,cmd,opts('session-b')),true)
    const refused=await call('bridge_submit',{requestId:'fix-login',text:'修好登录'})
    expect(refused.isError).toBe(true)
    expect(refused.json.error).toEqual({
      code:'bridge_command_failed',
      reason:'REQUEST_USED_ELSEWHERE',
      message:'这个请求号在本机另一个会话里用过，本次没有提交。如果是重试，请用户到原来的会话核对结果，不要再提交；如果是全新的任务，换一个新的请求号。',
    })
    // No cross-session leak: neither session A's id, nor job id, nor state appears.
    expect(refused.text).not.toContain('secret-session-a')
    expect(refused.text).not.toContain(first.id)
    expect(refused.text).not.toContain('completed')
    // Not registered and never executed on session B.
    expect(await jobs(b,{kind:'list',requestId:'fix-login'},opts('session-b'))).toEqual([])
    expect(runs).toHaveLength(1)

    // Tool description on bridge_list explicitly warns that [] is current-session only (deduplicated from bridge_submit).
    const tools=(await client.listTools()).tools
    const listDesc=tools.find(t=>t.name==='bridge_list')!.description!
    expect(listDesc).toContain('[] 只代表当前会话没有登记')
    expect(listDesc).toContain('换过会话或重新配对过')
  })

  it('leaves simulation (desktop:) and ACP (isolated:) scopes unaffected and creates an additive index compatible with 0.2.15',async()=>{
    const file=journal()
    const store=new JobStore(file)
    cleanups.push(()=>store.close())
    const backend:Backend={async acquire(s){return s??'s'},run:async()=>({stopReason:'end_turn',text:'ok'})}

    const simA=new Runner(store,'desktop:s1',backend,{maxActive:1,simulation:true,session:'s1'})
    const simB=new Runner(store,'desktop:s2',backend,{maxActive:1,simulation:true,session:'s2'})
    const acpA=new Runner(store,'isolated:a',backend,{maxActive:1,simulation:true})
    const acpB=new Runner(store,'isolated:b',backend,{maxActive:1,simulation:true})
    cleanups.push(()=>simA.stop(),()=>simB.stop(),()=>acpA.stop(),()=>acpB.stop())

    expect(simA.submit('shared-id','hello','s1').requestId).toBe('shared-id')
    expect(simB.submit('shared-id','hello','s2').requestId).toBe('shared-id')
    expect(acpA.submit('shared-id','hello').requestId).toBe('shared-id')
    expect(acpB.submit('shared-id','hello').requestId).toBe('shared-id')
    await settle(16)

    // Verify jobs_by_request index exists, is used by the query plan, and preserves 0.2.15 schema compatibility.
    const raw=new DatabaseSync(file)
    try{
      const hasIndex=raw.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='jobs_by_request'").get()
      expect(hasIndex).toBeDefined()
      const plan=raw.prepare(
        "EXPLAIN QUERY PLAN SELECT 1 FROM jobs WHERE request_id = 'shared-id' AND scope >= 'live:' AND scope < 'live;' AND scope <> 'live:a' LIMIT 1",
      ).all().map(r=>String(r.detail)).join(' ')
      expect(plan).toContain('jobs_by_request')
      const v0215Count=raw.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE
        (type='table' AND name IN ('job_store_meta','jobs','reviewed_jobs','job_events')) OR
        (type='index' AND name IN ('jobs_by_scope','jobs_by_session','jobs_active','jobs_ended'))`).get()!.n
      expect(v0215Count).toBe(8)
      expect(raw.prepare("SELECT value FROM job_store_meta WHERE key='schema'").get()?.value).toBe('1')
    }finally{
      raw.close()
    }
  })

  it('desktop live host rejects cross-session duplicate requestId before checking session availability',async()=>{
    const file=journal()
    const db=new JobStore(file)
    cleanups.push(()=>db.close())
    db.create('live:other-session','dup-1','fp')

    let available=true
    const port:DesktopPort={
      live:true,scope:'live:',
      agent:{
        inspect:()=>({available,busy:false,provider:'smart-flash',model:'flash-1214',reason:available?undefined:'subscription-exhausted'}),
        run:async()=>({stopReason:'end_turn',text:'ok'}),
      },
      route:async()=>({}),snapshot:async()=>undefined,
    }
    let host!:ReturnType<typeof createDesktopHost>
    const f=await createDesktopFixture(async root=>{
      await root.plugin({inject:['typert','typertGateway','sessions','connection'],apply(ctx){host=createDesktopHost(ctx,port,db)}})
    })
    cleanups.push(()=>f.close())
    const {alias}=await host.control(f.sessionId,{kind:'enable',alias:'c02-live'})
    const connecting=connectLocal({name:alias,onCode:()=>{}})
    let pending=''
    await settle(16)
    while(!pending){pending=(await host.control(f.sessionId,{kind:'read'})).pending?.id??'';await new Promise(r=>setTimeout(r,20))}
    await host.control(f.sessionId,{kind:'pair',id:pending,accept:true,allowSend:true})
    const conn=await connecting
    cleanups.push(()=>conn.close())

    // Even though inspect() now reports subscription-exhausted, cross-session duplicate refuses first.
    available=false
    const {call}=await mcp(cmd=>conn.request(cmd),true)
    const res=await call('bridge_submit',{requestId:'dup-1',text:'重提'})
    expect(res.isError).toBe(true)
    expect(res.json.error.reason).toBe('REQUEST_USED_ELSEWHERE')
  })
})

describe('2 · mid-turn sent failures never say "not sent" or invite direct resubmission',()=>{
  it('keeps specific mid-turn codes with check-DSH wording, and never emits TURN_REFUSED or TURN_NOT_ENTERED after send',async()=>{
    const store=new JobStore(':memory:')
    cleanups.push(()=>store.close())
    const cases:Array<{result:{stopReason:string;text:string;code?:string;sent?:boolean};expectedError:string}>=[
      {result:{stopReason:'error',text:'no route',code:'SMART_FLASH_LIVE_NO_ROUTE',sent:true},expectedError:'SMART_FLASH_LIVE_NO_ROUTE'},
      {result:{stopReason:'error',text:'exhausted',code:'SUBSCRIPTION_EXHAUSTED',sent:true},expectedError:'SUBSCRIPTION_EXHAUSTED'},
      {result:{stopReason:'refusal',text:'bypass',code:'PERMISSION_BYPASS',sent:true},expectedError:'PERMISSION_BYPASS'},
      {result:{stopReason:'refusal',text:'effort',code:'EFFORT_NOT_SUPPORTED',sent:true},expectedError:'EFFORT_NOT_SUPPORTED'},
      {result:{stopReason:'refusal',text:'blocked',code:'DESKTOP_AGENT_ROUTE_BLOCKED',sent:true},expectedError:'DESKTOP_AGENT_ROUTE_BLOCKED'},
      {result:{stopReason:'refusal',text:'refused mid-turn',sent:true},expectedError:'TURN_FAILED'},
      {result:{stopReason:'refusal',text:'not entered?',code:'TURN_NOT_ENTERED',sent:true},expectedError:'TURN_FAILED'},
      // Unsent refusal keeps TURN_REFUSED / TURN_NOT_ENTERED.
      {result:{stopReason:'refusal',text:'pre-send refusal'},expectedError:'TURN_REFUSED'},
      {result:{stopReason:'refusal',text:'pre-send not entered',code:'TURN_NOT_ENTERED'},expectedError:'TURN_NOT_ENTERED'},
    ]
    const queue=[...cases]
    const backend:Backend={async acquire(s){return s!},run:async()=>queue.shift()!.result}
    const runner=new Runner(store,'live:s1',backend,{maxActive:1,simulation:false,session:'s1'})
    cleanups.push(()=>runner.stop())

    for(let i=0;i<cases.length;i++){
      const c=cases[i]!
      const job=runner.submit(`r-${i}`,'work','s1')
      while(runner.status(job.id).state==='queued'||runner.status(job.id).state==='running')await settle(8)
      const final=runner.status(job.id)
      expect(final.state).toBe('failed')
      expect(final.error).toBe(c.expectedError)
      if(c.result.sent){
        const row=DIAGNOSTIC_CATALOG.find(e=>e.code===final.error)
        expect(row,final.error).toBeDefined()
        expect(row!.text).not.toMatch(/没有发出/)
        expect(row!.text).not.toMatch(/再提交|作为新任务提交/)
        const report=diagnosticReport({job:final})
        expect(report.next.text).not.toMatch(/没有发出/)
        expect(report.next.text).not.toMatch(/再提交|作为新任务提交/)
      }
    }
  })
})

describe('5 · BRIDGE_CLOSING code and already-paired vs pending busy wording',()=>{
  it('maps desktop CLOSED errors to BRIDGE_CLOSING in Runner and MCP instead of BACKEND_ERROR',async()=>{
    const store=new JobStore(':memory:')
    cleanups.push(()=>store.close())
    const backend:Backend={
      async acquire(){throw Object.assign(Error('CLOSED'),{code:'BRIDGE_CLOSING'})},
      async run(){return {stopReason:'end_turn',text:'never'}},
    }
    const runner=new Runner(store,'live:closing',backend,{maxActive:1,simulation:false})
    cleanups.push(()=>runner.stop())
    const job=runner.submit('c-1','work')
    await settle(16)
    expect(runner.status(job.id)).toMatchObject({state:'failed',error:'BRIDGE_CLOSING'})

    // Also over real local-link into MCP.
    const name=`hb-closing-${process.pid}-${randomBytes(4).toString('hex')}`
    const server=await listenLocal({name,onPair:async()=>true,handle:async()=>{throw Object.assign(Error('CLOSED'),{code:'BRIDGE_CLOSING'})}})
    cleanups.push(()=>server.close())
    const conn=await connectLocal({name,onCode:()=>{}})
    cleanups.push(()=>conn.close())
    const {call}=await mcp(cmd=>conn.request(cmd),true)
    const res=await call('bridge_submit',{requestId:'c-2',text:'work'})
    expect(res.isError).toBe(true)
    expect(res.json.error.reason).toBe('BRIDGE_CLOSING')
    expect(res.json.error.message).toContain('桥接正在关闭')
  })

  it('distinguishes pending-confirmation busy from already-paired session message',async()=>{
    const db=new JobStore(':memory:')
    let fixture:DesktopFixture|undefined
    cleanups.push(async()=>{await fixture?.close();db.close()})
    fixture=await createDesktopFixture(async(host,studio)=>{
      await host.plugin({inject:['llm','agents','typert','typertGateway','connection','sessions'],apply(ctx){installDesktop(ctx,studio,db)}})
    })
    const panel=async(action:PanelAction={kind:'read'})=>
      parseView(await request(fixture!.client,fixture!.sessionId,action),fixture!.sessionId)
    const alias=(await panel({kind:'enable',alias:`pair-${randomUUID().slice(0,8)}`})).alias

    // 1. First client leaves a pending confirmation prompt.
    const c1=new DesktopClient('simulation')
    const c2=new DesktopClient('simulation')
    const c3=new DesktopClient('simulation')
    cleanups.push(()=>c1.close(),()=>c2.close(),()=>c3.close())
    const first=await c1.handle({kind:'pair',alias}) as {pending:boolean;code?:string}
    expect(first.pending).toBe(true)
    let pendingId=''
    while(!pendingId){pendingId=(await panel()).pending?.id??'';await new Promise(r=>setTimeout(r,20))}

    // While pending, c2 sees the waiting-for-confirmation message.
    const whilePending=await c2.handle({kind:'pair',alias}) as {paired:boolean;error?:string;ended?:{reason:string};message?:string}
    expect(whilePending).toMatchObject({
      paired:false,error:'E_LINK_BUSY',ended:{reason:'busy'},
      message:'另一个配对在等本人确认，请稍后再试。',
    })

    // 2. Approve c1; now the session has an active peer.
    await panel({kind:'pair',id:pendingId,accept:true,allowSend:false})
    while(!(await c1.handle({kind:'connection'}) as {paired:boolean}).paired)await new Promise(r=>setTimeout(r,20))

    // While already paired, c3 sees the already-paired message instead of the pending-confirmation message.
    const whilePaired=await c3.handle({kind:'pair',alias}) as {paired:boolean;error?:string;ended?:{reason:string};message?:string}
    expect(whilePaired).toMatchObject({
      paired:false,error:'E_LINK_BUSY',ended:{reason:'busy'},
      message:'这个会话已经连着另一个 T3，请先断开。',
    })
    expect(await c1.handle({kind:'connection'})).toMatchObject({paired:true})
  })
})

const FORBIDDEN_RESEND=/没有发出|重新提交|可重发/
function reasoningOnly(reasoning:string):Script{
  return async function*():AsyncIterable<StreamChunk>{
    yield {type:'block-start',index:0,blockType:'reasoning'}
    yield {type:'reasoning-delta',index:0,text:reasoning}
    yield {type:'block-end',index:0,block:{type:'reasoning',text:reasoning}}
    yield {type:'usage',usage:{inputTokens:11,outputTokens:3}}
    yield {type:'finish',reason:{kind:'stop'}}
  }
}

describe('A · OWNER_JOINED & EMPTY_ANSWER carry sent:true and never invite resubmission across runner, diagnostics, health, and mcp',()=>{
  it('live desktop-agent sets sent:true on EMPTY_ANSWER, OWNER_JOINED, and post-send SESSION_CLOSED; runner, diagnostics, health, and mcp never say unsent/resubmit',async()=>{
    const host:LiveHost=await openLiveHost()
    cleanups.push(()=>host.close())
    let bridge:DesktopAgent|undefined
    const fiber:Fiber=host.ctx.plugin({
      name:'harness-bridge-live(c06-a)',
      inject:['llm','sessions','agents'],
      apply(ctx:Context){bridge=liveDesktopAgent(ctx,()=>subscriptionsOf(ctx))},
    })
    await fiber

    // 1. EMPTY_ANSWER: reasoning-only reply after real send.
    await host.open('s-empty')
    host.go.script('s-empty',reasoningOnly('内部思考'))
    const emptyRes=await bridge!.run('s-empty','只思考不回答',never(),recorder().emit)
    expect(emptyRes).toMatchObject({stopReason:'error',code:TASK_CODES.EMPTY_ANSWER,sent:true})

    // 2. OWNER_JOINED: user steers while tool call is open.
    const joinedAgent=await host.open('s-joined')
    const gate=Promise.withResolvers<void>()
    host.go.script('s-joined',toolStep(gate.promise,'第一步'),answer('用户插话回答'))
    const joinedRun=bridge!.run('s-joined','桥任务',never(),recorder().emit)
    await vi.waitFor(()=>expect(host.go.sendsFor('s-joined')).toHaveLength(1))
    joinedAgent.steer(userMessage('我来插句话'))
    gate.resolve()
    const joinedRes=await joinedRun
    await joinedAgent.whenIdle()
    expect(joinedRes).toMatchObject({stopReason:'error',code:TASK_CODES.OWNER_JOINED,sent:true})

    // 3. Persist both through Runner into SQLite JobStore, then check runner, diagnostics, health, and MCP.
    const file=journal()
    const store=new JobStore(file)
    cleanups.push(()=>store.close())
    const results=[emptyRes,joinedRes]
    const runner=new Runner(store,'live:s-check',{
      acquire:async s=>s??'s-check',
      run:async()=>results.shift()!,
    },{maxActive:1,simulation:false,session:'s-check'})
    cleanups.push(()=>runner.stop())

    const healthReply={
      simulation:false,ready:true,target:'desktop',write:true,mode:'subscription',
      diagnostics:diagnose({
        host:{status:'loaded',source:'bridge',version:'0.2.16',flashAvailable:true,capabilities:[]},
        probe:{ok:true,reply:{simulation:false,ready:true,target:'desktop',write:true,mode:'subscription',flashAvailable:true}},
      }),
    }
    expect(healthReply.diagnostics.next).not.toMatch(FORBIDDEN_RESEND)

    for(const [reqId,expectedCode] of [['a-empty',TASK_CODES.EMPTY_ANSWER],['a-joined',TASK_CODES.OWNER_JOINED]] as const){
      const submitted=runner.submit(reqId,'work','s-check')
      await vi.waitFor(()=>expect(runner.status(submitted.id).state).toBe('failed'))
      const status=runner.status(submitted.id)
      const persisted=store.get('live:s-check',submitted.id)
      expect(persisted).toMatchObject({state:'failed',error:expectedCode})
      expect(status.activity.message).not.toMatch(FORBIDDEN_RESEND)

      const report=diagnosticReport({health:healthReply,job:status})
      expect(report.next.code).toBe(expectedCode)
      expect(report.next.text).not.toMatch(FORBIDDEN_RESEND)

      const {call}=await mcp(async()=>{throw Error(expectedCode)},true)
      const mcpErr=await call('bridge_submit',{requestId:`m-${reqId}`,text:'work'})
      expect(mcpErr.isError).toBe(true)
      expect(mcpErr.json.error.reason).toBe(expectedCode)
      expect(mcpErr.json.error.message).not.toMatch(FORBIDDEN_RESEND)
    }
  },25_000)
})

describe('B · busy session keeps queued job waiting up to deadline, then cancels with SESSION_BUSY',()=>{
  it('stays queued when backend.busy reports busy, sends once idle, and cancels with SESSION_BUSY when deadline expires',async()=>{
    const store=new JobStore(':memory:')
    cleanups.push(()=>store.close())
    let busy=true
    let sends=0
    const runner=new Runner(store,'live:s-busy',{
      acquire:async s=>s??'s-busy',
      busy:()=>busy,
      run:async()=>{sends++;return {stopReason:'end_turn',text:'ok'}},
    },{maxActive:1,maxQueued:1,timeoutMs:2000,simulation:false,session:'s-busy'})
    cleanups.push(()=>runner.stop())

    const job=runner.submit('b-1','work','s-busy')
    await new Promise(r=>setTimeout(r,120))
    expect(runner.status(job.id).state).toBe('queued')
    expect(sends).toBe(0)
    busy=false
    await vi.waitFor(()=>expect(runner.status(job.id).state).toBe('completed'))
    expect(sends).toBe(1)

    // When busy past the wait ceiling (both via backend.busy and via refusal/busy), ends cancelled/SESSION_BUSY.
    let shortBusy=true
    let shortSends=0
    const short=new Runner(store,'live:s-short',{
      acquire:async s=>s??'s-short',
      busy:()=>shortBusy,
      run:async()=>{shortSends++;return {stopReason:'end_turn',text:'resubmitted-ok'}},
    },{maxActive:1,maxQueued:1,timeoutMs:180,simulation:false,session:'s-short'})
    const shortFallback=new Runner(store,'live:s-fallback',{
      acquire:async s=>s??'s-fallback',
      run:async()=>({stopReason:'refusal',text:'busy',code:'busy'}),
    },{maxActive:1,maxQueued:1,timeoutMs:180,simulation:false,session:'s-fallback'})
    cleanups.push(()=>short.stop(),()=>shortFallback.stop())

    const j1=short.submit('b-2','work','s-short')
    const j2=shortFallback.submit('b-3','work','s-fallback')
    await vi.waitFor(()=>expect(short.status(j1.id).state).toBe('cancelled'),{timeout:2000})
    await vi.waitFor(()=>expect(shortFallback.status(j2.id).state).toBe('cancelled'),{timeout:2000})
    expect(short.status(j1.id).error).toBe('SESSION_BUSY')
    expect(shortFallback.status(j2.id).error).toBe('SESSION_BUSY')
    expect(shortSends).toBe(0)

    const report=diagnosticReport({job:short.status(j1.id)})
    expect(report.next.code).toBe('SESSION_BUSY')
    expect(report.next.text).toBe('等会话空闲超过了时限，没有发出。要继续，请换一个新的请求号再交。')
    expect(report.next.text).not.toContain('原请求号')

    // MCP bridge_status returns the cancelled job directly without applying mcp.ts's pre-registration
    // SESSION_BUSY advice; once idle, reusing the old requestId returns the same cancelled receipt,
    // while following the status guidance (a new requestId) genuinely submits and completes.
    const opts={canWrite:true,desktop:true,live:true,sessionId:'s-short',route:async()=>({})}
    const {call}=await mcp(cmd=>jobs(short,cmd,opts),true)
    const statusReply=await call('bridge_status',{id:j1.id})
    expect(statusReply.isError).toBe(false)
    expect(statusReply.json).toMatchObject({id:j1.id,state:'cancelled',error:'SESSION_BUSY'})
    expect(statusReply.text).not.toContain('用原 requestId')

    shortBusy=false
    const sameReq=await call('bridge_submit',{requestId:'b-2',text:'work'})
    expect(sameReq.isError).toBe(false)
    expect(sameReq.json).toMatchObject({id:j1.id,state:'cancelled',error:'SESSION_BUSY'})
    expect(shortSends).toBe(0)

    const freshReq=await call('bridge_submit',{requestId:'b-2-new',text:'work'})
    expect(freshReq.isError).toBe(false)
    expect(freshReq.json.id).not.toBe(j1.id)
    await vi.waitFor(()=>expect(short.status(freshReq.json.id).state).toBe('completed'),{timeout:2000})
    expect(short.status(freshReq.json.id).result).toBe('resubmitted-ok')
    expect(shortSends).toBe(1)

    // TOO_MANY_WAITS carried on LocalLinkError('E_LINK_BUSY', 'TOO_MANY_WAITS') keeps its specific reason.
    const {call:callBusy}=await mcp(async()=>{throw new LocalLinkError('E_LINK_BUSY','TOO_MANY_WAITS',{reason:'wait-lane-full'})},true)
    const cap=await callBusy('bridge_wait',{id:j1.id,until:'terminal',timeoutMs:1000})
    expect(cap.isError).toBe(true)
    expect(cap.json.error.reason).toBe('TOO_MANY_WAITS')
  })

  it('re-checks busy after transient journal contention in one pre-start loop and never retries post-start busy refusal',async()=>{
    const file=journal()
    const store=new JobStore(file,{busyTimeoutMs:1})
    const locker=new DatabaseSync(file)
    cleanups.push(()=>{try{if(locker.isTransaction)locker.exec('COMMIT')}catch{/* */};locker.close();store.close()})
    let busyChecks=0
    let sessionBusy=false
    let lockedRuns=0
    const runner=new Runner(store,'live:s-recheck',{
      acquire:async s=>s??'s-recheck',
      busy:()=>{
        busyChecks++
        if(busyChecks===1)locker.exec('BEGIN IMMEDIATE')
        return sessionBusy
      },
      run:async()=>{lockedRuns++;return {stopReason:'end_turn',text:'ok'}},
    },{maxActive:1,maxQueued:1,timeoutMs:2000,simulation:false,session:'s-recheck'})
    cleanups.push(()=>runner.stop())
    const job=runner.submit('b-recheck','work','s-recheck')
    await vi.waitFor(()=>expect(busyChecks).toBeGreaterThanOrEqual(2))
    sessionBusy=true
    locker.exec('COMMIT')
    await new Promise(r=>setTimeout(r,80))
    expect(store.get('live:s-recheck',job.id)?.state).toBe('queued')
    expect(lockedRuns).toBe(0)
    sessionBusy=false
    await vi.waitFor(()=>expect(runner.status(job.id).state).toBe('completed'))
    expect(lockedRuns).toBe(1)

    // Post-start refusal/busy without send finishes immediately as cancelled/SESSION_BUSY (no retry).
    let postCalls=0
    const post=new Runner(store,'live:s-post-busy',{
      acquire:async s=>s??'s-post-busy',
      busy:()=>false,
      run:async()=>{postCalls++;return {stopReason:'refusal',text:'busy',code:'busy'}},
    },{maxActive:1,maxQueued:1,timeoutMs:5000,simulation:false,session:'s-post-busy'})
    cleanups.push(()=>post.stop())
    const pj=post.submit('b-post','work','s-post-busy')
    await vi.waitFor(()=>expect(post.status(pj.id).state).toBe('cancelled'))
    expect(post.status(pj.id).error).toBe('SESSION_BUSY')
    expect(postCalls).toBe(1)
    expect(store.pendingReview('live:s-post-busy','s-post-busy')).toBeUndefined()

    // SESSION_CLOSED diagnostics must not tell the user to reopen a closed/deleted session.
    const closedRow=DIAGNOSTIC_CATALOG.find(e=>e.code==='SESSION_CLOSED')
    expect(closedRow?.text).not.toMatch(/重新打开原会话/)
    expect(closedRow?.text).toMatch(/核对结果.*不要直接重提/)
  })
})
