/**
 * P03 · 0.2.19 T3 side of "several jobs at once": bridge_submit sessionId "new" / a worker id,
 * list/status/wait/cancel/events across the main session and its workers, bridge_wait
 * {ids, until:"any"}, bridge_health `parallel`, the new reason codes and the wording an older
 * plugin gets. Real Runner and JobStore (in-memory SQLite) behind jobs(); the host's worker
 * access (P01 CONTRACT §2) is a stand-in: "new" leaves the session to the runner, whose backend
 * opens a fresh one (s-1, s-2…), and those are this binding's workers.
 */
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopHealth} from '../../../src/health-report.ts'
import {afterEach,describe,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {createServer} from '../../../src/mcp.ts'
import {jobs,type JobsOptions,type WorkerAccess} from '../../../src/job-api.ts'
import {assertCommand} from '../../../src/commands.ts'
import {Lanes,maskReadOnly} from '../../../src/desktop-client.ts'
import {MAX_BATCH,type Command,type Handle} from '../../../src/protocol.ts'
import type {Runner} from '../../../src/runner.ts'
import {closeAll,kit,tick} from './kit.ts'

const clients:Client[]=[]
afterEach(async()=>{
  for(const client of clients.splice(0))await client.close()
  await closeAll()
})

/** Stand-in for the host's worker access of main session `main` (sessions s-N are its workers). */
function workersOf(state:{fail?:string}={}){
  const calls:string[]=[]
  const owns=(sid:string)=>/^s-\d+$/.test(sid)
  const workers:WorkerAccess={
    target(sid){
      calls.push(sid)
      if(state.fail)throw Error(state.fail)
      if(sid==='new')return undefined
      if(owns(sid))return sid
      throw Error('BOUND_SESSION_ONLY')
    },
    owns,
  }
  return {workers,calls}
}

function setup(maxActive=8){
  const k=kit({maxActive}),runner=k.runner('live:main')
  const w=workersOf()
  const opts=(canWrite=true,withWorkers=true):JobsOptions=>({canWrite,desktop:true,live:true,sessionId:'main',
    route:async()=>({}),...(withWorkers?{workers:w.workers}:{})})
  return {k,runner,w,opts,run:(c:unknown,o=opts())=>jobs(runner,c,o) as Promise<any>}
}

describe('bridge_submit sessionId',()=>{
  it('"new" opens a worker; the receipt names its session once the job runs; its id continues there',async()=>{
    const {k,run,w}=setup()
    const r=await run({kind:'submit',requestId:'a',text:'task a',sessionId:'new'})
    expect(w.calls).toEqual(['new'])
    await tick()
    expect(await run({kind:'status',id:r.id})).toMatchObject({id:r.id,state:'running',sessionId:'s-1'})
    k.turn(0).finish('end_turn','answer a');await tick()
    const next=await run({kind:'submit',requestId:'a2',text:'continue a',sessionId:'s-1'})
    await tick()
    expect(await run({kind:'status',id:next.id})).toMatchObject({sessionId:'s-1',state:'running'})
    expect(w.calls).toEqual(['new','s-1'])
    // Same request id and text with "new" again: the original receipt, no second job.
    expect((await run({kind:'submit',requestId:'a',text:'task a',sessionId:'new'})).id).toBe(r.id)
  })
  it('any other session, or "new" on a plugin side without workers (0.2.18), stays BOUND_SESSION_ONLY',async()=>{
    const {run,opts,w}=setup()
    await expect(run({kind:'submit',requestId:'x',text:'t',sessionId:'other'})).rejects.toThrow('BOUND_SESSION_ONLY')
    await expect(run({kind:'submit',requestId:'x',text:'t',sessionId:'w-9'})).rejects.toThrow('BOUND_SESSION_ONLY')
    await expect(run({kind:'submit',requestId:'x',text:'t',sessionId:'new'},opts(true,false))).rejects.toThrow('BOUND_SESSION_ONLY')
    await expect(run({kind:'submit',requestId:'x',text:'t',sessionId:'main'},opts(true,false))).rejects.toThrow('BOUND_SESSION_ONLY')
    await expect(run({kind:'submit',requestId:'x',text:'t',sessionId:'new'},opts(false))).rejects.toThrow('READ_ONLY')
    expect(w.calls).toEqual(['other','w-9'])
  })
  it('the old form is unchanged: no sessionId goes to the main session; its own id means it too',async()=>{
    const {k,run,w}=setup()
    const r=await run({kind:'submit',requestId:'m',text:'main task'})
    const again=await run({kind:'submit',requestId:'m2',text:'main again',sessionId:'main'})
    await tick()
    expect(await run({kind:'status',id:r.id})).toMatchObject({sessionId:'main'})
    expect(await run({kind:'status',id:again.id})).toMatchObject({state:'queued'})
    expect(k.turns.map(t=>t.session)).toEqual(['main'])
    expect(w.calls).toEqual([])
  })
  it('host refusals keep their codes',async()=>{
    const k=kit(),runner=k.runner('live:main')
    for(const code of ['PARALLEL_OFF','QUEUE_FULL','SESSION_BUSY','OWNER_JOINED']){
      const w=workersOf({fail:code})
      await expect(jobs(runner,{kind:'submit',requestId:'p',text:'t',sessionId:'new'},
        {canWrite:true,desktop:true,live:true,sessionId:'main',route:async()=>({}),workers:w.workers})).rejects.toThrow(code)
    }
  })
})

describe('list, status, wait, cancel and events cover the main session and its workers',()=>{
  it('keeps queued workers with their remembered grant even before a session id is assigned',async()=>{
    const k=kit({maxActive:4})
    const r=k.runner('live:main',undefined,{session:'main',workers:{slots:()=>1,maxQueued:8}})
    const manual:JobsOptions={canWrite:true,desktop:true,live:true,sessionId:'main',route:async()=>({})}
    const device={...manual,workers:workersOf().workers}
    const send=(requestId:string)=>jobs(r,{kind:'submit',requestId,sessionId:'new',text:'work'},device)
    await send('working')
    const {id}=await send('queued-worker') as {id:string}
    await tick()
    expect(k.turn(0).session).toBe('s-1')
    expect(await jobs(r,{kind:'list',open:true},device)).toContainEqual(expect.objectContaining({id,state:'queued'}))
    for(const canWrite of [true,false]){
      const main={...manual,canWrite}
      for(const c of [{kind:'list'},{kind:'list',open:true},{kind:'list',requestId:'queued-worker'}]){
        expect(await jobs(r,c,main)).toEqual([])
      }
      for(const c of [{kind:'status',id},{kind:'list',open:true,afterId:id},{kind:'wait',id,timeoutMs:0}]){
        await expect(jobs(r,c,main)).rejects.toThrow('UNKNOWN_JOB')
      }
    }
    await expect(jobs(r,{kind:'cancel',id},manual)).rejects.toThrow('UNKNOWN_JOB')
    expect(await jobs(r,{kind:'cancel',id},device)).toMatchObject({id,state:'cancelled'})
    expect(k.turns).toHaveLength(1)
  })

  it('worker jobs are visible to the main binding, hidden without workers; read-only stays masked',async()=>{
    const {run,opts,runner}=setup()
    const main=await run({kind:'submit',requestId:'m1',text:'main'})
    const a=await run({kind:'submit',requestId:'w1',text:'one',sessionId:'new'})
    const foreign=runner.submit('f1','someone else','foreign')
    await tick()
    const listed=(await run({kind:'list'}) as Array<{id:string}>).map(j=>j.id)
    expect(listed).toEqual(expect.arrayContaining([main.id,a.id]))
    expect(listed).not.toContain(foreign.id)
    expect(await run({kind:'status',id:a.id})).toMatchObject({sessionId:'s-1'})
    expect(await run({kind:'events',id:a.id})).toBeInstanceOf(Array)
    expect((await run({kind:'wait',id:a.id,timeoutMs:0})).job).toMatchObject({id:a.id})
    expect((await run({kind:'status',ids:[a.id,foreign.id]})).items.map((i:{ok:boolean})=>i.ok)).toEqual([true,false])
    await expect(run({kind:'status',id:foreign.id})).rejects.toThrow('UNKNOWN_JOB')
    // Without the host's worker list (a 0.2.18 plugin) a worker job is another session's.
    await expect(run({kind:'status',id:a.id},opts(true,false))).rejects.toThrow('UNKNOWN_JOB')
    const ro=await run({kind:'status',id:a.id},opts(false))
    expect(ro).toMatchObject({id:a.id,requestId:null});expect(ro).not.toHaveProperty('result')
    expect(await run({kind:'cancel',id:a.id})).toMatchObject({id:a.id})
  })
})

describe('bridge_wait {ids, until:"any"}',()=>{
  it('returns when the first job ends: done with its answer, the rest as id and state',async()=>{
    const {k,run}=setup()
    const ids=[]
    for(const n of [1,2,3])ids.push((await run({kind:'submit',requestId:`r${n}`,text:`t${n}`,sessionId:'new'})).id)
    await tick()
    const started=Date.now()
    const waiting=run({kind:'wait',ids,until:'any',timeoutMs:5_000})
    setTimeout(()=>k.turn(1).finish('end_turn','answer 2'),50)
    const reply=await waiting
    expect(Date.now()-started).toBeLessThan(2_000)
    expect(reply.done).toEqual([expect.objectContaining({id:ids[1],state:'completed',result:'answer 2',sessionId:'s-2'})])
    expect(reply.running).toEqual([{id:ids[0],state:'running'},{id:ids[2],state:'running'}])
    expect(reply).not.toHaveProperty('errors')
    // until defaults to "any" with ids; ended jobs answer at once.
    expect((await run({kind:'wait',ids})).done).toHaveLength(1)
  })
  it('an unknown or foreign id returns at once as an error item; timeout returns everything still running',async()=>{
    const {run,runner}=setup()
    const a=await run({kind:'submit',requestId:'r',text:'t',sessionId:'new'})
    const foreign=runner.submit('f','x','foreign')
    await tick()
    const tErr=Date.now()
    expect(await run({kind:'wait',ids:[a.id,'nope',foreign.id],until:'any',timeoutMs:5_000}))
      .toEqual({done:[],running:[{id:a.id,state:'running'}],errors:[{id:'nope',error:'UNKNOWN_JOB'},{id:foreign.id,error:'UNKNOWN_JOB'}]})
    expect(Date.now()-tErr).toBeLessThan(1_000)
    const t0=Date.now()
    expect(await run({kind:'wait',ids:[a.id],until:'any',timeoutMs:150})).toEqual({done:[],running:[{id:a.id,state:'running'}]})
    expect(Date.now()-t0).toBeGreaterThanOrEqual(100)
  })
  it('running entries carry whitelisted waiting reason and queue position/ahead without leaking free text',async()=>{
    const k=kit({maxActive:4})
    const runner=k.runner('live:main','main',{workers:{slots:()=>1,maxQueued:8}})
    const w=workersOf()
    const run=(c:unknown)=>jobs(runner,c,{canWrite:true,desktop:true,live:true,sessionId:'main',route:async()=>({}),workers:w.workers}) as Promise<any>
    const j1=await run({kind:'submit',requestId:'w-run',text:'first',sessionId:'new'})
    const j2=await run({kind:'submit',requestId:'w-q1',text:'second',sessionId:'new'})
    const j3=await run({kind:'submit',requestId:'w-q2',text:'third',sessionId:'new'})
    await tick()
    // Emit a subscription rate_limited wait on the running job.
    const since=Date.now()-500,until=Date.now()+20_000
    k.turn(0).emit('wait',{state:'waiting',reason:'rate_limited',route:'go',since,until})
    const reply=await run({kind:'wait',ids:[j1.id,j2.id,j3.id],until:'any',timeoutMs:0})
    expect(reply.done).toEqual([])
    expect(reply.running).toHaveLength(3)
    expect(reply.running[0]).toEqual({id:j1.id,state:'running',waiting:{reason:'rate_limited',route:'go',since,until}})
    expect(reply.running[1]).toMatchObject({id:j2.id,state:'queued',waiting:{reason:'worker_slot',since:expect.any(Number)},position:1,ahead:0})
    expect(reply.running[2]).toMatchObject({id:j3.id,state:'queued',waiting:{reason:'worker_slot',since:expect.any(Number)},position:2,ahead:1})
    // Read-only also gets fixed codes and numbers only, never text/secrets.
    const roReply=await jobs(runner,{kind:'wait',ids:[j1.id,j2.id],until:'any',timeoutMs:0},{canWrite:false,desktop:true,live:true,sessionId:'main',route:async()=>({}),workers:w.workers}) as any
    expect(roReply.running[0].waiting).toEqual({reason:'rate_limited',route:'go',since,until})
    expect(roReply.running[1]).toMatchObject({id:j2.id,state:'queued',position:1,ahead:0})
    expect(JSON.stringify(roReply)).not.toMatch(/first|second|third/)
    // Malformed / secret fields on status.waiting are stripped by waitAny whitelist.
    const origStatus=runner.status.bind(runner)
    ;(runner as unknown as {status:(id:string)=>unknown}).status=(id:string)=>({
      ...origStatus(id),
      waiting:{reason:'capacity',route:'sk-secret-route',since,until,extra:'leak-me'},
      position:2,
      ahead:1,
    })
    const sanitized=await run({kind:'wait',ids:[j1.id],until:'any',timeoutMs:0})
    expect(sanitized.running).toEqual([{id:j1.id,state:'running',waiting:{reason:'capacity',since,until},position:2,ahead:1}])
    expect(JSON.stringify(sanitized)).not.toMatch(/sk-secret-route|leak-me/)
  })
  it('read-only: ended jobs without answer or request id',async()=>{
    const {k,run,opts}=setup()
    const a=await run({kind:'submit',requestId:'secret-req',text:'t',sessionId:'new'})
    await tick();k.turn(0).finish('end_turn','private');await tick()
    const reply=await run({kind:'wait',ids:[a.id],until:'any'},opts(false))
    expect(reply.done[0]).toMatchObject({id:a.id,state:'completed',requestId:null})
    expect(JSON.stringify(reply)).not.toContain('private')
    // Connector-side parity for an older plugin that does not mask.
    expect(maskReadOnly({kind:'wait',ids:[a.id],until:'any'},{done:[{id:a.id,requestId:'secret-req',result:'private'}],running:[]}))
      .toEqual({done:[{id:a.id,requestId:null}],running:[]})
  })
  it('rules: ids xor id, 1–32 distinct ids, no after, until only "any"; the single-id form is unchanged',()=>{
    const rule=(v:unknown)=>{try{assertCommand(v);return 'ok'}catch(e){return (e as {code?:string}).code??(e as Error).message}}
    expect(rule({kind:'wait',ids:['a','b'],until:'any'})).toBe('ok')
    expect(rule({kind:'wait',ids:['a']})).toBe('ok')
    expect(rule({kind:'wait',id:'a',ids:['a']})).toBe('ID_OR_IDS')
    expect(rule({kind:'wait'})).toBe('ID_OR_IDS')
    expect(rule({kind:'wait',ids:Array.from({length:MAX_BATCH+1},(_,i)=>`j${i}`)})).toBe('BATCH_SIZE')
    expect(rule({kind:'wait',ids:['a','a']})).toBe('BATCH_DUPLICATE')
    expect(rule({kind:'wait',ids:['a'],after:2})).toBe('WAIT_ANY_ONLY')
    expect(rule({kind:'wait',ids:['a'],until:'terminal'})).toBe('WAIT_ANY_ONLY')
    expect(rule({kind:'wait',id:'a',until:'any'})).toBe('BAD_COMMAND')
    for(const old of [{kind:'wait',id:'a'},{kind:'wait',id:'a',after:3,timeoutMs:0,until:'event'},{kind:'wait',id:'a',until:'terminal'}])
      expect(rule(old)).toBe('ok')
  })
  it('the connector never merges two different ids-waits into one request',async()=>{
    const sent:unknown[]=[]
    const link={lanes:{control:4,wait:4},request:async(body:unknown)=>{sent.push(body);return {done:[],running:[]}}}
    const lanes=new Lanes(link as never)
    await Promise.all([lanes.send({kind:'wait',ids:['a'],until:'any'},1000),lanes.send({kind:'wait',ids:['b'],until:'any'},1000)])
    expect(sent).toHaveLength(2)
  })
})

describe('bridge_health parallel',()=>{
  const reply=(parallel?:unknown)=>({simulation:false,ready:true,target:'desktop',write:true,mode:'subscription',paired:true,subscriptionOnly:true,
    ...(parallel===undefined?{}:{parallel})})
  const health=(answer:unknown)=>createDesktopHealth({handle:async()=>answer},
    {home:()=>mkdtempSync(join(tmpdir(),'p03-health-')),probes:{alive:()=>false,bootedAt:()=>0,read:()=>undefined}})()
  it('passes the plugin summary as numbers and a flag only; an older plugin reads supported:false',async()=>{
    expect((await health(reply({enabled:true,max:4,running:3,queued:2,title:'T3 · 私密任务',sessions:['s-1']}))).parallel)
      .toEqual({enabled:true,max:4,running:3,queued:2})
    expect((await health(reply({enabled:'yes',max:-1,running:1e9}))).parallel).toEqual({enabled:false,max:0,running:0,queued:0})
    expect((await health(reply())).parallel).toEqual({enabled:false,max:0,running:0,queued:0,supported:false})
    // Not linked: the client's own snapshot, no summary.
    expect(await health({paired:false,pending:false})).not.toHaveProperty('parallel')
  })
})

async function connect(handle:Handle){
  const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
  await createServer(handle,true).connect(serverSide)
  const client=new Client({name:'p03-parallel',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  clients.push(client)
  await client.connect(clientSide)
  const call=async(name:string,args:Record<string,unknown>={})=>{
    const r=await client.callTool({name,arguments:args},{timeout:30_000}) as CallToolResult
    const block=r.content[0]
    return {isError:r.isError===true,json:JSON.parse(block?.type==='text'?block.text:'null')}
  }
  return {client,call}
}

describe('MCP: new codes and an older plugin',()=>{
  it('PARALLEL_OFF and WORKER_UNAVAILABLE carry advice; "new" refused as BOUND_SESSION_ONLY means an old plugin',async()=>{
    for(const [code,words] of [['PARALLEL_OFF','不能另开会话'],['WORKER_UNAVAILABLE','没建成工作会话']] as const){
      const {call}=await connect(async()=>{throw Error(code)})
      const r=await call('bridge_submit',{requestId:'q',text:'t',sessionId:'new'})
      expect(r.json.error).toMatchObject({reason:code});expect(r.json.error.message).toContain(words)
    }
    const old=await connect(async()=>{throw Error('BOUND_SESSION_ONLY')})
    const r=await old.call('bridge_submit',{requestId:'q',text:'t',sessionId:'new'})
    expect(r.json.error).toMatchObject({reason:'BOUND_SESSION_ONLY',message:expect.stringContaining('请用户升级 DSH 里的 Bridge 插件')})
    const other=await old.call('bridge_submit',{requestId:'q',text:'t',sessionId:'other'})
    expect(other.json.error.message).toContain('不要只去掉 sessionId')
    // 0.2.17/0.2.18 plugins return ACTION_NOT_ALLOWED for sessionId:"new" (normal text -> old-plugin hint; slash text keeps ACTION_NOT_ALLOWED).
    const oldAction=await connect(async()=>{throw Error('ACTION_NOT_ALLOWED')})
    const oldNew=await oldAction.call('bridge_submit',{requestId:'q-old',text:'普通任务',sessionId:'new'})
    expect(oldNew.json.error).toMatchObject({reason:'ACTION_NOT_ALLOWED',message:expect.stringContaining('请用户升级 DSH 里的 Bridge 插件')})
    const oldSlash=await oldAction.call('bridge_submit',{requestId:'q-slash',text:'  /help',sessionId:'new'})
    expect(oldSlash.json.error).toMatchObject({reason:'ACTION_NOT_ALLOWED',message:expect.stringContaining('开头不能是 /')})
    // 0.2.15 also gives this code to a view-only link: say so before blaming the version.
    const oldPlain=await oldAction.call('bridge_submit',{requestId:'q-plain',text:'普通任务'})
    expect(oldPlain.json.error).toMatchObject({reason:'ACTION_NOT_ALLOWED',message:expect.stringMatching(/是否允许发送任务.*已经允许.*插件太旧/)})
    // WORKER_UNAVAILABLE must not push context-dependent work into the main session; ROUTE_REFUSED guides to bridge_route.
    const wu=await connect(async()=>{throw Error('WORKER_UNAVAILABLE')})
    const wuReply=await wu.call('bridge_submit',{requestId:'q-wu',text:'t',sessionId:'new'})
    expect(wuReply.json.error.message).toContain('不要往主会话补发需要上文的活')
    expect(wuReply.json.error.message).toContain('sessionId:"new"')
    const rr=await connect(async()=>{throw Error('ROUTE_REFUSED')})
    const rrReply=await rr.call('bridge_route',{pick:'bad-name'})
    expect(rrReply.json.error).toMatchObject({reason:'ROUTE_REFUSED',message:expect.stringContaining('bridge_route')})
    // Tool descriptions stay compact (at least 400 chars shorter than 0.4.86 baseline 6125) and document queue/unarchive/wait rules.
    const {tools}=await old.client.listTools()
    expect(JSON.stringify(tools).length).toBeLessThanOrEqual(5725)
    const submitDesc=tools.find(t=>t.name==='bridge_submit')!.description!
    expect(submitDesc).toContain('排队不丢')
    expect(submitDesc).toContain('自动取消归档')
    const waitDesc=tools.find(t=>t.name==='bridge_wait')!.description!
    expect(waitDesc).toContain('all')
    expect(waitDesc).toContain('any')
    const routeDesc=tools.find(t=>t.name==='bridge_route')!.description!
    expect(routeDesc).toContain('并行工作会话')
    expect(routeDesc).not.toContain('不影响')
  })
  it('bridge_wait until:"all" collects all ids in one call via host until:"any", returns early on uncertain/OWNER_JOINED, and ids defaults to 55 s while single-id stays 15 s',async()=>{
    // 1. Collects 3 jobs across 2 host `until:"any"` rounds without changing host protocol.
    const hostSeen:Command[]=[]
    let step=0
    const {call}=await connect(async c=>{
      hostSeen.push(c)
      if(++step===1)return {done:[{id:'a',state:'completed',result:'A'}],running:[{id:'b',state:'running'},{id:'c',state:'queued'}]}
      return {done:[{id:'b',state:'failed',error:'TURN_FAILED'},{id:'c',state:'completed',result:'C'}],running:[]}
    })
    const allRes=await call('bridge_wait',{ids:['a','b','c'],until:'all'})
    expect(allRes.isError).toBe(false)
    expect(allRes.json).toEqual({
      done:[{id:'a',state:'completed',result:'A'},{id:'b',state:'failed',error:'TURN_FAILED'},{id:'c',state:'completed',result:'C'}],
      running:[],
    })
    expect(hostSeen.every(c=>c.kind==='wait'&&c.until==='any')).toBe(true)
    expect(hostSeen).toHaveLength(2)
    // A confirmed stop is still an unknown outcome, but the owner has already acted.
    const reviewed={id:'a',state:'uncertain',reviewed:true,activity:{action:'none'}}
    const calls:Command[]=[]
    const resumed=await connect(async c=>{
      calls.push(c)
      return calls.length===1?{done:[reviewed],running:[{id:'b',state:'running'}]}
        :{done:[{id:'b',state:'completed',result:'B'}],running:[]}
    })
    const collected=await resumed.call('bridge_wait',{ids:['a','b'],until:'all'})
    expect(calls).toMatchObject([{kind:'wait',ids:['a','b']},{kind:'wait',ids:['b']}])
    expect(collected.json).toEqual({done:[reviewed,{id:'b',state:'completed',result:'B'}],running:[]})
    // 2. Returns early when one job hits OWNER_JOINED or uncertain, listing remaining in running.
    for(const early of [{id:'a',state:'failed',error:'OWNER_JOINED'},{id:'a',state:'uncertain'}]){
      let hits=0
      const {call:cEarly}=await connect(async()=>{hits++;return {done:[early],running:[{id:'b',state:'running'}]}})
      const r=await cEarly('bridge_wait',{ids:['a','b'],until:'all'})
      expect(hits).toBe(1)
      expect(r.json).toEqual({done:[early],running:[{id:'b',state:'running'}]})
    }
    // 2b. Mixing an unknown id into until:"all" returns immediately instead of waiting a full 15 s round.
    {
      const {runner,opts}=setup()
      const slow=await jobs(runner,{kind:'submit',requestId:'mix-slow',text:'slow',sessionId:'new'},opts()) as {id:string}
      await tick()
      const {call:cMix}=await connect(c=>jobs(runner,c,opts()))
      const tMix=Date.now()
      const rMix=await cMix('bridge_wait',{ids:[slow.id,'missing-id'],until:'all',timeoutMs:15_000})
      expect(Date.now()-tMix).toBeLessThan(1_000)
      expect(rMix.isError).toBe(false)
      expect(rMix.json).toEqual({
        done:[],
        running:[{id:slow.id,state:'running'}],
        errors:[{id:'missing-id',error:'UNKNOWN_JOB',message:expect.stringContaining('找不到这个任务')}],
      })
    }
    // 2c. Progress notification includes Chinese wait reason and queue position from running[].
    {
      const progress:string[]=[]
      let stepP=0
      const {client:cProg}=await connect(async()=>{
        if(++stepP===1){
          return {
            done:[{id:'p1',state:'completed',result:'ok1'}],
            running:[
              {id:'p2',state:'running',waiting:{reason:'rate_limited',route:'go',since:Date.now()-1000}},
              {id:'p3',state:'queued',waiting:{reason:'worker_slot',since:Date.now()-500},position:2,ahead:1},
            ],
          }
        }
        return {done:[{id:'p2',state:'completed',result:'ok2'},{id:'p3',state:'completed',result:'ok3'}],running:[]}
      })
      const rProg=await cProg.callTool(
        {name:'bridge_wait',arguments:{ids:['p1','p2','p3'],until:'all'}},
        {timeout:5_000,onprogress:(p:{message?:string})=>{if(p.message)progress.push(p.message)}},
      ) as CallToolResult
      expect(rProg.isError).not.toBe(true)
      expect(progress).toHaveLength(1)
      expect(progress[0]).toContain('限流中')
      expect(progress[0]).toContain('排队等名额')
      expect(progress[0]).toContain('排第 2')
    }
    // 3. Invalid combinations refused before Handle.
    expect((await call('bridge_wait',{id:'a',until:'all'})).json.error.reason).toBe('BAD_COMMAND')
    expect((await call('bridge_wait',{ids:['a'],after:1,until:'all'})).json.error.reason).toBe('WAIT_ANY_ONLY')
    // 4. Single-id wait without timeoutMs keeps original 15 s (1 host round); ids without timeoutMs defaults to 55 s (loops past 15 s).
    const singleSeen:Command[]=[]
    const {call:cSingle}=await connect(async c=>{
      singleSeen.push(c)
      await new Promise(r=>setTimeout(r,20))
      return {job:{id:'s1',state:'running',lastSeq:1},events:[],cursor:1}
    })
    await cSingle('bridge_wait',{id:'s1',until:'terminal'})
    expect(singleSeen).toEqual([{kind:'wait',id:'s1',until:'terminal'}])
    const idsSeen:Command[]=[]
    let round=0
    const {call:cIds}=await connect(async c=>{
      idsSeen.push(c)
      if(++round<2){await new Promise(r=>setTimeout(r,15_050));return {done:[],running:[{id:'m1',state:'running'}]}}
      return {done:[{id:'m1',state:'completed',result:'ok'}],running:[]}
    })
    const mRes=await cIds('bridge_wait',{ids:['m1'],until:'any'})
    expect(mRes.json).toEqual({done:[{id:'m1',state:'completed',result:'ok'}],running:[]})
    expect(idsSeen).toHaveLength(2)
    expect(idsSeen[0]).toEqual({kind:'wait',ids:['m1'],until:'any'})
    expect(idsSeen[1]).toMatchObject({kind:'wait',ids:['m1'],until:'any',timeoutMs:15_000})
  },30_000)
  it('bridge_wait ids: an older plugin refusing the new arguments asks for an upgrade, not a resubmit',async()=>{
    const seen:Command[]=[]
    const {call}=await connect(async c=>{seen.push(c);throw Error('BAD_COMMAND')})
    const r=await call('bridge_wait',{ids:['a','b'],until:'any'})
    expect(r.json.error.message).toContain('不要重发')
    expect(r.json.error).toMatchObject({reason:'BAD_COMMAND',message:expect.stringContaining('请用户升级 DSH 里的 Bridge 插件')})
    expect(seen).toEqual([{kind:'wait',ids:['a','b'],until:'any'}])
    // Ids that cannot be read come back with advice.
    const known=await connect(async()=>({done:[],running:[],errors:[{id:'x',error:'UNKNOWN_JOB'}]}))
    expect((await known.call('bridge_wait',{ids:['x'],until:'any'})).json.errors)
      .toEqual([{id:'x',error:'UNKNOWN_JOB',message:expect.stringContaining('找不到这个任务')}])
    // Refused here, before Handle, with the rule named.
    expect((await call('bridge_wait',{ids:['a'],after:1})).json.error.reason).toBe('WAIT_ANY_ONLY')
    expect(seen).toHaveLength(1)
  })
  it('bridge_wait ids with a long timeoutMs repeats ≤15 s rounds until one job ends',async()=>{
    const rounds:Command[]=[]
    const progress:string[]=[]
    let n=0
    const {client}=await connect(async c=>{
      rounds.push(c)
      if(++n<2){await new Promise(r=>setTimeout(r,(c as {timeoutMs:number}).timeoutMs));return {done:[],running:[{id:'a',state:'running',waiting:{reason:'capacity',route:'go',since:Date.now()-1000}}]}}
      return {done:[{id:'a',state:'completed',result:'ok'}],running:[]}
    })
    const res=await client.callTool(
      {name:'bridge_wait',arguments:{ids:['a'],until:'any',timeoutMs:16_000}},
      {timeout:30_000,onprogress:(p:{message?:string})=>{if(p.message)progress.push(p.message)}},
    ) as CallToolResult
    const block=res.content[0]
    expect(JSON.parse(block?.type==='text'?block.text:'null')).toEqual({done:[{id:'a',state:'completed',result:'ok'}],running:[]})
    expect(progress).toHaveLength(1)
    expect(progress[0]).toContain('等订阅空闲')
    // A full 15 s round with nothing ended, then the rest of the budget.
    expect(rounds.map(c=>(c as {timeoutMs:number}).timeoutMs)).toEqual([15_000,expect.any(Number)])
    expect((rounds[1] as {timeoutMs:number}).timeoutMs).toBeLessThanOrEqual(1_000)
  },40_000)
})

describe('one dispatch of 4 jobs, end to end through the MCP tools',()=>{
  it('4 independent tasks run side by side and are collected with until:"any"',async()=>{
    const {k,runner,opts}=setup()
    const transcript:Array<{call:string;args:unknown;reply:unknown;atMs:number}>=[]
    const {call}=await connect(c=>jobs(runner,c,opts()))
    const t0=Date.now()
    const log=async(name:string,args:Record<string,unknown>)=>{
      const r=await call(name,args);transcript.push({call:name,args,reply:r.json,atMs:Date.now()-t0});return r.json
    }
    const tasks=['给 parser.ts 补单元测试','检查 README 的安装步骤','把 CHANGELOG 整理成 0.2.19','查 lint 报错并列出']
    const ids:string[]=[]
    for(const [i,text] of tasks.entries())ids.push((await log('bridge_submit',{requestId:`p03-four-${i+1}`,text,sessionId:'new'})).id)
    await tick()
    // All four turns started before any finished: side by side, each on its own worker.
    expect(k.turns.map(t=>t.session)).toEqual(['s-1','s-2','s-3','s-4'])
    // The model answers at 200, 300, 400 and 500 ms.
    k.turns.forEach((t,i)=>setTimeout(()=>t.finish('end_turn',`第 ${i+1} 件的结果`),200+100*i))
    let pending=[...ids];const results:Record<string,string>={}
    while(pending.length){
      const reply=await log('bridge_wait',{ids:pending,until:'any',timeoutMs:55_000}) as {done:Array<{id:string;result:string}>;running:Array<{id:string}>}
      for(const job of reply.done)results[job.id]=job.result
      pending=reply.running.map(r=>r.id)
    }
    expect(Object.keys(results).sort()).toEqual([...ids].sort())
    expect(Date.now()-t0).toBeLessThan(2_000)
    if(process.env.P03_TRANSCRIPT)writeFileSync(process.env.P03_TRANSCRIPT,JSON.stringify(transcript,null,1))
  })
})

describe('mixed versions: the old usage is unchanged',()=>{
  it('every 0.2.18 command shape answers the same with or without the host worker access',async()=>{
    const {k,run,opts}=setup()
    const a=await run({kind:'submit',requestId:'old-1',text:'old task'},opts(true,false))
    await tick();k.turn(0).finish('end_turn','old answer');await tick()
    const shapes:Array<Record<string,unknown>>=[{kind:'status',id:a.id},{kind:'status',ids:[a.id,'nope']},{kind:'status',id:a.id,trace:true},
      {kind:'list'},{kind:'list',requestId:'old-1'},{kind:'events',id:a.id},{kind:'wait',id:a.id,timeoutMs:0},
      {kind:'wait',id:a.id,after:1,until:'terminal',timeoutMs:0},{kind:'cancel',id:a.id},{kind:'cancel',ids:[a.id]},{kind:'health'},
      {kind:'submit',requestId:'old-1',text:'old task'}]
    for(const c of shapes)for(const canWrite of [true,false]){
      const old=await run(c,opts(canWrite,false)).catch((e:Error)=>e.message)
      expect(await run(c,opts(canWrite,true)).catch((e:Error)=>e.message),`${JSON.stringify(c)} write=${canWrite}`).toEqual(old)
    }
  })
})
