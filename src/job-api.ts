import {assertCommand} from './commands.ts'
import {belongs as belongsToBinding,canAccess} from './grant-scope.ts'
import {diagnosticNextForCode,isShareableRequestId} from './diagnostics.ts'
import {DESKTOP_TEXT_MAX,TERMINAL,isValidRouteName,safeEndpoint} from './protocol.ts'
import {SPECIFIC_ERRORS,type Runner} from './runner.ts'
import {fullResultHintOf,truncatedReasonsOf} from './safe-event.ts'
import {journalBusy} from './store.ts'
import type {BatchItem,BatchReply,JobTrace,Pick,TraceStep,WaitAnyReply,WaitAnyRunning,WaitInfo,WaitReason,WaitingForUserKind} from './protocol.ts'

/** Called as route(pick) when no session is named, as before; route(pick, sessionId) otherwise.
 * A named-session reply must carry that same sessionId. */
export type RouteFn=(pick?:Pick,sessionId?:string)=>Promise<unknown>

/**
 * The bound (main) session's worker sessions, kept by the host (workers.ts). Absent: the 0.2.18
 * behaviour, where a desktop pairing names no session and any sessionId is BOUND_SESSION_ONLY.
 */
export type WorkerAccess={
  /** Where a submit naming `sessionId` runs: "new" → undefined (the runner opens a worker when its
   * turn comes), a worker of this binding → itself; anything else throws its code
   * (PARALLEL_OFF, BOUND_SESSION_ONLY, SESSION_BUSY, OWNER_JOINED…). */
  target(sessionId:string):string|undefined
  /** Jobs on this session are this connection's (a worker this binding opened). */
  owns(sessionId:string):boolean
}

export type JobsOptions={
  canWrite:boolean; desktop:boolean; sessionId?:string; route:RouteFn;live?:boolean
  /** Exact scope of the authenticated binding. Never taken from a command. */
  grantScope?:string
  /** Local authority of the submitting grant at dispatch, never a wire field. */
  mayDispatch?:()=>boolean
  /** Aborts when the caller's connection ends so parked waits release immediately. */
  signal?:AbortSignal
  /** The connection submitting (0.2.20): work-session jobs queue fairly by it. Never a wire field. */
  from?:string
  workers?:WorkerAccess
}

/** A runner that can also report a job's timeline. Optional: until one does, a requested
 * trace is an empty timeline marked `gap`, never an invented one. */
type Traceable={trace?:(id:string)=>unknown}

/** Answer text one status or cancel batch carries in all (UTF-8, JSON-encoded), well inside one
 * local-link frame (1 MiB); answers past it come back marked `resultOmitted:true`. */
export const BATCH_RESULT_BYTES=512*1024

