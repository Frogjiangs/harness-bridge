import {DatabaseSync} from 'node:sqlite'
import {dirname} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {afterEach,expect,it,vi} from 'vitest'
import {createDesktopHost,type DesktopPort} from '../../../src/desktop.ts'
import {clearDevice,enrollDevice} from '../../../src/remembered-device.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {Runner} from '../../../src/runner.ts'
import {JobStore} from '../../../src/store.ts'
import {createDesktopFixture} from '../../desktop-fixture.ts'
import {closeAll,journal} from '../tasks/kit.ts'

const cleanup:Array<()=>unknown|Promise<unknown>>=[]
afterEach(async()=>{try{for(const close of cleanup.splice(0).reverse())await close()}finally{await closeAll()}})

// Two real connections to a private WAL journal; the enrolled fixture device uses
// the normal authenticated local pipe. No subscription turn or desktop process.
async function blockedHost(lockBeforeOpen:boolean,write=true,budget=100,backlog=0){
  const file=journal(),dir=dirname(file),seed=new JobStore(file)
  const f=await createDesktopFixture(async()=>{})
  const sid=f.sessionId,scope='live:'+sid
  enrollDevice(dir,sid,write)
  const old=seed.create(scope,'old-running','fp').job,queued=seed.create(scope,'old-queued','fp').job
  const completed=seed.create(scope,'old-done','fp').job
  for(let i=0;i<backlog;i++)seed.create(scope,'backlog-'+i,'fp')
  const other=seed.create('live:other','other-done','fp').job
  seed.transition('live:other',other.id,['queued'],'cancelled')
  seed.transition(scope,old.id,['queued'],'running',{sessionId:sid})
  seed.transition(scope,completed.id,['queued'],'running',{sessionId:sid})
  seed.transition(scope,completed.id,['running'],'completed',{result:'original answer'})
  seed.close()
  const lock=new DatabaseSync(file)
  let db:JobStore|undefined
  cleanup.push(()=>db?.close(),()=>f.close(),()=>lock.close())
  if(lockBeforeOpen)lock.exec('BEGIN IMMEDIATE')
  const openAt=performance.now(),store=db=new JobStore(file,{busyTimeoutMs:budget})
  const openMs=performance.now()-openAt
  if(!lockBeforeOpen)lock.exec('BEGIN IMMEDIATE')
  const scans=vi.spyOn(store,'listActive')
  const run=vi.fn<DesktopPort['agent']['run']>(async()=>{throw Error('NO_SEND_EXPECTED')})
  const port:DesktopPort={live:true,scope:'live:',agent:{
    inspect:()=>({available:true,busy:false,model:'fixture',provider:'local'}),run,
  },route:async()=>({}),snapshot:async()=>undefined}
  let host!:ReturnType<typeof createDesktopHost>
  const restoreAt=performance.now()
  await f.host.plugin({inject:['llm','agents','sessions','typert','typertGateway','connection'],apply(ctx){
    host=createDesktopHost(ctx,port,store,Date.now,dir)
  }})
  const unlock=()=>lock.exec('ROLLBACK')
  const client=()=>{const c=new RememberedClient(dir);cleanup.push(()=>c.close());return c}
  return {sid,scope,file,dir,port,db:store,host,old,queued,completed,other,scans,run,unlock,client,openMs,restoreAt}
}

it.each([
  {order:'A: after the store opened',early:false},
  {order:'B: before a current-schema store opens',early:true},
])('$order: after the initial budget a new ordinary client recovers and reads the original receipts without restarting the host',async({early})=>{
  const h=await blockedHost(early)
  await expect(h.host.restored).rejects.toMatchObject({message:'JOURNAL_BUSY'})
  expect(h.db.get(h.scope,h.old.id)?.state).toBe('running')
  h.unlock()
  const c=h.client()
  await expect(c.handle({kind:'status',id:h.old.id})).resolves.toMatchObject({
    id:h.old.id,requestId:'old-running',state:'uncertain',error:'PREVIOUS_OWNER_LOST',
  })
  await expect(c.handle({kind:'status',id:h.queued.id})).resolves.toMatchObject({
    id:h.queued.id,state:'cancelled',error:'NOT_SENT',
  })
  await expect(c.handle({kind:'status',id:h.completed.id})).resolves.toMatchObject({
    id:h.completed.id,state:'completed',result:'original answer',
  })
  expect(h.db.pendingReview(h.scope,h.sid)).toBe(h.old.id)
  expect(h.run).not.toHaveBeenCalled()
})

