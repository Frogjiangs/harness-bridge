import {DatabaseSync} from 'node:sqlite'
import {afterEach,expect,it,vi} from 'vitest'
import {createDesktopHost,type DesktopPort} from '../../../src/desktop.ts'
import {connectLocal,type LocalConnection} from '../../../src/local-link.ts'
import {JobStore} from '../../../src/store.ts'
import {createDesktopFixture} from '../../desktop-fixture.ts'
import {closeAll,journal} from '../tasks/kit.ts'

const clean:Array<()=>Promise<void>>=[]
afterEach(async()=>{try{for(const close of clean.splice(0))await close()}finally{await closeAll()}})

async function desktop(budget:number,run:DesktopPort['agent']['run']=async()=>{throw Error('NO_SEND_EXPECTED')}){
  const file=journal(),db=new JobStore(file,{busyTimeoutMs:budget})
  const port:DesktopPort={live:false,scope:'recover:',agent:{
    inspect:()=>({available:true,busy:false,provider:'local',model:'fixture'}),
    run,
  },route:async()=>({}),snapshot:async()=>undefined}
  let host!:ReturnType<typeof createDesktopHost>
  const f=await createDesktopFixture(async root=>{
    await root.plugin({inject:['typert','typertGateway','sessions','connection'],apply(ctx){host=createDesktopHost(ctx,port,db)}})
  })
  clean.push(async()=>{try{await f.close()}finally{db.close()}})
  return {file,db,host,target:f.sessionId,scope:port.scope+f.sessionId}
}

async function fixture(budget:number){
  const {file,db,host,target,scope}=await desktop(budget)
  const orphan=db.create(scope,'orphan','fingerprint').job
  db.transition(scope,orphan.id,['queued'],'running',{sessionId:target})
  const peer='warm-peer'
  await host.control(peer,{kind:'enable',alias:'peer'})
  const begun=Promise.withResolvers<void>(),list=db.listActive.bind(db)
  vi.spyOn(db,'listActive').mockImplementation((limit,selected)=>{
    if(selected===scope)begun.resolve()
    return list(limit,selected)
  })
  const lock=new DatabaseSync(file)
  lock.exec('BEGIN IMMEDIATE')
  const enabling=host.control(target,{kind:'enable',alias:'target'}).then(
    view=>({view,error:undefined}), (error:Error&{code?:string})=>({view:undefined,error}))
  return {db,host,target,scope,orphan,peer,begun:begun.promise,lock,enabling}
}

