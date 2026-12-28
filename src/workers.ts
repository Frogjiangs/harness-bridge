/**
 * 0.2.19 work sessions: ordinary root DSH sessions the bridge opens for T3's `sessionId:"new"`
 * submits of one remembered, send-allowed grant. Each inherits the owner's session working
 * directory, model and sandbox mode as read at that moment, and is used only if DSH reads back
 * the same; otherwise it is never sent to. With the owner's folder switch on, T3 may name another
 * directory for a new one: it then works there, never above "workspace-write" (see wanted()). The journal keeps their ids, times, state, short
 * title and named folder, never the task's text, so after a restart the bridge still knows which sessions it opened.
 * Nothing here deletes a session: an idle one is archived when DSH can, else left as it is.
 */
import type {Context} from '@deepseek-ai/cordis'
import {bridgeMessageKey,bridgeSpliceKey,type DesktopAgent,type DesktopInspection} from './desktop-agent.ts'
import {createDshHostCaps} from './dsh-caps.ts'
import {basename} from 'node:path'
import {workFolder} from './folders.ts'
import {hasDelegated,parentOf,SYSTEM_PASSIVE_SOURCES,treeOf,type TreeHeader,type TreeHost} from './task-tree.ts'
import {JobStoreError,journalTransient,scrub,type JobStore} from './store.ts'

import {PARALLEL_MAX} from './protocol.ts'
export {PARALLEL_MAX,WORKER_QUEUE} from './protocol.ts'
export const PARALLEL_DEFAULT={enabled:true,max:4} as const
/** Sandbox modes, strictest first. Any other value is never taken as equal or narrower (round 11). */
const MODE_RANK:Readonly<Record<string,number>>={'read-only':0,'workspace-write':1,'danger-full-access':2}
/** Smart Flash has to be updated first: said as it is, so that the task is not sent again under another key. */
const outdated=(info:DesktopInspection)=>info.reason==='smart-flash-outdated'?'SMART_FLASH_OUTDATED':undefined
const rankOf=(mode:string|undefined)=>mode===undefined||!Object.hasOwn(MODE_RANK,mode)?undefined:MODE_RANK[mode]
/** 256 waiting in all, at most 128 of them from one connection (one T3 session). */
export const WORKER_QUEUE_PER_PEER=128,WORKER_IDLE_MS=1_800_000,WORKER_CACHE_MAX=256
export type ParallelSetting={enabled:boolean;max:number}
/** refused: opened but its permission could not be made the owner's; never sent to, even after a restart. */
export type WorkerState='active'|'owner'|'released'|'refused'
export type WorkerRecord={sessionId:string;createdAt:number;state:WorkerState;title?:string|null;lastUsedAt?:number
  /** The folder T3 named for it; undefined: the owner's session's. */
  cwd?:string}
/** Why a cleanup left a work session alone. */
export type CleanupSkip='running'|'queued'|'review'|'owner'|'already'|'failed'
export type CleanupReport={archived:number;skipped:Record<CleanupSkip,number>}
export const REMOTE_EXEC_HOST_UNSUPPORTED='REMOTE_EXEC_HOST_UNSUPPORTED'
type WorkerDirectory={cwd?:string;refusal?:string}

/** The DSH side of a work session. Tests may pass their own. */
export interface WorkerHost{
  /** A new ordinary root session; never switches the owner's view or takes focus. */
  create(input:{cwd:string;provider:string;model:string;title:string;like:string;signal?:AbortSignal}):Promise<string>
  /** The session still belongs to the create handle held by this host. */
  ownsCreation?(sessionId:string):boolean
  /** A line for the host's own log. */
  note?(text:string):void
  /** Non-critical post-verification setup (workspace sidebar attachment and title); runs asynchronously. */
  decorate?(sessionId:string,input:{title:string;like:string;cwd?:string}):void
  pendingDecoration?(sessionId:string):Promise<unknown>|undefined
  modeOf(sessionId:string):string|undefined
  cwdOf(sessionId:string):string|undefined
  /** A path on another execution host must never be used as a local path. */
  directoryOf?(sessionId:string):WorkerDirectory
  setMode(sessionId:string,mode:string):void|Promise<void>
  /** Owner panel only. */
  titleOf?(sessionId:string):string|undefined
  archive?(sessionId:string):Promise<void>
  /** Unpublished, empty creations may not be in the workspace registry yet. */
  discardCreation?(sessionId:string):Promise<void>
  /** Loaded in DSH right now. */
  live?(sessionId:string):boolean
  /** Load a session that was let go or archived, by its id (unarchiving it first); throws when DSH cannot. */
  reopen?(sessionId:string):Promise<void>
  /** 0.2.21: load a session by its id without touching its archive state (to read it before deciding). */
  load?(sessionId:string):Promise<void>
  /** 0.2.21: take it out of DSH's archive set (only after it is known to still be the bridge's). */
  unarchive?(sessionId:string):Promise<void>
  /** In DSH's archive set (hidden from the session list, and DSH runs no step in it). */
  archived?(sessionId:string):boolean
  /** A message from the owner waits in the session's inbox, not yet in its history (synchronous). */
  pendingInput?(sessionId:string):boolean
  /** User messages in the session's history, the bridge's own included; undefined when unreadable. */
  userMessages?(sessionId:string):Promise<number|undefined>
  /** 0.2.21: the DSH ids of every user-source message in its history and its inbox, the bridge's own
   * included ('' for one without an id: it can only be the owner's); undefined when unreadable. */
  userMessageIds?(sessionId:string):Promise<string[]|undefined>
  /** Monotonic log cursor of a loaded session (DSH session.seq), so panel reads skip unchanged logs. */
  logCursor?(sessionId:string):{log:object;seq:number}|undefined
  /** Drop per-session incremental scan / subagent catalog caches when a session is released, refused or taken over. */
  forget?(sessionId:string):void
}

/**
 * 0.2.21 / 0.2.25: message sources DSH itself writes into a work session as user-role messages (context, compaction,
 * the model pick the bridge syncs, hooks, preset reminders/snapshots/catalogs). Fixed list derived from
 * `SYSTEM_PASSIVE_SOURCES` plus `'tool-jobs'`:
 * - `'skill-invocation'` is NOT here (human `/skill` must trigger OWNER_JOINED);
 * - `'agent-message'` and `'subagent-settled'` are NOT unconditionally whitelisted here (their `senderSessionId` must be in
 *   this work session's own subagent tree: named in its own log's `subagent/catalog`, reached by session headers, or
 *   placed there by the bridge's `TaskTree`; the first two survive a restart);
 * - `'user-approval'`, `'working-directory'`, `'plan-mode'`, `'user-question-reply'`, `'action-cards'`, `'retry'`,
 *   `'goal'`, `'schedule'`, `'im'`, `'webhook'`, etc. are NEVER here, so they always trigger OWNER_JOINED.
 */
export const SYSTEM_SOURCES:ReadonlySet<string>=new Set([...SYSTEM_PASSIVE_SOURCES,'tool-jobs'])

/** A credential in a name: no mask is sure to catch every way to write one, so a name that seems to hold one is not used. */
const CREDENTIAL=/密码|口令|密钥|私钥|令牌|凭据|凭证|验证码|passw(?:or)?d|pwd|passphrase|passcode|token|secret|credential|api[ _-]?key|authorization|\bpin\b|\botp\b/i
const GIVEN=new RegExp([
  `(?:${CREDENTIAL.source})["'“”’]?\\s*(?:[:：=]|是(?!否)|(?:设置|修改|[改换设])?[为成]|to\\b)`,
  `(?:${CREDENTIAL.source})(?:\\s+[\\w.-]+){0,4}\\s+(?:is|was)\\b`,
  '(?:密码|口令|密钥|私钥|令牌|凭据|凭证|验证码)\\s*["\'“”‘’]?[!-~]{4}',
  '\\bbearer\\s+\\S',
].join('|'),'i')
/** A word of four or more with a digit in it, as in most passwords and every one-time code. */
const CODE=/(?=[!-~]*\d)[!-~]{4}/
const PLAIN='Harness Bridge'

/** The start of a task's first line as a name: 16 Chinese characters, or as wide in English and then never half a word. */
function headOf(text:string){
  // 0.2.21: masked by the same rule as task text before it is shown in DSH or journaled.
  const all=[...scrub(text.trim().split('\n',1)[0]!).replace(/\s+/gu,' ').trim()]
  let end=0
  for(let room=32;end<all.length&&(room-=all[end]!<='\u00ff'?1:2)>=0;)end++
  const head=all.slice(0,end).join('')
  if(GIVEN.test(head)||CREDENTIAL.test(head)&&CODE.test(head))return PLAIN
  return end<all.length&&/[!-~]/.test(all[end]!)&&head.replace(/[!-~]+$/,'').trimEnd()||head.trimEnd()
}

/** Work session title: shown in DSH so it never spends a request naming the session. One in a folder T3 named says which. */
export function workerTitle(text:string,cwd?:string){
  const head=headOf(text)
  const place=cwd===undefined?'':[...scrub(basename(cwd))].slice(0,24).join('')
  return place===''?`T3 · ${head}`:`T3 · ${place} · ${head}`
}

/** A main session nobody has named gets its name as a task is sent to it, as a work session does: DSH would otherwise send
 * the task's text to its own title model. A name already there stays; without the title service nothing names it.
 * Any tool may have sent the task, so the name does not say T3. */
export function nameUntitled(ctx:Context,session:object,text:string){
  try{
    const titles=ctx.get('sessionTitle') as unknown as TitleService|undefined
    if(!titles?.rename||titles.get?.(session)!==undefined)return
    try{titles.rename(session,headOf(text))}
    catch{titles.rename(session,PLAIN)}
  }catch{/* closing; what DSH would still send is refused in desktop-agent.ts */}
}

/** Work sessions T3 may run at once: the owner's maximum, and never more than Smart Flash's
 * subscription lines minus one kept for the owner's own conversations, minus the line a T3 job on
 * the owner's session holds (`ownerLines`). At least 1 while on; unreadable lines count as 1. */
export function effectiveLimit(setting:ParallelSetting,flashTotal:number|undefined,ownerLines=0):number{
  if(!setting.enabled||setting.max<=0)return 0
  const flash=flashTotal===undefined||!Number.isFinite(flashTotal)?1:Math.max(1,Math.floor(flashTotal)-1-ownerLines)
  return Math.max(1,Math.min(setting.max,PARALLEL_MAX,flash))
}

