/**
 * G01 · every exit a read-only reader or a portable diagnostic reaches, against request keys a
 * pattern cannot judge. A submitter's own requestId leaves only to the writable connection that
 * submitted it; a read-only reader sees null, or the exact safe key it typed itself.
 * G01_BASE (a directory with src/ and scripts/) reruns the same table on another build.
 */
import {afterEach,describe,expect,it} from 'vitest'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {createServer} from '../../../src/mcp.ts'
import type {Handle} from '../../../src/protocol.ts'
import type {JobsOptions} from '../../../src/job-api.ts'
import {Runner} from '../../../src/runner.ts'
import {JobStoreError,journalBusy} from '../../../src/store.ts'
import {READ,WRITE,closeAll,kit,tick} from './kit.ts'

const base=process.env.G01_BASE??resolve(import.meta.dirname,'../../..')
const load=(path:string)=>import(pathToFileURL(resolve(base,path)).href)
const {jobs,isShareable}=await load('src/job-api.ts').then(async m=>({jobs:m.jobs as (r:Runner,c:unknown,o:JobsOptions)=>Promise<unknown>,
  isShareable:(await load('src/diagnostics.ts')).isShareableRequestId as (v:unknown)=>boolean}))
const {diagnosticReport}=await load('src/diagnostics.ts') as {diagnosticReport:(input:unknown)=>unknown}
const {holdReply}=await load('scripts/desktop-session.mjs') as {holdReply:(name:string,args:Record<string,unknown>,upstream:unknown)=>CallToolResult}

const clients:Client[]=[]
afterEach(async()=>{
  for(const client of clients.splice(0))await client.close()
  await closeAll()
})

/** Accepted by the command grammar, so a submitter can really store them. */
const STORED=[
  'code-A1B2C3', // labelled six-character verification code (the 0.2.15 miss)
  'otp_9F3K2Q',
  'G-482913',
  'tel-138o0013o8000', // phone number split by letters
  '138-0013-8000', // phone number split by separators
  'sK9xQ2mLzP7tRb4W', // mixed-case token
  'alice.smith', // a person's name
  'pin.2468',
]
/** Refused by the grammar; an error must not quote them back. */
const REFUSED=['验证码１２３４５６','otp​123456','otp%3A123456','ｃｏｄｅ-A1B2C3','Bearer sk-live-AbCdEf']

const LIVE_READ:JobsOptions={...READ,desktop:true,live:true}
const SIM_READ:JobsOptions={...READ,desktop:true,live:false}
const readers=[['live desktop',LIVE_READ],['simulated desktop',SIM_READ],['plain',READ]] as const

async function seeded(requestId:string){
  const k=kit(),runner=k.runner('scope-g01')
  const job=runner.submit(requestId,'work for '+requestId)
  await tick()
  k.turns.at(-1)!.finish('end_turn','private answer')
  await tick()
  const other=runner.submit('ordinary-tag','other work')
  await tick()
  return {runner,id:job.id,other:other.id}
}

/** Each read-only exit of jobs(), keyed by name; values are what the reader receives. */
async function exits(runner:Runner,id:string,other:string,opts:JobsOptions,requestId:string){
  const out:Record<string,unknown>={}
  const at=async(name:string,command:unknown)=>{
    try{out[name]=await jobs(runner,command,opts)}
    catch(e){out[name]={thrown:e instanceof Error?{message:e.message,code:(e as {code?:unknown}).code}:String(e)}}
  }
  await at('status',{kind:'status',id})
  await at('status+trace',{kind:'status',id,trace:true})
  await at('status batch',{kind:'status',ids:[id,other]})
  await at('list',{kind:'list'})
  await at('list limit',{kind:'list',limit:100})
  await at('wait',{kind:'wait',id,timeoutMs:0})
  await at('wait terminal',{kind:'wait',id,timeoutMs:0,until:'terminal'})
  await at('events',{kind:'events',id})
  await at('health',{kind:'health'})
  await at('cancel',{kind:'cancel',id})
  await at('cancel batch',{kind:'cancel',ids:[id,other]})
  await at('unknown status',{kind:'status',id:'no-such-'+id})
  await at('route with pick',{kind:'route',pick:'go'})
  await at('submit',{kind:'submit',requestId,text:'again'})
  return out
}