/** Pairing is never a way to expose command paths or a billing command. */
export async function jobs(runner:Runner,value:unknown,opts:JobsOptions) {
  assertCommand(value)
  const c=value
  if(!canAccess(runner.scope,opts.grantScope)){
    if(c.kind==='list'&&c.beforeId===undefined&&c.afterId===undefined)return []
    if((c.kind==='status'||c.kind==='cancel')&&c.ids)return batch(c.ids,()=>{throw Error('UNKNOWN_JOB')})
    if(c.kind==='wait'&&c.ids)return {done:[],running:[],errors:c.ids.map(id=>({id,error:'UNKNOWN_JOB'}))}
    throw Error('UNKNOWN_JOB')
  }
  if(!opts.canWrite && (c.kind==='submit'||c.kind==='cancel'||c.kind==='route'&&c.pick!==undefined))throw Error('READ_ONLY')
  const scoped=opts.grantScope!==undefined
  switch(c.kind){
    case 'submit':
      if(opts.desktop&&c.text.length>DESKTOP_TEXT_MAX)throw Error('TEXT_TOO_LONG')
      if(scoped){
        let target=opts.sessionId
        if(c.sessionId!==undefined&&c.sessionId!==target){
          if(c.sessionId!=='new'&&!ownsTarget(runner,c.sessionId,opts))throw Error('BOUND_SESSION_ONLY')
          if(opts.workers)target=opts.workers.target(c.sessionId)
          else if(opts.desktop||opts.sessionId!==undefined)throw Error('BOUND_SESSION_ONLY')
          else target=c.sessionId==='new'?undefined:c.sessionId
        }
        return enrichJob(runner.submit(c.requestId,c.text,target,opts.mayDispatch,opts.from,c.cwd),true)
      }
      if(opts.desktop&&c.sessionId!==undefined){
        // A 0.2.18 host has no workers: any sessionId stays BOUND_SESSION_ONLY, as before.
        if(!opts.workers)throw Error('BOUND_SESSION_ONLY')
        // The main session's own id (from one of its receipts) means the main session.
        if(c.sessionId!==opts.sessionId)return enrichJob(runner.submit(c.requestId,c.text,opts.workers.target(c.sessionId),opts.mayDispatch,opts.from,c.cwd),true)
      }
      return enrichJob(runner.submit(c.requestId,c.text,opts.sessionId??c.sessionId,opts.mayDispatch),true)
    case 'route':{
      if(c.sessionId===undefined)return opts.route(c.pick)
      // A desktop pairing serves only the session its owner bound in the panel.
      if(opts.desktop||scoped&&!ownsTarget(runner,c.sessionId,opts))throw Error('BOUND_SESSION_ONLY')
      const view=await opts.route(c.pick,c.sessionId)
      // Never present another session's route as the one that was asked for.
      if(!view||typeof view!=='object'||(view as {sessionId?:unknown}).sessionId!==c.sessionId)throw Error('SESSION_MISMATCH')
      return view
    }
    case 'cancel':
      if(c.ids!==undefined){
        const ids=c.ids
        return runner.withoutBusyWait(()=>batch(ids,id=>cancel(runner,id,opts)))
      }
      return cancel(runner,c.id,opts)
    case 'list':{
      if(c.open){
        if(c.afterId!==undefined)visibleMeta(runner,c.afterId,opts)
        return runner.listOpen({afterId:c.afterId,limit:c.limit??20,visible:j=>belongs(runner,j,opts)})
          .map(job=>metadata(job,opts))
      }
      // A hidden ID must not become discoverable by testing possible values.
      if(!opts.canWrite&&c.requestId!==undefined&&!isShareableRequestId(c.requestId))return []
      if(c.beforeId!==undefined)visibleMeta(runner,c.beforeId,opts)
      const rows=c.requestId===undefined
        ?runner.list(c.limit,{beforeId:c.beforeId,visible:j=>belongs(runner,j,opts)})
        :runner.listByRequest(c.requestId).filter(job=>belongs(runner,job,opts))
      return rows.map(job=>metadata(job,opts,c.requestId))
    }
    case 'status':{
      if(c.ids!==undefined)return batch(c.ids,id=>status(runner,id,opts))
      const s=status(runner,c.id,opts)
      if(!c.trace)return s
      const trace=readTrace(runner,c.id,s.state)
      if(scoped&&!opts.canWrite)delete trace.endpoint
      return {...s,trace}
    }
    case 'events':
      if(opts.desktop||scoped)visibleMeta(runner,c.id,opts)
      return visibleEvents(runner.events(c.id,c.after,c.limit),opts)
    case 'wait':{
      if(c.ids!==undefined)return waitAny(runner,c.ids,c.timeoutMs,opts)
      if(opts.desktop||scoped)visible(runner,c.id,opts)
      const reply=await runner.wait(c.id,c.after,c.timeoutMs,c.until,opts.signal)
      if(!belongs(runner,reply.job,opts))throw Error('UNKNOWN_JOB')
      return opts.canWrite?{...reply,job:enrichJob(reply.job,true)}
        :{...reply,...(scoped?{events:visibleEvents(reply.events,opts)}:{}),job:metadata(reply.job,opts)}
    }
    case 'health':return opts.live&&opts.desktop
      ?{simulation:false,ready:true,target:'desktop',write:opts.canWrite,mode:'subscription'}
      :{simulation:true,ready:true,target:opts.desktop?'desktop':'acp',write:opts.canWrite}
    default:throw Error('LOCAL_CONTROL_ONLY')
  }
}

function visibleEvents(events:ReturnType<Runner['events']>,opts:JobsOptions){
  if(opts.canWrite||opts.grantScope===undefined)return events
  return events.map(event=>{
    if(event.type!=='status.route'||!isFields(event.data))return event
    const {endpoint:_,...data}=event.data
    return {...event,data}
  })
}

function ownsTarget(runner:Runner,id:string,opts:JobsOptions){
  return id===opts.sessionId||opts.workers?.owns(id)===true||
    (opts.sessionId===undefined&&!opts.workers&&runner.ownsSession(id))
}

