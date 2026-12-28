/**
 * S05 · what one T3 agent pays to hand work to DSH: tool-list size (once per session) and the
 * calls/reply size of a normal dispatch and of one error recovery, over real stdio against the
 * H10 fixture (real serveMcp desktop mode, real jobs()/Runner, in-memory store; no DSH, no model).
 * Tokens are an estimate: CJK chars x1 + other chars / 3.5. Run:
 *   node --experimental-transform-types --no-warnings tests/suites/audit/s05/measure.ts [label]
 */
import {fileURLToPath} from 'node:url'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'

const fixture=fileURLToPath(new URL('../h10/fixtures/server.ts',import.meta.url))
export const tokens=(s:string)=>{const cjk=(s.match(/[\u3000-\u9fff\uff00-\uffef]/g)??[]).length;return Math.round(cjk+(s.length-cjk)/3.5)}

export async function open(...flags:string[]){
  const transport=new StdioClientTransport({command:process.execPath,args:['--experimental-transform-types','--no-warnings',fixture,...flags],stderr:'pipe'})
  const client=new Client({name:'s05',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  await client.connect(transport,{timeout:15_000})
  const log:Array<{tool:string;tokens:number;ms:number}>=[]
  const call=async(name:string,args:Record<string,unknown>={})=>{
    const t0=performance.now()
    const r=await client.callTool({name,arguments:args},{timeout:200_000}) as CallToolResult
    const text=(r.content[0] as {text:string}).text
    // A call costs its arguments (written by the agent) plus its reply.
    log.push({tool:name,tokens:tokens(JSON.stringify(args))+tokens(text),ms:Math.round(performance.now()-t0)})
    return {isError:r.isError===true,text,json:(()=>{try{return JSON.parse(text)}catch{return undefined}})()}
  }
  return {client,call,log}
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  const out:Record<string,unknown>={label:process.argv[2]??'current'}
  {
    const {client,call,log}=await open()
    const {tools}=await client.listTools()
    const per=Object.fromEntries(tools.map(t=>[t.name,{desc:tokens(t.description??''),schema:tokens(JSON.stringify(t.inputSchema))}]))
    const all=JSON.stringify(tools)
    out.toolList={chars:all.length,bytes:Buffer.byteLength(all),tokens:tokens(all),per}
    // Normal: health -> submit -> wait(terminal) until done. result is in the wait reply.
    const h=await call('bridge_health')
    out.healthReply=h.text
    const s=await call('bridge_submit',{requestId:'s05-normal-1',text:'请计算 1+1'})
    let w=await call('bridge_wait',{id:s.json.id,until:'terminal',timeoutMs:15000})
    while(!['completed','failed','cancelled','uncertain'].includes(w.json?.job?.state))w=await call('bridge_wait',{id:s.json.id,after:w.json.cursor,until:'terminal',timeoutMs:15000})
    out.waitReply=w.text
    out.normal={calls:log.length,tokens:log.reduce((a,b)=>a+b.tokens,0),steps:[...log]}
    await client.close()
  }
  {
    // Recovery: submit with no receipt (link timeout) -> list by requestId -> resubmit same id -> wait.
    const {client,call,log}=await open('--fail=submit:E_LINK_TIMEOUT')
    const f=await call('bridge_submit',{requestId:'s05-rec-1',text:'请计算 2+2'})
    out.failReply=f.text
    const l=await call('bridge_list',{requestId:'s05-rec-1'})
    out.listReply=l.text
    out.recovery={calls:log.length,tokens:log.reduce((a,b)=>a+b.tokens,0),steps:[...log]}
    await client.close()
  }
  console.log(JSON.stringify(out,null,1))
}