it('parks without a timer or journal ownership, fails busy calls promptly, and never registers a submission to retry later',async()=>{
  const h=await blockedHost(false)
  await expect(h.host.restored).rejects.toThrow('JOURNAL_BUSY')
  const atRest=h.scans.mock.calls.length
  await delay(250)
  expect(h.scans.mock.calls).toHaveLength(atRest)
  h.db.claimScope(h.scope)() // a dormant listener is not a SQLite writer
  expect(await h.host.control(h.sid,{kind:'read'})).toMatchObject({enabled:false,remembered:true,allowSend:false})
  const c=h.client()
  await expect(c.handle({kind:'submit',requestId:'not-accepted',text:'do not send'})).rejects.toMatchObject({
    code:'E_LINK_REMOTE',remoteCode:'JOURNAL_BUSY',
  })
  expect(h.scans.mock.calls).toHaveLength(atRest+1) // one non-waiting pass per real demand
  expect(h.db.hasRequest(h.scope,'not-accepted')).toBe(false)
  const afterCall=h.scans.mock.calls.length
  await delay(150)
  expect(h.scans.mock.calls).toHaveLength(afterCall)
  expect((await h.host.control('other',{kind:'enable',alias:'other'})).jobs).toEqual([
    expect.objectContaining({id:h.other.id,state:'cancelled'}),
  ])
  h.unlock()
  await expect(c.handle({kind:'status',id:h.completed.id})).resolves.toMatchObject({id:h.completed.id,result:'original answer'})
  expect(h.db.hasRequest(h.scope,'not-accepted')).toBe(false)
  expect(h.run).not.toHaveBeenCalled()
})

it('one authenticated demand cannot recover a competing scope owner; the same client tries again only on its next command',async()=>{
  const h=await blockedHost(true,false)
  await expect(h.host.restored).rejects.toThrow('JOURNAL_BUSY')
  h.unlock()
  const c=h.client(),foreign=h.db.claimScope(h.scope)
  try{
    const before=h.scans.mock.calls.length
    await expect(c.handle({kind:'status',id:h.old.id})).rejects.toMatchObject({message:'ALREADY_ENABLED'})
    expect(h.scans.mock.calls).toHaveLength(before)
    expect(h.db.get(h.scope,h.old.id)?.state).toBe('running')
    expect(()=>h.db.claimScope(h.scope)()).toThrow('ALREADY_ENABLED')
  }finally{foreign()}
  await expect(c.handle({kind:'status',id:h.old.id})).resolves.toMatchObject({id:h.old.id,state:'uncertain'})
  expect(await c.handle({kind:'status',id:h.completed.id})).not.toHaveProperty('result')
  expect(await c.handle({kind:'health'})).toMatchObject({remembered:true,write:false,canSendNow:false})
  expect(()=>h.db.claimScope(h.scope)()).toThrow('ALREADY_ENABLED') // healthy owner now holds the lease
  await h.host.close()
  h.db.claimScope(h.scope)()
  expect(h.run).not.toHaveBeenCalled()
})