function belongs(runner:Runner,job:{id:string;sessionId?:string},opts:JobsOptions){
  const target=job.sessionId??(opts.sessionId!==undefined?runner.pendingSession(job.id):undefined)
  return belongsToBinding(runner.scope,target,opts,runner.separatesWorkers)
}

/** The job as this connection may see it. Absent, outside the runner's scope or recorded on
 * another session than a desktop pairing's bound one: the same UNKNOWN_JOB. */
function visible(runner:Runner,id:string,opts:JobsOptions){
  const job=runner.status(id)
  if(!belongs(runner,job,opts))throw Error('UNKNOWN_JOB')
  return job
}

/** Visibility check without pulling large result bodies from the journal. */
function visibleMeta(runner:Runner,id:string,opts:JobsOptions){
  const job=typeof (runner as Partial<Runner>).summary==='function'?runner.summary(id):runner.status(id)
  if(!belongs(runner,job,opts))throw Error('UNKNOWN_JOB')
  return job
}

type TruncatedReason='max_tokens'|'max_chars'|'max_tokens_and_chars'|'batch_limit'
type TruncatedReasonItem='max_tokens'|'max_chars'|'batch_limit'
type BatchJob = Omit<ReturnType<Runner['status']>,'requestId'|'result'|'truncated'|'truncatedReason'|'fullResultHint'> & {
  requestId:string|null;result?:string;resultOmitted?:true;truncated?:true;truncatedReason?:TruncatedReason;truncatedReasons?:readonly TruncatedReasonItem[];fullResultHint?:string
}

const FAILED_EXTRA_GUIDANCE:ReadonlySet<string>=new Set([
  'QUEUE_FULL','SESSION_MUST_RECONCILE','SESSION_MISMATCH','SESSION_BUSY',
  'JOURNAL_UNAVAILABLE','BRIDGE_CLOSING','BRIDGE_STOPPED','REGION_UNAVAILABLE','TURN_REFUSED',
])
const CANCELLED_PRE_SEND_GUIDANCE:ReadonlySet<string>=new Set([
  'SESSION_BUSY','FOLDERS_OFF','FOLDER_NOT_FOUND','FOLDER_NOT_ALLOWED',
  'PARALLEL_OFF','WORKER_UNAVAILABLE','REMOTE_EXEC_HOST_UNSUPPORTED','BRIDGE_CLOSING',
])
const CANCELLED_OWNER_JOINED_NEXT='用户已接手该工作会话，本任务未发出。请用 sessionId:"new" 另开工作会话，把需要的上文写进 text，换新请求号再交。'

function enrichJob(job:ReturnType<Runner['status']>,includeResult:boolean):BatchJob{
  let out:BatchJob=job
  if(typeof out.error==='string'&&out.activity){
    let next:string|undefined
    if(out.state==='failed'&&(SPECIFIC_ERRORS.has(out.error)||FAILED_EXTRA_GUIDANCE.has(out.error))){
      next=diagnosticNextForCode(out.error)
    }else if(out.state==='cancelled'){
      if(out.error==='OWNER_JOINED')next=CANCELLED_OWNER_JOINED_NEXT
      else if(CANCELLED_PRE_SEND_GUIDANCE.has(out.error))next=diagnosticNextForCode(out.error)
    }
    if(next!==undefined&&out.activity.message!==next){
      out={...out,activity:{...out.activity,message:next}}
    }
  }
  if(includeResult&&out.state==='completed'&&typeof out.result==='string'){
    const reasons=truncatedReasonsOf(out.result)
    if(reasons.length>1){
      const hint=fullResultHintOf(out.result)
      out={...out,truncated:true,truncatedReason:'max_tokens_and_chars',truncatedReasons:reasons,...(hint?{fullResultHint:hint}:{})}
    }
  }
  return out
}

function omitBatchResult(value:BatchJob):BatchJob{
  const prior=truncatedReasonsOf(value.result)
  const hint=fullResultHintOf(value.result,true)
  const {result:_,...rest}=value
  return {
    ...rest,
    resultOmitted:true,
    truncated:true,
    truncatedReason:'batch_limit',
    ...(prior.length?{truncatedReasons:[...prior,'batch_limit'] as readonly TruncatedReasonItem[]}:{}),
    ...(hint?{fullResultHint:hint}:{}),
  }
}

const WORKER_TITLE_PREFIX='T3 · '
function listTitle(raw:string|undefined):string|undefined{
  if(typeof raw!=='string')return undefined
  const stripped=(raw.startsWith(WORKER_TITLE_PREFIX)?raw.slice(WORKER_TITLE_PREFIX.length):raw).trim()
  return stripped||undefined
}

