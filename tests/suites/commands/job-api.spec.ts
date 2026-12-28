/**
 * A05 · jobs(): the original single status/cancel replies are unchanged; a batch checks and
 * answers each id on its own, in order, through the same single-job path. Real Runner and
 * JobStore (in-memory SQLite) with a backend the test drives; no network, model or desktop.
 */
import {afterEach,describe,expect,it,vi} from 'vitest'
import {jobs,readTrace,BATCH_RESULT_BYTES} from '../../../src/job-api.ts'
import {diagnosticNextForCode,diagnosticReport} from '../../../src/diagnostics.ts'
import {Runner} from '../../../src/runner.ts'
import {MAX_ANSWER_CHARS,appendMaxTokensNotice,publicAnswer} from '../../../src/safe-event.ts'
import {READ,WRITE,batch,closeAll,desk,kit,sleep,tick,type Item} from './kit.ts'

afterEach(closeAll)

const omitId=({id:_id,...rest}:Item)=>rest
async function complete(k:ReturnType<typeof kit>,runner:Runner,requestId:string,answer:string){
  const job=runner.submit(requestId,'work')
  await tick()
  k.turns.at(-1)!.finish('end_turn',answer)
  await tick()
  return job
}

describe('read-only request metadata',()=>{
  it.each(['246801','pin-246801','auth.24.68','client_123_456','T847823Z','sk-fixture-secret','x'.repeat(32),'phone-12025550111'])(
    'does not identify or return an opaque, token-like or numeric request: %s',async requestId=>{
      const k=kit(),a=k.runner('scope-a')
      const {id}=await complete(k,a,requestId,'private answer')
      const normal=await complete(k,a,'ordinary-tag','other answer')
      const replies=[
        await jobs(a,{kind:'status',id,trace:true},READ),
        (await batch(a,{kind:'status',ids:[id,normal.id]},READ)).items[0]!.value,
        (await jobs(a,{kind:'wait',id,timeoutMs:0},READ) as {job:unknown}).job,
        (await jobs(a,{kind:'list'},READ) as Array<{id:string}>).find(job=>job.id===id),
      ]
      for(const reply of replies){
        expect(reply).toMatchObject({id,state:'completed',requestId:null})
        expect(reply).not.toHaveProperty('result')
      }
      expect(JSON.stringify(replies)).not.toContain(requestId)
      expect(await jobs(a,{kind:'list',requestId},READ)).toEqual([])
      expect(await jobs(a,{kind:'list',requestId:'ordinary-tag'},READ)).toMatchObject([{id:normal.id,requestId:'ordinary-tag'}])
      expect(await jobs(a,{kind:'list',requestId},WRITE)).toMatchObject([{id,requestId}])
      expect(await jobs(a,{kind:'status',id},WRITE)).toMatchObject({id,requestId,result:'private answer'})
    })
  it.each(['2598f552-df05-4f65-a3d4-30f430d39078','release-check-'.repeat(7)])(
    'echoes a non-sensitive request ID only to its exact lookup, without shortening it: %s',async requestId=>{
      const k=kit(),a=k.runner('scope-a')
      const {id}=await complete(k,a,requestId,'private answer')
      expect(await jobs(a,{kind:'list',requestId},READ)).toMatchObject([{id,requestId}])
      // G01: no read-only reader sees a submitter's key unasked, simulated or live.
      expect(await jobs(a,{kind:'status',id},READ)).toMatchObject({id,requestId:null})
      const desktop={...READ,live:true,desktop:true}
      expect(await jobs(a,{kind:'status',id},desktop)).toMatchObject({id,requestId:null})
      expect(await jobs(a,{kind:'list'},desktop)).toMatchObject([{id,requestId:null}])
      expect(await jobs(a,{kind:'list',requestId},desktop)).toMatchObject([{id,requestId}])
    })
})

