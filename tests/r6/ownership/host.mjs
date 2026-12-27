// Private rc.2 host. Only the physical model stream and one tool body are held locally;
// panel, pairing, runner, journal and cancellation all go through the selected Bridge entry.
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {defineTool} from '@deepseek-ai/dsh-tools'
import {openLiveHost,held} from '../agent/live-fixture.ts'

const [entry,sid]=process.argv.slice(2)
const sharedHome=join(process.cwd(),'home')
assert.ok(process.send && process.env.DSH_HOME===sharedHome)
const url=pathToFileURL(entry).href
// Same peer resolution as check-upgrade-data.mjs, without writing into a package.
registerHooks({resolve(id,context,next){
  return next(id,context.parentURL===url&&id.startsWith('@deepseek-ai/')
    ? {...context,parentURL:import.meta.url} : context)
}})
process.on('disconnect',()=>process.exit())
const host=await openLiveHost({panel:true})
await host.ctx.plugin(await import('@deepseek-ai/dsh-session-persistence-jsonl'),{root:join(host.work,'sessions'),compression:'none'})
// The agent fixture has its own session store. Both Bridge instances deliberately
// open the same *temporary* live job journal and enrollment.
process.env.DSH_HOME=sharedHome
await host.open(sid)
const bridge=await import(url)
process.send({seq:-1}) // about to open the live journal
const plugin=await host.ctx.plugin(bridge)
assert.equal(plugin.state,2,'live Bridge entry must be active')
let started=0,aborted=0
const lateStop=Promise.withResolvers()
const panel=(id,command)=>host.ctx.typertGateway.invoke({peer:host.ctx.connection.browserPeer,
  namespace:'harnessBridge',method:'request',args:{sessionId:id,command}})
const actions={
  async open({id}){await host.open(id)},
  panel:({id=sid,command})=>panel(id,command),
  race:()=>Promise.allSettled([
    panel(sid,{kind:'enable',alias:'first'}),panel(sid,{kind:'disable'}),
    panel(sid,{kind:'enable',alias:'too-early'}),
  ]).then(results=>results.map(r=>r.status)),
  // Smart Flash (0.2.25, P0-7) ends a model stream that ignores the abort by itself, so the
  // late stop is held where DSH has to wait: it drains a started tool body before the turn
  // can end. The turn sees the abort at once and stays open until stopConfirmed.
  slowCancel(){
    host.ctx.get('tools').register(defineTool({
      name:'late_stop',description:'Offline probe: returns only once the test confirms the stop.',
      parameters:{},
      output:{schema:{type:'object',additionalProperties:false,properties:{stopped:{type:'boolean'}}},
        render:()=>[{type:'text',text:'stopped'}]},
      async execute(_args,{signal}){
        started++
        signal.addEventListener('abort',()=>{aborted++},{once:true})
        await lateStop.promise
        return {stopped:true}
      },
    }))
    host.go.script(sid,async function* (){
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text:'offline'}
      yield {type:'block-end',index:0,block:{type:'text',text:'offline'}}
      yield {type:'block-start',index:1,blockType:'tool-call'}
      yield {type:'block-end',index:1,block:{type:'tool-call',id:'late-stop',name:'late_stop',arguments:'{}'}}
      yield {type:'usage',usage:{inputTokens:11,outputTokens:3}}
      yield {type:'finish',reason:{kind:'tool-calls'}}
    })
  },
  stopConfirmed(){lateStop.resolve()},
  hold({id=sid}){
    host.go.script(id,held(new Promise(()=>{}),'offline','done',options=>{
      started++
      options.signal.addEventListener('abort',()=>{aborted++},{once:true})
    }))
  },
  counts:()=>({started,aborted}),
  close:async()=>{await plugin.dispose();await host.close()},
}
process.on('message',async ({seq,op,args})=>{
  try{process.send({seq,value:await actions[op](args)})}
  catch(e){process.send({seq,error:e?.message??String(e)})}
})
// IPC is available now. The parent observes listener recovery through the panel.
process.send({seq:0,value:true})