/** Read-only clients get the server ID, never the submitter's own key: no pattern can tell
 * a personal code from a label. Only an exact lookup echoes the safe key the reader supplied.
 * Work-session titles are likewise withheld on read-only links. */
function metadata(raw:ReturnType<Runner['status']>&{title?:string},opts:JobsOptions,lookup?:string){
  const {title:rawTitle,...base}=raw
  const {result:_result,truncated:_truncated,truncatedReason:_truncatedReason,truncatedReasons:_truncatedReasons,fullResultHint:_fullResultHint,...row}=enrichJob(base,false)
  if(opts.canWrite){
    const title=listTitle(rawTitle)
    return title===undefined?row:{...row,title}
  }
  if(lookup!==undefined&&row.requestId===lookup&&isShareableRequestId(lookup))return row
  return {...row,requestId:null}
}

function status(runner:Runner,id:string,opts:JobsOptions):BatchJob{
  const job=visible(runner,id,opts)
  return opts.canWrite?enrichJob(job,true):metadata(job,opts)
}

/** Ownership is checked before anything is cancelled; the reply is the runner's own. */
function cancel(runner:Runner,id:string,opts:JobsOptions):BatchJob{
  visible(runner,id,opts)
  return enrichJob(runner.cancel(id),true)
}

/** Codes the runner throws are kept; anything else is reported without its message. */
const CODE=/^[A-Z][A-Z0-9_]{1,63}$/
function code(cause:unknown){
  // A single caller receives JOURNAL_BUSY; keep the established per-item batch contract.
  if(journalBusy(cause))return 'ITEM_FAILED'
  const message=cause instanceof Error?cause.message:''
  return CODE.test(message)?message:'ITEM_FAILED'
}

/** In the order given and synchronously, so no other work of this runner interleaves:
 * each id is checked and answered on its own, and a failed entry never stops the rest. */
function batch(ids:readonly string[],one:(id:string)=>BatchJob):BatchReply<BatchJob>{
  const items:BatchItem<BatchJob>[]=[]
  let room=BATCH_RESULT_BYTES
  for(const id of [...ids]){
    try{
      // Cancel also returns the old answer if the turn has already completed.
      // Keep every receipt even when the bodies together would exceed a frame.
      let value=one(id)
      if(typeof value.result==='string'){
        const size=Buffer.byteLength(JSON.stringify(value.result))
        if(size<=room)room-=size
        else value=omitBatchResult(value)
      }
      items.push({id,ok:true,value})
    }
    catch(cause){items.push({id,ok:false,error:code(cause)})}
  }
  return {items}
}

const WAIT_REASONS:ReadonlySet<string>=new Set(['capacity','quota_check','rate_limited','quota_reset','session_busy','worker_slot'])
const WAIT_ROUTE_SECRET_WORD=/^(?:bearer|token|secret|password)/i
function safeWaiting(raw:unknown):WaitInfo|undefined{
  if(!isFields(raw))return undefined
  const reason=own(raw,'reason'),since=own(raw,'since'),until=own(raw,'until'),route=own(raw,'route')
  if(typeof reason!=='string'||!WAIT_REASONS.has(reason))return undefined
  if(typeof since!=='number'||!Number.isSafeInteger(since)||since<=0)return undefined
  const out:WaitInfo={reason:reason as WaitReason,since}
  if(reason!=='session_busy'&&reason!=='worker_slot'&&isValidRouteName(route)&&!WAIT_ROUTE_SECRET_WORD.test(route))out.route=route
  if(typeof until==='number'&&Number.isSafeInteger(until)&&until>=since)out.until=until
  return out
}
const WAITING_FOR_USER_KINDS:ReadonlySet<string>=new Set(['approval','question','other'])
function safeWaitingForUser(raw:unknown):WaitingForUserKind|undefined{
  return typeof raw==='string'&&WAITING_FOR_USER_KINDS.has(raw)?raw as WaitingForUserKind:undefined
}
function runningEntry(id:string,job:BatchJob):WaitAnyRunning{
  const entry:WaitAnyRunning={id,state:job.state}
  const waiting=safeWaiting((job as {waiting?:unknown}).waiting)
  if(waiting)entry.waiting=waiting
  const waitingForUser=safeWaitingForUser((job as {waitingForUser?:unknown}).waitingForUser)
  if(waitingForUser){
    entry.waitingForUser=waitingForUser
    if((job as {waitingNoClient?:unknown}).waitingNoClient===true)entry.waitingNoClient=true
  }
  const position=(job as {position?:unknown}).position
  if(typeof position==='number'&&Number.isSafeInteger(position)&&position>=1)entry.position=position
  const ahead=(job as {ahead?:unknown}).ahead
  if(typeof ahead==='number'&&Number.isSafeInteger(ahead)&&ahead>=0)entry.ahead=ahead
  return entry
}

