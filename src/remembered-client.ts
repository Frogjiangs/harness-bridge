/** The project connector reconnects only on demand. Never resubmit a request
 * after a transport error: reconnect on the next command and consult the ID. */
import {connectLocal, LocalLinkError, type LocalConnection} from './local-link.ts'
import {assertQuotaOnly,Lanes,maskReadOnly} from './desktop-client.ts'
import {NEXT} from './health-report.ts'
import {profileDirectory} from './dsh-home.ts'
import {deviceDirectory,devicePipe,loadDevice,stillEnrolled,type Device} from './remembered-device.ts'
import {assertCommand} from './commands.ts'
import type {Command} from './protocol.ts'

type Channel = {connection:LocalConnection;grant:Device;lanes:Lanes;hello:object}
const desktop = {target:'desktop',simulation:false,mode:'subscription',pending:false}
export class RememberedClient {
  private live?:Channel
  private opening?:Promise<Channel>
  private generation=0
  private detached=false
  readonly dir:string
  constructor(private readonly baseDir=deviceDirectory(),readonly profile?:string){
    this.dir=profileDirectory(baseDir,profile)
  }
  private verify(hello:{target?:string;simulation?:boolean;mode?:string;write?:boolean},grant:Device){
    if(hello?.target!==desktop.target||hello.simulation!==false||hello.mode!==desktop.mode||hello.write!==grant.write){
      this.dropLink()
      throw Error('UNEXPECTED_PEER')
    }
  }
  private enrolled(grant:Device){return stillEnrolled(this.baseDir,grant,this.profile)}
  private dropLink(){
    this.generation++
    const live=this.live
    this.live=undefined
    live?.lanes.abort(new LocalLinkError('E_LINK_CLOSED','the link was closed locally',{reason:'closed-locally'}))
    live?.connection.close()
  }
  private async connect(grant:Device):Promise<Channel>{
    if(this.live && this.live.grant.id===grant.id)return this.live
    if(this.opening)return this.opening
    const generation=this.generation
    const operation=connectLocal({name:devicePipe(grant),deviceKey:grant.key,onCode:()=>{},timeoutMs:4800})
    .then(async connection=>{
      if(this.generation!==generation||!this.enrolled(grant)){
        connection.close()
        throw Error('E_LINK_REVOKED')
      }
      // Even if the first tool is submit, verify the peer *before* exposing
      // the prompt. A probe that opens the channel reuses this single reply.
      let hello:object
      try{
        const result=await connection.request({kind:'health'},3000) as {
          simulation?:boolean;mode?:string;write?:boolean;target?:string
        }
        this.verify(result,grant)
        if(this.generation!==generation||!this.enrolled(grant))throw Error('E_LINK_REVOKED')
        hello=result
      }catch(e){connection.close();throw e}
      const link={connection,grant,lanes:new Lanes(connection),hello}
      this.live=link
      void connection.closed.then(reason=>{
        link.lanes.abort(reason)
        if(this.live===link)this.live=undefined
      })
      return link
    })
    this.opening=operation
    try{return await operation}finally{if(this.opening===operation)this.opening=undefined}
  }
  async handle(command:Command):Promise<unknown>{
    assertCommand(command)
    const grant=loadDevice(this.baseDir,this.profile)
    if(command.kind==='disconnect'){
      this.close()
      return {...desktop,paired:false,allowSend:false,remembered:!!grant}
    }
    const probe=command.kind==='health'||command.kind==='connection'
    if(!grant||this.detached){
      this.dropLink()
      if(probe)return {...desktop,paired:false,remembered:!!grant,ready:false,allowSend:false,
        ...(grant&&this.detached?{error:'DEVICE_DETACHED'}:{})}
      throw Object.assign(Error('PAIR_REQUIRED'),this.detached&&grant?{code:'DEVICE_DETACHED'}:{})
    }
    if(command.kind==='pair')throw Error('ALREADY_PAIRING_OR_PAIRED')
    if(this.live && !this.enrolled(this.live.grant)){
      this.dropLink()
      throw Error('E_LINK_REVOKED')
    }
    let live:Channel|undefined
    try{
      const first=!this.live
      live=await this.connect(grant)
      if(this.detached||this.live!==live)throw Error('E_LINK_REVOKED')
      const {hello,lanes}=live
      if(command.kind==='submit')await assertQuotaOnly(hello,()=>lanes.send({kind:'health'},5000))
      const response=probe&&first?hello:await lanes.send(probe?{kind:'health'}:command,
        command.kind==='wait'?(command.timeoutMs??15000)+3000:command.kind==='submit'?20000:5000)
      if(!probe)return live.grant.write?response:maskReadOnly(command,response)
      const health=response as {simulation?:boolean;mode?:string;write?:boolean;target?:string}
      this.verify(health,grant)
      return {...health,...desktop,paired:true,remembered:true,allowSend:health.write}
    }catch(e){
      // Failure to find or finish opening a listener is an offline snapshot.
      // A health RPC failure still reaches the tool error; connection reports state.
      const peerFull=e instanceof LocalLinkError&&e.code==='E_LINK_BUSY'&&(e.reason==='busy'||e.reason==='already-paired')
      const offline=e instanceof LocalLinkError&&(e.code==='E_LINK_UNAVAILABLE'||e.reason==='pair-timeout')
      if(command.kind==='connection'||command.kind==='health'&&offline){
        const remembered=this.enrolled(grant)
        const reason=e instanceof LocalLinkError&&e.code==='E_LINK_REMOTE'&&e.remoteCode==='JOURNAL_BUSY'
          ?'JOURNAL_BUSY':peerFull?'E_LINK_BUSY':'LINK_UNAVAILABLE'
        return {...desktop,remembered,paired:false,ready:false,allowSend:false,
          ...(remembered?{error:reason,...(peerFull?{message:NEXT.rememberedHostFull}:{})}:{})}
      }
      throw e
    }
  }
  close(){
    this.detached=true
    this.dropLink()
  }
}