describe('original single-id status and cancel',()=>{
  it('returns exactly the runner reply, hides the answer from a read-only connection and adds no field',async()=>{
    const k=kit()
    const a=k.runner('scope-a')
    const done=await complete(k,a,'done','private answer A')
    const status=await jobs(a,{kind:'status',id:done.id},WRITE)
    expect(status).toEqual(a.status(done.id))
    expect(status).toMatchObject({state:'completed',result:'private answer A'})
    expect(Object.keys(status as object)).not.toContain('trace')
    const {result:_result,...hidden}=a.status(done.id)
    expect(await jobs(a,{kind:'status',id:done.id},READ)).toEqual({...hidden,requestId:null})
    expect(JSON.stringify(await jobs(a,{kind:'status',id:done.id},READ))).not.toContain('private answer')
    expect(await jobs(a,{kind:'status',id:done.id,trace:false},WRITE)).toEqual(a.status(done.id))
  })

  it('cancels as before, refuses read-only cancel and an unknown id with the same codes',async()=>{
    const k=kit({maxActive:1})
    const a=k.runner('scope-a')
    const running=a.submit('running','work')
    await tick()
    const queued=a.submit('queued','work')
    expect(await jobs(a,{kind:'cancel',id:queued.id},WRITE)).toEqual(a.status(queued.id))
    expect(a.status(queued.id).state).toBe('cancelled')
    await expect(jobs(a,{kind:'cancel',id:running.id},READ)).rejects.toThrow('READ_ONLY')
    expect(a.status(running.id).state).toBe('running')
    await expect(jobs(a,{kind:'status',id:'no-such-job'},WRITE)).rejects.toThrow('UNKNOWN_JOB')
    await expect(jobs(a,{kind:'cancel',id:'no-such-job'},WRITE)).rejects.toThrow('UNKNOWN_JOB')
    expect((await jobs(a,{kind:'cancel',id:running.id},WRITE) as {state:string}).state).toBe('cancelling')
  })
})

