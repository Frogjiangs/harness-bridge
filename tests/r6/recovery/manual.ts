/**
 * R6 · B03 recovery kit, pure part: importable from a spec and from the owner child process alike
 * (no vitest, no child processes, no environment, no network, no model).
 *
 * ManualBackend is the in-memory, hand-driven stand-in for a model session. A job's text is its label,
 * and the label's prefix says what its turn does when the bridge aborts it:
 *   obey.*    confirms the cancel (resolves `cancelled`);
 *   report.*  reports the cancel unconfirmed (resolves `cancel_unconfirmed`, as a worker that never acknowledged);
 *   ignore.*  keeps running, so only the bridge's own cancel timer can end the receipt.
 * Nothing else ends a turn: the spec calls output() and finish(). A named session in `slow` is acquired
 * only once grant() is called for it.
 */
import {jobs,type JobsOptions} from '../../../src/job-api.ts'
import type {BatchItem,BatchReply} from '../../../src/protocol.ts'
import type {Backend,Runner} from '../../../src/runner.ts'

export type TurnEnd={stopReason:string;text:string}
type Emit=Parameters<Backend['run']>[3]
type Turn={signal:AbortSignal;emit:Emit;end:(how:TurnEnd)=>void}

export class ManualBackend implements Backend{
  /** Every call, in order: `acquire:<session|*>`, `run:<label>`, `abort:<label>`, `release:<session>`. */
  readonly log:string[]=[]
  readonly #turns=new Map<string,Turn>()
  readonly #gates=new Map<string,()=>void>()
  readonly #slow:ReadonlySet<string>
  #auto=0
  constructor(slow:Iterable<string>=[]){this.#slow=new Set(slow)}
  async acquire(session?:string):Promise<string>{
    this.log.push(`acquire:${session??'*'}`)
    if(session!==undefined&&this.#slow.has(session)){
      const gate=Promise.withResolvers<void>()
      this.#gates.set(session,gate.resolve)
      await gate.promise
    }
    return session??`auto-${++this.#auto}`
  }
  run(_session:string,text:string,signal:AbortSignal,emit:Emit):Promise<TurnEnd>{
    this.log.push(`run:${text}`)
    const turn=Promise.withResolvers<TurnEnd>()
    let open=true
    const end=(how:TurnEnd)=>{if(open){open=false;turn.resolve(how)}}
    this.#turns.set(text,{signal,emit,end})
    signal.addEventListener('abort',()=>{
      this.log.push(`abort:${text}`)
      if(text.startsWith('obey.'))end({stopReason:'cancelled',text:''})
      else if(text.startsWith('report.'))end({stopReason:'cancel_unconfirmed',text:''})
    },{once:true})
    return turn.promise
  }
  async release(session:string):Promise<void>{this.log.push(`release:${session}`)}
  grant(session:string){
    const open=this.#gates.get(session)
    if(open===undefined)throw Error(`no acquisition of ${session} is waiting`)
    this.#gates.delete(session)
    open()
  }
  /** One output event of the turn: a length, never text. */
  output(label:string){this.#turn(label).emit('text',{length:label.length})}
  finish(label:string,how:TurnEnd={stopReason:'end_turn',text:`answer ${label}`}){this.#turn(label).end(how)}
  aborted(label:string){return this.#turn(label).signal.aborted}
  count(entry:string){return this.log.filter(line=>line===entry).length}
  /** The turns handed to this backend, in order (`run:<label>`). */
  sent(){return this.log.filter(line=>line.startsWith('run:'))}
  #turn(label:string){
    const turn=this.#turns.get(label)
    if(turn===undefined)throw Error(`${label} was never sent`)
    return turn
  }
}

// ———————————————————————————— connections ————————————————————————————

const route:JobsOptions['route']=async()=>{throw Error('ROUTE_NOT_USED')}
/** The owner's own connection: may write, not a desktop pairing. */
export const OWNER:JobsOptions={canWrite:true,desktop:false,route}
export const READER:JobsOptions={canWrite:false,desktop:false,route}
/** A desktop pairing that may write, bound to one session in the panel. */
export const desk=(sessionId:string):JobsOptions=>({canWrite:true,desktop:true,sessionId,route})
/** By name, for a command sent to another process: `owner`, `reader` or `desk:<session>`. */
export function connection(name:string):JobsOptions{
  if(name==='owner')return OWNER
  if(name==='reader')return READER
  if(name.startsWith('desk:'))return desk(name.slice(5))
  throw Error('NO_SUCH_CONNECTION')
}

// ———————————————————————————— commands and replies ————————————————————————————

export type View=ReturnType<Runner['status']>
export type Settled={ok:true;value:unknown}|{ok:false;error:string;cause:unknown}

/** The batch form of status or cancel, through jobs() exactly as a connection sends it. */
export function batch(runner:Runner,kind:'status'|'cancel',ids:readonly string[],as:JobsOptions){
  return jobs(runner,{kind,ids},as) as Promise<BatchReply<View>>
}
/** The single form, settled. Called in the same synchronous turn as a batch, nothing of the runner runs between them. */
export function single(runner:Runner,kind:'status'|'cancel',id:string,as:JobsOptions){
  return outcome(jobs(runner,{kind,id},as))
}
export async function outcome(reply:Promise<unknown>):Promise<Settled>{
  try{return {ok:true,value:await reply}}
  catch(cause){return {ok:false,error:cause instanceof Error?cause.message:String(cause),cause}}
}
/** The batch entry a single outcome stands for: a code is kept, any other message withheld (job-api's rule). */
export function asItem(id:string,settled:Settled):BatchItem{
  if(settled.ok)return {id,ok:true,value:settled.value}
  return {id,ok:false,error:/^[A-Z][A-Z0-9_]{1,63}$/.test(settled.error)?settled.error:'ITEM_FAILED'}
}

const reduce=(key:string,value:unknown)=>key==='activity'&&value!==null&&typeof value==='object'
  ?{kind:(value as {kind?:unknown}).kind,action:(value as {action?:unknown}).action}:value
/** A reply as another process or a later moment sees it: JSON-shaped, activity cut to kind and action
 * (its message counts elapsed seconds). */
export function stable<T>(value:T):T{
  return JSON.parse(JSON.stringify(value,reduce)) as T
}
/** As stable(), with ids replaced by their labels and wall-clock times blanked: what twin journals must agree on. */
export function relabel(value:unknown,labels:ReadonlyMap<string,string>):unknown{
  return JSON.parse(JSON.stringify(value,(key,v:unknown)=>{
    if(/At$/.test(key)&&typeof v==='number')return 0
    if(typeof v==='string'&&labels.has(v))return labels.get(v)
    return reduce(key,v)
  }))
}
/** One line per batch entry: its label, then `state`, `state:error` or the refusal code. */
export function summary(reply:BatchReply<unknown>|readonly BatchItem[],labels:ReadonlyMap<string,string>){
  const items='items' in reply?reply.items:reply
  return items.map(item=>[labels.get(item.id)??item.id,item.ok?brief(item.value):item.error])
}
function brief(value:unknown){
  const job=value as {state?:unknown;error?:unknown}
  return job.error===undefined?String(job.state):`${String(job.state)}:${String(job.error)}`
}
/** id → label, for summaries. */
export function labelsOf(ids:Readonly<Record<string,string>>){
  return new Map(Object.entries(ids).map(([label,id])=>[id,label]))
}
/** Lets every microtask and I/O callback the runner queued run (a few event-loop turns; no timers). */
export async function settle(rounds=6){
  for(let i=0;i<rounds;i++)await new Promise<void>(resolve=>setImmediate(resolve))
}
