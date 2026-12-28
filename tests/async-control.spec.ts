/**
 * P2 · 异步控制：bridge_wait 的 until=terminal 与 bridge_route 的 sessionId。
 * 只用内存 SQLite、假后端、进程内 MCP 传输和现成的进程内 DSH 模拟夹具（临时目录、禁用 fetch）：
 * 不起子进程、不联网、不碰真实会话或桌面。
 */
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {Runner,type Backend} from '../src/runner.ts'
import {JobStore} from '../src/store.ts'
import {jobs,type RouteFn} from '../src/job-api.ts'
import {assertCommand} from '../src/commands.ts'
import {createServer} from '../src/mcp.ts'
import type {Command,Handle,Pick} from '../src/protocol.ts'
import {installDesktop} from '../src/desktop.ts'
import {DesktopClient} from '../src/desktop-client.ts'
import {request,parseView,type PanelAction} from '../src/client/remote.ts'
import {createDesktopFixture} from './desktop-fixture.ts'

const tick=()=>new Promise<void>(resolve=>setImmediate(resolve))
type Turn={session:string;signal:AbortSignal;emit:Parameters<Backend['run']>[3];finish:(stopReason:string,text?:string)=>void}
const opened:Array<{runner:Runner;store:JobStore}>=[]
const clients:Client[]=[]

afterEach(async()=>{
  for(const client of clients.splice(0))await client.close()
  for(const {runner,store} of opened.splice(0)){await runner.stop();store.close()}
  vi.useRealTimers()
})

/** A backend whose turns end only when the test says so. */
function harness(options:{maxActive?:number;cancelMs?:number;maxEventsPerJob?:number}={}){
  const store=new JobStore(':memory:',{maxEventsPerJob:options.maxEventsPerJob})
  const turns:Turn[]=[]
  let fresh=0
  const backend:Backend={
    async acquire(session){return session??`s-${++fresh}`},
    run(session,_text,signal,emit){
      return new Promise(resolve=>{
        turns.push({session,signal,emit,finish:(stopReason,text='done')=>resolve({stopReason,text})})
      })
    },
  }
  const runner=new Runner(store,'scope',backend,{maxActive:options.maxActive??2,cancelMs:options.cancelMs??5_000,timeoutMs:60_000})
  opened.push({runner,store})
  const turn=(i=0)=>{
    const t=turns[i]
    if(!t)throw Error(`turn ${i} has not started`)
    return t
  }
  return {runner,store,turns,turn}
}
/** Listeners on the runner's own change emitter: a finished wait must leave none behind. */
const listeners=(runner:Runner,id:string)=>runner['changed'].listenerCount(id)
function track(promise:Promise<unknown>){
  const state={settled:false}
  void promise.then(()=>{state.settled=true},()=>{state.settled=true})
  return state
}
/** The wait must be woken by the change itself, well before any deadline could fire. */
async function woken<T>(promise:Promise<T>):Promise<T>{
  const state=track(promise)
  for(let i=0;i<3&&!state.settled;i++)await tick()
  expect(state.settled,'woken by the change itself, not by its deadline').toBe(true)
  return promise
}

