import {createHash} from 'node:crypto'
import {join,relative,sep,isAbsolute} from 'node:path'
import {assertCommand} from './commands.ts'
import {JobStore} from './store.ts'
import {Runner} from './runner.ts'
import {jobs} from './job-api.ts'
import {Independent,localDirectory,lockState} from './independent.ts'
import {DesktopClient} from './desktop-client.ts'
import type {Handle} from './protocol.ts'

export type Config={root:string;state:string;target?:'desktop'|'acp';parallel?:number;hostPath?:string}
function contains(parent:string,child:string){
 const path=relative(parent,child)
 return !isAbsolute(path)&&path!=='..'&&!path.startsWith('..'+sep)
}
export function createBroker(config:Config){
 const root=localDirectory(config.root)
 if(contains(root,config.state)||contains(config.state,root))throw Error('SEPARATE_STATE_REQUIRED')
 const state=localDirectory(config.state,true)
 if(contains(root,state)||contains(state,root))throw Error('SEPARATE_STATE_REQUIRED')
 const release=lockState(state)
 let store:JobStore
 try{store=new JobStore(join(state,'tasks.sqlite'))}catch(e){release();throw e}
 const scope='isolated:'+createHash('blake2s256').update(root).digest('hex')
 let runner:Runner
 const adapter=new Independent({root,state:join(state,'acp'),hostPath:config.hostPath,
   ownsSession:id=>store.ownsSession(scope,id),onExit:()=>runner.interrupt('ACP_DISCONNECTED')})
 const remote=new DesktopClient()
 let target=config.target??'acp'
 let stopped=false
 try{
   runner=new Runner(store,scope,adapter,{maxActive:config.parallel??4})
   runner.recover()
 }catch(e){store.close();release();throw e}
 const handle:Handle=async c=>{
   if(stopped)throw Error('STOPPED')
   assertCommand(c)
   if(c.kind==='pair'&&target!=='desktop'){
     if(runner.hasInFlight()||store.listActive(1,scope).length)throw Error('ACTIVE_JOBS')
     target='desktop'
   }
   if(target==='desktop')return remote.handle(c)
   if(c.kind==='connection'||c.kind==='health')return adapter.health()
   if(c.kind==='disconnect')return {target:'acp',paired:false,simulation:true}
   // Named sessions are checked against this workspace's job log (ownsSession) before any reopen.
   return jobs(runner,c,{canWrite:true,desktop:false,route:(pick,id)=>adapter.route(pick,id)})
 }
 const close=async()=>{
   if(stopped)return
   stopped=true
   remote.close()
   try{await runner.stop();await adapter.dispose()}
   finally{store.close();release()}
 }
 // Local operator access only. Deliberately absent from the MCP vocabulary.
 return {handle,close,acknowledge:(id:string)=>runner.acknowledge(id)}
}
