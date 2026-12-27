/** H10 probe 2: uncertain result, empty lookup, default wait, DSH off, unmapped refusal codes. */
import fs from 'node:fs'
import {fileURLToPath} from 'node:url'
import {Client} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
const fixture=fileURLToPath(new URL('./fixtures/server.ts',import.meta.url))
const outDir=fileURLToPath(new URL('../../../../../bridge-probes/',import.meta.url))
const log:any[]=[]
async function start(scenario:string,...flags:string[]){
  const transport=new StdioClientTransport({command:process.execPath,args:['--experimental-transform-types','--no-warnings',fixture,...flags],stderr:'pipe'})
  const client=new Client({name:'h10-probe',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  await client.connect(transport,{timeout:15_000})
  const call=async(tool:string,args:Record<string,unknown>={})=>{
    const t=Date.now();const r:any=await client.callTool({name:tool,arguments:args},{timeout:30_000})
    const text=r.content?.[0]?.text as string;log.push({scenario,tool,args,ms:Date.now()-t,isError:r.isError===true,text})
    try{return JSON.parse(text)}catch{return text}
  }
  return {call,close:()=>client.close()}
}
const a=await start('uncertain')
const e=await a.call('bridge_submit',{requestId:'u-1',text:'EMPTY 结果不确定'})
await a.call('bridge_wait',{id:e.id,until:'terminal',timeoutMs:5000})
await a.call('bridge_status',{id:e.id})
await a.call('bridge_list',{requestId:'never-sent'})
const l=await a.call('bridge_submit',{requestId:'u-long',text:'LONG 长任务'})
const q=await a.call('bridge_submit',{requestId:'u-queued',text:'排在后面的任务'})
await a.call('bridge_wait',{id:l.id})
await a.call('bridge_wait',{id:l.id,after:1})
await a.call('bridge_status',{id:q.id})
await a.close()
for(const [scenario,flag,tool,args] of [
  ['dsh-off-health','--fail=health:E_LINK_UNAVAILABLE','bridge_health',{}],
  ['dsh-off-health-closed','--fail=health:E_LINK_CLOSED','bridge_health',{}],
  ['dsh-off-status','--fail=status:E_LINK_UNAVAILABLE','bridge_status',{id:'job-1'}],
  ['flash-unconfirmed','--fail=submit:FLASH_1214_NOT_CONFIRMED','bridge_submit',{requestId:'e-1',text:'任务'}],
  ['allowance','--fail=submit:INSUFFICIENT_INCLUDED_ALLOWANCE','bridge_submit',{requestId:'e-1',text:'任务'}],
  ['model-missing','--fail=submit:MODEL_NOT_CONFIGURED','bridge_submit',{requestId:'e-1',text:'任务'}],
  ['queue-full','--fail=submit:QUEUE_FULL','bridge_submit',{requestId:'e-1',text:'任务'}],
  ['session-not-ready','--fail=submit:SESSION_NOT_READY','bridge_submit',{requestId:'e-1',text:'任务'}],
  ['journal-busy','--fail=submit:JOURNAL_BUSY','bridge_submit',{requestId:'e-1',text:'任务'}],
] as const){
  const c=await start(scenario,flag);await c.call(tool,args as any);await c.close()
}
fs.writeFileSync(outDir+'transcript2.json',JSON.stringify(log,null,2))
for(const x of log)process.stdout.write(`${x.scenario} ${x.tool} ${JSON.stringify(x.args)} ms=${x.ms}${x.isError?' ERR':''} :: ${x.text.replace(/\s+/g,' ').slice(0,600)}\n`)
