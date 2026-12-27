/**
 * H10 · what an agent sees over real stdio (desktop tool list, real jobs()/Runner, in-memory store).
 * Each case states the reply an agent needs to act correctly the first time. Red = finding still open.
 */
import {randomBytes,randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {afterEach,describe,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {connectLocal,listenLocal} from '../../../../src/local-link.ts'
import {createServer} from '../../../../src/mcp.ts'
import {reconcileError,Runner,type Backend} from '../../../../src/runner.ts'
import {JobStore} from '../../../../src/store.ts'
import {jobs} from '../../../../src/job-api.ts'

const fixture=fileURLToPath(new URL('./fixtures/server.ts',import.meta.url))
const open:Client[]=[]
const cleanups:Array<()=>unknown>=[]
afterEach(async()=>{
  for(const c of open.splice(0))await c.close()
  while(cleanups.length>0)await cleanups.pop()?.()
})
async function start(...flags:string[]){
  const transport=new StdioClientTransport({command:process.execPath,args:['--experimental-transform-types','--no-warnings',fixture,...flags],stderr:'pipe'})
  const client=new Client({name:'h10',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  await client.connect(transport,{timeout:15_000});open.push(client)
  const call=async(name:string,args:Record<string,unknown>={})=>{
    const r=await client.callTool({name,arguments:args},{timeout:20_000}) as CallToolResult
    const t=(r.content[0] as {text:string}).text
    return {isError:r.isError===true,text:t,json:(()=>{try{return JSON.parse(t)}catch{return undefined}})()}
  }
  return {client,call}
}

describe('H10 agent usability',()=>{
  it('F1 a >32000-char task returns JSON TEXT_TOO_LONG, while 9000 chars is accepted',async()=>{
    const {call}=await start()
    const over=await call('bridge_submit',{requestId:'long-text',text:'x'.repeat(32_001)})
    expect(over.isError).toBe(true)
    expect(over.json).toMatchObject({error:{code:'bridge_command_failed',reason:'TEXT_TOO_LONG'}})
    expect(over.json.error.message).not.toMatch(/sessionId/)
    expect(over.json.error.message).toMatch(/32000/)
    expect(over.json.error.message).toMatch(/本次未提交/)
    const ok=await call('bridge_submit',{requestId:'mid-text',text:'汉'.repeat(9000)})
    expect(ok.isError).toBe(false)
    expect(ok.json.id).toBeTypeOf('string')
  },30_000)

  it('F1b host rejects >32000 with TEXT_TOO_LONG and connector translates 0.2.15 8000-char BOUND_SESSION_ONLY',async()=>{
    const store=new JobStore(':memory:')
    const backend:Backend={async acquire(s){return s??'s-bound'},run:()=>new Promise(()=>{})}
    const runner=new Runner(store,'live:s-bound',backend,{maxActive:1,timeoutMs:60_000})
    const opts={canWrite:true,desktop:true,sessionId:'s-bound',live:true,route:async()=>({})}
    await expect(jobs(runner,{kind:'submit',requestId:'old-over',text:'x'.repeat(32_001)},opts)).rejects.toThrow('TEXT_TOO_LONG')
    await expect(jobs(runner,{kind:'submit',requestId:'old-ok',text:'汉'.repeat(32_000)},opts)).resolves.toMatchObject({requestId:'old-ok'})
    await expect(jobs(runner,{kind:'submit',requestId:'old-sid',text:'x',sessionId:'other'},opts)).rejects.toThrow('BOUND_SESSION_ONLY')
    await runner.stop();store.close()
    // Against a 0.2.15 plugin that throws BOUND_SESSION_ONLY for >8000 chars, never blame sessionId.
    const legacy=await start('--fail=submit:BOUND_SESSION_ONLY')
    const r=await legacy.call('bridge_submit',{requestId:'legacy-long',text:'汉'.repeat(8001)})
    expect(r.isError).toBe(true)
    expect(r.json).toMatchObject({error:{code:'bridge_command_failed',reason:'TEXT_TOO_LONG'}})
    expect(r.json.error.message).toMatch(/旧版插件只收 8000 字/)
    expect(r.json.error.message).toMatch(/升级插件/)
    expect(r.json.error.message).toMatch(/缩短/)
    expect(r.json.error.message).not.toMatch(/sessionId/)
  },30_000)

  it('F2 a refusal keeps its exact reason code (known or bare) instead of collapsing into UNKNOWN_ERROR',async()=>{
    const {call}=await start('--fail=submit:INSUFFICIENT_INCLUDED_ALLOWANCE')
    const r=await call('bridge_submit',{requestId:'q-1',text:'任务'})
    expect(r.isError).toBe(true)
    expect(r.json.error.reason).toBe('INSUFFICIENT_INCLUDED_ALLOWANCE')
    expect(r.json.error.message).toMatch(/额度不足.*任务没有发出/)

    const unmapped=await start('--fail=submit:CUSTOM_HOST_REFUSAL')
    const u=await unmapped.call('bridge_submit',{requestId:'q-2',text:'任务'})
    expect(u.isError).toBe(true)
    expect(u.json.error.reason).toBe('CUSTOM_HOST_REFUSAL')
    expect(u.json.error.reason).not.toBe('UNKNOWN_ERROR')
  },30_000)

  it('F2b host refusal reasons survive the real local-link E_LINK_REMOTE/remoteCode shape into MCP',async()=>{
    const jobId=randomUUID()
    const name=`hb-h10-${process.pid}-${randomBytes(4).toString('hex')}`
    const listener=await listenLocal({
      name,
      onPair:async()=>true,
      handle:async(_peer,body)=>{
        const req=(body as {requestId?:string}).requestId
        if(req==='reconcile')throw reconcileError(jobId)
        throw Object.assign(Error('SESSION_NOT_READY'),{code:req})
      },
    })
    cleanups.push(()=>listener.close())
    const conn=await connectLocal({name,onCode:()=>undefined,timeoutMs:5000})
    cleanups.push(()=>conn.close())
    const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
    await createServer(cmd=>conn.request(cmd),true).connect(serverSide)
    const client=new Client({name:'h10-link',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
    open.push(client)
    await client.connect(clientSide)
    const call=async(requestId:string)=>{
      const res=await client.callTool({name:'bridge_submit',arguments:{requestId,text:'任务'}},{timeout:15_000}) as CallToolResult
      return {isError:res.isError===true,json:JSON.parse((res.content[0] as {text:string}).text)}
    }

    for(const remote of ['SUBSCRIPTION_EXHAUSTED','EFFORT_NOT_SUPPORTED','PERMISSION_BYPASS']){
      const res=await call(remote)
      expect(res.isError).toBe(true)
      expect(res.json.error.reason).toBe(remote)
      expect(res.json.error.message).toMatch(/没有发出/)
    }
    const rec=await call('reconcile')
    expect(rec.isError).toBe(true)
    expect(rec.json.error).toMatchObject({reason:'SESSION_MUST_RECONCILE',jobId})
    expect(rec.json.error.message).toContain(jobId)
  },30_000)

  it('F3 a requestId lookup that finds nothing: bridge_list says what [] means and submit errors keep the safe retry rule',async()=>{
    // The reply keeps its contract (an array); [] caveat lives once on bridge_list, and submit failures carry FIND_SUBMISSION.
    const {client,call}=await start()
    expect((await call('bridge_list',{requestId:'never-sent'})).json).toEqual([])
    const tools=(await client.listTools()).tools
    const list=tools.find(t=>t.name==='bridge_list')!.description!
    const submit=tools.find(t=>t.name==='bridge_submit')!
    const reqDesc=(submit.inputSchema.properties as Record<string,{description?:string}>).requestId?.description??''
    expect(list).toMatch(/\[\] 只代表当前会话没有登记/)
    expect(reqDesc).toContain('重试用原号同文本')
    expect(reqDesc).toContain('换新号')
    expect(submit.description!).not.toMatch(/；不要重发。$/)
    const lost=await start('--fail=submit:E_LINK_TIMEOUT')
    const err=await lost.call('bridge_submit',{requestId:'lost-f3',text:'任务'})
    expect(err.isError).toBe(true)
    expect(err.json.error.message).toMatch(/同一 requestId 和相同文本再提交一次/)
    expect(err.json.error.message).toMatch(/不要换新 requestId/)
  },30_000)

  it('F4 after an uncertain task, a new submit is refused up front, not accepted and then failed',async()=>{
    const {call}=await start()
    const u=await call('bridge_submit',{requestId:'u-1',text:'EMPTY'})
    await call('bridge_wait',{id:u.json.id,until:'terminal',timeoutMs:5000})
    const next=await call('bridge_submit',{requestId:'u-2',text:'下一个任务'})
    expect(next.isError).toBe(true)
    expect(next.json.error).toMatchObject({code:'bridge_command_failed',reason:'SESSION_MUST_RECONCILE',jobId:u.json.id})
    expect(next.json.error.message).toContain(`请用户先在 DSH 核对任务 ${u.json.id}，确认已停止后在桥接面板解除暂停，再提交`)
    // The refused requestId is never registered; replaying the existing requestId still returns its receipt.
    expect((await call('bridge_list',{requestId:'u-2'})).json).toEqual([])
    const replay=await call('bridge_submit',{requestId:'u-1',text:'EMPTY'})
    expect(replay.isError).toBe(false)
    expect(replay.json).toMatchObject({id:u.json.id,state:'uncertain'})
  },30_000)

  it('F5 desktop bridge_submit keeps optional sessionId (refusing unknown as BOUND_SESSION_ONLY) while desktop bridge_route omits sessionId',async()=>{
    const {client,call}=await start()
    const tools=(await client.listTools()).tools
    const submitProps=(tools.find(t=>t.name==='bridge_submit')!.inputSchema.properties??{}) as Record<string,{description?:string}>
    expect(Object.keys(submitProps)).toContain('sessionId')
    expect(submitProps.sessionId?.description).toContain('"new"')
    expect(submitProps.sessionId?.description).toMatch(/省略.*主对话/)
    const routeProps=(tools.find(t=>t.name==='bridge_route')!.inputSchema.properties??{}) as Record<string,{description?:string}>
    expect(Object.keys(routeProps)).not.toContain('sessionId')
    const sub=await call('bridge_submit',{requestId:'sid-compat',text:'x',sessionId:'other'})
    expect(sub.isError).toBe(true)
    expect(sub.json).toMatchObject({error:{code:'bridge_command_failed',reason:'BOUND_SESSION_ONLY'}})
    const route=await call('bridge_route',{sessionId:'other'})
    expect(route.isError).toBe(true)
  },30_000)
})
