import {connectLocal,defaultLocalLinkControlPriority,defaultLocalLinkLane,LocalLinkError,type LocalConnection,type LocalLinkControlPriority} from './local-link.ts'
import {quotaOnly,type Command} from './protocol.ts'
import {assertCommand} from './commands.ts'
import {isShareableRequestId} from './diagnostics.ts'
import {challenge,verifyIdentity} from './identity.ts'

/** Subscription edition: how long a pairing waits for the owner's code check. Requests keep their own deadlines. */
export const SUBSCRIPTION_PAIR_TIMEOUT_MS=600_000
/** Used when the listener announces no lanes. */
const DEFAULT_LANES={control:8,wait:8}
/** Control requests that may wait here for a free slot instead of drawing E_LINK_BUSY. */
const QUEUE_MAX=64

/**
 * Why there is no link now; stable codes for the CLI, MCP replies and wording.
 * `closed`: this client disconnected. `revoked`: the DSH owner disconnected it. `expired`: the
 * grant's time ran out. `host-closed`: the DSH listener went away in order (bridge disabled, app
 * closing). `link-lost`: the pipe failed without a goodbye. `protocol`: a protocol or
 * authentication failure. `rejected` / `pair-timeout`: the owner refused, or nobody confirmed in
 * time. `cancelled`: this client abandoned the pairing. `unreachable`: nobody listens under that
 * name. `busy`: the listener had no free peer slot. `device-key`: the two sides hold different
 * device keys. `unverified`: the listener could not prove the name's key. `unexpected-peer`: the
 * listener serves another mode.
 */
export type LinkEnd='closed'|'revoked'|'expired'|'host-closed'|'link-lost'|'protocol'|'rejected'|'pair-timeout'
 |'cancelled'|'unreachable'|'busy'|'device-key'|'unverified'|'unexpected-peer'

type Hello={write?:boolean;simulation?:boolean;mode?:string;target?:string;ready?:boolean;extended?:boolean;subscriptionOnly?:unknown}
type Wait=Extract<Command,{kind:'wait'}>

/** Errors after which a link can never carry another request. Busy, timeout and remote errors are not among them. */
const FATAL=new Set(['E_LINK_REVOKED','E_LINK_CLOSED','E_LINK_UNAVAILABLE','E_LINK_PROTOCOL','E_LINK_CANCELLED'])
function fatal(e:unknown){
 const {code,message}=(e??{}) as {code?:unknown;message?:unknown}
 return FATAL.has(code as string)||code==='E_LINK_REMOTE'&&(message==='UNPAIRED'||message==='PAIR_EXPIRED')
}
function endOf(e:unknown):LinkEnd{
 const {code,reason,message}=(e??{}) as {code?:unknown;reason?:unknown;message?:unknown}
 switch(code){
   case 'E_LINK_REVOKED':return reason==='expired'?'expired':'revoked'
   case 'E_LINK_CLOSED':return reason==='closing'?'host-closed':reason==='closed-locally'?'closed':'link-lost'
   case 'E_LINK_REJECTED':return reason==='pair-timeout'?'pair-timeout':'rejected'
   // Pairing deadline; any other timeout is the listener not proving itself in time.
   case 'E_LINK_TIMEOUT':return reason==='pair-timeout'?'pair-timeout':'unverified'
   case 'E_LINK_CANCELLED':return 'cancelled'
   case 'E_LINK_UNAVAILABLE':return 'unreachable'
   case 'E_LINK_BUSY':return 'busy'
   case 'E_LINK_PROTOCOL':return reason==='device-key'?'device-key':'protocol'
   case 'E_LINK_FRAME':return 'protocol'
   case 'E_LINK_REMOTE':return message==='PAIR_EXPIRED'?'expired':message==='UNPAIRED'?'revoked':'unverified'
 }
 if(message==='UNVERIFIED_DESKTOP')return 'unverified'
 if(message==='UNEXPECTED_PEER')return 'unexpected-peer'
 return 'link-lost'
}
function tooManyWaits(){return new LocalLinkError('E_LINK_BUSY','TOO_MANY_WAITS',{reason:'wait-lane-full'})}