export function parseSetting(value:string|undefined):ParallelSetting{
  try{
    const v=value===undefined?undefined:JSON.parse(value) as Partial<ParallelSetting>
    if(v&&typeof v.enabled==='boolean'&&Number.isInteger(v.max)&&v.max!>=0&&v.max!<=PARALLEL_MAX)return {enabled:v.enabled,max:v.max!}
  }catch{/* default below */}
  return {...PARALLEL_DEFAULT}
}

type Header={cwd?:unknown}
type SessionLike={header?:Header;meta?:Header;append?:(type:string,data:unknown)=>unknown}
type TitleService={rename?:(session:unknown,title:string)=>unknown;get?:(session:unknown)=>{title?:unknown}|undefined}
type WorkspaceLike={sessionIds:readonly unknown[];attachSession?:(id:unknown)=>Promise<void>}
type Registry={list?:()=>WorkspaceLike[];create?:(path:string)=>Promise<WorkspaceLike>;archivedSessionIds?:readonly unknown[]
  archiveSession?:(id:unknown)=>Promise<void>;unarchiveSession?:(id:unknown)=>Promise<void>}

/** DSH's own runtime: agents.create for the session, sessionTitle for its name (marked as the user's,
 * so DSH spends no request naming it), the session's own `sandbox/mode` entry for its permission. */
