/**
 * R6 · H02 定向复现：已确认未发送的任务，在写锁与宿主重启之间被恢复成「待核实」，并让会话暂停。
 * 真实 Runner、真实 SQLite 文件、真实的第二条连接持有写锁；授权在 running 落盘后失效（如配对到期）。
 */
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {afterEach,expect,it,vi} from 'vitest'
import {Runner,type Backend} from '../../../../src/runner.ts'
import {JobStore} from '../../../../src/store.ts'

const cleanup:Array<()=>unknown>=[]
afterEach(async()=>{vi.restoreAllMocks();for(const f of cleanup.splice(0).reverse())try{await f()}catch{/* */}})
const settle=async(n=8)=>{for(let i=0;i<n;i++)await new Promise<void>(r=>setImmediate(r))}

it('a job denied inside start() rolls back and stays NOT_SENT across busy shutdown, while post-commit denial still blocks send',async()=>{
  // Part A: grant lapses inside db.start()'s pre-commit guard (Call 3). start() rolls back so the row stays
  // queued on disk; even if another writer immediately holds the journal through shutdown, recovery is NOT_SENT.
  {
    const dir=mkdtempSync(join(tmpdir(),'hb-h02r-tx-')),file=join(dir,'jobs.sqlite')
    cleanup.push(()=>rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20}))
    let runs=0
    const backend:Backend={async acquire(s){return s!},async run(){runs++;return {stopReason:'end_turn',text:'x'}},async release(){}}
    const store=new JobStore(file,{busyTimeoutMs:1})
    const startSpy=vi.spyOn(store,'start')
    const runner=new Runner(store,'h02r',backend,{maxActive:1,simulation:false})
    const other=new DatabaseSync(file)
    cleanup.push(()=>other.close())
    let checks=0
    const job=runner.submit('r1','work','S',()=>{
      // Call 1: before acquire; Call 2: pre-start loop; Call 3: inside start() tx before COMMIT.
      return ++checks<3
    })
    await settle()
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(startSpy.mock.results[0]?.value).toBe(false)
    expect(runs).toBe(0)
    expect(checks).toBe(3)
    other.exec('BEGIN IMMEDIATE')
    await runner.stop()
    store.close()
    other.exec('COMMIT')
    const next=new JobStore(file,{busyTimeoutMs:1})
    cleanup.push(()=>next.close())
    const again=new Runner(next,'h02r',backend,{maxActive:1,simulation:false})
    cleanup.push(()=>again.stop())
    again.recover()
    const j=next.get('h02r',job.id)!
    expect({state:j.state,error:j.error,paused:next.pendingReview('h02r','S')})
      .toEqual({state:'cancelled',error:'NOT_SENT',paused:undefined})
  }

  // Part B: truly reaches after db.start() COMMIT (Call 4). The post-commit denied() check still blocks
  // backend.run() (revocation beats dispatch): when writable it records cancelled/NOT_SENT; when a lock
  // coincides with shutdown right after commit, recovery conservatively yields uncertain/PREVIOUS_OWNER_LOST.
  for(const lockOnDeny of [false,true] as const){
    const dir=mkdtempSync(join(tmpdir(),`hb-h02r-post-${lockOnDeny}-`)),file=join(dir,'jobs.sqlite')
    cleanup.push(()=>rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20}))
    let runs=0
    const backend:Backend={async acquire(s){return s!},async run(){runs++;return {stopReason:'end_turn',text:'x'}},async release(){}}
    const store=new JobStore(file,{busyTimeoutMs:1})
    const startSpy=vi.spyOn(store,'start')
    const runner=new Runner(store,'h02r',backend,{maxActive:1,simulation:false})
    const other=new DatabaseSync(file)
    cleanup.push(()=>other.close())
    let checks=0
    let stateAtCall4:string|undefined
    const job=runner.submit('r2','work','S',()=>{
      if(++checks<4)return true
      stateAtCall4=store.get('h02r',job.id)?.state
      if(lockOnDeny)other.exec('BEGIN IMMEDIATE')
      return false
    })
    await settle()
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(startSpy.mock.results[0]?.value).toBe(true)
    expect(stateAtCall4).toBe('running')
    expect(runs).toBe(0)
    expect(checks).toBe(4)
    await runner.stop()
    store.close()
    if(other.isTransaction)other.exec('COMMIT')
    const next=new JobStore(file,{busyTimeoutMs:1})
    cleanup.push(()=>next.close())
    const again=new Runner(next,'h02r',backend,{maxActive:1,simulation:false})
    cleanup.push(()=>again.stop())
    again.recover()
    const j=next.get('h02r',job.id)!
    if(!lockOnDeny){
      expect({state:j.state,error:j.error,paused:next.pendingReview('h02r','S')})
        .toEqual({state:'cancelled',error:'NOT_SENT',paused:undefined})
    }else{
      expect({state:j.state,error:j.error,paused:next.pendingReview('h02r','S')})
        .toEqual({state:'uncertain',error:'PREVIOUS_OWNER_LOST',paused:job.id})
    }
  }
})

it('turns that never return after an unconfirmed cancel must not block every other session',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hb-h02r-')),file=join(dir,'jobs.sqlite')
  cleanup.push(()=>rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20}))
  const ran:string[]=[]
  // The first two turns ignore abort and never settle; the third would finish at once.
  const backend:Backend={async acquire(s){return s!},
    run(s){ran.push(s);return s==='C'?Promise.resolve({stopReason:'end_turn',text:'ok'}):new Promise(()=>{})},async release(){}}
  const store=new JobStore(file)
  const runner=new Runner(store,'h02r',backend,{maxActive:2,cancelMs:20,simulation:false,releaseSlotOnUnconfirmed:true}) // as desktop.ts sets it for the real subscription
  cleanup.push(()=>store.close(),()=>runner.stop())
  const a=runner.submit('a','x','A'),b=runner.submit('b','x','B'),c=runner.submit('c','x','C')
  await settle()
  runner.cancel(a.id);runner.cancel(b.id)
  await new Promise(r=>setTimeout(r,80));await settle()
  expect([runner.status(a.id).state,runner.status(b.id).state]).toEqual(['uncertain','uncertain'])
  // H02-D5: A and B are already paused for review, yet their dead turns keep both slots: C never starts.
  expect({ran,c:runner.status(c.id).state}).toEqual({ran:['A','B','C'],c:'completed'})
})
