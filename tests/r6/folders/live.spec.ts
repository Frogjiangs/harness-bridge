/** T3 自己选文件夹，走真的一遍：真 DSH 会话和沙箱规则、真命名管道、假上游。 */
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import type {Context} from '@deepseek-ai/cordis'
import {SessionId} from '@deepseek-ai/dsh-session'
import {installLiveDesktop} from '../../../src/live-desktop.ts'
import {enrollDevice} from '../../../src/remembered-device.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {JobStore} from '../../../src/store.ts'
import {dshWorkerHost} from '../../../src/workers.ts'
import {answer,openLiveHost,type Script} from '../agent/live-fixture.ts'

vi.setConfig({testTimeout:60_000})
const cleanups:Array<()=>unknown>=[]
afterEach(async()=>{while(cleanups.length)await cleanups.pop()?.()})
type Receipt={id:string;state:string;result?:string;error?:string;sessionId?:string}

async function setup(){
  const host=await openLiveHost({panel:true})
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'hb-folders-'))),project=join(root,'site')
  mkdirSync(project)
  const db=new JobStore(join(root,'jobs.sqlite')),clients:RememberedClient[]=[],added:Array<{path:string;sessions:string[]}>=[]
  cleanups.push(async()=>{for(const c of clients)c.close();await host.close().catch(()=>{});db.close();rmSync(root,{recursive:true,force:true,maxRetries:3})})
  // The upstream holds each answer until told (or cancelled): `gate.open()` lets everything through.
  const gate={hold:false,waiting:0,open:()=>{}}
  const script:Script=async function*(options){
    if(gate.hold&&options.purpose===undefined){
      gate.waiting++
      await new Promise<void>(resolve=>{const was=gate.open;gate.open=()=>{was();resolve()};options.signal?.addEventListener('abort',()=>resolve(),{once:true})})
      options.signal?.throwIfAborted()
    }
    yield* answer('做完了')(options)
  }
  class Always extends Map<string,Script[]>{override get(){return [script]}}
  ;(host.go as unknown as {scripts:Map<string,Script[]>}).scripts=new Always()
  const main='s-main'
  await host.open(main)
  enrollDevice(root,main,true)
  let installed:ReturnType<typeof installLiveDesktop>|undefined
  await host.ctx.plugin({name:'hb-folders',inject:['llm','sessions','agents','typert','typertGateway','connection'],async apply(ctx:Context){
    const base=dshWorkerHost(ctx)
    installed=installLiveDesktop(ctx,db,Date.now,root,{flashTotal:()=>5,workerHost:()=>({...base,
      setMode:(id,mode)=>host.setSandboxMode(id,mode as 'read-only'),
      decorate:(id,input)=>{if(input.cwd!==undefined)added.push({path:input.cwd,sessions:[id]});base.decorate?.(id,input)}})})
    await installed.restored
  }})
  const t3=()=>{const c=new RememberedClient(root);clients.push(c);return c}
  const session=(id:string)=>(host.ctx.get('sessions') as unknown as {get(id:unknown):{header:{cwd?:string}}|undefined}).get(SessionId(id))
  const policy=(id:string)=>(host.ctx.get('sandboxPolicy') as unknown as {resolve(r:unknown):{mode:string;workspaceRoot:string}}).resolve({session:session(id)})
  return {host,root,project,db,main,t3,gate,added,session,policy,control:(input:unknown,id=main)=>installed!.control(id,input) as Promise<any>}
}
const code=(p:Promise<unknown>)=>p.then(()=>'ok',(e:{remoteCode?:string;message?:string})=>e.remoteCode??/\b[A-Z]+(?:_[A-Z]+)+\b/.exec(e.message??'')?.[0]??e.message)
const submit=(c:RememberedClient,requestId:string,extra:object)=>c.handle({kind:'submit',requestId,text:`任务 ${requestId}`,...extra}) as Promise<Receipt>
async function ended(c:RememberedClient,id:string){
  for(;;){
    const {job}=await c.handle({kind:'wait',id,until:'terminal',timeoutMs:15_000}) as {job:Receipt}
    if(!['queued','running','cancelling'].includes(job.state))return job
  }
}
const folders=(view:unknown)=>(view as {parallel?:{folders?:boolean}}).parallel?.folders

