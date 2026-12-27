/**
 * 0.2.19 · 一次派多笔（parallel-0219.md）on the real DSH runtime fixture (live-fixture: AgentLoop,
 * sessions, sandbox policy, real Smart Flash adapter, fake upstream), through the real named pipe;
 * RememberedClients stand in for T3 sessions. TASK_MS: how long the fake upstream holds each answer
 * in the timing cases (default 20 s).
 */
import {mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import type {Context} from '@deepseek-ai/cordis'
import {SessionId} from '@deepseek-ai/dsh-session'
import {installLiveDesktop} from '../../../src/live-desktop.ts'
import {enrollDevice} from '../../../src/remembered-device.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {JobStore} from '../../../src/store.ts'
import {dshWorkerHost,type WorkerHost} from '../../../src/workers.ts'
import {answer,openLiveHost,userMessage,type LiveHost,type Script} from '../agent/live-fixture.ts'

const TASK_MS=Number(process.env.TASK_MS??20_000)
vi.setConfig({testTimeout:TASK_MS*5+60_000})

type Installed=ReturnType<typeof installLiveDesktop>
const cleanups:Array<()=>unknown>=[]
afterEach(async()=>{while(cleanups.length)await cleanups.pop()?.()})

type Log={started:Array<{session:string;marker:string;at:number}>;aborted:Array<{session:string;at:number}>;live:number;peak:number}
function marker(options:unknown){
  let s='';try{s=JSON.stringify((options as {messages?:unknown}).messages??'')}catch{/* */}
  return [...s.matchAll(/任务-[A-Za-z0-9]+/g)].at(-1)?.[0]??'?'
}
/** Every main request on every session: hold `ms` (or until cancelled), then echo its own task marker. */
function slowUpstream(host:LiveHost,ms:()=>number):Log{
  const log:Log={started:[],aborted:[],live:0,peak:0}
  const slow:Script=async function*(options){
    if(options.purpose!==undefined){yield* answer('辅助')(options);return}
    const session=String(options.sessionId),m=marker(options)
    log.started.push({session,marker:m,at:Date.now()})
    log.live++;log.peak=Math.max(log.peak,log.live)
    try{
      await new Promise<void>(resolve=>{
        const t=setTimeout(resolve,ms())
        options.signal?.addEventListener('abort',()=>{clearTimeout(t);log.aborted.push({session,at:Date.now()});resolve()},{once:true})
      })
    }finally{log.live--}
    options.signal?.throwIfAborted()
    yield* answer(`完成：${m}`)(options)
  }
  class Always extends Map<string,Script[]>{override get(){return [slow]}}
  ;(host.go as unknown as {scripts:Map<string,Script[]>}).scripts=new Always()
  return log
}

type Opts={fakeArchive?:boolean;clock?:{now:number};write?:boolean;settable?:boolean;mainMode?:'read-only'|'workspace-write';flash?:number|(()=>number)|'live';root?:string;db?:JobStore;keep?:boolean}
async function setup(o:Opts={}){
  const host=await openLiveHost({panel:true})
  const root=o.root??mkdtempSync(join(tmpdir(),'p01-par-'))
  const db=o.db??new JobStore(join(root,'jobs.sqlite'))
  const clients:RememberedClient[]=[]
  const closeClients=()=>{for(const c of clients.splice(0))c.close()}
  cleanups.push(async()=>{closeClients();await host.close().catch(()=>{});if(!o.keep){db.close();rmSync(root,{recursive:true,force:true,maxRetries:3})}})
  const main='s-main'
  await host.open(main)
  if(o.mainMode)host.setSandboxMode(main,o.mainMode)
  if(!o.root)enrollDevice(root,main,o.write??true)
  let installed:Installed|undefined
  let dsh:WorkerHost|undefined
  let bridgeCtx:Context|undefined
  await host.ctx.plugin({name:'hb-p01',inject:['llm','sessions','agents','typert','typertGateway','connection'],async apply(ctx:Context){
    const base=dshWorkerHost(ctx)
    dsh=base
    bridgeCtx=ctx
    // This fixture has no Workspace registry: fakeArchive records DSH's archive set in memory (unload stays real).
    const archivedSet=new Set<string>()
    const workerHost:WorkerHost={...base,setMode:(id,mode)=>{
      if(o.settable===false)throw Error('MODE_UNSETTABLE')
      host.setSandboxMode(id,mode as 'read-only')
    },...(o.fakeArchive?{
      archived:(id:string)=>archivedSet.has(id),
      archive:async(id:string)=>{await base.archive!(id);archivedSet.add(id)},
    }:{})}
    installed=installLiveDesktop(ctx,db,o.clock?()=>o.clock!.now:Date.now,root,o.flash==='live'?{workerHost:()=>workerHost}
      :{workerHost:()=>workerHost,flashTotal:()=>typeof o.flash==='function'?o.flash():typeof o.flash==='number'?o.flash:5})
    await installed.restored
  }})
  if(!installed)throw Error('no host')
  /** One more T3 session, connecting with the same remembered device. */
  const t3=()=>{const c=new RememberedClient(root);clients.push(c);return c}
  const sessions=()=>[...(host.ctx.get('sessions') as unknown as {list?:()=>unknown[]}).list?.()??[]].length
  return {host,db,root,main,installed:installed as Installed,t3,sessions,closeClients,dsh:dsh!,bridgeCtx:bridgeCtx!}
}
type Receipt={id:string;state:string;result?:string;error?:string;sessionId?:string}
type Outcome={ok:true;v:unknown}|{ok:false;e:string}
/** The host's own refusal code: remoteCode when it threw one, else the code-shaped message the link carried. */
const attempt=(p:Promise<unknown>):Promise<Outcome>=>p.then(v=>({ok:true as const,v}),(e:unknown)=>{
  const err=e as {remoteCode?:string;code?:string;message?:string}
  const fromMessage=/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/.exec(err.message??'')?.[0]
  return {ok:false as const,e:err.code==='E_LINK_REMOTE'?err.remoteCode??fromMessage??err.message??'':err.code??err.message??''}
})
async function waitAll(c:RememberedClient,ids:string[]){
  return Promise.all(ids.map(async id=>{
    for(;;){
      const r=await c.handle({kind:'wait',id,until:'terminal',timeoutMs:15_000}) as {job:Receipt}
      if(!['queued','running','cancelling'].includes(r.job.state))return r.job
    }
  }))
}
const report:Record<string,unknown>={}
function save(){
  const dir=join(import.meta.dirname,'..','..','..','..','results');mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,`parallel-${process.env.P01_TAG??'run'}.json`),JSON.stringify(report,null,2))
}
const submitNew=(c:RememberedClient,requestId:string,text:string)=>c.handle({kind:'submit',requestId,text,sessionId:'new'}) as Promise<Receipt>