it('concurrent fresh clients join one recovery and neither a query nor a reconnect starts a model turn',async()=>{
  const h=await blockedHost(false,true,100,40)
  await expect(h.host.restored).rejects.toThrow('JOURNAL_BUSY')
  h.unlock()
  const recover=vi.spyOn(Runner.prototype,'recoverAsync')
  try{
    const cs=Array.from({length:4},()=>h.client()) // the listener admits four simultaneous handshakes
    const replies=await Promise.all(cs.map(c=>c.handle({kind:'status',id:h.old.id})))
    for(const reply of replies)expect(reply).toMatchObject({id:h.old.id,state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
    expect(recover).toHaveBeenCalledTimes(1)
    expect(h.db.listActive(100,h.scope)).toEqual([])
    await expect(h.client().handle({kind:'list',requestId:'old-running'})).resolves.toMatchObject([{id:h.old.id}])
    expect(recover).toHaveBeenCalledTimes(1)
    expect(h.run).not.toHaveBeenCalled()
  }finally{recover.mockRestore()}
})

it.each(['disable','close'] as const)('%s while parked withdraws the listener without classifying orphans or releasing a rival lease',async(action)=>{
  const h=await blockedHost(false)
  await expect(h.host.restored).rejects.toThrow('JOURNAL_BUSY')
  const rival=h.db.claimScope(h.scope)
  try{
    if(action==='disable')await h.host.control(h.sid,{kind:'disable'})
    else await h.host.close()
    expect(()=>h.db.claimScope(h.scope)()).toThrow('ALREADY_ENABLED')
    h.unlock()
    const state=await h.client().handle({kind:'connection'})
    expect(state).toMatchObject({remembered:action==='close',paired:false,allowSend:false})
    expect(h.db.get(h.scope,h.old.id)?.state).toBe('running')
    expect(h.run).not.toHaveBeenCalled()
  }finally{rival()}
})

it.each(['revoke','close'] as const)('%s during a resumed backlog joins the attempt, releases the scope and never publishes a late ready',async(action)=>{
  const h=await blockedHost(false,true,100,48)
  await expect(h.host.restored).rejects.toThrow('JOURNAL_BUSY')
  h.unlock()
  let moved=0,cutAt=-1
  const cut=Promise.withResolvers<void>(),transition=h.db.transition.bind(h.db)
  vi.spyOn(h.db,'transition').mockImplementation((...args)=>{
    const row=transition(...args)
    if(row?.scope===h.scope&&++moved===1)setImmediate(()=>{
      cutAt=moved
      const closing=action==='revoke'?h.host.control(h.sid,{kind:'disconnect'}):h.host.close()
      void closing.then(()=>cut.resolve(),cut.reject)
    })
    return row
  })
  const call=h.client().handle({kind:'status',id:h.old.id}).then(()=>true,()=>false)
  await cut.promise
  expect(await call).toBe(false)
  expect(moved).toBe(cutAt)
  expect(h.db.listActive(100,h.scope).length).toBeGreaterThan(0)
  expect(await h.client().handle({kind:'connection'})).toMatchObject({
    paired:false,remembered:action==='close',allowSend:false,
  })
  h.db.claimScope(h.scope)()
  expect(h.run).not.toHaveBeenCalled()
})

it('a prelocked current WAL opens promptly; even during the default 5 s restore a proven client and another session get a prompt response',async()=>{
  const h=await blockedHost(true,true,5000)
  await vi.waitFor(()=>expect(h.scans.mock.calls.length).toBeGreaterThan(0))
  expect(h.openMs).toBeLessThan(1000)
  const c=h.client(),controlAt=performance.now()
  await Promise.all([
    expect(c.handle({kind:'status',id:h.old.id})).rejects.toMatchObject({
      code:'E_LINK_REMOTE',remoteCode:'JOURNAL_BUSY',
    }),
    expect(h.host.control('other',{kind:'enable',alias:'other'})).resolves.toMatchObject({enabled:true}),
  ])
  const controlMs=performance.now()-controlAt
  expect(controlMs).toBeLessThan(1000)
  await expect(h.host.restored).rejects.toMatchObject({code:'JOURNAL_BUSY'})
  const initialMs=performance.now()-h.restoreAt
  expect(initialMs).toBeGreaterThanOrEqual(4700)
  h.unlock()
  const nextAt=performance.now()
  await expect(c.handle({kind:'status',id:h.old.id})).resolves.toMatchObject({id:h.old.id,state:'uncertain'})
  const nextMs=performance.now()-nextAt
  console.info('prelocked open / initial control / restore budget / post-unlock query (ms):',
    ...[h.openMs,controlMs,initialMs,nextMs].map(Math.round))
  expect(nextMs).toBeLessThan(1500)
  expect(h.run).not.toHaveBeenCalled()
})

it('a second host that wins the free scope but loses the parked device pipe cannot recover rows or revoke the winner',async()=>{
  const h=await blockedHost(true)
  await expect(h.host.restored).rejects.toThrow('JOURNAL_BUSY')
  const otherDb=new JobStore(h.file),other=await createDesktopFixture(async()=>{})
  cleanup.push(()=>otherDb.close(),()=>other.close())
  let loser!:ReturnType<typeof createDesktopHost>
  const scans=vi.spyOn(otherDb,'listActive')
  await other.host.plugin({inject:['llm','agents','sessions','typert','typertGateway','connection'],apply(ctx){
    loser=createDesktopHost(ctx,h.port,otherDb,Date.now,h.dir)
  }})
  await expect(loser.restored).rejects.toMatchObject({code:'E_LINK_IN_USE'})
  await loser.control(h.sid,{kind:'disable'})
  expect(scans).not.toHaveBeenCalled()
  h.db.claimScope(h.scope)() // the losing bind did not keep its reservation
  h.unlock()
  await expect(h.client().handle({kind:'status',id:h.completed.id})).resolves.toMatchObject({id:h.completed.id,result:'original answer'})
  expect(h.run).not.toHaveBeenCalled()
})

it('an owner retry while parked reuses the same read-only enrollment, not a new manual pairing',async()=>{
  const h=await blockedHost(false,false)
  await expect(h.host.restored).rejects.toThrow('JOURNAL_BUSY')
  expect(await h.host.control(h.sid,{kind:'read'})).toMatchObject({remembered:true,enabled:false,allowSend:false})
  h.unlock()
  const view=await h.host.control(h.sid,{kind:'enable',alias:'manual-alias-not-used'})
  expect(view).toMatchObject({remembered:true,enabled:true,allowSend:false})
  expect(view.pending).toBeUndefined()
  expect(await h.client().handle({kind:'health'})).toMatchObject({paired:true,remembered:true,write:false})
  expect(h.run).not.toHaveBeenCalled()
})

it('external withdrawal between recovery slices prevents the next page and releases the lease without touching a replacement grant',async()=>{
  const h=await blockedHost(false,true,100,48)
  await expect(h.host.restored).rejects.toThrow('JOURNAL_BUSY')
  h.unlock()
  let moved=0,atReplacement=0
  const transition=h.db.transition.bind(h.db)
  vi.spyOn(h.db,'transition').mockImplementation((...args)=>{
    const result=transition(...args)
    if(result?.scope===h.scope&&++moved===1)setImmediate(()=>{
      atReplacement=moved
      clearDevice(h.dir);enrollDevice(h.dir,h.sid,false)
    })
    return result
  })
  await expect(h.client().handle({kind:'status',id:h.old.id})).rejects.toThrow()
  expect(atReplacement).toBeGreaterThan(0);expect(moved).toBe(atReplacement)
  expect(h.db.listActive(100,h.scope).length).toBeGreaterThan(0)
  // The peer observes revocation before listener teardown finishes releasing the lease.
  await vi.waitFor(()=>h.db.claimScope(h.scope)())
  // The new grant still exists; the obsolete listener cannot approve it.
  expect(await h.client().handle({kind:'connection'})).toMatchObject({remembered:true,paired:false,allowSend:false})
  expect(h.run).not.toHaveBeenCalled()
})

it('connection distinguishes authenticated journal contention from an offline host without claiming send permission',async()=>{
  const h=await blockedHost(false)
  await expect(h.host.restored).rejects.toThrow('JOURNAL_BUSY')
  const c=h.client()
  expect(await c.handle({kind:'connection'})).toMatchObject({
    remembered:true,paired:false,ready:false,allowSend:false,error:'JOURNAL_BUSY',
  })
  h.unlock()
  expect(await c.handle({kind:'connection'})).toMatchObject({
    remembered:true,paired:true,ready:true,canSendNow:false,sessionState:'review-required',
  })
  await h.host.close()
  expect(await h.client().handle({kind:'connection'})).toMatchObject({
    remembered:true,paired:false,ready:false,allowSend:false,error:'LINK_UNAVAILABLE',
  })
  expect(h.run).not.toHaveBeenCalled()
})
