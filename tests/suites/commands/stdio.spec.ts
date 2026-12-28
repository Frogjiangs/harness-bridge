/**
 * A05 · the same calls through a real MCP stdio child process (SDK StdioClientTransport →
 * serveMcp → jobs → Runner/JobStore). Old single-id calls, batches and refusals, end to end.
 * The child runs only the local fixture: in-memory store, no model, no network.
 */
import {fileURLToPath} from 'node:url'
import {afterEach,describe,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
import {MAX_BATCH} from '../../../src/protocol.ts'

const fixture=fileURLToPath(new URL('./fixtures/stdio-server.ts',import.meta.url))
type Seed={done:string;running:string;queued:string;other:string}
const sessions:Array<{client:Client;wireErrors:Error[]}>=[]
afterEach(async()=>{
  for(const {client,wireErrors} of sessions.splice(0)){
    await client.close()
    expect(wireErrors).toEqual([])
  }
})

async function start(...flags:string[]){
  const transport=new StdioClientTransport({command:process.execPath,
    args:['--experimental-transform-types','--no-warnings',fixture,...flags],stderr:'pipe'})
  const client=new Client({name:'a05-stdio-test',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  const wireErrors:Error[]=[]
  client.onerror=error=>wireErrors.push(error)
  sessions.push({client,wireErrors})
  let stderr=''
  const ready=Promise.withResolvers<Seed>()
  transport.stderr?.on('data',(chunk:Buffer)=>{
    stderr+=chunk.toString('utf8')
    const line=/fixture:ready (\{.*\})\n/.exec(stderr)
    if(line)ready.resolve(JSON.parse(line[1]!) as Seed)
  })
  await client.connect(transport,{timeout:10_000})
  const seed=await ready.promise
  return {client,seed,stderr:()=>stderr,
    call:(name:string,args:Record<string,unknown>={})=>client.callTool({name,arguments:args},{timeout:5_000})}
}
function text(result:CallToolResult){
  const block=result.content[0]
  if(result.content.length!==1||block?.type!=='text')throw Error('expected one text block')
  return block.text
}
const value=(result:CallToolResult):any=>{expect(result.isError,text(result)).not.toBe(true);return JSON.parse(text(result))}
const failure=(result:CallToolResult)=>{expect(result.isError).toBe(true);return JSON.parse(text(result)).error as {reason?:string;message:string}}

describe('MCP over stdio',()=>{
  it('serves the original single-id calls and the batches of the same tools',async()=>{
    const {client,seed,call}=await start()
    expect((await client.listTools()).tools).toHaveLength(10)
    const single=value(await call('bridge_status',{id:seed.done}))
    expect(single).toMatchObject({id:seed.done,state:'completed',result:'stdio fixture answer'})
    expect(single).not.toHaveProperty('trace')
    expect(value(await call('bridge_status',{id:seed.running,trace:true})).trace)
      .toMatchObject({id:seed.running,state:'running',steps:expect.any(Array)})

    const order=[seed.queued,seed.other,seed.done,'no-such-job',seed.running]
    const status=value(await call('bridge_status',{ids:order}))
    expect(status.items.map((item:any)=>[item.id,item.ok?item.value.state:item.error])).toEqual([
      [seed.queued,'queued'],[seed.other,'UNKNOWN_JOB'],[seed.done,'completed'],['no-such-job','UNKNOWN_JOB'],[seed.running,'running']])
    const {id:_a,...otherScope}=status.items[1],{id:_b,...absent}=status.items[3]
    expect(otherScope).toEqual(absent)
    expect(absent.message).toMatch(/\p{Script=Han}/u)

    const cancel=value(await call('bridge_cancel',{ids:[seed.queued,seed.other,seed.running,seed.done]}))
    expect(cancel.items.map((item:any)=>item.ok?item.value.state:item.error)).toEqual(['cancelled','UNKNOWN_JOB','cancelling','completed'])
    await expect.poll(async()=>value(await call('bridge_status',{id:seed.running})).state).toBe('cancelled')
    // The other scope's job was neither cancelled nor revealed: from here it is still just unknown.
    expect(failure(await call('bridge_cancel',{id:seed.other})).reason).toBe('UNKNOWN_JOB')
  })

  it('refuses illegal combinations with reasons and keeps a read-only connection from answers and cancel',async()=>{
    const writer=await start()
    for(const [args,reason] of [
      [{id:writer.seed.done,ids:[writer.seed.done]},'ID_OR_IDS'],[{ids:[writer.seed.done,writer.seed.done]},'BATCH_DUPLICATE'],
      [{ids:Array.from({length:MAX_BATCH+1},(_,i)=>`job-${i}`)},'BATCH_SIZE'],[{ids:[writer.seed.done],trace:true},'TRACE_SINGLE_ONLY'],
    ] as Array<[Record<string,unknown>,string]>){
      const error=failure(await writer.call('bridge_status',args))
      expect(error.reason).toBe(reason)
      expect(error.message).toMatch(/\p{Script=Han}/u)
    }
    expect((await writer.call('bridge_pair',{alias:'local-1',extended:true})).isError).toBe(true)

    const reader=await start('--read-only')
    const result=await reader.call('bridge_status',{ids:[reader.seed.done,reader.seed.running]})
    expect(value(result).items.map((item:any)=>item.value.state)).toEqual(['completed','running'])
    expect(text(result)).not.toContain('stdio fixture answer')
    expect(failure(await reader.call('bridge_cancel',{ids:[reader.seed.queued]})).reason).toBe('READ_ONLY')
    expect(failure(await reader.call('bridge_cancel',{id:reader.seed.queued})).reason).toBe('READ_ONLY')
    expect(value(await reader.call('bridge_status',{id:reader.seed.queued})).state).toBe('queued')
  })
})
