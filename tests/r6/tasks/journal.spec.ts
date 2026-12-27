/**
 * R6 · A04 落盘兼容：阶段时刻列就地补到上一版的日志上，schema 版本不变；上一版自己的建表脚本、版本检查和
 * 读写语句在补过列的文件上照常工作（可回退），再升级回来时旧行可查、去重仍有效、缺的阶段不编造。
 * prune 不删仍待本人核对的会话暂停凭据。全部用真实 SQLite 文件。
 */
import {afterEach,describe,expect,it} from 'vitest'
import {createHash,randomUUID} from 'node:crypto'
import {mkdirSync} from 'node:fs'
import {dirname} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {Runner,type Backend} from '../../../src/runner.ts'
import {JobStore,JobStoreError} from '../../../src/store.ts'
import {closeAll,journal} from './kit.ts'

afterEach(closeAll)

/** The previous release's (0.2.1) schema script and statements, frozen verbatim. */
const V1_SCHEMA=`
CREATE TABLE IF NOT EXISTS job_store_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS jobs (
  n INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'uncertain')),
  session_id TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_progress_at INTEGER NOT NULL,
  ended_at INTEGER,
  result TEXT,
  error TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  UNIQUE (scope, request_id)
) STRICT;
CREATE INDEX IF NOT EXISTS jobs_by_scope ON jobs (scope, started_at DESC, n DESC);
CREATE INDEX IF NOT EXISTS jobs_by_session ON jobs (scope, session_id, state);
CREATE TABLE IF NOT EXISTS reviewed_jobs (
  job INTEGER PRIMARY KEY REFERENCES jobs (n) ON DELETE CASCADE,
  reviewed_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS jobs_active ON jobs (updated_at, n) WHERE state IN ('queued', 'running', 'cancelling');
CREATE INDEX IF NOT EXISTS jobs_ended ON jobs (updated_at) WHERE state IN ('completed', 'failed', 'cancelled', 'uncertain');
CREATE TABLE IF NOT EXISTS job_events (
  job INTEGER NOT NULL REFERENCES jobs (n) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (job, seq)
) STRICT, WITHOUT ROWID;
INSERT OR IGNORE INTO job_store_meta (key, value) VALUES ('schema', '1');
`
const V1_INSERT=`
      INSERT INTO jobs (id, scope, request_id, fingerprint, state, started_at, updated_at, last_progress_at, last_seq)
      VALUES (:id, :scope, :requestId, :fingerprint, 'queued', :now, :now, :now, 0)
      RETURNING *`
const V1_UPDATE=`
      UPDATE jobs SET
        state = :to,
        session_id = COALESCE(:sessionId, session_id),
        result = COALESCE(:result, result),
        error = COALESCE(:error, error),
        updated_at = MAX(updated_at, :now),
        last_progress_at = MAX(last_progress_at, :now),
        ended_at = CASE WHEN :terminal = 1 THEN MAX(updated_at, :now) ELSE ended_at END
      WHERE n = :n AND state = :from
      RETURNING *`
const V1_BUMP=`
      UPDATE jobs SET
        last_seq = last_seq + 1,
        updated_at = MAX(updated_at, :now),
        last_progress_at = CASE WHEN :progress = 1 THEN MAX(last_progress_at, :now) ELSE last_progress_at END
      WHERE id = :id AND scope = :scope AND state IN ('queued', 'running', 'cancelling')
      RETURNING n, last_seq`
const V1_EVENT='INSERT INTO job_events (job, seq, at, type, data) VALUES (:job, :seq, :at, :type, :data)'
/** The previous release's fingerprint digest, so its dedupe keys can be checked across the upgrade. */
const digest=(fp:string)=>createHash('sha256').update('harness-bridge/job-fingerprint/v1\u0000').update(fp,'utf8').digest('hex')