describe.each(STORED)('stored request key %s',requestId=>{
  it.each(readers)('never reaches a %s read-only reader by default',async(_name,opts)=>{
    const {runner,id,other}=await seeded(requestId)
    const seen=await exits(runner,id,other,opts,requestId)
    for(const [exit,value] of Object.entries(seen))expect(JSON.stringify(value),exit).not.toContain(requestId)
    expect(seen.status).toMatchObject({id,requestId:null})
    expect((seen.list as Array<{id:string}>).find(row=>row.id===id)).toMatchObject({requestId:null})
    expect((seen.wait as {job:unknown}).job).toMatchObject({id,requestId:null})
    // The reader's own exact key comes back only if it is judged safe; otherwise nothing matches.
    const exact=await jobs(runner,{kind:'list',requestId},opts) as Array<{id:string;requestId:unknown}>
    if(isShareable(requestId))expect(exact).toEqual([expect.objectContaining({id,requestId})])
    else expect(exact).toEqual([])
    const near=await jobs(runner,{kind:'list',requestId:requestId.toUpperCase()===requestId?requestId.toLowerCase():requestId.toUpperCase()},opts)
    expect(JSON.stringify(near)).not.toContain(requestId)
  })

  it('stays with the writable connection: own key, dedupe and old-key lookup unchanged',async()=>{
    const {runner,id}=await seeded(requestId)
    expect(await jobs(runner,{kind:'status',id},WRITE)).toMatchObject({id,requestId,result:'private answer'})
    expect(await jobs(runner,{kind:'list',requestId},WRITE)).toMatchObject([{id,requestId}])
    expect(await jobs(runner,{kind:'submit',requestId,text:'work for '+requestId},WRITE)).toMatchObject({id,requestId})
    await expect(jobs(runner,{kind:'submit',requestId,text:'different'},WRITE)).rejects.toThrow()
  })

  it('never reaches a portable diagnostic, even from a writable reply',async()=>{
    const {runner,id}=await seeded(requestId)
    const job=await jobs(runner,{kind:'status',id,trace:true},WRITE) as {trace:Record<string,unknown>}
    const report=diagnosticReport({job,trace:job.trace})
    expect(JSON.stringify(report)).not.toContain(requestId)
    expect(report).toMatchObject({job:{requestId:null}})
    // Other caller-controlled text a reply may carry: connection name, client name, echoed
    // arguments and error text. None of it is a diagnostic fact.
    const noisy=diagnosticReport({
      health:{target:'desktop',mode:'subscription',simulation:false,paired:true,ready:true,write:true,
        alias:requestId.toLowerCase()+'-0123456789abcdef01234567',clientName:requestId,
        diagnostics:{state:'ready',next:'retry '+requestId,error:{code:'BAD_COMMAND',message:requestId}}},
      job:{...job,error:'failed for '+requestId,activity:{kind:'terminal',action:'none',message:requestId},args:{requestId}},
      trace:{...job.trace,steps:[{phase:requestId,at:1}],error:requestId},
      route:{simulation:false,lastUsed:requestId,error:{message:requestId}},
    })
    expect(JSON.stringify(noisy)).not.toContain(requestId)
    expect(JSON.stringify(noisy)).not.toContain(requestId.toLowerCase())
  })

  it.each(['bridge_status','bridge_wait','bridge_events','bridge_list'])('never passes the doctor --hold endpoint from a writable upstream: %s',name=>{
    const row={id:'2598f552-df05-4f65-a3d4-30f430d39078',requestId,state:'completed',simulation:false,result:'private answer',sessionId:'s-1'}
    const replies:Record<string,unknown>={
      bridge_status:{...row,trace:{id:row.id,state:'completed',steps:[]}},
      bridge_wait:{job:row,events:[],cursor:0,more:false},
      bridge_events:[{seq:1,type:'status',data:{state:'completed'},requestId}],
      bridge_list:[row],
    }
    const upstream={content:[{type:'text',text:JSON.stringify(replies[name])}]}
    expect(JSON.stringify(holdReply(name,{id:row.id},upstream))).not.toContain(requestId)
    const batch={content:[{type:'text',text:JSON.stringify({items:[{id:row.id,ok:true,value:row}]})}]}
    expect(JSON.stringify(holdReply('bridge_status',{ids:[row.id]},batch))).not.toContain(requestId)
    const failed={isError:true,content:[{type:'text',text:JSON.stringify({error:{code:'bridge_command_failed',reason:'UNKNOWN_JOB',message:'echo '+requestId}})}]}
    expect(JSON.stringify(holdReply(name,{id:row.id},failed))).not.toContain(requestId)
    // Exact lookup by the same safe key is the only echo.
    const exact=JSON.parse((holdReply('bridge_list',{requestId},{content:[{type:'text',text:JSON.stringify([row])}]}).content[0] as {text:string}).text)
    expect(exact[0].requestId).toBe(isShareable(requestId)&&requestId.length<=64?requestId:null)
  })
})

