/**
 * R6 · A04 → A12 接线：runner.trace(id)。只用真实 SQLite 日志里落库的毫秒时间与固定英文阶段名；
 * 取不到的阶段不填，状态能证明发生过却没有时间时标 gap；不出现正文、结果、会话或路径。
 */
import {afterEach,describe,expect,it,vi} from 'vitest'
import {DatabaseSync} from 'node:sqlite'
import {Runner,TRACE_PHASES,type Backend,type JobTrace} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'
import {closeAll,harness,journal,settle} from './kit.ts'

afterEach(async()=>{
  vi.useRealTimers()
  vi.restoreAllMocks()
  await closeAll()
})

const idle:Backend={acquire:async()=>{throw Error('NO_SEND_EXPECTED')},run:async()=>{throw Error('NO_SEND_EXPECTED')}}
const phases=(t:JobTrace)=>t.steps.map(s=>s.phase)
/** Only the five documented keys, known phases, whole-millisecond times, and no free text. */
function assertPublic(t:JobTrace,...secrets:string[]){
  expect(Object.keys(t).every(key=>['id','state','steps','error','gap'].includes(key))).toBe(true)
  for(const s of t.steps){
    expect(Object.keys(s).sort()).toEqual(['at','phase'])
    expect(TRACE_PHASES).toContain(s.phase)
    expect(Number.isSafeInteger(s.at)&&s.at>=0).toBe(true)
  }
  const text=JSON.stringify(t)
  for(const secret of secrets)expect(text).not.toContain(secret)
  expect(text).not.toMatch(/[\\/]/)
}

describe('trace from stored times',()=>{
  it('names queue, send, first output and end with the times the journal stored, and nothing else',async()=>{
    vi.useFakeTimers({toFake:['Date']})
    vi.setSystemTime(1_000)
    const h=harness()
    const job=h.runner.submit('t-1','PRIVATE-TRACE-INPUT','sess-private')
    expect(h.runner.trace(job.id)).toEqual({id:job.id,state:'queued',steps:[{phase:'queued',at:1_000}]})
    vi.setSystemTime(2_000)
    await settle()
    vi.setSystemTime(3_000)
    // Status, usage and progress notes (heartbeat-like) are not model output.
    h.turn(0).emit('status',{status:'working'})
    h.turn(0).emit('usage',{used:5})
    h.turn(0).emit('progress',{count:1})
    expect(h.runner.trace(job.id)).toEqual({id:job.id,state:'running',steps:[{phase:'queued',at:1_000},{phase:'running',at:2_000}]})
    vi.setSystemTime(4_000)
    h.turn(0).emit('answer',{characters:4})
    vi.setSystemTime(5_000)
    h.turn(0).emit('agent_message_chunk',{characters:9})
    vi.setSystemTime(6_000)
    h.turn(0).finish('end_turn','PRIVATE-TRACE-ANSWER')
    await settle()
    const t=h.runner.trace(job.id)
    expect(t).toEqual({id:job.id,state:'completed',steps:[
      {phase:'queued',at:1_000},{phase:'running',at:2_000},{phase:'first-output',at:4_000},{phase:'completed',at:6_000}]})
    assertPublic(t,'PRIVATE','sess-private')
    // Exactly the persisted values: the job row and the first output event.
    const raw=new DatabaseSync(h.file,{readOnly:true})
    try{
      expect(raw.prepare('SELECT started_at, running_at, first_output_at, ended_at FROM jobs WHERE id = ?').get(job.id))
        .toEqual({started_at:1_000,running_at:2_000,first_output_at:4_000,ended_at:6_000})
      expect(raw.prepare(`SELECT e.at AS at FROM job_events e JOIN jobs j ON j.n = e.job
        WHERE j.id = ? AND e.type = 'text' ORDER BY e.seq LIMIT 1`).get(job.id)).toEqual({at:4_000})
    }finally{raw.close()}
  })

  it('keeps cancel requests, unsent ends, refusals and revocations apart, in causal order',async()=>{
    vi.useFakeTimers({toFake:['Date']})
    vi.setSystemTime(10_000)
    const h=harness({maxActive:1,maxQueued:1})
    const cancelled=h.runner.submit('c','x','sess-a')
    vi.setSystemTime(11_000)
    await settle()
    const revoked=h.runner.submit('u','x','sess-b')
    expect(()=>h.runner.submit('f','x','sess-c')).toThrow('QUEUE_FULL')
    const full=h.store.create(h.scope,'f-legacy','fp-legacy',11_000,true).job
    vi.setSystemTime(12_000)
    h.runner.cancel(cancelled.id)
    vi.setSystemTime(13_000)
    // Output can still arrive after the cancel request; it is shown when it came.
    h.turn(0).emit('answer',{characters:1})
    vi.setSystemTime(14_000)
    h.turn(0).finish('cancelled')
    await settle()
    expect(h.runner.trace(cancelled.id)).toEqual({id:cancelled.id,state:'cancelled',steps:[
      {phase:'queued',at:10_000},{phase:'running',at:11_000},{phase:'cancelling',at:12_000},
      {phase:'first-output',at:13_000},{phase:'cancelled',at:14_000}]})
    expect(h.runner.trace(full.id)).toEqual({id:full.id,state:'failed',error:'QUEUE_FULL',
      steps:[{phase:'queued',at:11_000},{phase:'failed',at:11_000}]})
    vi.setSystemTime(16_000)
    h.runner.interrupt('PAIR_REVOKED')
    expect(h.runner.trace(revoked.id)).toEqual({id:revoked.id,state:'uncertain',error:'PAIR_REVOKED',
      steps:[{phase:'queued',at:11_000},{phase:'running',at:14_000},{phase:'uncertain',at:16_000}]})
    const late=h.runner.submit('late','x','sess-d')
    h.runner.interrupt('PAIR_REVOKED')
    expect(h.runner.trace(late.id)).toEqual({id:late.id,state:'cancelled',error:'NOT_SENT',
      steps:[{phase:'queued',at:16_000},{phase:'cancelled',at:16_000}]})
  })

  it('refuses unknown and foreign ids alike and never echoes a non-code error',async()=>{
    const h=harness()
    const other=harness({store:h.store,scope:'elsewhere'})
    const foreign=other.runner.submit('mine','x')
    expect(()=>h.runner.trace('no-such-job')).toThrow('UNKNOWN_JOB')
    expect(()=>h.runner.trace(foreign.id)).toThrow('UNKNOWN_JOB')
    const odd=h.store.create(h.scope,'odd','fp').job
    h.store.transition(h.scope,odd.id,['queued'],'failed',{error:'cannot open C:\\Users\\someone\\secret.txt: denied'})
    const t=h.runner.trace(odd.id)
    expect(t).not.toHaveProperty('error')
    expect(phases(t)).toEqual(['queued','failed'])
    assertPublic(t,'someone','secret')
  })
})

