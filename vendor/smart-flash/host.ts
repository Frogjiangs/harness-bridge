import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { LlmAdapter, isAgentLoopRequest, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { registerBridge, LOGICAL_MODEL, LOGICAL_MAX_OUTPUT } from './bridge.ts'
import { MODEL, ROUTES, SIM_PROVIDER, SMART_PROVIDER, SMART_MODEL, type Route } from './contracts.ts'
import { failure, simulatedResponse } from './mock.ts'
import { projectHostUsage } from './host-usage.ts'
import { SessionRouter, SharedPool, type ProjectPort, type StatePort } from './session-router.ts'
import { registerTree } from './tree-binding.ts'
import type { BudgetPort } from './bench-ledger.ts'

/** These endpoints cannot reach network transports, files, external tools, or credentials.
 * Keep the model menu free of physical (internal-only) provider entries. */
class LocalRoute extends LlmAdapter {
  constructor(private readonly route:Route,private readonly lookup:(s:string)=>SessionRouter|undefined){super()}
  override async resolveModel(provider:string,model:string):Promise<LlmResolvedModelInfo> {
    if(model!==MODEL[this.route]||provider!==SIM_PROVIDER(this.route))throw Error('模拟线路不匹配')
    return {...LOGICAL_MODEL,provider,id:model,name:'模拟 / '+model}
  }
  override async *stream(o:GenerateOptions) {
    const session=o.sessionId&&this.lookup(o.sessionId)
    if(!session){yield failure('INVALID_REQUEST','缺少模拟任务');return}
    yield* simulatedResponse(this.route,session.view().scenario,o.signal)
  }
}

type Opener='user'|'child'|'other'
type Stamp={turn:number;step:number;signal:AbortSignal;child:boolean}
/** Sources are written by the host, never by the model. */
const openerOf=(ms:readonly {source:{kind:string}}[]):Opener=>ms.some(m=>m.source.kind==='user')?'user':ms.some(m=>m.source.kind==='subagent-settled')?'child':'other'
/** Synthetic sizing policy only. This is not an attested tokenizer bound for a live deployment. */
const boundsOf=(o:GenerateOptions)=>({inputUpper:Buffer.byteLength(JSON.stringify([o.messages,o.tools??[]]))+1024,maxOutput:o.maxTokens??LOGICAL_MAX_OUTPUT})
export function installSimulation(ctx:Context, ledger:BudgetPort, externalTestWires=false,settings?:(id:string)=>ProjectPort|undefined,store?:StatePort){
  const sessions=new Map<string,SessionRouter>()
  const steps=new Map<string,Stamp>()
  const begun=new Map<string,number>()
  const openers=new Map<string,Opener>()
  const pool=new SharedPool()
  const tree=registerTree(ctx,id=>sessions.get(id)?.tasks)
  const get=(id:string)=>{
    let current=sessions.get(id)
    if(!current){current=new SessionRouter(id,ledger,pool,settings?.(id),store);sessions.set(id,current)}
    return current
  }
  if(!externalTestWires){
    for(const route of ROUTES){
      ctx.llm.registerAdapter([SIM_PROVIDER(route)],new LocalRoute(route,id=>sessions.get(tree.rootFor(id)??id)))
    }
  }
  ctx.on('agent/pre-step',async ({agent,turn,step,signal,modelSelection,messages},next)=>{
    const decision=await next()
    if(decision.kind!=='reject'&&modelSelection.provider===SMART_PROVIDER&&modelSelection.model===SMART_MODEL){
      const id=String(agent.session.id)
      steps.set(id,{turn,step,signal,child:!!agent.session.header.parentSession})
      if(step===1){
        const opener=openerOf(messages)
        const returns=messages.map(m=>m.source as {kind:string;senderSessionId?:string}).filter(s=>s.kind==='subagent-settled')
        const trusted=returns.every(s=>!!s.senderSessionId&&tree.ownsReturn(s.senderSessionId,id))
        openers.set(id,trusted?opener:'other')
      }
    }
    return decision
  })
  ctx.on('session/event',(session,event)=>{
    if(event.type==='step/end'||event.type==='turn/end')steps.delete(session.id)
  })
  const forget=(id:string)=>{
    sessions.get(id)?.end()
    sessions.delete(id);steps.delete(id);begun.delete(id);openers.delete(id)
  }
  ctx.on('session/disposed',s=>forget(s.id))
  ctx.effect(()=>()=>{for(const id of [...sessions.keys()])forget(id)},'smart-flash: release simulated sessions')
  // The router settles the routes' fixed sample; the host gets a projection of the request it sent.
  // External test wires keep their own metering untouched.
  const toHost=(o:GenerateOptions,chunks:AsyncIterable<StreamChunk>)=>externalTestWires?chunks:projectHostUsage(o,chunks)
  registerBridge(ctx,async function*(o,invoke){
    const id=o.sessionId
    const stamp=id&&steps.get(id)
    if(!id||!stamp||o.purpose!==undefined||!isAgentLoopRequest(o)||o.signal!==stamp.signal){
      yield failure('INVALID_REQUEST','辅助调用或未绑定请求不能使用本任务额度。');return
    }
    if(stamp.child){
      const root=tree.rootFor(id)
      const parent=root&&root!==id?sessions.get(root):undefined
      if(!parent){yield failure('INVALID_REQUEST','子会话尚未确权，不能继承任务额度');return}
      yield* toHost(o,parent.dispatch(invoke,o.signal,id+':'+stamp.turn+':'+stamp.step,stamp.step===1,id,boundsOf(o)))
      return
    }
    const opener=openers.get(id)??'other'
    if(opener==='other'||opener==='child'&&!begun.has(id)){yield failure('INVALID_REQUEST','非用户委托不继承任务授权');return}
    const session=get(id)
    const prior=begun.get(id)
    if(prior!==stamp.turn)session.enter(opener,prior===undefined)
    begun.set(id,stamp.turn)
    // A steering correction within the same turn retains its task, a new turn never gets its grant.
    const stepId=id+':'+stamp.turn+':'+stamp.step
    yield* toHost(o,session.dispatch(invoke,o.signal,stepId,stamp.step===1,id,boundsOf(o)))
  })
  return {get,forget,lookup:(id:string)=>sessions.get(id)}
}
