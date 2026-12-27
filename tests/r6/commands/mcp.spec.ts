/**
 * A05 · the real MCP surface: SDK Client ↔ createServer() over the SDK's in-memory transport,
 * served by jobs() on a real Runner and JobStore. The 11 tool names and the single-id calls
 * answer as before; ids batches answer item by item; illegal combinations are refused with a
 * reason code and Chinese advice before Handle runs.
 */
import {afterEach,describe,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {createServer} from '../../../src/mcp.ts'
import {jobs,type JobsOptions} from '../../../src/job-api.ts'
import {MAX_BATCH,type Command,type Handle} from '../../../src/protocol.ts'
import type {Runner} from '../../../src/runner.ts'
import {READ,WRITE,closeAll,desk,kit,tick} from './kit.ts'

const clients:Client[]=[]
afterEach(async()=>{
  for(const client of clients.splice(0))await client.close()
  await closeAll()
})

async function connect(handle:Handle){
  const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
  await createServer(handle).connect(serverSide)
  const client=new Client({name:'a05-commands-test',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  clients.push(client)
  await client.connect(clientSide)
  return {client,call:(name:string,args:Record<string,unknown>={})=>client.callTool({name,arguments:args},{timeout:5_000})}
}
/** Handle = jobs() on the runner, recording every command that reached it. */
async function serve(runner:Runner,opts:JobsOptions=WRITE){
  const seen:Command[]=[]
  const mcp=await connect(command=>{seen.push(command);return jobs(runner,command,opts)})
  return {...mcp,seen}
}
function text(result:CallToolResult){
  expect(result.content).toHaveLength(1)
  const block=result.content[0]
  if(block?.type!=='text')throw Error('expected one text block')
  return block.text
}
function value(result:CallToolResult):any{
  expect(result.isError,text(result)).not.toBe(true)
  return JSON.parse(text(result))
}
function failure(result:CallToolResult){
  expect(result.isError).toBe(true)
  return JSON.parse(text(result)) as {error:{code:string;reason?:string;message:string}}
}
async function seeded(){
  const k=kit({maxActive:2})
  const a=k.runner('scope-a'),b=k.runner('scope-b')
  const done=a.submit('done','work')
  await tick()
  k.turns.at(-1)!.finish('end_turn','private answer A')
  await tick()
  const running=a.submit('running','work'),busy=a.submit('busy','work')
  await tick()
  const queued=a.submit('queued','work')
  const other=b.submit('other','work')
  await tick()
  return {k,a,b,done,running,busy,queued,other}
}

it('distinguishes a non-accepted single cancel from a non-accepted submission on a busy journal',async()=>{
  const {call}=await connect(async()=>{throw Object.assign(Error('internal detail'),{remoteCode:'JOURNAL_BUSY'})})
  const cancel=failure(await call('bridge_cancel',{id:'one'})).error
  expect(cancel.reason).toBe('JOURNAL_BUSY')
  expect(cancel.message).toMatch(/原任务号.*取消/)
  const submit=failure(await call('bridge_submit',{requestId:'two',text:'offline'})).error
  expect(submit.reason).toBe('JOURNAL_BUSY')
  expect(submit.message).toMatch(/requestId.*相同输入/)
  expect(submit.message).not.toContain('internal detail')
})

describe('tool list',()=>{
  it('keeps exactly the 11 strict tools; status and cancel gain optional ids (and status trace) only',async()=>{
    const {client}=await connect(async command=>({command}))
    const {tools}=await client.listTools()
    expect(tools.map(tool=>tool.name).sort()).toEqual(['bridge_cancel','bridge_connection','bridge_disconnect','bridge_events',
      'bridge_health','bridge_list','bridge_pair','bridge_route','bridge_status','bridge_submit','bridge_wait'])
    const schema=(name:string)=>tools.find(tool=>tool.name===name)!.inputSchema as any
    for(const tool of tools)expect(tool.inputSchema).toMatchObject({type:'object',additionalProperties:false})
    const id={type:'string',minLength:1,maxLength:100,pattern:'^[\\w.:-]+$'}
    const ids={type:'array',items:id,minItems:1,maxItems:MAX_BATCH,uniqueItems:true}
    expect(Object.keys(schema('bridge_status').properties).sort()).toEqual(['id','ids','trace'])
    expect(schema('bridge_status').properties).toMatchObject({id,ids,trace:{type:'boolean'}})
    expect(Object.keys(schema('bridge_cancel').properties).sort()).toEqual(['id','ids'])
    expect(schema('bridge_cancel').properties).toMatchObject({id,ids})
    // Neither is required on its own: exactly one is, which the description and the handler enforce.
    expect(schema('bridge_status').required??[]).toEqual([])
    expect(schema('bridge_cancel').required??[]).toEqual([])
    for(const name of ['bridge_status','bridge_cancel']){
      const description=tools.find(tool=>tool.name===name)!.description!
      expect(description).toMatch(/\p{Script=Han}/u)
      expect(description).toContain('ids')
    }
    // Pairing stays one alias: no extended, remembered or send grant can come from MCP.
    expect(Object.keys(schema('bridge_pair').properties)).toEqual(['alias'])
    expect(schema('bridge_events').required).toEqual(['id'])
    // 0.2.19: id or ids (with until:"any"); neither is required by the schema, assertCommand refuses neither/both.
    expect(schema('bridge_wait').required??[]).toEqual([])
    expect(schema('bridge_wait').properties.ids).toMatchObject({type:'array',minItems:1,maxItems:MAX_BATCH})
    expect(schema('bridge_submit').required).toEqual(['requestId','text'])
    expect(schema('bridge_list').properties.requestId).toMatchObject(id)
    expect(schema('bridge_list').required??[]).toEqual([])
  })
})

it('looks up a retained request beyond the last 100 without crossing sessions, disclosing a result or dispatching',async()=>{
  const k=kit()
  const scope='live:mine',runner=k.runner(scope,'mine')
  function complete(ns:string,requestId:string,sessionId:string,at:number) {
    const id=k.store.create(ns,requestId,'fixture',at).job.id
    k.store.transition(ns,id,['queued'],'running',{sessionId})
    k.store.transition(ns,id,['running'],'completed',{result:'not in list'})
    return id
  }
  const id=complete(scope,'original','mine',1000)
  complete(scope,'other-session','elsewhere',1100)
  complete('live:other','other-scope','other',1200)
  for(let i=0;i<105;i++)complete(scope,'filler-'+i,'mine',1300+i)
  for(const write of [false,true]){
    const {call}=await serve(runner,{...desk('mine',write),live:true})
    const recent=value(await call('bridge_list',{limit:100}))
    expect(recent).toHaveLength(100)
    expect(recent.some((j:any)=>j.id===id)).toBe(false)
    const items=value(await call('bridge_list',{requestId:'original',limit:1}))
    expect(items).toMatchObject([{id,requestId:'original',state:'completed'}])
    expect(items[0]).not.toHaveProperty('result')
    for(const requestId of ['other-scope','other-session','missing','ORIGINAL'])
      expect(value(await call('bridge_list',{requestId}))).toEqual([])
    expect((await call('bridge_list',{requestId:''})).isError).toBe(true)
  }
  expect(k.turns).toHaveLength(0)
})

describe('original single-id calls',()=>{
  it('answer bridge_status and bridge_cancel exactly as the runner does',async()=>{
    const {a,done,queued}=await seeded()
    const {call,seen}=await serve(a)
    expect(value(await call('bridge_status',{id:done.id}))).toEqual(a.status(done.id))
    expect(value(await call('bridge_cancel',{id:queued.id}))).toEqual(a.status(queued.id))
    expect(a.status(queued.id).state).toBe('cancelled')
    expect(seen).toEqual([{kind:'status',id:done.id},{kind:'cancel',id:queued.id}])
    const unknown=failure(await call('bridge_status',{id:'no-such-job'}))
    expect(unknown).toEqual({error:{code:'bridge_command_failed',reason:'UNKNOWN_JOB',message:expect.stringMatching(/\p{Script=Han}/u)}})
  })

  it('keep read-only answers hidden and read-only cancel refused',async()=>{
    const {a,done,running}=await seeded()
    const {call}=await serve(a,READ)
    const status=value(await call('bridge_status',{id:done.id}))
    expect(status).not.toHaveProperty('result')
    expect(status.state).toBe('completed')
    expect(failure(await call('bridge_cancel',{id:running.id})).error.reason).toBe('READ_ONLY')
    expect(a.status(running.id).state).toBe('running')
  })

  it('attach a timeline only when a single status asks for trace',async()=>{
    const {a,running}=await seeded()
    Object.assign(a,{trace:(id:string)=>({id,state:'running',steps:[{phase:'queued',at:0},{phase:'sent',at:3}]})})
    const {call}=await serve(a,READ)
    expect(value(await call('bridge_status',{id:running.id}))).not.toHaveProperty('trace')
    expect(value(await call('bridge_status',{id:running.id,trace:true})).trace)
      .toEqual({id:running.id,state:'running',steps:[{phase:'queued',at:0},{phase:'sent',at:3}]})
  })
})

describe('batch calls',()=>{
  it('status: one entry per id, in order; absent and other-scope are the same UNKNOWN_JOB with advice',async()=>{
    const {a,done,running,queued,other}=await seeded()
    const {call}=await serve(a)
    const order=[running.id,'no-such-job',done.id,other.id,queued.id]
    const reply=value(await call('bridge_status',{ids:order}))
    expect(Object.keys(reply)).toEqual(['items'])
    expect(reply.items.map((item:any)=>item.id)).toEqual(order)
    expect(reply.items[0]).toEqual({id:running.id,ok:true,value:a.status(running.id)})
    expect(reply.items[2].value).toMatchObject({state:'completed',result:'private answer A'})
    expect(reply.items[4].value.state).toBe('queued')
    const advice=expect.stringMatching(/\p{Script=Han}/u)
    expect(reply.items[1]).toEqual({id:'no-such-job',ok:false,error:'UNKNOWN_JOB',message:advice})
    expect(reply.items[3]).toEqual({id:other.id,ok:false,error:'UNKNOWN_JOB',message:reply.items[1].message})
  })

  it('status for a read-only connection: states only, no answer text',async()=>{
    const {a,done,running}=await seeded()
    const {call}=await serve(a,READ)
    const result=await call('bridge_status',{ids:[done.id,running.id]})
    const reply=value(result)
    expect(reply.items.map((item:any)=>item.value.state)).toEqual(['completed','running'])
    expect(text(result)).not.toContain('private answer')
  })

  it('cancel: each entry on its own; the other scope is untouched; read-only refuses the batch',async()=>{
    const {k,a,b,done,running,busy,queued,other}=await seeded()
    expect(failure(await (await serve(a,READ)).call('bridge_cancel',{ids:[queued.id]})).error.reason).toBe('READ_ONLY')
    expect(a.status(queued.id).state).toBe('queued')
    const {call}=await serve(a)
    const reply=value(await call('bridge_cancel',{ids:[queued.id,other.id,running.id,done.id,'no-such-job']}))
    expect(reply.items.map((item:any)=>item.ok?item.value.state:item.error))
      .toEqual(['cancelled','UNKNOWN_JOB','cancelling','completed','UNKNOWN_JOB'])
    expect(b.status(other.id).state).toBe('running')
    expect(a.status(busy.id).state).toBe('running')
    expect(k.turns.filter(turn=>turn.signal.aborted)).toHaveLength(1)
  })
})

describe('refusals',()=>{
  it('refuses every illegal combination with a reason code and Chinese advice, before Handle',async()=>{
    const {a,done}=await seeded()
    const {call,seen}=await serve(a)
    const ids=(n:number)=>Array.from({length:n},(_,i)=>`job-${i}`)
    const cases:Array<[string,Record<string,unknown>,string]>=[
      ['bridge_status',{id:done.id,ids:[done.id]},'ID_OR_IDS'],
      ['bridge_cancel',{id:done.id,ids:['job-1']},'ID_OR_IDS'],
      ['bridge_status',{},'ID_OR_IDS'],
      ['bridge_cancel',{},'ID_OR_IDS'],
      ['bridge_status',{ids:[]},'BATCH_SIZE'],
      ['bridge_cancel',{ids:ids(MAX_BATCH+1)},'BATCH_SIZE'],
      ['bridge_status',{ids:[done.id,done.id]},'BATCH_DUPLICATE'],
      ['bridge_cancel',{ids:['job-1','job-2','job-1']},'BATCH_DUPLICATE'],
      ['bridge_status',{ids:[done.id],trace:true},'TRACE_SINGLE_ONLY'],
    ]
    for(const [name,args,reason] of cases){
      const {error}=failure(await call(name,args))
      expect(error,`${name} ${JSON.stringify(args)}`).toMatchObject({code:'bridge_command_failed',reason})
      expect(error.message).toMatch(/\p{Script=Han}/u)
    }
    expect(seen).toEqual([])
  })

  it('rejects ill-typed ids, an undeclared trace and every pairing extra at the schema, before Handle',async()=>{
    const {a,done}=await seeded()
    const {call,seen}=await serve(a)
    for(const [name,args] of [
      ['bridge_status',{ids:['../other']}],['bridge_status',{ids:'job-1'}],['bridge_status',{ids:[7]}],
      ['bridge_status',{ids:['x'.repeat(101)]}],['bridge_status',{id:done.id,trace:'yes'}],
      ['bridge_cancel',{id:done.id,trace:true}],['bridge_cancel',{ids:[done.id],cwd:'C:\\private-fixture-value'}],
      ['bridge_pair',{alias:'local-1',extended:true}],['bridge_pair',{alias:'local-1',remembered:true}],
      ['bridge_pair',{alias:'local-1',allowSend:true}],
    ] as Array<[string,Record<string,unknown>]>){
      const result=await call(name,args)
      expect(result.isError,`${name} ${JSON.stringify(args)}`).toBe(true)
      expect(text(result)).not.toContain('private-fixture-value')
    }
    expect(seen).toEqual([])
  })

  it('tells the caller when the far side is an older bridge that refuses ids or trace, keeping BAD_COMMAND',async()=>{
    // What an older desktop host's refusal looks like after the local link: no rule, just BAD_COMMAND.
    const older=async(command:Command)=>{
      if(('ids' in command&&command.ids!==undefined)||('trace' in command&&command.trace!==undefined)){
        throw Object.assign(Error('BAD_COMMAND'),{code:'E_LINK_REMOTE',remoteCode:undefined})
      }
      return {command}
    }
    const {call}=await connect(older)
    for(const [name,args] of [['bridge_status',{ids:['job-1','job-2']}],['bridge_cancel',{ids:['job-1']}],
      ['bridge_status',{id:'job-1',trace:true}]] as Array<[string,Record<string,unknown>]>){
      const {error}=failure(await call(name,args))
      expect(error).toMatchObject({code:'bridge_command_failed',reason:'BAD_COMMAND'})
      expect(error.message).toMatch(/旧版/)
      expect(error.message).toContain('id')
    }
    // The original single call still works against it, and keeps its old generic answer on failure.
    expect(value(await call('bridge_status',{id:'job-1'}))).toEqual({command:{kind:'status',id:'job-1'}})
    const single=await connect(async()=>{throw Error('BAD_COMMAND')})
    // H10: a bare code the table does not name is still returned as the reason, without the older-bridge advice.
    const plain=failure(await single.call('bridge_status',{id:'job-1'})).error
    expect(plain.reason).toBe('BAD_COMMAND')
    expect(plain.message).not.toMatch(/旧版桥接/)
  })

  it('maps a rule that comes back from the far side as remoteCode to the same advice',async()=>{
    const {call}=await connect(async()=>{throw Object.assign(Error('BAD_COMMAND'),{code:'E_LINK_REMOTE',remoteCode:'BATCH_DUPLICATE'})})
    expect(failure(await call('bridge_cancel',{ids:['job-1']})).error.reason).toBe('BATCH_DUPLICATE')
  })

  it('gives specific next-step guidance for bridge-generated error codes not duplicated in advice',async()=>{
    for(const [code,expected] of [
      ['BRIDGE_STOPPED','Bridge 已停止'],
      ['CONTROL_NOT_ACCEPTED','斜杠控制指令'],
      ['NOT_ENABLED','尚未启用桥接'],
    ] as const){
      const {call}=await connect(async()=>{throw Error(code)})
      const err=failure(await call('bridge_status',{id:'job-1'})).error
      expect(err.reason).toBe(code)
      expect(err.message).toContain(expected)
      expect(err.message).not.toBe('调用失败。先调用 bridge_health，按 diagnostics.next 处理；不要重发任务。')
    }
  })
})