it('enable keeps the scope exclusive and unready while a writer is busy, serves an already-enabled session, then recovers before ready',async()=>{
  const f=await fixture(1000)
  try{
    await f.begun
    expect((await f.host.control(f.peer,{kind:'read'})).enabled).toBe(true)
    expect((await f.host.control(f.target,{kind:'read'})).enabled).toBe(false)
    expect(()=>f.db.claimScope(f.scope)()).toThrow('ALREADY_ENABLED')
    expect(f.db.get(f.scope,f.orphan.id)?.state).toBe('running')
  }finally{f.lock.close()}
  expect((await f.enabling).view).toMatchObject({enabled:true})
  expect(f.db.get(f.scope,f.orphan.id)).toMatchObject({state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
  expect(f.db.pendingReview(f.scope,f.target)).toBe(f.orphan.id)
})

it.each(['disable','close'] as const)('%s interrupts a pending enable; the old owner never recovers or publishes ready afterward',async(action)=>{
  const f=await fixture(2000)
  try{
    await f.begun
    const t=performance.now()
    const closing=action==='close'?f.host.close():f.host.control(f.target,{kind:'disable'})
    await closing
    expect(performance.now()-t).toBeLessThan(1000)
    expect((await f.enabling).error?.message).toBe('CLOSED')
    expect(f.db.get(f.scope,f.orphan.id)?.state).toBe('running')
    f.db.claimScope(f.scope)() // the closing promise joined both recovery and listener cleanup
  }finally{f.lock.close()}
  if(action==='disable'){
    expect((await f.host.control(f.target,{kind:'read'})).enabled).toBe(false)
    expect((await f.host.control(f.target,{kind:'enable',alias:'new-owner'})).enabled).toBe(true)
    expect(f.db.get(f.scope,f.orphan.id)).toMatchObject({state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
  }
})

it('an exhausted recovery budget reports JOURNAL_BUSY and releases ownership; no orphan is classified until a later enable',async()=>{
  const f=await fixture(150)
  try{
    await f.begun
    const start=performance.now()
    expect((await f.enabling).error).toMatchObject({message:'JOURNAL_BUSY',code:'JOURNAL_BUSY'})
    const elapsed=performance.now()-start
    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(elapsed).toBeLessThan(1000)
    expect((await f.host.control(f.target,{kind:'read'})).enabled).toBe(false)
    expect(f.db.get(f.scope,f.orphan.id)?.state).toBe('running')
    f.db.claimScope(f.scope)()
  }finally{f.lock.close()}
  expect((await f.host.control(f.target,{kind:'enable',alias:'retry'})).enabled).toBe(true)
  expect(f.db.pendingReview(f.scope,f.target)).toBe(f.orphan.id)
})

it('the real host link returns an actionable single-cancel error with eight waits on that connection, without stopping another session',async()=>{
  const done=Promise.withResolvers<{stopReason:string;text:string}>()
  let sends=0,aborts=0
  const h=await desktop(5000,async(sid,_text,signal)=>{
    if(sid==='peer')return {stopReason:'end_turn',text:'peer answer'}
    sends++;signal.addEventListener('abort',()=>{aborts++},{once:true})
    return done.promise
  })
  const clients:LocalConnection[]=[]
  async function pair(session:string){
    const {alias}=await h.host.control(session,{kind:'enable',alias:'kontrol'})
    const connecting=connectLocal({name:alias,onCode:()=>{}})
    let pending=''
    await vi.waitFor(async()=>{
      pending=(await h.host.control(session,{kind:'read'})).pending?.id??''
      expect(pending.length).toBeGreaterThan(0)
    })
    await h.host.control(session,{kind:'pair',id:pending,accept:true,allowSend:true})
    const client=await connecting;clients.push(client);return client
  }
  try{
    const a=await pair(h.target),b=await pair('peer')
    const {id:peer}=await b.request({kind:'submit',requestId:'reference',text:'local'}) as {id:string}
    await expect(b.request({kind:'wait',id:peer,until:'terminal',timeoutMs:1000})).resolves.toMatchObject({job:{state:'completed'}})
    const {id}=await a.request({kind:'submit',requestId:'locked',text:'controlled'}) as {id:string}
    await vi.waitFor(()=>expect(sends).toBe(1))
    const wait={kind:'wait',id,until:'terminal',timeoutMs:12_000}
    const waits=Array.from({length:8},()=>a.request(wait).then(x=>x,()=>undefined))
    await expect(a.request(wait)).rejects.toMatchObject({code:'E_LINK_BUSY',reason:'wait-lane-full'})
    const lock=new DatabaseSync(h.file)
    try{
      lock.exec('BEGIN IMMEDIATE')
      const start=performance.now()
      await Promise.all([
        expect(a.request({kind:'cancel',id})).rejects.toMatchObject({
          code:'E_LINK_REMOTE',message:'JOURNAL_BUSY',remoteCode:'JOURNAL_BUSY',
        }),
        expect(b.request({kind:'status',id:peer})).resolves.toMatchObject({id:peer,state:'completed'}),
      ])
      expect(performance.now()-start).toBeLessThan(1000)
      expect(aborts).toBe(0)
    }finally{lock.close()}
    expect(await a.request({kind:'submit',requestId:'locked',text:'controlled'})).toMatchObject({id,state:'running'})
    expect(aborts).toBe(0)
    expect(await a.request({kind:'cancel',id})).toMatchObject({id,state:'cancelling'})
    expect(aborts).toBe(1);done.resolve({stopReason:'cancelled',text:''})
    for(const w of await Promise.all(waits))expect(w).toMatchObject({job:{id,state:'cancelled'}})
    expect(sends).toBe(1)
  }finally{for(const client of clients)client.close()}
})

it('a writable recovery backlog yields to disable before classifying every queued job',async()=>{
  const h=await desktop(5000)
  for(let i=0;i<48;i++)h.db.create(h.scope,'abandoned-'+i,'fixture')
  const original=h.db.transition.bind(h.db)
  let closing:Promise<unknown>|undefined,atYield=-1
  const started=Promise.withResolvers<void>()
  vi.spyOn(h.db,'transition').mockImplementation((...args)=>{
    const job=original(...args)
    if(job?.scope===h.scope&&atYield===-1){
      atYield=-2
      setImmediate(()=>{
        atYield=h.db.listActive(100,h.scope).length
        closing=h.host.control(h.target,{kind:'disable'})
        started.resolve()
      })
    }
    return job
  })
  const opening=h.host.control(h.target,{kind:'enable',alias:'backlog'}).then(()=>undefined,(err:Error)=>err.message)
  await started.promise
  expect(atYield).toBeGreaterThan(0)
  expect(atYield).toBeLessThan(48)
  expect(await opening).toBe('CLOSED');await closing
  expect(h.db.listActive(100,h.scope)).toHaveLength(atYield)
})
