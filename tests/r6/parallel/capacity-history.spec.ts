import {mkdtempSync,rmSync,writeSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as tick} from 'node:timers/promises'
import {Client} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {expect,it} from 'vitest'
import {jobs,type JobsOptions} from '../../../src/job-api.ts'
import {createServer} from '../../../src/mcp.ts'
import {Runner} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'
import {WORKER_QUEUE,WORKER_QUEUE_PER_PEER} from '../../../src/workers.ts'

type Receipt={id:string;requestId:string;state:string;error?:string}
type Call=<T=Receipt>(name:string,args:Record<string,unknown>)=>Promise<T>

it('单连接排满后退出，重开只用最近任务和末笔 beforeId 找回全部 128 笔未发回执',async({onTestFinished})=>{
  const dir=mkdtempSync(join(tmpdir(),'hb-capacity-'))
  onTestFinished(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const file=join(dir,'jobs.sqlite'),scope='desktop:main'
  const dispatch={acquire:0,run:0}
  let lists=0
  const access:JobsOptions={
    desktop:true,sessionId:'main',canWrite:true,from:'one-connection',
    workers:{owns:()=>false,target(id){if(id!=='new')throw Error('BOUND_SESSION_ONLY');return undefined}},
    async route(){throw Error('unexpected route')},
  }
  async function withBridge(slots:number,exercise:(call:Call,runner:Runner)=>Promise<void>){
    const db=new JobStore(file)
    const runner=new Runner(db,scope,{
      async acquire(){dispatch.acquire++;return 'fixture-worker'},
      async run(){dispatch.run++;throw Error('unexpected send')},
    },{simulation:true,session:'main',workers:{
      slots:()=>slots,maxQueued:WORKER_QUEUE,maxQueuedPerPeer:WORKER_QUEUE_PER_PEER,
    }})
    const client=new Client({name:'capacity-history',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
    const server=createServer(command=>{
      if(command.kind==='list')lists++
      return jobs(runner,command,access)
    },true)
    try{
      await runner.recoverAsync()
      const [a,b]=InMemoryTransport.createLinkedPair()
      await server.connect(b)
      await client.connect(a)
      const call:Call=async(name,args)=>{
        const reply=await client.callTool({name,arguments:args})
        const block=reply.content[0]
        if(block?.type!=='text')throw Error('missing MCP text reply')
        if(reply.isError)throw Error(block.text)
        return JSON.parse(block.text)
      }
      await exercise(call,runner)
      await tick()
      expect(dispatch).toEqual({acquire:0,run:0})
      expect(db.countJobs(scope)).toBe(128)
    }finally{
      await client.close()
      await server.close()
      await runner.stop()
      db.close()
    }
  }

  const original:Receipt[]=[]
  await withBridge(0,async(call,runner)=>{
    const submit=(n:number)=>call('bridge_submit',{sessionId:'new',requestId:'pending-'+n,text:'fixture '+n})
    for(let n=1;n<=128;n++){
      const row=await submit(n)
      expect(row).toMatchObject({id:expect.any(String),requestId:'pending-'+n,state:'queued',position:n})
      original.push({id:row.id,requestId:row.requestId,state:'cancelled',error:'NOT_SENT'})
    }
    expect(new Set(original.map(row=>row.id)).size).toBe(128)
    await expect(submit(129)).rejects.toThrow('QUEUE_FULL')
    expect(runner.workerCounts()).toEqual({running:0,queued:128,stopping:0})
    expect(runner.workerQueueFull('other-connection')).toBe(false)
    writeSync(1,'CAPACITY_QUEUE '+JSON.stringify({queued:original.length,overflow:'QUEUE_FULL',dispatch})+'\n')
  })

  // A slot is available on restart. All recovery calls below are reads.
  await withBridge(1,async(call,runner)=>{
    const list=(args:Record<string,unknown>)=>call<Receipt[]>('bridge_list',args)
    const newest=[...original].reverse()
    const recent=await list({})
    expect(recent).toMatchObject(newest.slice(0,20))
    const first=await list({limit:100})
    expect(first).toMatchObject(newest.slice(0,100))
    const beforeId=first.at(-1)!.id
    const prior=lists
    let refusal:string|undefined
    const second=await list({beforeId,limit:100}).catch((e:Error)=>{refusal=e.message;return []})
    const forwarded=lists-prior
    // Freeze the discovery result before any lookup by a known request or job ID.
    const found=[...first,...second]
    const ids=new Set(found.map(row=>row.id))
    const missing=original.filter(row=>!ids.has(row.id)).map(row=>row.requestId)
    expect(await list({open:true})).toEqual([])
    for(const receipt of original){
      expect(await call('bridge_status',{id:receipt.id})).toMatchObject(receipt)
      expect(await list({requestId:receipt.requestId})).toMatchObject([receipt])
    }
    expect(runner.hasInFlight()).toBe(false)
    writeSync(1,'CAPACITY_HISTORY '+JSON.stringify({defaultCount:recent.length,first:first.length,
      cursorRequest:first.at(-1)!.requestId,second:refusal?null:second.length,forwarded,refusal,
      unique:ids.size,missing,missingCount:missing.length,statusAndRequestMatched:original.length,dispatch})+'\n')
    expect(refusal,'bridge_list({beforeId,limit:100}) must accept the last id of page 1').toBeUndefined()
    expect(found).toMatchObject(newest)
    expect(ids.size).toBe(128)
  })
},30_000)