describe('batch status',()=>{
  it('answers each id in input order; absent and other-scope ids are the same UNKNOWN_JOB',async()=>{
    const k=kit({maxActive:2})
    const a=k.runner('scope-a'),b=k.runner('scope-b')
    const done=await complete(k,a,'done','private answer A')
    const failed=a.submit('failed','work')
    await tick()
    k.turns.at(-1)!.finish('error')
    await tick()
    const running=a.submit('running','work'),busy=a.submit('busy','work')
    await tick()
    const queued=a.submit('queued','work')
    const other=b.submit('other','work')
    await tick()
    expect([a.status(running.id).state,a.status(busy.id).state,a.status(queued.id).state,b.status(other.id).state])
      .toEqual(['running','running','queued','running'])

    const order=[done.id,'no-such-job',running.id,other.id,queued.id,failed.id]
    const reply=await batch(a,{kind:'status',ids:order})
    expect(reply.items.map(item=>item.id)).toEqual(order)
    expect(reply.items.map(item=>item.ok)).toEqual([true,false,true,false,true,true])
    for(const item of reply.items.filter(item=>item.ok))expect(item.value).toEqual(a.status(item.id))
    expect(reply.items[0]!.value).toMatchObject({state:'completed',result:'private answer A'})
    expect(reply.items[5]!.value).toMatchObject({state:'failed',error:'TURN_FAILED'})
    expect(reply.items[1]).toEqual({id:'no-such-job',ok:false,error:'UNKNOWN_JOB'})
    expect(omitId(reply.items[3]!)).toEqual(omitId(reply.items[1]!))
    expect(Object.keys(reply.items[3]!)).toEqual(Object.keys(reply.items[1]!))
    expect(JSON.stringify(reply)).not.toContain(other.requestId)
  })

  it('never returns answer text to a read-only connection, item by item',async()=>{
    const k=kit()
    const a=k.runner('scope-a')
    const first=await complete(k,a,'one','private answer 1'),second=await complete(k,a,'two','private answer 2')
    const reply=await batch(a,{kind:'status',ids:[first.id,'missing',second.id]},READ)
    expect(reply.items.map(item=>[item.ok,item.value?.state])).toEqual([[true,'completed'],[false,undefined],[true,'completed']])
    for(const item of reply.items)expect(item.value??{}).not.toHaveProperty('result')
    expect(JSON.stringify(reply)).not.toContain('private answer')
  })

  it('keeps a batch inside one link frame: answers past the budget are marked, not dropped silently',async()=>{
    const k=kit({maxActive:4})
    const a=k.runner('scope-a')
    const answer='你'.repeat(15_000)
    const ids:string[]=[]
    for(let i=0;i<32;i++)ids.push((await complete(k,a,`big-${i}`,answer)).id)
    const size=Buffer.byteLength(JSON.stringify(a.status(ids[0]!).result))
    const fits=Math.floor(BATCH_RESULT_BYTES/size)
    expect(fits).toBeGreaterThan(0)
    expect(fits).toBeLessThan(32)
    const reply=await batch(a,{kind:'status',ids})
    expect(reply.items.every(item=>item.ok&&item.value?.state==='completed')).toBe(true)
    expect(reply.items.filter(item=>typeof item.value?.result==='string')).toHaveLength(fits)
    expect(reply.items.slice(0,fits).every(item=>item.value?.result===answer)).toBe(true)
    for(const item of reply.items.slice(fits)){
      expect(item.value).not.toHaveProperty('result')
      expect(item.value?.resultOmitted).toBe(true)
    }
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(1024*1024)
    // A single status still reads any one of them in full.
    expect((await jobs(a,{kind:'status',id:ids[31]!},WRITE) as {result:string}).result).toBe(answer)
    const hidden=await batch(a,{kind:'status',ids},READ)
    expect(hidden.items.every(item=>!('result' in item.value!)&&!('resultOmitted' in item.value!))).toBe(true)
  })

  it('reports an entry that failed for another reason by code only and answers the rest',async()=>{
    const k=kit()
    const a=k.runner('scope-a')
    const one=await complete(k,a,'one','answer 1'),two=await complete(k,a,'two','answer 2'),three=await complete(k,a,'three','answer 3')
    const real=a.status.bind(a)
    vi.spyOn(a,'status').mockImplementation(id=>{
      if(id===two.id)throw new TypeError('database locked at C:\\Users\\someone\\private.sqlite')
      if(id===three.id)throw Error('BRIDGE_STOPPED')
      return real(id)
    })
    const reply=await batch(a,{kind:'status',ids:[one.id,two.id,three.id]})
    expect(reply.items).toEqual([
      {id:one.id,ok:true,value:expect.objectContaining({state:'completed',result:'answer 1'})},
      {id:two.id,ok:false,error:'ITEM_FAILED'},
      {id:three.id,ok:false,error:'BRIDGE_STOPPED'},
    ])
    expect(JSON.stringify(reply)).not.toMatch(/someone|private\.sqlite|database locked/)
  })

  it('serves a desktop pairing its bound session only: a job recorded on another session is UNKNOWN_JOB',async()=>{
    const k=kit()
    const bound=k.runner('desktop:bound','bound'),stray=k.runner('desktop:stray','elsewhere')
    const mine=bound.submit('mine','work'),theirs=stray.submit('theirs','work')
    await tick()
    expect(bound.status(mine.id).sessionId).toBe('bound')
    expect(stray.status(theirs.id).sessionId).toBe('elsewhere')
    expect((await batch(bound,{kind:'status',ids:[mine.id]},desk('bound'))).items[0]!.ok).toBe(true)
    const reply=await batch(stray,{kind:'status',ids:[theirs.id,'no-such-job']},desk('bound',false))
    expect(reply.items).toEqual([{id:theirs.id,ok:false,error:'UNKNOWN_JOB'},{id:'no-such-job',ok:false,error:'UNKNOWN_JOB'}])
    await expect(jobs(stray,{kind:'status',id:theirs.id},desk('bound'))).rejects.toThrow('UNKNOWN_JOB')
    const cancel=await batch(stray,{kind:'cancel',ids:[theirs.id]},desk('bound'))
    expect(cancel.items).toEqual([{id:theirs.id,ok:false,error:'UNKNOWN_JOB'}])
    expect(stray.status(theirs.id).state).toBe('running')
    expect(k.turns.find(t=>t.session==='elsewhere')!.signal.aborted).toBe(false)
  })

  it('refuses a malformed batch before reading any job',async()=>{
    const k=kit()
    const a=k.runner('scope-a')
    const done=await complete(k,a,'done','answer')
    const status=vi.spyOn(a,'status'),cancel=vi.spyOn(a,'cancel')
    for(const [value,code] of [
      [{kind:'status',ids:[done.id,done.id]},'BATCH_DUPLICATE'],[{kind:'status',id:done.id,ids:[done.id]},'ID_OR_IDS'],
      [{kind:'cancel',ids:[]},'BATCH_SIZE'],[{kind:'status',ids:[done.id],trace:true},'TRACE_SINGLE_ONLY'],
    ] as const){
      await expect(jobs(a,value,WRITE)).rejects.toMatchObject({message:'BAD_COMMAND',code})
    }
    expect(status).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
  })
})