describe('T3 自己选文件夹（真 DSH 运行环境）',()=>{
  it('默认关：说清楚没开；打开一次后，在指定文件夹里开新会话、做完、接着派，主会话一句话没多',async()=>{
    const s=await setup(),c=s.t3()
    expect(await c.handle({kind:'health'})).toMatchObject({parallel:{enabled:true,folders:false}})
    expect(await code(submit(c,'a',{sessionId:'new',cwd:s.project}))).toBe('FOLDERS_OFF')
    expect(folders(await s.control({kind:'read'}))).toBe(false)
    expect(folders(await s.control({kind:'folders',enabled:true}))).toBe(true)
    expect(await c.handle({kind:'health'})).toMatchObject({parallel:{folders:true}})
    // 同一个请求号：前面没登记过，现在能用。
    const job=await ended(c,(await submit(c,'a',{sessionId:'new',cwd:s.project})).id)
    expect(job).toMatchObject({state:'completed',result:'做完了'})
    expect(job.sessionId).not.toBe(s.main)
    expect(s.session(job.sessionId!)?.header.cwd).toBe(s.project)
    expect(s.policy(job.sessionId!)).toMatchObject({mode:'workspace-write'})
    expect(s.added).toEqual([{path:s.project,sessions:[job.sessionId]}])
    const next=await ended(c,(await submit(c,'b',{sessionId:job.sessionId})).id)
    expect(next).toMatchObject({state:'completed',sessionId:job.sessionId})
    const rows=(await s.control({kind:'read'}) as unknown as {workers:Array<{sessionId:string;folder?:string}>}).workers
    expect(rows).toMatchObject([{sessionId:job.sessionId,folder:s.project}])
    // 没指定文件夹的新会话照旧用主会话的文件夹。
    const plain=await ended(c,(await submit(c,'c',{sessionId:'new'})).id)
    expect(s.session(plain.sessionId!)?.header.cwd).toBe(s.session(s.main)?.header.cwd)
  })
  it('同一个请求号换了文件夹不会当成同一笔；坏文件夹当场拒绝，不排队',async()=>{
    const s=await setup(),c=s.t3()
    await s.control({kind:'folders',enabled:true})
    const first=await submit(c,'a',{sessionId:'new',cwd:s.project})
    expect((await submit(c,'a',{sessionId:'new',cwd:s.project})).id).toBe(first.id)
    expect(await code(submit(c,'a',{sessionId:'new'}))).not.toBe('ok')
    expect(await code(submit(c,'n',{sessionId:'new',cwd:join(s.root,'none')}))).toBe('FOLDER_NOT_FOUND')
    // 桥接器自己的授权和记录就在 root 里，这里只查「包着整个临时文件夹」这种。
    expect(await code(submit(c,'t',{sessionId:'new',cwd:tmpdir()}))).toBe('FOLDER_NOT_ALLOWED')
    expect(await c.handle({kind:'list'})).toHaveLength(1)
  })
  it('关掉开关：在那些文件夹里跑的停下、排队的不发；没指定文件夹的继续；之后接着派也不行',async()=>{
    const s=await setup(),c=s.t3()
    await s.control({kind:'folders',enabled:true})
    await s.control({kind:'parallel',enabled:true,max:2})
    s.gate.hold=true
    const named=await submit(c,'a',{sessionId:'new',cwd:s.project})
    await vi.waitFor(()=>expect(s.gate.waiting).toBe(1))
    const plain=await submit(c,'b',{sessionId:'new'})
    await vi.waitFor(()=>expect(s.gate.waiting).toBe(2))
    const waiting=await submit(c,'q',{sessionId:'new',cwd:s.project})
    // 后面又有很多新任务：早先那笔照样停得住。
    for(let i=0;i<520;i++){const {job}=s.db.create('live:s-main','later-'+i,'f'.repeat(64));s.db.transition('live:s-main',job.id,['queued'],'cancelled',{error:'NOT_SENT'})}
    const at=Date.now()
    expect(folders(await s.control({kind:'folders',enabled:false}))).toBe(false)
    expect(await ended(c,named.id)).toMatchObject({state:'cancelled'})
    expect(Date.now()-at).toBeLessThan(3000)
    expect(await ended(c,waiting.id)).toMatchObject({state:'cancelled',error:'NOT_SENT'})
    s.gate.hold=false;s.gate.open()
    expect(await ended(c,plain.id)).toMatchObject({state:'completed'})
    const sid=((await c.handle({kind:'status',id:named.id})) as Receipt).sessionId
    expect(await code(submit(c,'d',{sessionId:sid}))).toBe('FOLDERS_OFF')
    expect(s.gate.waiting).toBe(2)
  })
  it('撤销记住的本机：在那些文件夹里跑的停下',async()=>{
    const s=await setup(),c=s.t3()
    await s.control({kind:'folders',enabled:true})
    s.gate.hold=true
    const named=await submit(c,'a',{sessionId:'new',cwd:s.project})
    await vi.waitFor(()=>expect(s.gate.waiting).toBe(1))
    await s.control({kind:'forgetDevice'})
    await vi.waitFor(()=>expect(s.db.get('live:s-main',named.id)?.state).toMatch(/cancelled|uncertain/))
  })
  for(const way of ['forgetDevice','disable'] as const)it(`授权没了开关也没了（${way}）：重新记住本机以后是关的，要用户自己再打开`,async()=>{
    const s=await setup(),c=s.t3()
    await s.control({kind:'folders',enabled:true})
    expect(await ended(c,(await submit(c,'m',{})).id)).toMatchObject({state:'completed'})
    await s.control({kind:way})
    if(way==='disable')await s.control({kind:'enable',alias:'again'})
    const view=await s.control({kind:'remember',allowSend:true,version:(await s.control({kind:'read'})).rememberVersion})
    expect(view.parallel).toMatchObject({enabled:true,folders:false})
    expect(await code(submit(s.t3(),'z',{sessionId:'new',cwd:s.project}))).toBe('FOLDERS_OFF')
  })
  it('换主会话：开关跟着走，不用再开；原来那个会话的面板不再有开关，但从旧面板点关照样停得住',async()=>{
    const s=await setup()
    await s.control({kind:'folders',enabled:true})
    await s.host.open('s-other')
    const seed=s.db.create('live:s-other','seed','f'.repeat(64)).job
    s.db.start('live:s-other',seed.id,'s-other');s.db.transition('live:s-other',seed.id,['running'],'completed',{result:'x'})
    await s.control({kind:'enable',alias:'other'},'s-other')
    const version=(await s.control({kind:'read'},'s-other')).rememberVersion
    expect((await s.control({kind:'remember',allowSend:true,version},'s-other')).parallel.folders).toBe(true)
    expect((await s.control({kind:'read'})).parallel?.folders).toBeUndefined()
    const c=s.t3();s.gate.hold=true
    const job=await submit(c,'w',{sessionId:'new',cwd:s.project})
    await vi.waitFor(()=>expect(s.gate.waiting).toBe(1))
    const at=Date.now()
    await s.control({kind:'folders',enabled:false})
    expect(await ended(c,job.id)).toMatchObject({state:'cancelled'})
    expect(Date.now()-at).toBeLessThan(3000)
    expect((await s.control({kind:'read'},'s-other')).parallel.folders).toBe(false)
  })
})
