import type {Context} from '@deepseek-ai/cordis'
import type {SessionId} from '@deepseek-ai/dsh-session/types'
import {isIP} from 'node:net'
import {grantScope} from './grant-scope.ts'
import {
  devicePipe, forgetDevice, loadDevice, stillEnrolled, summarizeDevice,
  type Device, type DeviceSummary,
} from './remembered-device.ts'

/** The shared listener's channel keys already require possession of device.key.
 * This second check binds that authenticated peer to the one current local grant.
 * Multiple T3 processes have separate channels, not separate execution pools. */
export class DeviceBinding {
  readonly peers=new Set<string>()
  private activation?: Promise<void>
  private withdrawn=false
  constructor(private readonly dir:string, readonly device:Device,readonly profile?:string) {}
  get sessionId(){return this.device.sessionId}
  get name(){return devicePipe(this.device)}
  get write(){return this.device.write}
  get key(){return this.device.key}
  get rememberedAt(){return this.device.rememberedAt}
  get summary():DeviceSummary{return summarizeDevice(this.device)}
  /** A profile selects the record. Only its enrolled ID identifies the grant across sockets. */
  scopeFor(hostId:string,direction:string){
    if(this.profile===undefined)return 'live:'+this.sessionId
    return grantScope({hostId,direction,grantId:this.device.id,bindingId:this.sessionId})
  }
  current(){return !this.withdrawn && stillEnrolled(this.dir,this.device,this.profile)}
  accept(id:string){
    if(!this.current())return false
    this.peers.add(id)
    return true
  }
  authorize(id:string){
    if(!this.current()||!this.peers.has(id))throw Error('E_LINK_REVOKED')
    return this.write
  }
  /** Invalidate this in-memory binding without removing a newly written replacement file on disk. */
  withdraw(){
    this.withdrawn=true
    this.peers.clear()
  }
  /** Revoke this binding and CAS-remove its disk record. */
  revoke(){
    this.withdraw()
    forgetDevice(this.dir,this.device,this.profile)
  }
  /** Only an authorized new send or explicit routing action can open the
   * named session. A connection, health probe, history read or old ID cannot. */
  async activate(ctx:Context){
    if(!this.current()||!this.write)throw Error('E_LINK_REVOKED')
    const sid=this.sessionId as SessionId
    if(ctx.agents.get(sid))return
    if(this.activation)return this.activation
    const controller=ctx.get('sessionController') as unknown as {
      resolveAgent:(id:typeof sid)=>Promise<{agent?:{session?:{id:string}}}>
    }|undefined
    if(!controller)throw Error('SESSION_NOT_READY')
    const pending=controller.resolveAgent(sid).then(result=>{
      if(!this.current())throw Error('E_LINK_REVOKED')
      if(result.agent?.session?.id!==sid)throw Error('SESSION_NOT_READY')
    })
    this.activation=pending
    try{await pending}finally{this.activation=undefined}
  }
}

/** Whether this host runs in a local-only deployment where a remembered device grant is permitted. */
export function canUseRememberedHost(ctx:Context):boolean {
  const connection=ctx.get('connection') as unknown as {allowsRemoteAuthorities?:boolean}|undefined
  if(connection?.allowsRemoteAuthorities!==false)return false
  const server=ctx.get('webServer') as unknown as {host?:string}|undefined
  if(server){
    const host=server.host??''
    if(!(host==='::1'||(isIP(host)===4&&host.startsWith('127.'))))return false
  }
  return true
}

/** No local file is interpreted as authority by a remote/trusted-host deployment. */
export function rememberedBinding(ctx:Context,dir:string,profile?:string):DeviceBinding|undefined {
  if(!canUseRememberedHost(ctx))return
  const device=loadDevice(dir,profile)
  if(!device)return
  return new DeviceBinding(dir,device,profile)
}