type ControlEntry={priority:LocalLinkControlPriority;go:()=>void;stop:(e:unknown)=>void}

/**
 * One link's request gate, mirroring the listener's lanes (local-link.ts). Identical waits share
 * one request; a wait past the wait lane is refused at once (TOO_MANY_WAITS) instead of queuing;
 * a burst of control requests queues here (bounded) instead of drawing E_LINK_BUSY. Parked
 * waits never take a control slot, so status, cancel and the connection check always get one.
 * When control capacity > 1, slow control operations (`submit`) leave at least one slot reserved
 * for urgent controls (`cancel`) and lightweight queries (`status`/`health`), and queued `cancel`
 * always preempts queued lightweight queries and `submit`s.
 */
export class Lanes{
 private active=0
 private slowActive=0
 private parked=0
 private closed=false
 private closedError:unknown
 private readonly urgentQueue:ControlEntry[]=[]
 private readonly normalQueue:ControlEntry[]=[]
 private readonly slowQueue:ControlEntry[]=[]
 private readonly waits=new Map<string,Promise<unknown>>()
 constructor(private readonly link:LocalConnection){
   void this.link.closed?.then(e=>this.abort(e))
 }
 private controlSlots(){return (this.link.lanes??DEFAULT_LANES).control}
 private slowSlots(){return Math.max(1,this.controlSlots()-1)}
 private waitSlots(){return (this.link.lanes??DEFAULT_LANES).wait}
 private queueSize(){return this.urgentQueue.length+this.normalQueue.length+this.slowQueue.length}
 private queueFor(priority:LocalLinkControlPriority){
   return priority==='urgent'?this.urgentQueue:priority==='normal'?this.normalQueue:this.slowQueue
 }
 private canStartNow(priority:LocalLinkControlPriority){
   if(this.active>=this.controlSlots())return false
   if(priority==='urgent')return this.urgentQueue.length===0
   if(priority==='normal')return this.urgentQueue.length===0&&this.normalQueue.length===0
   return this.slowActive<this.slowSlots()&&this.urgentQueue.length===0&&this.normalQueue.length===0&&this.slowQueue.length===0
 }
 send(body:Command,deadlineMs:number):Promise<unknown>{
   return defaultLocalLinkLane('',body)==='wait'?this.wait(body as Wait,deadlineMs):this.control(body,deadlineMs)
 }
 private async wait(body:Wait,deadlineMs:number):Promise<unknown>{
   const key=JSON.stringify([body.id??body.ids,body.after??0,body.until??'event',body.timeoutMs??null])
   const shared=this.waits.get(key)
   if(shared)return structuredClone(await shared)
   if(this.parked>=this.waitSlots())throw tooManyWaits()
   this.parked++
   const reply=this.link.request(body,deadlineMs)
     .catch((e:unknown)=>{throw (e as {reason?:unknown})?.reason==='wait-lane-full'?tooManyWaits():e})
     .finally(()=>{this.parked--;this.waits.delete(key);this.pump()})
   this.waits.set(key,reply)
   return reply
 }
 private async control(body:unknown,deadlineMs:number):Promise<unknown>{
   if(this.closed)throw this.closedError
   const priority=defaultLocalLinkControlPriority(body)
   const isSlow=priority==='slow'
   const started=Date.now()
   if(this.canStartNow(priority)){
     this.active++
     if(isSlow)this.slowActive++
   }else{
     const full=priority==='urgent'?this.urgentQueue.length>=QUEUE_MAX:this.queueSize()>=QUEUE_MAX
     if(full)throw new LocalLinkError('E_LINK_BUSY','too many requests wait for a slot',{reason:'control-lane-full'})
     const target=this.queueFor(priority)
     // pump() counts a released request in `active` (and `slowActive` for slow ops) before it resumes.
     await new Promise<void>((resolve,reject)=>{
       const entry:ControlEntry={
         priority,
         go:()=>{clearTimeout(timer);resolve()},
         stop:(e:unknown)=>{clearTimeout(timer);reject(e)},
       }
       const timer=setTimeout(()=>{
         const at=target.indexOf(entry)
         if(at>=0)target.splice(at,1)
         reject(new LocalLinkError('E_LINK_TIMEOUT',`no response within ${deadlineMs} ms`))
         this.pump()
       },deadlineMs)
       timer.unref()
       target.push(entry)
     })
   }
   try{
     if(this.closed)throw this.closedError
     return await this.link.request(body,Math.max(1,deadlineMs-(Date.now()-started)))
   }finally{
     this.active--
     if(isSlow)this.slowActive--
     this.pump()
   }
 }
 private nextQueued():ControlEntry|undefined{
   if(this.urgentQueue.length>0)return this.urgentQueue.shift()
   if(this.normalQueue.length>0)return this.normalQueue.shift()
   if(this.slowQueue.length>0&&this.slowActive<this.slowSlots())return this.slowQueue.shift()
   return undefined
 }
 private pump(){
   if(this.closed)return
   while(this.active<this.controlSlots()){
     const entry=this.nextQueued()
     if(!entry)break
     this.active++
     if(entry.priority==='slow')this.slowActive++
     entry.go()
   }
 }
 /** The link ended: queued requests fail now, not at their deadlines. */
 abort(e:unknown){
   if(!this.closed){this.closed=true;this.closedError=e}
   for(const queue of [this.urgentQueue,this.normalQueue,this.slowQueue]){
     for(const entry of queue.splice(0))entry.stop(e)
   }
 }
}