describe('batch cancel',()=>{
  it('cancels each id on its own: unsent, in flight, finished, unconfirmed, absent and other-scope',async()=>{
    const k=kit({maxActive:2})
    const a=k.runner('scope-a'),b=k.runner('scope-b')
    const done=await complete(k,a,'done','answer')
    const running=a.submit('running','work'),stuck=a.submit('stuck','work')
    await tick()
    expect(a.cancel(stuck.id).state).toBe('cancelling')
    const queued=a.submit('queued','work')
    const other=b.submit('other','work')
    await tick()
    const runningTurn=k.turns.find(t=>t.session===a.status(running.id).sessionId)!
    const otherTurn=k.turns.find(t=>t.session===b.status(other.id).sessionId)!
    const order=[queued.id,running.id,done.id,'no-such-job',other.id,stuck.id]
    const reply=await batch(a,{kind:'cancel',ids:order})
    expect(reply.items.map(item=>item.id)).toEqual(order)
    expect(reply.items.map(item=>item.ok?item.value!.state:item.error))
      .toEqual(['cancelled','cancelling','completed','UNKNOWN_JOB','UNKNOWN_JOB','cancelling'])
    expect(omitId(reply.items[4]!)).toEqual(omitId(reply.items[3]!))
    expect(runningTurn.signal.aborted).toBe(true)
    expect(otherTurn.signal.aborted).toBe(false)
    expect(b.status(other.id).state).toBe('running')
    expect(a.status(done.id)).toMatchObject({state:'completed',result:'answer'})
    // The worker confirms: only then is the in-flight job cancelled.
    runningTurn.finish('cancelled')
    await tick()
    expect(a.status(running.id).state).toBe('cancelled')
    expect(k.turns).toHaveLength(4)
  })

  it('never reports an unconfirmed cancel as cancelled and keeps its slot',async()=>{
    const k=kit({maxActive:1,cancelMs:30})
    const a=k.runner('scope-a')
    const job=a.submit('slow','work')
    await tick()
    a.cancel(job.id)
    await sleep(60)
    expect(a.status(job.id)).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
    const next=a.submit('next','work')
    const reply=await batch(a,{kind:'cancel',ids:[job.id,next.id]})
    expect(reply.items.map(item=>[item.value?.state,item.value?.error])).toEqual([['uncertain','CANCEL_NOT_CONFIRMED'],['cancelled','NOT_SENT']])
    await tick()
    expect(k.turns).toHaveLength(1)
  })

  it('refuses a read-only batch cancel as a whole and changes nothing',async()=>{
    const k=kit({maxActive:1})
    const a=k.runner('scope-a')
    const running=a.submit('running','work')
    await tick()
    const queued=a.submit('queued','work')
    const cancel=vi.spyOn(a,'cancel')
    await expect(jobs(a,{kind:'cancel',ids:[queued.id,running.id]},READ)).rejects.toThrow('READ_ONLY')
    await expect(jobs(a,{kind:'cancel',ids:[queued.id]},desk('bound',false))).rejects.toThrow('READ_ONLY')
    expect(cancel).not.toHaveBeenCalled()
    expect([a.status(running.id).state,a.status(queued.id).state]).toEqual(['running','queued'])
  })

  it('goes on after an entry fails and keeps the failure text to itself',async()=>{
    const k=kit({maxActive:1})
    const a=k.runner('scope-a')
    const running=a.submit('running','work')
    await tick()
    const first=a.submit('first','work'),boom=a.submit('boom','work'),last=a.submit('last','work')
    const real=a.cancel.bind(a)
    vi.spyOn(a,'cancel').mockImplementation(id=>{
      if(id===boom.id)throw new RangeError('private detail C:\\Users\\someone')
      return real(id)
    })
    const reply=await batch(a,{kind:'cancel',ids:[first.id,boom.id,last.id]})
    expect(reply.items.map(item=>item.ok?item.value!.state:item.error)).toEqual(['cancelled','ITEM_FAILED','cancelled'])
    expect(JSON.stringify(reply)).not.toMatch(/private detail|someone/)
    expect(a.status(boom.id).state).toBe('queued')
    expect(a.status(running.id).state).toBe('running')
  })
})

