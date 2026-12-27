/**
 * R6 · B03: a bridge owner in its own OS process, for the recovery specs (kit.ts OwnerProcess starts it with
 * node --experimental-transform-types). It opens the journal it is given with the real JobStore, runs one
 * real Runner per scope over a ManualBackend, and answers ops over the IPC channel until it is killed.
 * `lock` takes the journal's write lock from this process, as a second writer would. No account, no
 * environment, no network; nothing is written but that journal.
 */
import {DatabaseSync} from 'node:sqlite'
import {jobs} from '../../../src/job-api.ts'
import {Runner} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'
import {ManualBackend,connection,settle,type TurnEnd} from './manual.ts'

type Config={scopes:string[];maxActive?:number;cancelMs?:number;slow?:string[];busyTimeoutMs?:number}
type Args=Record<string,unknown>
const [file,raw]=process.argv.slice(2)
if(file===undefined||raw===undefined)throw Error('usage: owner.child.ts <journal> <config json>')
const config=JSON.parse(raw) as Config
const db=new JobStore(file,{busyTimeoutMs:config.busyTimeoutMs})
const owners=new Map(config.scopes.map(scope=>{
  const backend=new ManualBackend(config.slow)
  return [scope,{backend,runner:new Runner(db,scope,backend,{maxActive:config.maxActive,cancelMs:config.cancelMs})}] as const
}))
function owner(args:Args){
  const found=owners.get(String(args.scope))
  if(found===undefined)throw Error('NO_SUCH_SCOPE')
  return found
}
const optional=(value:unknown)=>value===undefined||value===null?undefined:String(value)
let writer:DatabaseSync|undefined

const ops:Record<string,(args:Args)=>unknown>={
  recover:args=>{owner(args).runner.recover()},
  submit:args=>owner(args).runner.submit(String(args.requestId),String(args.text),optional(args.sessionId)),
  jobs:args=>jobs(owner(args).runner,args.command,connection(String(args.as))),
  settle:()=>settle(),
  output:args=>{owner(args).backend.output(String(args.label))},
  finish:args=>{owner(args).backend.finish(String(args.label),args.how as TurnEnd|undefined)},
  grant:args=>{owner(args).backend.grant(String(args.session))},
  log:args=>owner(args).backend.log,
  review:args=>db.pendingReview(String(args.scope),String(args.session))??null,
  lock:()=>{writer=new DatabaseSync(file);writer.exec('BEGIN IMMEDIATE')},
  unlock:()=>{writer?.exec('ROLLBACK');writer?.close();writer=undefined},
}

process.on('message',(message:unknown)=>{
  const {seq,op,...args}=message as Args&{seq:number;op:string}
  void (async()=>{
    try{
      const run=ops[op]
      if(run===undefined)throw Error('NO_SUCH_OP')
      process.send?.({seq,ok:true,value:(await run(args))??null})
    }catch(cause){
      process.send?.({seq,ok:false,error:cause instanceof Error?cause.message:String(cause),code:(cause as {code?:unknown}|null)?.code})
    }
  })()
})
// The spec that drove this owner is gone: so is the owner.
process.on('disconnect',()=>process.exit(0))
process.send?.({ready:true})