describe('0.2.18 用法不变；两个 T3 会话共用一台记住的设备时的现状',()=>{
  it('不带 sessionId 仍只进主会话，忙就 SESSION_BUSY；两个 T3 共用一个任务清单和请求号',async()=>{
    const s=await setup()
    const log=slowUpstream(s.host,()=>1500)
    const a=s.t3(),b=s.t3()
    expect(await a.handle({kind:'connection'})).toMatchObject({paired:true,remembered:true,allowSend:true})
    expect(await b.handle({kind:'connection'})).toMatchObject({paired:true,remembered:true,allowSend:true})
    const first=await a.handle({kind:'submit',requestId:'a-1',text:'任务-A1'}) as Receipt
    // 0.2.20: the owner's panel names the session from submission; a T3 receipt once the journal holds it
    // (so it reads the same after a restart).
    const rows=(await s.installed.control(s.main,{kind:'read'}) as unknown as {jobs:Array<{id:string;sessionId?:string}>}).jobs
    expect(rows.find(j=>j.id===first.id)?.sessionId).toBe('s-main')
    await vi.waitFor(()=>expect(log.started).toHaveLength(1))
    expect((await a.handle({kind:'status',id:first.id}) as Receipt).sessionId).toBe('s-main')
    const second=await attempt(b.handle({kind:'submit',requestId:'b-1',text:'任务-B1'}))
    const seenByB=await b.handle({kind:'list'}) as Receipt[]
    const sameNumber=await b.handle({kind:'submit',requestId:'a-1',text:'任务-A1'}) as Receipt
    const [done]=await waitAll(b,[first.id])
    report.current={second,bListsA:seenByB.map(j=>j.id).includes(first.id),bGetsAsReceipt:sameNumber.id===first.id,
      bReadsAResult:done!.result,sends:log.started.map(x=>x.session),sessions:s.sessions()}
    save()
    expect(second).toEqual({ok:false,e:'SESSION_BUSY'})
    expect(seenByB.map(j=>j.id)).toContain(first.id)
    expect(sameNumber.id).toBe(first.id)
    expect(done!.result).toBe('完成：任务-A1')
    expect(log.started.map(x=>x.session)).toEqual(['s-main'])
  })
})

