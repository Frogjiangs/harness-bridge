/**
 * H02 · 随机交错驱动：真实 Runner + 真实 SQLite 账本文件 + 由步骤逐个放行的假后端（不联网、无模型、无桌面）。
 * 一个种子生成一串抽象步骤；每步之后用另一条只读连接检查不变量。步骤只带随机数，删掉任意几步后其余仍可重放，
 * 所以失败时可以逐段删步骤，缩到仍然失败的最短序列。
 */
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {vi} from 'vitest'
import {Runner,type Backend} from '../../../../src/runner.ts'
import {JobStore,type Job} from '../../../../src/store.ts'

export const KINDS=['submit','submit','submit','submit','replay','conflict','cancel','batch','withdraw','revoke','regrant','restart',
  'lockOn','lockOff','acq','acq','acq','acq','acq','acq','turn','turn','turn','turn','turn','emit','time','time','ack','ack','clockBack','honor'] as const
export type Op={k:typeof KINDS[number];a:number;b:number;c:number}

/** Counts from the last play(), to show the steps really reach sends, outcomes and restarts. */
export const stats:Record<string,number>={}
export function rng(seed:number){
  let s=seed>>>0
  return ()=>{s=s+0x6d2b79f5|0;let t=Math.imul(s^s>>>15,1|s);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296}
}
export function ops(seed:number,n:number):Op[]{
  const r=rng(seed),int=()=>Math.floor(r()*1e9)
  return Array.from({length:n},()=>({k:KINDS[Math.floor(r()*KINDS.length)]!,a:int(),b:int(),c:int()}))
}

const SESSIONS=['A','B','C']
// TIMEOUT is not here: a sent turn the backend confirms cancelled after the deadline is cancelled/TIMEOUT too.
const PRE_SEND=new Set(['NOT_SENT','QUEUE_FULL','SESSION_MUST_RECONCILE','SESSION_MISMATCH','SESSION_BUSY'])
const CFG={maxActive:2,maxQueued:6,timeoutMs:5000,cancelMs:1000}
type Acq={g:number;session?:string;resolve:(s:string)=>void;reject:(e:Error)=>void;open:boolean}
type Turn={g:number;rid:string;session:string;signal:AbortSignal;emit:Parameters<Backend['run']>[3];
  resolve:(v:{stopReason:string;text:string;code?:string})=>void;reject:(e:Error)=>void;open:boolean;acks:number}
type Sub={rid:string;text:string;session?:string;id:string}

async function flush(){
  for(let i=0;i<4;i++){
    await vi.advanceTimersByTimeAsync(0)
    for(let k=0;k<12;k++)await Promise.resolve()
  }
}

