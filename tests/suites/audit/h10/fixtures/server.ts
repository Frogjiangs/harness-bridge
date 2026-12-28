/**
 * H10 isolated stdio server: the real serveMcp() in desktop mode (the tool list a T3 agent sees),
 * served by jobs() on a real Runner and an in-memory JobStore. No pipe, no DSH, no model, no network.
 * Health uses createDesktopHealth with an empty temp home and fake probes (never the real DSH home).
 * Flags: --read-only, --fail=<kind>:<CODE>[,...] (that command throws Error(CODE) before jobs()).
 * Task text controls the fake turn: contains LONG -> never ends; EMPTY -> empty answer; else answers in 150 ms.
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import {Runner,type Backend} from '../../../../../src/runner.ts'
import {JobStore} from '../../../../../src/store.ts'
import {jobs} from '../../../../../src/job-api.ts'
import {serveMcp} from '../../../../../src/mcp.ts'
import {createDesktopHealth,HealthProbeError} from '../../../../../src/health-report.ts'

const arg=(name:string)=>process.argv.find(a=>a.startsWith(`--${name}=`))?.slice(name.length+3)
const canWrite=!process.argv.includes('--read-only')
const fails=new Map((arg('fail')??'').split(',').filter(Boolean).map(s=>s.split(':') as [string,string]))
const store=new JobStore(':memory:')
const backend:Backend={
  async acquire(session){return session??'s-bound'},
  run(_session,text,signal){
    return new Promise(resolve=>{
      signal.addEventListener('abort',()=>resolve({stopReason:'cancelled',text:''}),{once:true})
      if(text.includes('LONG'))return
      setTimeout(()=>resolve({stopReason:'end_turn',text:text.includes('EMPTY')?'':`答案：${text.length}`}),150)
    })
  },
}
const runner=new Runner(store,'live:s-bound',backend,{maxActive:4,timeoutMs:600_000,session:'s-bound'})
const home=fs.mkdtempSync(path.join(os.tmpdir(),'h10-home-'))
const healthFail=fails.get('health')
const health=createDesktopHealth({handle:async()=>{
  if(healthFail)throw Error(healthFail)
  return {simulation:false,ready:true,target:'desktop',write:canWrite,subscriptionOnly:true,mode:'subscription'}
}} as never,{home:()=>home,probes:{alive:()=>undefined,bootedAt:()=>0,read:()=>undefined}})
await serveMcp(async command=>{
  const code=command.kind==='health'?undefined:fails.get(command.kind)
  if(code)throw Error(code)
  if(command.kind==='health')return health()
  if(command.kind==='pair'||command.kind==='connection'||command.kind==='disconnect')return {state:'paired',write:canWrite}
  return jobs(runner,command,{canWrite,desktop:true,sessionId:'s-bound',live:true,route:async()=>({pick:'auto'})})
},async()=>{await runner.stop();store.close();fs.rmSync(home,{recursive:true,force:true})},true,{
  healthError:cause=>cause instanceof HealthProbeError?cause:undefined,
})
