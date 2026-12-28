import {createHash} from 'node:crypto'
import {EventEmitter} from 'node:events'
import {TERMINAL, isValidRouteName, safeEndpoint, type TaskState, type WaitUntil, type WaitingForUserKind} from './protocol.ts'
import {assertCommand} from './commands.ts'
import {resolveScope} from './grant-scope.ts'
import {JobStoreError,journalBusy,journalTransient,type JobStore,type Job,type JobPatch} from './store.ts'
import {classifyActivity} from './liveness.ts'
import {diagnosticNextForCode} from './diagnostics.ts'
import {appendMaxTokensNotice,fullResultHintOf,publicAnswer,truncatedReasonOf} from './safe-event.ts'
import {DEFAULT_CANCEL_MS,type Backend,type PendingUserWait} from './runtime-adapter.ts'

export type {Backend,PendingUserWait} from './runtime-adapter.ts'

export type RunnerConfig={
  /** With `maxMs`, `timeoutMs` is how long a sent job may go without any progress, and `maxMs` how long it may take in
   * all: real development jobs often run well past ten minutes. Without it, `timeoutMs` is the whole time allowed. */
  maxMs?:number
  maxActive?:number;timeoutMs?:number;cancelMs?:number;maxQueued?:number;simulation?:boolean;session?:string
  /** Free the concurrency slot once a sent turn becomes unconfirmed while keeping its session lock.
   * Safe only when the downstream backend enforces provider concurrency (live desktop subscription). */
  releaseSlotOnUnconfirmed?:boolean
  /** 0.2.19: jobs on any session other than `session` (a named work session, or none yet: a new one)
   * run beside the owner's session, at most `slots()` at once (read before every dispatch), and
   * at most `maxQueued` of them wait. Unset: single-session, as in 0.2.18. */
  workers?:{slots():number;maxQueued:number;maxQueuedPerPeer?:number}
}
/** Every phase a trace can name. A terminal step is named after the job's final state. */
export const TRACE_PHASES=['queued','running','waiting','first-output','cancelling','completed','failed','uncertain','cancelled'] as const
export type TracePhase=typeof TRACE_PHASES[number]
export type TraceStep={phase:TracePhase;at:number}
/** One job's timeline, built only from times the journal stored (epoch ms). No text, result, path or session.
 * A phase without a stored time is left out; `gap` is set when the state proves such a phase happened. */
export type JobTrace={id:string;state:string;steps:TraceStep[];error?:string;gap?:boolean;endpoint?:string}
/** `mayDispatch` gets the session the job will send to once it is known (after acquire). */
/** `from`: the connection (T3 session) that queued it; work-session jobs leave the queue by connection in turn. */
/** May a job be sent now? `granted` (0.2.21) answers for one already running: has the grant that sent it been
 * withdrawn, narrowed or run out? A dropped link is none of these: the accepted turn goes on and can be read later. */
