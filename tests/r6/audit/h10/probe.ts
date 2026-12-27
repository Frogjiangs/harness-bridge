/** H10 probe: drives fixtures/server.ts over real stdio and writes every request/reply to bridge-probes/. */
import fs from 'node:fs'
import {fileURLToPath} from 'node:url'
import {Client} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'

const fixture=fileURLToPath(new URL('./fixtures/server.ts',import.meta.url))
const outDir=fileURLToPath(new URL('../../../../../bridge-probes/',import.meta.url))
const log:Array<{scenario:string;tool?:string;args?:unknown;ms?:number;isError?:boolean;text?:string}>=[]

async function start(scenario:string,...flags:string[]){
  const transport=new StdioClientTransport({command:process.execPath,
    args:['--experimental-transform-types','--no-warnings',fixture,...flags],stderr:'pipe'})
  const client=new Client({name:'h10-probe',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  await client.connect(transport,{timeout:15_000})
  const call=async(tool:string,args:Record<string,unknown>={})=>{
    const t=Date.now()
    const r:any=await client.callTool({name:tool,arguments:args},{timeout:30_000})
    const text=r.content?.[0]?.text as string
    log.push({scenario,tool,args,ms:Date.now()-t,isError:r.isError===true,text})
    try{return JSON.parse(text)}catch{return text}
  }
  return {client,call,close:()=>client.close()}
}

const s=await start('tools')
const tools=(await s.client.listTools()).tools
fs.writeFileSync(outDir+'tools.json',JSON.stringify(tools,null,2))
// normal + duplicate + changed requestId + conflict + wait timeout + long task
const sub=await s.call('bridge_submit',{requestId:'r-1',text:'算一下 6*7'})
await s.call('bridge_submit',{requestId:'r-1',text:'算一下 6*7'})
await s.call('bridge_submit',{requestId:'r-1',text:'算一下 6*8'})
await s.call('bridge_wait',{id:sub.id??sub.job?.id})
await s.call('bridge_wait',{id:sub.id??sub.job?.id,until:'terminal',timeoutMs:15000})
await s.call('bridge_status',{id:sub.id??sub.job?.id})
await s.call('bridge_submit',{requestId:'r-1b',text:'算一下 6*7'})
const long=await s.call('bridge_submit',{requestId:'r-long',text:'LONG 十分钟任务'})
const lid=long.id??long.job?.id
const w1=await s.call('bridge_wait',{id:lid})
await s.call('bridge_wait',{id:lid,after:w1.cursor,until:'terminal',timeoutMs:15000})
await s.call('bridge_wait',{id:lid,after:w1.cursor,timeoutMs:2000})
await s.call('bridge_events',{id:lid})
await s.call('bridge_status',{id:lid,trace:true})
const emp=await s.call('bridge_submit',{requestId:'r-empty',text:'EMPTY 结果不确定'})
await s.call('bridge_wait',{id:emp.id??emp.job?.id,until:'terminal',timeoutMs:5000})
await s.call('bridge_status',{id:emp.id??emp.job?.id})
// 10 jobs
const ids:string[]=[]
for(let i=0;i<10;i++){const r=await s.call('bridge_submit',{requestId:`r-many-${i}`,text:i%3?`LONG 任务 ${i}`:`任务 ${i}`});ids.push(r.id??r.job?.id)}
await s.call('bridge_list',{})
await s.call('bridge_list',{requestId:'r-many-3'})
await s.call('bridge_status',{ids})
await s.call('bridge_cancel',{ids:ids.slice(0,3)})
await s.call('bridge_status',{ids:[ids[0],'no-such']})
await s.call('bridge_status',{id:'no-such'})
await s.call('bridge_route',{})
await s.call('bridge_health',{})
await s.call('bridge_submit',{requestId:'r-sid',text:'x',sessionId:'other'})
await s.call('bridge_submit',{requestId:'bad id!',text:'x'})
await s.call('bridge_wait',{id:lid,timeoutMs:60000})
await s.close()

const ro=await start('read-only','--read-only')
const r0=await ro.call('bridge_submit',{requestId:'ro-1',text:'只读下发任务'})
await ro.call('bridge_health',{})
await ro.close()

for(const [scenario,flag] of [
  ['unpaired-submit','--fail=submit:PAIR_REQUIRED,connection:PAIR_REQUIRED'],
  ['pair-expired','--fail=submit:PAIR_EXPIRED,status:PAIR_EXPIRED'],
  ['link-timeout','--fail=submit:E_LINK_TIMEOUT'],
  ['unknown-error','--fail=submit:SOMETHING_ELSE'],
  ['session-busy','--fail=submit:SESSION_BUSY'],
  ['flash-missing','--fail=submit:SUBSCRIPTION_UNAVAILABLE'],
  ['effort','--fail=submit:EFFORT_NOT_SUPPORTED'],
  ['reconcile','--fail=submit:SESSION_MUST_RECONCILE'],
  ['quota','--fail=submit:QUOTA_EXHAUSTED'],
  ['model','--fail=submit:MODEL_MISMATCH'],
  ['dsh-off','--fail=submit:E_LINK_CLOSED,health:E_LINK_UNAVAILABLE'],
  ['too-many-waits','--fail=wait:TOO_MANY_WAITS'],
  ['already-paired','--fail=pair:ALREADY_PAIRING_OR_PAIRED'],
] as const){
  const c=await start(scenario,flag)
  await c.call(scenario==='too-many-waits'?'bridge_wait':scenario==='already-paired'?'bridge_pair':'bridge_submit',
    scenario==='too-many-waits'?{id:'job-1'}:scenario==='already-paired'?{alias:'dsh-abc123'}:{requestId:'e-1',text:'任务'})
  if(scenario==='dsh-off')await c.call('bridge_health',{})
  if(scenario==='unpaired-submit')await c.call('bridge_connection',{})
  await c.close()
}
fs.writeFileSync(outDir+'transcript.json',JSON.stringify(log,null,2))
process.stdout.write(`tools=${tools.length} calls=${log.length}\n`)