describe('bridge_wait until=terminal',()=>{
  it('leaves the default (and explicit) event mode as it was: first change, same reply, same cursor',async()=>{
    const h=harness()
    const job=h.runner.submit('ev-1','work')
    await tick()
    expect(h.runner.status(job.id)).toMatchObject({state:'running',lastSeq:1})
    for(const until of [undefined,'event'] as const){
      const mark=h.runner.status(job.id).lastSeq
      const pending=h.runner.wait(job.id,mark,5000,until)
      expect(listeners(h.runner,job.id)).toBe(1)
      h.turn().emit('progress',{count:mark})
      expect(await woken(pending)).toEqual({
        job:expect.objectContaining({state:'running',lastSeq:mark+1}),
        events:[expect.objectContaining({seq:mark+1,type:'progress',data:{count:mark}})],
        cursor:mark+1,
      })
      expect(listeners(h.runner,job.id)).toBe(0)
    }
    const ready=track(h.runner.wait(job.id,0,5000))
    await tick()
    expect(ready.settled).toBe(true)
    h.turn().finish('end_turn','ok')
    expect((await woken(h.runner.wait(job.id,3,5000,'terminal'))).job.state).toBe('completed')
  })

  it('sleeps through progress and returns the terminal receipt with every event after `after`',async()=>{
    const h=harness()
    const job=h.runner.submit('t-1','work')
    await tick()
    const pending=h.runner.wait(job.id,0,5000,'terminal')
    const state=track(pending)
    for(let i=0;i<5;i++){h.turn().emit('progress',{count:i});await tick()}
    expect(state.settled).toBe(false)
    expect(listeners(h.runner,job.id)).toBe(1)
    h.turn().finish('end_turn','final answer')
    const reply=await woken(pending)
    expect(reply.job).toMatchObject({state:'completed',result:'final answer',lastSeq:6})
    expect(reply.events.map(e=>e.seq)).toEqual([1,2,3,4,5,6])
    expect(reply.cursor).toBe(6)
    expect(reply).not.toHaveProperty('more')
    expect(reply).not.toHaveProperty('gap')
    expect(listeners(h.runner,job.id)).toBe(0)
  })

  it('keeps one deadline: progress neither ends the wait early nor pushes it back, and 15 s stays the cap',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    const h=harness()
    const job=h.runner.submit('t-2','work')
    await tick()
    const pending=h.runner.wait(job.id,1,1000,'terminal')
    const state=track(pending)
    vi.advanceTimersByTime(600);h.turn().emit('progress',{count:1});await tick()
    vi.advanceTimersByTime(399);h.turn().emit('progress',{count:2});await tick()
    expect(state.settled).toBe(false)
    vi.advanceTimersByTime(1);await tick()
    expect(state.settled).toBe(true)
    const reply=await pending
    expect(reply.job.state).toBe('running')
    expect(reply.events.map(e=>e.seq)).toEqual([2,3])
    expect(reply.cursor).toBe(3)
    expect(listeners(h.runner,job.id)).toBe(0)

    const long=h.runner.wait(job.id,3,60_000,'terminal')
    const capped=track(long)
    vi.advanceTimersByTime(14_999);h.turn().emit('progress',{count:3});await tick()
    expect(capped.settled).toBe(false)
    vi.advanceTimersByTime(1);await tick()
    expect((await long).events.map(e=>e.seq)).toEqual([4])
    expect(listeners(h.runner,job.id)).toBe(0)
  })

  it('does not hold up status or cancel; a pending stop is not terminal, the confirmed stop is',async()=>{
    const h=harness()
    const job=h.runner.submit('t-3','work')
    await tick()
    const pending=h.runner.wait(job.id,0,5000,'terminal')
    const state=track(pending)
    expect(h.runner.status(job.id).state).toBe('running')
    expect(h.runner.cancel(job.id).state).toBe('cancelling')
    await tick()
    expect(state.settled).toBe(false)
    expect(h.turn().signal.aborted).toBe(true)
    h.turn().finish('cancelled')
    const reply=await woken(pending)
    expect(reply.job.state).toBe('cancelled')
    expect(reply.job.error).toBeUndefined()
  })

  it('returns an unconfirmed stop as uncertain at once while the slot and the owner review stay held',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    const h=harness({maxActive:1,cancelMs:20})
    const a=h.runner.submit('u-1','work','one')
    const b=h.runner.submit('u-2','other','two')
    await tick()
    const pending=h.runner.wait(a.id,0,10_000,'terminal')
    expect(h.runner.cancel(a.id).state).toBe('cancelling')
    vi.advanceTimersByTime(20)
    expect((await woken(pending)).job).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
    await tick()
    // The worker never confirmed: its physical slot and session lock are still taken.
    expect(h.runner.status(b.id).state).toBe('queued')
    expect(h.turns).toHaveLength(1)
    expect(()=>h.runner.acknowledge(a.id)).toThrow('REVIEW_NOT_READY')
    expect(h.store.pendingReview('scope','one')).toBe(a.id)
    h.turn().finish('cancelled')
    await tick()
    expect(h.runner.status(a.id)).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
    expect(h.runner.status(b.id).state).toBe('running')
    h.runner.acknowledge(a.id)
    expect(h.store.pendingReview('scope','one')).toBeUndefined()
  })

  it('keeps refused, failed and unknown outcomes apart; only the unknown one holds its session',async()=>{
    const h=harness()
    const cases=[
      {stopReason:'refusal',text:'no',expected:{state:'failed',error:'TURN_REFUSED'},hold:false},
      {stopReason:'error',text:'partial',expected:{state:'failed',error:'TURN_FAILED'},hold:false},
      {stopReason:'max_tokens',text:'',expected:{state:'uncertain',error:'NO_CONFIRMED_ANSWER'},hold:true},
    ]
    for(const [i,c] of cases.entries()){
      const session=`outcome-${i}`
      const job=h.runner.submit(`o-${i}`,'work',session)
      await tick()
      const pending=h.runner.wait(job.id,0,5000,'terminal')
      h.turn(i).finish(c.stopReason,c.text)
      expect((await woken(pending)).job).toMatchObject(c.expected)
      expect(h.store.pendingReview('scope',session)).toBe(c.hold?job.id:undefined)
    }
  })

  it('pages a long terminal stream from `after` without skipping or repeating an event',async()=>{
    const h=harness()
    const job=h.runner.submit('p-1','work')
    await tick()
    const pending=h.runner.wait(job.id,0,5000,'terminal')
    for(let i=0;i<249;i++)h.turn().emit('progress',{count:i})
    h.turn().finish('end_turn','ok')
    const first=await woken(pending)
    expect(first.job).toMatchObject({state:'completed',lastSeq:250})
    expect(first).toMatchObject({cursor:100,more:true})
    expect(first.events).toHaveLength(100)
    const seen=first.events.map(e=>e.seq)
    let page=first
    while(page.more){
      page=await h.runner.wait(job.id,page.cursor,5000,'terminal')
      seen.push(...page.events.map(e=>e.seq))
    }
    expect(seen).toEqual(Array.from({length:250},(_,i)=>i+1))
    expect(page.cursor).toBe(250)
    expect(listeners(h.runner,job.id)).toBe(0)
  })

  it('reports the range lost to retention instead of moving the cursor past it silently',async()=>{
    const h=harness({maxEventsPerJob:5})
    const job=h.runner.submit('g-1','work')
    await tick()
    for(let i=0;i<11;i++)h.turn().emit('progress',{count:i})
    h.turn().finish('end_turn','ok')
    const reply=await woken(h.runner.wait(job.id,3,5000,'terminal'))
    expect(reply.job.state).toBe('completed')
    expect(reply.events.map(e=>e.seq)).toEqual([8,9,10,11,12])
    expect(reply).toMatchObject({cursor:12,gap:{from:4,to:7}})
    expect(reply).not.toHaveProperty('more')
    expect((await h.runner.wait(job.id,0,0)).gap).toEqual({from:1,to:7})
    expect(await h.runner.wait(job.id,9,0)).not.toHaveProperty('gap')
  })

  it('holds one listener per wait however much progress arrives, caps subscribers and releases them all',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    const h=harness()
    const job=h.runner.submit('l-1','work')
    await tick()
    const waits=Array.from({length:64},()=>h.runner.wait(job.id,0,1000,'terminal'))
    expect(listeners(h.runner,job.id)).toBe(64)
    await expect(h.runner.wait(job.id,0,1000,'terminal')).rejects.toThrow('TOO_MANY_SUBSCRIBERS')
    for(let i=0;i<20;i++)h.turn().emit('progress',{count:i})
    expect(listeners(h.runner,job.id)).toBe(64)
    vi.advanceTimersByTime(1000)
    const replies=await Promise.all(waits)
    expect(replies.every(r=>r.job.state==='running'&&r.cursor===21)).toBe(true)
    expect(listeners(h.runner,job.id)).toBe(0)
  })

  it('answers at once for a zero deadline or a finished job, and rejects an unknown job',async()=>{
    const h=harness()
    const job=h.runner.submit('z-1','work')
    await tick()
    expect((await h.runner.wait(job.id,0,0,'terminal')).job.state).toBe('running')
    h.turn().finish('end_turn','ok')
    await tick()
    const quick=h.runner.wait(job.id,0,15_000,'terminal')
    const state=track(quick)
    await tick()
    expect(state.settled).toBe(true)
    expect((await quick).job.state).toBe('completed')
    expect(listeners(h.runner,job.id)).toBe(0)
    await expect(h.runner.wait('missing',0,1000,'terminal')).rejects.toThrow('UNKNOWN_JOB')
  })
})

