/**
 * R6 · A04 任务与落盘：Runner 在真实 SQLite 日志文件上的受理、取消、断开/撤权/停止、占位、同会话顺序与
 * 逐项独立。后端是测试逐步放行的假后端（不联网、无模型、无账号、无桌面）；重启与真实进程见 restart.spec.ts。
 */
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Runner,type Backend} from '../../../src/runner.ts'
import {JobStore,JobStoreError} from '../../../src/store.ts'
import {publicAnswer} from '../../../src/safe-event.ts'
import {closeAll,harness,onDisk,settle} from './kit.ts'

afterEach(async()=>{
  vi.useRealTimers()
  vi.restoreAllMocks()
  await closeAll()
})

/** Same shape for every refused id: a code, never the id's existence. */
function attempt<T>(fn:()=>T):{ok:true;value:T}|{ok:false;error:string}{
  try{return {ok:true,value:fn()}}catch(e){return {ok:false,error:e instanceof Error?e.message:String(e)}}
}
const noSends:Backend={
  acquire:async()=>{throw Error('NO_SEND_EXPECTED')},
  run:async()=>{throw Error('NO_SEND_EXPECTED')},
}

describe('acceptance and dedupe',()=>{
  it('writes the receipt before submit returns, answers a retry with the same job, refuses a changed input, keeps no input',async()=>{
    const h=harness()
    const ack=h.runner.submit('r-1','PRIVATE-INPUT-MARKER 甲','sess-a')
    expect(ack).toMatchObject({requestId:'r-1',state:'queued'})
    // A second connection sees the receipt at once: committed, not buffered in this process.
    const reader=new JobStore(h.file)
    try{expect(reader.get(h.scope,ack.id)).toMatchObject({state:'queued',requestId:'r-1'})}finally{reader.close()}
    expect(h.runner.submit('r-1','PRIVATE-INPUT-MARKER 甲','sess-a').id).toBe(ack.id)
    for(const [text,session] of [['PRIVATE-INPUT-MARKER 乙','sess-a'],['PRIVATE-INPUT-MARKER 甲','sess-b'],['PRIVATE-INPUT-MARKER 甲',undefined]] as const){
      const refused=attempt(()=>h.runner.submit('r-1',text,session))
      expect(refused.ok).toBe(false)
      let code:string|undefined
      try{h.runner.submit('r-1',text,session)}catch(e){code=e instanceof JobStoreError?e.code:undefined}
      expect(code).toBe('conflict')
    }
    await settle()
    h.turn(0).finish('end_turn','答复 gamma')
    await settle()
    expect(h.runner.status(ack.id)).toMatchObject({state:'completed',result:publicAnswer('答复 gamma'),sessionId:'sess-a'})
    expect(h.runner.submit('r-1','PRIVATE-INPUT-MARKER 甲','sess-a')).toMatchObject({id:ack.id,state:'completed'})
    await settle()
    expect(h.runs()).toEqual(['sess-a'])
    expect(onDisk(h.file)).not.toContain('PRIVATE-INPUT-MARKER')
  })

  it('keeps its defaults when an option is passed as undefined',async()=>{
    const h=harness({maxActive:1})
    const r=new Runner(h.store,'defaults',noSends,{maxQueued:undefined,simulation:undefined,timeoutMs:undefined})
    try{
      const first=r.submit('d-1','work')
      expect(first).toMatchObject({state:'queued',simulation:true})
    }finally{await r.stop()}
  })
})

