/**
 * S05 · reply size of a finished task's wait when the desktop agent streamed its answer in N chunks
 * (desktop-agent.ts says 'text' per chunk; the runner keeps them as bodiless events). Real Runner,
 * jobs() and createServer over an in-memory MCP pair. 0.2.16 reply (events page) vs compact terminal reply. Run:
 *   node --experimental-transform-types --no-warnings tests/suites/audit/s05/measure-events.ts
 */
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {createServer} from '../../../../src/mcp.ts'
import {Runner,type Backend} from '../../../../src/runner.ts'
import {JobStore} from '../../../../src/store.ts'
import {jobs} from '../../../../src/job-api.ts'
import {tokens} from './measure.ts'

const out:Record<string,unknown>={}
for(const chunks of [20,80,250]){
  const store=new JobStore(':memory:')
  const answer='结论：'+'这是一段正常长度的回答。'.repeat(Math.ceil(chunks/4))
  const backend:Backend={async acquire(s){return s??'s-bound'},async run(_s,_t,_sig,emit){
    emit('progress',{phase:'started'});emit('progress',{phase:'step',step:1});emit('progress',{phase:'thinking'})
    for(let i=0;i<chunks;i++)emit('text',{attempt:1,delta:'片段'})
    emit('usage',{input:1200,output:chunks*4});emit('progress',{phase:'finished'})
    return {stopReason:'end_turn',text:answer}
  }}
  const runner=new Runner(store,'live:s-bound',backend,{maxActive:2,timeoutMs:60_000,session:'s-bound'})
  const [a,b]=InMemoryTransport.createLinkedPair()
  await createServer(c=>jobs(runner,c,{canWrite:true,desktop:true,sessionId:'s-bound',live:true,route:async()=>({})}),true).connect(b)
  const client=new Client({name:'s05e',version:'1'},{versionNegotiation:{mode:'legacy'}});await client.connect(a)
  const call=async(args:Record<string,unknown>)=>{const r=await client.callTool({name:'bridge_wait',arguments:args}) as CallToolResult;const t=(r.content[0] as {text:string}).text;return {t,j:JSON.parse(t)}}
  const sub=await client.callTool({name:'bridge_submit',arguments:{requestId:`e-${chunks}`,text:'x'}}) as CallToolResult
  const id=JSON.parse((sub.content[0] as {text:string}).text).id
  // Old: terminal wait, then every page while more:true (what the description tells the agent).
  let old=await call({id,until:'terminal',timeoutMs:15000});const oldCalls=[tokens(old.t)]
  while(old.j.more)oldCalls.push(tokens((old=await call({id,after:old.j.cursor,until:'terminal',timeoutMs:15000})).t))
  const firstOnly=oldCalls[0]
  const neu=await call({id,until:'terminal',timeoutMs:55000})
  out[`chunks=${chunks}`]={answerTokens:tokens(answer),oldFirstReply:firstOnly,oldAllPages:{calls:oldCalls.length,tokens:oldCalls.reduce((x,y)=>x+y,0)},waitMs:{calls:1,tokens:tokens(neu.t)},sameResult:neu.j.job.result===answer}
  await client.close();await runner.stop();store.close()
}
console.log(JSON.stringify(out,null,1))