describe('job API: bridge_route sessionId',()=>{
  function recorder(reply:(pick:Pick|undefined,sessionId:string|undefined)=>unknown){
    const calls:unknown[][]=[]
    const route:RouteFn=async(...args)=>{calls.push(args);return reply(args[0],args[1])}
    return {route,calls}
  }

  it('keeps the original one-argument route call when no sessionId is named',async()=>{
    const h=harness()
    const acp=recorder(pick=>({sessionId:'default',fixed:pick}))
    const opts={canWrite:true,desktop:false,route:acp.route}
    expect(await jobs(h.runner,{kind:'route'},opts)).toEqual({sessionId:'default',fixed:undefined})
    expect(await jobs(h.runner,{kind:'route',pick:'go'},opts)).toEqual({sessionId:'default',fixed:'go'})
    expect(acp.calls).toEqual([[undefined],['go']])
    expect(acp.calls.map(args=>args.length)).toEqual([1,1])
    const desk=recorder(()=>({mode:'auto'}))
    const readOnly={canWrite:false,desktop:true,sessionId:'bound',route:desk.route}
    expect(await jobs(h.runner,{kind:'route'},readOnly)).toEqual({mode:'auto'})
    await expect(jobs(h.runner,{kind:'route',pick:'go'},readOnly)).rejects.toThrow('READ_ONLY')
    expect(desk.calls).toEqual([[undefined]])
  })

  it('passes the named session to the ACP route and refuses a reply about any other session',async()=>{
    const h=harness()
    const acp=recorder((pick,sessionId)=>({sessionId,fixed:pick??null}))
    const opts={canWrite:true,desktop:false,route:acp.route}
    expect(await jobs(h.runner,{kind:'route',sessionId:'s-7'},opts)).toEqual({sessionId:'s-7',fixed:null})
    expect(await jobs(h.runner,{kind:'route',pick:'ollama',sessionId:'s-7'},opts)).toEqual({sessionId:'s-7',fixed:'ollama'})
    expect(acp.calls).toEqual([[undefined,'s-7'],['ollama','s-7']])
    // A route that ignores the name, or answers without one, cannot pass for the named session.
    for(const wrong of [{sessionId:'s-8'},{mode:'auto'},null,'s-7']){
      const lax=recorder(()=>wrong)
      await expect(jobs(h.runner,{kind:'route',sessionId:'s-7'},{...opts,route:lax.route})).rejects.toThrow('SESSION_MISMATCH')
    }
  })

  it('refuses any sessionId on a desktop pairing before the route is touched, whatever the permission',async()=>{
    const h=harness()
    const desk=recorder(()=>({mode:'auto'}))
    for(const canWrite of [true,false])for(const pick of [undefined,'go'] as const)for(const sessionId of ['bound','other']){
      const expected=!canWrite&&pick!==undefined?'READ_ONLY':'BOUND_SESSION_ONLY'
      await expect(jobs(h.runner,{kind:'route',pick,sessionId},{canWrite,desktop:true,sessionId:'bound',route:desk.route}))
        .rejects.toThrow(expected)
    }
    expect(desk.calls).toEqual([])
  })

  it('checks sessionId like submit does and accepts nothing that could widen the route',async()=>{
    const h=harness()
    const acp=recorder((_pick,sessionId)=>({sessionId}))
    const opts={canWrite:true,desktop:false,route:acp.route}
    const bad:unknown[]=[
      ...['','../other','a/b','C:\\state','has space','x'.repeat(101),'s\n1',7,null,true,['s-1'],{id:'s-1'}]
        .map(sessionId=>({kind:'route',sessionId})),
      ...['model','provider','budget','amount','grant','cwd','path','root','env','profile','url']
        .map(field=>({kind:'route',sessionId:'s-1',[field]:'x'})),
      {kind:'route',pick:'official',sessionId:'s-1'},
    ]
    for(const value of bad){
      expect(()=>assertCommand(value)).toThrow('BAD_COMMAND')
      await expect(jobs(h.runner,value,opts)).rejects.toThrow('BAD_COMMAND')
    }
    expect(acp.calls).toEqual([])
    for(const sessionId of ['s-1','session.7','a:b_c-d','x'.repeat(100)])expect(()=>assertCommand({kind:'route',sessionId})).not.toThrow()
  })

  it('accepts only event or terminal for until and still hides the answer from a read-only pairing',async()=>{
    const h=harness()
    for(const until of ['done','TERMINAL','',1,true,null])expect(()=>assertCommand({kind:'wait',id:'job-1',until})).toThrow('BAD_COMMAND')
    for(const until of ['event','terminal'])expect(()=>assertCommand({kind:'wait',id:'job-1',after:0,timeoutMs:0,until})).not.toThrow()
    const job=h.runner.submit('ro-1','work','bound')
    await tick()
    await expect(jobs(h.runner,{kind:'wait',id:job.id,until:'terminal',timeoutMs:0},
      {canWrite:false,desktop:true,sessionId:'other',route:async()=>({})})).rejects.toThrow('UNKNOWN_JOB')
    const pending=jobs(h.runner,{kind:'wait',id:job.id,until:'terminal',timeoutMs:5000},
      {canWrite:false,desktop:true,sessionId:'bound',route:async()=>({})})
    h.turn().emit('progress',{count:1})
    await tick()
    h.turn().finish('end_turn','private answer')
    const reply=await woken(pending) as {job:Record<string,unknown>;events:unknown[]}
    expect(reply.job.state).toBe('completed')
    expect(reply.job).not.toHaveProperty('result')
    expect(reply.events).toHaveLength(2)
    expect(JSON.stringify(reply)).not.toContain('private answer')
  })
})

