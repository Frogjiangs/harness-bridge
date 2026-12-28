/**
 * C02 · a submit refused on the DSH host keeps its specific reason all the way to T3.
 * The host (desktop.ts ensureAvailable) throws Error('SESSION_NOT_READY') with
 * code=<specific>; the link carries {message, code}; mcp.ts looks at
 * [message, remoteCode, code] in that order, so SESSION_NOT_READY always wins and the
 * specific advice H10 wrote (subscription-exhausted, EFFORT_NOT_SUPPORTED, ...) never shows.
 * Red = finding open.
 */
import {randomBytes} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {afterEach,describe,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
import {connectLocal,listenLocal,LocalLinkError} from '../../../../src/local-link.ts'

const fixture=fileURLToPath(new URL('./fixtures/link-error-server.ts',import.meta.url))
const cleanups:Array<()=>unknown>=[]
afterEach(async()=>{while(cleanups.length>0)await cleanups.pop()?.()})

async function mcp(...flags:string[]){
  const transport=new StdioClientTransport({command:process.execPath,args:['--experimental-transform-types','--no-warnings',fixture,...flags],stderr:'pipe'})
  const client=new Client({name:'c02',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  await client.connect(transport,{timeout:15_000});cleanups.push(()=>client.close())
  const r=await client.callTool({name:'bridge_submit',arguments:{requestId:'q-1',text:'任务'}},{timeout:20_000}) as CallToolResult
  return JSON.parse((r.content[0] as {text:string}).text) as {error:{reason:string;message:string}}
}

describe('C02 · a host refusal reason reaches T3',()=>{
  it('the real link turns the host refusal into E_LINK_REMOTE / SESSION_NOT_READY / remoteCode', async()=>{
    const name=`hb-c02-${process.pid}-${randomBytes(4).toString('hex')}`
    const listener=await listenLocal({name,onPair:async()=>true,
      // exactly what desktop.ts ensureAvailable() throws for an exhausted subscription
      handle:async()=>{throw Object.assign(Error('SESSION_NOT_READY'),{code:'SUBSCRIPTION_EXHAUSTED'})}})
    cleanups.push(()=>listener.close())
    const conn=await connectLocal({name,onCode:()=>undefined,timeoutMs:5000})
    cleanups.push(()=>conn.close())
    const e=await conn.request({kind:'submit',requestId:'q-1',text:'任务'}).catch(x=>x) as LocalLinkError
    expect(e).toBeInstanceOf(LocalLinkError)
    expect({code:e.code,message:e.message,remoteCode:e.remoteCode})
      .toEqual({code:'E_LINK_REMOTE',message:'SESSION_NOT_READY',remoteCode:'SUBSCRIPTION_EXHAUSTED'})
  },20_000)

  for(const remote of ['SUBSCRIPTION_EXHAUSTED','EFFORT_NOT_SUPPORTED','PERMISSION_BYPASS']){
    it(`T3 sees ${remote}, not the generic SESSION_NOT_READY`,async()=>{
      const r=await mcp(`--remote=${remote}`)
      expect(r.error.reason).toBe(remote)
    },30_000)
  }
})
