import {afterEach,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {createServer} from '../../../src/mcp.ts'
import {jobs,type JobsOptions} from '../../../src/job-api.ts'
import type {Command,Handle} from '../../../src/protocol.ts'
import {closeAll,desk,kit,tick} from './kit.ts'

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
  const client=new Client({name:'open-list',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  clients.push(client)
  await client.connect(a)
  const call=(args:Record<string,unknown>)=>client.callTool({name:'bridge_list',arguments:args},{timeout:5_000})
  async function list(args:Record<string,unknown>={}){
    const reply=await call(args)
    expect(reply.isError,text(reply)).not.toBe(true)
    const rows=JSON.parse(text(reply))
    expect(Array.isArray(rows)).toBe(true)
    return rows as Array<{id:string;state:string;requestId:string|null}>
  }
  return {call,list}
}

const scope='live:main'
function access(write:boolean):JobsOptions{
  return {...desk('main',write),live:true,workers:{
    owns:id=>id==='worker-a'||id==='worker-b',
    target(){throw Error('unexpected dispatch')},
  }}
}

it('filters by scope, main session, owned workers and review before limiting, without changing receipts or dispatching',async()=>{
  const {store,runner,turn,turns}=kit({maxActive:3})
  const r=runner(scope)
  const other=store.create('live:other','different-scope','fixture').job
  store.start(other.scope,other.id,'main')
  const reviewed=r.submit('reviewed','work','worker-a')
  const pending=r.submit('unverified','work','worker-b')
  await tick()
  turn(0).finish('end_turn','')
  turn(1).finish('end_turn','')
  await tick()
  r.acknowledge(reviewed.id)
  r.submit('foreign','work','elsewhere')
  r.submit('foreign-queued','work','elsewhere')
  const running=r.submit('active','work','main')
  const stopping=r.submit('stopping','work','worker-a')
  const queued=r.submit('waiting','work','main')
  await tick()
  r.cancel(stopping.id)
  const before=store.list(scope)
  const count=turns.length
  for(const write of [true,false]){
    const opts=access(write)
    const {list}=await connect(c=>jobs(r,c,opts))
    const rows=await list({open:true,limit:4})
    expect(rows).toMatchObject([
      {id:pending.id,state:'uncertain',requestId:write?'unverified':null},
      {id:running.id,state:'running',requestId:write?'active':null},
      {id:stopping.id,state:'cancelling',requestId:write?'stopping':null},
      {id:queued.id,state:'queued',requestId:write?'waiting':null},
    ])
    for(const row of rows)expect(row).not.toHaveProperty('result')
  }
  expect(store.list(scope)).toEqual(before)
  expect(store.pendingReviews(scope)).toEqual(new Map([['worker-b',pending.id]]))
  expect(turns).toHaveLength(count)
})

function history(){
  const {store,runner}=kit()
  const r=runner(scope)
  const pending=store.create(scope,'old-hold','fixture',1000).job.id
  store.start(scope,pending,'worker-b')
  store.transition(scope,pending,['running'],'uncertain',{error:'PREVIOUS_OWNER_LOST'})
  const withdrawn=store.create(scope,'withdrawn','fixture').job.id
  store.transition(scope,withdrawn,['queued'],'cancelled',{error:'NOT_SENT'})
  store.create(scope,'refused','fixture',undefined,true)
  const completed=Array.from({length:501},(_,i)=>{
    const {id}=store.create(scope,'done-'+i,'fixture',3000+i).job
    store.start(scope,id,'worker-a')
    store.transition(scope,id,['running'],'completed',{result:'private answer'})
    return id
  })
  const opts=access(true)
  return {store,pending,completed,handle:(c:Command)=>jobs(r,c,opts)}
}

it('finds open jobs beyond 500 newer receipts in registration order, defaulting to 20',async()=>{
  const {store,pending,handle}=history()
  // Clock rollback must not reorder receipts.
  const queued=Array.from({length:100},(_,i)=>store.create(scope,'q-'+i,'fixture',5000-i,false,undefined,'main').job.id)
  const {list}=await connect(handle)
  for(const limit of [undefined,1,100]){
    const rows=await list({open:true,limit})
    expect(rows.map(row=>row.id)).toEqual([pending,...queued].slice(0,limit??20))
  }
})

it('pages 123 visible open jobs in registration order even after the entire first page completes',async()=>{
  const {store,runner}=kit()
  const r=runner(scope)
  const ids=Array.from({length:123},(_,i)=>{
    if(i===100)store.create(scope,'hidden','fixture',undefined,false,undefined,'elsewhere')
    return store.create(scope,'page-'+i,'fixture',5000-i,false,undefined,i<100?'main':'worker-a').job.id
  })
  const {list}=await connect(c=>jobs(r,c,access(true)))
  const first=await list({open:true,limit:100})
  expect(first.map(row=>row.id)).toEqual(ids.slice(0,100))
  const afterId=first.at(-1)!.id
  const next=await list({open:true,afterId})
  expect(next.map(row=>row.id)).toEqual(ids.slice(100,120))

  function complete(id:string){
    store.start(scope,id,'main')
    const done=store.transition(scope,id,['running'],'completed',{result:'private answer'})
    expect(done?.state).toBe('completed')
  }
  complete(afterId)
  expect((await list({open:true,afterId,limit:1})).map(row=>row.id)).toEqual([ids[100]])
  for(const {id} of first.slice(0,-1))complete(id)
  const second=await list({open:true,afterId,limit:100})
  expect([...first,...second].map(row=>row.id)).toEqual(ids)
  for(const row of second)expect(row).not.toHaveProperty('result')
  expect(JSON.stringify(second)).not.toContain('private answer')
  expect(await list({open:true,afterId:second.at(-1)!.id,limit:100})).toEqual([])
})

it('reports UNKNOWN_JOB for foreign-session, foreign-scope and missing cursors alike',async()=>{
  const {store,runner}=kit()
  const r=runner(scope)
  const foreign=store.create(scope,'other-session','fixture',undefined,false,undefined,'elsewhere').job
  const other=store.create('live:other','other-scope','fixture',undefined,false,undefined,'main').job
  const {call}=await connect(c=>jobs(r,c,access(true)))
  for(const afterId of [foreign.id,other.id,'00000000-0000-4000-8000-000000000000']){
    const reply=await call({open:true,afterId,limit:100})
    expect(reply.isError).toBe(true)
    expect(JSON.parse(text(reply)).error.reason).toBe('UNKNOWN_JOB')
  }
})

it('requires open:true and forbids requestId with afterId before forwarding',async()=>{
  const seen:Command[]=[]
  const {call}=await connect(async c=>{seen.push(c);return []})
  const afterId='job-1'
  for(const args of [{afterId},{afterId,open:false},{afterId,requestId:'one'},{afterId,open:true,requestId:'one'}]){
    expect((await call(args)).isError).toBe(true)
  }
  expect(seen).toEqual([])
})

it('keeps recent newest first and exact lookup case-sensitive even for old completed receipts',async()=>{
  const {completed,handle}=history()
  const {list}=await connect(handle)
  const recent=await list()
  expect(recent.map(row=>row.id)).toEqual(completed.slice(-20).reverse())
  const exact=await list({requestId:'done-0'})
  expect(exact).toMatchObject([{id:completed[0],state:'completed',requestId:'done-0'}])
  for(const row of [...recent,...exact])expect(row).not.toHaveProperty('result')
  expect(await list({requestId:'DONE-0'})).toEqual([])
})

it('refuses open with requestId and limits outside the integer range 1–100 before forwarding',async()=>{
  const seen:Command[]=[]
  const {call}=await connect(async c=>{seen.push(c);return []})
  for(const args of [{requestId:'one'},{limit:0},{limit:101},{limit:1.5}]){
    expect((await call({open:true,...args})).isError).toBe(true)
  }
  expect(seen).toEqual([])
})

it('explains an older host’s BAD_COMMAND without retrying or telling T3 to resubmit',async()=>{
  const seen:Command[]=[]
  const {call}=await connect(async c=>{
    seen.push(c)
    throw Object.assign(Error('BAD_COMMAND'),{code:'E_LINK_REMOTE'})
  })
  const reply=await call({open:true})
  expect(seen).toMatchObject([{kind:'list',open:true}])
  expect(reply.isError).toBe(true)
  const {error}=JSON.parse(text(reply))
  expect(error.reason).toBe('BAD_COMMAND')
  expect(error.message).toMatch(/不支持/)
  expect(error.message).toMatch(/(不要|勿|别|无需).{0,8}(重发|重提|重新提交|重复提交)/)
})