/** One job driven the way the previous release's Runner drove it: queued, running + status event, a text event, done. */
function v1Job(raw:DatabaseSync,scope:string,requestId:string,fp:string,at:number){
  const id=randomUUID()
  const row=raw.prepare(V1_INSERT).get({id,scope,requestId,fingerprint:digest(fp),now:at})!
  const n=Number(row.n)
  const move=(from:string,to:string,now:number,patch:{sessionId?:string;result?:string}={},terminal=0)=>
    raw.prepare(V1_UPDATE).get({n,from,to,terminal,now,sessionId:patch.sessionId??null,result:patch.result??null,error:null})
  const event=(type:string,data:unknown,now:number)=>{
    const bumped=raw.prepare(V1_BUMP).get({scope,id,now,progress:1})!
    raw.prepare(V1_EVENT).run({job:Number(bumped.n),seq:Number(bumped.last_seq),at:now,type,data:JSON.stringify(data)})
  }
  expect(move('queued','running',at+10,{sessionId:`s-${requestId}`})).toBeDefined()
  event('status',{status:'running'},at+10)
  event('text',{chars:2},at+20)
  expect(move('running','completed',at+30,{result:'old answer'},1)).toBeDefined()
  return id
}
const columns=(raw:DatabaseSync)=>raw.prepare('PRAGMA table_info(jobs)').all().map(row=>String(row.name))
const schemaOf=(raw:DatabaseSync)=>raw.prepare("SELECT value FROM job_store_meta WHERE key = 'schema'").get()?.value
const idle:Backend={acquire:async()=>{throw Error('NO_SEND_EXPECTED')},run:async()=>{throw Error('NO_SEND_EXPECTED')}}

describe('journal written by the previous release',()=>{
  it('is upgraded in place, stays schema 1, keeps its dedupe keys and only derives what its events prove',async()=>{
    const file=journal()
    mkdirSync(dirname(file),{recursive:true})
    let raw=new DatabaseSync(file)
    raw.exec('PRAGMA journal_mode = WAL')
    raw.exec(V1_SCHEMA)
    const old=v1Job(raw,'legacy','old-1','fp-old',1_000)
    raw.close()

    const store=new JobStore(file)
    const runner=new Runner(store,'legacy',idle)
    try{
      expect(store.create('legacy','old-1','fp-old')).toMatchObject({created:false,job:{id:old,state:'completed',result:'old answer'}})
      let refused:unknown
      try{store.create('legacy','old-1','fp-other')}catch(e){refused=e}
      expect(refused).toBeInstanceOf(JobStoreError)
      expect((refused as JobStoreError).code).toBe('conflict')
      expect(runner.trace(old)).toEqual({id:old,state:'completed',steps:[
        {phase:'queued',at:1_000},{phase:'running',at:1_010},{phase:'first-output',at:1_020},{phase:'completed',at:1_030}]})
      const fresh=store.create('legacy','new-1','fp-new',2_000).job
      store.transition('legacy',fresh.id,['queued'],'running',{sessionId:'s-new'},2_010)
    }finally{await runner.stop();store.close()}

    raw=new DatabaseSync(file)
    try{
      expect(columns(raw)).toEqual(expect.arrayContaining(['running_at','first_output_at','cancelling_at']))
      expect(schemaOf(raw)).toBe('1')
    }finally{raw.close()}
  })

  it('can be opened and written again by the previous release, and read forward afterwards',async()=>{
    const file=journal()
    const first=new JobStore(file)
    const mine=first.create('both','mine','fp-mine',5_000).job
    first.transition('both',mine.id,['queued'],'running',{sessionId:'s-mine'},5_010)
    first.append('both',mine.id,'text',{chars:1},true,5_020)
    first.transition('both',mine.id,['running'],'completed',{result:'new answer'},5_030)
    first.close()

    // Roll back: the previous release's own open (schema script + version check) and statements.
    const raw=new DatabaseSync(file)
    let back:string
    try{
      raw.exec('PRAGMA journal_mode = WAL')
      raw.exec('BEGIN IMMEDIATE');raw.exec(V1_SCHEMA);raw.exec('COMMIT')
      expect(schemaOf(raw)).toBe('1')
      back=v1Job(raw,'both','rolled-back','fp-back',6_000)
      expect(raw.prepare('SELECT * FROM jobs WHERE id = ?').get(mine.id)).toMatchObject({state:'completed',result:'new answer'})
      expect(raw.prepare('SELECT running_at, first_output_at FROM jobs WHERE id = ?').get(back)).toEqual({running_at:null,first_output_at:null})
    }finally{raw.close()}

    const again=new JobStore(file)
    const runner=new Runner(again,'both',idle)
    try{
      expect(again.get('both',back)).toMatchObject({state:'completed',result:'old answer',sessionId:'s-rolled-back'})
      expect(again.create('both','rolled-back','fp-back')).toMatchObject({created:false,job:{id:back}})
      expect(runner.trace(mine.id)).toEqual({id:mine.id,state:'completed',steps:[
        {phase:'queued',at:5_000},{phase:'running',at:5_010},{phase:'first-output',at:5_020},{phase:'completed',at:5_030}]})
      expect(runner.trace(back)).toEqual({id:back,state:'completed',steps:[
        {phase:'queued',at:6_000},{phase:'running',at:6_010},{phase:'first-output',at:6_020},{phase:'completed',at:6_030}]})
    }finally{await runner.stop();again.close()}
  })

  it('refuses a journal of another schema version without altering it',()=>{
    const file=journal()
    mkdirSync(dirname(file),{recursive:true})
    let raw=new DatabaseSync(file)
    raw.exec(V1_SCHEMA)
    raw.exec("UPDATE job_store_meta SET value = '9' WHERE key = 'schema'")
    raw.close()
    let refused:unknown
    try{new JobStore(file)}catch(e){refused=e}
    expect(refused).toBeInstanceOf(JobStoreError)
    expect((refused as JobStoreError).code).toBe('unavailable')
    raw=new DatabaseSync(file)
    try{
      expect(columns(raw)).not.toContain('running_at')
      expect(schemaOf(raw)).toBe('9')
    }finally{raw.close()}
  })
})