describe('MCP surface (in-process transport)',()=>{
  async function connect(handle:Handle){
    const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
    await createServer(handle).connect(serverSide)
    const client=new Client({name:'async-control-test',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
    clients.push(client)
    await client.connect(clientSide)
    return {client,call:(name:string,args:Record<string,unknown>={})=>client.callTool({name,arguments:args},{timeout:5_000})}
  }
  function resultText(result:CallToolResult){
    expect(result.content).toHaveLength(1)
    const block=result.content[0]
    if(block?.type!=='text')throw Error('expected one text block')
    return block.text
  }
  function value(result:CallToolResult):unknown{
    expect(result.isError).not.toBe(true)
    return JSON.parse(resultText(result))
  }

  it('keeps the same 10 strict tools and adds only optional until and sessionId',async()=>{
    const seen:Command[]=[]
    const {client,call}=await connect(async command=>{seen.push(command);return {command}})
    const {tools}=await client.listTools()
    expect(tools).toHaveLength(10)
    const schema=(name:string)=>tools.find(tool=>tool.name===name)?.inputSchema
    expect(schema('bridge_route')).toMatchObject({type:'object',additionalProperties:false,
      properties:{pick:{type:'string',minLength:1,maxLength:32},sessionId:{type:'string',maxLength:100}}})
    expect(schema('bridge_route')?.required??[]).toEqual([])
    expect(schema('bridge_wait')).toMatchObject({type:'object',additionalProperties:false,properties:{until:{enum:['event','terminal','any','all']}}})
    expect(schema('bridge_wait')?.required??[]).toEqual([])
    for(const args of [{sessionId:'session.7'},{pick:'go',sessionId:'s-1'}]){
      expect(value(await call('bridge_route',args))).toEqual({command:{kind:'route',...args}})
    }
    for(const args of [{id:'job-1',until:'terminal'},{id:'job-1',after:4,timeoutMs:0,until:'event'}]){
      expect(value(await call('bridge_wait',args))).toEqual({command:{kind:'wait',...args}})
    }
    const invalid:Array<[string,Record<string,unknown>]>=[
      ['bridge_route',{sessionId:'../other'}],['bridge_route',{sessionId:''}],['bridge_route',{sessionId:'x'.repeat(101)}],
      ['bridge_route',{sessionId:'s-1',model:'other'}],['bridge_route',{sessionId:'s-1',budget:1}],
      ['bridge_route',{sessionId:'s-1',cwd:'C:\\'}],['bridge_wait',{id:'job-1',until:'done'}],
      ['bridge_wait',{id:'job-1',until:'TERMINAL'}],['bridge_wait',{id:'job-1',until:true}],
    ]
    const before=seen.length
    for(const [name,args] of invalid)expect((await call(name,args)).isError,`${name} ${JSON.stringify(args)}`).toBe(true)
    expect(seen).toHaveLength(before)
  })

  it('maps the new refusals to fixed advice without echoing what was thrown',async()=>{
    let code=''
    const {call}=await connect(async()=>{throw Object.assign(Error(code),{detail:'fake-private-path'})})
    for(code of ['BOUND_SESSION_ONLY','SESSION_MISMATCH','UNKNOWN_SESSION','TOO_MANY_SUBSCRIBERS','ROUTE_UNAVAILABLE']){
      const result=await call('bridge_route',{sessionId:'s-1'})
      expect(result.isError).toBe(true)
      const text=resultText(result)
      const {error}=JSON.parse(text) as {error:{code:string;reason?:string;message:string}}
      expect(error).toMatchObject({code:'bridge_command_failed',reason:code})
      expect(error.message).toMatch(/\p{Script=Han}/u)
      expect(text).not.toContain('fake-private-path')
    }
  })

  it('serves status, cancel and route while a terminal bridge_wait is pending, then returns the confirmed stop',async()=>{
    const h=harness()
    const route:RouteFn=async(pick,sessionId)=>({sessionId:sessionId??'default',fixed:pick})
    const {call}=await connect(command=>jobs(h.runner,command,{canWrite:true,desktop:false,route}))
    const job=value(await call('bridge_submit',{requestId:'mcp-1',text:'work'})) as {id:string}
    await vi.waitFor(()=>expect(h.turns).toHaveLength(1))
    const pending=call('bridge_wait',{id:job.id,after:0,timeoutMs:15_000,until:'terminal'})
    const state=track(pending)
    await vi.waitFor(()=>expect(listeners(h.runner,job.id)).toBe(1))
    h.turn().emit('progress',{count:1})
    const running=value(await call('bridge_status',{id:job.id})) as {state:string;lastSeq:number;sessionId:string}
    expect(running).toMatchObject({state:'running',lastSeq:2})
    expect(value(await call('bridge_route',{sessionId:running.sessionId}))).toEqual({sessionId:running.sessionId})
    expect(value(await call('bridge_cancel',{id:job.id}))).toMatchObject({state:'cancelling'})
    expect(state.settled).toBe(false)
    h.turn().finish('cancelled')
    await vi.waitFor(()=>expect(state.settled).toBe(true),{timeout:2_000})
    const reply=value(await pending) as {job:{state:string};events:Array<{seq:number}>;cursor:number}
    expect(reply.job.state).toBe('cancelled')
    expect(reply.events).toEqual([])
    expect(reply.cursor).toBe(2)
    expect(listeners(h.runner,job.id)).toBe(0)
  })

  it('refuses a desktop sessionId with the fixed advice and never reaches the route',async()=>{
    const h=harness()
    let routed=0
    const {call}=await connect(command=>jobs(h.runner,command,{canWrite:true,desktop:true,sessionId:'bound',
      route:async()=>{routed++;return {mode:'auto'}}}))
    const refused=await call('bridge_route',{sessionId:'other'})
    expect(refused.isError).toBe(true)
    expect(JSON.parse(resultText(refused))).toMatchObject({error:{reason:'BOUND_SESSION_ONLY'}})
    expect(value(await call('bridge_route'))).toEqual({mode:'auto'})
    expect(routed).toBe(1)
  })
})

describe('desktop pairing over the local link',()=>{
  it('refuses a route sessionId at either permission and serves one terminal wait instead of a polling loop',async()=>{
    const db=new JobStore(':memory:')
    const client=new DesktopClient()
    const fixture=await createDesktopFixture(async(host,studio)=>{
      await host.plugin({inject:['llm','agents','typert','typertGateway','connection','sessions'],apply(ctx){installDesktop(ctx,studio,db)}})
    })
    try{
      const panel=async(action:PanelAction={kind:'read'})=>parseView(await request(fixture.client,fixture.sessionId,action),fixture.sessionId)
      const {alias}=await panel({kind:'enable',alias:'p2-'+crypto.randomUUID().slice(0,8)})
      const pair=async(allowSend:boolean)=>{
        const offer=await client.handle({kind:'pair',alias}) as {code:string}
        await expect.poll(async()=>(await panel()).pending?.code).toBe(offer.code)
        const pending=(await panel()).pending!
        await panel({kind:'pair',id:pending.id,accept:true,allowSend})
        await expect.poll(async()=>(await client.handle({kind:'connection'}) as {paired:boolean}).paired).toBe(true)
      }
      await pair(false)
      for(const sessionId of ['bound-session','other-session'])
        await expect(client.handle({kind:'route',sessionId})).rejects.toThrow('BOUND_SESSION_ONLY')
      expect(await client.handle({kind:'route'})).toMatchObject({simulation:true})
      await panel({kind:'disconnect'})
      await pair(true)
      await expect(client.handle({kind:'route',pick:'ollama',sessionId:'other-session'})).rejects.toThrow('BOUND_SESSION_ONLY')
      expect(await client.handle({kind:'route',pick:'ollama'})).toMatchObject({fixed:'ollama'})
      const ack=await client.handle({kind:'submit',requestId:'p2-desktop',text:'只测试模拟通路。'}) as {id:string}
      const reply=await client.handle({kind:'wait',id:ack.id,until:'terminal',timeoutMs:15_000}) as
        {job:{state:string;result?:string;lastSeq:number};events:Array<{seq:number}>;cursor:number;more?:true}
      expect(reply.job.state).toBe('completed')
      expect(reply.job.result).toContain('Ollama')
      expect(reply.events.map(e=>e.seq)).toEqual(Array.from({length:reply.job.lastSeq},(_,i)=>i+1))
      expect(reply.cursor).toBe(reply.job.lastSeq)
      expect(reply.more).toBeUndefined()
    }finally{client.close();await fixture.close();db.close()}
  })
})
