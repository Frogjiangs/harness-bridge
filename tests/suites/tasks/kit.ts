/**
 * A04 test kit: the real Runner on a real SQLite journal file in a throwaway directory, with a backend
 * whose acquisitions and turns end only when a test says so. It records every acquire, run, end and
 * release in order and flags any overlapping turn on one session. No network, model, account or desktop.
 */
import {mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Runner,type Backend,type RunnerConfig} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'

export const tick=()=>new Promise<void>(resolve=>setImmediate(resolve))
/** Drains the microtask chains a dispatch, a turn's end and a release take. */
export async function settle(rounds=6){for(let i=0;i<rounds;i++)await tick()}

export type Turn={
  session:string
  signal:AbortSignal
  emit:Parameters<Backend['run']>[3]
  finish:(stopReason:string,text?:string)=>void
  fail:(error:Error)=>void
  open:boolean
}
export type Acquisition={session?:string;resolve:(session?:string)=>void;reject:(error:Error)=>void}

const dirs:string[]=[]
const opened:Array<{runner:Runner;store:JobStore}>=[]

/** A fresh journal path in its own directory (the directory itself does not exist yet). */
export function journal(){
  const dir=mkdtempSync(join(tmpdir(),'hb-a04-'))
  dirs.push(dir)
  return join(dir,'state','jobs.sqlite')
}

/** Every byte the journal holds on disk (database, WAL and shared memory). */
export function onDisk(file:string){
  const dir=join(file,'..')
  return readdirSync(dir).map(name=>readFileSync(join(dir,name)).toString('latin1')).join('\n')
}

export async function closeAll(){
  for(const {runner,store} of opened.splice(0)){await runner.stop();store.close()}
  for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50})
}

export type HarnessOptions=RunnerConfig&{gate?:boolean;file?:string;scope?:string;store?:JobStore}

export function harness(o:HarnessOptions={}){
  const file=o.file??journal()
  const store=o.store??new JobStore(file)
  const scope=o.scope??'a04'
  const log:string[]=[]
  const turns:Turn[]=[]
  const acquiring:Acquisition[]=[]
  const busy=new Set<string>()
  const violations:string[]=[]
  let fresh=0
  const backend:Backend={
    async acquire(session){
      log.push(`acquire:${session??'*'}`)
      if(!o.gate)return session??`s-${++fresh}`
      return new Promise<string>((resolve,reject)=>{
        acquiring.push({session,resolve:value=>resolve(value??session??`s-${++fresh}`),reject})
      })
    },
    run(session,_text,signal,emit){
      log.push(`run:${session}`)
      if(busy.has(session))violations.push(`two turns at once on ${session}`)
      busy.add(session)
      return new Promise((resolve,reject)=>{
        const end=()=>{
          if(!turn.open)throw Error('turn settled twice')
          turn.open=false;busy.delete(session);log.push(`end:${session}`)
        }
        const turn:Turn={session,signal,emit,open:true,
          finish:(stopReason,text='done')=>{end();resolve({stopReason,text})},
          fail:error=>{end();reject(error)}}
        turns.push(turn)
      })
    },
    async release(session){log.push(`release:${session}`)},
  }
  const config:RunnerConfig={maxActive:o.maxActive??2,cancelMs:o.cancelMs??5_000,timeoutMs:o.timeoutMs??60_000}
  if(o.maxQueued!==undefined)config.maxQueued=o.maxQueued
  if(o.simulation!==undefined)config.simulation=o.simulation
  if(o.session!==undefined)config.session=o.session
  if(o.releaseSlotOnUnconfirmed!==undefined)config.releaseSlotOnUnconfirmed=o.releaseSlotOnUnconfirmed
  const runner=new Runner(store,scope,backend,config)
  opened.push({runner,store})
  const turn=(i:number)=>{
    const t=turns[i]
    if(!t)throw Error(`turn ${i} has not started`)
    return t
  }
  return {
    file,store,scope,runner,backend,log,turns,acquiring,violations,turn,
    /** Sessions of every backend.run call, in call order. */
    runs:()=>log.filter(entry=>entry.startsWith('run:')).map(entry=>entry.slice(4)),
  }
}