describe('doctor --hold job receipts',()=>{
  function read(name:string,args:Record<string,unknown>,value:unknown){
    const reply=holdReply(name,args,{content:[{type:'text',text:JSON.stringify(value)}]})
    expect(reply.isError).not.toBe(true)
    return JSON.parse((reply.content[0] as {text:string}).text)
  }
  const hidden={requestId:'private-tag',sessionId:'fixture-session',result:'private answer',message:'private advice'}
  const stopped={id:'stopped',state:'uncertain',reviewed:true}

  it.each(['any','all'])('keeps each wait group and only its public fields for until=%s',until=>{
    const ids=['finished','stopped','active','pending','late','missing']
    expect(read('bridge_wait',{ids,until},{
      done:[{...hidden,id:'finished',state:'completed',reviewed:true},{...hidden,...stopped,error:'CANCEL_NOT_CONFIRMED'}],
      running:[{...hidden,id:'active',state:'running'},{id:'pending',state:'queued'}],
      errors:[{...hidden,id:'late',error:'WAIT_UNCONFIRMED'},{id:'missing',error:'UNKNOWN_JOB',message:'private advice'}],
    })).toEqual({
      done:[{id:'finished',state:'completed',requestId:null},{...stopped,requestId:null,error:'CANCEL_NOT_CONFIRMED'}],
      running:[{id:'active',state:'running'},{id:'pending',state:'queued'}],
      errors:[{id:'late',error:'WAIT_UNCONFIRMED'},{id:'missing',error:'UNKNOWN_JOB'}],
    })
    expect(read('bridge_wait',{ids,until},{done:[],running:[]})).toEqual({done:[],running:[]})
  })

  it('keeps a confirmed stop on job rows only, including older single wait and batch status envelopes',()=>{
    const job={...hidden,...stopped},row={...stopped,requestId:null}
    expect(read('bridge_status',{id:job.id},job)).toEqual(row)
    expect(read('bridge_list',{},[job])).toEqual([row])
    expect(read('bridge_status',{ids:[job.id]},{items:[{id:job.id,ok:true,value:job}]}))
      .toEqual({items:[{id:job.id,ok:true,value:row}]})
    expect(read('bridge_wait',{id:job.id},{job,events:[],cursor:3,more:false}))
      .toEqual({job:row,events:[],cursor:3,more:false})
    const old={id:'legacy',state:'uncertain'}
    for(const reviewed of [undefined,false,1,'true',{value:true},[true]]){
      expect(read('bridge_status',{id:old.id},{...old,reviewed})).toEqual(old)
      expect(read('bridge_wait',{ids:[old.id]},{done:[{...old,reviewed}],running:[]})).toEqual({done:[old],running:[]})
    }
    expect(read('bridge_status',{id:'active'},{id:'active',state:'running',reviewed:true,trace:stopped}))
      .toEqual({id:'active',state:'running',trace:{id:'stopped',state:'uncertain'}})
  })

  it('never treats arbitrary values as wait rows, states, codes or public identifiers',()=>{
    const ids=['finished','active','late','pin-1234']
    const noisy={done:['private text',null,{id:'finished',state:'completed',error:'private text',data:'private text'}],
      running:[{id:'active',state:'private text'},{id:'pin-1234',state:'cancelling'}],
      errors:[['private text'],{id:'late',error:{code:'private text'}},{id:'late',error:'PRIVATE_TEXT'}]}
    expect(read('bridge_wait',{ids},noisy)).toEqual({
      done:[{id:'finished',state:'completed'}],running:[{id:null,state:'cancelling'}],errors:[],
    })
    expect(read('bridge_wait',{id:'active'},{job:{id:'active',state:'running'},...noisy}))
      .toEqual({job:{id:'active',state:'running'}})
    expect(read('bridge_wait',{ids},{done:'private text',running:{id:'active'},errors:'private text'})).toEqual({})
    expect(read('bridge_status',{id:'active'},{id:'active',state:'running',...noisy})).toEqual({id:'active',state:'running'})
  })
})