describe('single status trace',()=>{
  type Trace={id:string;state:string;steps:Array<{phase:string;at:number}>;error?:string;gap?:boolean}
  const withTrace=(runner:Runner,trace:unknown)=>Object.assign(runner,{trace})
  async function setup(){
    const k=kit()
    const a=k.runner('scope-a')
    const job=a.submit('traced','work')
    await tick()
    return {k,a,job}
  }
  const read=async(a:Runner,id:string,opts=WRITE)=>await jobs(a,{kind:'status',id,trace:true},opts) as Record<string,unknown>&{trace:Trace}

  it('marks a runner without a timeline as a gap instead of inventing one',async()=>{
    const {a,job}=await setup()
    withTrace(a,undefined)
    const reply=await read(a,job.id)
    const {trace,...status}=reply
    expect(status).toEqual(a.status(job.id))
    expect(trace).toEqual({id:job.id,state:'running',steps:[],gap:true})
  })

  it("attaches the runner's own timeline when it is well formed",async()=>{
    const {a,job}=await setup()
    const timeline:Trace={id:job.id,state:'running',steps:[{phase:'queued',at:0},{phase:'sent',at:12},{phase:'first_output',at:340}]}
    const seen:string[]=[]
    withTrace(a,(id:string)=>{seen.push(id);return timeline})
    expect((await read(a,job.id)).trace).toEqual(timeline)
    expect(seen).toEqual([job.id])
    withTrace(a,(id:string)=>({id,state:'failed',steps:[],error:'TURN_FAILED',gap:true}))
    expect((await read(a,job.id)).trace).toEqual({id:job.id,state:'failed',steps:[],error:'TURN_FAILED',gap:true})
  })

  it('passes only phase names, times and an error code; anything else marks a gap',async()=>{
    const {a,job}=await setup()
    withTrace(a,(id:string)=>({id,state:'running',text:'private answer',reasoning:'private thought',
      steps:[{phase:'queued',at:0,detail:'private prompt'},{phase:'has space',at:1},{phase:'sent',at:Number.POSITIVE_INFINITY},
        {phase:'sent',at:'12'},null,{phase:'first_output',at:30}],
      error:'C:\\Users\\someone\\private.log'}))
    const {trace}=await read(a,job.id)
    expect(trace).toEqual({id:job.id,state:'running',steps:[{phase:'queued',at:0},{phase:'first_output',at:30}],gap:true})
    expect(JSON.stringify(trace)).not.toMatch(/private|someone/)
  })

  it("never shows another job's timeline, and survives a timeline that throws",async()=>{
    const {a,job}=await setup()
    withTrace(a,()=>({id:'another-job',state:'completed',steps:[{phase:'done',at:1}]}))
    expect((await read(a,job.id)).trace).toEqual({id:job.id,state:'running',steps:[],gap:true})
    withTrace(a,()=>{throw Error('trace store unavailable C:\\Users\\someone')})
    const reply=await read(a,job.id)
    expect(reply.trace).toEqual({id:job.id,state:'running',steps:[],gap:true})
    expect(reply.state).toBe('running')
    withTrace(a,()=>'not a trace')
    expect((await read(a,job.id)).trace.gap).toBe(true)
  })

  it('keeps the latest 256 phases of a long timeline and marks the rest as a gap',async()=>{
    const {a,job}=await setup()
    const steps=Array.from({length:300},(_,i)=>({phase:`p${i}`,at:i}))
    withTrace(a,(id:string)=>({id,state:'running',steps}))
    const {trace}=await read(a,job.id)
    expect(trace.steps).toHaveLength(256)
    expect(trace.steps[0]).toEqual({phase:'p44',at:44})
    expect(trace.gap).toBe(true)
  })

  it.runIf(typeof (Runner.prototype as {trace?:unknown}).trace==='function')("passes the runner's own recorded timeline through unchanged",async()=>{
    const k=kit()
    const a=k.runner('scope-a')
    const done=await complete(k,a,'done','private answer')
    const running=a.submit('running','work')
    await tick()
    for(const job of [done,running]){
      const reply=await read(a,job.id)
      expect(reply.trace).toEqual((a as unknown as {trace:(id:string)=>unknown}).trace(job.id))
      expect(reply.trace).toMatchObject({id:job.id,state:a.status(job.id).state})
      expect(reply.trace.steps[0]?.phase).toBe('queued')
    }
    expect(JSON.stringify(await read(a,done.id))).toContain('private answer')
    expect(JSON.stringify((await read(a,done.id)).trace)).not.toContain('private answer')
    // The panel reads the same timeline the same way, and an id it cannot see is only a gap.
    expect(readTrace(a,done.id,'completed')).toEqual((await read(a,done.id)).trace)
    expect(readTrace(a,'no-such-job','queued')).toEqual({id:'no-such-job',state:'queued',steps:[],gap:true})
  })

  it('gives a read-only connection the timeline but not the answer',async()=>{
    const k=kit()
    const a=k.runner('scope-a')
    const done=await complete(k,a,'done','private answer')
    withTrace(a,(id:string)=>({id,state:'completed',steps:[{phase:'completed',at:5}]}))
    const reply=await read(a,done.id,READ)
    expect(reply).not.toHaveProperty('result')
    expect(reply.trace).toEqual({id:done.id,state:'completed',steps:[{phase:'completed',at:5}]})
    expect(JSON.stringify(reply)).not.toContain('private answer')
  })
})

