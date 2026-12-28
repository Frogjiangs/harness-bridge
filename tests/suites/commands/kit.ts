/**
 * A05 test kit: the real JobStore (in-memory SQLite) and Runner behind jobs(), with a backend
 * whose turns end only when a test says so. No network, account, model, desktop or Git.
 */
import {Runner,type Backend,type RunnerConfig} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'
import {jobs,type JobsOptions} from '../../../src/job-api.ts'

export const tick=()=>new Promise<void>(resolve=>setImmediate(resolve))
export const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms))

export type Turn={session:string;signal:AbortSignal;emit:(type:string,data:unknown,progress?:boolean)=>void;finish:(stopReason:string,text?:string,code?:string)=>void}
type Open={runners:Runner[];store:JobStore}
const opened:Open[]=[]

/** Stop every runner and close every store a test opened. */
export async function closeAll(){
  for(const {runners,store} of opened.splice(0)){
    for(const runner of runners)await runner.stop()
    store.close()
  }
}

/**
 * One store, any number of scopes on it. `session` fixes the session a scope's backend acquires
 * (a desktop binding's), otherwise each turn gets a fresh one.
 */
export function kit(options:{maxActive?:number;cancelMs?:number}={}){
  const store=new JobStore(':memory:')
  const open:Open={runners:[],store}
  opened.push(open)
  const turns:Turn[]=[]
  let fresh=0
  const runner=(scope:string,session?:string,extra:Partial<RunnerConfig>={})=>{
    const backend:Backend={
      async acquire(named){return named??session??`s-${++fresh}`},
      run(sessionId,_text,signal,emit){
        return new Promise(resolve=>{
          turns.push({session:sessionId,signal,emit,finish:(stopReason,text='done',code?:string)=>resolve({stopReason,text,...(code!==undefined?{code}:{})})})
        })
      },
    }
    const made=new Runner(store,scope,backend,{maxActive:options.maxActive??2,cancelMs:options.cancelMs??5_000,timeoutMs:60_000,...(session!==undefined?{session}:{}),...extra})
    open.runners.push(made)
    return made
  }
  const turn=(i:number)=>{
    const t=turns[i]
    if(!t)throw Error(`turn ${i} has not started`)
    return t
  }
  return {store,runner,turns,turn}
}

export const WRITE:JobsOptions={canWrite:true,desktop:false,route:async()=>({})}
export const READ:JobsOptions={canWrite:false,desktop:false,route:async()=>({})}
export const desk=(sessionId:string,canWrite=true):JobsOptions=>({canWrite,desktop:true,sessionId,route:async()=>({})})

export type Item={id:string;ok:boolean;value?:Record<string,unknown>;error?:string;message?:string}
/** jobs() for a batch, typed for assertions. */
export async function batch(runner:Runner,command:unknown,opts:JobsOptions=WRITE){
  return await jobs(runner,command,opts) as {items:Item[]}
}