function isFields(value:unknown):value is Record<string,unknown>{
 return value!==null&&typeof value==='object'&&!Array.isArray(value)
}
function maskJob(value:unknown,lookup?:string):unknown{
 if(!isFields(value))return value
 const {result:_result,...row}=value
 if(!Object.hasOwn(row,'requestId'))return row
 if(lookup!==undefined&&row.requestId===lookup&&isShareableRequestId(lookup))return row
 return {...row,requestId:null}
}
/** Connector-side parity with job-api.ts metadata(): an older plugin must not expose requestId or result on a read-only link. */
export function maskReadOnly(c:Command,reply:unknown):unknown{
 if(c.kind==='list'){
   if(c.requestId!==undefined&&!isShareableRequestId(c.requestId))return []
   return Array.isArray(reply)?reply.map(row=>maskJob(row,c.requestId)):reply
 }
 if(c.kind==='status'){
   if(c.ids!==undefined){
     if(!isFields(reply)||!Array.isArray(reply.items))return reply
     return {...reply,items:reply.items.map(item=>isFields(item)&&item.ok===true?{...item,value:maskJob(item.value)}:item)}
   }
   return maskJob(reply)
 }
 if(c.kind==='wait'){
   if(c.ids!==undefined)return isFields(reply)&&Array.isArray(reply.done)?{...reply,done:reply.done.map(job=>maskJob(job))}:reply
   return isFields(reply)&&Object.hasOwn(reply,'job')?{...reply,job:maskJob(reply.job)}:reply
 }
 return reply
}

/** Before each submit. A plugin that did not say, as this link opened, that it keeps tasks on subscription quota
 * is asked for its `health`: only one that says official balance never serves T3 gets the task. */
export async function assertQuotaOnly(hello:{subscriptionOnly?:unknown},health:()=>Promise<unknown>){
 if(hello.subscriptionOnly===true)return
 let told:unknown
 try{told=await health()}catch(e){if(fatal(e))throw e}
 if(!isFields(told))throw Error('QUOTA_CHECK_FAILED')
 // Without Smart Flash there is nobody to say it: that is the thing to put right first.
 if(!quotaOnly(told))throw Error(told.flashAvailable===false?'SUBSCRIPTION_UNAVAILABLE':'BRIDGE_OUTDATED')
}

