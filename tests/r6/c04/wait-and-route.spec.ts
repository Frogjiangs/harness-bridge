/** N14 / C04 · 0.2.18: a job waiting for a busy session or a subscription line says why (status, wait,
 * events, timeline), is never called stuck for it, still cancels at once; a route read says who changed
 * the line. Route names in waits are validated strings (not hardcoded to go | ollama). Smart Flash without
 * these fields behaves as before. */
import type {Context} from '@deepseek-ai/cordis'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Runner,type Backend} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'
import {jobs} from '../../../src/job-api.ts'
import {liveRoute,subscriptionsOf,waitView} from '../../../src/live-service.ts'
import {pickedText,waitText} from '../../../src/client/BridgePanel.tsx'

afterEach(()=>{vi.useRealTimers()})

type Emit=(type:string,data:unknown,progress?:boolean)=>void
function setup(){
  const db=new JobStore(':memory:')
  let emit:Emit|undefined
  let finish:(()=>void)|undefined
  const backend:Backend={
    acquire:async()=>'s1',
    run:(_s,_text,signal,e)=>new Promise(resolve=>{
      emit=e
      signal.addEventListener('abort',()=>resolve({stopReason:'cancelled',text:''}),{once:true})
      finish=()=>resolve({stopReason:'end_turn',text:'ok'})
    }),
  }
  const runner=new Runner(db,'live:s1',backend,{maxActive:1,maxQueued:1,simulation:false})
  return {runner,emit:()=>emit!,finish:()=>finish!()}
}
async function running(r:ReturnType<typeof setup>,requestId:string){
  const job=r.runner.submit(requestId,'hi','s1') as {id:string}
  await vi.waitFor(()=>{expect(r.runner.status(job.id).state).toBe('running');r.emit()})
  return job.id
}
const T=Date.UTC(2026,11,16,16,20,0)