export function dshWorkerHost(ctx:Context):WorkerHost & {close():void}{
  const caps=createDshHostCaps(ctx)
  const session=(id:string)=>{
    try{return (ctx.get('sessions') as unknown as {get(id:unknown):SessionLike|undefined}).get(id)}catch{return undefined}
  }
  const directoryOf=(id:string):WorkerDirectory=>{
    const s=session(id)
    if(!s)return {}
    const {cwd,execHost,unverified}=caps.workingDirectoryOf(s)
    if(execHost)return {refusal:REMOTE_EXEC_HOST_UNSUPPORTED}
    return unverified?{refusal:'WORKER_UNAVAILABLE'}:{cwd}
  }
  const titles=()=>{try{return ctx.get('sessionTitle') as unknown as TitleService|undefined}catch{return undefined}}
  const registry=()=>{try{return ctx.get('workspaceRegistry') as unknown as Registry|undefined}catch{return undefined}}
  // Only the creator of an agent can unload it (AgentHandle.dispose): kept for sessions opened in this run.
  type HandleLike={agent?:{id?:unknown;session?:object&{id?:unknown}};dispose():Promise<void>}
  const handles=new Map<string,HandleLike>()
  /** Direct children each work session's own log names (DSH `subagent/catalog`, written when the session creates one).
   * Tagged by log object identity so a late scan or dispose of generation A can never clobber or leak into B. */
  const catalogs=new Map<string,{log:object;ids:Set<string>}>()
  type Msg={id?:unknown;source?:{kind?:unknown;senderSessionId?:unknown};content?:unknown}
  type EventLike={seq?:unknown;type?:unknown;data?:Msg}&Msg
  type QueuedSource={source?:{kind?:unknown;senderSessionId?:unknown}}
  type LogLike={seq?:unknown;readEvents?:(from?:number,to?:number)=>Promise<readonly EventLike[]|undefined>}
  type LogScanState={
    readonly log:object
    nextSeq:number
    readonly qTurn:Array<QueuedSource|undefined>
    readonly qStep:Array<QueuedSource|undefined>
    readonly keys:Set<string>
    readonly catalog:Set<string>
  }
  type ScanResult={keys:Set<string>;unknownKinds:Set<string>;contiguous:boolean;log:object;endSeq?:number}
  const scans=new Map<string,LogScanState>()
  const inflightScans=new Map<string,{log:object;seq:number;promise:Promise<ScanResult|undefined>}>()
  const getAgent=(id:string)=>(ctx.get('agents') as unknown as {
    get(id:unknown):{id?:unknown;session?:LogLike&{id?:unknown};inbox?:{nextTurn?:Msg[];nextStep?:Msg[]}}|undefined
  }).get(id)
  const forgetSession=(sid:string)=>{
    catalogs.delete(sid)
    scans.delete(sid)
    inflightScans.delete(sid)
  }
  const forgetIfLog=(sid:string,log:object)=>{
    if(scans.get(sid)?.log===log)scans.delete(sid)
    if(catalogs.get(sid)?.log===log)catalogs.delete(sid)
    if(inflightScans.get(sid)?.log===log)inflightScans.delete(sid)
  }
  type DisposedAgentLike={id?:unknown;session?:LogLike&{id?:unknown}}
  type DisposedPayload={agent?:DisposedAgentLike}&DisposedAgentLike
  let stopDisposed:(()=>void)|undefined
  try{stopDisposed=ctx.on?.('agent/disposed',event=>{
    const payload=event as unknown as DisposedPayload|undefined
    const isWrapped=payload?.agent!==undefined
    const disposedAgent=isWrapped?payload.agent:payload
    const disposedSession=disposedAgent?.session
    const sid=disposedSession?.id??disposedAgent?.id
    if(sid===undefined)return
    const key=String(sid)
    const curAgent=getAgent(key)
    const curLog=curAgent?.session
    const dropMatchingHandle=(allowUntagged:boolean)=>{
      const h=handles.get(key)
      if(!h)return
      const matched=(h.agent!==undefined&&h.agent===disposedAgent)
        ||(disposedSession!==undefined&&h.agent?.session!==undefined&&h.agent.session===disposedSession)
      if(matched||(allowUntagged&&(h.agent===undefined||(!isWrapped&&typeof disposedSession?.readEvents!=='function')))){
        handles.delete(key)
      }
    }
    if(curAgent!==undefined){
      // A live agent exists for this id: only clean caches/handles belonging to the disposed generation, never a reloaded B.
      const sameLive=disposedAgent===curAgent||(disposedSession!==undefined&&curLog===disposedSession)
      if(sameLive){
        dropMatchingHandle(true)
        if(curLog!==undefined)forgetIfLog(key,curLog)
        else forgetSession(key)
      }else{
        dropMatchingHandle(false)
        if(disposedSession!==undefined)forgetIfLog(key,disposedSession)
      }
      return
    }
    // No live agent in registry (real DSH detaches from registry before emitting agent/disposed).
    dropMatchingHandle(true)
    if(disposedSession!==undefined&&typeof disposedSession.readEvents==='function'){
      forgetIfLog(key,disposedSession)
    }else if(isWrapped&&disposedSession!==undefined){
      const hasOtherLog=(scans.get(key)?.log!==undefined&&scans.get(key)?.log!==disposedSession)
        ||(catalogs.get(key)?.log!==undefined&&catalogs.get(key)?.log!==disposedSession)
      if(hasOtherLog)forgetIfLog(key,disposedSession)
      else forgetSession(key)
    }else{
      forgetSession(key)
    }
  })}catch{/* host without agent/disposed event */}
  const pendingDecorations=new Map<string,Promise<unknown>>()
  const load=async(id:string)=>{
    if((ctx.get('agents') as unknown as {get(id:unknown):unknown}).get(id))return
    const controller=ctx.get('sessionController') as unknown as {resolveAgent?:(id:unknown)=>Promise<{agent?:{session?:{id:unknown}}}>}|undefined
    if(typeof controller?.resolveAgent!=='function')throw Error('WORKER_UNAVAILABLE')
    const result=await controller.resolveAgent(id)
    if(String(result.agent?.session?.id)!==id)throw Error('WORKER_UNAVAILABLE')
  }
  /** A session gets its tools and guidance from its agent preset: the one the owner's session runs under, mounted the way
   * DSH does for a session the owner opens. Without it a work session could only talk (0.2.19 and 0.2.20). */
  const compose=async(like:string)=>{
    type Presets={composedPreset?(agentCtx:unknown):string|undefined;presetForSession(session:unknown):string|null|undefined
      resolve(id?:string):Promise<{id:string}>;mount(agentCtx:unknown,id:string):Promise<unknown>}
    const presets=ctx.get('agentPresets') as unknown as Presets|undefined
    if(typeof presets?.mount!=='function')return undefined
    const main=(ctx.get('agents') as unknown as {get(id:unknown):{ctx?:unknown;session?:unknown}|undefined}).get(like)
    const own=main===undefined?undefined:presets.composedPreset?.(main.ctx)??presets.presetForSession(main.session)??undefined
    const {id}=await presets.resolve(own)
    // Returns nothing: DSH would run what a setup returns.
    return {agentPreset:id,setup:async(agentCtx:unknown)=>{await presets.mount(agentCtx,id)}}
  }
  const unarchive=async(id:string)=>{
    const reg=registry()
    if(reg?.archivedSessionIds?.some(s=>String(s)===id))await reg.unarchiveSession?.(id)
  }
  const trees:TreeHost={
    agents:{list:()=>{try{return (ctx.get('agents') as unknown as {list?:()=>readonly unknown[]}|undefined)?.list?.() as never??[]}catch{return []}}},
    header:id=>session(id)?.header as TreeHeader|undefined,
    turn:id=>{
      try{
        const s=session(id)
        if(!s)return undefined
        const agents=ctx.get('agents') as unknown as {turnBoundaryOf?:(s:unknown)=>{lastTurn:number;openTurnStartSeq:unknown}}|undefined
        if(typeof agents?.turnBoundaryOf!=='function')return undefined
        const {lastTurn,openTurnStartSeq}=agents.turnBoundaryOf(s)
        return {last:lastTurn,open:openTurnStartSeq!==null}
      }catch{return undefined}
    },
  }
  /** In this work session's own subagent tree. DSH relays (`agent-message`) only within one tree and settles a child only
   * into its direct parent, and every turn of a work session is the bridge's or caught as the owner's: so a sender is the
   * bridge's when it is shown to descend from the work session. Shown by the session's own catalog or by session headers
   * (both outlive a restart of the bridge or of DSH), or by the bridge's TaskTree (this run). Anything else: not shown. */
  const descends=(sender:string,sessionId:string,namedOverride?:ReadonlySet<string>):boolean=>{
    const cat=catalogs.get(sessionId)
    const named=namedOverride??(cat&&cat.log===getAgent(sessionId)?.session?cat.ids:undefined)
    let id=sender
    for(let depth=0;depth<64;depth++){
      if(named?.has(id))return true
      const parent=parentOf(trees.header(id))
      if(parent===undefined)break
      if(parent===sessionId)return true
      id=parent
    }
    return treeOf(trees,sender)?.root===sessionId
  }
  const isTrustedSystem=(
    m:{source?:{kind?:unknown;senderSessionId?:unknown}}|undefined,
    sessionId:string,
    namedOverride?:ReadonlySet<string>,
  ):boolean=>{
    const kind=m?.source?.kind
    if(typeof kind!=='string')return false
    if(SYSTEM_SOURCES.has(kind))return true
    if(kind==='agent-message'||kind==='subagent-settled'){
      const sender=m?.source?.senderSessionId
      return typeof sender==='string'&&sender.length>0&&sender!==sessionId&&descends(sender,sessionId,namedOverride)
    }
    return false
  }
  const isSafeSeq=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0
  /** Safe-seq contract: every slot in [from, to) must be an own event object with exact seq === from + i (zero sparse holes). */
  const isContiguousSlice=(events:readonly EventLike[],from:number,to:number):boolean=>{
    if(events.length!==to-from)return false
    for(let i=0;i<events.length;i++){
      if(!Object.hasOwn(events,i))return false
      const e=events[i]
      if(!e||typeof e!=='object'||e.seq!==from+i)return false
    }
    return true
  }
  const isDenseArray=(events:readonly EventLike[]):boolean=>{
    for(let i=0;i<events.length;i++)if(!Object.hasOwn(events,i))return false
    return true
  }
  const isCurrentLog=(id:string,log:LogLike):boolean=>getAgent(id)?.session===log
  const publishCatalog=(id:string,log:object,catalog:Set<string>)=>{
    if(catalog.size>0)catalogs.set(id,{log,ids:catalog})
    else if(catalogs.get(id)?.log===log)catalogs.delete(id)
  }
  const sourceOf=(m:Msg|undefined):QueuedSource|undefined=>{
    const s=m?.source
    if(!s||typeof s!=='object')return undefined
    return {source:{kind:s.kind,...(s.senderSessionId===undefined?{}:{senderSessionId:s.senderSessionId})}}
  }
  const takeMessage=(
    id:string,
    m:Msg|undefined,
    keys:Set<string>,
    unknownKinds:Set<string>,
    namedOverride?:ReadonlySet<string>,
  )=>{
    if(isTrustedSystem(m,id,namedOverride))return
    const kind=m?.source?.kind
    // A retry, an unknown or missing source, or a user message with no id: the owner's ('' is never journaled).
    if(kind!=='user'||typeof m?.id!=='string'||m.id.length===0){
      if(kind!=='user'&&typeof kind==='string'&&/^[A-Za-z0-9_.:-]{1,64}$/.test(kind))unknownKinds.add(kind)
      keys.add('');return
    }
    // Id and content together: the same id with edited content is not the bridge's line any more.
    keys.add(bridgeMessageKey(m.id,m.content))
  }
  const foldCatalog=(events:readonly EventLike[],catalog:Set<string>)=>{
    // The children this session created, as its own log names them: a restart forgets the TaskTree, not these.
    for(const e of events){
      if(e?.type!=='subagent/catalog')continue
      const child=(e.data as {childId?:unknown}|undefined)?.childId
      if(typeof child==='string'&&child.length>0)catalog.add(child)
    }
  }
  const foldMessages=(
    id:string,
    events:readonly EventLike[],
    state:{qTurn:Array<QueuedSource|undefined>;qStep:Array<QueuedSource|undefined>;keys:Set<string>},
    unknownKinds:Set<string>,
    namedOverride?:ReadonlySet<string>,
  )=>{
    for(const e of events){
      // Never fall back to top-level `e` when `e.data` exists without `source`: missing source fails closed as owner.
      if(e?.type==='user/message')takeMessage(id,e.data!==undefined?e.data:e,state.keys,unknownKinds,namedOverride)
      // Put in the inbox and taken back (or replaced) before it reached the history: still touched.
      else if(e?.type==='agent/inbox/spliced'){
        const data=e.data as {target?:unknown;start?:unknown;removedCount?:unknown;inserted?:unknown;outcome?:unknown}|undefined
        const inserted=Array.isArray(data?.inserted)?data.inserted as Msg[]:[]
        for(const m of inserted)takeMessage(id,m,state.keys,unknownKinds,namedOverride)
        const target=data?.target==='next-turn'||data?.target==='nextTurn'?'turn'
          :data?.target==='next-step'||data?.target==='nextStep'?'step':undefined
        const q=target==='turn'?state.qTurn:target==='step'?state.qStep:undefined
        const removedCount=typeof data?.removedCount==='number'&&Number.isFinite(data.removedCount)&&data.removedCount>0?Math.trunc(data.removedCount):0
        const start=typeof data?.start==='number'&&Number.isInteger(data.start)&&data.start>=0?data.start:0
        const removed=q?q.splice(start,removedCount,...inserted.map(sourceOf)):[]
        // Non-bridge cancellation/withdrawal (`removedCount > 0 && outcome === 'canceled'`):
        // bridge-initiated `removeOwn()` journals `bridge-splice.<seq>`; anything else (except pure system-only
        // next-step replacement) counts as owner manipulation.
        if(removedCount>0&&data?.outcome==='canceled'){
          const onlySystem=removed.length===removedCount&&removed.every(m=>isTrustedSystem(m,id,namedOverride))
            &&inserted.every(m=>isTrustedSystem(m,id,namedOverride))
          if(!onlySystem){
            const seq=typeof e.seq==='number'&&Number.isSafeInteger(e.seq)&&e.seq>=0?e.seq:undefined
            state.keys.add(seq!==undefined?bridgeSpliceKey(seq):'')
          }
        }
      }
    }
  }
  const scanLogOnce=async(id:string,log:LogLike):Promise<ScanResult|undefined>=>{
    if(!isCurrentLog(id,log))return undefined
    const seq0=log.seq
    const existing=scans.get(id)
    // 1. Steady-state incremental read: same log object reference, monotonic safe seq >= cached nextSeq.
    if(existing&&existing.log===log&&isSafeSeq(seq0)&&seq0>=existing.nextSeq){
      const startFrom=existing.nextSeq
      let from=startFrom
      let seen=seq0
      const chunks:Array<readonly EventLike[]>=[]
      let contiguous=true
      for(let more=0;;more++){
        if(more>=20)return undefined
        const added=await log.readEvents!(from,seen)
        if(!Array.isArray(added)||!isCurrentLog(id,log))return undefined
        if(!isContiguousSlice(added,from,seen)){contiguous=false;break}
        chunks.push(added)
        const nowSeq=log.seq
        if(!isSafeSeq(nowSeq)||nowSeq<seen){contiguous=false;break}
        if(nowSeq===seen)break
        from=seen
        seen=nowSeq
      }
      if(!isCurrentLog(id,log))return undefined
      if(contiguous){
        const curSeq=log.seq
        if(!isSafeSeq(curSeq)||curSeq<seen){
          forgetIfLog(id,log)
          return undefined
        }
        const unknownKinds=new Set<string>()
        const latest=scans.get(id)
        if(latest===existing&&latest.nextSeq===startFrom){
          for(const chunk of chunks)foldCatalog(chunk,latest.catalog)
          for(const chunk of chunks)foldMessages(id,chunk,latest,unknownKinds,latest.catalog)
          latest.nextSeq=seen
          publishCatalog(id,log,latest.catalog)
          return {keys:new Set(latest.keys),unknownKinds,contiguous:true,log,endSeq:seen}
        }
        if(latest&&latest.log===log&&latest.nextSeq>=startFrom&&latest.nextSeq<=seen){
          const tail:Array<readonly EventLike[]>=[]
          let offset=startFrom
          for(const chunk of chunks){
            const end=offset+chunk.length
            if(end>latest.nextSeq){
              const skip=Math.max(0,latest.nextSeq-offset)
              tail.push(skip===0?chunk:chunk.slice(skip))
            }
            offset=end
          }
          for(const chunk of tail)foldCatalog(chunk,latest.catalog)
          for(const chunk of tail)foldMessages(id,chunk,latest,unknownKinds,latest.catalog)
          latest.nextSeq=seen
          publishCatalog(id,log,latest.catalog)
          return {keys:new Set(latest.keys),unknownKinds,contiguous:true,log,endSeq:seen}
        }
        if(latest&&latest.log===log&&latest.nextSeq>seen){
          publishCatalog(id,log,latest.catalog)
          return {keys:new Set(latest.keys),unknownKinds,contiguous:true,log,endSeq:latest.nextSeq}
        }
      }
    }

    // 2. Full scan from seq 0: new log object, seq rollback, non-safe seq, or unprovable continuity.
    if(!isCurrentLog(id,log))return undefined
    const curExisting=scans.get(id)
    const rolledBack=curExisting!==undefined&&curExisting.log===log&&isSafeSeq(log.seq)&&log.seq<curExisting.nextSeq
    if(curExisting&&(curExisting.log!==log||rolledBack)){
      scans.delete(id)
    }
    const curCat=catalogs.get(id)
    if(curCat&&(curCat.log!==log||rolledBack))catalogs.delete(id)
    const rawStart=log.seq
    if(!isSafeSeq(rawStart)){
      const read=await log.readEvents!()
      if(!Array.isArray(read)||!isCurrentLog(id,log)||isSafeSeq(log.seq)||!isDenseArray(read))return undefined
      const temp={qTurn:[] as Array<QueuedSource|undefined>,qStep:[] as Array<QueuedSource|undefined>,keys:new Set<string>(),catalog:new Set<string>()}
      const unknownKinds=new Set<string>()
      foldCatalog(read,temp.catalog)
      foldMessages(id,read,temp,unknownKinds,temp.catalog)
      if(!isCurrentLog(id,log)||isSafeSeq(log.seq))return undefined
      if(scans.get(id)?.log===log)scans.delete(id)
      publishCatalog(id,log,temp.catalog)
      return {keys:temp.keys,unknownKinds,contiguous:false,log}
    }
    let seen:number=rawStart
    const read=await log.readEvents!(0,seen)
    if(!Array.isArray(read)||!isCurrentLog(id,log))return undefined
    let chunks:Array<readonly EventLike[]>=[read]
    if(!isContiguousSlice(read,0,seen)){
      if(read.length>seen&&isContiguousSlice(read,0,read.length)){
        seen=read.length
      }else{
        forgetIfLog(id,log)
        return undefined
      }
    }
    for(let more=0;;more++){
      if(!isCurrentLog(id,log))return undefined
      const nowSeq=log.seq
      if(nowSeq===seen)break
      if(more>=20)return undefined
      if(!isSafeSeq(nowSeq)||nowSeq<seen){
        forgetIfLog(id,log)
        return undefined
      }
      const from=seen
      seen=nowSeq
      const added=await log.readEvents!(from,seen)
      if(!Array.isArray(added)||!isCurrentLog(id,log))return undefined
      if(isContiguousSlice(added,from,seen)){
        chunks.push(added)
      }else if(isContiguousSlice(added,0,seen)){
        chunks=[added]
      }else{
        forgetIfLog(id,log)
        return undefined
      }
    }
    if(!isCurrentLog(id,log))return undefined
    const finalSeq=log.seq
    if(!isSafeSeq(finalSeq)||finalSeq!==seen){
      if(!isSafeSeq(finalSeq)||finalSeq<seen)forgetIfLog(id,log)
      return undefined
    }
    const fresh:LogScanState={
      log,
      nextSeq:seen,
      qTurn:[],
      qStep:[],
      keys:new Set<string>(),
      catalog:new Set<string>(),
    }
    const unknownKinds=new Set<string>()
    for(const chunk of chunks)foldCatalog(chunk,fresh.catalog)
    for(const chunk of chunks)foldMessages(id,chunk,fresh,unknownKinds,fresh.catalog)
    scans.set(id,fresh)
    publishCatalog(id,log,fresh.catalog)
    return {keys:new Set(fresh.keys),unknownKinds,contiguous:true,log,endSeq:seen}
  }
  return {
    // A disabled binding may return. Only DesktopHost shutdown removes the shared listener.
    close(){
      try{stopDisposed?.()}catch{/* the host may already be gone */}
      stopDisposed=undefined
    },
    async create({cwd,provider,model,like,signal}){
     try{
      const agents=ctx.get('agents') as unknown as {create(o:unknown):Promise<HandleLike>}
      const id=`t3-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`
      const made=await compose(like)
      // Resolving a preset can yield while the owner switches hosts.
      const {refusal}=directoryOf(like)
      if(refusal)throw Error(refusal)
      signal?.throwIfAborted()
      const handle=await agents.create({sessionId:id,signal,agentOptions:{provider,model},
        meta:{cwd,...(made?.agentPreset===undefined?{}:{agentPreset:made.agentPreset})},...(made===undefined?{}:{setup:made.setup})})
      const opened=String(handle.agent?.session?.id??id)
      handles.set(opened,handle)
      // Nobody sits at this session: what would ask for approval is refused, as DSH does for its own subagents.
      if(made!==undefined&&!signal?.aborted)try{await session(opened)?.append?.('approval/policy',{policy:'never',source:'delegation'})}catch{/* asks then; the owner can answer in DSH */}
      return opened
     }catch(error){
      // T3 is told only that it could not be opened; the reason goes to DSH's own log.
      ctx.logger?.warn?.(`harness-bridge: work session not opened: ${error instanceof Error?error.message:String(error)}`)
      throw error
     }
    },
    ownsCreation(id){
      const owner=handles.get(id)?.agent
      return owner!==undefined&&(ctx.get('agents') as unknown as {get(id:string):unknown}).get(id)===owner
    },
    note(text){ctx.logger?.warn?.(`harness-bridge: ${text}`)},
    decorate(opened,{title,like,cwd}){
      // Listed next to the owner's session and named in the background after permission is verified,
      // so workspace/title disk writes do not block dispatch or the first send.
      const task=new Promise<void>(resolve=>{
        setImmediate(()=>{
          const jobs:Promise<unknown>[]=[]
          try{
            // DSH lists a session only under its own folder: one in a folder T3 named goes there (found by path, or added).
            const reg=registry()
            const home=cwd===undefined?reg?.list?.().find(w=>w.sessionIds.some(s=>String(s)===like)):reg?.create?.(cwd)
            jobs.push(Promise.resolve(home).then(w=>w?.attachSession?.(opened)).catch(()=>{}))
          }catch{/* still usable; only the list placement is missing */}
          try{
            const s=session(opened),t=titles()
            if(s&&t?.rename)jobs.push(Promise.resolve(t.rename(s,title)).catch(()=>{}))
          }catch{/* untitled */}
          void Promise.all(jobs).finally(resolve)
        })
      }).finally(()=>{if(pendingDecorations.get(opened)===task)pendingDecorations.delete(opened)})
      pendingDecorations.set(opened,task)
    },
    pendingDecoration:id=>pendingDecorations.get(id),
    modeOf(id){
      const s=session(id)
      if(!s)return undefined
      try{
        const mode=(ctx.get('sandboxPolicy') as unknown as {resolve(r:{session:unknown}):{mode?:unknown}}).resolve({session:s}).mode
        return typeof mode==='string'?mode:undefined
      }catch{return undefined}
    },
    directoryOf,
    cwdOf:id=>directoryOf(id).cwd,
    titleOf(id){
      try{const v=titles()?.get?.(session(id))?.title;return typeof v==='string'?v:undefined}catch{return undefined}
    },
    live:id=>{
      try{return !!(ctx.get('agents') as unknown as {get(id:unknown):unknown}).get(id)}catch{return false}
    },
    logCursor:id=>{
      try{
        const agent=(ctx.get('agents') as unknown as {get(id:unknown):{session?:{seq?:unknown}}|undefined}).get(id)
        const log=agent?.session
        return log&&typeof log.seq==='number'&&Number.isSafeInteger(log.seq)&&log.seq>=0?{log,seq:log.seq}:undefined
      }catch{return undefined}
    },
    pendingInput:id=>{
      try{
        const agent=(ctx.get('agents') as unknown as {get(id:unknown):{inbox?:{nextTurn?:Array<{source?:{kind?:unknown;senderSessionId?:unknown}}>;nextStep?:Array<{source?:{kind?:unknown;senderSessionId?:unknown}}>}}|undefined}).get(id)
        const inbox=agent?.inbox
        return [...inbox?.nextTurn??[],...inbox?.nextStep??[]].some(m=>!isTrustedSystem(m,id))
      }catch{return true}
    },
    archived:id=>{
      try{return !!registry()?.archivedSessionIds?.some(s=>String(s)===id)}catch{return false}
    },
    /** Hide it from the list (DSH refuses while it runs), then unload it from memory if this run opened it. */
    async discardCreation(id){
      const handle=handles.get(id)
      try{await this.archive!(id)}
      catch(error){
        if(!(error instanceof Error&&error.message==='NOT_ARCHIVED')||!handle||handles.get(id)!==handle||!this.ownsCreation?.(id))throw error
        await handle.dispose()
        if(handles.get(id)===handle)handles.delete(id)
      }
    },
    async archive(id){
      const handle=handles.get(id)
      const pending=pendingDecorations.get(id)
      if(pending)await pending
      const reg=registry()
      // A missing registry cannot confirm an archive. Keep the handle available for a later sweep.
      if(!reg?.archiveSession)throw Error('NOT_ARCHIVED')
      await reg.archiveSession(id)
      if(reg.archivedSessionIds&&!reg.archivedSessionIds.some(s=>String(s)===id))throw Error('NOT_ARCHIVED')
      if(handles.get(id)!==handle)return
      await handle?.dispose()
      if(handles.get(id)===handle)handles.delete(id)
    },
    async reopen(id){
      await unarchive(id)
      await load(id)
    },
    load,
    unarchive,
    forget:forgetSession,
    async userMessageIds(id){
      try{
        const agent=getAgent(id)
        const log=agent?.session
        if(!log||typeof log.readEvents!=='function')return undefined
        // Reject unstable session wrappers whose identity cannot be verified across reads; never touch caches.
        if(getAgent(id)?.session!==log)return undefined
        let result:ScanResult|undefined
        const seq0=log.seq
        if(isSafeSeq(seq0)){
          const existing=inflightScans.get(id)
          if(existing&&existing.log===log&&existing.seq===seq0){
            result=await existing.promise
            if(!isCurrentLog(id,log))return undefined
            if(result===undefined){
              result=await scanLogOnce(id,log)
            }
          }else{
            const p=scanLogOnce(id,log)
            const entry={log,seq:seq0,promise:p}
            inflightScans.set(id,entry)
            try{result=await p}
            finally{if(inflightScans.get(id)===entry)inflightScans.delete(id)}
          }
        }else{
          result=await scanLogOnce(id,log)
        }
        // Unified strict verification for BOTH first reader and sharer before reading live inbox:
        // exact log identity and exact endSeq equality (catch up incrementally if log grew after scan resolved).
        let liveAgent=getAgent(id)
        for(let catchup=0;;catchup++){
          if(!result||result.log!==log)return undefined
          liveAgent=getAgent(id)
          if(liveAgent?.session!==log)return undefined
          if(result.endSeq===undefined){
            if(isSafeSeq(log.seq))return undefined
            break
          }
          const liveSeq=log.seq
          if(!isSafeSeq(liveSeq)||liveSeq<result.endSeq)return undefined
          if(liveSeq===result.endSeq)break
          if(catchup>=8)return undefined
          result=await scanLogOnce(id,log)
        }
        // Still in its inbox, not yet in its history: read live in the same synchronous tick as exact endSeq check.
        const inbox=liveAgent?.inbox??agent.inbox
        const out=new Set<string>(result.keys)
        const unknownKinds=new Set<string>(result.unknownKinds)
        for(const m of [...inbox?.nextTurn??[],...inbox?.nextStep??[]]){
          takeMessage(id,m,out,unknownKinds)
        }
        if(unknownKinds.size>0){
          try{ctx.logger?.warn?.(`harness-bridge: work session ${id} has non-bridge message source(s): ${[...unknownKinds].join(', ')}`)}catch{/* ignore logger failure */}
        }
        return [...out]
      }catch{return undefined}
    },
    async userMessages(id){
      try{
        const agent=(ctx.get('agents') as unknown as {get(id:unknown):{session?:{readEvents?:()=>Promise<Array<{type?:unknown}>>}}|undefined}).get(id)
        const events=await agent?.session?.readEvents?.()
        // Only messages a person (or the bridge, as the user) sent: DSH also logs its own injected
        // context (system reminders) as user/message, without a user source.
        return events?.filter(e=>{
          if(e.type!=='user/message')return false
          const x=e as {data?:{source?:{kind?:unknown}};source?:{kind?:unknown}}
          return (x.data?.source?.kind??x.source?.kind)==='user'
        }).length
      }catch{return undefined}
    },
    /** What DSH's own setSandboxMode does; the caller reads the mode back before using the session. */
    async setMode(id,mode){
      const s=session(id)
      if(typeof s?.append!=='function')throw Error('MODE_UNSETTABLE')
      await s.append('sandbox/mode',{mode})
    },
  }
}

