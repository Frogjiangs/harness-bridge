/**
 * 第 11 轮评审（授权席、调度席 T2）查出的三条，P01 的修复用例：
 * A. 工作会话的权限只降不升：比主会话严不发（用户调的 → OWNER_JOINED；桥设的 → WORKER_UNAVAILABLE；
 *    重启后不知道 → 当用户调的），比主会话宽先降再发，不认识的值不发；主会话调低时跟着降，降不动的停。
 * B. 排着队时用户在那个工作会话里说了话：放出名额后不发，记 cancelled + OWNER_JOINED。
 * C. 停下没得到确认的工作会话一轮，继续占名额，面板标「正在停」；上限 1 不会同时开 2 轮。
 */
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Runner,type Backend} from '../../../../src/runner.ts'
import {JobStore} from '../../../../src/store.ts'
import {Workers,type WorkerHost} from '../../../../src/workers.ts'

const cleanups:Array<()=>unknown>=[]
afterEach(async()=>{while(cleanups.length)await cleanups.pop()?.()})

function journal(){
  const dir=mkdtempSync(join(tmpdir(),'p01-r11-'))
  const db=new JobStore(join(dir,'jobs.sqlite'))
  cleanups.push(()=>{db.close();rmSync(dir,{recursive:true,force:true,maxRetries:3})})
  return db
}
const agent={inspect:(_id:string)=>({available:true,busy:false,provider:'smart-flash-live',model:'flash-1214'})} as never

/** A DSH stand-in: modes and user-message counts per session; setMode can be made to fail. */
function dsh(main='M',mainMode='workspace-write'){
  const modes=new Map<string,string>([[main,mainMode]])
  const said=new Map<string,number|undefined>()
  const knobs={setModeFails:false,n:0}
  const host:WorkerHost={
    async create(){const id=`t3-test-${++knobs.n}`;modes.set(id,'workspace-write');return id},
    modeOf:id=>modes.get(id),
    cwdOf:()=>'/work',
    setMode(id,mode){if(knobs.setModeFails)throw Error('MODE_UNSETTABLE');modes.set(id,mode)},
    live:()=>true,
    async userMessages(id){return said.has(id)?said.get(id):0},
  }
  return {host,modes,said,knobs}
}

describe('A · 工作会话的权限只降不升',()=>{
  it('用户把工作会话调成只读：接着派不再调回可写，回 OWNER_JOINED 并记为接手',async()=>{
    const d=dsh()
    const w=new Workers({db:journal(),scope:'live:M',main:'M',host:d.host,agent})
    const id=await w.open('任务')
    d.modes.set(id,'read-only')
    await expect(w.prepare(id,1)).rejects.toThrow('OWNER_JOINED')
    expect(d.modes.get(id)).toBe('read-only')
    expect(w.state(id)).toBe('owner')
  })
  it('桥设的只读、后来主会话调高：不发，回 WORKER_UNAVAILABLE，不记接手；重启后仍认得是桥设的（0.2.25 落盘），旧账本没记的才当用户调的',async()=>{
    const db=journal()
    const d=dsh('M','read-only')
    const w=new Workers({db,scope:'live:M',main:'M',host:d.host,agent})
    const id=await w.open('任务')
    expect(d.modes.get(id)).toBe('read-only')
    d.modes.set('M','workspace-write')
    await expect(w.prepare(id,1)).rejects.toThrow('WORKER_UNAVAILABLE')
    expect(d.modes.get(id)).toBe('read-only')
    expect(w.state(id)).toBe('active')
    const again=new Workers({db,scope:'live:M',main:'M',host:d.host,agent})
    await expect(again.prepare(id,1)).rejects.toThrow('WORKER_UNAVAILABLE')
    expect(again.state(id)).toBe('active')
    expect(d.modes.get(id)).toBe('read-only')
    // A row an older bridge journaled (no mode recorded): narrower than the owner's session and nobody can say the
    // bridge set it, so it is the owner's.
    db.addWorker('live:M','t3-legacy',Date.now())
    d.modes.set('t3-legacy','read-only')
    await expect(new Workers({db,scope:'live:M',main:'M',host:d.host,agent}).prepare('t3-legacy',1)).rejects.toThrow('OWNER_JOINED')
  })
  it('比主会话宽：主会话收窄时先降到主会话的权限再发，降不了就不发；真人放宽工作会话直接 OWNER_JOINED 且不覆盖',async()=>{
    const d=dsh()
    const w=new Workers({db:journal(),scope:'live:M',main:'M',host:d.host,agent})
    const id=await w.open('任务')
    const id2=await w.open('任务二')
    d.modes.set('M','read-only')
    await w.prepare(id,1)
    expect(d.modes.get(id)).toBe('read-only')
    // 主会话收窄但 setMode 失败 -> WORKER_UNAVAILABLE
    d.knobs.setModeFails=true
    await expect(w.prepare(id2,1)).rejects.toThrow('WORKER_UNAVAILABLE')
    // 真人将工作会话从 read-only 放宽到 danger-full-access -> OWNER_JOINED，不覆写
    d.knobs.setModeFails=false
    d.modes.set(id,'danger-full-access')
    await expect(w.prepare(id,1)).rejects.toThrow('OWNER_JOINED')
    expect(d.modes.get(id)).toBe('danger-full-access')
  })
  it('不认识的权限值、读不到会话记录：都不发',async()=>{
    const d=dsh()
    const w=new Workers({db:journal(),scope:'live:M',main:'M',host:d.host,agent})
    const id=await w.open('任务')
    d.modes.set(id,'custom-mode')
    await expect(w.prepare(id,1)).rejects.toThrow('WORKER_UNAVAILABLE')
    expect(w.notWider(id)).toBe(false)
    d.modes.set(id,'workspace-write')
    d.said.set(id,undefined)
    await expect(w.prepare(id,1)).rejects.toThrow('WORKER_UNAVAILABLE')
  })
  it('发出前复查按「不宽于主会话」：更严的可以，更宽的不行',async()=>{
    const d=dsh()
    const w=new Workers({db:journal(),scope:'live:M',main:'M',host:d.host,agent})
    const id=await w.open('任务')
    d.modes.set(id,'read-only')
    expect(w.notWider(id)).toBe(true)
    d.modes.set(id,'danger-full-access')
    expect(w.notWider(id)).toBe(false)
  })
  it('主会话调低：工作会话马上跟着降；降不动的报出来（宿主会停掉它在跑的那一轮）；主会话调高不跟着升',async()=>{
    const d=dsh()
    const w=new Workers({db:journal(),scope:'live:M',main:'M',host:d.host,agent})
    const a=await w.open('任务一'),b=await w.open('任务二')
    d.modes.set('M','read-only')
    expect(await w.narrow()).toEqual([])
    expect([d.modes.get(a),d.modes.get(b)]).toEqual(['read-only','read-only'])
    d.modes.set('M','workspace-write')
    expect(await w.narrow()).toEqual([])
    expect([d.modes.get(a),d.modes.get(b)]).toEqual(['read-only','read-only'])
    d.modes.set(a,'workspace-write');d.modes.set('M','read-only');d.knobs.setModeFails=true
    expect(await w.narrow()).toEqual([a])
  })
})

