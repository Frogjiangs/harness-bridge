/**
 * R6 · H02 账本边界：磁盘写满、只读、文件被短暂独占（杀毒）、系统时间回拨一小时、上万条历史、极长正文。
 * 真实 Runner + 真实 SQLite 文件；写满/只读在语句层注入 SQLite 的真实错误码（13/8），其余都是真实条件。
 */
import {chmodSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync,StatementSync} from 'node:sqlite'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Runner,type Backend} from '../../../../src/runner.ts'
import {JobStore} from '../../../../src/store.ts'

const dirs:string[]=[],closers:Array<()=>unknown>=[]
afterEach(async()=>{
  vi.useRealTimers();vi.restoreAllMocks()
  for(const close of closers.splice(0).reverse())try{await close()}catch{/* */}
  for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true,maxRetries:5,retryDelay:20})
})
function journal(){const d=mkdtempSync(join(tmpdir(),'hb-h02e-'));dirs.push(d);return join(d,'jobs.sqlite')}
const settle=async(n=8)=>{for(let i=0;i<n;i++)await new Promise<void>(r=>setImmediate(r))}
type Turn={resolve:(v:{stopReason:string;text:string})=>void;session:string}
function rig(file=journal(),opts:{busyTimeoutMs?:number}={}){
  const store=new JobStore(file,opts),turns:Turn[]=[],ran:string[]=[]
  const backend:Backend={async acquire(s){return s??'auto'},
    run(session,text){ran.push(text.slice(0,12));return new Promise(resolve=>turns.push({resolve,session}))},async release(){}}
  const runner=new Runner(store,'h02e',backend,{maxActive:2,timeoutMs:60_000,cancelMs:2000,simulation:false})
  closers.push(()=>store.close(),()=>runner.stop())
  return {file,store,runner,turns,ran}
}
/** SQLite error codes injected on writes only: 13 = SQLITE_FULL, 8 = SQLITE_READONLY. */
function failWrites(errcode:number){
  const run=StatementSync.prototype.run,get=StatementSync.prototype.get
  const writes=(s:StatementSync)=>/^\s*(?:INSERT|UPDATE|DELETE)/i.test(s.sourceSQL)
  const err=()=>Object.assign(Error(errcode===13?'database or disk is full':'attempt to write a readonly database'),{errcode,code:'ERR_SQLITE_ERROR'})
  vi.spyOn(StatementSync.prototype,'run').mockImplementation(function(this:StatementSync,...a:unknown[]){if(writes(this))throw err();return (run as (...x:unknown[])=>ReturnType<typeof run>).apply(this,a)} as never)
  vi.spyOn(StatementSync.prototype,'get').mockImplementation(function(this:StatementSync,...a:unknown[]){if(writes(this))throw err();return (get as (...x:unknown[])=>ReturnType<typeof get>).apply(this,a)} as never)
  return ()=>vi.restoreAllMocks()
}

describe('disk full and read-only journal',()=>{
  for(const [name,code] of [['disk full',13],['read-only',8]] as const){
    it(`${name}: refuses new work, keeps a finished answer until the journal accepts it`,async()=>{
      const h=rig()
      const a=h.runner.submit('a','task a','S')
      await settle()
      expect(h.ran.length).toBe(1)
      const heal=failWrites(code)
      expect(()=>h.runner.submit('b','task b','T')).toThrow()
      expect(h.store.getByRequest('h02e','b')).toBeUndefined()
      h.turns[0]!.resolve({stopReason:'end_turn',text:'答复'})
      await settle()
      expect(h.runner.status(a.id).state).toBe('running') // decided, not yet durable
      // While the receipt is pending the session stays fenced.
      heal()
      await new Promise(r=>setTimeout(r,80))
      await settle()
      expect(h.runner.status(a.id)).toMatchObject({state:'completed'})
    })
  }
  it('disk full at dispatch: the job never reaches the backend and ends with a journal code, not a backend code',async()=>{
    const h=rig()
    const heal=failWrites(13)
    let a:{id:string}|undefined
    // create must succeed, so let only the insert through.
    heal();a=h.runner.submit('a','task a','S');failWrites(13)
    await settle()
    expect(h.ran).toEqual([])
    heal()
    await new Promise(r=>setTimeout(r,80));await settle()
    const s=h.runner.status(a.id)
    expect(s.state).toBe('failed')
    // H02-D3: a journal fault is reported as BACKEND_ERROR although the backend was never called.
    expect(s.error).not.toBe('BACKEND_ERROR')
  })
  it('a journal file marked read-only fails to open with a clear error and creates nothing elsewhere',()=>{
    const file=journal()
    new JobStore(file).close()
    chmodSync(file,0o444)
    closers.push(()=>chmodSync(file,0o644))
    let code:string|undefined
    try{new JobStore(file).close()}catch(e){code=(e as {code?:string}).code}
    expect(code).toBe('unavailable')
  })
})