export class Workers{
  private readonly records=new Map<string,WorkerRecord>()
  /** The mode the bridge itself last gave each work session. 0.2.25: journaled with it (`given_mode`), so after a restart
   * a mode the bridge set is still told from one the owner set. Unknown (a journal from before, or a failed write) is never
   * taken as the bridge's to overwrite. Cached here; read through givenOf(). */
  private readonly given=new Map<string,string>()
  private givenOf(sessionId:string):string|undefined{
    const hit=this.given.get(sessionId)
    if(hit!==undefined)return hit
    let stored:string|undefined
    try{stored=this.o.db.workerGiven?.(this.o.scope,sessionId)}catch{stored=undefined}
    if(stored!==undefined)this.given.set(sessionId,stored)
    return stored
  }
  private noWait<T>(run:()=>T):T{
    return typeof this.o.db.withoutBusyWait==='function'?this.o.db.withoutBusyWait(run):run()
  }
  private give(sessionId:string,mode:string){
    if(this.inactive)return
    this.given.set(sessionId,mode)
    try{
      this.noWait(()=>this.o.db.setWorkerGiven?.(this.o.scope,sessionId,mode))
      this.pendingMode.delete(sessionId)
    }catch(error){
      if(journalTransient(error)){
        this.pendingMode.set(sessionId,mode)
        this.scheduleMetaFlush()
      }
      /* kept for this run; unknown after a restart if never flushed */
    }
  }
  // Identity also catches a second use in the same clock tick.
  private readonly used=new Map<string,{at:number}>()
  /** Clean log cursors from the last panel read, so unchanged sessions need not re-read history every poll. */
  private readonly cleanLog=new Map<string,{log:object;seq:number}>()
  /** In-flight panel owner checks so overlapping panel reads on the same (log, seq) share one promise. */
  private readonly inflightOwner=new Map<string,{log:object;seq:number;promise:Promise<boolean|undefined>}>()
  /** Owner takeovers kept in memory after a journal write failure, retried on the next panel read or async flush. */
  private readonly unpersisted=new Set<string>()
  /** Deferred per-session metadata writes queued when SQLite is busy (latest value only per session). */
  private readonly pendingTouch=new Map<string,number>()
  private readonly pendingMode=new Map<string,string>()
  private readonly pendingState=new Map<string,WorkerState>()
  private metaRetry?:NodeJS.Timeout
  private metaRetryMs=25
  private closed=false
  /** Sessions currently inside open() before mode verification finishes: never narrowed or archived mid-open. */
  private readonly opening=new Set<string>()
  /** Active reservations (e.g. a concurrent follow-up submit/prepare) preventing cleanup/sweep from archiving this session. */
  private readonly reserved=new Map<string,number>()
  /** In-flight archive operations keyed by sessionId, serialized with prepare() and concurrent cleanup/sweep calls. */
  private readonly archiving=new Map<string,Promise<CleanupSkip|'archived'|undefined>>()
  private readonly committing=new Set<string>()
  private readonly now:()=>number
  constructor(private readonly o:{db:JobStore;scope:string;main:string;host:WorkerHost;agent:DesktopAgent;now?:()=>number;signal?:AbortSignal;syncPick?:(sessionId:string)=>void
    /** The owner lets T3 name folders, right now. */
    folders?:()=>boolean}){
    this.now=o.now??Date.now
    // After a restart: the sessions this grant opened, from the journal.
    // Last use is journaled (0.2.20): idle time goes on from where it was, not from creation.
    for(const r of o.db.workers(o.scope)){
      this.records.set(r.sessionId,r)
      if(r.state==='active'&&typeof r.lastUsedAt==='number')this.used.set(r.sessionId,{at:r.lastUsedAt})
    }
    this.trim()
  }
  get host(){return this.o.host}
  private get inactive(){return this.closed||this.o.signal?.aborted===true}
  /** Stop deferred metadata retries when the binding closes; make one last non-waiting attempt while still owner. */
  dispose(){
    if(this.closed)return
    this.closed=true
    clearTimeout(this.metaRetry);this.metaRetry=undefined
    this.flushDeferred(true)
    this.pendingTouch.clear()
    this.pendingMode.clear()
    this.pendingState.clear()
  }
  private scheduleMetaFlush(){
    if(this.inactive||this.metaRetry)return
    if(!this.pendingTouch.size&&!this.pendingMode.size&&!this.pendingState.size&&!this.unpersisted.size)return
    this.metaRetry=setTimeout(()=>{
      this.metaRetry=undefined
      this.flushDeferred()
    },this.metaRetryMs)
    this.metaRetry.unref?.()
    this.metaRetryMs=Math.min(1000,this.metaRetryMs*2)
  }
  private flushDeferred(final=false){
    if(this.inactive&&!final)return
    let busy=false
    const run=(fn:()=>void):'ok'|'busy'|'drop'=>{
      try{this.noWait(fn);return 'ok'}
      catch(error){
        if(error instanceof JobStoreError&&error.code==='closed'){
          this.pendingTouch.clear();this.pendingMode.clear();this.pendingState.clear()
          return 'drop'
        }
        if(journalTransient(error)){busy=true;return 'busy'}
        return 'drop'
      }
    }
    for(const id of [...this.unpersisted]){
      if(this.records.get(id)?.state!=='owner'){this.unpersisted.delete(id);continue}
      const res=run(()=>this.o.db.setWorkerState(this.o.scope,id,'owner'))
      if(res==='busy')break
      if(res==='ok')this.unpersisted.delete(id)
    }
    if(!busy){
      for(const [id,state] of [...this.pendingState]){
        if(this.records.get(id)?.state!==state){this.pendingState.delete(id);continue}
        const res=run(()=>this.o.db.setWorkerState(this.o.scope,id,state))
        if(res==='busy')break
        this.pendingState.delete(id)
        if(res==='ok'&&(state==='released'||state==='refused'))this.trim()
      }
    }
    if(!busy){
      for(const [id,mode] of [...this.pendingMode]){
        const cur=this.records.get(id)?.state
        if(cur==='owner'||cur==='refused'||this.given.get(id)!==mode){this.pendingMode.delete(id);continue}
        const res=run(()=>this.o.db.setWorkerGiven?.(this.o.scope,id,mode))
        if(res==='busy')break
        this.pendingMode.delete(id)
      }
    }
    if(!busy){
      for(const [id,at] of [...this.pendingTouch]){
        const cur=this.records.get(id)?.state
        if(cur==='released'||cur==='refused'||this.used.get(id)?.at!==at){this.pendingTouch.delete(id);continue}
        const res=run(()=>this.o.db.touchWorker(this.o.scope,id,at))
        if(res==='busy')break
        this.pendingTouch.delete(id)
      }
    }
    if(!this.pendingTouch.size&&!this.pendingMode.size&&!this.pendingState.size&&!this.unpersisted.size){
      clearTimeout(this.metaRetry);this.metaRetry=undefined;this.metaRetryMs=25
    }else if(busy&&!final&&!this.closed){
      this.scheduleMetaFlush()
    }
  }
  /** Hold a session against cleanup/sweep while a follow-up submit prepares and queues into Runner. */
  reserve(sessionId:string):()=>void{
    this.reserved.set(sessionId,(this.reserved.get(sessionId)??0)+1)
    let released=false
    return ()=>{
      if(released)return
      released=true
      const left=(this.reserved.get(sessionId)??1)-1
      if(left<=0)this.reserved.delete(sessionId)
      else this.reserved.set(sessionId,left)
    }
  }
  private isReserved(sessionId:string){return (this.reserved.get(sessionId)??0)>0}
  private find(sessionId:string):WorkerRecord|undefined{
    const hit=this.records.get(sessionId)
    if(hit)return hit
    const stored=this.o.db.worker?.(this.o.scope,sessionId)
    return stored?{sessionId:stored.sessionId,createdAt:stored.createdAt,state:stored.state,title:stored.title,...(stored.cwd===undefined?{}:{cwd:stored.cwd})}:undefined
  }
  private evictable(id:string,r:WorkerRecord):boolean{
    if(hasDelegated(id)||this.unpersisted.has(id)||this.pendingState.has(id)||this.pendingMode.has(id)||this.pendingTouch.has(id))return false
    return r.state==='released'||r.state==='refused'||(r.state==='owner'&&this.o.host.archived?.(id)===true)
  }
  /** Keep closed (released/refused/archived-owner) records in memory bounded; older records stay durable in SQLite.
   * Never evict sessions with delegated subagents or journal updates still to flush. */
  private trim(){
    let closed=0
    for(const [id,r] of this.records)if(this.evictable(id,r))closed++
    if(closed<=WORKER_CACHE_MAX)return
    for(const [id,r] of this.records){
      if(closed<=WORKER_CACHE_MAX)break
      if(this.evictable(id,r)){
        this.records.delete(id)
        this.given.delete(id)
        this.used.delete(id)
        this.cleanLog.delete(id)
        this.inflightOwner.delete(id)
        this.coldFailures.delete(id)
        this.o.host.forget?.(id)
        closed--
      }
    }
  }
  state(sessionId:string){return this.find(sessionId)?.state}
  /** Opened by this grant: its jobs are visible to it. */
  known(sessionId:string){return this.find(sessionId)!==undefined}
  /** Still the bridge's to send to: opened here and not taken over by the owner. */
  owns(sessionId:string){const s=this.state(sessionId);return s==='active'||s==='released'}
  list(){return [...this.records.values()]}
  /** Works in a folder T3 named, not in the owner's session's: only while the owner's folder switch is on. */
  folderOf(sessionId:string){return this.find(sessionId)?.cwd}
  private folderRefusal(sessionId:string){return this.folderOf(sessionId)!==undefined&&!this.o.folders?.()?'FOLDERS_OFF':undefined}
  private directory(id:string):WorkerDirectory{
    return this.o.host.directoryOf?.(id)??{cwd:this.o.host.cwdOf(id)}
  }
  private wantedMode(named:string|undefined){
    const mode=this.o.host.modeOf(this.o.main)
    return named!==undefined&&mode==='danger-full-access'?'workspace-write':mode
  }
  /** A named folder replaces the local path, never the owner's execution host. */
  private wanted(named:string|undefined){
    const mode=this.wantedMode(named),{cwd,refusal}=this.directory(this.o.main)
    return {mode,cwd:named??cwd,refusal}
  }
  private mark(sessionId:string,state:WorkerState){
    if(this.inactive)return
    let r=this.records.get(sessionId)
    if(!r){
      r=this.find(sessionId)
      if(!r)return
      this.records.set(sessionId,r)
    }
    if(r.state===state&&!(state==='owner'&&this.unpersisted.has(sessionId))&&this.pendingState.get(sessionId)!==state)return
    const previous=r.state
    r.state=state
    this.coldFailures.delete(sessionId)
    if(state==='owner'||state==='refused'){
      this.given.delete(sessionId)
      this.pendingMode.delete(sessionId)
      this.pendingTouch.delete(sessionId)
    }
    if(state==='released')this.pendingTouch.delete(sessionId)
    if(state==='owner'||state==='released'||state==='refused'){
      this.used.delete(sessionId)
      this.o.host.forget?.(sessionId)
    }
    this.cleanLog.delete(sessionId)
    this.inflightOwner.delete(sessionId)
    try{
      this.noWait(()=>this.o.db.setWorkerState(this.o.scope,sessionId,state))
      if(state==='owner')this.unpersisted.delete(sessionId)
      this.pendingState.delete(sessionId)
    }catch(error){
      if(state==='owner'){
        this.unpersisted.add(sessionId)
        this.pendingState.delete(sessionId)
        if(journalTransient(error)){
          this.scheduleMetaFlush()
          return
        }
        throw error
      }
      if(journalTransient(error)){
        this.pendingState.set(sessionId,state)
        this.scheduleMetaFlush()
        return
      }
      if(state==='released')r.state=previous
      throw error
    }
    if(state==='released'||state==='refused'||state==='owner')this.trim()
  }
  /** Called at dispatch of a `"new"` job. When nothing was sent, throws WORKER_UNAVAILABLE, SMART_FLASH_OUTDATED, or why its folder was refused. */
  async open(text:string,named?:string,signal?:AbortSignal):Promise<string>{
    const {host,agent,main}=this.o
    const withdrawn=()=>signal?.aborted||this.inactive
    if(withdrawn())throw Error('WORKER_UNAVAILABLE')
    const selection=agent.inspect(main)
    if(named!==undefined&&!this.o.folders?.())throw Error('FOLDERS_OFF')
    const folder=named===undefined?undefined:workFolder(named)
    const {mode,cwd,refusal}=this.wanted(folder)
    if(refusal)throw Error(refusal)
    // The owner's permission must be read exactly, or nothing is opened.
    if(!selection.available&&selection.reason!=='busy'||!selection.provider||!selection.model||!mode||!cwd)throw Error(outdated(selection)??'WORKER_UNAVAILABLE')

    const title=workerTitle(text,folder)
    let id:string
    const combined=signal&&this.o.signal?AbortSignal.any([signal,this.o.signal]):signal??this.o.signal
    try{id=await host.create({cwd,provider:selection.provider,model:selection.model,title,like:main,signal:combined})}
    catch(error){throw Error(error instanceof Error&&error.message===REMOTE_EXEC_HOST_UNSUPPORTED?REMOTE_EXEC_HOST_UNSUPPORTED:'WORKER_UNAVAILABLE')}
    if(id===main||this.records.has(id))throw Error('WORKER_UNAVAILABLE')
    const record:WorkerRecord={sessionId:id,createdAt:this.now(),state:'active',title,...(folder===undefined?{}:{cwd:folder})}
    let registered=false
    this.opening.add(id)
    try{
      if(withdrawn())throw Error('WORKER_UNAVAILABLE')
      // Visible as opening to concurrent cleanup, but not inheritable by another binding while setMode waits.
      this.records.set(id,record)
      try{if(host.modeOf(id)!==mode)await host.setMode(id,mode)}catch{/* checked below */}
      if(withdrawn()||record.state!=='active')throw Error('WORKER_UNAVAILABLE')
      this.noWait(()=>this.o.db.addWorker(this.o.scope,id,record.createdAt,record.title??undefined,folder))
      registered=true
      if(withdrawn())throw Error('WORKER_UNAVAILABLE')
      // Never higher than the owner's session at this moment: what it is wanted to be, read back on both sides.
      const now=agent.inspect(id),still=this.wanted(folder),opened=this.directory(id)
      const blocked=still.refusal??opened.refusal
      if(blocked||host.modeOf(id)!==mode||still.mode!==mode||opened.cwd!==cwd||still.cwd!==cwd||!now.available){
        host.note?.(`work session refused: permission ${host.modeOf(id)} for ${mode}, same folder ${opened.cwd===cwd}, ready ${now.available} ${now.reason??''}`)
        this.mark(id,'refused')
        throw Error(blocked??outdated(now)??'WORKER_UNAVAILABLE')
      }
      this.used.set(id,{at:this.now()})
      this.give(id,mode)
      try{this.o.syncPick?.(id)}catch{/* Smart Flash may be absent or older; run() retries */}
      if(withdrawn())throw Error('WORKER_UNAVAILABLE')
      try{host.decorate?.(id,{title,like:main,...(folder===undefined?{}:{cwd:folder})})}catch{/* cosmetic only */}
      this.opening.delete(id)
      return id
    }catch(error){
      if(!registered)this.records.delete(id)
      this.opening.delete(id)
      // This id was never handed to Runner. Recovery uses the creating host, never a replacement journal.
      if(record.state!=='owner')await this.archiveTracked(id,registered&&record.state==='active'&&!this.inactive?'empty':'created')
      throw error
    }
  }
  usable(sessionId:string){return this.owns(sessionId)}
  /** The owner spoke in it (OWNER_JOINED): it is the owner's from now on. */
  takenOver(sessionId:string){this.mark(sessionId,'owner')}
  /** The last look at the start gate, synchronous: undefined to start the turn, else the refusal code.
   * Same permission as the owner's session (not narrower: someone narrowed it), same directory, loaded,
   * not archived, nothing from the owner waiting in its inbox. */
  ready(sessionId:string):string|undefined{
    const host=this.o.host
    if(this.state(sessionId)==='owner')return 'OWNER_JOINED'
    if(!this.owns(sessionId))return 'WORKER_UNAVAILABLE'
    const off=this.folderRefusal(sessionId)
    if(off)return off
    if(host.live&&!host.live(sessionId)||host.archived?.(sessionId))return 'WORKER_UNAVAILABLE'
    if(host.pendingInput?.(sessionId)){this.takenOver(sessionId);return 'OWNER_JOINED'}
    const {mode,cwd,refusal}=this.wanted(this.folderOf(sessionId)),current=host.modeOf(sessionId)
    const worker=this.directory(sessionId)
    if(refusal||worker.refusal)return refusal??worker.refusal
    const owner=rankOf(mode),own=rankOf(current)
    if(owner===undefined||own===undefined)return 'WORKER_UNAVAILABLE'
    // Not the same as the owner's session: the bridge's own mode (the owner's session changed since) waits; any other
    // (set by the owner, or unknown) makes it theirs. Same rule in narrow() and checkMode().
    if(own!==owner){
      if(this.givenOf(sessionId)!==current||current==='danger-full-access'){this.takenOver(sessionId);return 'OWNER_JOINED'}
      return 'WORKER_UNAVAILABLE'
    }
    if(cwd===undefined||worker.cwd!==cwd)return 'WORKER_UNAVAILABLE'
    return undefined
  }
  /** Before every step (and the dispatch after a line wait) of a running work-session turn: the owner's
   * session is read right now; if it is stricter, the turn stops at this step. */
  stepGuard(sessionId:string):string|undefined{
    return this.folderRefusal(sessionId)??this.o.host.directoryOf?.(this.o.main).refusal
      ??this.o.host.directoryOf?.(sessionId).refusal??(this.notWider(sessionId)?undefined:'WORKER_UNAVAILABLE')
  }
  /** Checked before every send: the work session is no wider than the owner's session right now. */
  notWider(sessionId:string){
    const owner=rankOf(this.wantedMode(this.folderOf(sessionId))),own=rankOf(this.o.host.modeOf(sessionId))
    return owner!==undefined&&own!==undefined&&own<=owner
  }
  /** The owner's session was narrowed: narrow every loaded work session that is now wider. The bridge
   * never widens one, and never overwrites a work session the owner widened themselves (marks OWNER_JOINED).
   * Returns the sessions that could not be narrowed (their running work must stop). */
  async narrow(narrowed?:(sessionId:string)=>void,watched?:ReadonlySet<string>):Promise<string[]>{
    const host=this.o.host
    const stuck:string[]=[]
    if(this.inactive)return stuck
    // A restored child may belong to a released root already evicted from the local cache.
    if(watched)for(const id of watched){
      if(this.records.has(id))continue
      const stored=this.find(id)
      if(stored?.state==='released')this.records.set(id,stored)
    }
    for(const r of this.records.values()){
      if(this.inactive)return []
      if(r.state==='owner'||r.state==='refused'||this.opening.has(r.sessionId))continue
      if(r.state==='released'&&watched&&!watched.has(r.sessionId))continue
      const mode=this.wantedMode(r.cwd),owner=rankOf(mode)
      if(mode===undefined||owner===undefined)return stuck
      const current=host.modeOf(r.sessionId),own=rankOf(current)
      if(own===undefined||own<=owner)continue
      // Not the mode the bridge gave it (the owner widened it, or nobody can tell any more): theirs, never overwritten.
      if(this.givenOf(r.sessionId)!==current||current==='danger-full-access'){
        try{narrowed?.(r.sessionId)}catch{/* best effort */}
        this.takenOver(r.sessionId)
        stuck.push(r.sessionId)
        continue
      }
      // 0.2.21: told first. A subagent of a running turn there keeps the wider permission it started with.
      try{narrowed?.(r.sessionId)}catch{/* the caller's stop is best effort; the session is narrowed anyway */}
      try{await host.setMode(r.sessionId,mode)}catch{/* read back below */}
      if(this.inactive)return []
      if(!this.owns(r.sessionId))continue
      // A child may also have started on this very root before the mode change took effect.
      if(narrowed&&hasDelegated(r.sessionId))try{narrowed(r.sessionId)}catch{/* already stopping */}
      if(host.modeOf(r.sessionId)===mode)this.give(r.sessionId,mode)
      else stuck.push(r.sessionId)
    }
    return stuck
  }
  /** Before T3 continues in it: loaded (reopened by its id if let go), not taken over by the owner,
   * and no more permissive than the owner's session. `bridgeSent`: user messages the bridge put there,
   * used only by a host that cannot name messages (test doubles); DSH's host is matched by identity. */
  async prepare(sessionId:string,bridgeSent=0){
    const unreserve=this.reserve(sessionId)
    try{
      const guard=()=>{
        if(this.inactive||this.opening.has(sessionId))throw Error('WORKER_UNAVAILABLE')
        if(this.state(sessionId)==='owner')throw Error('OWNER_JOINED')
        if(!this.owns(sessionId))throw Error('WORKER_UNAVAILABLE')
        const off=this.folderRefusal(sessionId)
        if(off)throw Error(off)
      }
      guard()
      const inflight=this.archiving.get(sessionId)
      // A reservation wins against a pending history check. Only wait once the host has started archiving.
      if(inflight&&this.committing.has(sessionId))await inflight
      guard()
      const host=this.o.host
      const gone=()=>host.live!==undefined&&!host.live(sessionId)
      if(host.load){
        // 0.2.21: loaded to read it, and checked, before anything is unarchived: refusing a session the
        // owner took over and archived leaves it archived.
        if(gone()){
          try{await host.load(sessionId)}catch{throw Error('WORKER_UNAVAILABLE')}
          if(gone())throw Error('WORKER_UNAVAILABLE')
        }
        guard()
        await this.ownerCheck(sessionId,bridgeSent)
        guard()
        // Every other refusal (a permission the owner lowered/widened, another directory) also comes before unarchiving.
        await this.checkMode(sessionId)
        guard()
        // The owner may have spoken while its history was being read: looked at again, synchronously, last.
        if(host.pendingInput?.(sessionId)){this.takenOver(sessionId);throw Error('OWNER_JOINED')}
        if(host.archived?.(sessionId)){
          // A turn already runs in it, and T3 has none in an archived session: the owner spoke while it was being read.
          // Their line is in its log by now. Either way it stays archived.
          if(this.o.agent.inspect(sessionId).busy){
            await this.ownerCheck(sessionId,bridgeSent)
            throw Error('SESSION_BUSY')
          }
          try{await (host.unarchive?host.unarchive(sessionId):host.reopen?.(sessionId))}catch{throw Error('WORKER_UNAVAILABLE')}
          if(gone()||host.archived?.(sessionId))throw Error('WORKER_UNAVAILABLE')
          guard()
          // 0.2.25: owner may have spoken or changed mode while `unarchive()` awaited: re-verify before handing over.
          await this.ownerCheck(sessionId,bridgeSent)
          guard()
          await this.checkMode(sessionId)
          guard()
          if(host.pendingInput?.(sessionId)){this.takenOver(sessionId);throw Error('OWNER_JOINED')}
        }
        try{this.o.syncPick?.(sessionId)}catch{/* Smart Flash may be absent or older; run() retries */}
        this.touch(sessionId)
        return
      }else{
        if(gone()||host.archived?.(sessionId)){
          try{await host.reopen?.(sessionId)}catch{throw Error('WORKER_UNAVAILABLE')}
          if(gone()||host.archived?.(sessionId))throw Error('WORKER_UNAVAILABLE')
        }
        guard()
        await this.ownerCheck(sessionId,bridgeSent)
        guard()
      }
      await this.checkMode(sessionId)
      guard()
      if(host.pendingInput?.(sessionId)){this.takenOver(sessionId);throw Error('OWNER_JOINED')}
      try{this.o.syncPick?.(sessionId)}catch{/* Smart Flash may be absent or older; run() retries */}
      this.touch(sessionId)
    }finally{
      unreserve()
    }
  }
  /** No more permissive than the owner's session (lowered to it if wider because main narrowed), same directory. */
  private async checkMode(sessionId:string){
    const host=this.o.host
    // The bridge only ever lowers a work session's permission (round 11).
    const {mode,cwd,refusal}=this.wanted(this.folderOf(sessionId)),current=host.modeOf(sessionId)
    if(refusal)throw Error(refusal)
    const owner=rankOf(mode),own=rankOf(current)
    if(mode===undefined||owner===undefined||own===undefined)throw Error('WORKER_UNAVAILABLE')
    const given=this.givenOf(sessionId)
    if(own<owner){
      // Narrower than the owner's session. Not the mode the bridge gave it (or unknown): the owner set it, so the
      // session is theirs now. The bridge's own: the owner's session was widened.
      if(given!==current){this.takenOver(sessionId);throw Error('OWNER_JOINED')}
      throw Error('WORKER_UNAVAILABLE')
    }
    if(own>owner){
      // Wider than the owner's session. Not the mode the bridge gave it (or unknown, or danger-full-access, which the
      // bridge never gives): the owner widened this work session themselves -> OWNER_JOINED, never overwrite their mode.
      if(given!==current||current==='danger-full-access'){
        this.takenOver(sessionId)
        throw Error('OWNER_JOINED')
      }
      try{await host.setMode(sessionId,mode)}catch{/* read back below */}
      if(host.modeOf(sessionId)!==mode)throw Error('WORKER_UNAVAILABLE')
      this.give(sessionId,mode)
    }else if(given===undefined&&current!==undefined&&current!=='danger-full-access'){
      // Same as the owner's session and no record of what the bridge gave it (a journal from before 0.2.25): taken as
      // the bridge's from here on. A recorded mode stays: an equal one the owner set later is still theirs.
      this.give(sessionId,current)
    }
    const worker=this.directory(sessionId)
    if(worker.refusal)throw Error(worker.refusal)
    if(cwd===undefined||worker.cwd!==cwd)throw Error('WORKER_UNAVAILABLE')
  }
  /** 0.2.21 (T2-2): the takeover check alone, on a loaded session, before anything waits on it being busy. */
  async checkOwner(sessionId:string,bridgeSent=0){
    if(this.inactive)throw Error('WORKER_UNAVAILABLE')
    const host=this.o.host
    if(host.live!==undefined&&!host.live(sessionId))return
    if(host.pendingInput?.(sessionId)){
      // Its history read first: that is where it names its own subagents (right after a restart the inbox alone cannot).
      try{await host.userMessageIds?.(sessionId)}catch{/* judged by the inbox below either way */}
      if(host.pendingInput(sessionId)){this.takenOver(sessionId);throw Error('OWNER_JOINED')}
    }
    await this.ownerCheck(sessionId,bridgeSent)
  }
  /** Throws OWNER_JOINED (and marks it the owner's) when anyone but the bridge said something there. */
  private async ownerCheck(sessionId:string,bridgeSent:number){
    const host=this.o.host
    if(host.userMessageIds){
      // 0.2.21, by identity, not by count: every message the bridge handed to DSH was journaled by its id
      // first. A user message (in the history or still in the inbox) that is not one of them is the owner's.
      // Unreadable, or a message without an id: the owner's too. Lines a 0.2.19/0.2.20 bridge sent were never
      // journaled by id, so such a session reads as taken over: T3 opens a new one, nothing is sent here.
      // Unreadable: read again briefly (a session just loaded may fail once). Still unreadable: this job is
      // refused as the owner's, but the session is not marked theirs for good on a read failure alone.
      let ids:string[]|undefined
      for(let attempt=0;attempt<3&&ids===undefined;attempt++){
        if(attempt)await new Promise(r=>setTimeout(r,50*attempt))
        if(this.inactive)throw Error('WORKER_UNAVAILABLE')
        try{ids=await host.userMessageIds(sessionId)}catch{ids=undefined}
      }
      if(this.inactive)throw Error('WORKER_UNAVAILABLE')
      if(ids===undefined)throw Error('OWNER_JOINED')
      if(ids.length===0)return
      const mine=this.o.db.bridgeMessages(this.o.scope,sessionId) // a journal that cannot be read throws: nothing is sent
      if(ids.some(id=>!mine.has(id))){this.takenOver(sessionId);throw Error('OWNER_JOINED')}
      return
    }
    // A host that cannot name messages (test doubles; DSH's own always can): counted as in 0.2.20.
    const said=host.userMessages?await host.userMessages(sessionId):undefined
    if(said===undefined)throw Error('WORKER_UNAVAILABLE')
    if(said>bridgeSent){this.takenOver(sessionId);throw Error('OWNER_JOINED')}
  }
  /** Whether anyone but the bridge said something there; undefined when it cannot be read (not loaded). */
  private async ownerSpoke(sessionId:string,bridgeSent:number):Promise<boolean|undefined>{
    const host=this.o.host
    if(host.userMessageIds){
      const ids=await host.userMessageIds(sessionId).catch(()=>undefined)
      if(this.inactive||ids===undefined)return undefined
      if(ids.length===0)return false
      const mine=this.o.db.bridgeMessages(this.o.scope,sessionId)
      return ids.some(id=>!mine.has(id))
    }
    const said=await host.userMessages?.(sessionId)
    return said===undefined?undefined:said>bridgeSent
  }
  /** User messages there, anyone's; undefined when unreadable. */
  private async spoken(sessionId:string):Promise<number|undefined>{
    const host=this.o.host
    if(host.userMessageIds)return (await host.userMessageIds(sessionId).catch(()=>undefined))?.length
    return host.userMessages?.(sessionId)
  }
  touch(sessionId:string){
    if(this.inactive||this.records.get(sessionId)?.state==='owner')return
    const at=this.now()
    this.coldFailures.delete(sessionId)
    this.used.set(sessionId,{at})
    try{
      this.noWait(()=>this.o.db.touchWorker(this.o.scope,sessionId,at))
      this.pendingTouch.delete(sessionId)
    }catch(error){
      if(journalTransient(error)){
        this.pendingTouch.set(sessionId,at)
        this.scheduleMetaFlush()
      }
      /* kept in memory; a restart falls back to creation if never flushed */
    }
    if(this.state(sessionId)==='released')this.mark(sessionId,'active')
  }
  /** A session this grant opened that never got a message (its job was cancelled while opening):
   * archived and released now instead of an empty session on the list. Anything said in it keeps it. */
  async releaseUnused(sessionId:string,busy?:(id:string)=>'queued'|'review'|undefined){
    if(this.records.get(sessionId)?.state==='active')await this.archiveTracked(sessionId,'empty',busy)
  }
  /** Best-effort durable persist of `'owner'` for panel reads: never stalls on SQLite busy_timeout or throws. */
  private tryMarkOwner(sessionId:string){
    if(this.inactive)return
    try{this.takenOver(sessionId)}catch{/* keep panel open; unpersisted retries on next read */}
  }
  /** Panel read check: mark loaded work sessions where the owner already spoke, reusing ownerSpoke/pendingInput,
   * never loading unloaded sessions, never slowing repeated reads, and never failing if the journal cannot write. */
  async refreshOwners(options:{sessionId?:string;isRunning?:(sessionId:string)=>boolean}={}):Promise<void>{
    if(this.inactive)return
    const host=this.o.host
    const targets:string[]=[]
    if(options.sessionId!==undefined){
      if(this.unpersisted.has(options.sessionId))this.tryMarkOwner(options.sessionId)
      if(this.owns(options.sessionId))targets.push(options.sessionId)
    }else{
      for(const id of [...this.unpersisted])this.tryMarkOwner(id)
      for(const r of this.records.values())if(r.state==='active')targets.push(r.sessionId)
    }
    if(targets.length===0||(!host.userMessageIds&&!host.userMessages&&!host.pendingInput))return
    const check=async(sid:string)=>{
      if(this.opening.has(sid))return
      if(host.live!==undefined&&!host.live(sid))return
      const runningBefore=options.isRunning?.(sid)===true
      const cursor=host.logCursor?.(sid)
      let pending=false
      if(host.pendingInput){
        try{pending=host.pendingInput(sid)}catch{pending=true}
      }
      if(cursor!==undefined&&!pending){
        const seen=this.cleanLog.get(sid)
        if(cursor.seq===0){
          if(seen&&(seen.log!==cursor.log||seen.seq>0))this.cleanLog.delete(sid)
          return
        }
        if(seen&&seen.log===cursor.log&&seen.seq===cursor.seq)return
        if(seen&&(seen.log!==cursor.log||cursor.seq<seen.seq))this.cleanLog.delete(sid)
      }
      let spoke:boolean|undefined
      if(host.userMessageIds||(!runningBefore&&host.userMessages)){
        const shareKey=cursor!==undefined&&!pending?cursor:undefined
        const existing=shareKey?this.inflightOwner.get(sid):undefined
        if(existing&&shareKey&&existing.log===shareKey.log&&existing.seq===shareKey.seq){
          spoke=await existing.promise
        }else{
          const run=(async():Promise<boolean|undefined>=>{
            try{
              const sent=host.userMessageIds?0:(typeof this.o.db.withoutBusyWait==='function'
                ?this.o.db.withoutBusyWait(()=>this.o.db.countSent(this.o.scope,sid))
                :this.o.db.countSent(this.o.scope,sid))
              return await this.ownerSpoke(sid,sent)
            }catch{return undefined}
          })()
          if(shareKey){
            const entry={log:shareKey.log,seq:shareKey.seq,promise:run}
            this.inflightOwner.set(sid,entry)
            void run.finally(()=>{if(this.inflightOwner.get(sid)===entry)this.inflightOwner.delete(sid)})
          }
          spoke=await run
        }
      }
      if(this.inactive)return
      const runningNow=options.isRunning?.(sid)===true
      if(spoke===undefined&&!host.userMessageIds&&!host.userMessages&&!runningBefore&&!runningNow&&pending)spoke=true
      if(spoke===false&&!runningBefore&&!runningNow&&host.pendingInput){
        try{if(host.pendingInput(sid))spoke=true}catch{/* do not mark owner on read error */}
      }
      if(spoke===true){
        this.tryMarkOwner(sid)
      }else if(spoke===false&&cursor!==undefined){
        const after=host.logCursor?.(sid)
        let pendingAfter=false
        if(host.pendingInput){
          try{pendingAfter=host.pendingInput(sid)}catch{pendingAfter=true}
        }
        if(after&&after.log===cursor.log&&after.seq===cursor.seq&&!pendingAfter)this.cleanLog.set(sid,cursor)
      }
    }
    await Promise.allSettled(targets.map(check))
  }
  /** One check and archive per session. Only the caller that started it can count a success.
   * 'created' is an unpublished or refused handle: never read or write a successor's journal for it. */
  private archiveTracked(id:string,reason:'created'|'empty'|'idle'|'manual',
    busy?:(sid:string)=>'running'|'queued'|'review'|undefined,bridgeSent?:(sid:string)=>number){
    const inflight=this.archiving.get(id)
    if(inflight)return inflight.then(()=>undefined)
    const {host,agent,db,scope}=this.o
    const use=this.used.get(id),record=this.records.get(id)
    const held=():CleanupSkip|undefined=>{
      if(id===this.o.main||this.opening.has(id)||hasDelegated(id))return 'running'
      if(this.isReserved(id))return 'queued'
      if(record?.state==='owner')return 'owner'
      if(reason==='created'||(reason==='empty'&&this.inactive)){
        // A revoked grant may only reclaim its own unused creation. Never consult a successor's journal.
        if(reason==='empty'&&(record?.state!=='active'||this.used.get(id)!==use))return 'running'
        if(host.ownsCreation&&!host.ownsCreation(id))return 'failed'
      }else{
        if(this.inactive)return 'failed'
        if(record?.state!=='active'||record!==this.records.get(id))return 'already'
        if(this.used.get(id)!==use||reason==='idle'&&this.now()-(use?.at??record.createdAt)<WORKER_IDLE_MS)return 'running'
        return busy?.(id)
      }
    }
    const check=async():Promise<CleanupSkip|'archived'|undefined>=>{
      const initial=held()
      if(initial)return initial
      // Do not let a delayed title or folder attachment separate the ownership check from archiveSession.
      const pending=host.pendingDecoration?.(id)
      if(pending){
        await pending
        const afterDecoration=held()
        if(afterDecoration)return afterDecoration
      }
      const empty=reason==='empty'||reason==='created'
      if(!empty&&host.archived?.(id)){
        this.mark(id,'released')
        this.used.delete(id)
        return 'already'
      }
      if(!host.archive)return 'failed'
      const away=host.live?.(id)===false
      if(away&&!empty&&host.load){
        try{await host.load(id)}catch{return 'failed'}
        const afterLoad=held()
        if(afterLoad)return afterLoad
      }
      let cursor=host.logCursor?.(id)
      if(empty){
        if(await this.spoken(id)!==0)return
      }else{
        const sent=host.userMessageIds?0:bridgeSent?bridgeSent(id):db.countSent(scope,id)
        let spoke=await this.ownerSpoke(id,sent)
        if(spoke===undefined&&reason==='manual'&&!away&&host.load){
          if(this.inactive)return 'failed'
          await host.load(id)
          const afterLoad=held()
          if(afterLoad)return afterLoad
          cursor=host.logCursor?.(id)
          spoke=await this.ownerSpoke(id,sent)
        }
        if(spoke===undefined)return 'failed'
        if(spoke){this.tryMarkOwner(id);return 'owner'}
      }
      // A follow-up can finish during the history read. Check its last use as well as current occupancy.
      const now=held()
      if(now)return now
      if(host.pendingInput?.(id)){
        if(reason!=='created')this.tryMarkOwner(id)
        return 'owner'
      }
      if(cursor){
        const after=host.logCursor?.(id)
        if(after?.log!==cursor.log||after.seq!==cursor.seq)return 'running'
      }
      if(agent.inspect(id).busy)return 'running'
      this.committing.add(id)
      if(reason==='created'&&host.discardCreation)await host.discardCreation(id)
      else await host.archive(id)
      if(host.archived&&!host.archived(id))return 'failed'
      if(reason!=='created'&&!this.inactive&&record?.state==='active'&&this.used.get(id)===use){
        this.mark(id,'released')
        this.used.delete(id)
      }
      return 'archived'
    }
    const task=Promise.resolve().then(check).catch(()=>'failed' as const).finally(()=>{
      this.committing.delete(id)
      this.archiving.delete(id)
    })
    this.archiving.set(id,task)
    return task
  }
  /** Owner's「清理已完成的 T3 会话」. Never delete a session or count a second cleanup of the same archive. */
  async cleanup(busy:(sessionId:string)=>'running'|'queued'|'review'|undefined,bridgeSent:(sessionId:string)=>number):Promise<CleanupReport>{
    const report:CleanupReport={archived:0,skipped:{running:0,queued:0,review:0,owner:0,already:0,failed:0}}
    for(const r of [...this.records.values()]){
      if(this.inactive)break
      if(r.state==='released'||r.state==='refused')continue
      if(r.state==='owner'){if(this.unpersisted.has(r.sessionId))this.tryMarkOwner(r.sessionId);report.skipped.owner++;continue}
      let result=await this.archiveTracked(r.sessionId,'manual',busy,bridgeSent)
      if(result===undefined&&!this.inactive){
        const after=this.state(r.sessionId)
        if(after==='owner')result='owner'
        else if(after==='active')result=await this.archiveTracked(r.sessionId,'manual',busy,bridgeSent)
      }
      if(result==='archived')report.archived++
      else if(result)report.skipped[result]++
    }
    return report
  }
  /** 30 minutes with no follow-up: archive it in DSH (off the list) and unload it. Never deleted;
   * T3 naming it again unarchives and reopens it. Taken-over, refused and busy sessions are left alone. */
  /** @param inUse - may answer from one snapshot. @param fresh - asked again after the history was read. */
  sweep(inUse:(sessionId:string)=>boolean,fresh:(sessionId:string)=>boolean=inUse):Promise<void>{
    const now=this.now(),looks:Promise<unknown>[]=[],cold:string[]=[],host=this.o.host
    for(const id of this.records.keys()){
      if(!this.idle(id,inUse,now)||now<(this.coldFailures.get(id)?.until??0))continue
      if(host.live?.(id)===false||this.coldFailures.has(id)){
        if(!this.coldSweep&&host.load)cold.push(id)
      }else looks.push(this.archiveTracked(id,'idle',sid=>fresh(sid)?'running':undefined))
    }
    if(this.coldSweep){
      looks.push(this.coldSweep)
    }else if(cold.length){
      const task=this.sweepCold(cold,fresh).finally(()=>{if(this.coldSweep===task)this.coldSweep=undefined})
      this.coldSweep=task
      looks.push(task)
    }
    return Promise.allSettled(looks).then(()=>{})
  }
  private coldSweep:Promise<void>|undefined
  private idle(id:string,inUse:(id:string)=>boolean,now=this.now()){
    const r=this.records.get(id)
    return !this.inactive&&r?.state==='active'&&now-(this.used.get(id)?.at??r.createdAt)>=WORKER_IDLE_MS
      &&!this.opening.has(id)&&!this.isReserved(id)&&!this.archiving.has(id)&&!hasDelegated(id)&&!inUse(id)
  }
  // One transient failure gets the next sweep. Repeated failures cool down for a minute, then ten.
  private readonly coldFailures=new Map<string,{until:number;delay:number}>()
  private async sweepCold(ids:string[],fresh:(id:string)=>boolean){
    for(const id of ids){
      if(this.inactive)return
      if(!this.idle(id,fresh))continue
      const result=await this.archiveTracked(id,'idle',sid=>fresh(sid)?'running':undefined)
      if(this.inactive)return
      if(result==='failed'&&this.records.get(id)?.state==='active'){
        const last=this.coldFailures.get(id)
        const delay=!last?10_000:last.delay===10_000?60_000:600_000
        this.coldFailures.set(id,{until:this.now()+delay,delay})
      }else this.coldFailures.delete(id)
      await new Promise<void>(resolve=>setImmediate(resolve))
    }
  }
}