describe('a job waiting for a line', () => {
  it('shows the wait in status, wait, events and timeline, and is not called stuck past the stall threshold', async () => {
    vi.useFakeTimers({now:T,toFake:['Date']})
    const r=setup()
    const id=await running(r,'req-wait')
    const since=Date.now()
    // Anything beyond the enum, route string and times (an endpoint, an account) never reaches the journal or T3.
    r.emit()('wait',{state:'waiting',reason:'capacity',route:'ollama',since,until:since+120_000,endpointId:'ollama-1',account:'a1'},false)
    vi.setSystemTime(Date.now()+130_000)
    const st=r.runner.status(id) as ReturnType<Runner['status']>&{waiting?:unknown}
    expect(st.state).toBe('running')
    expect(st.waiting).toEqual({reason:'capacity',route:'ollama',since,until:since+120_000})
    expect(st.activity.kind).toBe('waiting')
    expect(st.activity.action).toBe('none')
    expect(st.activity.message).toBe('等 Ollama 空出名额，已等 130 秒。正在排队，不是卡住；要停可以直接取消。')
    // bridge_wait (until:'event' and until:'terminal' timeout) surfaces both job.waiting and status.wait events.
    const waitReply=await jobs(r.runner,{kind:'wait',id,after:0,timeoutMs:20,until:'terminal'},{
      canWrite:false,desktop:true,live:true,sessionId:'s1',route:async()=>({}),
    }) as {job:Record<string,unknown>&{activity:{kind:string};waiting?:unknown};events:{type:string;data:unknown}[]}
    expect(waitReply.job.requestId).toBeNull()
    expect(waitReply.job.waiting).toEqual({reason:'capacity',route:'ollama',since,until:since+120_000})
    expect(waitReply.job.activity.kind).toBe('waiting')
    expect(waitReply.events.filter(e=>e.type==='status.wait').map(e=>e.data))
      .toEqual([{state:'waiting',reason:'capacity',route:'ollama',since,until:since+120_000}])
    const events=r.runner.events(id).filter(e=>e.type==='status.wait')
    expect(events.map(e=>e.data)).toEqual([{state:'waiting',reason:'capacity',route:'ollama',since,until:since+120_000}])
    expect(r.runner.trace(id).steps.map(s=>s.phase)).toEqual(['queued','running','waiting'])
    // The wait ends: the stall clock restarts there, and the job is running again, not waiting.
    r.emit()('wait',{state:'ended'},false)
    vi.setSystemTime(since+190_000)
    const after=r.runner.status(id) as ReturnType<Runner['status']>&{waiting?:unknown}
    expect(after.waiting).toBeUndefined()
    expect(after.activity.kind).toBe('running')
    r.finish()
    await vi.waitFor(()=>expect(r.runner.status(id).state).toBe('completed'))
    expect(r.runner.trace(id).steps.map(s=>s.phase)).toEqual(['queued','running','waiting','completed'])
  })

  it('wakes bridge_wait(until:event) on status.wait and accepts arbitrary registered route names (N11)', async () => {
    const r=setup()
    const id=await running(r,'req-n11-wait')
    const after=r.runner.status(id).lastSeq
    const pending=r.runner.wait(id,after,5_000,'event')
    const since=Date.now()-12_000
    r.emit()('wait',{state:'waiting',reason:'capacity',route:'kimi-pro',since,until:since+120_000},false)
    const reply=await pending as {job:ReturnType<Runner['status']>&{waiting?:unknown};events:{type:string;data:unknown}[]}
    expect(reply.job.waiting).toEqual({reason:'capacity',route:'kimi-pro',since,until:since+120_000})
    expect(reply.job.activity.kind).toBe('waiting')
    expect(reply.job.activity.message).toContain('等 kimi-pro 空出名额')
    expect(reply.events.at(-1)).toMatchObject({type:'status.wait',data:{state:'waiting',reason:'capacity',route:'kimi-pro',since}})
    r.finish()
    await vi.waitFor(()=>expect(r.runner.status(id).state).toBe('completed'))
  })

  it('without wait reports (older Smart Flash) the same silence is reported as stalled, as before', async () => {
    vi.useFakeTimers({now:T,toFake:['Date']})
    const r=setup()
    const id=await running(r,'req-old')
    vi.setSystemTime(Date.now()+130_000)
    const st=r.runner.status(id) as ReturnType<Runner['status']>&{waiting?:unknown}
    expect(st.waiting).toBeUndefined()
    expect(st.activity.kind).toBe('stalled')
    expect(r.runner.trace(id).steps.map(s=>s.phase)).toEqual(['queued','running'])
  })

  it('cancels at once while waiting and never reports stalled while cancelling after a long wait', async () => {
    vi.useFakeTimers({now:T,toFake:['Date']})
    const r=setup()
    const id=await running(r,'req-cancel')
    r.emit()('wait',{state:'waiting',reason:'rate_limited',route:'go',since:Date.now()},false)
    vi.setSystemTime(Date.now()+130_000)
    const asked=Date.now()
    const cancelling=r.runner.cancel(id) as ReturnType<Runner['status']>&{waiting?:unknown}
    expect(cancelling.waiting).toBeUndefined()
    expect(cancelling.activity.kind).not.toBe('stalled')
    await vi.waitFor(()=>expect(r.runner.status(id).state).toBe('cancelled'))
    expect(Date.now()-asked).toBeLessThan(1_000)
    expect((r.runner.status(id) as {waiting?:unknown}).waiting).toBeUndefined()
  })

  it('surfaces waitingBusy (session_busy) in status, wait, events and timeline without spamming, clears on idle, and cancels at once', async () => {
    const db=new JobStore(':memory:')
    let isBusy=true
    let runs=0
    const backend:Backend={
      acquire:async()=>'s-busy',
      busy:()=>isBusy,
      run:async()=>{runs++;return {stopReason:'end_turn',text:'done'}},
    }
    const runner=new Runner(db,'live:s-busy',backend,{maxActive:1,maxQueued:1,timeoutMs:60_000,simulation:false,session:'s-busy'})
    try{
      const job=runner.submit('req-busy-1','hi','s-busy') as {id:string}
      await vi.waitFor(()=>{
        const st=runner.status(job.id) as ReturnType<Runner['status']>&{waiting?:unknown}
        expect(st.waiting).toBeDefined()
      })
      // Let multiple busy poll cycles elapse: status.wait must be journaled only once (no spam).
      await new Promise(r=>setTimeout(r,140))
      const st=runner.status(job.id) as ReturnType<Runner['status']>&{waiting?:{reason:string;since:number;until?:number;route?:string}}
      expect(st.state).toBe('queued')
      expect(st.waiting?.reason).toBe('session_busy')
      expect(st.waiting?.route).toBeUndefined()
      expect(typeof st.waiting?.since).toBe('number')
      expect(typeof st.waiting?.until).toBe('number')
      expect(st.activity.kind).toBe('waiting')
      expect(st.activity.action).toBe('none')
      expect(st.activity.message).toContain('在等用户当前这一轮结束')
      expect(st.activity.message).toContain('不是卡住')
      expect(runs).toBe(0)

      const waitEvents=runner.events(job.id).filter(e=>e.type==='status.wait')
      expect(waitEvents).toHaveLength(1)
      expect(waitEvents[0]!.data).toMatchObject({state:'waiting',reason:'session_busy'})
      expect(runner.trace(job.id).steps.map(s=>s.phase)).toEqual(['queued','waiting'])

      const waitReply=await jobs(runner,{kind:'wait',id:job.id,after:0,timeoutMs:20,until:'terminal'},{
        canWrite:false,desktop:true,live:true,sessionId:'s-busy',route:async()=>({}),
      }) as {job:Record<string,unknown>&{activity:{kind:string;message:string};waiting?:{reason:string}};events:{type:string;data:unknown}[]}
      expect(waitReply.job.waiting?.reason).toBe('session_busy')
      expect(waitReply.job.activity.kind).toBe('waiting')
      expect(waitReply.job.activity.message).toContain('在等用户当前这一轮结束')
      expect(waitReply.events.filter(e=>e.type==='status.wait')).toHaveLength(1)

      // Session becomes idle: wait ends, job starts and completes with waiting ordered before running.
      isBusy=false
      await vi.waitFor(()=>expect(runner.status(job.id).state).toBe('completed'))
      expect(runs).toBe(1)
      expect((runner.status(job.id) as {waiting?:unknown}).waiting).toBeUndefined()
      const allWaitEvents=runner.events(job.id).filter(e=>e.type==='status.wait').map(e=>e.data)
      expect(allWaitEvents).toEqual([
        expect.objectContaining({state:'waiting',reason:'session_busy'}),
        {state:'ended'},
      ])
      expect(runner.trace(job.id).steps.map(s=>s.phase)).toEqual(['queued','waiting','running','completed'])

      // Cancelling while waitingBusy takes effect at once without ever calling backend.run.
      isBusy=true
      const j2=runner.submit('req-busy-2','cancel-me','s-busy') as {id:string}
      await vi.waitFor(()=>expect((runner.status(j2.id) as {waiting?:unknown}).waiting).toBeDefined())
      const cancelled=runner.cancel(j2.id) as ReturnType<Runner['status']>&{waiting?:unknown}
      expect(cancelled.state).toBe('cancelled')
      expect(cancelled.waiting).toBeUndefined()
      expect(runs).toBe(1)
    }finally{
      await runner.stop()
      db.close()
    }
  })
})