describe('file briefly held exclusively (antivirus-like)',()=>{
  /** Every statement fails with this SQLite code while the file is held (5 = SQLITE_BUSY, 10 = SQLITE_IOERR). */
  function hold(errcode:number){
    const err=()=>Object.assign(Error(errcode===5?'database is locked':'disk I/O error'),{errcode,code:'ERR_SQLITE_ERROR'})
    for(const m of ['run','get','all','iterate'] as const)
      vi.spyOn(StatementSync.prototype,m).mockImplementation(()=>{throw err()})
    return ()=>vi.restoreAllMocks()
  }
  for(const [name,code] of [['SQLITE_BUSY',5],['SQLITE_IOERR',10]] as const){
    it(`${name}: a hold that starts right after acceptance must not fail the never-sent job for good`,async()=>{
      const h=rig()
      const a=h.runner.submit('a','task a','S')
      const release=hold(code) // taken before the dispatch microtask runs
      await settle()
      expect(h.ran.length).toBe(0)
      release()
      await new Promise(r=>setTimeout(r,120));await settle()
      const j=h.store.get('h02e',a.id)!
      expect(h.ran.length).toBe(1)
      // H02-D1: the job was accepted and never sent while held, then runs normally once the hold lifts.
      expect({state:j.state,error:j.error}).toEqual({state:'running',error:undefined})
    })
  }
})

describe('system clock set back one hour',()=>{
  it('a job submitted after the clock goes back still shows in the recent list',async()=>{
    vi.useFakeTimers({toFake:['Date']})
    vi.setSystemTime(new Date('2026-12-16T12:00:00Z'))
    const h=rig()
    for(let i=0;i<25;i++){h.runner.submit(`old-${i}`,'x',`s${i}`);vi.setSystemTime(Date.now()+1000)}
    vi.setSystemTime(Date.now()-3_600_000)
    const fresh=h.runner.submit('new','x','fresh')
    const ids=h.runner.list(20).map(j=>j.requestId)
    expect(ids).toContain('new')
    expect(h.runner.status(fresh.id).updatedAt).toBeGreaterThanOrEqual(h.runner.status(fresh.id).startedAt)
  })
  it('terminal times and event times never run backwards for one job',async()=>{
    vi.useFakeTimers({toFake:['Date']})
    vi.setSystemTime(new Date('2026-12-16T12:00:00Z'))
    const h=rig()
    const a=h.runner.submit('a','x','S')
    await settle()
    vi.setSystemTime(Date.now()-3_600_000)
    h.turns[0]!.resolve({stopReason:'end_turn',text:'答复'})
    await settle()
    const j=h.store.get('h02e',a.id)!
    expect(j.state).toBe('completed')
    expect(j.endedAt!).toBeGreaterThanOrEqual(j.startedAt)
    const t=h.runner.trace(a.id)
    for(let i=1;i<t.steps.length;i++)expect(t.steps[i]!.at).toBeGreaterThanOrEqual(t.steps[i-1]!.at)
  })
})

describe('ten thousand history records',()=>{
  it('opens, recovers and answers queries quickly',async()=>{
    const file=journal()
    new JobStore(file).close()
    const raw=new DatabaseSync(file)
    raw.exec('BEGIN')
    const job=raw.prepare(`INSERT INTO jobs (id,scope,request_id,fingerprint,state,session_id,started_at,updated_at,last_progress_at,ended_at,result,error,last_seq)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    const ev=raw.prepare('INSERT INTO job_events (job,seq,at,type,data) VALUES (?,?,?,?,?)')
    const t=Date.parse('2026-12-01T00:00:00Z')
    for(let i=0;i<12_000;i++){
      const state=i%10===0?'uncertain':'completed'
      const r=job.run(`id-${i}`,'h02e',`r-${i}`,'f'.repeat(64),state,`S${i%7}`,t+i,t+i,t+i,t+i,state==='completed'?'答复'.repeat(50):null,state==='uncertain'?'NO_CONFIRMED_ANSWER':null,5)
      for(let s=1;s<=5;s++)ev.run(Number(r.lastInsertRowid),s,t+i,'text','{"chars":5}')
    }
    for(let i=0;i<300;i++)job.run(`act-${i}`,'h02e',`act-${i}`,'f'.repeat(64),i%2?'running':'queued',i%2?`S${i%7}`:null,t+i,t+i,t+i,null,null,null,0)
    raw.exec('COMMIT');raw.close()
    const t0=performance.now()
    const h=rig(file)
    const opened=performance.now()-t0
    const r0=performance.now()
    h.runner.recover()
    const recovered=performance.now()-r0
    const q0=performance.now()
    h.runner.list(20);h.runner.listByRequest('r-5');h.runner.hasRequest('r-11999')
    h.store.pendingReview('h02e','S3');h.runner.events('id-77',0,100);h.runner.trace('id-77')
    const s=h.runner.submit('new','x','S99')
    const queried=performance.now()-q0
    process.stderr.write(`[H02] 12k 历史 + 300 活跃：打开 ${opened.toFixed(0)}ms，恢复 300 条 ${recovered.toFixed(0)}ms，查询+受理 ${queried.toFixed(0)}ms\n`)
    expect(h.store.listActive(1000,'h02e').filter(j=>j.id!==s.id)).toEqual([])
    // Recovery writes one durable transaction per orphan; it is reported, not bounded here.
    expect({opened:opened<1000,queried:queried<300}).toEqual({opened:true,queried:true})
  },30_000)
})

describe('very long task text',()=>{
  it('accepts the largest allowed text without storing it and refuses one more character',async()=>{
    const h=rig()
    const big='长'.repeat(32_000)
    const a=h.runner.submit('big',big,'S')
    expect(h.runner.submit('big',big,'S').id).toBe(a.id)
    expect(()=>h.runner.submit('big2',big+'长','S')).toThrow()
    expect(h.store.getByRequest('h02e','big2')).toBeUndefined()
    await settle()
    expect(h.ran.length).toBe(1)
  })
})
