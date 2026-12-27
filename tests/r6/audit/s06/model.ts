/**
 * S06 · 0.2.19 多会话随机交错模型（扩展 h02/model.ts 的框架）。真实 Runner（带 CONTRACT §2 的 workers 槽位）+ 真实 SQLite 账本文件 +
 * 逐步放行的假后端：acquire(undefined) 新建工作会话 w<n>（可失败 = WORKER_UNAVAILABLE），acquire(id) 原样返回。
 * 一个账本范围 live:M 里有主会话 M 和若干工作会话；步骤只带随机数，删掉任意几步其余仍可重放，失败时逐段缩短。
 *
 * 不变量（失败码 = 前缀）：
 *  R1 同一请求号最多真正发出一次（跨重启）            R2 发出过的不许记成没发出（NOT_SENT 等）
 *  R3 没发出的不许是 completed                        R5 同一会话不并发、按提交顺序
 *  R6 收尾后没有卡住的任务                            R7 终态不被改；重启前后一致
 *  R8 事件序号连续
 *  W1 工作会话任务出队那一刻：已出队的工作会话任务（含它，出队即算在跑）不超过那一刻的槽位。
 *     出队后上限再变小，已出队的允许跑完（裁定 2），所以只按「出队那一刻的上限」判断。
 *  W2 主会话空闲、无待核实时，主会话任务不被工作会话排队挡住
 *  W3 结果、事件只出现在自己名下                      W4 关掉开关 / 撤权后不再新建、不再派工作会话任务
 *  W5 同号同文本无论交到主会话、new 还是它跑过的工作会话，都拿回同一个回执；同号异文本被拒且不改账本
 *  W6 关掉并行（或上限设 0）后，没发出的工作会话任务立即记 cancelled/NOT_SENT（裁定 3）；在跑的不动
 *  W7 关掉并行只管工作会话：主会话的任务不因此被撤
 * 槽位为 0 只出现在关掉并行时（裁定 1、3：开着时保底 1 个），所以 slots 步骤只取 1–4。
 */
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {vi} from 'vitest'
import type {Backend} from '../../../../src/runner.ts'
import type {Job} from '../../../../src/store.ts'
import * as runnerModule from '../../../../src/runner.ts'
import * as storeModule from '../../../../src/store.ts'

// S06_SRC 可指向另一份 src（如 contract
const SRC=process.env.S06_SRC
const {Runner}=SRC?await import(/* @vite-ignore */ `${SRC}/runner.ts`) as typeof runnerModule:runnerModule
const {JobStore}=SRC?await import(/* @vite-ignore */ `${SRC}/store.ts`) as typeof storeModule:storeModule
type JobStore=InstanceType<typeof JobStore>
type Runner=InstanceType<typeof Runner>

export const KINDS=['main','new','new','new','worker','worker','replay','replay','conflict','cancel','withdraw','off','on','slots','slots',
  'revoke','regrant','restart','lockOn','lockOff','acq','acq','acq','acq','acq','turn','turn','turn','turn','turn','turn','emit','time','time','ack','ack','owner'] as const
export type Op={k:typeof KINDS[number];a:number;b:number;c:number}
export const stats:Record<string,number>={}

export function rng(seed:number){
  let s=seed>>>0
  return ()=>{s=s+0x6d2b79f5|0;let t=Math.imul(s^s>>>15,1|s);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296}
}
export function ops(seed:number,n:number):Op[]{
  const r=rng(seed),int=()=>Math.floor(r()*1e9)
  return Array.from({length:n},()=>({k:KINDS[Math.floor(r()*KINDS.length)]!,a:int(),b:int(),c:int()}))
}

const M='M'
const PRE_SEND=new Set(['NOT_SENT','QUEUE_FULL','SESSION_MUST_RECONCILE','SESSION_MISMATCH','SESSION_BUSY','WORKER_UNAVAILABLE','PARALLEL_OFF'])
// 与 desktop.ts 一致：记住本机时 maxActive = 1 + PARALLEL_MAX，主会话 maxQueued 1。
const CFG={maxActive:9,maxQueued:1,timeoutMs:5000,cancelMs:1000}
const WORKER_QUEUE=16
type Acq={g:number;rid:string;session?:string;resolve:(s:string)=>void;reject:(e:Error)=>void;open:boolean}
type Turn={g:number;rid:string;session:string;signal:AbortSignal;emit:Parameters<Backend['run']>[3];
  resolve:(v:{stopReason:string;text:string;code?:string})=>void;reject:(e:Error)=>void;open:boolean}