describe('0.2.21 · dual truncation (max_tokens + max_chars) and bridge-error next-step guidance',()=>{
  it('tells T3 both reasons when an answer hits both max_tokens and the 32,000-char return limit',async()=>{
    // Direct safe-event check: >32,000 chars + max_tokens keeps both reasons within MAX_ANSWER_CHARS.
    const huge='分析段落。'.repeat(8_000)
    const cleaned=publicAnswer(huge)
    const combined=appendMaxTokensNotice(cleaned)
    expect(combined.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(combined).toContain('单轮长度上限')
    expect(combined).toContain('40,000')
    expect(combined).toContain('32,000 字')
    expect(combined).toContain('sessionId')

    // End-to-end through Runner + jobs() (status, wait, waitAny) + read-only masking.
    const k=kit({maxActive:2})
    const a=k.runner('scope-dual')
    const j=a.submit('dual-1','big task')
    await tick()
    k.turns.at(-1)!.finish('max_tokens',huge)
    await tick()

    const s=await jobs(a,{kind:'status',id:j.id},WRITE) as Record<string,unknown>
    expect(s.state).toBe('completed')
    expect(s.truncated).toBe(true)
    expect(s.truncatedReason).toBe('max_tokens_and_chars')
    expect(s.truncatedReasons).toEqual(['max_tokens','max_chars'])
    expect(s.fullResultHint).toContain('40,000')
    expect(s.fullResultHint).toContain('32,000')
    expect(s.fullResultHint).toContain('sessionId')
    expect(String(s.result)).toContain('单轮长度上限')
    expect(String(s.result)).toContain('40,000')
    expect(String(s.result)).toContain('32,000 字')

    const w=await jobs(a,{kind:'wait',id:j.id,until:'terminal',timeoutMs:0},WRITE) as {job:Record<string,unknown>}
    expect(w.job.truncatedReason).toBe('max_tokens_and_chars')
    expect(w.job.truncatedReasons).toEqual(['max_tokens','max_chars'])

    const ro=await jobs(a,{kind:'status',id:j.id},READ) as Record<string,unknown>
    expect(ro).not.toHaveProperty('result')
    expect(ro).not.toHaveProperty('truncated')
    expect(ro).not.toHaveProperty('truncatedReason')
    expect(ro).not.toHaveProperty('truncatedReasons')
  })

  it('attaches specific Chinese next-step guidance to bridge-generated failed job receipts and aligns QUEUE_FULL / WORKER_UNAVAILABLE diagnostics',async()=>{
    const k=kit({maxActive:4})
    const a=k.runner('scope-err')
    for(const code of ['OWNER_JOINED','EMPTY_ANSWER','SUBSCRIPTION_EXHAUSTED','WORKER_UNAVAILABLE','PARALLEL_OFF']){
      const j=a.submit(`err-${code}`,'work')
      await tick()
      k.turns.at(-1)!.finish('error','',code)
      await tick()
      const s=await jobs(a,{kind:'status',id:j.id},WRITE) as {state:string;error?:string;activity:{message:string}}
      expect(s.state,code).toBe('failed')
      expect(s.error,code).toBe(code)
      expect(s.activity.message,code).toBe(diagnosticNextForCode(code))
      expect(s.activity.message,code).not.toContain('任务已失败（终态）')
    }

    // QUEUE_FULL diagnostic matches MCP wording (not registered, reuse original requestId).
    const qDiag=diagnosticReport({job:{id:'j-q',state:'failed',error:'QUEUE_FULL'}})
    expect(qDiag.next.code).toBe('QUEUE_FULL')
    expect(qDiag.next.text).toContain('不占请求号')
    expect(qDiag.next.text).toContain('原请求号')
    expect(qDiag.next.text).not.toContain('作为新任务')

    // WORKER_UNAVAILABLE diagnostic matches MCP wording (never push context work into main session).
    const wDiag=diagnosticReport({job:{id:'j-w',state:'failed',error:'WORKER_UNAVAILABLE'}})
    expect(wDiag.next.code).toBe('WORKER_UNAVAILABLE')
    expect(wDiag.next.text).toContain('不要往主会话补发需要上文的活')
    expect(wDiag.next.text).not.toContain('发到主会话')
  })
})