/** Plays the steps; returns the first broken invariant as `code step:detail`, or undefined. */
export async function play(steps:Op[],trace?:string[]):Promise<string|undefined>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setImmediate','clearImmediate','Date']})
  vi.setSystemTime(new Date('2026-12-16T12:00:00Z'))
  const dir=mkdtempSync(join(tmpdir(),'hb-h02-')),file=join(dir,'jobs.sqlite'),scope='h02'
  let store=new JobStore(file,{busyTimeoutMs:1})
  const reader=new JobStore(file,{busyTimeoutMs:1})
  let competitor:DatabaseSync|undefined
  let g=0,granted=true,fresh=0
  const subs:Sub[]=[],runs=new Map<string,number>(),acqs:Acq[]=[],turns:Turn[]=[]
  const ackCount=new Map<string,number>(),ended=new Map<string,Job>(),seqs=new Map<string,number>()
  const order=new Map<string,string[]>() // `${g}:${session}` -> rids in run order
  let broken:string|undefined,step=-1
  const fail=(code:string,detail:string)=>{broken??=`${code} @${step}:${detail}`}
  const backend=(gen:number):Backend=>({
    acquire:session=>new Promise<string>((resolve,reject)=>{acqs.push({g:gen,session,resolve,reject,open:true})}),
    run(sid,text,signal,emit){
      const rid=text.slice(0,text.indexOf('|'))
      runs.set(rid,(runs.get(rid)??0)+1)
      if(runs.get(rid)!>1)fail('R1-重复执行',rid)
      if(reader.pendingReview(scope,sid))fail('R4-暂停中仍执行',`${rid}@${sid}`)
      for(const t of turns)if(t.open&&t.session===sid){
        if(t.g===gen)fail('R5-同会话并发',`${t.rid}+${rid}@${sid}`)
        else if((ackCount.get(sid)??0)===t.acks)fail('R5-旧轮未核实就并发',`${t.rid}+${rid}@${sid}`)
      }
      const key=`${gen}:${sid}`;(order.get(key)??order.set(key,[]).get(key)!).push(rid)
      return new Promise((resolve,reject)=>{
        turns.push({g:gen,rid,session:sid,signal,emit,resolve,reject,open:true,acks:ackCount.get(sid)??0})
      })
    },
    async release(){},
  })
  let runner=new Runner(store,scope,backend(g),{...CFG,simulation:false})
  const snapshot=()=>new Map(reader.list(scope,500).map(j=>[j.id,j]))
  const check=()=>{
    for(const j of reader.list(scope,500)){
      const prior=ended.get(j.id)
      if(prior){
        for(const k of ['state','result','error','lastSeq','endedAt'] as const)
          if(prior[k]!==j[k])fail('R7-终态被改',`${j.requestId} ${k}:${String(prior[k])}→${String(j[k])}`)
      }else if(['completed','failed','cancelled','uncertain'].includes(j.state))ended.set(j.id,j)
      const ev=reader.events(scope,j.id,0,1000)
      for(let i=1;i<ev.length;i++)if(ev[i]!.seq!==ev[i-1]!.seq+1)fail('R8-事件序号',`${j.requestId} ${ev[i-1]!.seq}→${ev[i]!.seq}`)
      if(ev.length&&ev.at(-1)!.seq!==j.lastSeq)fail('R8-事件序号',`${j.requestId} last ${ev.at(-1)!.seq}≠${j.lastSeq}`)
      if(j.lastSeq<(seqs.get(j.id)??0))fail('R8-序号倒退',j.requestId)
      seqs.set(j.id,j.lastSeq)
      const sent=(runs.get(j.requestId)??0)>0
      if(!sent&&(j.state==='uncertain'||j.state==='completed'))fail('R3-未发送却待核实',`${j.requestId} ${j.state}/${j.error}`)
      if(sent&&j.error&&PRE_SEND.has(j.error))fail('R2-已发送却标未发送',`${j.requestId} ${j.state}/${j.error}`)
    }
  }
  const pick=<T>(xs:T[],n:number)=>xs.length?xs[n%xs.length]:undefined
  try{
    for(step=0;step<steps.length&&!broken;step++){
      const {k,a,b,c}=steps[step]!
      trace?.push(`${step} ${k} ${a%97} ${b%97}`)
      switch(k){
        case 'submit':{
          const rid=`r${subs.length}-${a%1000}`,session=[...SESSIONS,undefined][b%4]
          const text=`${rid}|`+(c%9===0?'长'.repeat(31000):'work')
          const gate=g,may=()=>granted&&gate===g
          try{
            const out=runner.submit(rid,text,session,may)
            subs.push({rid,text,session,id:out.id})
          }catch{
            if(reader.getByRequest(scope,rid))fail('R9-受理失败却留下记录',rid)
          }
          break
        }
        case 'replay':{
          const s=pick(subs,a);if(!s)break
          try{
            const out=runner.submit(s.rid,s.text,s.session,()=>granted)
            if(out.id!==s.id)fail('R1-重提换了号',s.rid)
          }catch(e){fail('R1-同号重提被拒',`${s.rid} ${(e as Error).message}`)}
          break
        }
        case 'conflict':{
          const s=pick(subs,a);if(!s)break
          const before=reader.getByRequest(scope,s.rid)
          let threw=false
          try{runner.submit(s.rid,s.text+'改',s.session)}catch{threw=true}
          if(!threw)fail('R1-同号异参被受理',s.rid)
          const after=reader.getByRequest(scope,s.rid)
          if(before&&after&&before.updatedAt!==after.updatedAt)fail('R1-同号异参写了记录',s.rid)
          break
        }
        case 'cancel':{const s=pick(subs,a);if(s)try{runner.cancel(s.id)}catch{/* 忙或已无 */}break}
        case 'batch':{
          const ids=[pick(subs,a),pick(subs,b),pick(subs,c)].filter(Boolean).map(s=>s!.id)
          try{runner.withoutBusyWait(()=>ids.map(id=>{try{return runner.cancel(id)}catch{return undefined}}))}catch{/* busy */}
          break
        }
        case 'withdraw':runner.withdrawUnsent();break
        case 'revoke':granted=false;runner.interrupt('PAIR_REVOKED');break
        case 'regrant':granted=true;break
        case 'lockOn':if(!competitor){competitor=new DatabaseSync(file);competitor.exec('BEGIN IMMEDIATE')}break
        case 'lockOff':if(competitor){competitor.exec('COMMIT');competitor.close();competitor=undefined}break
        case 'restart':{
          await runner.stop()
          store.close()
          const before=snapshot()
          if(competitor){competitor.exec('COMMIT');competitor.close();competitor=undefined}
          g++;granted=true
          store=new JobStore(file,{busyTimeoutMs:1})
          const reopened=snapshot()
          for(const [id,j] of before){
            const r=reopened.get(id)
            if(!r||r.state!==j.state||r.lastSeq!==j.lastSeq)fail('R7-重启前后不一致',j.requestId)
          }
          runner=new Runner(store,scope,backend(g),{...CFG,simulation:false})
          runner.recover()
          for(const [id,j] of before){
            const r=reader.get(scope,id)!
            if(['completed','failed','cancelled','uncertain'].includes(j.state)){
              if(r.state!==j.state)fail('R7-恢复改了终态',j.requestId)
            }else if(j.state==='queued'&&!(r.state==='cancelled'&&r.error==='NOT_SENT'))fail('R2-恢复误判',`${j.requestId} queued→${r.state}`)
            else if(j.state!=='queued'&&r.state!=='uncertain')fail('R2-恢复误判',`${j.requestId} ${j.state}→${r.state}`)
          }
          break
        }
        case 'acq':{
          const x=pick(acqs.filter(q=>q.open),a);if(!x)break
          x.open=false
          const mode=b%10
          if(mode===0)x.reject(Error('ACQUIRE_FAILED'))
          else if(mode===1&&x.session)x.resolve(x.session+'x')
          else x.resolve(x.session??pick([...SESSIONS,`u${++fresh}`],c)!)
          break
        }
        case 'turn':{
          const t=pick(turns.filter(q=>q.open),a);if(!t)break
          t.open=false
          switch(b%8){
            case 0:t.resolve({stopReason:'end_turn',text:`答复 ${t.rid}`});break
            case 1:t.resolve({stopReason:'end_turn',text:''});break
            case 2:t.resolve({stopReason:'error',text:'',code:'route-changed'});break
            case 3:t.reject(Error('boom'));break
            case 4:t.resolve({stopReason:'cancelled',text:''});break
            case 5:t.resolve({stopReason:'cancel_unconfirmed',text:''});break
            case 6:t.resolve({stopReason:'end_turn',text:`答复 ${t.rid}`});t.emit('text',{chars:3});t.resolve({stopReason:'error',text:''});break
            case 7:t.resolve({stopReason:'refusal',text:''});break
          }
          break
        }
        case 'honor':for(const t of turns)if(t.open&&t.signal.aborted&&a%2){t.open=false;t.resolve({stopReason:'cancelled',text:''})}break
        case 'emit':{const t=pick(turns.filter(q=>q.open),a);if(t)t.emit(b%2?'text':'progress',{chars:b%50});break}
        case 'time':await vi.advanceTimersByTimeAsync([10,300,CFG.cancelMs+1,CFG.timeoutMs+1][b%4]!);break
        case 'clockBack':vi.setSystemTime(Date.now()-3_600_000);break
        case 'ack':{
          const u=reader.list(scope,500).filter(j=>j.state==='uncertain'&&j.sessionId)
          const j=pick(u,a);if(!j)break
          try{runner.acknowledge(j.id);ackCount.set(j.sessionId!,(ackCount.get(j.sessionId!)??0)+1)}catch{/* 未就绪或已核实 */}
          break
        }
      }
      await flush()
      check()
    }
    if(broken)return broken
    step=steps.length
    // Drain: the writer leaves, every acquisition and turn ends; every job must reach a terminal state.
    if(competitor){competitor.exec('COMMIT');competitor.close();competitor=undefined}
    granted=true
    for(let round=0;round<12;round++){
      for(const x of acqs)if(x.open){x.open=false;x.resolve(x.session??`u${++fresh}`)}
      for(const t of turns)if(t.open){t.open=false;t.resolve({stopReason:'end_turn',text:`答复 ${t.rid}`})}
      await vi.advanceTimersByTimeAsync(CFG.timeoutMs+CFG.cancelMs+2000)
      await flush()
      check()
    }
    for(const j of reader.list(scope,500)){
      if(['queued','running','cancelling'].includes(j.state))fail('Rule6-任务卡住',`${j.requestId} ${j.state}`)
      const key=`${j.state}/${j.error??''}`;stats[key]=(stats[key]??0)+1
    }
    stats.runs=(stats.runs??0)+[...runs.values()].reduce((x,y)=>x+y,0);stats.restarts=(stats.restarts??0)+g
    for(const [key,rids] of order){
      const session=key.slice(key.indexOf(':')+1)
      const named=subs.filter(s=>s.session===session).map(s=>s.rid).filter(r=>rids.includes(r))
      const ran=rids.filter(r=>named.includes(r))
      if(ran.join()!==named.join())fail('R5-同会话乱序',`${key} ${ran.join()} vs ${named.join()}`)
    }
    return broken
  }finally{
    try{await runner.stop()}catch{/* */}
    try{store.close()}catch{/* */}
    try{reader.close()}catch{/* */}
    try{competitor?.exec('COMMIT');competitor?.close()}catch{/* */}
    vi.useRealTimers()
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20})
  }
}

/** Delta debugging over steps: keeps the same invariant code failing while deleting chunks. */
export async function shrink(steps:Op[],code:string):Promise<Op[]>{
  let cur=steps
  for(let size=Math.max(1,Math.floor(cur.length/2));size>=1;size=Math.floor(size/2)){
    for(let i=0;i<cur.length;){
      const next=[...cur.slice(0,i),...cur.slice(i+size)]
      const out=await play(next)
      if(out&&out.startsWith(code))cur=next
      else i+=size
    }
  }
  return cur
}
