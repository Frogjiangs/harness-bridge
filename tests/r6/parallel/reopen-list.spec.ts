import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {Context} from '@deepseek-ai/cordis'
import {Client} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {expect,it} from 'vitest'
import {installLiveDesktop} from '../../../src/live-desktop.ts'
import {createServer} from '../../../src/mcp.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {enrollDevice} from '../../../src/remembered-device.ts'
import {JobStore} from '../../../src/store.ts'
import {dshWorkerHost} from '../../../src/workers.ts'
import {held,openLiveHost,type LiveHost} from '../agent/live-fixture.ts'

const main='s-main'
type Desktop=ReturnType<typeof installLiveDesktop>
type Call=(name:string,args:Record<string,unknown>)=>Promise<any>

// Reopen the journal and remembered device on disk, with a fresh DSH runtime and MCP connection.
async function withDesktop<T>(root:string,run:(host:LiveHost,call:Call,control:Desktop['control'])=>Promise<T>){
  const host=await openLiveHost({panel:true})
  const db=new JobStore(join(root,'jobs.sqlite'))
  const link=new RememberedClient(root)
  const client=new Client({name:'reopen-list',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  let desktop!:Desktop
  try{
    await host.open(main)
    await host.ctx.plugin({name:'hb-reopen-list',inject:['llm','sessions','agents','typert','typertGateway','connection'],async apply(ctx:Context){
      const base=dshWorkerHost(ctx)
      desktop=installLiveDesktop(ctx,db,Date.now,root,{
        flashTotal:()=>2, // one worker slot
        workerHost:()=>({...base,setMode:(id,mode)=>host.setSandboxMode(id,mode as Parameters<LiveHost['setSandboxMode']>[1])}),
      })
      await desktop.restored
    }})
    const [a,b]=InMemoryTransport.createLinkedPair()
    await createServer(c=>link.handle(c),true).connect(b)
    await client.connect(a)
    const call:Call=async(name,args)=>{
      const reply=await client.callTool({name,arguments:args},{timeout:30_000})
      const block=reply.content[0]
      if(block?.type!=='text')throw Error('expected a text reply')
      if(reply.isError)throw Error(block.text)
      return JSON.parse(block.text)
    }
    return await run(host,call,desktop.control)
  }finally{
    await client.close()
    link.close()
    await desktop?.close()
    await host.close()
    db.close()
  }
}

function hold(host:LiveHost,session:string){
  const gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>()
  host.go.script(session,held(gate.promise,'进行中','·完成',()=>started.resolve()))
  return {started:started.promise,finish:gate.resolve}
}
const sends=(host:LiveHost)=>host.sends().filter(s=>s.purpose===undefined).map(s=>s.sessionId)

it('重开只列待核实和未结任务，面板核实后可续接原会话，旧回执保留且不重发',async({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'hb-reopen-list-'))
  onTestFinished(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}))
  enrollDevice(root,main,true)
  const {worker,done,old,queued}=await withDesktop(root,async(host,call)=>{
    const done=await call('bridge_submit',{requestId:'done',text:'已完成任务',sessionId:'new'})
    const {job}=await call('bridge_wait',{id:done.id,until:'terminal'})
    expect(job).toMatchObject({state:'completed',sessionId:expect.any(String)})
    const worker:string=job.sessionId
    expect(worker).not.toBe(main)
    const turn=hold(host,worker)
    const old=await call('bridge_submit',{requestId:'interrupted',text:'中断任务',sessionId:worker})
    await turn.started
    const queued=await call('bridge_submit',{requestId:'unsent',text:'排队任务',sessionId:'new'})
    expect(await call('bridge_list',{open:true})).toMatchObject([
      {id:old.id,state:'running'},{id:queued.id,state:'queued'},
    ])
    expect(sends(host)).toEqual([worker,worker])
    return {worker,done,old,queued}
  })

  await withDesktop(root,async(host,call,control)=>{
    await host.open(worker)
    const review={id:old.id,requestId:'interrupted',sessionId:worker,state:'uncertain'}
    const open=()=>call('bridge_list',{open:true})
    expect(await open()).toMatchObject([review])
    expect(await call('bridge_list',{requestId:'done'})).toMatchObject([{id:done.id,state:'completed'}])
    expect(await call('bridge_list',{requestId:'unsent'})).toMatchObject([{id:queued.id,state:'cancelled',error:'NOT_SENT'}])
    const next={requestId:'next',text:'接着做',sessionId:worker}
    await expect(call('bridge_submit',next)).rejects.toThrow('SESSION_MUST_RECONCILE')
    const turn=hold(host,main)
    const active=await call('bridge_submit',{requestId:'active',text:'主会话任务'})
    await turn.started
    const running={id:active.id,sessionId:main,state:'running'}
    expect(await open()).toMatchObject([review,running])
    const panel=await control(main,{kind:'read'})
    expect(panel.jobs.find(j=>j.id===old.id)).toMatchObject({needsReview:true,worker:true})
    await control(main,{kind:'reconcile',id:old.id})
    expect(await open()).toMatchObject([running])
    expect(await call('bridge_status',{id:old.id})).toMatchObject({...review,reviewed:true})
    expect(await call('bridge_list',{requestId:'interrupted'})).toMatchObject([review])
    expect(sends(host)).toEqual([main])
    turn.finish()
    expect(await call('bridge_wait',{id:active.id,until:'terminal'})).toMatchObject({job:{state:'completed'}})
    const resumed=await call('bridge_submit',next)
    expect(await call('bridge_wait',{id:resumed.id,until:'terminal'})).toMatchObject({job:{state:'completed',sessionId:worker}})
    expect(await open()).toEqual([])
    expect(sends(host)).toEqual([main,worker])
  })
},60_000)
