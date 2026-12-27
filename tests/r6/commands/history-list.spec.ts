import {afterEach,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {createServer} from '../../../src/mcp.ts'
import {jobs} from '../../../src/job-api.ts'
import type {Command,Handle} from '../../../src/protocol.ts'
import {closeAll,desk,kit} from './kit.ts'

const scope='live:main'
const clients:Client[]=[]
afterEach(async()=>{
  for(const client of clients.splice(0))await client.close()
  await closeAll()
})

function text(reply:CallToolResult){
  const block=reply.content[0]
  if(block?.type!=='text')throw Error('expected a text reply')
  return block.text
}

async function connect(handle:Handle){
  const [a,b]=InMemoryTransport.createLinkedPair()
  await createServer(handle,true).connect(b)
  const client=new Client({name:'history-list',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  clients.push(client)
  await client.connect(a)
  const call=(args:Record<string,unknown>)=>client.callTool({name:'bridge_list',arguments:args},{timeout:5_000})
  async function list(args:Record<string,unknown>={}){
    const reply=await call(args)
    expect(reply.isError,text(reply)).not.toBe(true)
    return JSON.parse(text(reply)) as Array<{id:string;state:string;error?:string;requestId:string|null}>
  }
  return {call,list}
}

it('recovers all 128 NOT_SENT receipts newest first despite clock rollback and a new arrival',async()=>{
  const {store,runner,turns}=kit()
  const r=runner(scope)
  const ids=Array.from({length:128},(_,i)=>{
    const {id}=store.create(scope,'unsent-'+i,'fixture',5000-i).job
    store.transition(scope,id,['queued'],'cancelled',{error:'NOT_SENT'})
    return id
  }).reverse()
  const {list}=await connect(c=>jobs(r,c,{...desk('main'),live:true}))
  expect((await list()).map(row=>row.id)).toEqual(ids.slice(0,20))
  const first=await list({limit:100})
  expect(first.map(row=>row.id)).toEqual(ids.slice(0,100))
  store.create(scope,'new-arrival','fixture')
  const second=await list({beforeId:first.at(-1)!.id})
  expect(second.map(row=>row.id)).toEqual(ids.slice(100,120))
  const last=await list({beforeId:second.at(-1)!.id,limit:100})
  expect([...first,...second,...last]).toMatchObject(ids.map(id=>({id,state:'cancelled',error:'NOT_SENT'})))
  expect(await list({beforeId:last.at(-1)!.id})).toEqual([])
  expect(turns).toHaveLength(0)
})

it.each([true,false])('fills both pages from main and owned workers before masking metadata (write=%s)',async write=>{
  const {store,runner}=kit()
  const r=runner(scope)
  const add=(key:string,session:string)=>store.create(scope,key,'fixture',undefined,false,undefined,session).job.id
  const oldest=add('oldest','main')
  const done=add('done','worker')
  store.start(scope,done,'worker')
  store.transition(scope,done,['running'],'completed',{result:'private answer'})
  add('hidden-next','elsewhere')
  const anchor=add('anchor','worker')
  add('hidden-first','elsewhere')
  const newest=add('newest','main')
  const before=store.list(scope)
  const {list}=await connect(c=>jobs(r,c,{...desk('main',write),live:true,workers:{
    owns:id=>id==='worker',target(){throw Error('unexpected dispatch')},
  }}))
  const first=await list({limit:2})
  expect(first.map(row=>row.id)).toEqual([newest,anchor])
  const next=await list({beforeId:first[1].id,limit:2})
  expect(next).toMatchObject([{id:done,requestId:write?'done':null},{id:oldest,requestId:write?'oldest':null}])
  for(const row of [...first,...next])expect(row).not.toHaveProperty('result')
  expect(store.list(scope)).toEqual(before)
})

it('hides unassigned workers, other sessions, other scopes and missing anchors alike',async()=>{
  const {store,runner}=kit()
  const r=runner(scope,'main',{workers:{slots:()=>0,maxQueued:2}})
  const main=store.create(scope,'main','fixture',undefined,false,undefined,'main').job
  const foreign=store.create(scope,'other-session','fixture',undefined,false,undefined,'elsewhere').job
  const other=store.create('live:other','other-scope','fixture',undefined,false,undefined,'main').job
  const pending=r.submit('unassigned','fixture')
  const {call,list}=await connect(c=>jobs(r,c,{...desk('main',false),live:true}))
  expect(await list({limit:1})).toMatchObject([{id:main.id,requestId:null}])
  for(const beforeId of [pending.id,foreign.id,other.id,'00000000-0000-4000-8000-000000000000']){
    const reply=await call({beforeId})
    expect(reply.isError).toBe(true)
    expect(JSON.parse(text(reply)).error.reason).toBe('UNKNOWN_JOB')
  }
})

it('rejects conflicting selectors and invalid page sizes before reaching the host',async()=>{
  const seen:Command[]=[]
  const {call}=await connect(async c=>{seen.push(c);return []})
  for(const args of [{requestId:'one'},{open:true},{afterId:'two'},{open:true,afterId:'two'},{limit:0},{limit:101},{limit:1.5}]){
    expect((await call({beforeId:'job-1',...args})).isError).toBe(true)
  }
  expect(seen).toEqual([])
})

it('keeps unsent worker history separate from a temporary pairing after the queue is gone',async()=>{
  const {runner,turns}=kit()
  const reopen=()=>runner(scope,'main',{workers:{slots:()=>0,maxQueued:2}})
  const old=reopen()
  const worker=old.submit('worker-receipt','fixture')
  const main=old.submit('main-receipt','fixture','main')
  await old.stop()
  const restored=reopen()
  await restored.recoverAsync()
  for(const canWrite of [false,true]){
    const manual={...desk('main',canWrite),live:true}
    const {list}=await connect(c=>jobs(restored,c,manual))
    expect((await list()).map(j=>j.id)).toEqual([main.id])
    expect(await list({beforeId:main.id})).toEqual([])
    expect(await list({requestId:'worker-receipt'})).toEqual([])
    await expect(jobs(restored,{kind:'status',id:worker.id},manual)).rejects.toThrow('UNKNOWN_JOB')
    const {list:remembered}=await connect(c=>jobs(restored,c,{...manual,workers:{owns:()=>false,target:()=>undefined}}))
    expect((await remembered()).map(j=>j.id)).toEqual([main.id,worker.id])
  }
  expect(turns).toHaveLength(0)
})

it('explains that NOT_SENT never ran and only a new request can do the work',async()=>{
  const {runner}=kit()
  const r=runner(scope,'main',{workers:{slots:()=>0,maxQueued:2}})
  const job=r.submit('not-sent','fixture')
  r.withdrawUnsent()
  const grant={...desk('main'),live:true,workers:{owns:()=>false,target:()=>undefined}}
  const report={state:'cancelled',error:'NOT_SENT',activity:{action:'none',
    message:expect.stringMatching(/没有执行.*新.*(?:号|requestId)/)}}
  expect(await jobs(r,{kind:'status',id:job.id},grant)).toMatchObject(report)
  expect(await jobs(r,{kind:'list',requestId:'not-sent'},grant)).toMatchObject([report])
  expect(await jobs(r,{kind:'wait',id:job.id,until:'terminal'},grant)).toMatchObject({job:report})
})

it('explains unsupported history paging on older hosts without retrying or encouraging resubmission',async()=>{
  const seen:Command[]=[]
  const {call}=await connect(async c=>{
    seen.push(c)
    throw Object.assign(Error('BAD_COMMAND'),{code:'E_LINK_REMOTE'})
  })
  const reply=await call({beforeId:'job-1',limit:3})
  expect(seen).toMatchObject([{kind:'list',beforeId:'job-1',limit:3}])
  expect(reply.isError).toBe(true)
  const {error}=JSON.parse(text(reply))
  expect(error.reason).toBe('BAD_COMMAND')
  expect(error.message).toMatch(/不支持|无法|不能|不具备/)
  expect(error.message).toMatch(/翻页|分页|续查|更早|历史|beforeId/i)
  expect(error.message).toMatch(/(不要|勿|别|无需|不必).{0,8}(重发|重提|重新提交|重复提交|重新发送)/)
})
