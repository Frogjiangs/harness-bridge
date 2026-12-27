/**
 * R6 · B03 recovery kit, process part: throwaway SQLite journals, owners in this process, and a bridge
 * owner in another OS process. Uses only the Node that runs the suite; the child gets an empty
 * environment, no console window and no network, and writes nothing but the journal it is given.
 */
import {fork,type ChildProcess,type ForkOptions} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {Runner,type Backend,type RunnerConfig} from '../../../src/runner.ts'
import {JobStore,type JobStoreOptions} from '../../../src/store.ts'
import {ManualBackend} from './manual.ts'

const dirs:string[]=[]
const runners:Runner[]=[]
const stores:JobStore[]=[]
const processes=new Set<OwnerProcess>()

/** A fresh journal path in its own temporary directory (the store creates the file). */
export function journalFile(){
  const dir=mkdtempSync(join(tmpdir(),'hb-r6-recovery-'))
  dirs.push(dir)
  return join(dir,'state','tasks.sqlite')
}
/** The real store on `file`; closed by cleanup(). */
export function openJournal(file:string,options?:JobStoreOptions){
  const db=new JobStore(file,options)
  stores.push(db)
  return db
}
/** A real Runner; stopped by cleanup(). */
export function startRunner(db:JobStore,scope:string,backend:Backend,config?:RunnerConfig){
  const runner=new Runner(db,scope,backend,config)
  runners.push(runner)
  return runner
}
/** The next owner, in this process: the real store on `file`, one Runner for `scope` over a fresh ManualBackend. */
export function reopen(file:string,{scope='A',slow=[],store,...config}:RunnerConfig&{scope?:string;slow?:string[];store?:JobStoreOptions}={}){
  const db=openJournal(file,store),backend=new ManualBackend(slow)
  return {db,backend,runner:startRunner(db,scope,backend,config)}
}
/** Stops runners, closes stores, kills owner processes still running, then removes every journal directory. */
export async function cleanup(){
  for(const runner of runners.splice(0))await runner.stop()
  for(const db of stores.splice(0))db.close()
  await Promise.all([...processes].map(owner=>owner.kill()))
  for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})
}
/** The stored rows of these ids (null where the scope has none): equal before and after means nothing was written. */
export function rows(db:JobStore,scope:string,ids:readonly string[]){
  return ids.map(id=>db.get(scope,id)??null)
}

export type OwnerConfig={scopes:string[];maxActive?:number;cancelMs?:number;slow?:string[];busyTimeoutMs?:number}
type Reply={seq:number;ok:true;value:unknown}|{seq:number;ok:false;error:string;code?:unknown}
const ENTRY=fileURLToPath(new URL('./owner.child.ts',import.meta.url))

/**
 * A bridge owner in another OS process (owner.child.ts): the real JobStore and one real Runner per scope on
 * the given journal, each over its own ManualBackend, driven op by op over IPC. kill() ends it the hard way:
 * the OS terminates it, so neither stop() nor close() runs.
 */
export class OwnerProcess{
  readonly #child:ChildProcess
  readonly #calls=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void}>()
  readonly #exit:Promise<void>
  #seq=0
  #stderr=''
  private constructor(child:ChildProcess){
    this.#child=child
    child.stderr?.setEncoding('utf8').on('data',(chunk:string)=>{this.#stderr=(this.#stderr+chunk).slice(-4000)})
    child.on('message',(message:unknown)=>{
      const reply=message as Reply
      const call=this.#calls.get(reply.seq)
      if(call===undefined)return
      this.#calls.delete(reply.seq)
      if(reply.ok)call.resolve(reply.value)
      else call.reject(Object.assign(new Error(reply.error),{code:reply.code}))
    })
    this.#exit=new Promise(resolve=>child.once('exit',()=>{
      processes.delete(this)
      for(const call of this.#calls.values())call.reject(new Error(`owner process exited: ${this.#stderr}`))
      this.#calls.clear()
      resolve()
    }))
  }
  static async start(file:string,config:OwnerConfig){
    // fork() hands its options to spawn(), which honours windowsHide; @types/node leaves it off ForkOptions.
    const options:ForkOptions&{windowsHide:boolean}={
      execArgv:['--experimental-transform-types','--no-warnings'],
      stdio:['ignore','ignore','pipe','ipc'],serialization:'json',env:{},windowsHide:true,
    }
    const child=fork(ENTRY,[file,JSON.stringify(config)],options)
    const owner=new OwnerProcess(child)
    processes.add(owner)
    await new Promise<void>((resolve,reject)=>{
      const ready=(message:unknown)=>{
        if((message as {ready?:unknown}|null)?.ready!==true)return
        child.off('message',ready);child.off('exit',early);resolve()
      }
      const early=()=>{child.off('message',ready);reject(new Error(`owner process ended before it was ready: ${owner.#stderr}`))}
      child.on('message',ready);child.once('exit',early)
    })
    return owner
  }
  get pid(){return this.#child.pid}
  call<T=unknown>(op:string,args:Record<string,unknown>={}):Promise<T>{
    const seq=++this.#seq
    return new Promise<T>((resolve,reject)=>{
      this.#calls.set(seq,{resolve:resolve as (value:unknown)=>void,reject})
      try{this.#child.send({...args,seq,op})}
      catch(error){this.#calls.delete(seq);reject(error as Error)}
    })
  }
  /** The hard way (TerminateProcess on Windows, SIGKILL elsewhere): nothing of the bridge runs on the way out. */
  async kill(){
    if(this.#child.exitCode===null&&this.#child.signalCode===null)this.#child.kill('SIGKILL')
    await this.#exit
  }
}
