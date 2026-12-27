/** The project connector reconnects only on demand. Never resubmit a request
 * after a transport error: reconnect on the next command and consult the ID. */
import {connectLocal, LocalLinkError, type LocalConnection} from './local-link.ts'
import {Lanes,maskReadOnly} from './desktop-client.ts'
import {NEXT} from './health-report.ts'
import {deviceDirectory,devicePipe,loadDevice,stillEnrolled,type Device} from './remembered-device.ts'
import {assertCommand} from './commands.ts'
import type {Command} from './protocol.ts'

type Channel = {connection:LocalConnection;grant:Device;lanes:Lanes;hello:object}
const base = {target:'desktop',simulation:false,mode:'subscription',pending:false}
export class RememberedClient {
  private live?:Channel
  private opening?:Promise<Channel>
  private generation=0
  private detached=false
  constructor(readonly dir=deviceDirectory()){}
  private dropLink(){
    this.generation++
    this.live?.connection.close()
    this.live=undefined
  }
  private async connect(grant:Device):Promise<Channel>{
    if(this.live && this.live.grant.id===grant.id)return this.live
    if(this.opening)return this.opening
    const generation=this.generation
    const operation=connectLocal({name:devicePipe(grant),deviceKey:grant.key,onCode:()=>{},timeoutMs:4800})
    .then(async connection=>{
      if(this.generation!==generation||!stillEnrolled(this.dir,grant)){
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
        if(result?.target!=='desktop'||result.simulation!==false||result.mode!=='subscription'||result.write!==grant.write){
          this.dropLink()
          throw Error('UNEXPECTED_PEER')
        }
        if(this.generation!==generation||!stillEnrolled(this.dir,grant))throw Error('E_LINK_REVOKED')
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
    const grant=loadDevice(this.dir)
    if(command.kind==='disconnect'){
      this.close()
      return {...base,paired:false,allowSend:false,remembered:!!grant}
    }
    const probe=command.kind==='health'||command.kind==='connection'
    if(!grant||this.detached){
      this.dropLink()
      if(probe)return {...base,paired:false,remembered:!!grant,ready:false,allowSend:false,
        ...(grant&&this.detached?{error:'DEVICE_DETACHED'}:{})}
      throw Object.assign(Error('PAIR_REQUIRED'),this.detached&&grant?{code:'DEVICE_DETACHED'}:{})
    }
    if(command.kind==='pair')throw Error('ALREADY_PAIRING_OR_PAIRED')
    if(this.live && !stillEnrolled(this.dir,this.live.grant)){
      this.dropLink()
      throw Error('E_LINK_REVOKED')
    }
    let live:Channel|undefined
    try{
      const first=!this.live
      live=await this.connect(grant)
      if(this.detached||this.live!==live)throw Error('E_LINK_REVOKED')
      const response=probe&&first?live.hello:await live.lanes.send(probe?{kind:'health'}:command,
        command.kind==='wait'?(command.timeoutMs??15000)+3000:command.kind==='submit'?20000:5000)
      if(!probe)return live.grant.write?response:maskReadOnly(command,response)
      const health=response as {simulation?:boolean;mode?:string;write?:boolean;target?:string}
      if(health?.target!=='desktop'||health.simulation!==false||health.mode!=='subscription'||health.write!==grant.write){
        this.dropLink()
        throw Error('UNEXPECTED_PEER')
      }
      return {...health,...base,paired:true,remembered:true,allowSend:health.write}
    }catch(e){
      // Failure to find or finish opening a listener is an offline snapshot.
      // A health RPC failure still reaches the tool error; connection reports state.
      const peerFull=e instanceof LocalLinkError&&e.code==='E_LINK_BUSY'&&(e.reason==='busy'||e.reason==='already-paired')
      const offline=e instanceof LocalLinkError&&(e.code==='E_LINK_UNAVAILABLE'||e.reason==='pair-timeout')
      if(command.kind==='connection'||command.kind==='health'&&offline){
        const remembered=stillEnrolled(this.dir,grant)
        const reason=e instanceof LocalLinkError&&e.code==='E_LINK_REMOTE'&&e.remoteCode==='JOURNAL_BUSY'
          ?'JOURNAL_BUSY':peerFull?'E_LINK_BUSY':'LINK_UNAVAILABLE'
        return {...base,remembered,paired:false,ready:false,allowSend:false,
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