/**
 * bridge_wait {ids, until:'any'}: back as soon as one named job has ended or cannot be read, or at
 * the deadline. Ended jobs come whole (answers within the batch budget), the others as id, state,
 * and whitelisted wait reason / queue position (fixed codes and numbers only).
 */
async function waitAny(runner:Runner,ids:readonly string[],timeoutMs=15_000,opts:JobsOptions):Promise<WaitAnyReply<BatchJob>>{
  const read=()=>{
    const reply:WaitAnyReply<BatchJob>={done:[],running:[]}
    let room=BATCH_RESULT_BYTES
    for(const id of ids){
      try{
        let job:BatchJob=status(runner,id,opts)
        if(!TERMINAL.has(job.state)){reply.running.push(runningEntry(id,job));continue}
        if(typeof job.result==='string'){
          const size=Buffer.byteLength(JSON.stringify(job.result))
          if(size<=room)room-=size
          else job=omitBatchResult(job)
        }
        reply.done.push(job)
      }catch(cause){(reply.errors??=[]).push({id,error:code(cause)})}
    }
    return reply
  }
  const first=read()
  // Unknown/foreign ids are reported immediately so neither until:"any" nor until:"all" wastes a wait round.
  if(first.done.length||first.errors?.length||!first.running.length||timeoutMs<=0||opts.signal?.aborted)return first
  const wake=await runner.waitAny(first.running.map(({id})=>id),timeoutMs,opts.signal)
  return wake?.interactionChanged?{...read(),interactionChanged:true}:read()
}

const TOKEN=/^[\w.:-]{1,100}$/
const MAX_STEPS=256
type Fields=Readonly<Record<string,unknown>>
const isFields=(v:unknown):v is Fields=>v!==null&&typeof v==='object'&&!Array.isArray(v)
const own=(v:Fields,key:string)=>Object.hasOwn(v,key)?v[key]:undefined

/**
 * The timeline of a job the caller may already see (status read it; `state` is its state),
 * for bridge_status `trace` and for the owner's panel view alike. Never throws. Rebuilt from
 * known fields only (phase tokens, times, an error code), so nothing else a runner records can
 * reach a caller. Unavailable, unreadable, partly malformed or another job's timeline: what is
 * valid is kept and the rest is marked `gap`, never filled in.
 */
export function readTrace(runner:Runner,id:string,state:string):JobTrace{
  const unknown:JobTrace={id,state,steps:[],gap:true}
  const read=(runner as Runner&Traceable).trace
  if(typeof read!=='function')return unknown
  let raw:unknown
  try{raw=read.call(runner,id)}catch{return unknown}
  if(!isFields(raw))return unknown
  const rawId=own(raw,'id')
  if(rawId!==undefined&&rawId!==id)return unknown
  let gap=own(raw,'gap')===true
  const rawSteps=own(raw,'steps')
  const steps:TraceStep[]=[]
  if(Array.isArray(rawSteps)){
    for(const step of rawSteps){
      const phase=isFields(step)?own(step,'phase'):undefined,at=isFields(step)?own(step,'at'):undefined
      if(typeof phase==='string'&&TOKEN.test(phase)&&typeof at==='number'&&Number.isFinite(at))steps.push({phase,at})
      else gap=true
    }
  }else gap=true
  // The latest phases say where a job stands; older ones beyond the bound are a gap.
  if(steps.length>MAX_STEPS){steps.splice(0,steps.length-MAX_STEPS);gap=true}
  const rawState=own(raw,'state'),rawError=own(raw,'error')
  const out:JobTrace={id,state:typeof rawState==='string'&&TOKEN.test(rawState)?rawState:state,steps}
  const endpoint=own(raw,'endpoint')
  if(safeEndpoint(endpoint))out.endpoint=endpoint
  if(typeof rawError==='string'&&TOKEN.test(rawError))out.error=rawError
  else if(rawError!==undefined)gap=true
  if(gap)out.gap=true
  return out
}