describe('route view', () => {
  const base={apiVersion:1,pick:'ollama',meters:{}}
  it('keeps only the wait enum, route string name and times, and says who changed the line', () => {
    const out=liveRoute({...base,
      waiting:{reason:'capacity',route:'ollama',since:T,until:T+120_000,endpointId:'ol-1',account:'acct',note:'free text'},
      picked:{by:'t3',at:T,who:'someone'}})
    expect(out.waiting).toEqual({reason:'capacity',route:'ollama',since:T,until:T+120_000})
    expect(out.picked).toEqual({by:'t3',at:T})
    const hm=new Date(T).toTimeString().slice(0,5)
    expect(out.changed).toBe(`T3 在 ${hm} 改为只用 Ollama`)
    expect(liveRoute({...base,pick:'auto',picked:{by:'user',at:T}}).changed).toBe(`用户在 ${hm} 改为自动选路`)
    expect(liveRoute({...base,pick:'qwen-token-plan-cn',picked:{by:'t3',at:T}}).changed).toBe(`T3 在 ${hm} 改为只用 Qwen Token Plan CN`)
    expect(liveRoute({...base,pick:'acme-sub',picked:{by:'user',at:T}}).changed).toBe(`用户在 ${hm} 改为只用 acme-sub`)
  })

  it('accepts registered route string names in waitView while rejecting reserved names, free text, URLs and secret prefixes', () => {
    expect(waitView({reason:'capacity',route:'qwen-token-plan',since:T,until:T+60_000})).toEqual({reason:'capacity',route:'qwen-token-plan',since:T,until:T+60_000})
    expect(waitView({reason:'rate_limited',route:'302ai',since:T})).toEqual({reason:'rate_limited',route:'302ai',since:T})
    expect(waitView({reason:'capacity',route:'auto',since:T})).toEqual({reason:'capacity',since:T})
    expect(waitView({reason:'capacity',route:'official',since:T})).toEqual({reason:'capacity',since:T})
    expect(waitView({reason:'capacity',route:'free text here',since:T})).toEqual({reason:'capacity',since:T})
    expect(waitView({reason:'capacity',route:'sk-secret123456',since:T})).toEqual({reason:'capacity',since:T})
    expect(waitView({reason:'capacity',route:'https://a.example',since:T})).toEqual({reason:'capacity',since:T})
    expect(waitView({reason:'capacity',route:'user@example.com',since:T})).toEqual({reason:'capacity',since:T})
  })

  it('drops a malformed wait, a wait while a dispatch is in flight, and both fields from a legacy view', () => {
    expect(liveRoute({...base,waiting:{reason:'Stuck now',since:T}}).waiting).toBeUndefined()
    expect(liveRoute({...base,waiting:{reason:'capacity',since:-1}}).waiting).toBeUndefined()
    const active={route:'ollama',endpointId:'ol-1',provider:'ollama-cloud',model:'flash-1214',admittedAt:T}
    expect(liveRoute({...base,active,waiting:{reason:'capacity',since:T}}).waiting).toBeUndefined()
    const legacy=liveRoute({pick:'auto',meters:{},waiting:{reason:'capacity',since:T},picked:{by:'t3',at:T}})
    expect(legacy.waiting).toBeUndefined()
    expect(legacy.picked).toBeUndefined()
    expect(liveRoute({...base}).changed).toBeUndefined()
    expect(waitView({reason:'quota_check',route:'go',since:T,until:T-1})).toEqual({reason:'quota_check',route:'go',since:T})
  })
})

