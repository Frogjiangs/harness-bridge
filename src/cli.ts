import {mkdirSync, mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {isAbsolute,join} from 'node:path'
import {parseArgs} from 'node:util'
import {createBroker} from './broker.ts'
import {resolveCliLocale} from './cli-i18n.ts'
import {serveMcp} from './mcp.ts'
import {TERMINAL,type Handle} from './protocol.ts'

type Receipt={id:string;state:string;sessionId?:string;result?:string;error?:string}
async function observe(call:Handle,job:Receipt){
 let after=0, latest=job
 const events:unknown[]=[]
 const until=Date.now()+30000
 while(!TERMINAL.has(latest.state)&&Date.now()<until){
   const reply=await call({kind:'wait',id:job.id,after,timeoutMs:5000}) as {job:Receipt;events:unknown[];cursor:number}
   latest=reply.job;after=reply.cursor;events.push(...reply.events)
 }
 if(!TERMINAL.has(latest.state))throw Error('DEMO_TIMEOUT')
 const history=await call({kind:'events',id:job.id,after:0})
 return {state:latest.state,answer:latest.result,error:latest.error,events:history}
}
async function demo(){
 const base=mkdtempSync(join(tmpdir(),'hb-demo-'))
 const root=join(base,'workspace'),state=join(base,'state')
 mkdirSync(root)
 let bridge:ReturnType<typeof createBroker>|undefined
 try{
   bridge=createBroker({root,state})
   const call=bridge.handle
   const queue=await Promise.all(['review','verify'].map((requestId,i)=>call({
     kind:'submit',requestId,text:i?'核实隔离状态并回复。':'检查本地模拟线路。'
   }))) as Receipt[]
   const first=await Promise.all(queue.map(j=>observe(call,j)))
   const dup=await call({kind:'submit',requestId:'review',text:'检查本地模拟线路。'}) as Receipt
   const receipt=await call({kind:'status',id:queue[0]!.id}) as Receipt
   const switched=await call({kind:'route',pick:'ollama'}) as {fixed?:string}
   const third=await call({kind:'submit',requestId:'switch',text:'只验证模拟线路切换。'}) as Receipt
   const changed=await observe(call,third)
   await bridge.close();bridge=undefined
   bridge=createBroker({root,state})
   const restored=await bridge.handle({kind:'submit',requestId:'review',text:'检查本地模拟线路。'}) as Receipt
   const continuation=await bridge.handle({kind:'submit',requestId:'continue',text:'继续同一隔离会话。',sessionId:receipt.sessionId}) as Receipt
   const resumed=await observe(bridge.handle,continuation)
   const result={mode:'isolated',accepted:queue.map(q=>q.state),parallel:first,
     duplicatePrevented:dup.id===queue[0]!.id&&restored.id===dup.id,
     selected:switched.fixed,changed,resumed,sessionPreserved:receipt.sessionId===(await bridge.handle({kind:'status',id:continuation.id}) as Receipt).sessionId}
   const passed=result.duplicatePrevented&&result.sessionPreserved&&[...first,changed,resumed].every(r=>r.state==='completed')&&changed.answer?.includes('Ollama')
   console.log(JSON.stringify({...result,passed:!!passed},null,2))
   if(!passed)process.exitCode=1
 }finally{await bridge?.close();rmSync(base,{recursive:true,force:true})}
}
async function main(){
 const cmd=process.argv[2]
 if(cmd==='demo')return demo()
 if(cmd==='reconcile'){
   const {values}=parseArgs({args:process.argv.slice(3),strict:true,allowPositionals:false,
     options:{root:{type:'string'},state:{type:'string'},id:{type:'string'},'confirmed-stopped':{type:'boolean'}}})
   if(!values.root||!values.state||!values.id||!values['confirmed-stopped'])throw Error('OWNER_CONFIRMATION_REQUIRED')
   const broker=createBroker({root:values.root,state:values.state})
   try{broker.acknowledge(values.id);console.log('已记录停止确认。原任务仍为 uncertain，未重发。')}
   finally{await broker.close()}
   return
 }
 if(cmd!=='mcp'){
   console.log('Harness Bridge · 本地隔离版\n  node lib/cli.js demo\n  node lib/cli.js mcp --root <绝对工作区> --state <独立状态目录> [--parallel 4] [--target acp|desktop]\n  HB_STATE_DIR=<独立目录> node lib/acp-host.js')
   if(cmd&&!['help','--help','-h'].includes(cmd))process.exitCode=2
   return
 }
 const {values}=parseArgs({args:process.argv.slice(3),strict:true,allowPositionals:false,
    options:{root:{type:'string'},state:{type:'string'},parallel:{type:'string'},target:{type:'string'}}})
 if(!values.root||!values.state||!isAbsolute(values.root)||!isAbsolute(values.state))throw Error('ABSOLUTE_PATHS_REQUIRED')
 if(values.target&&values.target!=='desktop'&&values.target!=='acp')throw Error('UNKNOWN_TARGET')
 const broker=createBroker({root:values.root,state:values.state,target:values.target==='desktop'?'desktop':'acp',parallel:Number(values.parallel??4)})
 const finish=()=>{void broker.close().finally(()=>process.exit(0))}
 process.once('SIGTERM',finish);process.once('SIGINT',finish)
 try{await serveMcp(broker.handle,broker.close,false,{locale:resolveCliLocale()})}
 finally{await broker.close()}
}
main().catch(e=>{
 const code=e instanceof Error&&/^[A-Z0-9_]+$/.test(e.message)?e.message:'BRIDGE_START_FAILED'
 console.error('Harness Bridge: '+code)
 process.exitCode=1
})
