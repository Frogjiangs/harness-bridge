import type { SessionRouter } from '../vendor/smart-flash/session-router.ts'
import type { Pick } from './protocol.ts'
import {randomUUID} from 'node:crypto'
import type {ChildProcess} from 'node:child_process'

/** Only this projection can leave Smart Flash. No approval, profile, raw log or secret fields. */
export async function smartRoute(router:SessionRouter,pick?:Pick) {
  let v=router.view()
  if(pick!==undefined){
    if(pick!=='auto'&&pick!=='go'&&pick!=='ollama')throw Error('INVALID_ROUTE')
    if(v.running)throw Error('SESSION_BUSY')
    v=await router.execute({kind:'pick',taskId:v.taskId,rev:v.rev,commandId:randomUUID(),value:pick})
  }
  return {simulation:true,mode:v.intent.mode,active:v.active,fixed:v.intent.fixed,
    budget:{active:v.budget.active,available:v.budget.available},meters:v.meters,lanes:v.lanes,
    attempts:v.log.slice(-10).map(a=>({route:a.route,state:a.state,elapsed:a.elapsed,listMicro:a.listMicro}))}
}
export type RouteView=Awaited<ReturnType<typeof smartRoute>>
/** Every pick a bridge caller may send. `official` is never one of them. */
export const PICKS:readonly unknown[]=Object.freeze(['auto','go','ollama'] satisfies Pick[])
type Studio={get:(id:string)=>SessionRouter}
const tag='hb-route-v1'
/** Separate inherited Node IPC descriptor. Never contaminates ACP stdout. */
export function installSidecar(studio:Studio,hasSession:(id:string)=>boolean) {
  const handle=async (value:unknown)=>{
    const msg=value as {tag:string;id:string;sessionId:string;pick?:Pick}
    if(!msg||msg.tag!==tag||typeof msg.id!=='string'||typeof msg.sessionId!=='string'||msg.sessionId.length>150)return
    const send=(payload:object)=>{if(process.connected)process.send?.({tag,id:msg.id,...payload},()=>{})}
    if(!hasSession(msg.sessionId)){send({error:'ROUTE_REFUSED'});return}
    try{ send({view:await smartRoute(studio.get(msg.sessionId),msg.pick)}) }catch{send({error:'ROUTE_REFUSED'})}
  }
  process.on('message',handle)
  return ()=>{process.off('message',handle)}
}
export class Sidecar {
  private child?:ChildProcess
  attach(c:ChildProcess){this.child=c}
  /** One request, addressed to exactly one session. The host checks that session exists. */
  route(sessionId:string,pick?:Pick):Promise<RouteView>{
    const child=this.child
    if(!child?.connected)return Promise.reject(Error('ROUTE_UNAVAILABLE'))
    // The host drops a malformed request without a reply; refuse it here instead of waiting it out.
    if(typeof sessionId!=='string'||!sessionId||sessionId.length>150)return Promise.reject(Error('ROUTE_REFUSED'))
    if(pick!==undefined&&!PICKS.includes(pick))return Promise.reject(Error('INVALID_ROUTE'))
    const id=randomUUID()
    return new Promise((resolve,reject)=>{
      const done=()=>{clearTimeout(timer);child.off('message',onMessage);child.off('disconnect',lost)}
      const lost=()=>{done();reject(Error('ROUTE_UNAVAILABLE'))}
      function onMessage(data:any){
        if(!data||data.tag!==tag||data.id!==id)return
        done()
        if(data.error||!data.view)reject(Error('ROUTE_REFUSED'));else resolve(data.view)
      }
      const timer=setTimeout(lost,3500)
      child.on('message',onMessage);child.once('disconnect',lost)
      child.send({tag,id,sessionId,pick},error=>{if(error)lost()})
    })
  }
}