/** Connect only by a local logical name. Each new connection needs the owner's code check. A
 * valid link is reused for as long as it stays valid in this process; nothing is remembered
 * across processes. No silent fallback to the independent process, no automatic re-pairing and
 * no keep-alive: a link that ends stays ended until the next bridge_pair, its reason in `ended`.
 */
export class DesktopClient {
 constructor(private readonly mode:'simulation'|'subscription'='simulation'){}
 private link?:LocalConnection
 private lanes?:Lanes
 private hello:Hello={}
 private pairing?:AbortController
 private code?:string
 private alias?:string
 private error?:string
 private ended?:{reason:LinkEnd;at:number}
 private busyReason?:string
 private generation=0
 private links=0
 private canWrite=false
 private extended=false
 private state(){
   return {target:'desktop',alias:this.alias,paired:!!this.link,pending:!!this.pairing,
    code:this.code,error:this.error,simulation:this.mode==='simulation',mode:this.mode,allowSend:this.canWrite,
    // The owner's long grant (live host only); absent for the ordinary one.
    ...(this.link&&this.extended?{extended:true}:{}),
    // Links opened by this process so far: the current or last one's number.
    ...(this.links>0?{generation:this.links}:{}),
    // Why there is no link now. Absent while paired or pairing.
    ...(!this.link&&!this.pairing&&this.ended?{ended:{...this.ended}}:{}),
    ...(!this.link&&!this.pairing&&this.ended?.reason==='busy'
      ?{message:this.busyReason==='already-paired'?'这个会话已经连着另一个 T3，请用户先断开。':'另一个配对在等本人确认，请稍后再试。'}:{})}
 }
 private async pair(alias:string){
   // Revoke and expiry may close the pipe before this side next reads it: check the link first.
   if(this.link)await this.handle({kind:'connection'})
   if(this.link){
     if(this.alias!==alias)throw Error('ALREADY_PAIRING_OR_PAIRED')
     // The same valid grant in this process: reuse it; never a second owner prompt.
     return {...this.state(),reused:true}
   }
   if(this.pairing){
     if(this.alias!==alias)throw Error('ALREADY_PAIRING_OR_PAIRED')
     return this.state() // the same request, still waiting for the owner: same code
   }
   const epoch=++this.generation
   const ctrl=new AbortController()
   const codeReady=Promise.withResolvers<void>()
   const firstDecision=Promise.withResolvers<'accepted'|'failed'>()
   this.pairing=ctrl;this.alias=alias;this.error=undefined;this.ended=undefined;this.busyReason=undefined;this.canWrite=false;this.extended=false
   void connectLocal({name:alias,signal:ctrl.signal,
     ...(this.mode==='subscription'?{timeoutMs:SUBSCRIPTION_PAIR_TIMEOUT_MS}:{}),
     onCode:code=>{
      if(this.generation===epoch)this.code=code
      codeReady.resolve()
    }}).then(async link=>{
      firstDecision.resolve('accepted')
      try{
        if(epoch!==this.generation){link.close();return}
        const nonce=challenge()
        const proof=await link.request({kind:'identity',nonce},3000)
        if(!verifyIdentity(alias,nonce,this.code??'',proof))throw Error('UNVERIFIED_DESKTOP')
        const hello=await link.request({kind:'health'},3000) as Hello
        if(epoch!==this.generation){link.close();return}
        if(this.mode==='subscription'
          ? hello.simulation!==false||hello.mode!=='subscription'||hello.target!=='desktop'||hello.ready!==true
          : hello.simulation!==true)throw Error('UNEXPECTED_PEER')
        this.attach(link,hello)
      }catch(e){link.close();throw e}
    }).catch(e=>{
      if(this.generation===epoch){
        this.error=typeof e?.code==='string'?e.code:'LINK_FAILED'
        this.ended={reason:endOf(e),at:Date.now()}
        this.busyReason=typeof e?.reason==='string'?e.reason:undefined
        this.pairing=undefined;this.code=undefined
      }
      firstDecision.resolve('failed')
    }).finally(()=>{
      if(this.generation===epoch){this.pairing=undefined;this.code=undefined}
      codeReady.resolve()
      firstDecision.resolve('failed')
    })
   let timer:NodeJS.Timeout|undefined
   try{
     await Promise.race([codeReady.promise,new Promise<void>(resolve=>{timer=setTimeout(resolve,1800)})])
     clearTimeout(timer);timer=undefined
     // Wait briefly after sending E{ready} so an immediate refusal (e.g. another pairing already
     // waiting on the panel) settles here without returning a code that will never appear on the panel.
     if(this.generation===epoch&&this.pairing===ctrl&&this.code!==undefined){
       await Promise.race([firstDecision.promise,new Promise<void>(resolve=>{timer=setTimeout(resolve,200);timer.unref()})])
     }
   }
   finally{clearTimeout(timer)}
   return this.state()
 }
 private attach(link:LocalConnection,hello:Hello){
   this.link=link;this.lanes=new Lanes(link);this.hello=hello;this.links++;this.busyReason=undefined
   this.canWrite=hello.write===true;this.extended=hello.extended===true
   // The listener may end the link at any time (revoked, expired, closing): record why at once.
   void link.closed.then(e=>this.lost(link,e))
 }
 private lost(link:LocalConnection,e:unknown){
   if(this.link!==link)return
   this.generation++
   this.link=undefined;this.lanes?.abort(e);this.lanes=undefined
   this.canWrite=false;this.extended=false;this.code=undefined
   this.error='LINK_LOST';this.ended={reason:endOf(e),at:Date.now()};this.busyReason=undefined
   link.close()
 }
 async handle(c:Command):Promise<unknown>{
   assertCommand(c)
   if(c.kind==='pair')return this.pair(c.alias)
   if(c.kind==='disconnect'){this.close();return this.state()}
   const link=this.link,lanes=this.lanes,canWrite=this.canWrite
   if(!link||!lanes){
     if(c.kind==='connection'||c.kind==='health')return this.state()
     throw Error('PAIR_REQUIRED')
   }
   try{
    if(c.kind==='connection'){
      const hello=await lanes.send({kind:'health'},2500) as Hello|null
      if(this.link===link)this.extended=hello?.extended===true
      return this.state()
    }
    if(c.kind==='submit'&&this.mode==='subscription')await assertQuotaOnly(this.hello,()=>lanes.send({kind:'health'},5000))
    const reply=await lanes.send(c,c.kind==='wait'?(c.timeoutMs??15000)+3000:5000)
    return canWrite?reply:maskReadOnly(c,reply)
   }catch(e:any){
    if(fatal(e))this.lost(link,e)
    // A busy or slow listener has not lost the link: keep the grant and say the check did not finish.
    if(c.kind==='connection')return this.link===link?{...this.state(),check:typeof e?.code==='string'?e.code:'LINK_FAILED'}:this.state()
    throw e
   }
 }
 close(){
   const link=this.link,pairing=this.pairing
   this.generation++
   pairing?.abort();this.pairing=undefined
   this.link=undefined;this.canWrite=false;this.extended=false;this.code=undefined;this.busyReason=undefined
   this.lanes?.abort(new LocalLinkError('E_LINK_CLOSED','the link was closed locally',{reason:'closed-locally'}));this.lanes=undefined
   // An open link says goodbye, so the Host records an orderly end rather than a lost link.
   link?.close()
   if(link||pairing)this.ended={reason:link?'closed':'cancelled',at:Date.now()}
 }
}
