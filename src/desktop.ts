import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { BridgeAction, BridgeView, RememberGrantView, RememberView, RememberedProfileView, ReviewResult } from './client/remote.ts'
import {ownData,parseAction} from './client/remote.ts'
import {isSafeConnectorCliPath,isSafeConnectorNodePath} from './connector-path.ts'
import {childWatchers,desktopAgent,jobsIn,messageRegistrars,taskGrants,treeHost,type DesktopAgent,type DesktopHost as AgentHost,type DesktopInspection} from './desktop-agent.ts'
import {delegatedRoots,hasDelegated,reviewActivity,stopDelegated,stopWider,taskGuard,treeOf,type TreeHeader,type TreeHost} from './task-tree.ts'
import {isLocalOwner,registerRemote,type OwnerPeer} from './desktop-remote.ts'
import {createDshHostCaps} from './dsh-caps.ts'
import {defaultLocalLinkLane,listenLocal,type ListenLocalOptions,type LocalLinkLimits,type LocalListener} from './local-link.ts'
import {assertCommand,assertNoHostReference} from './commands.ts'
import {Runner,reconcileError} from './runner.ts'
import {jobs, readTrace} from './job-api.ts'
import {inOrder,inSession,toolJobs,toolName} from './profile-jobs.ts'
import {canUseRememberedHost,rememberedBinding,DeviceBinding} from './remembered-host.ts'
import {clearDevice,createDeviceRecord,deviceProfileNames,deviceStateTag,deviceTag,hasUnreadableDeviceRecord,isAcpRecord,listProfileRecords,loadDevice,readProfileRecord,writeDeviceRecord,type Device} from './remembered-device.ts'
import {assertDeviceProfile,profileDirectory} from './dsh-home.ts'
import {createClientConfigController,resolvePanelDshHome} from './client-config-panel.ts'
import {scanInstalledClients} from './doctor-clients.ts'
import {buildRememberedT3Config,commitDeviceInHost,forgetDeviceInHost,prepareDeviceInHost} from './device-maintenance.ts'
import {inspectHost,type LiveWaitView} from './live-service.ts'
import {smartRoute} from './route-sidecar.ts'
import {listenerIdentity} from './identity.ts'
import {workFolder} from './folders.ts'
import {JobStoreError,journalBusy,type JobStore} from './store.ts'
import type {Pick} from './protocol.ts'
import type {SessionRouter} from '../vendor/smart-flash/session-router.ts'
import type {JobsOptions} from './job-api.ts'
import {PARALLEL_MAX,REMOTE_EXEC_HOST_UNSUPPORTED,WORKER_QUEUE,WORKER_QUEUE_PER_PEER,Workers,dshWorkerHost,effectiveLimit,parseSetting,type CleanupReport,type ParallelSetting,type WorkerHost} from './workers.ts'
import {watch,type FSWatcher} from 'node:fs'
import {createHmac,randomBytes,randomUUID} from 'node:crypto'

type Studio={get:(id:string)=>SessionRouter}
type Pending={id:string;code:string;settle:(ok:boolean)=>void}
/** One owner-approved peer. `extended`: the owner chose the long grant for this pairing on the
 * live host; it ends EXTENDED_MS after approval and idle time never ends it. */
type Paired={id:string;code:string;write:boolean;expires:number;last:number;extended:boolean}
/** Why the last approved peer of an enabled session went away. In memory only, for the owner's
 * panel: `client-closed` is T3 ending its connection in order, `link-lost` a connection that
 * dropped without a goodbye, `revoked` the owner's disconnect, `expired` the grant's time limit. */
export type LinkEnd={reason:'client-closed'|'link-lost'|'revoked'|'expired';endedAt:number}
type Binding={
  /** Identifies one panel confirmation. It grants no access and is never sent to T3. */
  reviewBatch:string
  /** Remembered-device binding and its dedicated pipe (`hb-device-<id>`), separate from manual pairing. */
  device?:DeviceBinding
  /** Named listeners never join the manual/T3 panel registry, even on the same session. */
  profile?:string
  /** Only the identifier, if the watcher had to detach before the owner could revoke. */
  unreadableGrant?:string
  deviceServer?:LocalListener
  /** Manual pairing pipe (`alias`), pending code request, and current manually paired peer. */
  id:string;alias:string;server?:LocalListener;pending?:Pending;peer?:Paired;runner:Runner
  releaseScope?:()=>void;recovery:AbortController;opening?:Promise<void>;closing?:Promise<void>;ready:boolean;closed:boolean;forget?:boolean;clearDamaged?:boolean
  restoring?:Promise<void>;writerBusy?:unknown
  deadline?:NodeJS.Timeout;lastLink?:LinkEnd
  /** 0.2.21: manual grants whose link dropped, kept to their own limits while what they sent may still run. */
  parted?:Map<string,{grant:Paired;timer:NodeJS.Timeout}>
  everPaired?:boolean;wasRemembered?:boolean
  /** 0.2.19: work sessions of a remembered, send-allowed grant, and the owner's switch for them. */
  workers?:Workers;parallel?:ParallelSetting;kicker?:NodeJS.Timeout;capacity?:()=>void;guard?:NodeJS.Timeout;watcher?:FSWatcher
  /** 0.2.21: watches this session's own permission while any grant holds, temporary ones included. */
  modeGuard?:NodeJS.Timeout
}
/** CONTRACT.md §2: how job-api reaches this grant's work sessions. */
type WorkerAccess={target(sessionId:string):string|undefined;owns(sessionId:string):boolean}
/** Ordinary grant: ends IDLE_MS after the last request, and ABSOLUTE_MS after approval at the latest. */
export const IDLE_MS=300_000,ABSOLUTE_MS=1_800_000
/** Extended grant (live host only, the owner's explicit choice for one pairing): one absolute bound, no idle cut-off. */
export const EXTENDED_MS=43_200_000
/** A job T3 sent stops after this long without any progress, or after this long in all. */
export const JOB_IDLE_MS=900_000,JOB_MAX_MS=10_800_000
/** Live host only: how long a pairing request waits for the owner's decision. The simulation keeps the link default. */
export const LIVE_PAIR_TIMEOUT_MS=600_000
/** Remembered-device pipe: concurrent T3 conversations allowed (manual pairing keeps the link default). */
export const REMEMBERED_MAX_PEERS=32
/** Agent phases that mean the turn moved. Queueing, a blocked side request, a retraction, cancelling and the end do not. */
export const PROGRESS_PHASES:ReadonlySet<string>=new Set(['started','step','thinking'])

export type DesktopHostOptions = {
  /** Read-only setup for the local panel. */
  // A null result means an existing connector predates the init command.
  connectorCliPath?:string|(()=>string|undefined|null)
  connectorNodePath?:string|(()=>string|undefined)
  /** Override fixed `connector/current` path shown in the T3 `--remembered` snippet (tests / custom installs). */
  connectorDir?:string
  /** Override node executable path shown in the T3 `--remembered` snippet (tests / custom installs). */
  nodePath?:string
  /** Test seam for opening a remembered-device listener (defaults to listenLocal). */
  listenDevice?:(options:ListenLocalOptions,config?:Partial<LocalLinkLimits>)=>Promise<LocalListener>
}

/** What one desktop host serves. The simulation (installDesktop) and the live
 * subscription (live-desktop.ts) share every pairing, idempotency, wait, expiry and
 * revocation rule of createDesktopHost; they differ only here. */
export type DesktopPort={
  observe?(id:string,receive:(route:string,endpoint:string)=>void,options?:{subscriptionOnly?:boolean}):(()=>void)|undefined
  /** 0.2.20: bind a work session to follow the owner's main session route pick unless overridden. */
  followPick?(sessionId:string,parentSessionId:string):void
  /** Smart Flash 0.2.18: the bound session's main wait for a line, as it starts, changes or ends. */
  observeWait?(id:string,receive:(wait:LiveWaitView|undefined)=>void):(()=>void)|undefined
  /** The restricted agent entry for the one model selection this host serves. */
  readonly agent:DesktopAgent
  /** The subscription host: health, panel views and job records report `simulation:false`. */
  readonly live:boolean
  /** Job scope prefix. Hosts never share a scope, so no record, review or result crosses between them. */
  readonly scope:string
  /** Route projection for the bound session after an optional pick; `write` is the peer's send permission. */
  route(sessionId:string,pick:Pick|undefined,write:boolean):Promise<unknown>
  /** Route section of the owner's panel view. */
  snapshot(sessionId:string):Promise<BridgeView['route']>
  /** Smart Flash 0.6.13+: explicit non-blocking meter refresh, called only on owner manual refresh (`{ kind: 'read', refresh: true }`). */
  refresh?():void
  /** 0.2.19: Smart Flash subscription lines usable at once right now (pay-as-you-go never counts). */
  flashTotal?(sessionId:string):number|undefined
  /** Only an explicit v1 count (including zero). Legacy lines are for sizing slots only. */
  availableLines?(sessionId:string):number|undefined
  /** 0.2.21: told (coalesced) when a line came back, a limit rose or a quota window reset. Absent on an older port. */
  onCapacity?(receive:()=>void):()=>void
  /** 0.2.19: how work sessions are opened; DSH's own runtime unless a test passes one. */
  workerHost?(ctx:Context):WorkerHost
}

/** The local owner is the only authority for opening a listener and granting access.
 * A connection never chooses the session, attaches to another project, or acquires a budget. */
export function installDesktop(ctx:Context,studio:Studio,db:JobStore,now=Date.now){
 return createDesktopHost(ctx,{
   agent:desktopAgent(ctx),live:false,scope:'desktop:',
   route:async (id,pick,write)=>{
     const data=await smartRoute(studio.get(id),pick)
     if(!write){const {budget,attempts,...safe}=data;return safe}
     return data
   },
   snapshot:id=>smartRoute(studio.get(id)),
 },db,now)
}

function reasonToCode(reason:string|undefined):string {
  return reason && /^[a-z-]{1,55}$/.test(reason) ? reason.toUpperCase().replaceAll('-','_') : 'SESSION_NOT_READY'
}

/** Build a detached, lossless JSON-compatible plain copy without JSON.stringify/JSON.parse round-trips. */
function cloneJsonValue(value:unknown):unknown{
  if(value===null||typeof value==='string'||typeof value==='boolean')return value
  if(typeof value==='number')return Number.isFinite(value)?(value===0?0:value):null
  if(typeof value!=='object')return undefined
  const toJSON=(value as {toJSON?:unknown}).toJSON
  if(typeof toJSON==='function')return cloneJsonValue((toJSON as ()=>unknown).call(value))
  if(Array.isArray(value)){
    return value.map(item=>{
      const clean=cloneJsonValue(item)
      return clean===undefined?null:clean
    })
  }
  const out:Record<string,unknown>={}
  for(const [k,v] of Object.entries(value)){
    const clean=cloneJsonValue(v)
    if(clean!==undefined)out[k]=clean
  }
  return out
}

/** Same authority as installDesktop, for any port: only the local owner opens a listener,
 * confirms a pairing and grants sending; a connection never names another session.
 * Each enabled session has its own listener(s), runner and peer, so one session's waits or
 * failures never hold another's requests. On a listener, parked waits have their own lane
 * (local-link.ts): status, cancel and health stay reachable while waits are open. */