describe('free text a caller controls',()=>{
  it('a non-JSON upstream reply on --hold is a bare failure, never quoted back',()=>{
    for(const sample of [...REFUSED,...STORED]){
      const reply=holdReply('bridge_status',{id:sample},{isError:true,content:[{type:'text',text:'Input validation error: '+sample}]})
      expect(reply.isError).toBe(true)
      expect(JSON.stringify(reply)).not.toContain(sample)
    }
  })

  async function connect(handle:Handle,desktopOnly=true){
    const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
    await createServer(handle,desktopOnly).connect(serverSide)
    const client=new Client({name:'g01-exits',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
    clients.push(client)
    await client.connect(clientSide)
    return (name:string,args:Record<string,unknown>)=>client.callTool({name,arguments:args},{timeout:5_000}).then(
      r=>JSON.stringify(r),e=>String(e instanceof Error?e.message:e))
  }

  it.each(STORED)('MCP replies and handler errors never carry the stored key %s to a read-only reader',async sample=>{
    const {runner,id,other}=await seeded(sample)
    // A handler failure whose message carries the submitter's text must not be echoed.
    const call=await connect(async command=>{
      if(command.kind==='route')throw Error('route failed for '+sample)
      return jobs(runner,command,LIVE_READ)
    })
    const texts=await Promise.all([
      call('bridge_status',{id}),
      call('bridge_status',{id,trace:true}),
      call('bridge_status',{ids:[id,other]}),
      call('bridge_list',{}),
      call('bridge_list',{limit:100}),
      call('bridge_wait',{id,timeoutMs:0}),
      call('bridge_events',{id}),
      call('bridge_cancel',{id}),
      call('bridge_cancel',{ids:[id,other]}),
      call('bridge_submit',{requestId:'another-key',text:'t'}),
      call('bridge_route',{}),
      call('bridge_health',{}),
      call('bridge_connection',{}),
    ])
    texts.forEach((t,i)=>expect(t,'call '+i).not.toContain(sample))
    const exact=JSON.parse(JSON.parse(await call('bridge_list',{requestId:sample})).content[0].text)
    expect(exact).toEqual(isShareable(sample)?[expect.objectContaining({id,requestId:sample})]:[])
  })

  it.each(REFUSED)('a refused argument %j is not quoted back in the error',async sample=>{
    const {runner}=await seeded('ordinary-seed')
    const call=await connect(command=>jobs(runner,command,LIVE_READ))
    const texts=await Promise.all([
      call('bridge_list',{requestId:sample}),
      call('bridge_status',{id:sample}),
      call('bridge_status',{ids:[sample]}),
      call('bridge_events',{id:sample}),
      call('bridge_wait',{id:sample}),
      call('bridge_cancel',{id:sample}),
      call('bridge_submit',{requestId:sample,text:'t'}),
      call('bridge_pair',{alias:sample}),
    ])
    texts.forEach((t,i)=>expect(t,'call '+i).not.toContain(sample))
  })
})

describe('busy journal in a batch cancel',()=>{
  it('keeps per-item ITEM_FAILED and tells the caller to look up, then retry by the same id',async()=>{
    const k=kit({maxActive:1}),runner=k.runner('scope-busy')
    const a=runner.submit('busy-a','work'),b=runner.submit('busy-b','work')
    await tick()
    // The journal's own busy refusal (SQLITE_BUSY under a JobStoreError), as a competing writer causes it.
    const locked=Object.assign(Error('database is locked'),{code:'ERR_SQLITE_ERROR',errcode:5,errstr:'database is locked'})
    const busy=new JobStoreError('unavailable','busy',{cause:locked})
    expect(journalBusy(busy)).toBe(true)
    const cancel=runner.cancel.bind(runner)
    runner.cancel=(id:string)=>{if(id===a.id)throw busy;return cancel(id)}
    const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
    await createServer(command=>jobs(runner,command,WRITE),true).connect(serverSide)
    const client=new Client({name:'g01-busy',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
    clients.push(client)
    await client.connect(clientSide)
    const reply=JSON.parse(((await client.callTool({name:'bridge_cancel',arguments:{ids:[a.id,b.id]}})).content as Array<{text:string}>)[0]!.text)
    expect(reply.items[0]).toMatchObject({id:a.id,ok:false,error:'ITEM_FAILED'})
    expect(reply.items[1]).toMatchObject({id:b.id,ok:true})
    expect(runner.status(a.id).state).not.toBe('cancelled')
    // The wording belongs to the advice table (H10); the contract is the order of the steps:
    // look the original task up first, retry by the same id, never resend under a new key.
    const message:string=reply.items[0].message
    expect(message).toContain('bridge_status')
    expect(message.indexOf('bridge_status')).toBeLessThan(message.indexOf('重试'))
    expect(message).toMatch(/原/)
    expect(message).toMatch(/不要[^。]*(换|更换)/)
  })
})