describe('cancellation',()=>{
  it('withdraws queued and acquiring jobs unsent; a named acquisition keeps its session until it settles',async()=>{
    const h=harness({maxActive:3,gate:true})
    const a=h.runner.submit('a','x','sess-a')
    const b=h.runner.submit('b','x','sess-b')
    const a2=h.runner.submit('a2','x','sess-a')
    const c=h.runner.submit('c','x','sess-c')
    await settle()
    expect(h.log).toEqual(['acquire:sess-a','acquire:sess-b','acquire:sess-c'])
    expect(h.runner.cancel(a.id)).toMatchObject({state:'cancelled'})
    await settle()
    // The slot is free, but sess-a's pending acquisition still owns that session: a2 waits for it.
    expect(h.log).toEqual(['acquire:sess-a','acquire:sess-b','acquire:sess-c'])
    expect(h.runner.status(a2.id).state).toBe('queued')
    expect(h.runner.hasInFlight()).toBe(true)
    h.acquiring[0]!.resolve()
    await settle()
    // Handed back first, then taken by the next job on that session.
    expect(h.log.slice(3)).toEqual(['release:sess-a','acquire:sess-a'])
    for(const pending of h.acquiring.slice(1))pending.resolve()
    await settle()
    for(const t of h.turns)t.finish('end_turn','ok')
    await settle()
    expect(h.runs().sort()).toEqual(['sess-a','sess-b','sess-c'])
    expect(h.runner.status(a.id)).toMatchObject({state:'cancelled'})
    for(const job of [b,a2,c])expect(h.runner.status(job.id).state).toBe('completed')
    expect(h.runner.trace(a.id).steps.map(s=>s.phase)).toEqual(['queued','cancelled'])
    expect(h.violations).toEqual([])
  })

  it('an unconfirmed stop answers uncertain at once but keeps the slot and the session until the worker returns',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    const h=harness({maxActive:1,cancelMs:50})
    const a=h.runner.submit('a','x','sess-a')
    const b=h.runner.submit('b','x','sess-b')
    const a2=h.runner.submit('a2','x','sess-a')
    await settle()
    expect(h.runs()).toEqual(['sess-a'])
    expect(h.runner.cancel(a.id).state).toBe('cancelling')
    expect(h.turn(0).signal.aborted).toBe(true)
    vi.advanceTimersByTime(50)
    await settle()
    expect(h.runner.status(a.id)).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED'})
    // Still physically in use: nothing else starts, and the owner cannot release the session yet.
    expect(h.runner.status(b.id).state).toBe('queued')
    expect(h.runs()).toEqual(['sess-a'])
    expect(h.runner.hasInFlight()).toBe(true)
    expect(()=>h.runner.acknowledge(a.id)).toThrow('REVIEW_NOT_READY')
    const seq=h.runner.status(a.id).lastSeq
    h.turn(0).emit('answer',{characters:4})
    h.turn(0).finish('end_turn','late answer')
    await settle()
    expect(h.runner.status(a.id)).toMatchObject({state:'uncertain',error:'CANCEL_NOT_CONFIRMED',lastSeq:seq})
    expect(h.runner.status(a.id).result).toBeUndefined()
    // Freed only now; b was queued before a2 and goes first.
    expect(h.runs()).toEqual(['sess-a','sess-b'])
    h.turn(1).finish('end_turn','ok')
    await settle()
    expect(h.runner.status(a2.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
    expect(h.runs()).toEqual(['sess-a','sess-b'])
    h.runner.acknowledge(a.id)
    const a3=h.runner.submit('a3','x','sess-a')
    await settle()
    h.turn(2).finish('end_turn','ok')
    await settle()
    expect(h.runner.status(a3.id).state).toBe('completed')
    expect(h.runner.trace(a.id)).toEqual({id:a.id,state:'uncertain',error:'CANCEL_NOT_CONFIRMED',
      steps:[expect.objectContaining({phase:'queued'}),expect.objectContaining({phase:'running'}),
        expect.objectContaining({phase:'cancelling'}),expect.objectContaining({phase:'uncertain'})]})
    expect(h.violations).toEqual([])
  })

  it('a lost terminal reply times out to uncertain, holds its slot, and is freed only when the worker is gone',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    const h=harness({maxActive:1,timeoutMs:100,cancelMs:30})
    const a=h.runner.submit('a','x','sess-a')
    const b=h.runner.submit('b','x','sess-b')
    await settle()
    vi.advanceTimersByTime(100)
    expect(h.runner.status(a.id).state).toBe('cancelling')
    expect(h.turn(0).signal.aborted).toBe(true)
    vi.advanceTimersByTime(30)
    await settle()
    expect(h.runner.status(a.id)).toMatchObject({state:'uncertain',error:'TIMEOUT_UNCONFIRMED'})
    expect(h.runner.status(b.id).state).toBe('queued')
    h.turn(0).fail(Error('WORKER_GONE'))
    await settle()
    expect(h.runner.status(a.id)).toMatchObject({state:'uncertain',error:'TIMEOUT_UNCONFIRMED'})
    expect(h.runs()).toEqual(['sess-a','sess-b'])
    // A reply lost with the transport is uncertain under its own code, and a replay never re-runs it.
    h.turn(1).fail(Error('TRANSPORT_LOST'))
    await settle()
    expect(h.runner.status(b.id)).toMatchObject({state:'uncertain',error:'TRANSPORT_LOST'})
    expect(h.runner.submit('b','x','sess-b')).toMatchObject({id:b.id,state:'uncertain'})
    await settle()
    expect(h.runs()).toEqual(['sess-a','sess-b'])
  })

  it('a cancel the journal cannot take leaves the job queued and runnable instead of orphaned',async()=>{
    const h=harness({maxActive:1})
    const a=h.runner.submit('a','x','sess-a')
    const b=h.runner.submit('b','x','sess-b')
    const c=h.runner.submit('c','x','sess-c')
    await settle()
    vi.spyOn(h.store,'transition').mockImplementationOnce(()=>{throw new JobStoreError('unavailable','journal busy')})
    expect(()=>h.runner.cancel(b.id)).toThrow('journal busy')
    expect(h.runner.status(b.id).state).toBe('queued')
    expect(h.runner.cancel(c.id).state).toBe('cancelled')
    h.turn(0).finish('end_turn','ok')
    await settle()
    expect(h.runs()).toEqual(['sess-a','sess-b'])
    h.turn(1).finish('end_turn','ok')
    await settle()
    expect([a,b,c].map(job=>h.runner.status(job.id).state)).toEqual(['completed','completed','cancelled'])
  })

  it('timer paths survive a journal outage without an uncaught error, still stop the work, and recovery settles the receipt',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    const escaped:unknown[]=[]
    const trap=(e:unknown)=>{escaped.push(e)}
    process.on('unhandledRejection',trap);process.on('uncaughtException',trap)
    try{
      const h=harness({maxActive:1,timeoutMs:20,cancelMs:10})
      const a=h.runner.submit('a','x','sess-a')
      await settle()
      const down=vi.spyOn(h.store,'transition').mockImplementation(()=>{throw new JobStoreError('unavailable','disk full')})
      vi.advanceTimersByTime(20)
      expect(h.turn(0).signal.aborted).toBe(true)
      h.turn(0).finish('cancelled')
      await settle()
      expect(h.runner.hasInFlight()).toBe(false)
      expect(escaped).toEqual([])
      // Nothing could be written: the journal still says running, and the next owner settles it.
      expect(h.runner.status(a.id).state).toBe('running')
      down.mockRestore()
      const next=new Runner(h.store,h.scope,noSends)
      try{
        next.recover()
        expect(next.status(a.id)).toMatchObject({state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
      }finally{await next.stop()}
    }finally{process.off('unhandledRejection',trap);process.off('uncaughtException',trap)}
  })
})

describe('disconnect, revocation and stop',()=>{
  it('after a revocation nothing accepted earlier is sent; the sent job answers uncertain now and its late output is dropped',async()=>{
    const h=harness({maxActive:2,gate:true})
    const sent=h.runner.submit('sent','x','sess-a')
    const acq=h.runner.submit('acq','x','sess-b')
    const queued=h.runner.submit('q','x','sess-a')
    await settle()
    expect(h.log).toEqual(['acquire:sess-a','acquire:sess-b'])
    h.acquiring[0]!.resolve()
    await settle()
    h.turn(0).emit('answer',{characters:2})
    const mark=h.runner.status(sent.id).lastSeq
    const waiting=h.runner.wait(sent.id,mark,10_000,'terminal')
    h.runner.interrupt('PAIR_REVOKED')
    expect((await waiting).job).toMatchObject({state:'uncertain',error:'PAIR_REVOKED'})
    expect(h.runner.status(acq.id)).toMatchObject({state:'cancelled',error:'NOT_SENT'})
    expect(h.runner.status(queued.id)).toMatchObject({state:'cancelled',error:'NOT_SENT'})
    expect(h.turn(0).signal.aborted).toBe(true)
    // The acquisition that was pending at revocation completes later: handed back, never sent.
    h.acquiring[1]!.resolve()
    await settle()
    expect(h.log).toContain('release:sess-b')
    expect(h.runs()).toEqual(['sess-a'])
    h.turn(0).emit('answer',{characters:9})
    h.turn(0).finish('end_turn','late answer')
    await settle()
    expect(h.runner.status(sent.id)).toMatchObject({state:'uncertain',error:'PAIR_REVOKED',lastSeq:mark})
    expect(h.runner.status(sent.id).result).toBeUndefined()
    // Replays only report the receipts.
    expect(h.runner.submit('sent','x','sess-a')).toMatchObject({id:sent.id,state:'uncertain'})
    expect(h.runner.submit('q','x','sess-a')).toMatchObject({id:queued.id,state:'cancelled'})
    await settle()
    expect(h.runs()).toEqual(['sess-a'])
    expect(h.violations).toEqual([])
  })

  it('a revoked turn keeps its slot and session until it returns; new work waits, then meets the review hold',async()=>{
    const h=harness({maxActive:1})
    const old=h.runner.submit('old','x','sess-a')
    await settle()
    h.runner.interrupt('PAIR_REVOKED')
    expect(h.runner.status(old.id)).toMatchObject({state:'uncertain',error:'PAIR_REVOKED'})
    const next=h.runner.submit('next','x','sess-b')
    await settle()
    expect(h.runner.status(next.id).state).toBe('queued')
    expect(h.runs()).toEqual(['sess-a'])
    expect(h.runner.hasInFlight()).toBe(true)
    expect(()=>h.runner.acknowledge(old.id)).toThrow('REVIEW_NOT_READY')
    h.turn(0).finish('cancelled')
    await settle()
    expect(h.runs()).toEqual(['sess-a','sess-b'])
    h.turn(1).finish('end_turn','ok')
    await settle()
    expect(h.runner.status(next.id).state).toBe('completed')
    const blocked=h.runner.submit('blocked','x','sess-a')
    await settle()
    expect(h.runner.status(blocked.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
    expect(h.runs()).toEqual(['sess-a','sess-b'])
    h.runner.acknowledge(old.id)
    const after=h.runner.submit('after','x','sess-a')
    await settle()
    h.turn(2).finish('end_turn','ok')
    await settle()
    expect(h.runner.status(after.id).state).toBe('completed')
    expect(h.violations).toEqual([])
  })

  it('stop answers every pending wait at once while the journal is still open, then refuses new work',async()=>{
    const h=harness()
    const a=h.runner.submit('a','x','sess-a')
    await settle()
    // A record no runner holds: only stop() can end a wait on it before its deadline.
    const orphan=h.store.create(h.scope,'orphan','fp-orphan').job
    const onOrphan=h.runner.wait(orphan.id,0,15_000,'terminal')
    const onA=h.runner.wait(a.id,0,15_000,'terminal')
    const started=performance.now()
    await h.runner.stop()
    h.store.close()
    expect((await onOrphan).job.state).toBe('queued')
    expect((await onA).job).toMatchObject({state:'uncertain',error:'BRIDGE_CLOSED'})
    expect(performance.now()-started).toBeLessThan(2_000)
    expect(()=>h.runner.submit('later','x')).toThrow('BRIDGE_STOPPED')
  })

  it('a revocation the journal cannot record never throws and still sends nothing more; recovery settles it',async()=>{
    const h=harness({maxActive:1})
    const a=h.runner.submit('a','x','sess-a')
    const b=h.runner.submit('b','x','sess-b')
    await settle()
    const down=vi.spyOn(h.store,'transition').mockImplementation(()=>{throw new JobStoreError('unavailable','journal gone')})
    expect(()=>h.runner.interrupt('PAIR_REVOKED')).not.toThrow()
    expect(h.turn(0).signal.aborted).toBe(true)
    h.turn(0).finish('end_turn','late')
    await settle()
    expect(h.runs()).toEqual(['sess-a'])
    expect(h.runner.hasInFlight()).toBe(false)
    down.mockRestore()
    const next=new Runner(h.store,h.scope,noSends)
    try{
      next.recover()
      expect(next.status(a.id)).toMatchObject({state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
      expect(next.status(b.id)).toMatchObject({state:'cancelled',error:'NOT_SENT'})
    }finally{await next.stop()}
  })
})

describe('order and isolation',()=>{
  it('one session runs in submission order without overlap; other sessions take free slots instead of queueing behind it',async()=>{
    const h=harness({maxActive:2})
    const [a1,a2,a3]=['a1','a2','a3'].map(id=>h.runner.submit(id,'x','sess-a'))
    const b1=h.runner.submit('b1','x','sess-b')
    const c1=h.runner.submit('c1','x','sess-c')
    const states=()=>[a1,a2,a3,b1,c1].map(job=>h.runner.status(job!.id).state)
    await settle()
    expect(states()).toEqual(['running','queued','queued','running','queued'])
    h.turn(1).finish('end_turn','ok')
    await settle()
    // c1 was submitted after a2 and a3, yet runs first: sess-a is busy, the slot is not.
    expect(states()).toEqual(['running','queued','queued','completed','running'])
    h.turn(0).finish('end_turn','ok')
    await settle()
    expect(states()).toEqual(['completed','running','queued','completed','running'])
    h.turn(2).finish('end_turn','ok')
    await settle()
    expect(states()).toEqual(['completed','running','queued','completed','completed'])
    h.turn(3).finish('end_turn','ok')
    await settle()
    expect(states()).toEqual(['completed','completed','running','completed','completed'])
    h.turn(4).finish('end_turn','ok')
    await settle()
    expect(h.runs()).toEqual(['sess-a','sess-b','sess-c','sess-a','sess-a'])
    const starts=[a1,a2,a3].map(job=>h.runner.trace(job!.id).steps.find(s=>s.phase==='running')!.at)
    expect([...starts].sort((x,y)=>x-y)).toEqual(starts)
    expect(h.violations).toEqual([])
  })

  it('an unconfirmed stop or a pending review blocks only its own session',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    const h=harness({maxActive:2,cancelMs:20})
    const a1=h.runner.submit('a1','x','sess-a')
    const a2=h.runner.submit('a2','x','sess-a')
    await settle()
    h.runner.cancel(a1.id)
    vi.advanceTimersByTime(20)
    await settle()
    expect(h.runner.status(a1.id).state).toBe('uncertain')
    const b1=h.runner.submit('b1','x','sess-b')
    await settle()
    expect(h.runner.status(b1.id).state).toBe('running')
    h.turn(1).finish('end_turn','ok')
    const b2=h.runner.submit('b2','x','sess-b')
    await settle()
    expect(h.runner.status(b2.id).state).toBe('running')
    expect(h.runner.status(a2.id).state).toBe('queued')
    h.turn(0).finish('cancelled')
    await settle()
    expect(h.runner.status(a2.id)).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
    h.turn(2).finish('end_turn','ok')
    await settle()
    expect(h.runner.status(b2.id).state).toBe('completed')
    expect(h.runs()).toEqual(['sess-a','sess-b','sess-b'])
  })

  it('answers status and cancel per id: unknown and foreign alike, finished and unconfirmed untouched, one failure stops nothing else',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    const h=harness({maxActive:2,cancelMs:20})
    const foreignSide=harness({maxActive:1,store:h.store,scope:'elsewhere'})
    const foreign=foreignSide.runner.submit('f','x','sess-f')
    const done=h.runner.submit('done','x','sess-d')
    await settle()
    h.turn(0).finish('end_turn','ok')
    const unconfirmed=h.runner.submit('unconfirmed','x','sess-u')
    await settle()
    h.runner.cancel(unconfirmed.id)
    vi.advanceTimersByTime(20)
    const running=h.runner.submit('running','x','sess-r')
    const queued=h.runner.submit('queued','x','sess-q')
    const failing=h.runner.submit('failing','x','sess-q')
    await settle()
    expect([done,unconfirmed,running,queued,failing].map(job=>h.runner.status(job.id).state))
      .toEqual(['completed','uncertain','running','queued','queued'])
    const ids=['no-such-job',foreign.id,done.id,unconfirmed.id,queued.id,failing.id,running.id]
    const statuses=ids.map(id=>attempt(()=>h.runner.status(id).state))
    expect(statuses).toEqual([{ok:false,error:'UNKNOWN_JOB'},{ok:false,error:'UNKNOWN_JOB'},{ok:true,value:'completed'},
      {ok:true,value:'uncertain'},{ok:true,value:'queued'},{ok:true,value:'queued'},{ok:true,value:'running'}])
    const transition=h.store.transition.bind(h.store)
    vi.spyOn(h.store,'transition').mockImplementation((scope,id,...rest)=>{
      if(id===failing.id)throw new JobStoreError('unavailable','journal busy')
      return transition(scope,id,...rest)
    })
    const runningTurn=h.turns.find(t=>t.session==='sess-r')!
    const cancels=ids.map(id=>attempt(()=>h.runner.cancel(id).state))
    expect(cancels).toEqual([{ok:false,error:'UNKNOWN_JOB'},{ok:false,error:'UNKNOWN_JOB'},{ok:true,value:'completed'},
      {ok:true,value:'uncertain'},{ok:true,value:'cancelled'},{ok:false,error:'journal busy'},{ok:true,value:'cancelling'}])
    expect(runningTurn.signal.aborted).toBe(true)
    expect(h.runner.status(failing.id).state).toBe('queued')
    // The other scope's job was never touched.
    expect(foreignSide.runner.status(foreign.id).state).toBe('running')
    expect(foreignSide.turn(0).signal.aborted).toBe(false)
  })
})
