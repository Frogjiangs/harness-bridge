import type {Context} from '@deepseek-ai/cordis'
import {expect,it,vi} from 'vitest'
import {createDesktopHost} from '../../../src/desktop.ts'
import type {ListenLocalOptions} from '../../../src/local-link.ts'
import {JobStore} from '../../../src/store.ts'

const main='s-main',worker='t3-worker',scope='live:'+main

// 设备授权和连接留在内存里，两个面板都走宿主的 control 入口。
vi.mock('../../../src/desktop-remote.ts',()=>({registerRemote:()=>{}}))
vi.mock('../../../src/device-maintenance.ts',()=>({buildRememberedT3Config:()=>({snippet:''})}))
vi.mock('../../../src/remembered-device.ts',async importOriginal=>{
  const real=await importOriginal<typeof import('../../../src/remembered-device.ts')>()
  return {...real,loadDevice:()=>real.createDeviceRecord(main,true),stillEnrolled:()=>true,deviceStateTag:()=>'fixture'}
})

it.each([main,worker])('从 %s 面板确认停止只看工作会话是否忙，拒绝和确认都不重发',async panel=>{
  const db=new JobStore(':memory:')
  db.addWorker(scope,worker,Date.now())
  const {id}=db.create(scope,'interrupted','original').job
  db.transition(scope,id,['queued'],'running',{sessionId:worker})
  db.transition(scope,id,['running'],'uncertain',{error:'PREVIOUS_OWNER_LOST'})

  let busy=worker
  const run=vi.fn(async()=>{throw Error('NO_SEND_EXPECTED')})
  const ctx={
    get:(name:string)=>name==='connection'?{allowsRemoteAuthorities:false}:undefined,
    sessions:{get:()=>undefined},on:()=>()=>{},effect:()=>{},logger:{warn:()=>{}},
  } as unknown as Context
  let link!:ListenLocalOptions
  const desktop=createDesktopHost(ctx,{
    live:true,scope:'live:',route:async()=>({}),snapshot:async()=>undefined,
    agent:{run,inspect:session=>({
      available:session!==busy,busy:session===busy,provider:'smart-flash-live',model:'flash-1214',
      ...(session===busy?{reason:'busy'}:{}),
    })},
  },db,Date.now,':memory:',{
    listenDevice:async options=>{link=options;return {disconnect(){},async close(){}}},
  })
  try{
    await desktop.restored
    expect(await link.onPair({id:'peer',code:''})).toBe(true)
    const read=(session:string)=>desktop.control(session,{kind:'read'})
    const confirm=()=>desktop.control(panel,{kind:'reconcile',id})
    const original={id,sessionId:worker,state:'uncertain',worker:true}
    expect(await read(main)).toMatchObject({busy:false,jobs:[{...original,needsReview:true}]})
    expect(await read(worker)).toMatchObject({busy:true,workerOf:{mainSessionId:main,pendingReviewJobId:id}})

    await expect(confirm()).rejects.toThrow(/^SESSION_BUSY$/)
    expect(db.pendingReview(scope,worker)).toBe(id)
    await expect(link.handle('peer',{kind:'submit',sessionId:worker,requestId:'next',text:'接着做'}))
      .rejects.toMatchObject({message:'SESSION_MUST_RECONCILE',jobId:id})
    expect(db.countJobs(scope)).toBe(1)
    expect(run).not.toHaveBeenCalled()

    busy=main
    expect((await read(main)).busy).toBe(true)
    expect(await read(worker)).toMatchObject({busy:false,workerOf:{pendingReviewJobId:id}})
    await confirm()
    expect((await read(main)).jobs).toMatchObject([{...original,needsReview:false,reviewed:true}])
    expect((await read(worker)).workerOf).not.toHaveProperty('pendingReviewJobId')
    expect(db.countJobs(scope)).toBe(1)
    expect(run).not.toHaveBeenCalled()
  }finally{
    await desktop.close()
    db.close()
  }
})
