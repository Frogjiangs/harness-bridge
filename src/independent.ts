import {mkdirSync,realpathSync,statSync} from 'node:fs'
import {join,isAbsolute,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import {AcpClient,AcpRequestError} from './acp-client.ts'
import {PICKS,Sidecar,type RouteView} from './route-sidecar.ts'
import {normalizeUpdate} from './safe-event.ts'
import type {Backend} from './runner.ts'
import type {Pick} from './protocol.ts'

/** Same shape the command surface accepts for a session id. */
const SESSION_ID=/^[\w.:-]{1,100}$/
/** One bridge_route reply. `sessionPick` (this session's own choice) and `defaultPick` live in
 * this bridge process only: a restart forgets both and never reports one as restored. */
export type RouteReply=RouteView&{
 sessionId:string
 defaultPick:Pick
 sessionPick:Pick|null
 /** What the next prompt on this session applies first: its own pick, else the default. */
 nextPick:Pick
 pickRetention:'process'
}

/** Exclusive ownership dies with the OS handle, not a stale PID file. */
export function lockState(dir:string){
  const db=new DatabaseSync(join(dir,'writer.sqlite'))
  try{db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')}
  catch{db.close();throw Error('STATE_IN_USE')}
  return ()=>db.close()
}
export function localDirectory(dir:string,create=false){
 if(!isAbsolute(dir)||dir.includes('\0')||/^[\\/]{2}/.test(dir))throw Error('ABSOLUTE_LOCAL_PATH_REQUIRED')
 if(create)mkdirSync(dir,{recursive:true,mode:0o700})
 const real=realpathSync.native(resolve(dir))
 if(!statSync(real).isDirectory()||/^[\\/]{2}/.test(real))throw Error('LOCAL_DIRECTORY_REQUIRED')
 return real
}
function childEnv(state:string){
 const env:Record<string,string>={HB_STATE_DIR:state,DSH_HOME:join(state,'home'),DSH_AGENTS_HOME:join(state,'agents'),
   HOME:state,USERPROFILE:state,APPDATA:state,LOCALAPPDATA:state,TEMP:state,TMP:state,TMPDIR:state,HB_ACP_MCP:'reject'}
 for(const key of ['SystemRoot','WINDIR','LANG','LC_ALL','TZ'])if(process.env[key])env[key]=process.env[key]!
 return env
}

type Options={root:string;state:string;hostPath?:string;onExit:(err:Error)=>void;ownsSession?:(id:string)=>boolean;timeoutMs?:number}
export class Independent implements Backend{
 private client:AcpClient
 readonly sidecar=new Sidecar()
 private opened=new Set<string>()
 private idle=new Set<string>()
 private closing=new Map<string,Promise<void>>()
 private last?:string
 private choice?:Pick
 /** A named route's pick for its own session. Beats `choice`; process memory only. */
 private picks=new Map<string,Pick>()
 /** A named pick on its way to the host. A prompt on that session waits for it to land. */
 private routing=new Map<string,Promise<unknown>>()
 /** Sessions a named route reopened only to read or set. Closed again unless a job takes them over. */
 private visits=new Map<string,number>()
 private connected=false
 private gone=false
 private listeners=new Map<string,Parameters<Backend['run']>[3]>()
 constructor(private opts:Options){
   this.client=this.makeClient()
 }
 private makeClient(){
   const opts=this.opts
   const hostPath=opts.hostPath??fileURLToPath(new URL('./acp-host.js',import.meta.url))
   return new AcpClient({command:process.execPath,args:[hostPath],cwd:opts.root,env:childEnv(opts.state),
     timeoutMs:opts.timeoutMs??20000,onChild:child=>this.sidecar.attach(child),onExit:e=>{this.connected=false;this.gone=true;opts.onExit(e)},
     onUpdate:(session,update)=>{
       const event=normalizeUpdate(update)
       if(event)this.listeners.get(session)?.(event.type,event.data,event.progress)
     }})
 }
 health(){return {target:'acp',connected:this.connected,disconnected:this.gone,openSessions:this.opened.size,simulation:true}}
 private async connect(){
   if(this.gone)throw Error('WORKER_DISCONNECTED')
   const client=this.client
   try{await client.connect()}catch{
     // A failed initial handshake sent no prompt. Only a new request can try again.
     await client.dispose()
     if(client===this.client&&!this.gone)this.client=this.makeClient()
     throw Error('ACP_HANDSHAKE_FAILED')
   }
   this.connected=true
 }
 async acquire(id?:string){
   await this.connect()
   if(id){
     // A job takes over a session a named route reopened, so that route never closes it under the job.
     this.idle.delete(id);this.visits.delete(id)
     await this.closing.get(id)
     if(!this.opened.has(id)&&this.opts.ownsSession&&!this.opts.ownsSession(id))throw Error('UNKNOWN_SESSION')
   }
   if(!id){id=await this.client.open(this.opts.root)}
   else if(!this.opened.has(id)){await this.client.resume(id,this.opts.root)}
   this.opened.add(id);this.last=id
   return id
 }
 private closeSession(id:string){
   this.idle.delete(id);this.opened.delete(id)
   if(this.last===id)this.last=undefined
   const close=this.client.close(id).finally(()=>this.closing.delete(id))
   this.closing.set(id,close)
   return close
 }
 async release(id:string){
   if(this.gone||!this.opened.has(id)||this.listeners.has(id))return
   this.idle.add(id)
   if(this.idle.size>8){
     const old=[...this.idle].find(session=>session!==this.last)
     if(old)await this.closeSession(old)
   }
 }
 /** Unnamed: read or set the bridge-wide default, shown on the latest session (as before).
  * Named: read or set that session's own pick only. Neither ever sends a prompt. */
 async route(pick?:Pick,sessionId?:string):Promise<RouteReply>{
   if(pick!==undefined&&!PICKS.includes(pick))throw Error('INVALID_ROUTE')
   return sessionId===undefined?this.routeDefault(pick):this.routeSession(sessionId,pick)
 }
 private async routeDefault(pick?:Pick){
   // A default is a preference, never a payment grant. First use does not send a prompt.
   const id=this.last??await this.acquire()
   const landing=this.routing.get(id)
   if(landing)await landing.catch(()=>{})
   if(pick&&this.listeners.size)throw Error('SESSION_BUSY')
   // The default only fills sessions without a pick of their own; it never overrides a named one.
   const view=await this.sidecar.route(id,this.picks.has(id)?undefined:pick)
   if(pick)this.choice=pick
   return this.reply(id,view)
 }
 private async routeSession(id:string,pick?:Pick){
   if(typeof id!=='string'||!SESSION_ID.test(id))throw Error('UNKNOWN_SESSION')
   if(this.gone)throw Error('WORKER_DISCONNECTED')
   // Never creates a session: one open in this bridge, or one this workspace's job log already names.
   // Anything else is refused before a worker starts or a session is reopened.
   if(!this.opened.has(id)&&!this.opts.ownsSession?.(id))throw Error('UNKNOWN_SESSION')
   if(pick!==undefined&&this.listeners.has(id))throw Error('SESSION_BUSY')
   let visit=false
   try{
     await this.connect()
     await this.closing.get(id)?.catch(()=>{})
     if(!this.opened.has(id)){
       visit=true;this.visits.set(id,(this.visits.get(id)??0)+1)
       try{await this.client.resume(id,this.opts.root)}
       catch(e){throw Error(e instanceof AcpRequestError?'UNKNOWN_SESSION':'ROUTE_UNAVAILABLE')}
       this.opened.add(id)
     }else if(this.visits.has(id)){visit=true;this.visits.set(id,this.visits.get(id)!+1)}
     if(pick===undefined)return this.reply(id,await this.sidecar.route(id))
     // Checked again at the last synchronous step: a prompt that started meanwhile keeps its turn.
     if(this.listeners.has(id))throw Error('SESSION_BUSY')
     const change=this.sidecar.route(id,pick).then(view=>{this.picks.set(id,pick);return view})
     this.routing.set(id,change)
     try{return this.reply(id,await change)}
     finally{if(this.routing.get(id)===change)this.routing.delete(id)}
   }finally{if(visit)this.leave(id)}
 }
 /** End a named route's visit: close the session again unless a job took it over meanwhile. */
 private leave(id:string){
   const n=this.visits.get(id)
   if(n===undefined)return
   if(n>1){this.visits.set(id,n-1);return}
   this.visits.delete(id)
   // Whatever a job or the default view uses stays open: running, parked idle, or the latest session.
   if(this.opened.has(id)&&!this.listeners.has(id)&&!this.idle.has(id)&&this.last!==id)void this.closeSession(id).catch(()=>{})
 }
 private reply(id:string,view:RouteView):RouteReply{
   const own=this.picks.get(id),defaultPick=this.choice??'auto'
   return {sessionId:id,...view,defaultPick,sessionPick:own??null,nextPick:own??defaultPick,pickRetention:'process'}
 }
 async run(id:string,text:string,signal:AbortSignal,emit:Parameters<Backend['run']>[3]){
   if(this.listeners.has(id))throw Error('SESSION_BUSY')
   this.listeners.set(id,emit)
   let prompted=false
   const cancel=()=>{if(prompted)void this.client.cancel(id).catch(()=>{})}
   signal.addEventListener('abort',cancel,{once:true})
   try{
     // A named pick sent just before this turn lands first. The session's own pick beats the default.
     const landing=this.routing.get(id)
     if(landing)await landing.catch(()=>{})
     const pick=this.picks.get(id)??this.choice
     if(pick)await this.sidecar.route(id,pick)
     signal.throwIfAborted()
     prompted=true
     const result=await this.client.prompt(id,text)
     if(result.stopReason==='cancel_unconfirmed'){
       // An expired local timer is not evidence of a free worker. Wait for
       // the session-close reply or withdraw this worker before returning.
       try{
         if(!this.client.sessionCapabilities.close)throw Error('NO_CLOSE')
         await this.closeSession(id)
       }catch{
         this.gone=true;this.connected=false
         await this.client.dispose()
         this.opts.onExit(Error('ACP_STOP_UNCONFIRMED'))
       }
       return result
     }
     // A lost statistics response must never turn a completed prompt into a resend.
     try{
       const view=await this.sidecar.route(id)
       if(view.active)emit('route',{active:view.active,attempts:view.attempts.length,simulated:true})
     }catch{emit('status',{status:'telemetry_unavailable'},false)}
     return result
   }finally{signal.removeEventListener('abort',cancel);this.listeners.delete(id)}
 }
 async dispose(){this.gone=true;this.connected=false;await this.client.dispose()}
}