describe('service contract across versions', () => {
  const ctxOf=(service:unknown)=>({get:()=>service}) as unknown as Context
  it('tells a 0.2.18 Smart Flash that T3 asked, and validates its wait reports', () => {
    const picks:unknown[][]=[]
    let report:((wait:unknown)=>void)|undefined
    const service={apiVersion:1,project:()=>({pick:'auto',meters:{}}),owns:()=>false,
      pick:(...args:unknown[])=>{picks.push(args)},
      observeWait:(_id:string,receive:(wait:unknown)=>void)=>{report=receive;return ()=>{report=undefined}}}
    const port=subscriptionsOf(ctxOf(service))!
    port.pick('s1','ollama','t3')
    expect(picks).toEqual([['s1','ollama','t3']])
    const got:unknown[]=[]
    const stop=port.observeWait!('s1',wait=>got.push(wait))
    report!({reason:'capacity',route:'kimi',since:T,endpointId:'kimi-1',account:'acct'})
    report!(undefined)
    expect(got).toEqual([{reason:'capacity',route:'kimi',since:T},undefined])
    stop()
    expect(report).toBeUndefined()
  })

  it('works with a 0.2.15 Smart Flash: two-argument pick, no wait reports', () => {
    const picks:unknown[][]=[]
    const service={apiVersion:1,project:()=>({pick:'auto',meters:{}}),owns:()=>false,
      pick(id:string,value:string){picks.push([id,value])}}
    const port=subscriptionsOf(ctxOf(service))!
    port.pick('s1','go','t3')
    expect(picks).toEqual([['s1','go']])
    const stop=port.observeWait!('s1',()=>{throw Error('never called')})
    expect(()=>stop()).not.toThrow()
    expect(liveRoute(port.view('s1'))).toEqual({simulation:false,protocol:1,mode:'auto',meters:{}})
  })
})

describe('panel text', () => {
  it('reads like the task row and route section should, including arbitrary registered routes', () => {
    expect(waitText({reason:'session_busy',since:T},T+12_400)).toBe('在等用户当前这一轮结束 · 已等 12 秒')
    expect(waitText({reason:'capacity',route:'ollama',since:T},T+12_400)).toBe('等 Ollama 空出名额 · 已等 12 秒')
    expect(waitText({reason:'capacity',route:'qwen-token-plan-cn',since:T},T+12_400)).toBe('等 Qwen Token Plan CN 空出名额 · 已等 12 秒')
    expect(waitText({reason:'capacity',route:'kimi',since:T},T+12_400)).toBe('等 kimi 空出名额 · 已等 12 秒')
    expect(waitText({reason:'capacity',route:'sk-leak123',since:T},T+3_000)).toBe('等 订阅线路 空出名额 · 已等 3 秒')
    expect(waitText({reason:'quota_check',since:T},T+1_000)).toBe('等 订阅线路 查完额度 · 已等 1 秒')
    expect(waitText({reason:'rate_limited',route:'go',since:T},T+5_000)).toBe('OpenCode Go 限流，恢复后自动继续，不用重派 · 已等 5 秒')
    expect(waitText({reason:'whatever',since:T},T)).toBe('')
    expect(waitText(undefined)).toBe('')
    const hm=new Date(T).toTimeString().slice(0,5)
    expect(pickedText({by:'t3',at:T},'ollama')).toBe(`T3 在 ${hm} 改为只用 Ollama`)
    expect(pickedText({by:'user',at:T},'go')).toBe(`你在 ${hm} 改为只用 OpenCode Go`)
    expect(pickedText({at:T},'auto')).toBe(`在 ${hm} 改为自动选路`)
    expect(pickedText({by:'t3',at:T},'kimi')).toBe(`T3 在 ${hm} 改为只用 kimi`)
    expect(pickedText({by:'t3',at:T},'openrouter')).toBe(`T3 在 ${hm} 改为只用 OpenRouter`)
    expect(pickedText({by:'user',at:T},'qwen-token-plan-cn')).toBe(`你在 ${hm} 改为只用 Qwen Token Plan CN`)
    expect(pickedText(undefined,'auto')).toBe('')
  })
})