describe('retention and phase options',()=>{
  it('prune keeps an unreviewed uncertain job that holds a session until the owner reviews it',()=>{
    const s=new JobStore(journal())
    try{
      const held=s.create('p','held','fp',100).job
      s.transition('p',held.id,['queued'],'running',{sessionId:'s-held'},100)
      s.transition('p',held.id,['running'],'uncertain',{error:'PAIR_REVOKED'},100)
      const loose=s.create('p','loose','fp',100).job
      s.transition('p',loose.id,['queued'],'uncertain',{error:'PREVIOUS_OWNER_LOST'},100)
      const reviewed=s.create('p','reviewed','fp',100).job
      s.transition('p',reviewed.id,['queued'],'running',{sessionId:'s-reviewed'},100)
      s.transition('p',reviewed.id,['running'],'uncertain',{error:'CANCEL_NOT_CONFIRMED'},100)
      expect(s.acknowledge('p',reviewed.id)).toBe(true)
      const done=s.create('p','done','fp',100).job
      s.transition('p',done.id,['queued'],'failed',{error:'TURN_FAILED'},100)
      expect(s.prune(1_000)).toBe(3)
      expect(s.get('p',held.id)?.state).toBe('uncertain')
      expect(s.pendingReview('p','s-held')).toBe(held.id)
      for(const gone of [loose,reviewed,done])expect(s.get('p',gone.id)).toBeUndefined()
      expect(s.acknowledge('p',held.id)).toBe(true)
      expect(s.prune(1_000)).toBe(1)
      expect(s.get('p',held.id)).toBeUndefined()
    }finally{s.close()}
  })

  it('marks first output only for output event types, once, and validates the option like the whitelist',()=>{
    const file=journal()
    const s=new JobStore(file,{outputTypes:['tool']})
    try{
      const job=s.create('o','one','fp',100).job
      s.transition('o',job.id,['queued'],'running',{sessionId:'s-o'},110)
      s.append('o',job.id,'text',{chars:1},true,120)
      s.append('o',job.id,'heartbeat',{},false,125)
      expect(s.timeline('o',job.id)?.phases).toEqual({runningAt:110})
      s.append('o',job.id,'tool.call',{count:1},true,130)
      s.append('o',job.id,'tool',{count:2},true,140)
      expect(s.timeline('o',job.id)?.phases).toEqual({runningAt:110,firstOutputAt:130})
      s.transition('o',job.id,['running'],'cancelling',undefined,150)
      expect(s.timeline('o',job.id)?.phases).toEqual({runningAt:110,firstOutputAt:130,cancellingAt:150})
      expect(s.timeline('o','missing')).toBeUndefined()
      expect(s.timeline('elsewhere',job.id)).toBeUndefined()
    }finally{s.close()}
    for(const outputTypes of [['reasoning'],['bad type'],'text'] as unknown as string[][]){
      let refused:unknown
      try{new JobStore(journal(),{outputTypes})}catch(e){refused=e}
      expect(refused).toBeInstanceOf(JobStoreError)
      expect((refused as JobStoreError).message).toContain('outputTypes')
    }
  })
})