export function createDesktopHost(
  ctx:Context,port:DesktopPort,db:JobStore,now=Date.now,deviceDir?:string,options:DesktopHostOptions={},
){
 const agent=port.agent
 const caps=createDshHostCaps(ctx)
 function publicError(error:unknown):never{
   if(journalBusy(error))throw Object.assign(Error('JOURNAL_BUSY'),{code:'JOURNAL_BUSY'})
   throw error
 }
 const closedError=()=>Object.assign(Error('CLOSED'),{code:'BRIDGE_CLOSING'})
 const bySession=new Map<string,Binding>()
 const byProfile=new Map<string,Binding>()
 const registry=(profile?:string)=>profile===undefined?bySession:byProfile
 const registered=(b:Binding)=>registry(b.profile).get(b.profile??b.id)===b
 const allBindings=()=>[...bySession.values(),...byProfile.values()]
 const otherHold=(b:Binding)=>allBindings().some(o=>o!==b&&o.id===b.id&&o.runner.hasUnwrittenHold(b.id))
 // Startup offline profile recovery can fail transiently without taking the plugin offline.
 // When it does, recheck before accepting a main-session turn and fail closed if recovery still fails.
 let offlineRecoveryPending=false
 const offlineRecoveryFailed=new Set<string>()
 /** Named grants closed with a task still open in the locked journal, until it is recovered. */
 const unsettled=new Map<string,Binding>()
 const scopeForSession=(scope:string,sessionId:string)=>
   scope===port.scope+sessionId||scope.startsWith('v2/local/in/')&&scope.slice(scope.lastIndexOf('/')+1)===sessionId
 const hasFailedOfflineScope=(sessionId:string)=>{
   if(offlineRecoveryFailed.size===0)return false
   for(const scope of offlineRecoveryFailed)if(scopeForSession(scope,sessionId))return true
   return false
 }
 const hasPendingOfflineRecovery=(sessionId:string)=>offlineRecoveryPending||hasFailedOfflineScope(sessionId)
 const activeProfileOwner=(scope:string)=>allBindings().find(o=>!o.closed&&o.runner.scope===scope)
 const abandonedProfileOwner=(owner:Binding)=>
   !owner.ready&&!owner.closed&&!!owner.deviceServer&&!owner.releaseScope&&!owner.restoring
 function recoverOfflineScope(scope:string,wait:boolean){
   withOfflineRunner(scope,runner=>wait?runner.recover():db.withoutBusyWait(()=>runner.recover()),wait)
   offlineRecoveryFailed.delete(scope)
   unsettled.delete(scope)
 }
 function recoverOfflineProfilesStartup(){
   let scopes:string[]
   try{
     scopes=db.activeProfileScopes()
   }catch{
     offlineRecoveryPending=true
     ctx.logger.warn('无法查询独立配置的未完成任务，请核对任务记录。')
     return
   }
   offlineRecoveryPending=false
   for(const scope of scopes){
     const owner=activeProfileOwner(scope)
     if(owner?.ready){
       offlineRecoveryFailed.delete(scope)
       continue
     }
     if(owner){
       offlineRecoveryFailed.add(scope)
       continue
     }
     try{
       recoverOfflineScope(scope,true)
     }catch{
       offlineRecoveryFailed.add(scope)
       ctx.logger.warn('一份已撤销的独立配置仍在使用或无法恢复，请核对任务记录。')
     }
   }
 }
 async function recoverOfflineProfiles(strict:boolean,sessionId?:string,quiet=false){
   let scopes:string[]
   if(offlineRecoveryPending){
     try{
       scopes=db.withoutBusyWait(()=>db.activeProfileScopes())
     }catch(error){
       offlineRecoveryPending=true
       if(strict)throw journalBusy(error)?error:Object.assign(Error('JOURNAL_UNAVAILABLE'),{code:'JOURNAL_UNAVAILABLE'})
       if(!quiet)ctx.logger.warn('无法查询独立配置的未完成任务，请核对任务记录。')
       return
     }
     offlineRecoveryPending=false
     const active=new Set(scopes)
     for(const stale of [...offlineRecoveryFailed])if(stale.startsWith('v2/local/in/')&&!active.has(stale))offlineRecoveryFailed.delete(stale)
   }else{
     scopes=[...offlineRecoveryFailed].filter(scope=>sessionId===undefined||scopeForSession(scope,sessionId))
   }
   let failedForSession:unknown
   const recordFailure=(scope:string,error:unknown)=>{
     offlineRecoveryFailed.add(scope)
     if(strict&&sessionId!==undefined&&scopeForSession(scope,sessionId))failedForSession??=error
     else if(!strict&&!quiet)ctx.logger.warn('一份已撤销的独立配置仍在使用或无法恢复，请核对任务记录。')
   }
   for(const scope of scopes){
     const owner=activeProfileOwner(scope)
     if(owner?.ready){
       offlineRecoveryFailed.delete(scope)
       continue
     }
     if(sessionId!==undefined&&!scopeForSession(scope,sessionId)){
       offlineRecoveryFailed.add(scope)
       continue
     }
     if(owner){
       offlineRecoveryFailed.add(scope)
       if(!abandonedProfileOwner(owner)){
         if(strict&&sessionId!==undefined)failedForSession??=owner.writerBusy??Error('SESSION_MUST_RECONCILE')
         continue
       }
       try{
         await resumeRemembered(owner)
         if(owner.ready)offlineRecoveryFailed.delete(scope)
       }catch(error){
         if(!offlineRecoveryFailed.has(scope))continue
         if(!activeProfileOwner(scope)){
           try{
             recoverOfflineScope(scope,false)
             continue
           }catch(offlineError){
             recordFailure(scope,offlineError)
             continue
           }
         }
         recordFailure(scope,error)
       }
       continue
     }
     try{
       recoverOfflineScope(scope,false)
     }catch(error){
       recordFailure(scope,error)
     }
   }
   if(failedForSession!==undefined){
     if(journalBusy(failedForSession))throw failedForSession
     throw Error('SESSION_MUST_RECONCILE')
   }
 }
 function assertMainReviewClear(b:Binding){
   if(otherHold(b))throw Error('SESSION_MUST_RECONCILE')
   b.runner.assertReviewClear(b.id)
 }
 const liftedMain=new Map<string,Set<string>>()
 function rememberLiftedMain(sessionId:string,jobId:string){
   let seen=liftedMain.get(sessionId)
   if(!seen){seen=new Set();liftedMain.set(sessionId,seen)}
   seen.add(jobId)
   if(seen.size>256)seen.delete(seen.values().next().value!)
 }
 let disposing=false
 // Only the original DSH host holds the handles of sessions it created, even after a rebind.
 let defaultWorkers:ReturnType<typeof dshWorkerHost>|undefined
 const workerHost=()=>port.workerHost?.(ctx)??(defaultWorkers??=dshWorkerHost(ctx))
 /** Host-wide mutex serializing all remembered-device mutations (remember / change permission / switch / forget). */
 let deviceQueue:Promise<unknown>=Promise.resolve()
 let rememberEpoch=1
 let lastDeviceTag=deviceDir?deviceStateTag(deviceDir):'none'
 function currentRememberVersion():number{
   if(deviceDir){
     const tag=deviceStateTag(deviceDir)
     if(tag!==lastDeviceTag){lastDeviceTag=tag;rememberEpoch++}
   }
   return rememberEpoch
 }
 function bumpRememberVersion():void{
   rememberEpoch++
   if(deviceDir)lastDeviceTag=deviceStateTag(deviceDir)
 }
 // One record can survive a failed unlink. Remember only its public identifier
 // in the existing job store. A subsequent enrollment always has its own id.
 const revokedSetting='revoked-device'
 let revokedId:string|undefined,uncheckedId:string|undefined
 const profileRevocation=(profile:string)=>revokedSetting+':'+profile
 function cleanupFailed(id?:string,profile?:string){
   if(id){
     if(profile===undefined)revokedId=id
     const key=profile===undefined?revokedSetting:profileRevocation(profile)
     try{db.withoutBusyWait(()=>db.setSetting(port.scope,key,id))}catch{/* still report that the file needs removal */}
   }
   bumpRememberVersion()
   return Object.assign(Error('DEVICE_CLEANUP_FAILED'),{code:'DEVICE_CLEANUP_FAILED'})
 }
 function revokeRecord(binding:DeviceBinding,clearDamaged=false){
   try{binding.revoke()}catch{throw cleanupFailed(binding.device.id,binding.profile)}
   // A locked record may be unreadable even before attempting the delete.
   if(deviceDir&&hasUnreadableDeviceRecord(deviceDir,binding.profile)){
     if(!clearDamaged)throw cleanupFailed(binding.device.id,binding.profile)
     try{clearDevice(deviceDir,binding.profile,{skipAcp:true,damagedOnly:true})}
     catch{throw cleanupFailed(binding.device.id,binding.profile)}
     if(hasUnreadableDeviceRecord(deviceDir,binding.profile)&&!(binding.profile!==undefined&&isAcpRecord(deviceDir,binding.profile))){
       throw cleanupFailed(binding.device.id,binding.profile)
     }
   }
 }
 function withDeviceLock<T>(run:()=>Promise<T>):Promise<T>{
   const next=deviceQueue.then(run,run)
   deviceQueue=next.then(()=>{},()=>{})
   return next
 }
 const hasListener=(b:Binding)=>Boolean(b.server||b.deviceServer)
 /** The latest moment this grant is valid, given its last use. */
 function limitOf(p:Paired){return p.extended?p.expires:Math.min(p.expires,p.last+IDLE_MS)}
 /** Owner revocation or expiry of manual pairing: in-flight work stops, manual peer drops. */
 function dropManual(b:Binding,reason:'revoked'|'expired'='revoked'){
   const peer=b.peer
   // The owner's withdrawal ends every temporary grant; one running out ends only itself (see expireManual).
   const ids=[...(peer?[peer.id]:[]),...(reason==='revoked'?b.parted?.keys()??[]:[])]
   if(reason==='revoked')dropParted(b)
   b.peer=undefined;clearTimeout(b.deadline)
   const p=b.pending;b.pending=undefined;p?.settle(false)
   // 0.2.21: each task by its own grant. A temporary pairing left idle no longer stops what the remembered
   // grant sent (its work-session tasks included).
   b.runner.interruptDenied(reason==='expired'?'PAIR_EXPIRED':'PAIR_REVOKED')
   // Subagents its tasks left running in the background end with it too.
   for(const by of ids)try{stopDelegated(b.id,by)}catch{/* best effort */}
   if(peer){b.lastLink={reason,endedAt:now()};b.server?.disconnect(peer.id,reason)}
 }
 /** The link of a manual grant dropped (T3 closed or lost it). What it already sent may go on, but no longer
  * than the grant itself: same idle and absolute limits, and the same stop when it runs out. */
 function partManual(b:Binding,p:Paired){
   const parted=b.parted??=new Map()
   const watch=()=>{
     const left=limitOf(p)-now()
     if(left>0){const timer=setTimeout(watch,left);timer.unref();parted.set(p.id,{grant:p,timer});return}
     endParted(b,p.id)
   }
   watch()
 }
 /** A dropped grant ran out: what it sent stops, subagents it left running too. */
 function endParted(b:Binding,id:string){
   clearTimeout(b.parted?.get(id)?.timer);b.parted?.delete(id)
   b.runner.interruptDenied('PAIR_EXPIRED')
   try{stopDelegated(b.id,id)}catch{/* best effort */}
 }
 /** Ends every temporary grant that has run out, its link up or dropped: whoever asks first after a sleep, whatever
  * they ask, and whichever timer is late. */
 function expireManual(b:Binding){
   for(const [id,g] of [...b.parted??[]])if(now()>=limitOf(g.grant))endParted(b,id)
   if(b.peer&&now()>=limitOf(b.peer))dropManual(b,'expired')
 }
 function dropParted(b:Binding){for(const {timer} of b.parted?.values()??[])clearTimeout(timer);b.parted?.clear()}
 function currentOwner(b:Binding){
   return b.ready&&!b.closed&&!disposing&&!!b.releaseScope&&registered(b)
 }
 function currentWorkers(b:Binding,w:Workers){
   return currentOwner(b)&&b.workers===w
 }
 function stopWorkerTimers(b:Binding){
   clearInterval(b.kicker);b.kicker=undefined
   clearInterval(b.guard);b.guard=undefined
   b.watcher?.close();b.watcher=undefined
   try{b.capacity?.()}catch{/* service already withdrawn */}
   b.capacity=undefined
 }
 function disposeWorkers(b:Binding){
   stopWorkerTimers(b)
   b.workers?.dispose()
   b.workers=undefined
 }
 function releaseOwner(b:Binding){
   b.ready=false
   clearInterval(b.modeGuard);b.modeGuard=undefined
   try{disposeWorkers(b)}
   finally{
     const release=b.releaseScope;b.releaseScope=undefined;release?.()
   }
 }
 // Keep a remembered listener reachable after a busy first restore, but do not
 // reserve the journal scope or run a timer while it waits for a real client.
 function restoreJournal(b:Binding,waitForWriter:boolean):Promise<void>{
   if(b.ready)return Promise.resolve()
   if(b.restoring)return b.restoring
   const guard=()=>{
     if(b.closed||disposing||!hasListener(b))throw closedError()
     if(b.device&&!b.server&&!b.device.current())throw Error('E_LINK_REVOKED')
     b.writerBusy=undefined
   }
   let attempt:Promise<void>|undefined
   let settled=false
   attempt=(async()=>{
     try{
       guard()
       const owner=(b.releaseScope??=db.claimScope(b.runner.scope,{wait:waitForWriter}))
       await b.runner.recoverAsync(b.recovery.signal,{waitForWriter,guard,onBusy:error=>{b.writerBusy=error}})
       guard()
       if(b.releaseScope!==owner||!registered(b))throw closedError()
       b.ready=true
       offlineRecoveryFailed.delete(b.runner.scope)
       if(b.profile===undefined)ensureWorkers(b)
       else watchProfile(b)
       narrowMain(b)
       b.modeGuard=setInterval(()=>narrowMain(b),500);b.modeGuard.unref()
     }catch(error){
       if(b.device&&!b.server&&!b.closed&&!disposing&&journalBusy(error))releaseOwner(b)
       throw error
     }finally{
       settled=true
       if(attempt!==undefined&&b.restoring===attempt)b.restoring=undefined
     }
   })()
   if(!settled)b.restoring=attempt
   return attempt
 }
 async function resumeRemembered(b:Binding){
   // The initial restore still has its normal wait budget. A live control call
   // must not wait out that budget once SQLite has reported a competing writer.
   if(b.restoring&&b.writerBusy)throw b.writerBusy
   try{await restoreJournal(b,false)}
   catch(error){
     if(!journalBusy(error)&&!(error instanceof Error&&error.message==='ALREADY_ENABLED'))await closeBinding(b)
     throw error
   }
 }
 /** Detach a binding's remembered listener without disturbing its manual pairing or that pairing's turns.
  * Work-session jobs (queued and running) belong strictly to a remembered write grant, so queued ones are
  * withdrawn immediately and running ones are aborted within < 1 s. */
 async function detachDevice(b:Binding,deleteFile:boolean,reason='PAIR_REVOKED',clearDamaged=false){
   const oldDevice=b.device
   const oldServer=b.deviceServer
   b.reviewBatch=randomUUID()
   b.device=undefined
   b.deviceServer=undefined
   if(oldDevice){
     if(!deleteFile&&deviceDir&&hasUnreadableDeviceRecord(deviceDir))b.unreadableGrant=oldDevice.device.id
     const peers=[...oldDevice.peers]
     oldDevice.withdraw()
     for(const id of peers)oldServer?.disconnect(id,'revoked')
     if(peers.length)b.lastLink={reason:'revoked',endedAt:now()}
   }
   // 0.2.21: main-session turns this grant submitted stop too (judged per job by its own grant).
   b.runner.interruptDenied(reason)
   b.runner.interruptWorkers(reason)
   // 0.2.21 / 0.2.25: subagents T3 tasks started stop with the grant, background ones too (work sessions — including any
   // archived or cache-evicted work session still tracked in TaskTree — and the remembered grant's own ones in the main session).
   const workerIds=new Set<string>((b.workers?.list()??[]).map(w=>w.sessionId))
   if(b.workers){
     for(const root of delegatedRoots(r=>r!==b.id&&b.workers!.known(r)))workerIds.add(root)
   }
   for(const sid of workerIds)try{stopDelegated(sid)}catch{/* best effort */}
   try{stopDelegated(b.id,'device')}catch{/* best effort */}
   disposeWorkers(b)
   // Finish withdrawal and signal every affected job before touching the file.
   // Even if Windows refuses deletion, close the original listener and report it.
   try{if(deleteFile&&oldDevice)revokeRecord(oldDevice,clearDamaged)}
   finally{if(oldServer)await oldServer.close().catch(()=>{})}
 }
 function closeBinding(b:Binding,forget=false,reason='BRIDGE_CLOSED',clearDamaged=false){
    const closing=b.closing??=(async()=>{
      const wasReady=b.ready
      b.closed=true;b.recovery.abort(closedError());clearInterval(b.modeGuard)
      stopWorkerTimers(b)
      dropParted(b)
      b.peer=undefined;clearTimeout(b.deadline)
      const p=b.pending;b.pending=undefined
      try{
        await b.runner.stop(reason)
        // 0.2.21 / 0.2.25: switched off, nothing T3 started goes on: subagents earlier tasks left in the background too,
        // including any archived/evicted work sessions still tracked in TaskTree.
        // A main session may also serve other enrolled clients. Their delegated work
        // survives T3-only withdrawal. The panel master switch closes every named binding too.
        try{stopDelegated(b.id,by=>b.profile===undefined?!by?.startsWith('v2/'):by===b.runner.scope)}catch{/* best effort */}
        const stopIds=new Set<string>((b.workers?.list()??[]).map(w=>w.sessionId))
        if(b.workers){
          for(const root of delegatedRoots(r=>r!==b.id&&b.workers!.known(r)))stopIds.add(root)
        }
        for(const s of stopIds)try{stopDelegated(s)}catch{/* best effort */}
        // A disable during listen must join the open, not release its scope and
        // leave a late listener (or recovery) behind.
        await b.opening?.catch(()=>{})
        await b.restoring?.catch(()=>{})
        if(b.forget&&b.deviceServer&&b.device)revokeRecord(b.device,b.clearDamaged)
      }finally{
        try{
          await Promise.allSettled([b.server?.close(),b.deviceServer?.close()])
        }finally{
          p?.settle(false)
          releaseOwner(b)
          if(registered(b))registry(b.profile).delete(b.profile??b.id)
          if(((!wasReady&&b.profile!==undefined)||b.runner.hasUnflushedStop())&&!disposing){
            offlineRecoveryFailed.add(b.runner.scope)
            if(b.profile!==undefined&&b.runner.hasUnflushedStop())unsettled.set(b.runner.scope,b)
            try{recoverOfflineScope(b.runner.scope,false)}catch{/* keep failed for next recheck */}
          }
        }
      }
    })()
    if(forget&&b.device){
      if(b.deviceServer){
        b.forget=false;b.clearDamaged=false
        try{revokeRecord(b.device,clearDamaged)}catch(error){return closing.then(()=>{throw error})}
      }
      else { b.forget=true; if(clearDamaged)b.clearDamaged=true } // withdraw only if this pending bind actually wins the pipe
    }else if(forget&&b.unreadableGrant&&deviceDir){
      // Losing a file read is not a revocation. Only an explicit owner action
      // marks the old id, and it may never remove a replacement record.
      const record=loadDevice(deviceDir)
      try{
        if(record?.id===b.unreadableGrant)forgetDeviceInHost(deviceDir,record)
        if(clearDamaged&&hasUnreadableDeviceRecord(deviceDir))clearDevice(deviceDir,undefined,{skipAcp:true,damagedOnly:true})
        if(hasUnreadableDeviceRecord(deviceDir))throw Error('DEVICE_RECORD_UNREADABLE')
      }catch{
        const failure=cleanupFailed(b.unreadableGrant)
        return closing.then(()=>{throw failure})
      }
    }
    return closing
 }
 function disable(id:string,forget=false,clearDamaged=false){
    const b=bySession.get(id)
    if(b)return closeBinding(b,forget,'BRIDGE_CLOSED',clearDamaged)
    return Promise.resolve()
 }
 /** Remove one name's stored Desktop grant by identity, or its damaged record. Never an ACP record. */
 function dropProfileRecord(dir:string,profile:string){
   const record=loadDevice(dir,profile)
   if(record)revokeRecord(new DeviceBinding(dir,record,profile))
   else if(hasUnreadableDeviceRecord(dir,profile))clearDevice(dir,profile,{skipAcp:true,damagedOnly:true})
 }
 // The panel quotes this mark back, so a click can only reach the record its owner was looking at. Keyed for this run
 // of the host alone: it says nothing about the grant, and after a restart an old panel has to look again.
 const markKey=randomBytes(32)
 const profileMark=(profile:string,tag:string)=>createHmac('sha256',markKey).update(profile+'\n'+tag).digest('base64url').slice(0,22)
 function resolveConnectorRuntime(){
   let cli:string|undefined,node:string|undefined
   try{
     const source=ownData(options,'connectorCliPath')
     const path=typeof source==='function'?source():source
     if(isSafeConnectorCliPath(path))cli=path
     if(cli){
       const runtime=ownData(options,'connectorNodePath')
       const n=typeof runtime==='function'?runtime():runtime
       if(isSafeConnectorNodePath(n,cli))node=n
     }
   }catch{/* Unavailable connector does not block the panel. */}
   return {connectorCliPath:cli,connectorNodePath:node,...resolvePanelDshHome(deviceDir)}
 }
 /** The conversation one tool's saved access belongs to. */
 const holderOf=(profile:string)=>deviceDir===undefined?undefined:loadDevice(deviceDir,profile)?.sessionId
 const clientConfigs=createClientConfigController({markKey,resolveRuntime:resolveConnectorRuntime,holder:holderOf})
 /** The owner's panel removes one named Desktop record, the very one it showed: its connections, its jobs and its file,
  * no one else's. Repeating it is harmless. A record that has changed since is kept, and the panel must look again. */
 async function revokeProfile({profile,mode,version}:Extract<BridgeAction,{kind:'revoke-profile'}>):Promise<BridgeView['revokedProfile']>{
   assertDeviceProfile(profile)
   if(!port.live||!deviceDir||!canUseRememberedHost(ctx)){
     throw Object.assign(Error('REMEMBER_NOT_AVAILABLE'),{code:'REMEMBER_NOT_AVAILABLE'})
   }
   const live=byProfile.get(profile)
   const gone=deviceStateTag(deviceDir,profile)==='none'
   // undefined for an ACP record or a link too, so neither can ever match.
   const record=gone?undefined:readProfileRecord(deviceDir,profile)
   const asked=record!==undefined&&profileMark(profile,record.tag)===version&&mode===(record.summary.unreadable?'cleanup':'revoke')
   // The connection of the grant shown ends at once, even if its file has been replaced or then cannot be deleted.
   // That too takes a click on Revoke, and closing alone never touches a file: only `asked` may remove one.
   const own=mode==='revoke'&&live?.device!==undefined&&profileMark(profile,deviceTag(live.device.device))===version
   const closing=live&&(gone||asked||own)?closeBinding(live,asked,'PAIR_REVOKED'):undefined
   // Only now, before anything is awaited, and only this record: the name may belong to another once the pipes are closed.
   let left=false
   if(asked)try{
     if(record.device)revokeRecord(new DeviceBinding(deviceDir,record.device,profile))
     else clearDevice(deviceDir,profile,{damagedOnly:true})
   }catch{left=true}
   const [closed]=await Promise.allSettled([closing])
   if(!gone&&!asked)throw Object.assign(Error('STALE_PROFILE_VIEW'),{code:'STALE_PROFILE_VIEW'})
   if(left)throw cleanupFailed()
   if(closed.status==='rejected'&&(closed.reason as {code?:unknown}|undefined)?.code!=='DEVICE_CLEANUP_FAILED')throw closed.reason
   // Left out when no one can say any more: the panel then tells the owner to check, rather than that all is well.
   const sessionId=record?.device?.sessionId??live?.id
   if(sessionId!==undefined){
     try{
       const needsReview=mainHolds(sessionId).length>0||Boolean(live?.runner.hasUnwrittenHold(sessionId))
         ?true
         :hasPendingOfflineRecovery(sessionId)
           ?'unknown'
           :false
       return {profile,sessionId,needsReview}
     }catch{
       return {profile,sessionId,needsReview:'unknown'}
     }
   }
 }
 /** The owner's panel gives one more tool its own grant, for the very session that panel belongs to. It only ever adds:
  * a name with a record of any kind (ACP, damaged, a link) keeps it. The record is written once its pipe is open, and
  * whatever fails after that takes it back, so the answer is never half true. */
 let disableEpoch=0
 async function enrollProfile(id:string,profile:string,write:boolean):Promise<void>{
   assertDeviceProfile(profile)
   const epoch=disableEpoch
   return withDeviceLock(async()=>{
     if(disposing||disableEpoch!==epoch)throw closedError()
     const dir=deviceDir
     if(!port.live||!dir||!canUseRememberedHost(ctx)){
       throw Object.assign(Error('REMEMBER_NOT_AVAILABLE'),{code:'REMEMBER_NOT_AVAILABLE'})
     }
     // A work session belongs to T3's grant.
     if(!bySession.has(id)&&[...bySession.values()].some(o=>panelWorkerState(o,id)))throw Error('ACTION_NOT_ALLOWED')
     const usable=()=>{
       const info=agent.inspect(id)
       if(info.available||info.reason==='busy')return
       const code=reasonToCode(info.reason)
       throw Object.assign(Error(code),{code})
     }
     const taken=()=>Object.assign(Error('PROFILE_EXISTS'),{code:'PROFILE_EXISTS'})
     usable()
     if(deviceStateTag(dir,profile)!=='none')throw taken()
     // Named records keep no time. The copy in memory must match the one on disk: its tag is what a later click names.
     const {rememberedAt:_,...device}=createDeviceRecord(id,write,now)
     const binding=new DeviceBinding(dir,device,profile)
     let saved=false
     try{
       await enable(id,'remembered',binding,()=>{
         if(disposing||disableEpoch!==epoch)throw closedError()
         usable() // The owner may have changed the session while the pipe was opening.
         try{writeDeviceRecord(dir,device,{profile,strictAtomic:true})}
         catch(error){throw (error as NodeJS.ErrnoException).code==='EEXIST'?taken():error}
         saved=true
       })
     }catch(error){
       const b=byProfile.get(profile)
       if(b?.device===binding)await closeBinding(b).catch(()=>{})
       if(saved)revokeRecord(binding)
       // The system's own errors name the pipe or the file, and so the grant's id or a path. Only our codes go on.
       if(journalBusy(error)||error instanceof Error&&/^[A-Z][A-Z_]+$/.test(error.message))throw error
       throw Object.assign(Error('PROFILE_NOT_SAVED'),{code:'PROFILE_NOT_SAVED'})
     }
   })
 }
 /** Connected and usable right now: a pipe may open while the journal is still locked. Read from the grant itself, so one
  * withdrawn or replaced on disk is never still called connected. */
 function profileConnected(profile:string){
   const b=byProfile.get(profile)
   return !!b&&b.ready&&!b.closed&&!!b.device&&b.device.peers.size>0&&b.device.current()
 }
 /** Machine-wide, like the grants. An unsafe profiles folder grants nothing and has nothing to show. */
 function profileRows():RememberedProfileView[]{
   if(!port.live||!deviceDir||!canUseRememberedHost(ctx))return []
   try{return listProfileRecords(deviceDir).map(({summary,tag})=>({...summary,version:profileMark(summary.profile,tag),
     ...(summary.unreadable?{}:{connected:profileConnected(summary.profile)})}))}catch{return []}
 }
 /** Only the explicit panel switch revokes all named Desktop clients on this computer.
  * Start every stop before awaiting any pipe, then include cold records without a listener. */
 async function disableBridge(id:string){
   disableEpoch++
   const stops=[disable(id,true,true)]
   let failed=false
   if(port.live&&deviceDir&&canUseRememberedHost(ctx)){
     for(const b of byProfile.values())stops.push(closeBinding(b,true,'BRIDGE_CLOSED',true))
     try{
       for(const profile of deviceProfileNames(deviceDir)){
         try{dropProfileRecord(deviceDir,profile)}catch{failed=true}
       }
     }catch{failed=true}
   }
   const results=await Promise.allSettled(stops)
   for(const result of results)if(result.status==='rejected')throw result.reason
   if(failed)throw cleanupFailed()
   if(!disposing&&hasPendingOfflineRecovery(id))await recoverOfflineProfiles(false,id,true)
 }
 function arm(b:Binding){
   clearTimeout(b.deadline)
   if(!b.peer)return
   const remain=limitOf(b.peer)-now()
   if(remain<=0){expireManual(b);return}
   b.deadline=setTimeout(()=>arm(b),remain);b.deadline.unref()
 }
 function permit(b:Binding,peerId:string,touch=false,sourceDevice?:DeviceBinding):{write:boolean;code:string;extended:boolean}{
   if(!b.ready||b.closed)throw Error('UNPAIRED')
   if(sourceDevice){
     if(b.device!==sourceDevice)throw Error('E_LINK_REVOKED')
     expireManual(b)
     return {write:sourceDevice.authorize(peerId),code:'',extended:false}
   }
   const p=b.peer
   expireManual(b)
   if(p?.id===peerId&&b.peer!==p)throw Error('PAIR_EXPIRED')
   if(!p||b.closed||p.id!==peerId)throw Error('UNPAIRED')
   // T3 reconnected and is at work here: what its dropped link sent is not idle either (its absolute limit still holds).
   if(touch){p.last=now();for(const g of b.parted?.values()??[])g.grant.last=p.last;arm(b)}
   return p
 }
 /** The owner's switch: T3 may name the folder of a new work session. It holds the id of the remembered grant it was
  * turned on for, so it ends with that grant however that is revoked; binding another session hands it on. */
 let foldersFor:string|undefined
 const foldersSet=(b:Binding)=>foldersFor!==undefined&&b.device?.device.id===foldersFor
 function foldersOn(b:Binding){return foldersSet(b)&&parallelOn(b)}
 /** Parallel applies only to a remembered grant that may send, with the owner's switch on (max 0 is off). */
 function parallelOn(b:Binding){
   return !!b.workers&&!!b.device&&b.device.current()&&b.device.write&&b.ready&&!b.closed&&!disposing
     &&!!b.parallel?.enabled&&(b.parallel?.max??0)>0
 }
 /** Idle 30 minutes: archive and unload, unless it runs, waits, awaits the owner's review, or holds delegated subagents. */
 function sweepWorkers(b:Binding,reviews=db.pendingReviews(b.runner.scope)){
   const use=b.runner.sessionsInUse()
   return b.workers?.sweep(s=>use.running.has(s)||use.queued.has(s)||reviews.has(s)||hasDelegated(s),
     // T3 may have sent there while its history was read.
     s=>{const u=b.runner.sessionsInUse();return u.running.has(s)||u.queued.has(s)||db.pendingReview(b.runner.scope,s)!==undefined||hasDelegated(s)})
 }
 function slotsOf(b:Binding){return parallelOn(b)?effectiveLimit(b.parallel!,port.flashTotal?.(b.id),b.runner.ownerBusy()?1:0):0}
 function parallelView(b:Binding|undefined,info:DesktopInspection,hostInfo:BridgeView['host']){
   if(!b?.workers)return undefined
   const counts=b.runner.workerCounts()
   // 0 whenever `sessionId:"new"` would be refused (ensureWorkerSourceAvailable). A session DSH has not opened yet is opened by the submit.
   const refused=port.live&&(!hostInfo?.flashAvailable||!info.available&&info.reason!=='busy'&&info.reason!=='session-not-live')
   return {enabled:!!b.parallel?.enabled,max:b.parallel?.max??0,effective:refused?0:slotsOf(b),available:!!b.device?.current()&&!!b.device?.write,...counts,
     // Only the session the grant is bound to shows the switch.
     ...(b.device?{folders:foldersSet(b)}:{})}
 }
 function ensureAvailable(id:string) {
   const info=agent.inspect(id)
   // Waiting for the session does not help a Smart Flash that has to be updated first.
   if(info.busy&&info.reason!=='smart-flash-outdated')throw Error('SESSION_BUSY')
   if(!info.available){
     throw Object.assign(Error('SESSION_NOT_READY'),{code:reasonToCode(info.reason)})
   }
   return info
 }
 /** For `sessionId:"new"`: main session may be busy, but missing Smart Flash, bypass permission,
  * exhausted quota or unsupported effort must be refused immediately without queueing. */
 function ensureWorkerSourceAvailable(id:string) {
   const info=agent.inspect(id)
   if(!info.available&&info.reason!=='busy'){
     throw Object.assign(Error('SESSION_NOT_READY'),{code:reasonToCode(info.reason)})
   }
   return info
 }
 function canReconnect(id:string){
   const info=agent.inspect(id)
   return info.available||info.reason==='busy'
 }
 /** Open a dedicated remembered-device pipe on `b` sharing `b.runner` without disturbing manual pairing. */
 function openDeviceListener(b:Binding,device:DeviceBinding):Promise<LocalListener>{
   const listen=options.listenDevice??listenLocal
   return listen({
     name:device.name,
     deviceKey:device.key,
     lane:defaultLocalLinkLane,
     onPair:async({id})=>!b.closed&&!disposing&&device.accept(id),
     handle:(peer,body,signal)=>remote(b,peer,body,signal,device).catch(publicError),
     onDisconnect:(peer,reason)=>{
       if(device.peers.delete(peer)){
         if(!device.peers.size&&!b.peer)b.lastLink={reason:reason==='client-closed'?'client-closed':'link-lost',endedAt:now()}
       }
     },
   },{maxPeers:REMEMBERED_MAX_PEERS,maxPending:REMEMBERED_MAX_PEERS,...(port.live?{pairTimeoutMs:LIVE_PAIR_TIMEOUT_MS}:{})})
 }
 /** Named grants cover only the enrolled main session. No T3 workers, folders or
  * parallel settings. Authorize each request against disk and stop active turns
  * on deletion even if no client is connected or a watch event is missed. */
 function watchProfile(b:Binding){
   let confirming=false
   const check=()=>{
     const dev=b.device
     if(confirming||!currentOwner(b)||!dev||dev.current())return
     confirming=true
     setTimeout(()=>{
       confirming=false
       if(!currentOwner(b)||b.device!==dev||dev.current())return
       dev.withdraw()
       void closeBinding(b,false,'PAIR_REVOKED').catch(()=>{})
     },50).unref()
   }
   if(deviceDir)try{
     b.watcher=watch(profileDirectory(deviceDir,b.profile),{persistent:false},check)
     b.watcher.on('error',check)
   }catch{/* the fallback still reads */}
   b.guard=setInterval(check,500);b.guard.unref()
 }
 /** Attach per-session Workers and background timers for a remembered grant (isolated to `b.runner.scope`). */
 function ensureWorkers(b:Binding){
   if(!b.device||!port.live||!b.ready||!b.releaseScope||b.closed||disposing)return
   if(!b.workers){
     b.workers=new Workers({db,scope:b.runner.scope,main:b.id,agent,now,signal:b.recovery.signal,host:workerHost(),
       syncPick:sid=>port.followPick?.(sid,b.id),folders:()=>foldersSet(b)})
     foldersFor??=db.setting(port.scope,'folders')
     b.parallel=parseSetting(db.setting(b.runner.scope,'parallel'))
   }
   const workers=b.workers
   if(!b.kicker){
     b.kicker=setInterval(()=>{
       if(!currentWorkers(b,workers))return
       if(b.runner.workerCounts().queued>0)b.runner.kick()
       void sweepWorkers(b)
     },10_000);b.kicker.unref()
   }
   // 0.2.21: queued jobs start as soon as Smart Flash says there is room; the 10 s look stays for an older one.
   b.capacity??=port.onCapacity?.(()=>{if(currentWorkers(b,workers)&&b.runner.workerCounts().queued>0)b.runner.kick()})
   if(!b.guard){
     // Watched, with a 500 ms read as the fallback; a miss is read again 50 ms later before it counts.
     let confirming=false
     const check=(delegated:boolean)=>{
       if(!currentWorkers(b,workers)||confirming)return
       const dev=b.device
       if(!dev){clearInterval(b.guard);b.guard=undefined;b.watcher?.close();b.watcher=undefined;return}
       const use=b.runner.sessionsInUse()
       if(!use.running.size&&!use.queued.size&&!b.runner.workerCounts().queued&&!delegated)return
       confirming=true
       setTimeout(()=>{
         confirming=false
         if(!currentWorkers(b,workers)||b.device!==dev||dev.current())return
         const hadManual=!!b.peer
         void detachDevice(b,false,'PAIR_REVOKED')
         // detachDevice stops what this grant sent; with no manual grant left at all, everything in flight stops.
         if(!hadManual&&!b.parted?.size)b.runner.interrupt('PAIR_REVOKED')
       },50).unref()
     }
     const guard=(periodic:boolean)=>{
       if(!currentWorkers(b,workers))return
       const revoked=!b.device?.current()
       // A restored child can be absent from the active index until its first step.
       const tasks=taskGuard(revoked?root=>root===b.id||workers.known(root):undefined)
       const ids=new Set(workers.list().filter(w=>w.state==='active').map(w=>w.sessionId))
       let delegated=tasks.roots.has(b.id)
       // Parked children and pending completions count even after the worker left the cache.
       for(const root of tasks.roots){
         if(root===b.id||(!ids.has(root)&&!workers.known(root)))continue
         delegated=true
         ids.add(root)
       }
       if(revoked)check(delegated)
       if(periodic)narrowWorkers(b,ids,tasks.stopWider)
     }
     if(deviceDir)try{b.watcher=watch(deviceDir,{persistent:false},()=>guard(false));b.watcher.on('error',()=>{})}catch{/* the fallback still reads */}
     b.guard=setInterval(()=>guard(true),500);b.guard.unref()
   }
 }
 async function remote(b:Binding,peerId:string,input:unknown,signal?:AbortSignal,sourceDevice?:DeviceBinding){
   assertCommand(input)
   if(sourceDevice&&!b.ready){
     if(b.closed||disposing)throw closedError()
     if(b.device!==sourceDevice)throw Error('E_LINK_REVOKED')
     sourceDevice.authorize(peerId)
     await resumeRemembered(b)
   }
   // Health is a check, not use: it never extends an ordinary grant's idle time.
   const peer=permit(b,peerId,input.kind!=='health',sourceDevice)
   const workers=sourceDevice?b.workers:undefined
   const write=peer.write
   const isMainSession=input.kind==='submit'&&input.sessionId===b.id
   const target=input.kind==='submit'&&!isMainSession?input.sessionId:undefined
   /** The work session is, or is to be, in a folder T3 named. */
   const inFolder=input.kind==='submit'&&(input.cwd!==undefined||target!==undefined&&target!=='new'&&b.workers?.folderOf(target)!==undefined)
   if(input.kind==='submit'&&!write)throw Error('READ_ONLY')
   if(input.kind==='submit')assertNoHostReference(input.text)
   // Confirm ownership before replaying or checking sessionId so callers cannot probe jobs outside this link.
   const jobSession=(job:{id:string;sessionId?:string;boundSession?:string})=>job.sessionId??job.boundSession??b.runner.pendingSession(job.id)
   const ownsJob=(job:{id:string;sessionId?:string;boundSession?:string})=>{
     const sid=jobSession(job)
     if(sid!==undefined)return sid===b.id||(sourceDevice!==undefined&&b.workers?.known(sid)===true)
     return !(!sourceDevice&&b.runner.separatesWorkers)
   }
   const existing=input.kind==='submit'?db.getByRequest(b.runner.scope,input.requestId):undefined
   const replayKnown=existing!==undefined&&ownsJob(existing)
   let unreserve:(()=>void)|undefined
   let result:unknown
   try{
     if(input.kind==='submit'&&target!==undefined){
       // Manual pairings never open new work sessions, but replaying an already-registered
       // main-session requestId with "new" still returns its original receipt.
       if(!sourceDevice&&!(replayKnown&&target==='new'))throw Error('PARALLEL_OFF')
       if(input.text.trimStart().startsWith('/'))throw Error('ACTION_NOT_ALLOWED')
       if(target!=='new'&&!b.workers?.known(target))throw Error('BOUND_SESSION_ONLY')
       // Same number, same text: the original receipt, unless a concrete different session was named.
       if(!replayKnown){
         if(existing||b.runner.requestUsedElsewhere(input.requestId))throw Error('REQUEST_USED_ELSEWHERE')
         if(!parallelOn(b))throw Error('PARALLEL_OFF')
         if(inFolder&&!foldersOn(b))throw Error('FOLDERS_OFF')
         // Told now, not at its turn in the queue (where it is looked at again).
         if(input.cwd!==undefined)workFolder(input.cwd)
         if(target!=='new'){
           if(b.workers!.state(target)==='owner')throw Error('OWNER_JOINED')
           if(!b.workers!.usable(target))throw Error('BOUND_SESSION_ONLY')
           const review=db.pendingReview(b.runner.scope,target)
           if(review)throw reconcileError(review)
           const use=b.runner.sessionsInUse()
           // 0.2.21 (T2-2): taken over is told before busy: the owner speaking there is not a busy session.
           if(use.running.has(target)||use.queued.has(target)){
             await b.workers!.checkOwner(target,b.workers!.host.userMessageIds?0:db.countSent(b.runner.scope,target))
             throw Error('SESSION_BUSY')
           }
           // Hold the target work session against concurrent cleanup/sweep until runner.submit() queues it.
           unreserve=b.workers!.reserve(target)
         }else if(b.runner.workerQueueFull(peerId))throw Error('QUEUE_FULL')
         // The owner's session first: a new one copies its directory, model and permission from it, a stored one is held
         // to them. After DSH restarts it is not loaded until someone uses it, and this may be the first who does.
         await sourceDevice!.activate(ctx)
         permit(b,peerId,false,sourceDevice)
         if(target==='new'){
           ensureWorkerSourceAvailable(b.id)
           const refusal=b.workers?.host.directoryOf?.(b.id).refusal
           if(refusal)throw Error(refusal)
         }
         else{
           // Every turn the bridge started there was one user message of its own.
           // Counted per session in the journal: however many jobs came since (0.2.20).
           if(!workers||!currentWorkers(b,workers))throw Error('E_LINK_REVOKED')
           await workers.prepare(target,workers.host.userMessageIds?0:db.countSent(b.runner.scope,target))
           permit(b,peerId,false,sourceDevice)
           if(!currentWorkers(b,workers))throw Error('E_LINK_REVOKED')
           ensureAvailable(target)
         }
       }
     }else if(input.kind==='submit'){
       if(input.text.trimStart().startsWith('/'))throw Error('ACTION_NOT_ALLOWED')
       if(!replayKnown){
         if(existing||b.runner.requestUsedElsewhere(input.requestId))throw Error('REQUEST_USED_ELSEWHERE')
         if(sourceDevice){
           if(hasPendingOfflineRecovery(b.id)){
             await recoverOfflineProfiles(true,b.id,true)
             permit(b,peerId,false,sourceDevice)
           }
           assertMainReviewClear(b)
           await sourceDevice.activate(ctx)
           permit(b,peerId,false,sourceDevice)
         }
         ensureAvailable(b.id)
         if(hasPendingOfflineRecovery(b.id)){
           await recoverOfflineProfiles(true,b.id,true)
           permit(b,peerId,false,sourceDevice)
           ensureAvailable(b.id)
         }
         assertMainReviewClear(b)
         if(b.profile!==undefined&&db.priorProfileRequest(b.runner.scope,b.profile,b.id,input.requestId)){
           throw Error('REQUEST_USED_ELSEWHERE')
         }
       }
     }
     const access:WorkerAccess|undefined=workers&&{
       target:sid=>sid==='new'?undefined:sid,
       owns:sid=>workers.known(sid),
     }
     // 0.2.21: for a job already running. A manual grant ends when the owner withdraws it or it runs out, not
     // when its link drops: T3 may reconnect and read the result. Dropped or not, its own limits hold.
     const granted=()=>{
       if(!b.ready||b.closed)return false
       if(sourceDevice)return b.device===sourceDevice&&sourceDevice.write&&sourceDevice.current()
       const p=b.peer?.id===peerId?b.peer:b.parted?.get(peerId)?.grant
       return !!p&&p.write&&now()<limitOf(p)
     }
     // mayDispatch may answer a refusal code for a work session (0.2.20); the runner records it.
     const grantScope=sourceDevice?.profile===undefined?undefined:sourceDevice.scopeFor('local','in')
     const options:Omit<JobsOptions,'mayDispatch'>&{workers?:WorkerAccess;mayDispatch:(sid?:string)=>boolean|string}={desktop:true,live:port.live,canWrite:write,sessionId:b.id,signal,workers:access,from:peerId,grantScope,
       mayDispatch:Object.assign((sid?:string)=>{
         if(!b.ready||b.closed)return false
         if(target===undefined&&(otherHold(b)||hasPendingOfflineRecovery(b.id)))return 'SESSION_MUST_RECONCILE'
         // A work-session job also needs parallel still on, and the session it sends to (a new one once
         // created) still the bridge's and no more permissive than the owner's session right now.
         if(target!==undefined){
           if(!sourceDevice||b.device!==sourceDevice||b.workers!==workers||!parallelOn(b))return false
           if(inFolder&&!foldersOn(b))return 'FOLDERS_OFF'
           const s=target==='new'?sid:target
           // The last look at the start gate: same permission and directory as the owner's session, loaded,
           // not archived, nothing from the owner waiting in it.
           if(s!==undefined){const refusal=b.workers?b.workers.ready(s):'WORKER_UNAVAILABLE';if(refusal)return refusal}
         }
         // A remembered grant outlives a client socket; a manual grant belongs only to this peer.
         if(sourceDevice)return b.device===sourceDevice&&sourceDevice.write&&sourceDevice.current()
         const p=b.peer
         return !!p&&p.id===peerId&&p.write&&now()<limitOf(p)
       },{granted,by:grantScope??(sourceDevice?'device':peerId)}),route:async pick=>{
       if(pick!==undefined){
         if(sourceDevice){await sourceDevice.activate(ctx); permit(b,peerId,false,sourceDevice)}
         ensureAvailable(b.id)
       }
       return port.route(b.id,pick,write)
     }}
     if(input.kind==='submit'&&isMainSession){
       // Explicit main sessionId (not omitted) must match the original job's session once assigned.
       const prior=existing??db.getByRequest(b.runner.scope,input.requestId)
       if(prior&&!ownsJob(prior))throw Error('REQUEST_USED_ELSEWHERE')
       const origin=prior?jobSession(prior):undefined
       if(origin!==undefined&&origin!==b.id)throw new JobStoreError('conflict','requestId is already registered in another session')
     }
     const command=input.kind==='submit'&&input.sessionId!==undefined&&(isMainSession||(!access&&replayKnown&&target==='new'))
       ?{kind:'submit' as const,requestId:input.requestId,text:input.text}
       :input
     result=await jobs(b.runner,command,options as JobsOptions)
   }finally{
     unreserve?.()
   }
   // Nothing initiated before revocation may deliver a delayed result afterwards.
   permit(b,peerId,false,sourceDevice)
   if(input.kind==='health'&&port.live&&result&&typeof result==='object'){
     const seen=agent.inspect(b.id)
     // A remembered grant opens its session as it submits (DSH was restarted), unless that is sure to be refused.
     const unopened=sourceDevice!==undefined&&seen.reason==='session-not-live'
     const refusal=unopened?agent.unopened?.(b.id):undefined
     const info=refusal===undefined?seen:{...seen,reason:refusal}
     const host=inspectHost(ctx)
     const view=parallelView(b,info,host)
     if(hasPendingOfflineRecovery(b.id)){
       await recoverOfflineProfiles(false,b.id,true)
       permit(b,peerId,false,sourceDevice)
     }
     const holds=db.pendingReviews(b.runner.scope)
     const held=holds.has(b.id)||otherHold(b)||hasPendingOfflineRecovery(b.id)||db.mainReviews(b.id).length>0
     const review=sourceDevice?workerReviews(b,holds).size:0
     const parallel={enabled:parallelOn(b),max:view?.effective??0,running:view?.running??0,queued:view?.queued??0,folders:foldersOn(b),
       ...(view?.waiting?{waiting:view.waiting}:{}),...(view?.stopping?{stopping:view.stopping}:{}),
       ...(review?{review}:{})}
     const sessionState=held?'review-required':info.reason
     // For whoever wants to close DSH (an upgrade), not for sending: another conversation at work holds nothing up here.
     const bridgeBusy=allBindings().some(other=>!other.closed&&other.runner.hasInFlight())
     const dshBusy=bridgeBusy?true:agent.working?.()
     let waitingForUser:'approval'|'question'|'other'|undefined
     let waitingNoClient:true|undefined
     try{
       const rawWaiting=agent.pendingInput?.(b.id)
       if(rawWaiting==='approval'||rawWaiting==='question'||rawWaiting==='other'){
         waitingForUser=rawWaiting
         if(agent.hasLiveClient?.()===false)waitingNoClient=true
       }
     }catch{/* ignore */}
     // A held turn may have left a child or command that can still wake the parent.
     const reportBusy=held&&write&&(info.busy===true||info.available&&info.busy===false&&reviewActivity(b.id)==='idle')
     const availableLines=port.availableLines?.(b.id)
     const hostCompat=caps.snapshot(b.id)
     return {...result,...host,hostCompat,canSendNow:write&&(info.available&&!info.busy||unopened&&refusal===undefined)&&!held&&host.flashAvailable,
       ...(reportBusy?{sessionBusy:info.busy}:{}),
       ...(dshBusy===undefined?{}:{dshBusy}),
       ...(waitingForUser===undefined?{}:{waitingForUser}),
       ...(waitingNoClient?{waitingNoClient}:{}),
       ...(sessionState&&/^[a-z-]{1,55}$/.test(sessionState)?{sessionState}:{}),parallel,
       ...(info.officialBalanceServesT3===undefined?{}:{officialBalanceServesT3:info.officialBalanceServesT3}),
       // Told to the connector as it connects: this plugin itself keeps T3 tasks on subscription quota.
       subscriptionOnly:true,
       ...(availableLines===undefined?{}:{availableLines}),
       ...(peer.extended?{extended:true}:{})}
   }
   return result
 }
 /** `save` writes the record of a new grant: after its pipe is open, before anything relies on it. */
 async function enable(id:string,alias:string,device?:DeviceBinding,save?:()=>void){
   const name=alias.trim()
   if(!name||[...name].length>32||/\p{C}/u.test(name)||/^(?:(?:sk|pk|rk|ghp|gho|github_pat|glpat|xox[abprs])[-_]|AKIA|eyJ|bearer\s)/i.test(name))throw Error('INVALID_ALIAS')
   // The user supplies a label, never the OS pipe name. Preserve non-ASCII
   // names in the panel; the connection id is safe to pass as an MCP argument.
   const prefix=name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'dsh'
   const profile=device?.profile
   if(disposing||registry(profile).has(profile??id))throw Error('ALREADY_ENABLED')
   if(!device)ensureAvailable(id)
   // These callbacks outlive disable. Capture this binding, even if the same main session is enabled again.
   const creators=new WeakMap<AbortSignal,Workers>()
   const scope=device?.profile===undefined?port.scope+id:device.scopeFor('local','in')
   const runner=new Runner(db,scope,{
     // No session named: a "new" job at its turn (only a remembered grant queues those).
     acquire:async(s,job,signal)=>{
       if(s!==undefined)return s
       if(!b.workers||!parallelOn(b))throw Error('PARALLEL_OFF')
       const w=b.workers
       if(signal)creators.set(signal,w)
       return w.open(job?.text??'',job?.cwd,signal)
     },
     // Cancelled before anything was sent: a session it opened goes off the list now (0.2.20).
     // Runner still holds the cancelling job's own lock here. Do not interrupt a queued follow-up or a review.
     release:async(s,signal)=>{
       const w=signal&&creators.get(signal)
       if(w)await w.releaseUnused(s,sid=>b.runner.sessionsInUse().queued.has(sid)?'queued':
         db.pendingReview(b.runner.scope,sid)?'review':undefined)
     },
     // A work session archived since its last look waits as busy: the next look unarchives it (ruling 6).
     busy:s=>agent.inspect(s).busy||(s!==id&&!!b.workers?.host.archived?.(s)),
     // 0.4.108: probe blocking user prompts per active task's actual sessionId (main or independent work session).
     waitingForUser:s=>{
       const kind=agent.pendingInput?.(s)
       if(kind!=='approval'&&kind!=='question'&&kind!=='other')return undefined
       return agent.hasLiveClient?.()===false?{kind,noClient:true as const}:{kind}
     },
     // Round 11: a work-session job re-checks, as late as possible, what continuing in it checks.
     preflight:async s=>{
       const w=b.workers
       if(s===id)return undefined
       if(!w||!currentWorkers(b,w)||!w.known(s))return 'WORKER_UNAVAILABLE'
       const sent=w.host.userMessageIds?0:db.countSent(b.runner.scope,s)
       try{await w.prepare(s,sent);return currentWorkers(b,w)?undefined:'WORKER_UNAVAILABLE'}
       catch(error){
         const msg=error instanceof Error?error.message:''
         return msg==='OWNER_JOINED'||msg==='FOLDERS_OFF'||msg===REMOTE_EXEC_HOST_UNSUPPORTED?msg:'WORKER_UNAVAILABLE'
       }
     },
     run:async(s,text,signal,emit,allowed)=>{
       const w=b.workers
       // 0.2.21: the owner's permission as this T3 turn starts: a later narrowing is seen against it.
       try{
         const r=b.workers?MAIN_RANK[b.workers.host.modeOf(s)??'']:undefined
         if(r!==undefined){
           if(s===id){if((mainRank.get(b)??-1)<r)mainRank.set(b,r)}
           else{const seen=workerRanks.get(b)??new Map<string,number>();workerRanks.set(b,seen);if((seen.get(s)??-1)<r)seen.set(s,r)}
         }
       }catch{/* the watch still reads it */}
       // Keep a work session synced to the main session's pick (also recovers the link after a Flash reload).
       if(s!==id)try{port.followPick?.(s,id)}catch{/* best effort */}
       // The port reports admitted main requests only, and declares this turn as Bridge-dispatched
       // (subscription-only on both main and work sessions, main and auxiliary requests).
       const unsubscribe=port.observe?.(s,(route,endpoint)=>{
         if(!signal.aborted)emit('route',{route,endpoint},false)
       },{subscriptionOnly:true})
       // A wait is journaled but is not progress; telemetry can never fail or hold the turn.
       let unwatch:(()=>void)|undefined
       try{
         unwatch=port.observeWait?.(s,wait=>{
           if(!signal.aborted)emit('wait',wait?{state:'waiting',...wait}:{state:'ended'},false)
         })
       }catch{/* an older or withdrawn Smart Flash reports no waits */}
       // 0.2.21: also reachable by the signal, for an agent wrapper that does not pass `register` on.
       const register=(mid:string)=>emit('message',{id:mid},false)
       messageRegistrars.set(signal,register)
       if(allowed?.by!==undefined)taskGrants.set(signal,allowed.by)
       // 0.2.21: what T3 sends is subscription-only, its subagents too, and those may outlive this turn.
       childWatchers.set(signal,keepOnSubscription)
       try{
         const out=await agent.run(s,text,signal,(type,data)=>{
          // No raw tool or provisional answer is sent through the progress channel.
          const d=data as {delta?:unknown;phase?:unknown}
          if(type==='interaction')emit('interaction',undefined,false)
          else if(type==='text'&&typeof d?.delta==='string'&&d.delta.length>0)emit('text',{chars:d.delta.length})
          else if(type==='progress')emit('progress',{status:d.phase},PROGRESS_PHASES.has(String(d.phase)))
         },s!==id?()=>w&&currentWorkers(b,w)?w.stepGuard(s):'WORKER_UNAVAILABLE'
           // 0.2.21: the owner's session too is checked before every step: the job's own grant still in force.
           :allowed?()=>allowed()?undefined:'PAIR_REVOKED':undefined,
          // 0.2.21: its message id is journaled before DSH sees it (how the owner's lines are told from the bridge's).
          register)
         if(w&&s!==id&&currentWorkers(b,w)){
           // The owner spoke in a work session: it is the owner's from now on.
           if(out.code==='OWNER_JOINED')w.takenOver(s)
           else w.touch(s)
         }
         return out
       }finally{messageRegistrars.delete(signal);unsubscribe?.();try{unwatch?.()}catch{/* already withdrawn */}}
     }
   },{...(port.live?{timeoutMs:JOB_IDLE_MS,maxMs:JOB_MAX_MS}:{}),maxActive:port.live?1+PARALLEL_MAX:1,maxQueued:1,simulation:!port.live,session:id,releaseSlotOnUnconfirmed:port.live===true,
     ...(port.live&&profile===undefined?{workers:{slots:()=>slotsOf(b),maxQueued:WORKER_QUEUE,maxQueuedPerPeer:WORKER_QUEUE_PER_PEER}}:{})})
   const identity=listenerIdentity(prefix)
   const b:Binding={
     reviewBatch:randomUUID(),
     id,alias:device?'':identity.alias,closed:false,ready:false,runner,device,profile,
     releaseScope:db.claimScope(runner.scope),recovery:new AbortController(),
     ...(device?{wasRemembered:true}:{}),
   }
   registry(profile).set(profile??id,b)
   try{
    b.opening=(device
      ? openDeviceListener(b,device).then(async server=>{
          b.deviceServer=server
          if(save){if(b.closed||disposing)throw closedError();save()}
          // Only after binding the advertised pipe may even its first owner recover.
          await restoreJournal(b,true)
        })
      : listenLocal({name:b.alias,
          // Waits park in their own lane, so they never use up status, cancel or health.
          lane:defaultLocalLinkLane,
          onPair:async({id,code})=>{
            if(!b.ready&&!b.closed)await b.opening?.catch(()=>{})
            if(!b.ready||b.closed||disposing)return false
            if(b.pending)return 'busy'
            if(b.peer)return 'already-paired'
            if(!canReconnect(b.id))return false
            return new Promise<boolean>(settle=>{b.pending={id,code,settle}})
          },
          handle:(peer,body,signal)=>{
            const msg=body as {kind?:string;nonce?:string}
            if(msg?.kind==='identity'&&typeof msg.nonce==='string'){
              const p=permit(b,peer)
              return Promise.resolve(identity.prove(msg.nonce,p.code))
            }
            return remote(b,peer,body,signal).catch(publicError)
          },
          onDisconnect:(peer,reason)=>{
            if(b.pending?.id===peer){const req=b.pending;b.pending=undefined;req.settle(false)}
            if(b.peer?.id===peer){
              const p=b.peer
              b.peer=undefined;clearTimeout(b.deadline)
              partManual(b,p)
              b.runner.withdrawDenied()
              b.lastLink={reason:reason==='client-closed'?'client-closed':'link-lost',endedAt:now()}
            }
          },
        // The live host waits up to 10 minutes for the owner; business requests keep their own deadlines.
        },port.live?{pairTimeoutMs:LIVE_PAIR_TIMEOUT_MS}:undefined).then(async server=>{
          b.server=server
          await restoreJournal(b,true)
        }))
    await b.opening
   }catch(error){
     if(!device||!b.deviceServer||b.closed||disposing||!journalBusy(error)||!device.current())await closeBinding(b)
     throw error
   }
 }
 /** Remember this computer for `id` (initial remember, permission change, or switch from another session).
  * Only reachable via DSH owner panel RPC (`BridgeRemote`); never via T3 wire commands. */
 function rememberInPanel(id:string,allowSend:boolean,expectedVersion?:number):Promise<void>{
   return withDeviceLock(async()=>{
     if(disposing)throw closedError()
     if(!port.live||!deviceDir||!canUseRememberedHost(ctx)){
       throw Object.assign(Error('REMEMBER_NOT_AVAILABLE'),{code:'REMEMBER_NOT_AVAILABLE'})
     }
     // 0.2.21 (T3-1): a request that names no version is a stale view too: it cannot prove it saw the latest.
     // (Revoking, forgetInPanel, never looks at the version: a stale panel can always revoke.)
     if(expectedVersion===undefined||expectedVersion!==currentRememberVersion()){
       throw Object.assign(Error('STALE_REMEMBER_VIEW'),{code:'STALE_REMEMBER_VIEW'})
     }
     const state=bySession.get(id)
     if(!state||!state.ready||state.closed)throw Object.assign(Error('NOT_ENABLED'),{code:'NOT_ENABLED'})
     const info=agent.inspect(id)
     // live-agent evaluates permission mode before busy, so `busy` proves compliance while running.
     if(!info.available&&info.reason!=='busy'){
       const code=reasonToCode(info.reason)
       throw Object.assign(Error(code),{code})
     }
     if(!db.hasCompletedJob(state.runner.scope,id)){
       throw Object.assign(Error('CONFIRMED_LIVE_JOB_REQUIRED'),{code:'CONFIRMED_LIVE_JOB_REQUIRED'})
     }
     // Reconfirming a live grant must not detach its peers or interrupt their jobs.
     if(state.device?.write===allowSend&&state.device.current())return
     // Prepare in memory and open the new listener BEFORE touching disk, so a listener failure
     // or mid-await refusal leaves any prior grant on disk and in memory completely intact.
     const nextDevice=prepareDeviceInHost(deviceDir,{sessionId:id,write:allowSend,now})
     const nextBinding=new DeviceBinding(deviceDir,nextDevice)
     let nextServer:LocalListener
     try{
       nextServer=await openDeviceListener(state,nextBinding)
     }catch(error){
       nextBinding.withdraw()
       throw error
     }
     // Second check after the await: a disable, close, stale view, or a switch to a non-compliant
     // permission mode (danger-full-access / unverified) during listener open leaves disk untouched.
     const recheck=agent.inspect(id)
     const refused=!recheck.available&&recheck.reason!=='busy'
     const staleAfterAwait=expectedVersion!==currentRememberVersion()
     if(state.closed||disposing||refused||staleAfterAwait){
       nextBinding.withdraw()
       await nextServer.close().catch(()=>{})
       if(state.closed||disposing)throw closedError()
       if(staleAfterAwait)throw Object.assign(Error('STALE_REMEMBER_VIEW'),{code:'STALE_REMEMBER_VIEW'})
       const code=reasonToCode(recheck.reason)
       throw Object.assign(Error(code),{code})
     }
     // The same owner moving a grant still in force (another session, or what it may do): its folder switch moves along.
     const handOn=[...bySession.values()].some(other=>foldersSet(other)&&other.device!.current())
     try{
       commitDeviceInHost(deviceDir,nextDevice,{now})
     }catch(error){
       nextBinding.withdraw()
       await nextServer.close().catch(()=>{})
       throw error
     }
     // Detach any earlier remembered grant across all bindings (same session permission change or switch from another session).
     // Work sessions on an old session never move to the new session, and any queued/running work-session tasks stop immediately.
     const previous=[...bySession.values()].filter(other=>other.device!==undefined)
     for(const other of previous){
       await detachDevice(other,false)
     }
     state.reviewBatch=randomUUID()
     state.device=nextBinding
     state.unreadableGrant=undefined
     state.deviceServer=nextServer
     state.wasRemembered=true
     bumpRememberVersion()
     if(handOn){
       foldersFor=nextDevice.id
       try{db.withoutBusyWait(()=>db.setSetting(port.scope,'folders',nextDevice.id))}catch{/* on for this run; off after a restart */}
     }
     ensureWorkers(state)
     state.runner.kick()
   })
 }
 /** Revoke the remembered device grant immediately while keeping the session's bridge enabled so it can be re-remembered. */
 function forgetInPanel(id:string,cleanupVersion?:number):Promise<void>{
   return withDeviceLock(async()=>{
     if(disposing)throw closedError()
     if(!port.live||!deviceDir||!canUseRememberedHost(ctx)){
       throw Object.assign(Error('REMEMBER_NOT_AVAILABLE'),{code:'REMEMBER_NOT_AVAILABLE'})
     }
     const cur=bySession.get(id)
     const recorded=activeRememberedDevice()
     // The retry is scoped to one failed delete. Unlike the owner's normal
     // emergency revoke it cannot withdraw a new listener, even in this session.
     if(cleanupVersion!==undefined){
       if(cleanupVersion!==currentRememberVersion()||!recorded||recorded.id!==revokedId||recorded.sessionId!==id){
         throw Object.assign(Error('STALE_REMEMBER_VIEW'),{code:'STALE_REMEMBER_VIEW'})
       }
       try{forgetDeviceInHost(deviceDir,recorded)}catch{throw cleanupFailed(recorded.id)}
       if(hasUnreadableDeviceRecord(deviceDir))throw cleanupFailed(recorded.id)
       bumpRememberVersion()
       return
     }
     // A disabled session can clean up its own leftover record. An old
     // confirmation there must never detach a later grant in another session.
     if((!cur||cur.closed)&&recorded&&recorded.sessionId!==id){
       throw Object.assign(Error('STALE_REMEMBER_VIEW'),{code:'STALE_REMEMBER_VIEW'})
     }
     const holders=[...bySession.values()].filter(other=>other.device!==undefined)
     for(const other of holders){
       await detachDevice(other,true,'PAIR_REVOKED',true)
     }
     // Also clear a cold-session or damaged record on disk.
     try{forgetDeviceInHost(deviceDir)}catch{throw cleanupFailed(recorded?.id??cur?.unreadableGrant)}
     bumpRememberVersion()
     if(cur&&!cur.closed)cur.wasRemembered=true
   })
 }
 function activeRememberedDevice():Device|undefined{
   if(!port.live||!deviceDir||!canUseRememberedHost(ctx))return undefined
   for(const b of bySession.values()){
     if(!b.closed&&b.device?.current())return b.device.device
   }
   return loadDevice(deviceDir)
 }
 function sessionLabelOf(sid:string):string|undefined{
   try{
     const s=ctx.sessions.get(sid as SessionId) as {header?:{title?:unknown};title?:unknown}|undefined
     const raw=typeof s?.header?.title==='string'?s.header.title:typeof s?.title==='string'?s.title:undefined
     const name=[...raw?.trim()??'']
     return name.length>64?name.slice(0,63).join('').trimEnd()+'…':name.join('')||undefined
   }catch{return undefined}
 }
 function buildRememberView(id:string,info:ReturnType<DesktopAgent['inspect']>,current:Binding|undefined):RememberView|undefined{
   if(!port.live||!deviceDir||!canUseRememberedHost(ctx))return undefined
   const dev=activeRememberedDevice()
   const unreadableRecord=!dev&&hasUnreadableDeviceRecord(deviceDir)
   const cleanupPending=dev!==undefined&&dev.id===revokedId
   const unverified=dev!==undefined&&dev.id===uncheckedId&&!cleanupPending
   // Another session's panel only learns how many tasks wait in the main one, and only while this very grant serves it.
   const owner=dev&&dev.sessionId!==id&&!cleanupPending&&!unverified?bySession.get(dev.sessionId):undefined
   const pendingReviewCount=owner?.ready&&owner.device?.device===dev?reviewTotal(owner):0
   const grant:RememberGrantView|undefined=dev?{
     sessionId:dev.sessionId,
     ...(sessionLabelOf(dev.sessionId)?{sessionLabel:sessionLabelOf(dev.sessionId)}:{}),
     isCurrentSession:dev.sessionId===id,
     write:dev.write,
     ...(dev.rememberedAt!==undefined?{rememberedAt:dev.rememberedAt}:{}),
     ...(pendingReviewCount>0?{pendingReviewCount}:{}),
   }:undefined
   const hasCompletedJob=db.hasCompletedJob(port.scope+id,id)
   let eligible=true
   let ineligibleReason:string|undefined
   if(unreadableRecord){
     eligible=false
     ineligibleReason='device-record-unreadable'
   }else if(!info.available&&info.reason!=='busy'){
     eligible=false
     ineligibleReason=info.reason??'session-not-ready'
   }else if(!hasCompletedJob){
     eligible=false
     ineligibleReason='no-completed-job'
   }
   const canReRemember=Boolean(current&&!current.closed&&(current.wasRemembered||current.everPaired))
   const rememberedPeerConnected=Boolean(current&&!current.closed&&current.device?.current()&&current.device.peers.size>0)
   const needsRememberedArg=Boolean(grant?.isCurrentSession&&!cleanupPending&&!unverified&&(!rememberedPeerConnected||Boolean(current?.peer)))
   const t3ConfigSnippet=grant&&needsRememberedArg
     ? buildRememberedT3Config({connectorDir:options.connectorDir,nodePath:options.nodePath,deviceDir}).snippet
     : undefined
   return {
     ...(grant?{grant}:{}),
     ...(cleanupPending?{cleanupPending:true}:{}),
     ...(unverified?{unverified:true}:{}),
     ...(unreadableRecord?{unreadableRecord:true}:{}),
     hasCompletedJob,
     eligible,
     ...(ineligibleReason?{ineligibleReason}:{}),
     ...(canReRemember?{canReRemember}:{}),
     needsRememberedArg,
     ...(t3ConfigSnippet?{t3ConfigSnippet}:{}),
   }
 }
 /** The owner's session was narrowed: work sessions follow at once; one that cannot is stopped. */
 const narrowing=new WeakSet<Workers>()
 const mainRank=new WeakMap<Binding,number>()
 const workerRanks=new WeakMap<Binding,Map<string,number>>()
 const MAIN_RANK:Readonly<Record<string,number>>={'read-only':0,'workspace-write':1,'danger-full-access':2}
 /** 0.2.21: subagent sessions T3 tasks started, each kept on subscription lines until it is gone. */
 const subscriptionChildren=new Map<string,()=>void>()
 /** Until the returned call, or until the session is gone. */
 function keepOnSubscription(child:string):()=>void{
   const release=()=>{
     const stop=subscriptionChildren.get(child);subscriptionChildren.delete(child)
     try{stop?.()}catch{/* went with Smart Flash */}
   }
   if(subscriptionChildren.has(child))return release
   // Smart Flash away right now: remembered, and told when it is back.
   let stop:(()=>void)|undefined
   try{stop=port.observe?.(child,()=>{},{subscriptionOnly:true})}catch{/* as above */}
   subscriptionChildren.set(child,stop??(()=>{}))
   return release
 }
 /** Permission as DSH resolves it for a session, read the same way with and without work sessions. */
 let modes:WorkerHost|undefined
 function modeOf(b:Binding,id:string){return (b.workers?.host??(modes??=workerHost())).modeOf(id)}
 /** 0.2.21: the owner narrowed their own session while a T3 turn there has subagents: they keep the wider permission
  * they started with, so the turn and its whole subagent tree stop now (uncertain). The owner's own are untouched.
  * Under a temporary pairing just as under a remembered grant. */
 function narrowMain(b:Binding){
   if(!b.ready||!b.releaseScope||b.closed||disposing)return
   try{
     const rank=MAIN_RANK[modeOf(b,b.id)??'']
     if(rank===undefined)return
     const was=mainRank.get(b)
     mainRank.set(b,rank)
     if(was===undefined||rank>=was)return
     const w=b.workers
     const tasks=taskGuard(root=>root===b.id||!!w?.known(root))
     if(tasks.stopWider(b.id))for(const o of allBindings())if(o.id===b.id)o.runner.interruptSession(b.id,'MODE_NARROWED')
     // An unloaded parent can no longer report the wider mode its restored child inherited.
     if(w)for(const root of tasks.roots){
       if(root!==b.id&&w.owns(root)&&w.host.modeOf(root)===undefined&&tasks.stopWider(root)){
         b.runner.interruptSession(root,'MODE_NARROWED')
       }
     }
   }catch{/* the next look retries */}
 }
 function narrowWorkers(b:Binding,rankIds:ReadonlySet<string>,stopWiderTasks:(id:string)=>boolean){
   const w=b.workers
   if(!w||!currentWorkers(b,w)||narrowing.has(w))return
   narrowing.add(w)
   // 0.2.21: a subagent keeps the permission it started with (DSH copies it at delegation), so a turn whose
   // subagents ran is stopped when its work session is narrowed; its own next step is checked anyway.
   const stop=(s:string)=>stopJobs(b,new Set([s]))
   // 0.2.21: a work session the owner narrowed directly: subagents T3 started there keep the wider permission.
   try{
     const seen=workerRanks.get(b)??new Map<string,number>()
     workerRanks.set(b,seen)
     for(const sid of seen.keys())if(!rankIds.has(sid))seen.delete(sid)
     for(const sid of rankIds){
       const r=MAIN_RANK[w.host.modeOf(sid)??'']
       if(r===undefined)continue
       const was=seen.get(sid)
       seen.set(sid,r)
       if(was!==undefined&&r<was&&stopWiderTasks(sid))b.runner.interruptSession(sid,'MODE_NARROWED')
     }
   }catch{/* the next look retries */}
   void w.narrow(s=>{
     // Prior setMode calls may have yielded. Do not reuse the guard's synchronous scan here.
     if(currentWorkers(b,w)&&(stopWider(s)||agent.delegated?.(s)))stop(s)
   },rankIds).then(stuck=>{if(stuck.length&&currentWorkers(b,w))stopJobs(b,new Set(stuck))},()=>{})
     .finally(()=>narrowing.delete(w))
 }
 /** The owner's「清理已完成的 T3 会话」. */
 async function cleanupWorkers(id:string):Promise<CleanupReport>{
   const b=bySession.get(id)
   if(!b?.ready||b.closed)throw Error('NOT_ENABLED')
   if(!b.workers)return {archived:0,skipped:{running:0,queued:0,review:0,owner:0,already:0,failed:0}}
   // 0.2.21: asked afresh for each session: T3 may send, or the owner speak, while the others are archived.
   return b.workers.cleanup(s=>{
     const use=b.runner.sessionsInUse()
     return use.running.has(s)||hasDelegated(s)?'running':use.queued.has(s)?'queued':db.pendingReviews(b.runner.scope).has(s)?'review':undefined
   },
     s=>db.countSent(b.runner.scope,s))
 }
 /** Owner only, from the panel: T3 has no command that reaches this. */
 function setParallel(id:string,value:{enabled:unknown;max:unknown}){
   const b=bySession.get(id)
   if(!b?.ready||b.closed)throw Error('NOT_ENABLED')
   if(typeof value.enabled!=='boolean'||!Number.isInteger(value.max)||(value.max as number)<0||(value.max as number)>PARALLEL_MAX)throw Error('INVALID_PARALLEL')
   if(!b.workers)throw Error('PARALLEL_OFF')
   const next={enabled:value.enabled,max:value.max as number}
   db.withoutBusyWait(()=>db.setSetting(b.runner.scope,'parallel',JSON.stringify(next)))
   b.parallel=next
   // Off (or max 0): nothing new is opened or sent; work not yet sent ends NOT_SENT, sent work finishes.
   // A lower max interrupts nothing: running work finishes, then the new limit applies.
   if(!parallelOn(b))b.runner.withdrawUnsent((_s,worker)=>worker)
   b.runner.kick()
 }
 /** Owner only, from the panel. Off: nothing new goes to a folder T3 named, and what runs in one stops now. */
 function setFolders(id:string,enabled:unknown){
   const b=bySession.get(id)
   if(!b?.ready||b.closed)throw Error('NOT_ENABLED')
   if(typeof enabled!=='boolean')throw Error('INVALID_FOLDERS')
   if(enabled){
     if(!b.device||!b.workers)throw Error('PARALLEL_OFF')
     const deviceId=b.device.device.id
     db.withoutBusyWait(()=>db.setSetting(port.scope,'folders',deviceId))
     foldersFor=deviceId
     return
   }
   // Off from any panel, also one still open on a session the grant has moved from. Stopped first, then written down.
   foldersFor=undefined
   for(const other of bySession.values())stopFolders(other)
   db.withoutBusyWait(()=>db.setSetting(port.scope,'folders','off'))
 }
 function stopFolders(b:Binding){
   b.runner.withdrawDenied()
   if(!b.workers)return
   const ids=new Set<string>()
   for(const w of b.workers.list()){
     if(w.cwd!==undefined)ids.add(w.sessionId)
   }
   for(const root of delegatedRoots(r=>r!==b.id&&b.workers!.folderOf(r)!==undefined))ids.add(root)
   for(const sid of b.runner.sessionsInUse().running){
     if(sid!==b.id&&b.workers.folderOf(sid)!==undefined)ids.add(sid)
   }
   const stopTargets=new Set<string>()
   for(const sid of ids){
     try{stopDelegated(sid)}catch{/* best effort */}
     const st=b.workers.state(sid)
     if(st!=='owner'&&st!=='refused')stopTargets.add(sid)
   }
   if(stopTargets.size)stopJobs(b,stopTargets)
 }
 /** Stop whatever T3 has running or queued in these sessions without reading SQLite or failing on a write lock. */
 function stopJobs(b:Binding,sessions:ReadonlySet<string>){
   b.runner.stopSessions(sessions)
 }
 // Revocation disposes Workers and all dispatch authority. The enabled owner's panel can
 // still identify its own journaled sessions and explicitly acknowledge a stopped job.
 function panelWorkerState(b:Binding,id:string){
   if(!currentOwner(b))return
   if(b.workers)return b.workers.state(id)
   if(b.wasRemembered)return db.worker(b.runner.scope,id)?.state
 }
 /** Each work session's pending review (job id by session), for the owner's panel. */
 function workerReviews(b:Binding,all=db.pendingReviews(b.runner.scope)){
   // One query for the whole scope, not one per work session ever opened (0.2.20).
   const out=new Map<string,string>()
   for(const [s,review] of all)if(s!==b.id&&panelWorkerState(b,s))out.set(s,review)
   return out
 }
 /** Offline recovery and owner acknowledgement both need exclusive journal ownership.
  * Never open a listener, create a grant or provide an execution path for an old scope. */
 function withOfflineRunner(scope:string,run:(runner:Runner)=>void,wait=true){
   const release=db.claimScope(scope,{wait})
   const offline=async():Promise<never>=>{throw Error('NOT_ENABLED')}
   try{run(new Runner(db,scope,{acquire:offline,run:offline}))}finally{release()}
 }
 function mainHolds(id:string){
   if(!port.live||!canUseRememberedHost(ctx))return []
   const rows=db.mainReviews(id)
   // Keep a disabled T3-only session's existing workflow. A named client can
   // need the owner panel even when there was never a default connection.
   if(!bySession.has(id)&&!rows.some(row=>row.scope.startsWith('v2/'))&&
      ![...byProfile.values()].some(o=>o.id===id&&!o.closed))return []
   // mainReviews is in journal order. Each grant exposes only its first hold,
   // just as pendingReviews does for each work session. Later holds still block sends.
   const seen=new Set<string>()
   return rows.filter(row=>{
     if(seen.has(row.scope))return false
     seen.add(row.scope)
     return true
   })
 }
 /** Named grants with tasks to show on this session, for its owner's panel alone. Of a closed one, only what it could
  * not settle: its turn was told to stop while the journal was locked. */
 function toolsOf(id:string){
   if(!port.live||!canUseRememberedHost(ctx))return []
   return [...byProfile.values(),...unsettled.values()].filter(o=>o.id===id&&(o.closed
     ?o.runner.hasUnflushedStop()&&(registered(o)||offlineRecoveryFailed.has(o.runner.scope)):o.ready))
 }
 /** Through the sender's own runner, whose word is what the panel then shows. */
 async function stopTool(owner:Binding,jobId:string){
   if(!owner.closed)return owner.runner.cancel(jobId)
   await owner.closing?.catch(()=>{})
   // Its turn was told to stop when it closed. What is still open is settled as after a restart.
   if(toolsOf(owner.id).includes(owner))recoverOfflineScope(owner.runner.scope,false)
 }
 /** One per main grant plus one per owned work session. */
 function reviewTotal(b:Binding){
   try{
     const holds=db.pendingReviews(b.runner.scope)
     const other=mainHolds(b.id).filter(row=>row.scope!==b.runner.scope)
     return Number(holds.has(b.id))+other.length+workerReviews(b,holds).size
   }catch{return 0}
 }
 // The check and acknowledgement are synchronous for both single and batch review.
 // The original turn can be over while a child still has work to report.
 function liftReview(runner:Runner,main:string,target:string,jobId:string){
   if(target===main){
     ensureAvailable(target)
     if(allBindings().some(o=>o.id===main&&!o.runner.canReviewSession(main)))throw Error('REVIEW_NOT_READY')
   }
   else if(agent.inspect(target).busy)throw Error('SESSION_BUSY')
   if(reviewActivity(target)==='working')throw Error('REVIEW_NOT_READY')
   runner.acknowledge(jobId)
 }
 function liftMain(id:string,hold:ReturnType<JobStore['mainReviews']>[number]){
   const owner=allBindings().find(o=>o.id===id&&o.runner.scope===hold.scope)
   if(owner){
     if(!currentOwner(owner))throw Error('REVIEW_NOT_READY')
     liftReview(owner.runner,id,id,hold.id)
   }else withOfflineRunner(hold.scope,runner=>liftReview(runner,id,id,hold.id))
   rememberLiftedMain(id,hold.id)
 }
 function liftBatch(owner:Binding,ids:readonly string[]):ReviewResult[]{
   // Freeze exactly the visible holds. A worker's second job stays hidden.
   const main=new Map(mainHolds(owner.id).map(row=>[row.id,row]))
   const targets=new Map<string,string>()
   for(const [sid,jobId] of db.pendingReviews(owner.runner.scope)){
     if(sid===owner.id||panelWorkerState(owner,sid))targets.set(jobId,sid)
   }
   return ids.map((id):ReviewResult=>{
     const target=targets.get(id)
     const hold=main.get(id)
     if(!target&&!hold)return {id,state:'held'}
     try{
       if(hold)liftMain(owner.id,hold)
       else liftReview(owner.runner,owner.id,target!,id)
       return {id,state:'released'}
     }catch(error){
       const held=error instanceof Error&&['SESSION_BUSY','SESSION_NOT_READY','REVIEW_NOT_READY','ALREADY_REVIEWED'].includes(error.message)
       return {id,state:held?'held':'failed'}
     }
   })
 }
 /** Why the tools' settings are out of reach of a session: it is gone, or a subagent's. */
 const noClientsReason=(id:string,{reason}=agent.inspect(id))=>
   reason==='session-not-live'||reason==='session-closed'||reason==='not-root-session'||reason==='not-ordinary-session'?reason:undefined
 /** Which tools this computer has is for its local owner alone, never for a work session. */
 const canScanClients=(id:string,peer?:OwnerPeer,info?:ReturnType<typeof agent.inspect>)=>port.live&&canUseRememberedHost(ctx)&&(peer===undefined||isLocalOwner(ctx,peer))
   &&(bySession.has(id)||![...bySession.values()].some(o=>panelWorkerState(o,id)))&&!noClientsReason(id,info)
 function lookForClients(){
   // Its own controller: the previews it asks for must not push out one the owner has open.
   const {canUpdate}=createClientConfigController({markKey,resolveRuntime:resolveConnectorRuntime})
   return scanInstalledClients({connector:resolveConnectorRuntime().connectorCliPath,stopped:()=>disposing,canUpdate})
 }
 async function control(id:string,input:unknown,peer?:OwnerPeer):Promise<BridgeView>{
   if(disposing)throw closedError()
   // P05's parseAction may or may not know this action yet; it is handled here either way.
   const raw=input as {kind?:unknown;enabled?:unknown;max?:unknown}|null
   if(raw&&typeof raw==='object'&&raw.kind==='parallel'){setParallel(id,{enabled:raw.enabled,max:raw.max});input={kind:'read'}}
   if(raw&&typeof raw==='object'&&raw.kind==='folders'){setFolders(id,raw.enabled);input={kind:'read'}}
   // Owner only: archive and unload finished work sessions; the reply says how many and why others were left.
   let cleanup:CleanupReport|undefined
   if(raw&&typeof raw==='object'&&raw.kind==='workers-cleanup'){cleanup=await cleanupWorkers(id);input={kind:'read'}}
   const c=parseAction(input)
   const binding=bySession.get(id)
   const state=binding?.ready&&!binding.closed?binding:undefined
   let reviewResults:ReviewResult[]|undefined
   let revokedProfile:BridgeView['revokedProfile']
   let clientConfig:BridgeView['clientConfig']
   let installedClients:BridgeView['installedClients']
   let confirmed:ReturnType<JobStore['mainReviews']>[number]|undefined
   switch(c.kind){
    case 'read':
      if(c.refresh===true){
        try{port.refresh?.()}catch{/* non-blocking best-effort */}
      }
      if(hasPendingOfflineRecovery(id))await recoverOfflineProfiles(false,id,true)
      break
    case 'enable':
      if(binding?.device&&binding.deviceServer&&!binding.ready&&!binding.closed)await resumeRemembered(binding)
      else await enable(id,c.alias)
      break
    case 'disable':await disableBridge(id);break
    case 'disconnect-manual':
      // The peer may have just left. A late click must not revoke a saved
      // grant or disable the session, even when that is the only link left.
      if(state&&(state.peer||state.parted?.size))dropManual(state,'revoked')
      break
    case 'disconnect':
      if(state?.peer)dropManual(state,'revoked')
      else if(binding?.device)await disable(id,true)
      else if(state)dropManual(state,'revoked')
      break
    case 'remember':
      await rememberInPanel(id,c.allowSend,c.version)
      break
    case 'forgetDevice':
      await forgetInPanel(id)
      break
    case 'clear-revoked':
      await forgetInPanel(id,c.version)
      break
    case 'revoke-profile':
      revokedProfile=await revokeProfile(c)
      break
    case 'enroll-profile':
      await enrollProfile(id,c.profile,c.allowSend)
      break
    case 'client-scan':
      if(!canScanClients(id,peer))throw Object.assign(Error('ACTION_NOT_ALLOWED'),{code:'ACTION_NOT_ALLOWED'})
      // Nothing is lost without it: the panel then keeps its usual order.
      installedClients=await lookForClients().catch(()=>undefined)
      // The bridge may have been switched off meanwhile, and its database closed.
      if(disposing)throw closedError()
      break
    case 'client-config':{
      if(!port.live||!canUseRememberedHost(ctx)||(peer!==undefined&&!isLocalOwner(ctx,peer))){
        throw Object.assign(Error('ACTION_NOT_ALLOWED'),{code:'ACTION_NOT_ALLOWED'})
      }
      if(!bySession.has(id)&&[...bySession.values()].some(o=>panelWorkerState(o,id))){
        throw Object.assign(Error('ACTION_NOT_ALLOWED'),{code:'ACTION_NOT_ALLOWED'})
      }
      const reason=noClientsReason(id)
      if(reason){
        const code=reasonToCode(reason)
        throw Object.assign(Error(code),{code})
      }
      if(c.profile!==undefined&&c.op!=='undo'&&holderOf(c.profile)!==id){
        throw Object.assign(Error('ACTION_NOT_ALLOWED'),{code:'ACTION_NOT_ALLOWED'})
      }
      clientConfig=clientConfigs.handle(id,c)
      break
    }
    case 'cancel':{
      const own=state&&db.getMeta(state.runner.scope,c.id)
      const tool=own?undefined:toolsOf(id).find(o=>{
        try{const job=db.getMeta(o.runner.scope,c.id);return job!==undefined&&inSession(o,job)}catch{return false}
      })
      if(tool)await stopTool(tool,c.id)
      // Revoked a moment ago: it was told to stop then, and now waits for the owner's check.
      else if(!own&&mainHolds(id).some(row=>row.id===c.id&&row.scope.startsWith('v2/')))break
      else if(!state)throw Error('NOT_ENABLED')
      else state.runner.cancel(c.id)
      break
    }
    case 'reconcile':{
      const hold=mainHolds(id).find(row=>row.id===c.id)
      if(hold){
        liftMain(id,hold)
        confirmed=hold
        break
      }
      if(port.live&&canUseRememberedHost(ctx)&&(liftedMain.get(id)?.has(c.id)||
         [...byProfile.values()].some(o=>o.id===id&&!o.closed&&db.isReviewed(o.runner.scope,c.id)))){
        throw Error('ALREADY_REVIEWED')
      }
      const owner=state??[...bySession.values()].find(o=>panelWorkerState(o,id))
      if(!owner)throw Error('NOT_ENABLED')
      const held=owner.runner.status(c.id).sessionId
      if(!state&&held!==id)throw Error('ACTION_NOT_ALLOWED')
      if(db.isReviewed(owner.runner.scope,c.id))throw Error('ALREADY_REVIEWED')
      if(held!==undefined&&db.pendingReview(owner.runner.scope,held)!==c.id)throw Error('REVIEW_NOT_READY')
      liftReview(owner.runner,owner.id,held??owner.id,c.id)
      break
    }
    case 'reconcile-batch':{
      // Only a still-enabled main panel can confirm a list. An old panel
      // cannot act on a new binding even if the session and job IDs match.
      if(!state||state.reviewBatch!==c.binding)throw Error('STALE_REVIEW')
      reviewResults=liftBatch(state,c.ids)
      break
    }
    case 'pair':{
      if(!state||state.closed||!state.pending||state.pending.id!==c.id)throw Error('STALE_PAIR')
      const req=state.pending;state.pending=undefined
      const ok=c.accept&&canReconnect(id)
      if(ok){
        // The long grant exists only on the live host, and only by the owner's choice for this pairing.
        const extended=port.live&&c.extended===true
        state.peer={id:req.id,code:req.code,write:c.allowSend,
          expires:now()+(extended?EXTENDED_MS:ABSOLUTE_MS),last:now(),extended}
        state.everPaired=true
        state.lastLink=undefined
        arm(state)
      }
      req.settle(ok);break
    }
   }
   // A disable or re-enable can win either wait. Refresh only the view, never the action above.
   const bounded=<T>(p:Promise<T>)=>{
     let timer:NodeJS.Timeout|undefined
     return Promise.race([p,new Promise<void>(r=>{timer=setTimeout(r,250);timer.unref()})]).finally(()=>clearTimeout(timer))
   }
   let current:Binding|undefined,snapshot:BridgeView['route']
   let holds:Map<string,string>
   for(;;){
     current=bySession.get(id)
     if(!current?.ready||current.closed){
       holds=new Map()
       break
     }
     if(current.peer)arm(current)
     const route=await port.snapshot(id)
     if(current.closed||bySession.get(id)!==current)continue
     holds=db.pendingReviews(current.runner.scope)
     // Only a read waits for the idle look and loaded-worker takeover check, and briefly: never hold up a revoke.
     const looked=sweepWorkers(current,holds)
     if(c.kind==='read'){
       const waits:Promise<unknown>[]=[]
       if(looked)waits.push(looked)
       if(current.workers){
         const host=current
         waits.push(host.workers!.refreshOwners({isRunning:s=>host.runner.sessionsInUse().running.has(s)}))
       }
       if(waits.length>0){
         await bounded(Promise.allSettled(waits))
         if(current.closed||bySession.get(id)!==current)continue
         holds=db.pendingReviews(current.runner.scope)
       }
     }
     snapshot=route
     break
   }
   const b=current?.ready&&!current.closed?current:undefined
   const info=agent.inspect(id)
   const main=mainHolds(id)
   const mainIds=new Set(main.map(row=>row.id))
   if(holds.has(id))mainIds.add(holds.get(id)!)
   const extra=main.filter(row=>row.scope!==b?.runner.scope)
   if(confirmed&&confirmed.scope!==b?.runner.scope)extra.push(confirmed)
   const profileCount=[...byProfile.values()].filter(o=>o.id===id&&!o.closed&&o.device?.current()).length
   const otherProfiles=[...byProfile.values()].some(o=>o.id!==id&&!o.closed)
   const rememberedProfiles=profileRows()
   // Every job running, queued or awaiting review, in the order registered (0.2.20); then the latest others, up to 20 in all.
   // Those of named tools stand among them by the same rule. A task to review keeps its one row, made from its hold.
   const tools=toolJobs(db,toolsOf(id),extra)
   const open=inOrder(b?.runner.listOpen()??[],tools.open)
   const recent=open.length>=20?open:(()=>{
     const listed=new Set(open.map(job=>job.id)),own=b?.runner.list(20)??[]
     const rows=[...open,...inOrder(own.filter(job=>!listed.has(job.id)),tools.others,true).slice(0,20-open.length)]
     // Other tools do not crowd out T3's last success, which the panel states as its own.
     const last=own.find(job=>job.state==='completed')
     if(last&&!rows.some(job=>job.id===last.id))rows[rows.length-1]=last
     return rows
   })()
   const totalJobs=(b?db.countJobs(b.runner.scope):0)+extra.length+tools.total
   const reviews=b?workerReviews(b,holds):new Map<string,string>()
   const inUse=b?.runner.sessionsInUse()
   // Released (archived, unloaded) and refused sessions are not listed: the list stays as long as what is in use.
   const workerRows=b?.workers?.list().filter(w=>w.state!=='refused'&&w.state!=='released'&&!(w.state==='owner'&&b.workers!.host.archived?.(w.sessionId))).map(w=>({sessionId:w.sessionId,title:b.workers!.host.titleOf?.(w.sessionId)??w.title??'',...(w.cwd===undefined?{}:{folder:w.cwd}),
     state:w.state==='owner'?'owner' as const:reviews.has(w.sessionId)?'review' as const
       :inUse?.running.has(w.sessionId)?'running' as const:inUse?.queued.has(w.sessionId)?'queued' as const:'idle' as const}))
   const devCurrent=Boolean(current&&!current.closed&&current.device?.current())
   const rememberedConnected=Boolean(b&&devCurrent&&b.device!.peers.size>0)
   const manualConnected=Boolean(b?.peer)
   const connected=rememberedConnected||manualConnected
   const allowSend=rememberedConnected
     ? Boolean(b!.device!.write)
     : manualConnected
       ? Boolean(b!.peer!.write)
       : b&&devCurrent
         ? Boolean(b.device!.write)
         : false
   const remember=buildRememberView(id,info,current)
   let workerOf:BridgeView['workerOf']
   if(!b){
     for(const owner of bySession.values()){
       const workers=owner.workers
       const workerState=panelWorkerState(owner,id)
       if(!workerState)continue
       if(workers&&c.kind==='read'){
         await bounded(workers.refreshOwners({sessionId:id,isRunning:s=>owner.runner.sessionsInUse().running.has(s)}))
         if(!currentWorkers(owner,workers))continue
       }
       const mainTitle=sessionLabelOf(owner.id)
       const pendingReviewJobId=db.pendingReview(owner.runner.scope,id)
       workerOf={
         mainSessionId:owner.id,
         ...(mainTitle?{mainTitle}:{}),
         state:workers?.state(id)??workerState,
         ...(pendingReviewJobId?{pendingReviewJobId}:{}),
         ...(pendingReviewJobId&&reviewActivity(id)==='working'?{backgroundActive:true}:{}),
       }
       break
     }
   }
   const stoppingIds=b?.runner.stoppingJobs()
   const hostInfo=port.live?cloneJsonValue(inspectHost(ctx)) as BridgeView['host']:undefined
   const cleanInfo=cloneJsonValue(info) as DesktopInspection
   const expiresAt=b?.peer?limitOf(b.peer):undefined
   const response:BridgeView&{lastLink?:LinkEnd;parallel?:ReturnType<typeof parallelView>;workers?:typeof workerRows;cleanup?:CleanupReport;totalJobs?:number}={
     ...(hostInfo?{host:hostInfo}:{}),
     sessionId:id,simulation:!port.live,...cleanInfo,enabled:!!b&&!b.closed,alias:b?.server?b.alias:'',
     ...(profileCount?{profileCount}:{}),
     ...(otherProfiles?{otherProfiles:true}:{}),
     ...(rememberedProfiles.length?{rememberedProfiles}:{}),
     ...(port.live&&deviceDir&&!workerOf&&canUseRememberedHost(ctx)?{canEnrollProfile:true}:{}),
     ...(revokedProfile?{revokedProfile}:{}),
     ...(clientConfig?{clientConfig}:{}),
     ...(canScanClients(id,peer,info)?{canScanClients:true}:{}),
     ...(installedClients?{installedClients}:{}),
     ...(b?.pending?{pending:{id:b.pending.id,code:b.pending.code}}:{}),
     connected,
     ...(b?{sessionLinks:{
       manual:b.peer?(b.peer.write?'write':'read'):'off',
       remembered:rememberedConnected?(b.device!.write?'write':'read'):'off',
     }}:{}),
     allowSend,
     ...(expiresAt!==undefined?{expiresAt:expiresAt===0?0:expiresAt}:{}),
     ...(devCurrent?{remembered:true}:{}),
     ...(remember?{remember,rememberVersion:currentRememberVersion()}:{}),
     ...(workerOf?{workerOf}:{}),
     ...(b?.peer?.extended?{extended:true}:{}),
     ...(b&&!connected&&b.lastLink?{lastLink:{reason:b.lastLink.reason,endedAt:b.lastLink.endedAt}}:{}),
     ...(b?.workers?{parallel:parallelView(b,info,hostInfo),workers:workerRows}:{}),
     ...(b||tools.total?{totalJobs}:{}),
     ...(b?{reviewBatch:b.reviewBatch}:{}),
     ...(reviewResults&&c.kind==='reconcile-batch'&&b===state&&b?.reviewBatch===c.binding?{reviewResults}:{}),
     // The owner's panel also shows the session a queued job names (held in memory until it starts).
     jobs:recent.map(({id,state,updatedAt,error,waiting,sessionId:stored,title,...rest})=>{const from=tools.from.get(id)??b,jobSession=stored??from?.runner.pendingSession(id)
       // 0.2.21 (T2+U2-4): a queued row carries its place, by the same rule the receipt uses.
       const position=(rest as {position?:unknown}).position
       const needsReview=jobSession&&jobSession!==from?.id?reviews.get(jobSession)===id:mainIds.has(id)
       const trace=from&&port.live?readTrace(from.runner,id,state):undefined
       return {
         id,
         state,
         updatedAt:updatedAt===0?0:updatedAt,
         startedAt:rest.startedAt===0?0:rest.startedAt,
         ...(error!==undefined?{error}:{}),
         ...(state==='queued'&&typeof position==='number'&&Number.isFinite(position)?{position:position===0?0:position}:{}),
         // Only the runner's own word that the owner confirmed this stop; nothing here works it out from what is missing.
         ...(state==='uncertain'&&rest.reviewed===true?{reviewed:true as const}:{}),
         needsReview,
         ...(needsReview&&reviewActivity(jobSession??from!.id)==='working'?{backgroundActive:true}:{}),
         // Told to stop, not yet confirmed stopped: still holds its slot (the panel says「正在停」).
         ...(stoppingIds?.has(id)?{stopping:true as const}:{}),
         ...(jobSession?{sessionId:jobSession}:{}),
         ...(jobSession&&jobSession!==from?.id?{worker:true as const,...(title?{title}:{})}:{}),
         ...(from?.profile?{profile:from.profile}:{}),
         ...(waiting?{waiting:{reason:waiting.reason,since:waiting.since,...(waiting.route!==undefined?{route:waiting.route}:{}),...(waiting.until!==undefined?{until:waiting.until}:{})}}:{}),
         ...(trace?{trace}:{}),
       }}),
     ...(snapshot!==undefined?{route:cloneJsonValue(snapshot) as BridgeView['route']}:{}),
     ...(cleanup!==undefined?{cleanup:cloneJsonValue(cleanup) as CleanupReport}:{}),
   }
   // Never include a foreign grant, request id, prompt or result in the owner view.
   for(const row of extra){
     const needsReview=mainIds.has(row.id),profile=toolName(db,row.scope)
     response.jobs.push({id:row.id,state:'uncertain',sessionId:id,startedAt:row.startedAt,updatedAt:row.updatedAt,
       ...(row.error!==null?{error:row.error}:{}),needsReview,mainReview:true,...(profile?{profile}:{}),
       ...(!needsReview?{reviewed:true as const}:{}),
       ...(needsReview&&reviewActivity(id)==='working'?{backgroundActive:true}:{}),
     })
   }
   if(!workerOf && (peer===undefined || isLocalOwner(ctx,peer))){
     try{
       const source=ownData(options,'connectorCliPath')
       const path=typeof source==='function'?source():source
       if(path===null)response.connectorTooOld=true
       else if(isSafeConnectorCliPath(path))response.connectorCliPath=path
       if(response.connectorCliPath){
         const runtime=ownData(options,'connectorNodePath')
         const node=typeof runtime==='function'?runtime():runtime
         if(isSafeConnectorNodePath(node,response.connectorCliPath))response.connectorNodePath=node
       }
     }catch{/* An unavailable connector must not block the owner's panel. */}
     if(port.live&&canUseRememberedHost(ctx)&&response.connectorCliPath&&response.connectorCliPath!=='dsh-bridge.mjs'&&response.connectorNodePath){
       response.canWriteConfig=true
     }
   }
   return response
 }
 const ownerControl=(id:string,input:unknown,peer?:OwnerPeer)=>control(id,input,peer).catch(publicError)
 registerRemote(ctx,{withPeer:ownerControl})
 // Only an explicit local enrollment survives closing a tab or unloading the plugin.
 // Read when asked, not now: a host without these services still enables sessions.
 const trees:TreeHost=treeHost({get agents(){return ctx.get('agents')},get sessions(){return ctx.get('sessions')}} as unknown as AgentHost,jobsIn(ctx))
 ctx.on('agent/created' as never,((e:{agent?:{session?:{id?:unknown;header?:TreeHeader}}})=>{
   const born=e?.agent?.session
   if(born?.header?.parentSession!==undefined)try{treeOf(trees,String(born.id),born.header)}catch{/* asked again when it sends */}
 }) as never)
 // Smart Flash reloaded: it no longer knows which background subagents are T3's.
 ctx.on('internal/service' as never,((name:string)=>{
   if(name!=='smartFlashSubscriptions'||!subscriptionChildren.size)return
   for(const [child,stop] of [...subscriptionChildren]){
     subscriptionChildren.delete(child)
     try{stop()}catch{/* went with the old one */}
     keepOnSubscription(child)
   }
 }) as never)
 ctx.on('session/disposed',s=>{
   const gone=String(s.id)
   // Its task is settled while its header can still be read: what it started may outlive it.
   try{treeOf(trees,gone,(s as unknown as {header?:TreeHeader}).header)}catch{/* not a tracked one */}
   try{subscriptionChildren.get(gone)?.()}catch{/* Smart Flash already left */}
   subscriptionChildren.delete(gone)
   const b=bySession.get(s.id)
   if(!b)return
   if(b.device){
     // Keep the remembered listener alive, but tear down any manual-only pipe tied to this tab.
     if(b.server){
       // What the temporary grants sent ends with them, subagents left in the background too.
       dropManual(b,'revoked')
       const manual=b.server;b.server=undefined;b.alias=''
       b.runner.withdrawDenied()
       void manual.close().catch(()=>{})
     }
     return
   }
   void disable(s.id).catch(()=>{})
 })
 const saved=port.live&&deviceDir?rememberedBinding(ctx,deviceDir):undefined
 let device=saved
 if(saved){
   try{
     revokedId=db.setting(port.scope,revokedSetting)
     if(saved.device.id===revokedId)device=undefined
   }catch{
     // An unknown revocation status must not grant automatic access or
     // prevent the owner from using the panel to pair manually or remove it.
     uncheckedId=saved.device.id
     device=undefined
     ctx.logger.warn('无法核对本机撤销记录，本次未自动连接。请在桥接面板核对。')
   }
 }
 const legacy=device?enable(device.sessionId,'remembered',device).catch(publicError):Promise.resolve()
 // Never let a bad profile take another listener or the default grant offline.
 const profiles:Promise<void>[]=[]
 if(port.live&&deviceDir&&canUseRememberedHost(ctx)){
   try{
     for(const profile of deviceProfileNames(deviceDir)){
       const binding=rememberedBinding(ctx,deviceDir,profile)
       if(!binding)continue
       try{if(db.setting(port.scope,profileRevocation(profile))===binding.device.id)continue}
       catch{ctx.logger.warn('无法核对独立配置的撤销记录，本次未自动连接。');continue}
       profiles.push(enable(binding.sessionId,'remembered',binding).catch(error=>{
         if(!disposing)ctx.logger.warn(journalBusy(error)
           ?'独立配置的任务记录仍被占用，下次连接会继续恢复。'
           :'一份独立桌面配置暂不可用，请检查配对记录和宿主。')
       }))
     }
   }catch{ctx.logger.warn('无法读取独立桌面配置目录，本次未恢复这些连接。')}
   // No listener will recover a grant withdrawn while the desktop was down.
   // Claim only stranded scopes and use the same NOT_SENT / uncertain transitions.
   recoverOfflineProfilesStartup()
 }
 const restored=profiles.length?Promise.all([legacy,...profiles]).then(()=>{}):legacy
 void restored.catch((error:unknown)=>{
   if(error instanceof Error&&error.message==='CLOSED')return
   ctx.logger.warn(error instanceof Error&&error.message==='JOURNAL_BUSY'
     ?'任务记录仍被占用（JOURNAL_BUSY）。已保留本机授权，下次连接会继续恢复。'
     :'已记住的本机连接暂不可用，请检查是否有另一个宿主使用它。')
 })
 const close=async()=>{
   disposing=true
   clientConfigs.clear()
   // The plugin goes down with DSH: say so, as after a crash. BRIDGE_CLOSED is only the panel's own switch.
   try{await Promise.all(allBindings().map(b=>closeBinding(b,false,'PREVIOUS_OWNER_LOST')))}
   finally{
     defaultWorkers?.close()
     for(const stop of subscriptionChildren.values())try{stop()}catch{/* Smart Flash already left */}
     subscriptionChildren.clear()
   }
 }
 ctx.effect(()=>close,'harness-bridge: withdraw all local pairings')
 return {control:ownerControl,close,restored}
}