describe('耗时：一次派 4 笔，每笔上游 TASK_MS',()=>{
  it('0.2.18 用法：一笔在跑其余被拒，T3 等它结束再重交',async()=>{
    const s=await setup()
    slowUpstream(s.host,()=>TASK_MS)
    const t=s.t3()
    const start=Date.now()
    const pending=['任务-S1','任务-S2','任务-S3','任务-S4']
    const results:Receipt[]=[];let busy=0
    while(pending.length){
      const text=pending[0]!
      const r=await attempt(t.handle({kind:'submit',requestId:`s-${text.slice(3)}`,text}))
      if(!r.ok){busy++;await new Promise(res=>setTimeout(res,250));continue}
      pending.shift()
      const rest=await Promise.all(pending.map(x=>attempt(t.handle({kind:'submit',requestId:`s-${x.slice(3)}`,text:x}))))
      busy+=rest.filter(x=>!x.ok).length
      results.push(...await waitAll(t,[(r.v as Receipt).id]))
    }
    const ms=Date.now()-start
    report.serial={ms,busyRefusals:busy,states:results.map(r=>r.state)};save()
    expect(results.every(r=>r.state==='completed')).toBe(true)
    expect(ms).toBeGreaterThanOrEqual(TASK_MS*4)
  })
  it('0.2.19：4 笔都用 sessionId:"new" 一起交，25 秒内全部结束，结果不串',async()=>{
    const s=await setup()
    const log=slowUpstream(s.host,()=>TASK_MS)
    const t=s.t3()
    const start=Date.now()
    const texts=['任务-P1','任务-P2','任务-P3','任务-P4']
    const receipts=await Promise.all(texts.map(x=>submitNew(t,`p-${x.slice(3)}`,x)))
    const done=await waitAll(t,receipts.map(r=>r.id))
    const ms=Date.now()-start
    report.parallel4={ms,peakUpstream:log.peak,results:done.map(r=>r.result),sessions:done.map(r=>r.sessionId)};save()
    expect(done.map(r=>r.state)).toEqual(['completed','completed','completed','completed'])
    done.forEach((r,i)=>expect(r.result).toBe(`完成：${texts[i]}`))
    expect(new Set(done.map(r=>r.sessionId)).size).toBe(4)
    expect(done.every(r=>r.sessionId!==s.main)).toBe(true)
    expect(log.started).toHaveLength(4)
    expect(ms).toBeLessThanOrEqual(TASK_MS+5_000)
  })
  it('0.2.19：8 笔、上限 4（订阅 5 条线减 1），不超过 2 轮的时间，任何时刻最多 4 笔在上游',async()=>{
    const s=await setup()
    const log=slowUpstream(s.host,()=>TASK_MS)
    const t=s.t3()
    const start=Date.now()
    const texts=[1,2,3,4,5,6,7,8].map(n=>`任务-Q${n}`)
    const receipts=await Promise.all(texts.map(x=>submitNew(t,`q-${x.slice(3)}`,x)))
    const health=await t.handle({kind:'health'}) as {parallel?:unknown}
    const done=await waitAll(t,receipts.map(r=>r.id))
    const ms=Date.now()-start
    report.parallel8={ms,peakUpstream:log.peak,health:health.parallel};save()
    expect(done.every(r=>r.state==='completed')).toBe(true)
    done.forEach((r,i)=>expect(r.result).toBe(`完成：${texts[i]}`))
    expect(log.peak).toBe(4)
    expect(health.parallel).toMatchObject({enabled:true,max:4,running:4,queued:4})
    expect(ms).toBeLessThanOrEqual(TASK_MS*2+10_000)
  })
})

