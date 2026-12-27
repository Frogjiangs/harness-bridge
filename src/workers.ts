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
import {bridgeMessageKey,bridgeSpliceKey,type DesktopAgent} from './desktop-agent.ts'
import {basename} from 'node:path'
import {workFolder} from './folders.ts'
import {hasDelegated,parentOf,SYSTEM_PASSIVE_SOURCES,treeOf,type TreeHeader,type TreeHost} from './task-tree.ts'
import {scrub,type JobStore} from './store.ts'

import {PARALLEL_MAX} from './protocol.ts'
export {PARALLEL_MAX,WORKER_QUEUE} from './protocol.ts'
export const PARALLEL_DEFAULT={enabled:true,max:4} as const
/** Sandbox modes, strictest first. Any other value is never taken as equal or narrower (round 11). */
const MODE_RANK:Readonly<Record<string,number>>={'read-only':0,'workspace-write':1,'danger-full-access':2}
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

/** The DSH side of a work session. Tests and S06 may pass their own. */
export interface WorkerHost{
  /** A new ordinary root session; never switches the owner's view or takes focus. */
  create(input:{cwd:string;provider:string;model:string;title:string;like:string}):Promise<string>
  /** A line for the host's own log. */
  note?(text:string):void
  /** Non-critical post-verification setup (workspace sidebar attachment and title); runs asynchronously. */
  decorate?(sessionId:string,input:{title:string;like:string;cwd?:string}):void
  modeOf(sessionId:string):string|undefined
  cwdOf(sessionId:string):string|undefined
  setMode(sessionId:string,mode:string):void|Promise<void>
  /** Owner panel only. */
  titleOf?(sessionId:string):string|undefined
  archive?(sessionId:string):Promise<void>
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

/** Work session title: shown in DSH so it never spends a request naming the session. One in a folder T3 named says which. */
export function workerTitle(text:string,cwd?:string){
  // 0.2.21: masked by the same rule as task text before it is shown in DSH or journaled.
  const head=[...scrub(text).replace(/\s+/gu,' ').trim()].slice(0,16).join('')
  const place=cwd===undefined?'':[...scrub(basename(cwd))].slice(0,24).join('')
  return place===''?`T3 · ${head}`:`T3 · ${place} · ${head}`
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
export function dshWorkerHost(ctx:Context):WorkerHost{
  const session=(id:string)=>{
    try{return (ctx.get('sessions') as unknown as {get(id:unknown):SessionLike|undefined}).get(id)}catch{return undefined}
  }
  const titles=()=>{try{return ctx.get('sessionTitle') as unknown as TitleService|undefined}catch{return undefined}}
  const registry=()=>{try{return ctx.get('workspaceRegistry') as unknown as Registry|undefined}catch{return undefined}}
  // Only the creator of an agent can unload it (AgentHandle.dispose): kept for sessions opened in this run.
  const handles=new Map<string,{dispose():Promise<void>}>()
  try{(ctx as unknown as {on?:(e:string,cb:(a:{session?:{id?:unknown}})=>void)=>unknown}).on?.('agent/disposed',a=>{
    const sid=a?.session?.id
    if(sid!==undefined)handles.delete(String(sid))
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
  /** Direct children each work session's own log names (DSH `subagent/catalog`, written when the session creates one).
   * Only ever added to, as the log only grows: read by userMessageIds, used by the synchronous pendingInput too. */
  const catalogs=new Map<string,Set<string>>()
  /** In this work session's own subagent tree. DSH relays (`agent-message`) only within one tree and settles a child only
   * into its direct parent, and every turn of a work session is the bridge's or caught as the owner's: so a sender is the
   * bridge's when it is shown to descend from the work session. Shown by the session's own catalog or by session headers
   * (both outlive a restart of the bridge or of DSH), or by the bridge's TaskTree (this run). Anything else: not shown. */
  const descends=(sender:string,sessionId:string):boolean=>{
    const named=catalogs.get(sessionId)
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
  const isTrustedSystem=(m:{source?:{kind?:unknown;senderSessionId?:unknown}}|undefined,sessionId:string):boolean=>{
    const kind=m?.source?.kind
    if(typeof kind!=='string')return false
    if(SYSTEM_SOURCES.has(kind))return true
    if(kind==='agent-message'||kind==='subagent-settled'){
      const sender=m?.source?.senderSessionId
      return typeof sender==='string'&&sender.length>0&&sender!==sessionId&&descends(sender,sessionId)
    }
    return false
  }
  return {
    async create({cwd,provider,model,like}){
     try{
      const agents=ctx.get('agents') as unknown as {create(o:unknown):Promise<{agent?:{session?:{id:unknown}};dispose():Promise<void>}>}
      const id=`t3-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`
      const made=await compose(like)
      const handle=await agents.create({sessionId:id,agentOptions:{provider,model},
        meta:{cwd,...(made?.agentPreset===undefined?{}:{agentPreset:made.agentPreset})},...(made===undefined?{}:{setup:made.setup})})
      const opened=String(handle.agent?.session?.id??id)
      // Nobody sits at this session: what would ask for approval is refused, as DSH does for its own subagents.
      if(made!==undefined)try{await session(opened)?.append?.('approval/policy',{policy:'never',source:'delegation'})}catch{/* asks then; the owner can answer in DSH */}
      handles.set(opened,handle)
      return opened
     }catch(error){
      // T3 is told only that it could not be opened; the reason goes to DSH's own log.
      ctx.logger?.warn?.(`harness-bridge: work session not opened: ${error instanceof Error?error.message:String(error)}`)
      throw error
     }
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
    modeOf(id){
      const s=session(id)
      if(!s)return undefined
      try{
        const mode=(ctx.get('sandboxPolicy') as unknown as {resolve(r:{session:unknown}):{mode?:unknown}}).resolve({session:s}).mode
        return typeof mode==='string'?mode:undefined
      }catch{return undefined}
    },
    cwdOf(id){
      const s=session(id),v=s?.header?.cwd??s?.meta?.cwd
      return typeof v==='string'?v:undefined
    },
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
    async archive(id){
      await pendingDecorations.get(id)
      await registry()?.archiveSession?.(id)
      const handle=handles.get(id)
      handles.delete(id)
      await handle?.dispose()
    },
    async reopen(id){
      await unarchive(id)
      await load(id)
    },
    load,
    unarchive,
    async userMessageIds(id){
      type Msg={id?:unknown;source?:{kind?:unknown;senderSessionId?:unknown};content?:unknown}
      try{
        const agent=(ctx.get('agents') as unknown as {get(id:unknown):{session?:{seq?:unknown;readEvents?:(from?:number)=>Promise<Array<{seq?:unknown;type?:unknown;data?:Msg}&Msg>>};inbox?:{nextTurn?:Msg[];nextStep?:Msg[]}}|undefined}).get(id)
        const log=agent?.session
        // A read covers the log as it was when it started. Someone may write, and take it back, meanwhile: read on
        // from there until nothing was added, so the answer is true at the moment it is given.
        let seen=log?.seq
        const read=await log?.readEvents?.()
        if(!Array.isArray(read))return undefined
        const events=[...read]
        for(let more=0;typeof seen==='number'&&log!.seq!==seen;more++){
          if(more>=20)return undefined
          const from=seen;seen=log!.seq
          const added=await log!.readEvents!(from)
          if(!Array.isArray(added))return undefined
          events.push(...added)
        }
        // The children this session created, as its own log names them: a restart forgets the TaskTree, not these.
        for(const e of events){
          if(e?.type!=='subagent/catalog')continue
          const child=(e.data as {childId?:unknown}|undefined)?.childId
          if(typeof child==='string'&&child.length>0){
            let named=catalogs.get(id)
            if(named===undefined)catalogs.set(id,named=new Set())
            named.add(child)
          }
        }
        const ids:string[]=[]
        const unknownKinds=new Set<string>()
        const qTurn:Array<Msg|undefined>=[]
        const qStep:Array<Msg|undefined>=[]
        // Only messages with a user source (a person, or the bridge as the user); DSH's injected context
        // (system reminders, preset snapshots/instructions/catalogs) is skipped via SYSTEM_SOURCES, and
        // agent-message/subagent-settled only from a sender shown to be in this session's own subagent tree.
        // Any other source, a retry, /skill, or a user message with no id cannot be told apart from the owner's.
        const take=(m:Msg|undefined)=>{
          if(isTrustedSystem(m,id))return
          const kind=m?.source?.kind
          // A retry, an unknown or missing source, or a user message with no id: the owner's ('' is never journaled).
          if(kind!=='user'||typeof m?.id!=='string'||m.id.length===0){
            if(kind!=='user'&&typeof kind==='string'&&/^[A-Za-z0-9_.:-]{1,64}$/.test(kind))unknownKinds.add(kind)
            ids.push('');return
          }
          // Id and content together: the same id with edited content is not the bridge's line any more.
          ids.push(bridgeMessageKey(m.id,m.content))
        }
        for(const e of events){
          // Never fall back to top-level `e` when `e.data` exists without `source`: missing source fails closed as owner.
          if(e?.type==='user/message')take(e.data!==undefined?e.data:e)
          // Put in the inbox and taken back (or replaced) before it reached the history: still touched.
          else if(e?.type==='agent/inbox/spliced'){
            const data=e.data as {target?:unknown;start?:unknown;removedCount?:unknown;inserted?:unknown;outcome?:unknown}|undefined
            const inserted=Array.isArray(data?.inserted)?data.inserted as Msg[]:[]
            for(const m of inserted)take(m)
            const target=data?.target==='next-turn'||data?.target==='nextTurn'?'turn'
              :data?.target==='next-step'||data?.target==='nextStep'?'step':undefined
            const q=target==='turn'?qTurn:target==='step'?qStep:undefined
            const removedCount=typeof data?.removedCount==='number'&&Number.isFinite(data.removedCount)&&data.removedCount>0?Math.trunc(data.removedCount):0
            const start=typeof data?.start==='number'&&Number.isInteger(data.start)&&data.start>=0?data.start:0
            const removed=q?q.splice(start,removedCount,...inserted):[]
            // Non-bridge cancellation/withdrawal (`removedCount > 0 && outcome === 'canceled'`):
            // bridge-initiated `removeOwn()` journals `bridge-splice.<seq>`; anything else (except pure system-only
            // next-step replacement) counts as owner manipulation.
            if(removedCount>0&&data?.outcome==='canceled'){
              const onlySystem=removed.length===removedCount&&removed.every(m=>isTrustedSystem(m,id))
                &&inserted.every(m=>isTrustedSystem(m,id))
              if(!onlySystem){
                const seq=typeof e.seq==='number'&&Number.isSafeInteger(e.seq)&&e.seq>=0?e.seq:undefined
                ids.push(seq!==undefined?bridgeSpliceKey(seq):'')
              }
            }
          }
        }
        // Still in its inbox, not yet in its history.
        for(const m of [...agent?.inbox?.nextTurn??[],...agent?.inbox?.nextStep??[]])take(m)
        if(unknownKinds.size>0){
          try{ctx.logger?.warn?.(`harness-bridge: work session ${id} has non-bridge message source(s): ${[...unknownKinds].join(', ')}`)}catch{/* ignore logger failure */}
        }
        return ids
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
  private give(sessionId:string,mode:string){
    this.given.set(sessionId,mode)
    try{this.o.db.setWorkerGiven?.(this.o.scope,sessionId,mode)}catch{/* kept for this run; unknown after a restart */}
  }
  private readonly used=new Map<string,number>()
  /** Clean log cursors from the last panel read, so unchanged sessions need not re-read history every poll. */
  private readonly cleanLog=new Map<string,{log:object;seq:number}>()
  /** Owner takeovers kept in memory after a journal write failure, retried on the next panel read. */
  private readonly unpersisted=new Set<string>()
  /** Sessions currently inside open() before mode verification finishes: never narrowed or archived mid-open. */
  private readonly opening=new Set<string>()
  /** Active reservations (e.g. a concurrent follow-up submit/prepare) preventing cleanup/sweep from archiving this session. */
  private readonly reserved=new Map<string,number>()
  /** In-flight archive operations keyed by sessionId, serialized with prepare() and concurrent cleanup/sweep calls. */
  private readonly archiving=new Map<string,Promise<void>>()
  private readonly now:()=>number
  constructor(private readonly o:{db:JobStore;scope:string;main:string;host:WorkerHost;agent:DesktopAgent;now?:()=>number;syncPick?:(sessionId:string)=>void
    /** The owner lets T3 name folders, right now. */
    folders?:()=>boolean}){
    this.now=o.now??Date.now
    // After a restart: the sessions this grant opened, from the journal.
    // Last use is journaled (0.2.20): idle time goes on from where it was, not from creation.
    for(const r of o.db.workers(o.scope)){
      this.records.set(r.sessionId,r)
      if(typeof r.lastUsedAt==='number')this.used.set(r.sessionId,r.lastUsedAt)
    }
    this.trim()
  }
  get host(){return this.o.host}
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
  private archiveTracked(sessionId:string,run:()=>Promise<void>):Promise<void>{
    const task=Promise.resolve().then(run).finally(()=>{
      if(this.archiving.get(sessionId)===task)this.archiving.delete(sessionId)
    })
    this.archiving.set(sessionId,task)
    return task
  }
  private find(sessionId:string):WorkerRecord|undefined{
    const hit=this.records.get(sessionId)
    if(hit)return hit
    const stored=this.o.db.worker?.(this.o.scope,sessionId)
    return stored?{sessionId:stored.sessionId,createdAt:stored.createdAt,state:stored.state,title:stored.title,...(stored.cwd===undefined?{}:{cwd:stored.cwd})}:undefined
  }
  /** Keep closed (released/refused) records in memory bounded; older records stay durable in SQLite.
   * Never evict a work session that still has live/parked delegated subagents. */
  private trim(){
    let closed=0
    for(const r of this.records.values())if((r.state==='released'||r.state==='refused')&&!hasDelegated(r.sessionId))closed++
    if(closed<=WORKER_CACHE_MAX)return
    for(const [id,r] of this.records){
      if(closed<=WORKER_CACHE_MAX)break
      if((r.state==='released'||r.state==='refused')&&!hasDelegated(id)){
        this.records.delete(id)
        this.given.delete(id)
        this.used.delete(id)
        this.cleanLog.delete(id)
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
  /** What a work session must match right now: the owner's permission and directory or, in a folder T3 named, that
   * folder and the owner's permission with "full access" lowered to the folder. */
  private wanted(named:string|undefined){
    const mode=this.o.host.modeOf(this.o.main)
    return {mode:named!==undefined&&mode==='danger-full-access'?'workspace-write':mode,cwd:named??this.o.host.cwdOf(this.o.main)}
  }
  private mark(sessionId:string,state:WorkerState){
    let r=this.records.get(sessionId)
    if(!r){
      r=this.find(sessionId)
      if(!r)return
      this.records.set(sessionId,r)
    }
    if(r.state===state&&!(state==='owner'&&this.unpersisted.has(sessionId)))return
    r.state=state
    if(state==='owner'||state==='refused')this.given.delete(sessionId)
    this.cleanLog.delete(sessionId)
    try{
      this.o.db.setWorkerState(this.o.scope,sessionId,state)
      if(state==='owner')this.unpersisted.delete(sessionId)
    }catch(error){
      if(state==='owner')this.unpersisted.add(sessionId)
      throw error
    }
    if(state==='released'||state==='refused')this.trim()
  }
  /** Called at dispatch of a `"new"` job. Throws WORKER_UNAVAILABLE when nothing was sent, or why its folder was refused. */
  async open(text:string,named?:string):Promise<string>{
    const {host,agent,main}=this.o
    const selection=agent.inspect(main)
    if(named!==undefined&&!this.o.folders?.())throw Error('FOLDERS_OFF')
    const folder=named===undefined?undefined:workFolder(named)
    const {mode,cwd}=this.wanted(folder)
    // The owner's permission must be read exactly, or nothing is opened.
    if(!selection.available&&selection.reason!=='busy'||!selection.provider||!selection.model||!mode||!cwd)throw Error('WORKER_UNAVAILABLE')

    const title=workerTitle(text,folder)
    let id:string
    try{id=await host.create({cwd,provider:selection.provider,model:selection.model,title,like:main})}
    catch{throw Error('WORKER_UNAVAILABLE')}
    const record:WorkerRecord={sessionId:id,createdAt:this.now(),state:'active',title,...(folder===undefined?{}:{cwd:folder})}
    this.opening.add(id)
    try{
      this.records.set(id,record)
      this.o.db.addWorker(this.o.scope,id,record.createdAt,record.title??undefined,folder)
      try{if(host.modeOf(id)!==mode)await host.setMode(id,mode)}catch{/* checked below */}
      // Never higher than the owner's session at this moment: what it is wanted to be, read back on both sides.
      const now=agent.inspect(id),still=this.wanted(folder)
      if(host.modeOf(id)!==mode||still.mode!==mode||host.cwdOf(id)!==cwd||still.cwd!==cwd||!now.available){
        host.note?.(`work session refused: permission ${host.modeOf(id)} for ${mode}, same folder ${host.cwdOf(id)===cwd}, ready ${now.available} ${now.reason??''}`)
        this.mark(id,'refused')
        // Nothing was ever said in it: off the list now, not left as an empty session.
        if(host.archive)void this.archiveTracked(id,()=>host.archive!(id)).catch(()=>{})
        throw Error('WORKER_UNAVAILABLE')
      }
      this.used.set(id,this.now())
      this.give(id,mode)
      try{this.o.syncPick?.(id)}catch{/* Smart Flash may be absent or older; run() retries */}
      try{host.decorate?.(id,{title,like:main,...(folder===undefined?{}:{cwd:folder})})}catch{/* cosmetic only */}
      return id
    }finally{
      this.opening.delete(id)
    }
  }
  usable(sessionId:string){return this.owns(sessionId)}
  /** The owner spoke in it (OWNER_JOINED): it is the owner's from now on. */
  takenOver(sessionId:string){this.mark(sessionId,'owner')}
  /** Same sandbox mode as the owner's session right now: checked again before every send to it. */
  sameMode(sessionId:string){
    const host=this.o.host,{mode,cwd}=this.wanted(this.folderOf(sessionId))
    return mode!==undefined&&host.modeOf(sessionId)===mode&&cwd!==undefined&&host.cwdOf(sessionId)===cwd
  }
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
    const {mode,cwd}=this.wanted(this.folderOf(sessionId)),current=host.modeOf(sessionId)
    const owner=rankOf(mode),own=rankOf(current)
    if(owner===undefined||own===undefined)return 'WORKER_UNAVAILABLE'
    // Not the same as the owner's session: the bridge's own mode (the owner's session changed since) waits; any other
    // (set by the owner, or unknown) makes it theirs. Same rule in narrow() and checkMode().
    if(own!==owner){
      if(this.givenOf(sessionId)!==current||current==='danger-full-access'){this.takenOver(sessionId);return 'OWNER_JOINED'}
      return 'WORKER_UNAVAILABLE'
    }
    if(cwd===undefined||host.cwdOf(sessionId)!==cwd)return 'WORKER_UNAVAILABLE'
    return undefined
  }
  /** Before every step (and the dispatch after a line wait) of a running work-session turn: the owner's
   * session is read right now; if it is stricter, the turn stops at this step. */
  stepGuard(sessionId:string):string|undefined{
    return this.folderRefusal(sessionId)??(this.notWider(sessionId)?undefined:'WORKER_UNAVAILABLE')
  }
  /** Checked before every send: the work session is no wider than the owner's session right now. */
  notWider(sessionId:string){
    const owner=rankOf(this.wanted(this.folderOf(sessionId)).mode),own=rankOf(this.o.host.modeOf(sessionId))
    return owner!==undefined&&own!==undefined&&own<=owner
  }
  /** The owner's session was narrowed: narrow every loaded work session that is now wider. The bridge
   * never widens one, and never overwrites a work session the owner widened themselves (marks OWNER_JOINED).
   * Returns the sessions that could not be narrowed (their running work must stop). */
  async narrow(narrowed?:(sessionId:string)=>void):Promise<string[]>{
    const host=this.o.host
    const stuck:string[]=[]
    for(const r of this.records.values()){
      if(r.state==='owner'||r.state==='refused'||this.opening.has(r.sessionId))continue
      const {mode}=this.wanted(r.cwd),owner=rankOf(mode)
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
        if(this.state(sessionId)==='owner')throw Error('OWNER_JOINED')
        if(!this.owns(sessionId))throw Error('WORKER_UNAVAILABLE')
        const off=this.folderRefusal(sessionId)
        if(off)throw Error(off)
      }
      guard()
      const inflight=this.archiving.get(sessionId)
      if(inflight)await inflight.catch(()=>{})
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
          await this.checkMode(sessionId)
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
      }
      await this.checkMode(sessionId)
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
    const {mode,cwd}=this.wanted(this.folderOf(sessionId)),current=host.modeOf(sessionId)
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
    if(cwd===undefined||host.cwdOf(sessionId)!==cwd)throw Error('WORKER_UNAVAILABLE')
  }
  /** 0.2.21 (T2-2): the takeover check alone, on a loaded session, before anything waits on it being busy. */
  async checkOwner(sessionId:string,bridgeSent=0){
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
        try{ids=await host.userMessageIds(sessionId)}catch{ids=undefined}
      }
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
      if(ids===undefined)return undefined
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
    const at=this.now()
    this.used.set(sessionId,at)
    try{this.o.db.touchWorker(this.o.scope,sessionId,at)}catch{/* kept in memory; a restart falls back to creation */}
    if(this.state(sessionId)==='released')this.mark(sessionId,'active')
  }
  /** A session this grant opened that never got a message (its job was cancelled while opening):
   * archived and released now instead of an empty session on the list. Anything said in it keeps it. */
  async releaseUnused(sessionId:string){
    const r=this.records.get(sessionId)
    if(!r||r.state!=='active'||hasDelegated(sessionId)||this.opening.has(sessionId)||this.isReserved(sessionId)||this.archiving.has(sessionId))return
    const said=await this.spoken(sessionId)
    if(said!==0||this.records.get(sessionId)?.state!=='active'||hasDelegated(sessionId)||this.opening.has(sessionId)||this.isReserved(sessionId)||this.archiving.has(sessionId))return
    this.mark(sessionId,'released')
    this.used.delete(sessionId)
    if(this.o.host.archive)await this.archiveTracked(sessionId,()=>this.o.host.archive!(sessionId)).catch(()=>{})
  }
  /** Best-effort durable persist of `'owner'` for panel reads: never stalls on SQLite busy_timeout or throws. */
  private tryMarkOwner(sessionId:string){
    try{
      const write=()=>this.takenOver(sessionId)
      if(typeof this.o.db.withoutBusyWait==='function')this.o.db.withoutBusyWait(write)
      else write()
    }catch{/* keep panel open; unpersisted retries on next read */}
  }
  /** Panel read check: mark loaded work sessions where the owner already spoke, reusing ownerSpoke/pendingInput,
   * never loading unloaded sessions, never slowing repeated reads, and never failing if the journal cannot write. */
  async refreshOwners(options:{sessionId?:string;isRunning?:(sessionId:string)=>boolean}={}):Promise<void>{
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
        if(cursor.seq===0)return
        const seen=this.cleanLog.get(sid)
        if(seen&&seen.log===cursor.log&&seen.seq===cursor.seq)return
      }
      let spoke:boolean|undefined
      if(host.userMessageIds||(!runningBefore&&host.userMessages)){
        try{
          const sent=host.userMessageIds?0:(typeof this.o.db.withoutBusyWait==='function'
            ?this.o.db.withoutBusyWait(()=>this.o.db.countSent(this.o.scope,sid))
            :this.o.db.countSent(this.o.scope,sid))
          spoke=await this.ownerSpoke(sid,sent)
        }catch{spoke=undefined}
      }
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
  /** Owner's「清理已完成的 T3 会话」: archive and unload every session this grant opened that nothing
   * runs, waits on or needs reviewed, and the owner has not taken over. Never deletes. One at a time. */
  async cleanup(busy:(sessionId:string)=>'running'|'queued'|'review'|undefined,bridgeSent:(sessionId:string)=>number):Promise<CleanupReport>{
    const report:CleanupReport={archived:0,skipped:{running:0,queued:0,review:0,owner:0,already:0,failed:0}}
    const host=this.o.host
    const heldState=(sid:string):'running'|'queued'|'review'|undefined=>
      busy(sid)??(this.opening.has(sid)||hasDelegated(sid)?'running':this.isReserved(sid)?'queued':undefined)
    for(const r of [...this.records.values()]){
      // Released (already archived) and refused sessions are off the panel list; do not recount them as skipped.
      if(r.state==='released'||r.state==='refused')continue
      if(r.state==='owner'){if(this.unpersisted.has(r.sessionId))this.tryMarkOwner(r.sessionId);report.skipped.owner++;continue}
      const inflight=this.archiving.get(r.sessionId)
      if(inflight){
        await inflight.catch(()=>{})
        const after=this.state(r.sessionId)
        if(after==='released'||after==='refused')continue
        if(after==='owner'){report.skipped.owner++;continue}
      }
      const held=heldState(r.sessionId)
      if(held){report.skipped[held]++;continue}
      if(host.archived?.(r.sessionId)){report.skipped.already++;this.mark(r.sessionId,'released');continue}
      // The owner chatted there without the bridge noticing yet: it is theirs, not the bridge's to archive.
      // 0.2.21: by identity (see ownerCheck). Not loaded (after a restart): loaded to read it, still archived-state untouched;
      // a session that cannot be read at all is left on the list.
      let spoke:boolean|undefined
      try{
        spoke=await this.ownerSpoke(r.sessionId,bridgeSent(r.sessionId))
        if(spoke===undefined&&host.load){
          await host.load(r.sessionId)
          spoke=await this.ownerSpoke(r.sessionId,bridgeSent(r.sessionId))
          if(spoke===undefined)throw Error('UNREADABLE')
        }
      }catch{report.skipped.failed++;continue}
      if(spoke){this.tryMarkOwner(r.sessionId);report.skipped.owner++;continue}
      // Reading took a moment: T3 may have sent there meanwhile, another cleanup archived it, or the owner took it over.
      const inflightAfter=this.archiving.get(r.sessionId)
      if(inflightAfter){
        await inflightAfter.catch(()=>{})
        const after=this.state(r.sessionId)
        if(after==='released'||after==='refused')continue
        if(after==='owner'){report.skipped.owner++;continue}
      }
      const now=heldState(r.sessionId)
      if(now){report.skipped[now]++;continue}
      const state=this.state(r.sessionId)
      if(state==='owner'){report.skipped.owner++;continue}
      if(state==='released'||state==='refused')continue
      if(host.pendingInput?.(r.sessionId)){this.tryMarkOwner(r.sessionId);report.skipped.owner++;continue}
      let agentBusy=false
      try{agentBusy=this.o.agent.inspect(r.sessionId).busy===true}catch{agentBusy=true}
      if(agentBusy){report.skipped.running++;continue}
      try{
        if(!host.archive)throw Error('ARCHIVE_UNAVAILABLE')
        await this.archiveTracked(r.sessionId,async()=>{
          await host.archive!(r.sessionId)
          // DSH must say it is archived; where it cannot (no Workspace registry) it counts as failed.
          if(host.archived&&!host.archived(r.sessionId))throw Error('NOT_ARCHIVED')
          if(r.state==='active')this.mark(r.sessionId,'released')
          this.used.delete(r.sessionId)
        })
        report.archived++
      }catch{report.skipped.failed++}
    }
    return report
  }
  /** 30 minutes with no follow-up: archive it in DSH (off the list) and unload it. Never deleted;
   * T3 naming it again unarchives and reopens it. Taken-over, refused and busy sessions are left alone. */
  /** @param inUse - may answer from one snapshot. @param fresh - asked again after the history was read. */
  sweep(inUse:(sessionId:string)=>boolean,fresh:(sessionId:string)=>boolean=inUse):Promise<void>{
    const now=this.now(),looks:Promise<void>[]=[]
    for(const r of this.records.values()){
      if(r.state!=='active'||inUse(r.sessionId)||hasDelegated(r.sessionId)||this.opening.has(r.sessionId)||this.isReserved(r.sessionId)||this.archiving.has(r.sessionId))continue
      const last=this.used.get(r.sessionId)??r.createdAt
      if(now-last<WORKER_IDLE_MS||this.retiring.has(r.sessionId))continue
      const host=this.o.host
      // A host that cannot read messages (a test double), or cannot load one to read it, has nothing to ask.
      const away=host.live!==undefined&&!host.live(r.sessionId)
      if(!host.userMessageIds&&!host.userMessages||away&&!host.load){this.retire(r.sessionId);continue}
      // Not loaded: the owner may still have spoken there and closed it. Loaded to look, one at a time.
      if(away){if(this.unreadable.has(r.sessionId)||this.loading)continue;this.loading=true}
      this.retiring.add(r.sessionId)
      looks.push(this.retireIfUnused(r.sessionId,fresh,away).finally(()=>{this.retiring.delete(r.sessionId);if(away)this.loading=false}))
    }
    return Promise.allSettled(looks).then(()=>{})
  }
  private readonly retiring=new Set<string>()
  /** Could not be loaded or read: left on the list for the rest of this run. */
  private readonly unreadable=new Set<string>()
  private loading=false
  private retire(sessionId:string){
    if(this.opening.has(sessionId)||this.isReserved(sessionId)||this.archiving.has(sessionId))return
    this.mark(sessionId,'released')
    this.used.delete(sessionId)
    if(this.o.host.archive)void this.archiveTracked(sessionId,()=>this.o.host.archive!(sessionId)).catch(()=>{})
  }
  /** 0.2.21: idle for T3 is not idle for the owner, who may have gone on in it without T3 coming back to see.
   * Theirs then, and never archived (that would also stop a turn of theirs). Unreadable: looked at again later. */
  private async retireIfUnused(sessionId:string,inUse:(sessionId:string)=>boolean,away=false){
    if(away)try{await this.o.host.load!(sessionId)}catch{this.unreadable.add(sessionId);return}
    const spoke=await this.ownerSpoke(sessionId,this.o.db.countSent(this.o.scope,sessionId)).catch(()=>undefined)
    if(spoke){this.takenOver(sessionId);return}
    if(spoke===undefined&&away)this.unreadable.add(sessionId)
    if(spoke===undefined||inUse(sessionId)||hasDelegated(sessionId)||this.opening.has(sessionId)||this.isReserved(sessionId)||this.archiving.has(sessionId)||this.state(sessionId)!=='active')return
    if(this.o.host.pendingInput?.(sessionId)){this.takenOver(sessionId);return}
    let busy=true
    try{busy=this.o.agent.inspect(sessionId).busy}catch{/* cannot tell: leave it */}
    if(!busy)this.retire(sessionId)
  }
}