describe('records written before these columns existed',()=>{
  /** A row as the previous version left it: phase columns empty, events as its runner wrote them. */
  function legacy(file:string,id:string){
    const raw=new DatabaseSync(file)
    try{raw.prepare('UPDATE jobs SET running_at = NULL, first_output_at = NULL, cancelling_at = NULL WHERE id = ?').run(id)}
    finally{raw.close()}
  }

  it('takes send and first output only from retained events, and marks a gap where history was evicted',async()=>{
    const file=journal()
    const store=new JobStore(file,{maxEventsPerJob:3})
    const runner=new Runner(store,'old',idle)
    try{
      const kept=store.create('old','kept','fp',100).job
      store.transition('old',kept.id,['queued'],'running',{sessionId:'s-1'},200)
      store.append('old',kept.id,'status',{status:'running'},true,200)
      store.append('old',kept.id,'progress',{count:1},true,250)
      store.append('old',kept.id,'text',{chars:3},true,300)
      store.transition('old',kept.id,['running'],'completed',{result:'ok'},400)
      const evicted=store.create('old','evicted','fp',100).job
      store.transition('old',evicted.id,['queued'],'running',{sessionId:'s-2'},200)
      store.append('old',evicted.id,'status',{status:'running'},true,200)
      for(let i=0;i<4;i++)store.append('old',evicted.id,'text',{chars:i},true,300+i)
      store.transition('old',evicted.id,['running'],'completed',{result:'ok'},400)
      const stopping=store.create('old','stopping','fp',100).job
      store.transition('old',stopping.id,['queued'],'running',{sessionId:'s-3'},200)
      store.append('old',stopping.id,'status',{status:'running'},true,200)
      store.transition('old',stopping.id,['running'],'cancelling',undefined,300)
      const unconfirmed=store.create('old','unconfirmed','fp',100).job
      store.transition('old',unconfirmed.id,['queued'],'running',{sessionId:'s-4'},200)
      store.append('old',unconfirmed.id,'status',{status:'running'},true,200)
      store.transition('old',unconfirmed.id,['running'],'cancelling',undefined,300)
      store.transition('old',unconfirmed.id,['cancelling'],'uncertain',{error:'CANCEL_NOT_CONFIRMED'},400)
      const revoked=store.create('old','revoked','fp',100).job
      store.transition('old',revoked.id,['queued'],'running',{sessionId:'s-5'},200)
      store.append('old',revoked.id,'status',{status:'running'},true,200)
      store.transition('old',revoked.id,['running'],'uncertain',{error:'PAIR_REVOKED'},300)
      const never=store.create('old','never','fp',100).job
      store.transition('old',never.id,['queued'],'failed',{error:'SESSION_MUST_RECONCILE'},150)
      for(const job of [kept,evicted,stopping,unconfirmed,revoked,never])legacy(file,job.id)

      expect(runner.trace(kept.id)).toEqual({id:kept.id,state:'completed',steps:[
        {phase:'queued',at:100},{phase:'running',at:200},{phase:'first-output',at:300},{phase:'completed',at:400}]})
      // seq 1..2 are gone: the first retained text is not provably the first output.
      expect(runner.trace(evicted.id)).toEqual({id:evicted.id,state:'completed',gap:true,
        steps:[{phase:'queued',at:100},{phase:'completed',at:400}]})
      expect(runner.trace(stopping.id)).toEqual({id:stopping.id,state:'cancelling',gap:true,
        steps:[{phase:'queued',at:100},{phase:'running',at:200}]})
      expect(runner.trace(unconfirmed.id)).toEqual({id:unconfirmed.id,state:'uncertain',error:'CANCEL_NOT_CONFIRMED',gap:true,
        steps:[{phase:'queued',at:100},{phase:'running',at:200},{phase:'uncertain',at:400}]})
      expect(runner.trace(revoked.id)).toEqual({id:revoked.id,state:'uncertain',error:'PAIR_REVOKED',
        steps:[{phase:'queued',at:100},{phase:'running',at:200},{phase:'uncertain',at:300}]})
      expect(runner.trace(never.id)).toEqual({id:never.id,state:'failed',error:'SESSION_MUST_RECONCILE',
        steps:[{phase:'queued',at:100},{phase:'failed',at:150}]})
    }finally{await runner.stop();store.close()}
  })
})