export type MayDispatch=((session?:string)=>boolean|string)&{granted?:()=>boolean;/** Which grant sent it, for telling one grant's subagents from another's. */by?:string}
function stillGranted(may:MayDispatch|undefined,session:string|undefined):boolean{
 if(!may)return true
 try{return may.granted?may.granted():may(session)===true}catch{return false}
}
type Item={id:string;text:string;session?:string;mayDispatch?:MayDispatch;at?:number;from?:string;cwd?:string}
type EndState=Exclude<TaskState,'queued'|'running'|'cancelling'>
type Receipt={from:TaskState[];to:EndState;patch:JobPatch;session?:string}
type Live={
 abort:AbortController
 /** The line wait Smart Flash reports for this job's main request, while it lasts. */
 wait?:RunnerWait
 /** When the pre-start session-busy wait began (kept across poll retries until idle or end). */
 busyWaitSince?:number
 /** Whether the current pre-start session-busy wait has been journaled as status.wait. */
 busyWaitJournaled?:boolean
 /** When the first wait was seen for this job (in-memory fallback if retained events later roll over). */
 waitedAt?:number
 /** When the last line wait ended: the stall clock restarts there, since waiting is not idling. */
 waitEndedAt?:number
 deadlineAt:number
 /** backend.run() was called: from here on only its settling frees its session (and slot, unless releaseSlotOnUnconfirmed). */
 sent:boolean
 /** Session acquisition or its journal admission is still pending. */
 preparing:boolean
 /** The session backend.acquire() returned. */
 acquired?:string
 timer?:NodeJS.Timeout
 /** This job can no longer send; any pending receipt is owned separately. */
 terminal?:boolean
 /** The session lock this job holds: named at dispatch, chosen by the backend after acquire. */
 session?:string
 /** Session lock kept past slot release (withdrawn pre-send or unconfirmed when releaseSlotOnUnconfirmed). */
 holding?:boolean
 /** The unconfirmed outcome is decided, even if its journal write is still pending. */
 unconfirmed?:boolean
 timedOut?:boolean
 /** Waiting for a busy session to turn idle before (re-)sending; nothing is in flight on the backend. */
 waitingBusy?:boolean
 /** Counts against `workers.slots()`. */
 worker?:boolean
 /** Job id, for the panel's stopping marks. */
 job?:string
 /** Dispatch guard captured from the submitting peer, so revocation/downgrade withdraws only its unsent work. */
 mayDispatch?:MayDispatch
 /** 0.2.21: the slot and session lock were handed back while its stop was still unconfirmed. */
 handedBack?:boolean
 /** 0.2.21: remaining execution budget saved while waiting for a line (waiting does not consume it). */
 lineWaitLeft?:number
 /** 0.2.21: when the last owner check before a busy wait ran (a work session's owner check repeats each second). */
 checkedAt?:number
 /** 0.2.21: since when its session has been seen idle while holding an unconfirmed stop. */
 idleSince?:number
 /** 0.2.21 (T2-5): the connection's turn this job took when it left the queue, and the one before it,
  * so a job that ends without sending gives the turn back. */
 servedTurn?:number
 prevServed?:number
 from?:string
}
const LIVE:TaskState[]=['queued','running','cancelling']
const CHECK=/^[a-zA-Z0-9_.:-]{1,100}$/
const EVENTS:Record<string,string>={activity:'progress',progress:'progress',answer:'text',text:'text',usage:'usage',usage_update:'usage',config:'status',tool:'tool',status:'status',content:'text',message:'message',tool_call:'tool',tool_call_update:'tool.update',permission:'status',agent_message_chunk:'text',route:'status.route',wait:'status.wait'}
const COUNT_KEYS=new Set(['count','size','characters','chars','length','tokens','used','total','input','output','read','written','attempts','bytes','deltaLength','usedTokens','totalTokens'])
const ROUTES=new Set(['go','ollama','official'])
/** At most one journaled text event per this many ms within a step (0.2.19, S05). */
export const TEXT_EVERY_MS=1000
/** Must hold `1 + PARALLEL_MAX` (workers.ts), or a remembered session's listener never opens. */
export const MAX_ACTIVE=10_000
/** 0.2.21: how long a session must stay idle before an unconfirmed stop gives its slot back. */
export const HOLD_IDLE_MS=3000
const PHASES=new Set(['queued','started','step','thinking','retracted','blocked-request','cancelling','finished'])
const STATES=new Set(['queued','running','cancelling','completed','failed','cancelled','uncertain','pending','in_progress','working','telemetry_unavailable'])
const STATUSES=new Set([...STATES,...PHASES])
const HEARTBEAT=15000
const CODE=/^(?:[A-Z0-9_]{2,55})$/
/** A thrown message is kept as an error code only when it is shaped like one (`SUBSCRIPTION_UNAVAILABLE`), never a bare number or word. */
const THROWN_CODE=/^(?=.{2,55}$)[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
/** Causal order of the trace phases; first output and a cancel request can come in either order. */
const RANK:Record<TracePhase,number>={queued:0,waiting:1,running:1,'first-output':2,cancelling:2,completed:3,failed:3,uncertain:3,cancelled:3}
/** Errors that only a cancel request left unconfirmed can produce. */
const AFTER_CANCEL=new Set(['CANCEL_NOT_CONFIRMED','TIMEOUT_UNCONFIRMED'])
/** Fixed public upstream failure codes carried through to T3, panel, and diagnostics with next-step guidance. */
const UPSTREAM_PUBLIC_ERRORS=new Set([
  'HTTP_401','HTTP_402','HTTP_403','HTTP_404','HTTP_408','HTTP_429',
  'HTTP_500','HTTP_502','HTTP_503','HTTP_504',
  'RATE_LIMITED','QUOTA_EXCEEDED','UPSTREAM_TIMEOUT','UPSTREAM_UNAVAILABLE',
  'CONTEXT_WINDOW_EXCEEDED','CONTEXT_TOO_LONG','STREAM_CLOSED',
])
/** Closed whitelist of specific failure codes persisted by runner.execute(); everything else becomes TURN_FAILED/TURN_REFUSED. */
export const SPECIFIC_ERRORS:ReadonlySet<string>=new Set([
  'SUBSCRIPTION_UNAVAILABLE','SUBSCRIPTION_RELOADED','BRIDGE_UNLOADED',
  'PERMISSION_BYPASS','PERMISSION_UNVERIFIED','BILLING_UNVERIFIED','EFFORT_NOT_SUPPORTED','ROUTE_CHANGED','SESSION_CLOSED',
  'DESKTOP_AGENT_ROUTE_BLOCKED','TURN_NOT_ENTERED','SUBSCRIPTION_EXHAUSTED','SMART_FLASH_LIVE_NO_ROUTE',
  'SUBSCRIPTION_ONLY','SUBSCRIPTION_NOT_CONFIGURED','WORK_ROUTES_RESTRICTED','SMART_FLASH_OUTDATED',
  'OWNER_JOINED','EMPTY_ANSWER','WORKER_UNAVAILABLE','PARALLEL_OFF','FOLDERS_OFF','FOLDER_NOT_FOUND','FOLDER_NOT_ALLOWED','TIMEOUT','JOURNAL_BUSY',
  'REMOTE_EXEC_HOST_UNSUPPORTED',
  ...UPSTREAM_PUBLIC_ERRORS,
])
function normalizeErrorAlias(code:string|undefined):string|undefined{
  if(!code)return undefined
  const upper=code.toUpperCase().replaceAll('-','_')
  if(upper==='RATE_LIMIT')return 'RATE_LIMITED'
  if(upper==='QUOTA'||upper==='ACCOUNT_QUOTA')return 'QUOTA_EXCEEDED'
  if(upper==='PAYMENT_REQUIRED'||upper==='INSUFFICIENT_BALANCE')return 'HTTP_402'
  return upper
}
/** Bound-session hold refusal: keeps message as SESSION_MUST_RECONCILE and carries the blocking job id via `code`/`remoteCode`. */
export function reconcileError(jobId:string){
 return Object.assign(Error('SESSION_MUST_RECONCILE'),{code:`job:${jobId}`,jobId})
}
/** Why a job waits before sending (session busy, or Smart Flash 0.2.18 subscription line): enum, route string name and times only. */
export type RunnerWait={reason:'capacity'|'quota_check'|'rate_limited'|'quota_reset'|'session_busy'|'worker_slot';route?:string;since:number;until?:number}
const WAIT_REASONS:ReadonlySet<string>=new Set(['capacity','quota_check','rate_limited','quota_reset','session_busy'])
const WAIT_ROUTE_SECRET_WORD=/^(?:bearer|token|secret|password)/i
const WAIT_ROUTES:ReadonlyMap<string,string>=new Map([
 ['go','OpenCode Go'],['ollama','Ollama'],
 ['qwen-token-plan','Qwen Token Plan'],['qwen-token-plan-cn','Qwen Token Plan CN'],
 ['deepseek-api','DeepSeek 官方 API'],['openrouter','OpenRouter'],['opencode-zen','OpenCode Zen'],
 ['deepinfra','DeepInfra'],['fireworks','Fireworks'],['together','Together AI'],
 ['baseten','Baseten'],['dashscope','阿里云百炼'],['volcengine','火山方舟'],
 ['siliconflow','硅基流动'],['novita','Novita AI'],['huggingface','Hugging Face'],
 ['vercel-ai-gateway','Vercel AI Gateway'],
])
function safeWaitRoute(value:unknown):string|undefined{
 return isValidRouteName(value)&&!WAIT_ROUTE_SECRET_WORD.test(value)?value:undefined
}
function waitOf(data:unknown):RunnerWait|undefined{
 const d=data as {state?:unknown;reason?:unknown;route?:unknown;since?:unknown;until?:unknown}|undefined
 if(d?.state!=='waiting'||typeof d.reason!=='string'||!WAIT_REASONS.has(d.reason))return undefined
 const since=d.since,until=d.until
 if(typeof since!=='number'||!Number.isSafeInteger(since)||since<=0)return undefined
 const route=d.reason==='session_busy'?undefined:safeWaitRoute(d.route)
 return {reason:d.reason as RunnerWait['reason'],since,...(route!==undefined?{route}:{}),
   ...(typeof until==='number'&&Number.isSafeInteger(until)&&until>=since?{until}:{})}
}
/** The journaled form of a wait note: the validated wait, or only that it ended. Nothing else is kept. */
function waitBody(data:unknown):Record<string,string|number>{
 const wait=waitOf(data)
 return wait?{state:'waiting',...wait}:{state:'ended'}
}
/** What T3 reads while a job waits: the cause, how long so far, the most left, and that cancelling works. */
export function waitMessage(w:RunnerWait,now:number){
 const elapsed=Math.max(1,Math.floor((now-w.since)/1000))
 const left=w.until!==undefined&&w.until>now?`，最多再等 ${Math.ceil((w.until-now)/1000)} 秒`:''
 if(w.reason==='worker_slot'){
   return `前面几笔正同时在跑，名额满了，轮到就开新会话，已等 ${elapsed} 秒。正在排队，不是卡住；要停可以直接取消。`
 }
 if(w.reason==='session_busy'){
   return `在等用户当前这一轮结束，已等 ${elapsed} 秒${left}。正在排队，不是卡住；要停可以直接取消。`
 }
 const on=w.route?(WAIT_ROUTES.get(w.route)??w.route):'订阅线路'
 const what=w.reason==='capacity'?`等 ${on} 空出名额`:w.reason==='quota_check'?`等 ${on} 查完额度`
   :w.reason==='rate_limited'?`${on} 限流，恢复后自动继续，不用重派`:`等 ${on} 额度重置`
 return `${what}，已等 ${elapsed} 秒${left}。正在排队，不是卡住；要停可以直接取消。`
}
/** What T3 reads while an active task waits on a DSH user prompt (approval/question/other). */
export function userWaitMessage(kind:WaitingForUserKind,noClient:true|undefined){
 if(noClient){
   if(kind==='approval')return '等待确认（当前无前端窗口）：任务正在 DSH 等待用户审批工具调用，但当前没有已连接的 DSH 前端窗口，请用户先打开 DSH 窗口处理；不要重发。'
   if(kind==='question')return '等待确认（当前无前端窗口）：任务正在 DSH 等待用户回答问题，但当前没有已连接的 DSH 前端窗口，请用户先打开 DSH 窗口处理；不要重发。'
   return '等待确认（当前无前端窗口）：任务正在 DSH 等待用户确认弹窗，但当前没有已连接的 DSH 前端窗口，请用户先打开 DSH 窗口处理；不要重发。'
 }
 if(kind==='approval')return '正在等待用户在 DSH 弹窗里批准或拒绝工具调用；已提交的任务按原任务号查状态，不要重发。'
 if(kind==='question')return '正在等待用户在 DSH 弹窗里回答问题；已提交的任务按原任务号查状态，不要重发。'
 return '正在等待用户在 DSH 弹窗里确认；已提交的任务按原任务号查状态，不要重发。'
}
function normalizeUserWait(raw:unknown):PendingUserWait|undefined{
 if(raw==='approval'||raw==='question'||raw==='other')return {kind:raw}
 if(raw!==null&&typeof raw==='object'){
   const kind=(raw as {kind?:unknown}).kind
   if(kind==='approval'||kind==='question'||kind==='other'){
     return (raw as {noClient?:unknown}).noClient===true?{kind,noClient:true}:{kind}
   }
 }
 return undefined
}
function payload(data:unknown){
 const out:Record<string,string|boolean|number>={}
 if(data && typeof data==='object') for(const [key,v] of Object.entries(data)){
  if(COUNT_KEYS.has(key)){
   if(typeof v==='number'&&Number.isSafeInteger(v)&&v>=0)out[key]=v
  }else if(key==='simulated'){
   if(typeof v==='boolean')out[key]=v
  }else if(key==='route'||key==='active'){
   if(typeof v==='string'&&(ROUTES.has(v)||isValidRouteName(v)))out[key]=v
  }else if(key==='phase'){
   if(typeof v==='string'&&PHASES.has(v))out[key]=v
  }else if(key==='state'){
   if(typeof v==='string'&&STATES.has(v))out[key]=v
  }else if(key==='status'){
   if(typeof v==='string'&&STATUSES.has(v))out[key]=v
  }
 }
 return out
}
/** Electron's BoringSSL has no blake2s256. Where it is missing no record was ever keyed with it, so sha256 loses no match. */
function digest(simulation:boolean|undefined,input:string){
 try{return createHash(simulation?'blake2s256':'sha256').update(input).digest('hex')}
 catch(e){
  if(!simulation)throw e
  return createHash('sha256').update(input).digest('hex')
 }
}
/** Yield the event loop to other sessions; cancellation wakes the owner immediately. */
function retryAfter(ms:number,signal?:AbortSignal){
 return new Promise<void>(resolve=>{
   const wake=()=>{clearTimeout(timer);signal?.removeEventListener('abort',wake);resolve()}
   const timer=setTimeout(wake,ms)
   if(signal?.aborted)wake()
   else signal?.addEventListener('abort',wake,{once:true})
 })
}
export class Runner{
 private readonly queue:Item[]=[]
 private readonly live=new Map<string,Live>()
 private readonly locked=new Set<string>()
 /** Only terminal CAS writes are retried, never acquisition, cancellation or a model turn. */
 private readonly receipts=new Map<string,Receipt>()
 private readonly unwrittenHoldsOnStop=new Set<string>()
 private unflushedOnStop=false
 private retry?:NodeJS.Timeout
 private retryMs=25
 /** Jobs still holding a session lock after giving up their concurrency slot; see Live.holding. */
 private readonly holding=new Set<Live>()
 private readonly waiters=new Set<()=>void>()
 private readonly changed=new EventEmitter()
 private readonly cfg:Required<Omit<RunnerConfig,'session'|'workers'|'maxMs'>>&Pick<RunnerConfig,'session'|'workers'|'maxMs'>
 private stopped=false
 private planned=false
 /** Round-robin by connection: when each last had a job leave the queue (memory only, never journaled). */
 private readonly served=new Map<string,number>()
 private turn=0
 private readonly uniquePrefix:string|undefined
 private readonly grantId:string|undefined
 constructor(private db:JobStore,readonly scope:string,private backend:Backend,options:RunnerConfig={}){
   const {uniquePrefix,grantId}=resolveScope(scope)
   this.uniquePrefix=uniquePrefix
   this.grantId=grantId
   // An option passed as undefined keeps its default instead of switching the limit off.
   const given=Object.fromEntries(Object.entries(options).filter(([,v])=>v!==undefined)) as RunnerConfig
   const simulation=given.simulation??true
   this.cfg={maxActive:4,maxQueued:128,timeoutMs:600000,cancelMs:DEFAULT_CANCEL_MS,simulation,releaseSlotOnUnconfirmed:false,...given}
   if(!Number.isInteger(this.cfg.maxActive)||this.cfg.maxActive<1||this.cfg.maxActive>MAX_ACTIVE)throw Error('INVALID_CAPACITY')
   this.changed.setMaxListeners(128)
 }
 private one(id:string){
   const j=this.db.get(this.scope,id)
   if(!j)throw Error('UNKNOWN_JOB')
   return j
 }
 private output(j:Job){
   const l=this.live.get(j.id),now=Date.now()
   const sid=j.sessionId??l?.session??l?.acquired
   let userWait:PendingUserWait|undefined
   if(j.state==='running'&&sid!==undefined&&typeof this.backend.waitingForUser==='function'){
     try{userWait=normalizeUserWait(this.backend.waitingForUser(sid))}catch{/* optional probe never breaks status */}
   }
   const wait=j.state==='running'?l?.wait
     :j.state==='queued'&&l?.busyWaitSince!==undefined?{reason:'session_busy' as const,since:l.busyWaitSince,until:l.deadlineAt}
     :j.state==='queued'&&!l?this.slotWait(j.id)
     :undefined
   const reviewed=j.state==='uncertain'&&this.db.isReviewed(this.scope,j.id)
   const waitingFor=userWait?(userWait.kind==='approval'?'permission' as const:'user' as const)
     :wait?(wait.reason==='session_busy'?'session' as const:'route' as const)
     :undefined
   const activity=classifyActivity({state:j.state,reviewed,startedAt:j.startedAt,updatedAt:j.updatedAt,
     lastProgressAt:Math.max(j.lastProgressAt??j.updatedAt,l?.waitEndedAt??0),lastHeartbeatAt:0,deadlineAt:l?.deadlineAt,
     ...(waitingFor!==undefined?{waitingFor}:{})},now)
   const truncatedReason=j.state==='completed'?truncatedReasonOf(j.result):undefined
   const fullResultHint=truncatedReason?fullResultHintOf(j.result):undefined
   const receiptNext=j.state==='cancelled'&&j.error==='NOT_SENT'
     ?diagnosticNextForCode('NOT_SENT')
     :j.state==='failed'&&j.error&&UPSTREAM_PUBLIC_ERRORS.has(j.error)?diagnosticNextForCode(j.error):undefined
   // Only what the journal holds, so a receipt reads the same before and after a restart (N15).
   return {id:j.id,requestId:j.requestId,sessionId:j.sessionId??j.boundSession,state:j.state,startedAt:j.startedAt,
     updatedAt:j.updatedAt,result:j.result,error:j.error,simulation:this.cfg.simulation,lastSeq:j.lastSeq,
     ...(reviewed?{reviewed:true as const}:{}),
     ...(truncatedReason?{truncated:true as const,truncatedReason,...(fullResultHint?{fullResultHint}:{})}:{}),
     ...(wait?{waiting:{...wait}}:{}),
     ...(userWait?{waitingForUser:userWait.kind,...(userWait.noClient?{waitingNoClient:true as const}:{})}:{}),
     ...(j.state==='queued'?this.queuePlace(j.id):{}),
     activity:userWait&&activity.kind==='waiting'?{...activity,message:userWaitMessage(userWait.kind,userWait.noClient)}
       :wait&&activity.kind==='waiting'?{...activity,message:waitMessage(wait,now)}
       :receiptNext!==undefined?{...activity,message:receiptNext}:activity}
 }
 status(id:string){return this.output(this.one(id))}
 /** Lightweight job identity without loading large result bodies (for list anchors and visibility checks). */
 summary(id:string){
   const j=this.db.getMeta(this.scope,id)
   if(!j)throw Error('UNKNOWN_JOB')
   return {id:j.id,sessionId:j.sessionId??j.boundSession}
 }
 /** Until acquire settles, no confirmed session is written to the journal.
  * Still enforce the session named on submission, including for cancellation. */
 pendingSession(id:string){
   return this.live.get(id)?.session??this.queue.find(item=>item.id===id)?.session
 }
 /** In worker mode main jobs are bound when recorded, even before dispatch. */
 get separatesWorkers(){return this.cfg.workers!==undefined}
 hasRequest(requestId:string){return this.db.hasRequest(this.scope,requestId)}
 requestUsedElsewhere(requestId:string){
   return this.uniquePrefix!==undefined&&this.db.hasRequestElsewhere(this.scope,requestId,this.uniquePrefix)
 }
 ownsSession(sessionId:string){return sessionId===this.cfg.session||this.db.ownsSession(this.scope,sessionId)}
 hasInFlight(){return this.live.size>0||this.queue.length>0||this.holding.size>0}
 /** Only the submitting grant can be told the id. Named grants share the live
  * main session's stop fence, never its job lookup or replay namespace. */
 private isDesktopMain(sid:string){
   return this.cfg.session===sid&&(this.scope==='live:'+sid||
     (this.scope.startsWith('v2/local/in/')&&this.scope.endsWith('/'+sid)))
 }
 private pendingHold(sid:string){
   if(this.isDesktopMain(sid)){
     return this.db.mainReviews(sid)[0]
   }
   const id=this.db.pendingReview(this.scope,sid)
   return id?{scope:this.scope,id}:undefined
 }
 hasUnwrittenHold(sid:string){
   if(this.unwrittenHoldsOnStop.has(sid))return true
   for(const r of this.receipts.values())if(r.to==='uncertain'&&r.session===sid)return true
   return false
 }
 hasUnflushedStop(){return this.unflushedOnStop}
 assertReviewClear(sid:string){
   for(const [id,r] of this.receipts)if(r.to==='uncertain'&&r.session===sid)throw reconcileError(id)
   const held=this.pendingHold(sid)
   if(held)throw held.scope===this.scope?reconcileError(held.id):Error('SESSION_MUST_RECONCILE')
 }
 /** Owner-only surface, never exposed over the task protocol. */
 canReviewSession(sid:string){return !this.stopped&&!this.sessionHeld(sid)}
 acknowledge(id:string){
   const job=this.one(id)
   if(!job.sessionId||!this.canReviewSession(job.sessionId)||job.state!=='uncertain')throw Error('REVIEW_NOT_READY')
   if(!this.db.withoutBusyWait(()=>this.db.acknowledge(this.scope,id)))throw Error('ALREADY_REVIEWED')
 }
 private listRow(j:Job,titles:Map<string,string|undefined>){
   const out=this.output(j)
   const sid=out.sessionId??this.pendingSession(j.id)
   if(sid===undefined||sid===this.cfg.session)return out as typeof out&{title?:string}
   let title=titles.get(sid)
   if(title===undefined&&!titles.has(sid)){
     try{
       const raw=this.db.worker(this.scope,sid)?.title
       const trimmed=typeof raw==='string'?raw.trim():''
       title=trimmed&&trimmed!=='T3 ·'?trimmed:undefined
     }catch{/* unreadable worker title leaves it out */}
     titles.set(sid,title)
   }
   return title===undefined?(out as typeof out&{title?:string}):{...out,title}
 }
 list(limit=20,page?:{beforeId?:string;visible:(job:{id:string;sessionId?:string})=>boolean}){
   const titles=new Map<string,string|undefined>()
   if(!page)return this.db.listMeta(this.scope,limit).map(j=>this.listRow(j,titles))
   // The caller can only page from a visible row. Fill this page even when
   // other sessions occupy the most recent positions in the journal.
   const rows=[]
   let cursor=page.beforeId
   let take=Math.max(20,limit)
   for(;;){
     const slice=this.db.listMeta(this.scope,take,cursor)
     for(const job of slice){
       if(!page.visible({id:job.id,sessionId:job.sessionId??job.boundSession}))continue
       rows.push(this.listRow(job,titles))
       if(rows.length===limit)return rows
     }
     if(slice.length<take)return rows
     cursor=slice[slice.length-1]!.id
     if(take<256)take=Math.min(256,take*2)
   }
 }
 listByRequest(requestId:string){
   const job=this.db.getByRequestMeta(this.scope,requestId)
   return job?[this.listRow(job,new Map())]:[]
 }
 events(id:string,after=0,limit=100){this.summary(id);return this.db.events(this.scope,id,after,limit)}
 /** Stored phase times of one job, for timelines. Unknown and foreign ids fail alike (UNKNOWN_JOB). */
 trace(id:string):JobTrace{
   const found=this.db.timeline(this.scope,id)
   if(!found)throw Error('UNKNOWN_JOB')
   const {job,phases}=found
   const steps:TraceStep[]=[{phase:'queued',at:job.startedAt}]
   let gap=false
   const step=(phase:TracePhase,at:number|undefined,proven:boolean)=>{
     if(at!==undefined&&Number.isSafeInteger(at)&&at>=0)steps.push({phase,at})
     else if(proven)gap=true
   }
   // The journal retains the first wait time even after the owner compacts old events.
   const live=this.live.get(id)
   const waitedAt=found.wait?.at??live?.waitedAt
   const waitBeforeRun=found.wait?.beforeRun??(live?.busyWaitSince!==undefined&&phases.runningAt===undefined)
   if(waitedAt!==undefined&&waitBeforeRun)step('waiting',waitedAt,false)
   // A bound session is written only by the move to running; completed and cancelling come only after it.
   step('running',phases.runningAt,job.sessionId!==undefined||job.state==='running'||job.state==='cancelling'||job.state==='completed')
   if(waitedAt!==undefined&&!waitBeforeRun)step('waiting',waitedAt,false)
   // A completed job has a confirmed answer, so output happened; elsewhere none may have come.
   step('first-output',phases.firstOutputAt,job.state==='completed')
   step('cancelling',phases.cancellingAt,job.state==='cancelling'||job.state==='uncertain'&&AFTER_CANCEL.has(job.error??''))
   if(TERMINAL.has(job.state))step(job.state as TracePhase,job.endedAt,true)
   steps.sort((a,b)=>RANK[a.phase]-RANK[b.phase]||a.at-b.at)
   const out:JobTrace={id:job.id,state:job.state,steps}
   if(safeEndpoint(found.endpoint))out.endpoint=found.endpoint
   if(job.error!==undefined&&CODE.test(job.error))out.error=job.error
   if(gap)out.gap=true
   return out
 }
 private update(id:string,from:TaskState[],to:TaskState,patch:{sessionId?:string;result?:string;error?:string}={}){
   const j=this.db.transition(this.scope,id,from,to,patch)
   // Transitions carry the new state, so a terminal wait needs no re-read per progress event.
   if(j)this.changed.emit(id,j.state)
   return j
 }
 private append(id:string,type:string,data:unknown,progress=true){
   if(!Object.hasOwn(EVENTS,type))return
   // The journal refuses events for a missing or terminal job itself (returns 0).
   const body:Record<string,string|boolean|number>=type==='wait'?waitBody(data):payload(data)
   if(type==='route'){
     const endpoint=(data as {endpoint?:unknown}|undefined)?.endpoint
     if(safeEndpoint(endpoint))body.endpoint=endpoint
   }
   if(this.db.append(this.scope,id,EVENTS[type]!,body,progress))this.changed.emit(id)
 }
 /** Only after gaining exclusive ownership of this state scope, never on a normal read.
  * A queued record was never handed to backend.run (the running CAS is written before every send):
  * it ends cancelled/NOT_SENT. A running or cancelling one may have reached the model: uncertain. */
 recover(){
   while(this.recoverPage(1000)){/* drain before a cold owner begins serving */}
 }
 /** Returns true if another page may remain. Caller already owns this scope. */
 private recoverPage(limit:number){
   const prior=this.db.listActive(limit,this.scope)
   if(!prior.length)return false
   const moved:Array<[string,TaskState]>=[]
   this.db.transaction(()=>{
     for(const j of prior){
       const done=this.db.transition(this.scope,j.id,['queued'],'cancelled',{error:'NOT_SENT'})
         ||this.db.transition(this.scope,j.id,['running','cancelling'],'uncertain',{error:'PREVIOUS_OWNER_LOST'})
       if(done)moved.push([j.id,done.state])
     }
   })
   for(const [id,state] of moved)this.changed.emit(id,state)
   return prior.length===limit&&moved.length>0
 }
 /** Recovery yields between pages. Startup keeps its SQLite wait budget; a
  * later authenticated demand can try the same work without waiting on a writer. */
 async recoverAsync(signal?:AbortSignal,options:{waitForWriter?:boolean;guard?:()=>void;onBusy?:(error:unknown)=>void}={}){
   let budget=options.waitForWriter===false?0:this.db.busyTimeoutMs,delay=10
   for(;;){
     signal?.throwIfAborted()
     if(this.stopped)throw Error('BRIDGE_STOPPED')
     options.guard?.()
     try{if(!this.db.withoutBusyWait(()=>this.recoverPage(16)))return}
     catch(error){
       if(!journalBusy(error))throw error
       options.onBusy?.(error)
       if(budget<=0)throw error
       const start=performance.now(),wait=Math.min(budget,delay)
       await retryAfter(wait,signal)
       budget-=Math.max(wait,performance.now()-start)
       delay=Math.min(100,delay*2)
       continue
     }
     // Even a writable backlog must give live commands and disable/close a turn.
     await new Promise<void>(resolve=>setImmediate(resolve))
     delay=10
   }
 }
 /** `cwd`: the folder a new work session is to work in (sessionId is then undefined: opened at its turn). */
 submit(requestId:string,text:string,sessionId?:string,mayDispatch?:MayDispatch,from?:string,cwd?:string){
   assertCommand({kind:'submit',requestId,text,sessionId})
   if(this.stopped)throw Error('BRIDGE_STOPPED')
   const known=this.db.hasRequest(this.scope,requestId)
   if(!known){
     this.flushReceipts()
     if(this.requestUsedElsewhere(requestId))throw Error('REQUEST_USED_ELSEWHERE')
     // With work sessions, only the session this job names is fenced; a new one has nothing to review.
     const fenced=this.cfg.workers?sessionId:this.cfg.session
     if(fenced)this.assertReviewClear(fenced)
   }
   // Integrity binding for idempotency. The input is never persisted in the bridge journal.
   // Keep the fingerprint shape unchanged so pre-upgrade jobs still replay by requestId.
   // New grants bind the requested target, including "new" (null), before a worker is assigned.
   const bound=this.cfg.workers&&!this.scope.startsWith('v2/')?this.cfg.session??null:sessionId??null
   const fingerprint=digest(this.cfg.simulation,JSON.stringify([this.scope,requestId,bound,text,...(cwd===undefined?[]:[cwd])]))
   const worker=this.isWorker(sessionId)
   const full=worker
     ?this.workerQueueFull(from)
     :this.queue.filter(item=>!this.isWorker(item.session)).length>=this.cfg.maxQueued
   if(!known&&full)throw Error('QUEUE_FULL')
   // 0.2.21: a main-session job names its session in the journal at registration, so its receipt carries it
   // from the start and reads the same after a forced restart (own column; session_id keeps its meaning).
   const boundSession=!worker&&this.cfg.session!==undefined&&(sessionId===undefined||sessionId===this.cfg.session)?this.cfg.session:undefined
   const {created,job}=this.db.withoutBusyWait(()=>this.db.create(this.scope,requestId,fingerprint,undefined,false,this.uniquePrefix,boundSession))
   if(!created){
     // A concrete work session must match the original job's session once assigned; omitted/"new" still replay.
     if(this.cfg.workers&&sessionId!==undefined&&sessionId!==this.cfg.session){
       const origin=job.sessionId??job.boundSession??this.pendingSession(job.id)
       if(origin!==undefined&&origin!==sessionId)throw new JobStoreError('conflict','requestId is already registered in another session')
     }
     return this.output(job)
   }
   // Only a new receipt takes the submitter's authority. A replay cannot replace it.
   this.queue.push({id:job.id,text,session:sessionId,mayDispatch,at:Date.now(),...(from!==undefined?{from}:{}),...(cwd!==undefined?{cwd}:{})})
   this.pump()
   return this.output(job)
 }
 private sessionHeld(sid:string){
   if(this.locked.has(sid))return true
   for(const receipt of this.receipts.values())if(receipt.session===sid)return true
   return false
 }
 /** A decision is final for the worker. Its session stays fenced until the CAS
  * commits; status and wait only publish what the journal actually contains. */
 private finish(id:string,l:Live|undefined,to:EndState,patch:JobPatch={}){
   const from:TaskState[]=l?.sent?['running','cancelling']:l?LIVE:['queued']
   this.receipts.set(id,{from,to,patch,session:l?.session})
   this.flushReceipts()
 }
 private flushReceipts(){
   if(!this.receipts.size)return true
   let writable=true
   for(const [id,r] of this.receipts){
     try{
       this.db.withoutBusyWait(()=>this.update(id,r.from,r.to,r.patch))
       this.receipts.delete(id) // CAS committed, or the original row was already settled.
     }catch(error){
       // A writer owns the entire journal: no other receipt or dispatch can commit yet.
       if(journalBusy(error)){writable=false;break}
       // A failure on one row must not hold other sessions.
     }
   }
   if(!this.receipts.size){
     clearTimeout(this.retry);this.retry=undefined;this.retryMs=25
   }else if(!this.stopped&&!this.retry){
     this.retry=setTimeout(()=>{
       this.retry=undefined
       if(this.flushReceipts())this.pump()
     },this.retryMs)
     this.retry.unref()
     this.retryMs=Math.min(1000,this.retryMs*2)
   }
   return writable
 }
 private pump(){
   if(this.planned||this.stopped||!this.queue.length)return
   this.planned=true
   queueMicrotask(()=>{
     this.planned=false
     if(this.stopped||!this.flushReceipts())return
     // A session waits only behind its own earlier jobs; any other session's job takes a free slot.
     while(!this.stopped&&this.live.size<this.cfg.maxActive){
       const free=this.workerSlotsFree()
       // In turn by connection: the one served longest ago goes first, its own jobs in order.
       let i=-1
       for(let k=0;k<this.queue.length;k++){
         const item=this.queue[k]!
         if(item.session&&this.sessionHeld(item.session)||!(free>0||!this.isWorker(item.session)))continue
         if(i<0||this.servedAt(item)<this.servedAt(this.queue[i]!))i=k
       }
       if(i<0)return
       const item=this.queue.splice(i,1)[0]!
       const prevServed=this.served.get(item.from??'')
       this.served.set(item.from??'',++this.turn)
       // Connections come and go (each reconnect is a new one): only those with work still count.
       if(this.served.size>64){
         const waiting=new Set(this.queue.map(q=>q.from??''));waiting.add(item.from??'')
         for(const key of [...this.served.keys()])if(!waiting.has(key))this.served.delete(key)
       }
       const live:Live={abort:new AbortController(),sent:false,preparing:false,session:item.session,
         deadlineAt:Date.now()+this.cfg.timeoutMs,worker:this.isWorker(item.session),mayDispatch:item.mayDispatch,job:item.id,
         servedTurn:this.turn,...(prevServed!==undefined?{prevServed}:{}),...(item.from!==undefined?{from:item.from}:{})}
       if(item.session)this.locked.add(item.session)
       this.live.set(item.id,live)
       live.timer=setTimeout(()=>this.expire(item.id,live),this.cfg.timeoutMs)
       void this.execute(item,live)
     }
   })
 }
 /** 0.2.21: (re)arm the execution time limit of a sent job, unless it is already stopping. */
 private retime(id:string,l:Live,ms:number,reset=true){
   if(l.terminal||l.unconfirmed||l.timedOut||l.abort.signal.aborted)return
   if(reset)l.deadlineAt=Date.now()+ms
   clearTimeout(l.timer)
   l.timer=setTimeout(()=>this.expire(id,l),Math.max(0,ms))
 }
 private expire(id:string,l:Live){
   const left=l.deadlineAt-Date.now()
   if(this.cfg.maxMs!==undefined&&left>0&&!l.timedOut){clearTimeout(l.timer);l.timer=setTimeout(()=>this.expire(id,l),left);return}
   l.timedOut=true
   // Unlike a caller's cancel, the deadline applies even if its journal write is busy.
   if(!l.sent){
     this.finish(id,l,'cancelled',{error:l.waitingBusy?'SESSION_BUSY':'TIMEOUT'})
     l.abort.abort();this.done(id,l)
   }else{
     try{this.db.withoutBusyWait(()=>this.update(id,['running'],'cancelling'))}catch{/* still abort on time */}
     this.abortSent(id,l)
   }
 }
 /** Pre-send review check: wait out transient journal contention (busy writer or brief file hold)
  * instead of failing an unsent job. */
 private async readPendingReview(id:string,l:Live,sid:string):Promise<boolean|undefined>{
   for(let delay=10;;delay=Math.min(250,delay*2)){
     if(!l.terminal&&Date.now()>=l.deadlineAt)this.expire(id,l)
     if(l.terminal)return undefined
     try{
       return this.db.withoutBusyWait(()=>!!this.pendingHold(sid))
     }catch(error){
       if(!journalTransient(error))throw error
       await retryAfter(delay,l.abort.signal)
     }
   }
 }
 /** Never rejects: every outcome is written here or left for recover(), and the slot is always accounted for. */
 private async execute(item:Item,l:Live){
   const id=item.id
   try{
     // `mayDispatch` may answer a refusal code (0.2.20): the job ends `cancelled` with it, nothing sent.
     const verdict=(sid?:string):true|string=>{
       if(!item.mayDispatch)return true
       const v=item.mayDispatch(sid)
       return v===true?true:typeof v==='string'&&CODE.test(v)?v:'NOT_SENT'
     }
     const denied=()=>{
       const v=verdict(l.session??l.acquired)
       if(v===true)return false
       this.finish(id,l,'cancelled',{error:v})
       return true
     }
     // A session waiting for its owner's review is not even acquired.
     if(item.session&&await this.readPendingReview(id,l,item.session))throw Error('SESSION_MUST_RECONCILE')
     if(l.terminal)return
     if(denied())return
     l.preparing=true
     const sid=await this.backend.acquire(item.session,item.session===undefined?{text:item.text,...(item.cwd===undefined?{}:{cwd:item.cwd})}:undefined,l.abort.signal)
     l.acquired=sid
     // Withdrawn while acquiring: no send, even if its cancelled receipt is waiting for the journal.
     if(l.terminal){await this.release(sid,l.abort.signal);return}
     if(!CHECK.test(sid)||item.session&&sid!==item.session)throw Error('SESSION_MISMATCH')
     if(!item.session&&this.sessionHeld(sid))throw Error('SESSION_BUSY')
     this.locked.add(sid);l.session=sid
     if(!item.session&&await this.readPendingReview(id,l,sid))throw Error('SESSION_MUST_RECONCILE')
     if(l.terminal){await this.release(sid,l.abort.signal);return}
     if(l.abort.signal.aborted){this.finish(id,l,'cancelled',{error:'NOT_SENT'});return}
     // Last look (round 11): what was true when it queued may not be now. Not sent, so `cancelled`.
     const refusal=this.backend.preflight?await this.backend.preflight(sid).catch(()=>'WORKER_UNAVAILABLE'):undefined
     if(l.terminal){await this.release(sid,l.abort.signal);return}
     if(refusal){this.finish(id,l,'cancelled',{error:CODE.test(refusal)?refusal:'WORKER_UNAVAILABLE'});return}
     // One pre-start loop: check termination/revocation/cancel/deadline and busy, then call db.start()
     // in the same synchronous turn (no await between busy and start). On transient journal contention,
     // loop back and re-check busy before retrying start.
     // After waiting out a busy session, the last look is taken again: the owner may have used it.
     for(let busyDelay=50,journalDelay=10,waited=false;;){
       if(!l.terminal&&Date.now()>=l.deadlineAt)this.expire(id,l)
       if(l.terminal){await this.release(sid,l.abort.signal);return}
       if(denied())return
       if(l.abort.signal.aborted){this.finish(id,l,'cancelled',{error:l.timedOut?'TIMEOUT':'NOT_SENT'});return}
       let busy=false
       try{busy=this.backend.busy?.(sid)===true}catch{busy=false}
       // 0.2.21 (T2-2): a busy work session is first checked for its owner (and an archived one reopened),
       // then again each second while waiting: a session the owner took over does not hold a slot.
       if(busy&&l.worker&&this.backend.preflight&&Date.now()-(l.checkedAt??0)>=1000){
         l.checkedAt=Date.now()
         const again=await this.backend.preflight(sid).catch(()=>'WORKER_UNAVAILABLE')
         if(l.terminal){await this.release(sid,l.abort.signal);return}
         if(again){this.finish(id,l,'cancelled',{error:CODE.test(again)?again:'WORKER_UNAVAILABLE'});return}
         continue
       }
       if(busy){
         if(Date.now()>=l.deadlineAt){this.finish(id,l,'cancelled',{error:'SESSION_BUSY'});return}
         if(l.busyWaitSince===undefined){
           const since=Date.now()
           l.busyWaitSince=since
           if(l.waitedAt===undefined)l.waitedAt=since
         }
         if(!l.busyWaitJournaled){
           try{
             this.db.withoutBusyWait(()=>this.append(id,'wait',{state:'waiting',reason:'session_busy',since:l.busyWaitSince,until:l.deadlineAt},false))
             l.busyWaitJournaled=true
           }catch{/* transient journal contention: retry on next poll without failing the wait */}
         }
         l.waitingBusy=true
         try{
           await retryAfter(Math.min(busyDelay,Math.max(1,l.deadlineAt-Date.now())),l.abort.signal)
           if(!l.terminal&&Date.now()>=l.deadlineAt){this.finish(id,l,'cancelled',{error:'SESSION_BUSY'});return}
         }finally{l.waitingBusy=false}
         busyDelay=Math.min(250,busyDelay*2)
         journalDelay=10
         waited=true
         continue
       }
       if(waited&&this.backend.preflight){
         waited=false
         const again=await this.backend.preflight(sid).catch(()=>'WORKER_UNAVAILABLE')
         if(l.terminal){await this.release(sid,l.abort.signal);return}
         if(again){this.finish(id,l,'cancelled',{error:CODE.test(again)?again:'WORKER_UNAVAILABLE'});return}
         continue
       }
       if(l.busyWaitSince!==undefined){
         l.busyWaitSince=undefined
         if(l.busyWaitJournaled){
           l.busyWaitJournaled=false
           try{this.db.withoutBusyWait(()=>this.append(id,'wait',{state:'ended'},false))}catch{/* dropped */}
         }
       }
       try{
         let refused:string|undefined
         const started=this.db.withoutBusyWait(()=>this.db.withStartGuard(
           ()=>{
             // A different desktop grant can enter review while this job waits for a busy session.
             if(this.isDesktopMain(sid)&&this.pendingHold(sid)){refused='SESSION_MUST_RECONCILE';return false}
             const v=verdict(sid);if(v===true)return true;refused=v;return false
           },
           ()=>this.db.start(this.scope,id,sid)))
         if(refused){this.finish(id,l,'cancelled',{error:refused});return}
         if(!started)return
         break
       }catch(error){
         if(!journalTransient(error))throw error
         await retryAfter(journalDelay,l.abort.signal)
         journalDelay=Math.min(250,journalDelay*2)
         waited=true
       }
     }
     this.changed.emit(id,'running') // both running and its first event are committed
     // Expiry or an external withdrawal can still cross the synchronous disk commit.
     // From backend.run onward an exception is not evidence that nothing was sent.
     if(denied())return
     l.preparing=false;l.sent=true
     // 0.2.21 (T2-1): the execution time limit runs from the send, not from leaving the queue: a busy wait
     // before it no longer eats the turn's own time.
     this.retime(id,l,this.cfg.timeoutMs)
     const last=this.cfg.maxMs===undefined?undefined:Date.now()+this.cfg.maxMs
     let routed=false
     // A progress note the journal cannot take is dropped; it never ends, fails or resends the turn.
     const write=(type:string,data:unknown,progress:boolean)=>{
       try{this.db.withoutBusyWait(()=>this.append(id,type,data,progress))}catch{/* dropped */}
     }
     // Text deltas carry only a count. The first of a step is journaled at once, then at most one
     // per TEXT_EVERY_MS with the summed count; any other event and the end of the turn write what
     // is pending first. Progress time therefore moves at least once a second while text flows.
     let pendingChars=0,pendingProgress=false,lastText=0,stepOpen=false,textTimer:NodeJS.Timeout|undefined
     const flushText=()=>{
       clearTimeout(textTimer);textTimer=undefined
       const chars=pendingChars,progress=pendingProgress
       pendingChars=0;pendingProgress=false
       if(chars>0&&!l.terminal&&!l.unconfirmed){lastText=Date.now();write('text',{chars},progress)}
     }
     let done:Awaited<ReturnType<Backend['run']>>
     try{
       done=await this.backend.run(sid,item.text,l.abort.signal,(type,data,progress=true)=>{
         // 0.2.21: the id of the message the backend is about to hand to DSH, journaled first and synchronously.
         // It is how the bridge later tells its own lines from the owner's; unjournaled, it is never handed over.
         if(type==='message'){
           const mid=(data as {id?:unknown}|undefined)?.id
           if(l.terminal||l.unconfirmed||typeof mid!=='string')throw Error('NOT_RECORDED')
           if(!this.db.withoutBusyWait(()=>this.db.recordMessage(this.scope,id,mid)))throw Error('NOT_RECORDED')
           return
         }
         if(l.terminal||l.unconfirmed)return
         // An interaction is a transient wake-up only. It never advances the journal,
         // resets the idle deadline, or exposes an agent or pause identifier.
         if(type==='interaction'){this.changed.emit(id,'interaction');return}
         // Still working: the limit moves on. Its timer looks again when it fires (expire).
         if(progress&&last!==undefined&&l.lineWaitLeft===undefined)l.deadlineAt=Math.max(l.deadlineAt,Math.min(Date.now()+this.cfg.timeoutMs,last))
         if(type==='route'&&safeEndpoint((data as {endpoint?:unknown}|undefined)?.endpoint))routed=true
         const chars=type==='text'&&data&&typeof data==='object'&&Object.keys(data).length===1?(data as {chars?:unknown}).chars:undefined
         if(typeof chars==='number'&&Number.isSafeInteger(chars)&&chars>=0){
           pendingChars+=chars;pendingProgress||=progress
           const now=Date.now()
           if(!stepOpen||now-lastText>=TEXT_EVERY_MS){stepOpen=true;flushText();return}
           textTimer??=setTimeout(flushText,Math.max(0,TEXT_EVERY_MS-(now-lastText)))
           return
         }
         flushText()
         if(type==='wait'){
           const wait=waitOf(data)
           if(wait&&l.waitedAt===undefined)l.waitedAt=Date.now()
           if(!wait&&l.wait)l.waitEndedAt=Date.now()
           // 0.2.21 (T2-1): time spent waiting for a line is not execution time. While waiting, keep deadlineAt
           // in sync with the timer (remaining + one full limit, capped by maxMs) so status reports waiting instead
           // of overdue; when the wait ends, restore only the saved remaining execution time from now.
           if(wait&&l.lineWaitLeft===undefined){
             const now=Date.now()
             l.lineWaitLeft=Math.max(0,l.deadlineAt-now)
             if(!l.timedOut&&!l.abort.signal.aborted){
               const raw=now+l.lineWaitLeft+this.cfg.timeoutMs
               l.deadlineAt=last===undefined?raw:Math.min(last,raw)
               this.retime(id,l,l.deadlineAt-now,false)
             }
           }else if(!wait&&l.lineWaitLeft!==undefined){
             const now=Date.now()
             const left=l.lineWaitLeft
             l.lineWaitLeft=undefined
             if(!l.timedOut&&!l.abort.signal.aborted){
               const resumed=now+left
               l.deadlineAt=last===undefined?resumed:Math.min(last,resumed)
               this.retime(id,l,l.deadlineAt-now,false)
             }
           }
           l.wait=wait
         }
         // A step boundary: the next step's first text is written at once again.
         if(type==='progress')stepOpen=false
         write(type,data,progress)
       },Object.assign(()=>{
         // 0.2.21: the job's own grant, read again before every step (a revoked or read-only grant stops it).
         if(l.terminal||l.unconfirmed)return false
         return stillGranted(l.mayDispatch,l.session??l.acquired)
       },l.mayDispatch?.by===undefined?{}:{by:l.mayDispatch.by}),Object.freeze({jobId:id,...(this.grantId===undefined?{}:{grantId:this.grantId})}))
     }finally{flushText()}
     if(l.terminal||l.unconfirmed)return
     if(done.stopReason==='cancelled'||done.stopReason==='aborted'){
       this.finish(id,l,'cancelled',l.timedOut?{error:'TIMEOUT'}:{})
     }else if(done.stopReason==='refusal'||done.stopReason==='error'){
       const sent=routed||done.sent===true
       const reason=normalizeErrorAlias(done.code)
       if(!sent&&done.stopReason==='refusal'&&(reason==='BUSY'||reason==='SESSION_BUSY')){
         this.finish(id,l,'cancelled',{error:'SESSION_BUSY'})
       }else{
         // Once any step went out, never classify the failure as a pre-send refusal or unentered turn.
         const preSendOnly=reason==='TURN_NOT_ENTERED'||reason==='TURN_REFUSED'||reason==='JOURNAL_BUSY'
         const specific=reason && !(sent&&preSendOnly) && SPECIFIC_ERRORS.has(reason)
         const error=specific?reason:(!sent&&done.stopReason==='refusal')?'TURN_REFUSED':'TURN_FAILED'
         // Once a request went out on the wire, reloading/unloading Smart Flash or the bridge, closing the session,
         // dropping the stream, or timing out leaves its outcome unknown -> uncertain.
         const reloadUncertain=sent&&(error==='SUBSCRIPTION_RELOADED'||error==='SUBSCRIPTION_UNAVAILABLE'
           ||error==='BRIDGE_UNLOADED'||error==='SESSION_CLOSED'||error==='STREAM_CLOSED'
           ||error==='UPSTREAM_TIMEOUT'||error==='HTTP_408'||error==='HTTP_504'||error==='TIMEOUT')
         this.finish(id,l,reloadUncertain?'uncertain':'failed',{error})
       }
     }else if((done.stopReason==='end_turn'||done.stopReason==='completed'||done.stopReason==='max_tokens')&&done.text.trim()){
       const cleaned=publicAnswer(done.text)
       const result=done.stopReason==='max_tokens'?appendMaxTokensNotice(cleaned):cleaned
       if(!result.trim())this.finish(id,l,'uncertain',{error:'NO_PUBLIC_RESULT'})
       else this.finish(id,l,'completed',{result})
     }else if(done.stopReason==='cancel_unconfirmed'){
       this.finish(id,l,'uncertain',{error:done.code==='PAIR_REVOKED'?'PAIR_REVOKED':'CANCEL_NOT_CONFIRMED'})
     }else this.finish(id,l,'uncertain',{error:'NO_CONFIRMED_ANSWER'})
   }catch(cause){
     if(l.terminal||l.unconfirmed)return
     const thrownCode=(cause as {code?:unknown}|null)?.code
     const code=cause instanceof Error&&THROWN_CODE.test(cause.message)?cause.message
       :cause instanceof Error&&cause.message==='CLOSED'&&typeof thrownCode==='string'&&THROWN_CODE.test(thrownCode)?thrownCode
       :cause instanceof Error&&cause.message==='CLOSED'?'BRIDGE_CLOSING'
       :cause instanceof JobStoreError&&!l.sent?'JOURNAL_UNAVAILABLE':'BACKEND_ERROR'
     this.finish(id,l,l.sent?'uncertain':l.abort.signal.aborted?'cancelled':'failed',{error:code})
   }finally{
     // 0.2.21 (T2-5): refused at the start gate (or otherwise ended before sending): the turn is given back,
     // unless the same connection has been served again since.
     if(!l.sent&&l.servedTurn!==undefined&&this.served.get(l.from??'')===l.servedTurn){
       if(l.prevServed===undefined)this.served.delete(l.from??'')
       else this.served.set(l.from??'',l.prevServed)
     }
     l.preparing=false
     item.text=''
     if(l.terminal){
       if(l.holding){
         l.holding=false;this.holding.delete(l)
         if(l.session)this.locked.delete(l.session)
         this.pump()
       }
     }else{
       // Only a session this job acquired and locked is handed back.
       if(l.session&&l.session===l.acquired)void this.release(l.session,l.abort.signal)
       this.done(id,l)
     }
   }
 }
 private release(sid:string,signal:AbortSignal):Promise<void>{
   try{return Promise.resolve(this.backend.release?.(sid,signal)).then(()=>{},()=>{})}
   catch{return Promise.resolve()}
 }
 private unconfirmed(id:string,l:Live,reason:string){
   if(l.terminal||l.unconfirmed)return
   l.unconfirmed=true;clearTimeout(l.timer)
   this.finish(id,l,'uncertain',{error:reason})
   if(this.cfg.releaseSlotOnUnconfirmed&&this.live.get(id)===l){
     l.holding=true;this.holding.add(l)
     this.live.delete(id);this.pump()
   }
   this.watchHolding()
 }
 private holdTimer?:NodeJS.Timeout
 /** 0.2.21 (T2-4): a stop DSH never confirms no longer holds a slot for ever. Once its session has been
  * idle (not busy) for HOLD_IDLE_MS, the slot and the session lock are handed back; the job stays uncertain. */
 private watchHolding(){
   if(this.holdTimer||!this.backend.busy)return
   this.holdTimer=setInterval(()=>{
     const now=Date.now()
     for(const l of [...this.holding]){
       if(!l.unconfirmed)continue
       const s=l.session??l.acquired
       let busy=true
       try{busy=s===undefined||this.backend.busy!(s)===true}catch{busy=true}
       if(busy){l.idleSince=undefined;continue}
       l.idleSince??=now
       if(now-l.idleSince<HOLD_IDLE_MS)continue
       l.holding=false;this.holding.delete(l);l.handedBack=true
       if(s&&this.locked.has(s)&&![...this.live.values()].some(o=>o!==l&&(o.session??o.acquired)===s))this.locked.delete(s)
       this.pump()
     }
     if(!this.holding.size){clearInterval(this.holdTimer);this.holdTimer=undefined}
   },500)
   this.holdTimer.unref?.()
 }
 private abortSent(id:string,l:Live){
   if(l.abort.signal.aborted)return // a later caller cannot restart the deadline's confirmation window
   clearTimeout(l.timer)
   l.timer=setTimeout(()=>this.unconfirmed(id,l,l.timedOut?'TIMEOUT_UNCONFIRMED':'CANCEL_NOT_CONFIRMED'),this.cfg.cancelMs)
   l.abort.abort()
 }
 /** Free the slot. A withdrawn pre-send job keeps its named session until acquired resources are returned. */
 private done(id:string,l:Live){
   if(l.terminal)return
   l.terminal=true;l.busyWaitSince=undefined;l.busyWaitJournaled=undefined;clearTimeout(l.timer)
   if(l.holding){l.holding=false;this.holding.delete(l)}
   // Its session lock was handed back already (watchHolding): another task may hold it by now.
   if(l.session&&!l.handedBack){
     if(l.preparing){l.holding=true;this.holding.add(l)}
     else this.locked.delete(l.session)
   }
   this.live.delete(id);this.pump()
 }
 /** The batch's visibility reads and cancellations share one non-waiting journal window. */
 withoutBusyWait<T>(run:()=>T){return this.db.withoutBusyWait(run)}
 cancel(id:string){return this.db.withoutBusyWait(()=>this.cancelNow(id))}
 private cancelNow(id:string){
   const job=this.one(id)
   if(TERMINAL.has(job.state)||job.state==='cancelling')return this.output(job)
   const live=this.live.get(id)
   if(this.queue.some(x=>x.id===id)){
     // Journal first: if the cancel cannot be written the job stays queued and runnable, and the caller sees why.
     if(!this.update(id,['queued'],'cancelled',{error:'NOT_SENT'}))return this.status(id)
     const i=this.queue.findIndex(x=>x.id===id)
     if(i>=0)this.queue.splice(i,1)
   }else if(live&&!live.terminal&&!live.unconfirmed){
     if(!live.sent){
       if(!this.update(id,['queued'],'cancelled',{error:live.timedOut?'TIMEOUT':'NOT_SENT'}))return this.status(id)
       live.busyWaitSince=undefined;live.busyWaitJournaled=undefined
       live.abort.abort();this.done(id,live)
     }else{
       if(!this.update(id,['running'],'cancelling'))return this.status(id)
       if(live.wait){live.waitEndedAt=Date.now();live.wait=undefined}
       this.abortSent(id,live)
     }
   }
   return this.status(id)
 }
 /** `event` returns on the first change. `terminal` sleeps through progress and returns once the job
  * is terminal or the one deadline set here passes. Both return the first page after `after`;
  * `cursor` is the last seq returned, never further. A stopped runner answers at once. */
 /** 0.2.19: a job that is not on the owner's session (named work session, or a new one) when work sessions are on. */
 private isWorker(session:string|undefined){return !!this.cfg.workers&&session!==this.cfg.session}
 private workerSlots(){
   if(!this.cfg.workers)return Infinity
   try{return Math.max(0,Math.floor(this.cfg.workers.slots()))}catch{return 0}
 }
 private workerSlotsFree(){
   if(!this.cfg.workers)return Infinity
   let running=0
   for(const l of this.live.values())if(l.worker)running++
   // A stop not yet confirmed may still be running at the provider: it keeps its work-session slot.
   for(const l of this.holding)if(l.worker&&l.unconfirmed)running++
   return this.workerSlots()-running
 }
 /** Work-session turns told to stop, not yet confirmed stopped: they still hold a slot (panel:「正在停」). */
 stoppingJobs(){
   const ids=new Set<string>()
   for(const [id,l] of this.live)if(l.worker&&(l.abort.signal.aborted||l.unconfirmed))ids.add(id)
   for(const l of this.holding)if(l.worker&&l.unconfirmed&&l.job)ids.add(l.job)
   return ids
 }
 /** A queued work-session job held back only by the parallel limit (N14's queue reason). */
 private slotWait(id:string):RunnerWait|undefined{
   const item=this.queue.find(i=>i.id===id)
   if(!item||!this.isWorker(item.session)||item.at===undefined)return undefined
   if(item.session&&this.sessionHeld(item.session))return undefined
   return this.workerSlotsFree()<=0?{reason:'worker_slot',since:item.at}:undefined
 }
 /** A job is running on the owner's session (it holds a subscription line too). */
 ownerBusy(){
   for(const l of this.live.values())if(!l.worker)return true
   // A turn on the owner's session told to stop and not confirmed may still hold its line.
   for(const l of this.holding)if(!l.worker&&l.unconfirmed)return true
   return false
 }
 private servedAt(item:Item){return this.served.get(item.from??'')??0}
 /** No room for one more work-session job: the whole queue, or this connection's share of it, is full. */
 workerQueueFull(from?:string){
   const w=this.cfg.workers
   if(!w)return false
   let all=0,mine=0
   for(const item of this.queue)if(this.isWorker(item.session)){all++;if((item.from??'')===(from??''))mine++}
   return all>=w.maxQueued||mine>=(w.maxQueuedPerPeer??w.maxQueued)
 }
 /** Where a queued work-session job stands: 1-based place and how many leave before it, by connection in turn.
  * Computed when asked, never written to the journal. */
 private queuePlace(id:string):{position:number;ahead:number}|Record<string,never>{
   const by=new Map<string,Item[]>()
   let mine:Item|undefined
   for(const item of this.queue){
     if(!this.isWorker(item.session))continue
     const k=item.from??''
     const list=by.get(k)??by.set(k,[]).get(k)!
     list.push(item)
     if(item.id===id)mine=item
   }
   if(!mine)return {}
   const keys=[...by.keys()].sort((a,b)=>(this.served.get(a)??0)-(this.served.get(b)??0))
   const round=by.get(mine.from??'')!.indexOf(mine),at=keys.indexOf(mine.from??'')
   let ahead=0
   keys.forEach((k,x)=>{const n=by.get(k)!.length;ahead+=Math.min(n,round)+(x<at&&n>round?1:0)})
   return {position:ahead+1,ahead}
 }
 /** The owner sees every open job. For T3, filter before counting and compute queue positions only for this page. */
 listOpen(page?:{afterId?:string;limit:number;visible:(job:{id:string;sessionId?:string})=>boolean}){
   const rows:Array<ReturnType<Runner['listRow']>>=[],titles=new Map<string,string|undefined>()
   if(!page){
     for(const job of this.db.listOpen(this.scope))rows.push(this.listRow(job,titles))
     return rows
   }
   if(page.limit<=0)return rows
   let cursor=page.afterId
   let take=Math.max(20,page.limit)
   for(;;){
     const slice=this.db.listOpen(this.scope,cursor,take)
     for(const job of slice){
       if(!page.visible({id:job.id,sessionId:job.sessionId??job.boundSession}))continue
       rows.push(this.listRow(job,titles))
       if(rows.length===page.limit)return rows
     }
     if(slice.length<take)return rows
     cursor=slice[slice.length-1]!.id
     if(take<256)take=Math.min(256,take*2)
   }
 }
 /** Keep running as total occupancy, even when an upstream slot or a stop is pending. */
 workerCounts(){
   const stopping=this.stoppingJobs()
   let running=stopping.size,waiting=0
   for(const [id,l] of this.live)if(l.worker&&!stopping.has(id)){
     running++
     if(l.wait && l.wait.reason!=='session_busy' && l.wait.reason!=='worker_slot')waiting++
   }
   return {running,queued:this.queue.filter(item=>this.isWorker(item.session)).length,stopping:stopping.size,...(waiting?{waiting}:{})}
 }
 /** Sessions with a job running or queued here, for the panel. */
 sessionsInUse(){
   const running=new Set<string>(),queued=new Set<string>()
   for(const l of this.live.values()){const s=l.session??l.acquired;if(s)running.add(s)}
   // Still holding its session (stop not confirmed): in use until the turn ends.
   for(const l of this.holding){const s=l.session??l.acquired;if(s)running.add(s)}
   for(const item of this.queue)if(item.session)queued.add(item.session)
   return {running,queued}
 }
 /** Re-read limits now (the owner changed them, or Smart Flash freed a line). */
 kick(){this.pump()}
 /** A user interaction can also interrupt a wait, without ending the job. */
 async waitAny(ids:readonly string[],timeoutMs=HEARTBEAT,signal?:AbortSignal){
   let interactionChanged=false
   const read=()=>{
     const done:Array<ReturnType<Runner['status']>|{id:string;error:'UNKNOWN_JOB'}>=[],running:Array<ReturnType<Runner['status']>>=[]
     for(const id of ids){
       let job
       try{job=this.status(id)}catch{done.push({id,error:'UNKNOWN_JOB'});continue}
       ;(TERMINAL.has(job.state)?done:running).push(job)
     }
     return {done,running,...(interactionChanged?{interactionChanged:true as const}:{})}
   }
   const first=read()
   // An unknown id is reported in `done` but ends nothing: wait while any named job still runs.
   const ended=first.done.some(job=>'state' in job)
   if(ended||!first.running.length||timeoutMs<=0||this.stopped||signal?.aborted)return first
   for(const id of ids)if(this.changed.listenerCount(id)>=64)throw Error('TOO_MANY_SUBSCRIBERS')
   await new Promise<void>(resolve=>{
     const done=()=>{for(const id of ids)this.changed.off(id,wake);clearTimeout(limit);signal?.removeEventListener('abort',done);this.waiters.delete(done);resolve()}
     const wake=(state?:TaskState|'interaction')=>{
       if(state==='interaction'){interactionChanged=true;done()}
       else if(state!==undefined&&TERMINAL.has(state))done()
     }
     const limit=setTimeout(done,Math.min(timeoutMs,HEARTBEAT))
     for(const id of ids)this.changed.on(id,wake)
     this.waiters.add(done)
     signal?.addEventListener('abort',done,{once:true})
   })
   return read()
 }
 async wait(id:string,after=0,timeoutMs=HEARTBEAT,until:WaitUntil='event',signal?:AbortSignal){
   let interactionChanged=false
   const snapshot=()=>{
     const events=this.events(id,after),job=this.status(id),cursor=events.at(-1)?.seq??after,head=events[0]?.seq
     const reply:{job:typeof job;events:typeof events;cursor:number;more?:true;gap?:{from:number;to:number};interactionChanged?:true}={job,events,cursor}
     if(interactionChanged)reply.interactionChanged=true
     // Already stored past this page: read on from cursor.
     if(cursor<job.lastSeq)reply.more=true
     // Retention dropped these before they were read; no cursor can bring them back.
     if(head!==undefined&&head>after+1)reply.gap={from:after+1,to:head-1}
     return reply
   }
   const first=snapshot()
   if(TERMINAL.has(first.job.state)||timeoutMs<=0||until==='event'&&first.events.length||this.stopped||signal?.aborted)return first
   if(this.changed.listenerCount(id)>=64)throw Error('TOO_MANY_SUBSCRIBERS')
   await new Promise<void>(resolve=>{
     const done=()=>{this.changed.off(id,wake);clearTimeout(limit);signal?.removeEventListener('abort',done);this.waiters.delete(done);resolve()}
     // One listener and one timer per wait: progress neither ends a terminal wait nor extends it.
     const wake=(state?:TaskState|'interaction')=>{
       if(state==='interaction'){interactionChanged=true;done()}
       else if(until!=='terminal'||state!==undefined&&TERMINAL.has(state))done()
     }
     const limit=setTimeout(done,Math.min(timeoutMs,HEARTBEAT))
     this.changed.on(id,wake)
     this.waiters.add(done)
     signal?.addEventListener('abort',done,{once:true})
   })
   if(signal?.aborted)return first
   return snapshot()
 }
 /** Withdraw every unsent job whose submitting authority is no longer permitted to dispatch
  * (for example after revoking or downgrading a remembered grant), without disturbing unrelated
  * live manual pairings or already-sent main-session turns. */
 withdrawDenied(){
   for(let i=this.queue.length-1;i>=0;i--){
     const item=this.queue[i]!
     if(item.mayDispatch&&item.mayDispatch(item.session)!==true){
       this.queue.splice(i,1)
       item.text=''
       this.finish(item.id,undefined,'cancelled',{error:'NOT_SENT'})
     }
   }
   for(const [id,l] of [...this.live]){
     if(l.sent)continue
     if(l.mayDispatch&&l.mayDispatch(l.session??l.acquired)!==true){
       this.finish(id,l,'cancelled',{error:'NOT_SENT'})
       this.done(id,l);l.abort.abort()
     }
   }
 }
 /** 0.2.21: stop, within the same call, every running main-session job whose own submitting grant no
  * longer permits it (a remembered grant revoked, made read-only or moved to another session): no further
  * step is taken and its receipt is uncertain. A job of a grant still in force (a live manual pairing) goes
  * on. Unsent jobs are withdrawn as before; work-session jobs are stopped by interruptWorkers. */
 interruptDenied(reason='PAIR_REVOKED'){
   this.withdrawDenied()
   for(const [id,l] of [...this.live]){
     if(!l.sent||l.worker||!l.mayDispatch||l.terminal||l.unconfirmed)continue
     if(stillGranted(l.mayDispatch,l.session??l.acquired))continue
     this.unconfirmed(id,l,reason)
     l.abort.abort()
   }
 }
 /** 0.2.21: stop the sent job running in this session now; its receipt is uncertain (e.g. the owner
  * narrowed the session while subagents it started kept the wider permission). */
 interruptSession(sid:string,reason:string){
   for(const [id,l] of [...this.live]){
     if(!l.sent||(l.session??l.acquired)!==sid)continue
     this.unconfirmed(id,l,reason)
     l.abort.abort()
   }
 }
 /** Stop every queued or running job belonging to `sessions` immediately without reading SQLite
  * or failing on a write lock. Unsent work is withdrawn as NOT_SENT; sent work tries a non-waiting
  * `running -> cancelling` write best-effort, clears any active wait, and always emits abort via
  * `abortSent` so confirmed cancels settle `cancelled` and unconfirmed ones settle `uncertain`
  * via receipt retry. Ordinary single `cancel(id)` keeps its write-first contract. */
 stopSessions(sessions:ReadonlySet<string>){
   if(!sessions.size)return
   this.withdrawUnsent(s=>s!==undefined&&sessions.has(s))
   for(const [id,l] of [...this.live]){
     if(!l.sent||l.terminal||l.unconfirmed)continue
     const sid=l.session??l.acquired
     if(sid===undefined||!sessions.has(sid))continue
     try{this.db.withoutBusyWait(()=>this.update(id,['running'],'cancelling'))}catch{/* still abort; receipt retry persists terminal state */}
     if(l.wait){l.waitEndedAt=Date.now();l.wait=undefined}
     this.abortSent(id,l)
   }
 }
 /** Stop every queued or running work-session job immediately (e.g. when revoking or downgrading
  * a remembered grant to read-only), without disturbing unrelated manual main-session turns. */
 interruptWorkers(reason='PAIR_REVOKED'){
   this.withdrawUnsent((_s,worker)=>worker)
   for(const [id,l] of [...this.live]){
     if(!l.worker)continue
     this.unconfirmed(id,l,reason)
     l.abort.abort()
   }
 }
 /** The sole manual peer of this binding has gone. Withdraw its unsent work
  * even behind a long-running turn; never abort a turn already handed off.
  * `only` (0.2.19): withdraw just the jobs it accepts, e.g. work-session jobs when parallel is turned off. */
 withdrawUnsent(only?:(session:string|undefined,worker:boolean)=>boolean){
   const keep:Item[]=[]
   for(const item of this.queue.splice(0)){
     if(only&&!only(item.session,this.isWorker(item.session))){keep.push(item);continue}
     item.text=''
     this.finish(item.id,undefined,'cancelled',{error:'NOT_SENT'})
   }
   this.queue.push(...keep)
   for(const [id,l] of [...this.live]){
     if(l.sent)continue
     if(only&&!only(l.session??l.acquired,!!l.worker))continue
     this.finish(id,l,'cancelled',{error:'NOT_SENT'})
     this.done(id,l);l.abort.abort()
   }
 }
 /** Explicit revocation, shutdown, or backend loss also stops sent work. Its
  * receipt is uncertain and its session lock stays held until the worker settles;
  * its concurrency slot stays occupied unless `releaseSlotOnUnconfirmed` is enabled. */
 interrupt(reason='DISCONNECTED'){
   this.withdrawUnsent()
   for(const [id,l] of [...this.live]){
     this.unconfirmed(id,l,reason)
     l.abort.abort()
   }
 }
 async stop(reason='BRIDGE_CLOSED'){
   if(this.stopped)return
   this.stopped=true
   clearInterval(this.holdTimer);this.holdTimer=undefined
   this.interrupt(reason)
   // Last non-waiting write before ownership passes. If still locked, recover()
   // classifies the durable running/cancelling rows; this owner must not write again.
   clearTimeout(this.retry);this.flushReceipts()
   if(this.receipts.size){
     this.unflushedOnStop=true
     for(const r of this.receipts.values())if(r.to==='uncertain'&&r.session)this.unwrittenHoldsOnStop.add(r.session)
   }
   this.receipts.clear()
   // Pending waits answer now, while the journal is still open, instead of at their deadline.
   for(const wake of [...this.waiters])wake()
 }
}