describe('安全',()=>{
  it('0.2.20 清理已完成的 T3 会话：空闲的归档并卸出内存，在跑的跳过；再清一次不再重复计为早已归档；T3 侧没有入口',async()=>{
    const s=await setup({fakeArchive:true})
    const log=slowUpstream(s.host,()=>300)
    const t=s.t3()
    const idle=await submitNew(t,'cl-1','任务-CL1')
    const [d1]=await waitAll(t,[idle.id])
    log.started.length=0
    const slowAgain=slowUpstream(s.host,()=>60_000)
    const busy=await submitNew(t,'cl-2','任务-CL2')
    await vi.waitFor(()=>expect(slowAgain.started).toHaveLength(1))
    type View={cleanup?:{archived:number;skipped:Record<string,number>};workers?:Array<{sessionId:string}>}
    const first=await s.installed.control(s.main,{kind:'workers-cleanup'}) as unknown as View
    expect(first.cleanup).toEqual({archived:1,skipped:{running:1,queued:0,review:0,owner:0,already:0,failed:0}})
    expect(first.workers?.map(w=>w.sessionId)).not.toContain(d1!.sessionId)
    const agents=s.host.ctx.get('agents') as unknown as {get(id:unknown):unknown}
    expect(agents.get(SessionId(d1!.sessionId!))).toBeUndefined()
    expect(await t.handle({kind:'status',id:idle.id})).toMatchObject({state:'completed'})
    const again=await s.installed.control(s.main,{kind:'workers-cleanup'}) as unknown as View
    expect(again.cleanup).toEqual({archived:0,skipped:{running:1,queued:0,review:0,owner:0,already:0,failed:0}})
    expect((await s.installed.control(s.main,{kind:'read'}) as unknown as View).cleanup).toBeUndefined()
    expect((await attempt(t.handle({kind:'workers-cleanup'} as never))).ok).toBe(false)
    expect(busy.id).toBeTruthy()
  })

  it('0.2.20 清理：用户在工作会话里自己聊过（桥还没发现），算用户接手，不归档',async()=>{
    const s=await setup({fakeArchive:true})
    slowUpstream(s.host,()=>300)
    const t=s.t3()
    const r=await submitNew(t,'own-1','任务-OWN1')
    const [d]=await waitAll(t,[r.id])
    const worker=d!.sessionId!
    const agents=s.host.ctx.get('agents') as unknown as {get(id:unknown):{steer(m:unknown):void;whenIdle():Promise<void>}|undefined}
    agents.get(SessionId(worker))!.steer(userMessage('这是我自己的问题'))
    await new Promise(res=>setTimeout(res,50))
    await agents.get(SessionId(worker))!.whenIdle()
    const view=await s.installed.control(s.main,{kind:'workers-cleanup'}) as unknown as {cleanup?:{archived:number;skipped:Record<string,number>}}
    expect(view.cleanup).toMatchObject({archived:0,skipped:{owner:1}})
    expect(agents.get(SessionId(worker))).toBeDefined()
  })

  it('0.2.21 bridge_wait ids + any：混进未知编号立刻带着错误返回，不白等；去掉它再等，等到在跑的那笔结束',async()=>{
    const s=await setup()
    slowUpstream(s.host,()=>1500)
    const t=s.t3()
    const r=await submitNew(t,'wa-1','任务-WA1')
    const t0=Date.now()
    type Reply={done:Array<{id:string}>;running?:Array<{id:string}>;errors?:Array<{id:string;error:string}>}
    const early=await t.handle({kind:'wait',ids:[r.id,'no-such-job-1'],until:'any',timeoutMs:10_000}) as Reply
    expect(Date.now()-t0).toBeLessThan(1000)
    expect(early.done).toEqual([])
    expect(early.running?.map(j=>j.id)).toEqual([r.id])
    expect(early.errors).toEqual([{id:'no-such-job-1',error:'UNKNOWN_JOB'}])
    const reply=await t.handle({kind:'wait',ids:[r.id],until:'any',timeoutMs:10_000}) as Reply
    expect(reply.done.map(j=>j.id)).toEqual([r.id])
    expect(reply.errors).toBeUndefined()
  })

  it('闲置 30 分钟：面板不再逐条列出，并卸出内存（主控：自动归档加卸载进 0.2.19）',async()=>{
    const clock={now:Date.now()}
    const s=await setup({clock})
    slowUpstream(s.host,()=>300)
    const t=s.t3()
    const r=await submitNew(t,'idle-1','任务-I1')
    const [d]=await waitAll(t,[r.id])
    const worker=d!.sessionId!
    const rows=async()=>((await s.installed.control(s.main,{kind:'read'})) as unknown as {workers?:Array<{sessionId:string}>}).workers??[]
    expect((await rows()).map(x=>x.sessionId)).toContain(worker)
    clock.now+=29*60_000
    expect((await rows()).map(x=>x.sessionId)).toContain(worker)
    clock.now+=2*60_000
    expect((await rows()).map(x=>x.sessionId)).not.toContain(worker)
    const agents=s.host.ctx.get('agents') as unknown as {get(id:unknown):unknown}
    await vi.waitFor(()=>expect(agents.get(SessionId(worker))).toBeUndefined())
    expect(s.db.workers('live:s-main').find(w=>w.sessionId===worker)?.state).toBe('released')
  })

  it('真实接法：从 Smart Flash 的投影读订阅线路数（lines=4）→ 同时 3 个工作会话；读到后 5 秒内不重读',async()=>{
    const s=await setup({flash:'live'})
    // Patch the provided object itself, not this context's proxy of it.
    const proxy=s.host.ctx.get('smartFlashSubscriptions') as unknown as Record<symbol,unknown>
    const svc=(proxy[Symbol.for('cordis.original')]??proxy) as {project(id:string):Record<string,unknown>}
    const project=svc.project.bind(svc)
    let reads=0
    svc.project=(id:string)=>{reads++;return {...project(id),lines:4}}
    const t=s.t3()
    expect((await t.handle({kind:'health'}) as {parallel?:{max:number}}).parallel?.max).toBe(3)
    const before=reads
    for(let i=0;i<5;i++)await t.handle({kind:'health'})
    expect(reads-before).toBe(5) // health's own route read; the line count itself is cached
  })

  it('闲置后归档并卸出内存；按原编号再派：能重新打开才发，打不开回 WORKER_UNAVAILABLE、不发',async()=>{
    const s=await setup()
    const log=slowUpstream(s.host,()=>300)
    const t=s.t3()
    const first=await submitNew(t,'u-1','任务-U1')
    const [d1]=await waitAll(t,[first.id])
    const worker=d1!.sessionId!
    const agents=s.host.ctx.get('agents') as unknown as {get(id:unknown):unknown}
    expect(agents.get(SessionId(worker))).toBeDefined()
    await s.dsh.archive!(worker)
    expect(agents.get(SessionId(worker))).toBeUndefined()
    // This fixture has no sessionController.resolveAgent, so it cannot be reopened here.
    expect(await attempt(t.handle({kind:'submit',requestId:'u-2',text:'任务-U2',sessionId:worker}))).toEqual({ok:false,e:'WORKER_UNAVAILABLE'})
    expect(log.started).toHaveLength(1)
    // Its result stays readable.
    expect(await t.handle({kind:'status',id:first.id})).toMatchObject({state:'completed',sessionId:worker})
  })

  it('订阅名额变多、没有任务结束：排队的在半分钟内派出',async()=>{
    let lines=2
    const s=await setup({flash:()=>lines})
    const log=slowUpstream(s.host,()=>30_000)
    const t=s.t3()
    await Promise.all([1,2].map(n=>submitNew(t,`k-${n}`,`任务-K${n}`)))
    await vi.waitFor(()=>expect(log.started).toHaveLength(1))
    const t0=Date.now()
    lines=5
    await vi.waitFor(()=>expect(log.started).toHaveLength(2),{timeout:30_000,interval:200})
    report.kick={afterMs:Date.now()-t0};save()
    expect(Date.now()-t0).toBeLessThan(30_000)
  })

  it('用户自己的对话不被饿死：主会话上有 T3 任务时，工作会话少开一个，订阅线路始终空一条；排队原因是 worker_slot',async()=>{
    const s=await setup({flash:5})
    const log=slowUpstream(s.host,()=>1500)
    const t=s.t3()
    const owner=await t.handle({kind:'submit',requestId:'g-0',text:'任务-G0'}) as Receipt
    await vi.waitFor(()=>expect(log.started).toHaveLength(1))
    const fresh=await Promise.all([1,2,3,4].map(n=>submitNew(t,`g-${n}`,`任务-G${n}`)))
    await vi.waitFor(()=>expect(log.started).toHaveLength(4))
    await new Promise(r=>setTimeout(r,200))
    const health=await t.handle({kind:'health'}) as {parallel?:{max:number;running:number;queued:number}}
    const waiting=await t.handle({kind:'status',id:fresh[3]!.id}) as Receipt&{waiting?:{reason:string}}
    report.ownerLine={health:health.parallel,peak:log.peak,waiting:waiting.waiting};save()
    expect(log.peak).toBe(4)
    expect(health.parallel).toMatchObject({max:3,running:3,queued:1})
    expect(waiting.state).toBe('queued')
    expect(waiting.waiting?.reason).toBe('worker_slot')
    const done=await waitAll(t,[owner.id,...fresh.map(r=>r.id)])
    expect(done.every(r=>r.state==='completed')).toBe(true)
    expect(log.peak).toBe(4)
  })

  it('只读连接带 sessionId:"new" 派活：照实说只能查看（READ_ONLY），什么也不建',async()=>{
    const ro=await setup({write:false})
    const log=slowUpstream(ro.host,()=>300)
    const before=ro.sessions()
    expect(await attempt(submitNew(ro.t3(),'ro-1','任务-RO1'))).toEqual({ok:false,e:'READ_ONLY'})
    expect(ro.sessions()).toBe(before)
    expect(log.started).toHaveLength(0)
  })

  it('同一请求号并发提交 10 次只执行一次；同号不同文本被拒',async()=>{
    const s=await setup()
    const log=slowUpstream(s.host,()=>800)
    const a=s.t3(),b=s.t3()
    const all=await Promise.all([a,b,a,b,a,b,a,b,a,b].map(c=>submitNew(c,'same-1','任务-D1')))
    expect(new Set(all.map(r=>r.id)).size).toBe(1)
    const [done]=await waitAll(a,[all[0]!.id])
    expect(done!.state).toBe('completed')
    // Same number, same text: the original receipt, whichever way it is sent now.
    expect(await submitNew(b,'same-1','任务-D1')).toMatchObject({id:all[0]!.id,state:'completed'})
    expect(await a.handle({kind:'submit',requestId:'same-1',text:'任务-D1'})).toMatchObject({id:all[0]!.id})
    const other=await attempt(submitNew(a,'same-1','任务-D2'))
    report.dedup={other};save()
    expect(other.ok).toBe(false)
    expect(log.started).toHaveLength(1)
  })

  it('主人关掉开关：不建会话、不派发，T3 得到 PARALLEL_OFF；排着没发出的记 NOT_SENT，已发出的做完',async()=>{
    const s=await setup({flash:2})  // 订阅 2 条线 → 同时 1 个工作会话
    const log=slowUpstream(s.host,()=>1500)
    const t=s.t3()
    const running=await submitNew(t,'o-1','任务-O1')
    const queued=await submitNew(t,'o-2','任务-O2')
    await vi.waitFor(()=>expect(log.started).toHaveLength(1))
    const view=await s.installed.control(s.main,{kind:'parallel',enabled:false,max:4}) as {parallel?:unknown}
    expect(view.parallel).toMatchObject({enabled:false,effective:0})
    const [r1,r2]=await waitAll(t,[running.id,queued.id])
    expect(r1).toMatchObject({state:'completed',result:'完成：任务-O1'})
    expect(r2).toMatchObject({state:'cancelled',error:'NOT_SENT'})
    const before=s.sessions()
    expect(await attempt(submitNew(t,'o-3','任务-O3'))).toEqual({ok:false,e:'PARALLEL_OFF'})
    expect(s.sessions()).toBe(before)
    expect(log.started).toHaveLength(1)
    // T3 cannot reach the switch.
    expect((await attempt(t.handle({kind:'parallel',enabled:true,max:8} as never))).ok).toBe(false)
  })

  it('撤权后 1 秒内所有工作会话都停：在途的全部中止，排队的不发，之后没有新步骤',async()=>{
    const s=await setup()
    const log=slowUpstream(s.host,()=>60_000)
    const t=s.t3()
    const receipts=await Promise.all([1,2,3,4,5,6].map(n=>submitNew(t,`r-${n}`,`任务-R${n}`)))
    await vi.waitFor(()=>expect(log.started).toHaveLength(4))
    const t0=Date.now()
    await s.installed.control(s.main,{kind:'disconnect'})
    await vi.waitFor(()=>expect(log.aborted).toHaveLength(4),{timeout:1000})
    const stopMs=Math.max(...log.aborted.map(x=>x.at))-t0
    await new Promise(res=>setTimeout(res,1500))
    report.revoke={stopMs,startedAfter:log.started.filter(x=>x.at>t0).length};save()
    expect(stopMs).toBeLessThan(1000)
    expect(log.started).toHaveLength(4)
    expect(log.started.filter(x=>x.at>t0)).toHaveLength(0)
    const rows=s.db.list(`live:${s.main}`,20)
    const byId=new Map(rows.map(r=>[r.id,r]))
    report.revokeStates=receipts.map(r=>({state:byId.get(r.id)?.state,error:byId.get(r.id)?.error}));save()
    expect(receipts.slice(4).map(r=>byId.get(r.id)?.state)).toEqual(['cancelled','cancelled'])
  })

  it('工作会话权限不高于主会话：主会话只读，新会话读回只读才用；设不上就不发（WORKER_UNAVAILABLE）',async()=>{
    const yes=await setup({mainMode:'read-only'})
    const ylog=slowUpstream(yes.host,()=>300)
    const yt=yes.t3()
    const r=await submitNew(yt,'m-1','任务-M1')
    const [done]=await waitAll(yt,[r.id])
    expect(done!.state).toBe('completed')
    const policy=yes.host.ctx.get('sandboxPolicy') as unknown as {resolve(r:{session:unknown}):{mode:string}}
    const sessions=yes.host.ctx.get('sessions') as unknown as {get(id:unknown):{header?:{cwd?:string}}|undefined}
    expect(policy.resolve({session:sessions.get(SessionId(done!.sessionId!))}).mode).toBe('read-only')
    expect(sessions.get(SessionId(done!.sessionId!))?.header?.cwd).toBe(sessions.get(SessionId('s-main'))?.header?.cwd)
    expect(ylog.started).toHaveLength(1)

    const no=await setup({mainMode:'read-only',settable:false})
    const nlog=slowUpstream(no.host,()=>300)
    const nt=no.t3()
    const n=await submitNew(nt,'m-2','任务-M2')
    const [refused]=await waitAll(nt,[n.id])
    report.permission={refused};save()
    expect(refused!.error).toBe('WORKER_UNAVAILABLE')
    expect(nlog.started).toHaveLength(0)
    // Kept in the journal, so a restart cannot make it usable: naming it is refused.
    const row=no.db.workers('live:s-main')[0]
    expect(row?.state).toBe('refused')
    expect(await attempt(nt.handle({kind:'submit',requestId:'m-3',text:'任务-M3',sessionId:row!.sessionId}))).toEqual({ok:false,e:'BOUND_SESSION_ONLY'})
    expect(nlog.started).toHaveLength(0)
  })

  it('接着做与用户接管：同一 sessionId 有上文；用户在工作会话里说话后，桥不再往里发',async()=>{
    const s=await setup()
    const log=slowUpstream(s.host,()=>600)
    const t=s.t3()
    const first=await submitNew(t,'c-1','任务-C1')
    const [d1]=await waitAll(t,[first.id])
    const worker=d1!.sessionId!
    const next=await t.handle({kind:'submit',requestId:'c-2',text:'任务-C2',sessionId:worker}) as Receipt
    const [d2]=await waitAll(t,[next.id])
    expect(d2).toMatchObject({state:'completed',sessionId:worker,result:'完成：任务-C2'})
    // Busy while it runs; the owner then speaks in it.
    const third=await t.handle({kind:'submit',requestId:'c-3',text:'任务-C3',sessionId:worker}) as Receipt
    expect(await attempt(t.handle({kind:'submit',requestId:'c-4',text:'任务-C4',sessionId:worker}))).toEqual({ok:false,e:'SESSION_BUSY'})
    await vi.waitFor(()=>expect(log.started).toHaveLength(3))
    const agents=s.host.ctx.get('agents') as unknown as {get(id:unknown):{steer(m:unknown):void;whenIdle():Promise<void>}|undefined}
    agents.get(SessionId(worker))!.steer(userMessage('我自己来'))
    const [d3]=await waitAll(t,[third.id])
    // The owner's own turn there runs to its end; from now on the session is the owner's.
    await vi.waitFor(()=>expect(log.started).toHaveLength(4))
    await agents.get(SessionId(worker))!.whenIdle()
    report.takeover={d3:{state:d3!.state,error:d3!.error}};save()
    expect(await attempt(t.handle({kind:'submit',requestId:'c-5',text:'任务-C5',sessionId:worker}))).toEqual({ok:false,e:'OWNER_JOINED'})
    const other=await submitNew(t,'c-6','任务-C6')
    const [d6]=await waitAll(t,[other.id])
    expect(d6!.sessionId).not.toBe(worker)
    expect(await attempt(t.handle({kind:'submit',requestId:'c-7',text:'任务-C7',sessionId:'someone-else'}))).toEqual({ok:false,e:'BOUND_SESSION_ONLY'})
  })

  it('主会话中断待核实：只挡主会话新单，工作会话能新开和续接，核实前后旧单都不重跑',async()=>{
    const one=await setup()
    const before=slowUpstream(one.host,()=>60_000)
    const old={kind:'submit',requestId:'hold-1',text:'任务-H1'} as const
    const first=await one.t3().handle(old) as Receipt
    await vi.waitFor(()=>expect(before.started).toMatchObject([{session:one.main,marker:old.text}]))
    one.closeClients()
    await one.installed.close()
    await one.host.close()

    const two=await setup({root:one.root,db:one.db,keep:true})
    const after=slowUpstream(two.host,()=>300)
    const t=two.t3()
    const original={id:first.id,sessionId:two.main,state:'uncertain'}
    expect(await t.handle({kind:'health'})).toMatchObject({sessionState:'review-required',parallel:{enabled:true}})
    expect(await t.handle(old)).toMatchObject(original)
    const next={kind:'submit',requestId:'hold-2',text:'任务-H2'} as const
    for(const cmd of [next,{...next,sessionId:two.main}]){
      await expect(t.handle(cmd)).rejects.toMatchObject({message:'SESSION_MUST_RECONCILE',remoteCode:`job:${first.id}`})
    }

    const fresh=await submitNew(t,'hold-3','任务-H3')
    const [done]=await waitAll(t,[fresh.id])
    expect(done).toMatchObject({state:'completed',sessionId:expect.any(String),result:'完成：任务-H3'})
    const worker=done!.sessionId!
    expect(worker).not.toBe(two.main)
    const follow=await t.handle({kind:'submit',requestId:'hold-4',text:'任务-H4',sessionId:worker}) as Receipt
    expect(await waitAll(t,[follow.id])).toMatchObject([{state:'completed',sessionId:worker,result:'完成：任务-H4'}])
    expect(after.started.map(x=>x.marker)).toEqual(['任务-H3','任务-H4'])

    await two.installed.control(two.main,{kind:'reconcile',id:first.id})
    expect(await t.handle(old)).toMatchObject(original)
    const resumed=await t.handle(next) as Receipt
    expect(await waitAll(t,[resumed.id])).toMatchObject([{state:'completed',sessionId:two.main,result:'完成：任务-H2'}])
    expect([...before.started,...after.started].map(x=>x.marker)).toEqual(['任务-H1','任务-H3','任务-H4','任务-H2'])
  })

  it('重启恢复：知道哪些会话是自己建的；在途的变待核实只停它自己，排队的记 NOT_SENT',async()=>{
    const root=mkdtempSync(join(tmpdir(),'p01-restart-'))
    const db=new JobStore(join(root,'jobs.sqlite'))
    cleanups.push(()=>{db.close();rmSync(root,{recursive:true,force:true,maxRetries:3})})
    enrollDevice(root,'s-main',true)
    const one=await setup({root,db,keep:true,flash:2})
    const log=slowUpstream(one.host,()=>60_000)
    const t=one.t3()
    const inflight=await submitNew(t,'x-1','任务-X1')
    const queued=await submitNew(t,'x-2','任务-X2')
    await vi.waitFor(()=>expect(log.started).toHaveLength(1))
    const worker=log.started[0]!.session
    // Power cut: the host goes away without settling anything.
    one.closeClients()
    await one.installed.close()
    await one.host.close()
    const two=await setup({root,db,keep:true,flash:5})
    await two.host.open(worker)
    slowUpstream(two.host,()=>300)
    const t2=two.t3()
    const [a,b]=await Promise.all([inflight.id,queued.id].map(id=>t2.handle({kind:'status',id}) as Promise<Receipt>))
    report.restart={inflight:{state:a!.state,error:a!.error},queued:{state:b!.state,error:b!.error}};save()
    expect(a!.state).not.toBe('completed')
    expect(['uncertain','cancelling','running']).toContain(a!.state)
    expect(b).toMatchObject({state:'cancelled',error:'NOT_SENT'})
    expect(db.workers('live:s-main').map(w=>w.sessionId)).toContain(worker)
    // The owner's panel flags the work session's own review (N21 · 异常 3).
    const view=await two.installed.control('s-main',{kind:'read'}) as unknown as {jobs:Array<{id:string;needsReview:boolean;worker?:boolean}>;workers?:Array<{sessionId:string;title:string}>}
    expect(view.jobs.find(j=>j.id===inflight.id)).toMatchObject({needsReview:true,worker:true})
    // 0.2.20: after a restart DSH cannot name it; the title kept at registration is shown.
    expect(view.workers?.find(w=>w.sessionId===worker)?.title).toBe('T3 · 任务-X1')
    const blocked=await attempt(t2.handle({kind:'submit',requestId:'x-3',text:'任务-X3',sessionId:worker}))
    expect(blocked.ok).toBe(false)
    const fresh=await submitNew(t2,'x-4','任务-X4')
    const [ok]=await waitAll(t2,[fresh.id])
    expect(ok!.state).toBe('completed')
  })
})