describe('B · 排队时用户接手：最后一刻再查，不发',()=>{
  it('preflight 回 OWNER_JOINED：记 cancelled + OWNER_JOINED，backend.run 从未调用',async()=>{
    const db=journal()
    let runs=0,owner=false
    const backend:Backend={
      acquire:async s=>s!,
      preflight:async()=>owner?'OWNER_JOINED':undefined,
      run:async()=>{runs++;return {stopReason:'end_turn',text:'好了'}},
    }
    const r=new Runner(db,'live:M',backend,{maxActive:2,simulation:false,session:'M',workers:{slots:()=>1,maxQueued:16}})
    cleanups.push(()=>r.stop())
    owner=true
    const job=r.submit('b-1','接着做','t3-w1')
    await vi.waitFor(()=>expect(r.status(job.id).state).toBe('cancelled'))
    expect(r.status(job.id).error).toBe('OWNER_JOINED')
    expect(runs).toBe(0)
  })
})

describe('C · 没确认停下的一轮继续占名额',()=>{
  it('上限 1：第一轮取消后迟迟不停，第二轮一直排着、标为正在停；那一轮真正结束后第二轮才开始',async()=>{
    const db=journal()
    let release:(()=>void)|undefined
    const started:string[]=[]
    const backend:Backend={
      acquire:async s=>s??`t3-new-${started.length+1}`,
      run:async(s)=>{
        started.push(s)
        // The first turn ignores the abort until released: its stop is never confirmed in time.
        if(started.length===1)await new Promise<void>(r=>{release=r})
        return {stopReason:'end_turn',text:'好了'}
      },
    }
    const r=new Runner(db,'live:M',backend,{maxActive:9,simulation:false,session:'M',cancelMs:50,
      releaseSlotOnUnconfirmed:true,workers:{slots:()=>1,maxQueued:16}})
    cleanups.push(()=>{release?.();return r.stop()})
    const first=r.submit('c-1','第一轮','t3-w1')
    await vi.waitFor(()=>expect(started).toHaveLength(1))
    r.cancel(first.id)
    await vi.waitFor(()=>expect(r.workerCounts().stopping).toBe(1))
    expect(r.stoppingJobs().has(first.id)).toBe(true)
    const second=r.submit('c-2','第二轮',undefined)
    await new Promise(res=>setTimeout(res,200))
    expect(started).toHaveLength(1)
    expect(r.status(second.id).state).toBe('queued')
    expect(r.workerCounts()).toMatchObject({running:1,queued:1,stopping:1})
    release!()
    await vi.waitFor(()=>expect(started).toHaveLength(2))
    expect(r.workerCounts().stopping).toBe(0)
  })
})