type Sub={rid:string;text:string;target:'main'|'new'|string;id:string;code:number}

async function flush(){
  for(let i=0;i<4;i++){
    await vi.advanceTimersByTimeAsync(0)
    for(let k=0;k<12;k++)await Promise.resolve()
  }
}

export async function play(steps:Op[],trace?:string[]):Promise<string|undefined>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setImmediate','clearImmediate','Date']})
  vi.setSystemTime(new Date('2026-12-16T13:00:00Z'))
  const dir=mkdtempSync(join(tmpdir(),'hb-s06m-')),file=join(dir,'jobs.sqlite'),scope=`live:${M}`
  let store=new JobStore(file,{busyTimeoutMs:1})
  const reader=new JobStore(file,{busyTimeoutMs:1})
  let competitor:DatabaseSync|undefined
  let g=0,granted=true,on=true,slots=4,nextWorker=0,receiptsMayLag=false
  const effective=()=>granted&&on?slots:0
  /** 每步结束时的有效槽位（步号, 值）；W1 对「接着做」的任务按提交以来出现过的最大值放宽一步时差。 */
  const slotsLog:Array<[number,number]>=[[-1,4]]
  const subStep=new Map<string,number>()
  const maxSlotsSince=(from:number)=>{
    let max=0
    for(let i=0;i<slotsLog.length;i++){
      const [at,v]=slotsLog[i]!,next=slotsLog[i+1]?.[0]??Infinity
      if(next>from&&v>max)max=v
      void at
    }
    return max
  }
  const workers:string[]=[],taken=new Set<string>()
  const subs:Sub[]=[],runs=new Map<string,number>(),acqs:Acq[]=[],turns:Turn[]=[]
  const ended=new Map<string,Job>(),seqs=new Map<string,number>(),stale=new Map<string,number>()
  const order=new Map<string,string[]>()
  let broken:string|undefined,step=-1
  const fail=(code:string,detail:string)=>{broken??=`${code} @${step}:${detail}`}
  const ridOf=(text:string)=>text.slice(0,text.indexOf('|'))
  const isWorker=(sid:string)=>sid!==M
  const backend=(gen:number):Backend=>({
    acquire:((session?:string,job?:{text:string})=>new Promise<string>((resolve,reject)=>{
      const rid=job?.text?ridOf(job.text):'?'
      if(gen===g){
        // W1：新建的任务在出队的同步段里就来 acquire；接着做的先读一次待核实再来，按提交以来最大的槽位放宽。
        const counts=(runner as unknown as {workerCounts?:()=>{running:number}}).workerCounts?.()
        if(counts&&session===undefined&&counts.running>effective())fail('W1-出队超过槽位',`${rid} running=${counts.running} slots=${effective()}`)
        if(counts&&session!==undefined&&isWorker(session)){
          const sub=subs.find(x=>x.target===session&&!runs.has(x.rid)&&reader.getByRequest(scope,x.rid)?.state==='queued')
          const bound=sub?maxSlotsSince(subStep.get(sub.rid)??0):effective()
          if(counts.running>bound)fail('W1-出队超过槽位',`${sub?.rid??'?'}@${session} running=${counts.running} slots≤${bound}`)
        }
      }
      if(session!==undefined){resolve(session);return}
      if(gen===g&&!(granted&&on))fail('W4-关掉后仍新建工作会话',rid)
      acqs.push({g:gen,rid,session,resolve,reject,open:true})
    })) as Backend['acquire'],
    busy:()=>false,
    run(sid,text,signal,emit){
      const rid=ridOf(text)
      runs.set(rid,(runs.get(rid)??0)+1)
      if(runs.get(rid)!>1)fail('R1-重复执行',rid)
      if(reader.pendingReview(scope,sid))fail('R4-暂停中仍执行',`${rid}@${sid}`)
      if(gen===g&&isWorker(sid)&&!(granted&&on))fail('W4-关掉后仍派工作会话',`${rid}@${sid}`)
      for(const t of turns)if(t.open&&t.session===sid&&t.g===gen)fail('R5-同会话并发',`${t.rid}+${rid}@${sid}`)
      const sub=subs.find(s=>s.rid===rid)
      if(sub&&sub.target!=='new'&&sub.target!=='main'&&sub.target!==sid)fail('W3-交错到别的会话',`${rid} 指定 ${sub.target} 实发 ${sid}`)
      if(sub&&sub.target==='main'&&sid!==M)fail('W3-交错到别的会话',`${rid} 指定主会话 实发 ${sid}`)
      if(sub&&sub.target==='new'&&(sid===M||subs.some(s=>s.rid!==rid&&runs.has(s.rid)&&s.target==='new'&&reader.getByRequest(scope,s.rid)?.sessionId===sid)))
        fail('W3-new 没有新开会话',`${rid}@${sid}`)
      const key=`${gen}:${sid}`;(order.get(key)??order.set(key,[]).get(key)!).push(rid)
      return new Promise((resolve,reject)=>{turns.push({g:gen,rid,session:sid,signal,emit,resolve,reject,open:true})})
    },
    async release(){},
  })
  const make=(gen:number)=>new Runner(store,scope,backend(gen),{...CFG,simulation:false,session:M,releaseSlotOnUnconfirmed:true,
    workers:{slots:effective,maxQueued:WORKER_QUEUE}} as never)
  let runner=make(g)
  const snapshot=()=>new Map(reader.list(scope,1000).map(j=>[j.id,j]))
  const check=()=>{
    for(const j of reader.list(scope,1000)){
      const prior=ended.get(j.id)
      if(prior){
        for(const k of ['state','result','error','lastSeq','endedAt'] as const)
          if(prior[k]!==j[k])fail('R7-终态被改',`${j.requestId} ${k}:${String(prior[k])}→${String(j[k])}`)
      }else if(['completed','failed','cancelled','uncertain'].includes(j.state))ended.set(j.id,j)
      const ev=reader.events(scope,j.id,0,1000)
      for(let i=1;i<ev.length;i++)if(ev[i]!.seq!==ev[i-1]!.seq+1)fail('R8-事件序号',`${j.requestId}`)
      if(j.lastSeq<(seqs.get(j.id)??0))fail('R8-序号倒退',j.requestId)
      seqs.set(j.id,j.lastSeq)
      const sent=(runs.get(j.requestId)??0)>0
      if(!sent&&j.state==='completed')fail('R3-未发送却完成',j.requestId)
      if(sent&&j.error&&PRE_SEND.has(j.error))fail('R2-已发送却标未发送',`${j.requestId} ${j.state}/${j.error}`)
      const sub=subs.find(s=>s.rid===j.requestId)
      if(!on&&!competitor&&!receiptsMayLag&&sub&&sub.target!=='main'&&j.state==='queued')fail('W6-关掉后没发出的没有立即撤回',j.requestId)
      if(sub&&j.result!==undefined&&j.result.includes('答复 ')&&!j.result.includes(`答复 ${sub.rid}`))fail('W3-结果串了',`${j.requestId}: ${j.result}`)
      if(sub)for(const e of ev){
        const chars=(e.data as {chars?:unknown}|undefined)?.chars
        if(typeof chars==='number'&&chars>=1000&&chars!==sub.code)fail('W3-事件串了',`${j.requestId} 收到 ${chars}≠${sub.code}`)
      }
      // W2：主会话空闲、无待核实、有授权时，主会话任务不该一直排着。
      if(sub?.target==='main'&&j.state==='queued'&&granted&&!competitor){
        const mainBusy=reader.list(scope,1000).some(x=>x.sessionId===M&&(x.state==='running'||x.state==='cancelling'))
          ||turns.some(t=>t.open&&t.g===g&&t.session===M)
        const ahead=subs.some(s=>s.target==='main'&&s.rid!==sub.rid&&subs.indexOf(s)<subs.indexOf(sub)&&reader.getByRequest(scope,s.rid)?.state==='queued')
        if(!mainBusy&&!ahead&&!reader.pendingReview(scope,M)){
          const n=(stale.get(j.id)??0)+1;stale.set(j.id,n)
          if(n>=3)fail('W2-主会话被工作会话挡住',j.requestId)
        }else stale.delete(j.id)
      }
    }
  }
  const pick=<T>(xs:T[],n:number)=>xs.length?xs[n%xs.length]:undefined
  const submit=(target:Sub['target'],a:number,c:number)=>{
    const rid=`r${subs.length}-${a%1000}`
    const text=`${rid}|`+(c%11===0?'长'.repeat(31000):'work')
    const code=1000+subs.length
    const gate=g,mainJob=target==='main'
    const may=()=>granted&&gate===g&&(mainJob||on)
    try{
      const out=runner.submit(rid,text,target==='main'?M:target==='new'?undefined:target,may)
      subs.push({rid,text,target,id:out.id,code});subStep.set(rid,step)
    }catch{
      if(reader.getByRequest(scope,rid))fail('R9-受理失败却留下记录',rid)
    }
  }
  try{
    for(step=0;step<steps.length&&!broken;step++){
      const {k,a,b,c}=steps[step]!
      trace?.push(`${step} ${k} ${a%97} ${b%97}`)
      switch(k){
        case 'main':submit('main',a,c);break
        case 'new':if(on&&granted)submit('new',a,c);break
        case 'worker':{
          const w=pick(workers.filter(x=>!taken.has(x)),b);if(w&&on&&granted)submit(w,a,c)
          break
        }
        case 'replay':{
          const s=pick(subs,a);if(!s)break
          const ran=reader.getByRequest(scope,s.rid)?.sessionId
          const target=[undefined,M,ran][b%3]??M
          try{
            const out=runner.submit(s.rid,s.text,target,()=>granted)
            if(out.id!==s.id)fail('W5-重提换了号',s.rid)
          }catch(e){fail('W5-同号同文本被拒',`${s.rid}→${String(target)} ${(e as Error).message}`)}
          break
        }
        case 'conflict':{
          const s=pick(subs,a);if(!s)break
          const before=reader.getByRequest(scope,s.rid)
          let threw=false
          try{runner.submit(s.rid,s.text+'改',[undefined,M][b%2])}catch{threw=true}
          if(!threw)fail('W5-同号异文本被受理',s.rid)
          const after=reader.getByRequest(scope,s.rid)
          if(before&&after&&before.updatedAt!==after.updatedAt)fail('W5-同号异文本写了记录',s.rid)
          break
        }
        case 'cancel':{const s=pick(subs,a);if(s)try{runner.cancel(s.id)}catch{/* 忙或已无 */}break}
        case 'withdraw':runner.withdrawUnsent();break
        case 'off':{
          const before=new Map(reader.list(scope,1000).filter(j=>subs.find(x=>x.rid===j.requestId)?.target==='main'&&!['completed','failed','cancelled','uncertain'].includes(j.state)).map(j=>[j.id,j.requestId]))
          on=false
          ;(runner.withdrawUnsent as (only?:(s:string|undefined)=>boolean)=>void)(s=>s===undefined||s!==M)
          await flush()
          for(const [id,rid] of before){const j=reader.get(scope,id);if(j?.state==='cancelled'&&j.error==='NOT_SENT')fail('W7-关开关撤了主会话的任务',rid)}
          break
        }
        case 'on':on=true;break
        // 上限 0 = 关掉开关（CONTRACT 补充 1），由 off 覆盖；开着时生效上限保底 1（裁定 1）。
        case 'slots':slots=1+b%4;break
        case 'revoke':granted=false;runner.interrupt('PAIR_REVOKED');break
        case 'regrant':granted=true;break
        case 'owner':{
          // 用户在某个工作会话里说话：那一笔以 OWNER_JOINED 结束，此后不再往里交。
          const t=pick(turns.filter(q=>q.open&&q.g===g&&isWorker(q.session)),a);if(!t)break
          t.open=false;taken.add(t.session)
          t.resolve({stopReason:'error',text:'',code:'owner-joined'})
          break
        }
        // 账本被占过：撤回等回执要等重试定时器（25 ms 起、最多 1 s）补写，在时间走过 1 s 之前不按「立即」判。
        case 'lockOn':if(!competitor){competitor=new DatabaseSync(file);competitor.exec('BEGIN IMMEDIATE');receiptsMayLag=true}break
        case 'lockOff':if(competitor){competitor.exec('COMMIT');competitor.close();competitor=undefined}break
        case 'restart':{
          await runner.stop()
          store.close()
          const before=snapshot()
          if(competitor){competitor.exec('COMMIT');competitor.close();competitor=undefined}
          g++;granted=true
          store=new JobStore(file,{busyTimeoutMs:1})
          runner=make(g)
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
          if(b%7===0)x.reject(Object.assign(Error('WORKER_UNAVAILABLE'),{code:'WORKER_UNAVAILABLE'}))
          else{const w=`w${++nextWorker}`;workers.push(w);x.resolve(w)}
          break
        }
        case 'turn':{
          const t=pick(turns.filter(q=>q.open),a);if(!t)break
          t.open=false
          switch(b%7){
            case 0:case 1:t.resolve({stopReason:'end_turn',text:`答复 ${t.rid}`});break
            case 2:t.resolve({stopReason:'error',text:'',code:'route-changed'});break
            case 3:t.reject(Error('boom'));break
            case 4:t.resolve({stopReason:'cancelled',text:''});break
            case 5:t.resolve({stopReason:'cancel_unconfirmed',text:''});break
            case 6:t.resolve({stopReason:'refusal',text:''});break
          }
          break
        }
        case 'emit':{
          const t=pick(turns.filter(q=>q.open),a);if(!t)break
          const sub=subs.find(s=>s.rid===t.rid)
          t.emit('text',{chars:sub?.code??999})
          break
        }
        case 'time':{
          const ms=[10,300,CFG.cancelMs+1,CFG.timeoutMs+1][b%4]!
          await vi.advanceTimersByTimeAsync(ms)
          if(!competitor&&ms>1000)receiptsMayLag=false
          break
        }
        case 'ack':{
          const u=reader.list(scope,1000).filter(j=>j.state==='uncertain'&&j.sessionId)
          const j=pick(u,a);if(!j)break
          try{runner.acknowledge(j.id)}catch{/* 未就绪或已核实 */}
          break
        }
      }
      if(effective()!==slotsLog.at(-1)![1])slotsLog.push([step,effective()])
      await flush()
      check()
    }
    if(broken)return broken
    step=steps.length
    if(competitor){competitor.exec('COMMIT');competitor.close();competitor=undefined}
    granted=true;on=true;slots=Math.max(slots,1)
    if(effective()!==slotsLog.at(-1)![1])slotsLog.push([steps.length,effective()])
    for(let round=0;round<16;round++){
      for(const x of acqs)if(x.open){x.open=false;const w=`w${++nextWorker}`;workers.push(w);x.resolve(w)}
      for(const t of turns)if(t.open){t.open=false;t.resolve({stopReason:'end_turn',text:`答复 ${t.rid}`})}
      await vi.advanceTimersByTimeAsync(CFG.timeoutMs+CFG.cancelMs+2000)
      await flush()
      check()
    }
    for(const j of reader.list(scope,1000)){
      if(['queued','running','cancelling'].includes(j.state))fail('R6-任务卡住',`${j.requestId} ${j.state}`)
      const key=`${j.state}/${j.error??''}`;stats[key]=(stats[key]??0)+1
    }
    stats.runs=(stats.runs??0)+[...runs.values()].reduce((x,y)=>x+y,0)
    stats.workers=(stats.workers??0)+nextWorker
    stats.restarts=(stats.restarts??0)+g
    for(const [key,rids] of order){
      const session=key.slice(key.indexOf(':')+1)
      const named=subs.filter(s=>s.target===session||(session===M&&s.target==='main')).map(s=>s.rid).filter(r=>rids.includes(r))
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
