// R6.027: two real rc.2 host processes, a private journal, real local IPC and the
// production 5 s connector deadline. Set R6_OWNERSHIP_RELEASE to test a packaged host.
import {fork} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {devicePipe,enrollDevice,loadDevice} from '../../../src/remembered-device.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {DesktopClient} from '../../../src/desktop-client.ts'
import {listenLocal} from '../../../src/local-link.ts'
import {JobStore} from '../../../src/store.ts'
import type {PanelAction,BridgeView} from '../../../src/client/remote.ts'

// A Vitest worker's HOME is thread-local, but native homedir() reads the process
// environment. Keep the client and the competing listener in the fork's private home.
vi.mock('node:os',async original=>({...await original<typeof import('node:os')>(),homedir:()=>root}))

const entry=process.env.R6_OWNERSHIP_RELEASE
  ? join(resolve(process.env.R6_OWNERSHIP_RELEASE),'bridge/lib/index.js')
  : fileURLToPath(new URL('../../../src/live-index.ts',import.meta.url))
const childFile=fileURLToPath(new URL('./host.mjs',import.meta.url))
const sid='ownership-probe'
let root:string,dir:string,file:string
const clean:Array<()=>void|Promise<void>>=[]
beforeEach(()=>{
  // Leave room for the full device name under the 103-byte Unix socket limit.
  root=mkdtempSync(join(tmpdir(),'ow-'));dir=join(root,'home','state','harness-bridge')
  file=join(dir,'live-desktop-jobs.sqlite')
  vi.stubEnv('HOME',root);vi.stubEnv('USERPROFILE',root)
})
afterEach(async()=>{
  try{for(const dispose of clean.splice(0).reverse())await dispose()}
  finally{vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true,maxRetries:5})}
})
async function start(atOpen?:()=>void){
  const env:NodeJS.ProcessEnv={HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,
    TMP:root,TEMP:root,TMPDIR:root,DSH_HOME:join(root,'home')}
  for(const k of ['SystemRoot','windir','SystemDrive','ComSpec','PATH','PATHEXT'])if(process.env[k])env[k]=process.env[k]
  const child=fork(childFile,[entry,sid],{cwd:root,env,execArgv:['--experimental-transform-types','--no-warnings'],
    stdio:['ignore','ignore','pipe','ipc'],windowsHide:true} as Parameters<typeof fork>[2])
  let seq=0,stderr=''
  const calls=new Map<number,{resolve:(v:unknown)=>void;reject:(e:Error)=>void}>()
  child.stderr?.on('data',chunk=>{stderr=(stderr+String(chunk)).slice(-3000)})
  child.on('message',(msg:{seq:number;error?:string;value?:unknown})=>{
    if(msg.seq===-1){atOpen?.();return}
    const call=calls.get(msg.seq);calls.delete(msg.seq)
    if(msg.error)call?.reject(Error(msg.error));else call?.resolve(msg.value)
  })
  const exited=new Promise<void>(resolve=>child.once('exit',()=>{
    for(const call of calls.values())call.reject(Error('isolated host exited: '+stderr))
    calls.clear();resolve()
  }))
  const kill=async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exited}
  clean.push(kill)
  await new Promise((resolve,reject)=>calls.set(0,{resolve,reject}))
  function call<T>(op:string,args:object={}):Promise<T>{
    const n=++seq
    return new Promise<T>((resolve,reject)=>{
      calls.set(n,{resolve:v=>resolve(v as T),reject});child.send({seq:n,op,args})
    })
  }
  const panel=(command:PanelAction={kind:'read'},id=sid)=>call<BridgeView>('panel',{id,command})
  // Plugin activation precedes async bind and journal recovery. A remembered
  // binding stays visible until it becomes ready or the losing host releases it.
  if(loadDevice(dir))await vi.waitUntil(async()=>{
    const view=await panel()
    return view.enabled||!view.remembered
  })
  return {call,kill,panel}
}
function client(){
  const c=new RememberedClient(dir);clean.push(()=>c.close())
  return c
}
async function active(host:Awaited<ReturnType<typeof start>>,c:RememberedClient|DesktopClient){
  await host.call('hold')
  const {id}=await c.handle({kind:'submit',requestId:'working',text:'hold offline'}) as {id:string}
  await expect.poll(()=>host.call('counts')).toEqual({started:1,aborted:0})
  return id
}
function store(){
  const db=new JobStore(file);clean.push(()=>db.close());return db
}

// This fixture's first COMMIT is zero-wait. A concurrent lock probe can briefly
// hold SHARED; retry only SQLITE_BUSY on the same still-open transaction. A
// retained reader must fail in this short window, not at the host's 5 s budget.
function commitFirstWriter(writer:DatabaseSync){
  try{writer.exec('COMMIT')}
  catch(error){
    if((error as {errcode?:number}|null)?.errcode!==5||!writer.isTransaction)throw error
    writer.exec('PRAGMA busy_timeout = 200')
    try{writer.exec('COMMIT')}finally{writer.exec('PRAGMA busy_timeout = 0')}
  }
}

it('concurrent first open waits for a rollback-mode writer before selecting WAL',async()=>{
  mkdirSync(dir,{recursive:true})
  const first=new DatabaseSync(file),opening=Promise.withResolvers<void>(),stop=new AbortController()
  try{
    first.exec('BEGIN IMMEDIATE; CREATE TABLE fixture(value); INSERT INTO fixture VALUES (42)')
    const commit=opening.promise.then(async()=>{
      await delay(200,undefined,{signal:stop.signal})
      commitFirstWriter(first)
    })
    const [host]=await Promise.all([start(()=>opening.resolve()).then(host=>{
      expect(first.isTransaction,'host became ready before the original writer committed').toBe(false)
      return host
    }),commit])
    // Verify the actual persisted mode AND the external transaction's data.
    const probe=new DatabaseSync(file,{readOnly:true})
    try{
      expect(probe.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal')
      expect(probe.prepare('SELECT value FROM fixture').all()).toEqual([{value:42}])
    }finally{probe.close()}
    await expect(host.panel({kind:'enable',alias:'cold'})).resolves.toMatchObject({enabled:true})
  }finally{stop.abort();first.close()}
})

it('the bounded COMMIT rejects a retained reader but completes the same transaction when its reader leaves',()=>{
  mkdirSync(dir,{recursive:true})
  const writer=new DatabaseSync(file),reader=new DatabaseSync(file,{readOnly:true})
  try{
    writer.exec('BEGIN IMMEDIATE; CREATE TABLE fixture(value); INSERT INTO fixture VALUES (42)')
    reader.exec('BEGIN');reader.prepare('SELECT count(*) FROM sqlite_schema').get()
    const at=performance.now()
    expect(()=>commitFirstWriter(writer)).toThrow(expect.objectContaining({errcode:5}))
    expect(performance.now()-at).toBeLessThan(1000)
    expect(writer.isTransaction).toBe(true)
    expect(writer.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(0)
    // Release the real reader at the exact collision, not on a guessed timer.
    // Every statement and the BUSY error still come from SQLite.
    const exec=writer.exec.bind(writer)
    let sawBusy=false
    vi.spyOn(writer,'exec').mockImplementation(sql=>{
      try{return exec(sql)}catch(error){
        if(sql==='COMMIT'&&(error as {errcode?:number}).errcode===5){
          sawBusy=true;reader.exec('COMMIT')
        }
        throw error
      }
    })
    commitFirstWriter(writer)
    expect(sawBusy).toBe(true)
    expect(writer.isTransaction).toBe(false)
    expect(reader.prepare('SELECT value FROM fixture').all()).toEqual([{value:42}])
  }finally{reader.close();writer.close()}
})

it('separate connections to a named in-memory journal share ownership; private journals do not',()=>{
  const uri='file:hb-test-'+randomUUID()+'?mode=memory&cache=shared'
  const a=new JobStore(uri),b=new JobStore(uri),other=new JobStore(':memory:')
  clean.push(()=>a.close(),()=>b.close(),()=>other.close())
  const release=a.claimScope('live:s')
  try{
    expect(()=>b.claimScope('live:s')).toThrow('ALREADY_ENABLED')
    other.claimScope('live:s')()
    b.claimScope('live:other')()
  }finally{release()}
  b.claimScope('live:s')()
})

it('a second remembered host cannot recover or cancel the current owner’s live turn',async()=>{
  enrollDevice(dir,sid,true)
  const db=store(),a=await start(),c=client(),id=await active(a,c)
  const before=db.get('live:'+sid,id)
  const b=await start()
  const enabled=(await b.panel()).enabled,after=db.get('live:'+sid,id)
  // Disabling the losing host cannot withdraw the first host's grant.
  await b.panel({kind:'disable'})
  const cancel=await c.handle({kind:'cancel',id}) as {state:string}
  const end=await c.handle({kind:'wait',id,until:'terminal',timeoutMs:2000}) as {job:{state:string}}
  const effects=await a.call('counts')
  expect({enabled,untouched:JSON.stringify(after)===JSON.stringify(before),state:after?.state,
    cancel:cancel.state,end:end.job.state,effects}).toEqual({enabled:false,untouched:true,state:'running',
    cancel:'cancelling',end:'cancelled',effects:{started:1,aborted:1}})
})

it('manual aliases racing for one session elect one writer, not one writer per alias or per profile',async()=>{
  const [a,b]=await Promise.all([start(),start()])
  const results=await Promise.allSettled([a.panel({kind:'enable',alias:'alpha'}),b.panel({kind:'enable',alias:'beta'})])
  expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1)
  const [winner,other]=results[0].status==='fulfilled'?[a,b]:[b,a]
  const connector=new DesktopClient('subscription')
  clean.push(()=>connector.close())
  const alias=(await winner.panel()).alias
  await expect(connector.handle({kind:'pair',alias})).resolves.toMatchObject({pending:true})
  const pending=await vi.waitUntil(async()=>(await winner.panel()).pending)
  await winner.panel({kind:'pair',id:pending.id,accept:true,allowSend:true})
  await expect.poll(()=>connector.handle({kind:'connection'})).toMatchObject({paired:true})
  const id=await active(winner,connector)
  // A different session on the very same database is not locked out.
  await other.call('open',{id:'other'})
  await expect(other.panel({kind:'enable',alias:'alpha'},'other')).resolves.toMatchObject({enabled:true})
  await expect(other.panel({kind:'enable',alias:'fresh-name'})).rejects.toThrow()
  expect((await other.panel()).enabled).toBe(false)
  await expect(connector.handle({kind:'cancel',id})).resolves.toMatchObject({state:'cancelling'})
  await expect(connector.handle({kind:'wait',id,until:'terminal',timeoutMs:2000})).resolves.toMatchObject({job:{state:'cancelled'}})
  await winner.panel({kind:'disable'})
  await expect(other.panel({kind:'enable',alias:'next-owner'})).resolves.toMatchObject({enabled:true})
})

it('a failed advertised pipe bind leaves the journal and enrollment intact, even when nobody holds the scope lock',async()=>{
  enrollDevice(dir,sid,true)
  const db=store(),scope='live:'+sid
  const q=db.create(scope,'queued','offline').job
  const other=await listenLocal({name:devicePipe(loadDevice(dir)!),onPair:async()=>false,handle:async()=>undefined})
  clean.push(()=>other.close())
  const a=await start()
  expect((await a.panel()).enabled).toBe(false)
  await a.panel({kind:'disable'})
  expect(db.get(scope,q.id)).toEqual(q)
  expect(loadDevice(dir)?.sessionId).toBe(sid)
  await other.close()
  const b=await start()
  expect((await b.panel()).enabled).toBe(true)
  expect(db.get(scope,q.id)).toMatchObject({state:'cancelled',error:'NOT_SENT'})
})

it('disable joins an unfinished enable; it does not recover or release an old reservation onto a new enable',async()=>{
  const db=store(),scope='live:'+sid
  const q=db.create(scope,'queued','offline').job
  const a=await start()
  expect(await a.call('race')).toEqual(['rejected','fulfilled','rejected'])
  expect((await a.panel()).enabled).toBe(false)
  expect(db.get(scope,q.id)).toEqual(q)
  await expect(a.panel({kind:'enable',alias:'after-close'})).resolves.toMatchObject({enabled:true})
  expect(db.get(scope,q.id)).toMatchObject({state:'cancelled',error:'NOT_SENT'})
})

it('after an actual owner death the next host recovers without replay, and only the owner can clear the hold',async()=>{
  enrollDevice(dir,sid,true)
  const a=await start(),one=client(),id=await active(a,one)
  const peer=client()
  await expect(peer.handle({kind:'status',id})).resolves.toMatchObject({state:'running'})
  await a.kill()
  const b=await start(),two=client()
  const held=await two.handle({kind:'health'})
  expect(held).toMatchObject({canSendNow:false,sessionState:'review-required'})
  expect(JSON.stringify(held)).not.toContain(id)
  await expect(two.handle({kind:'submit',requestId:'working',text:'hold offline'}))
    .resolves.toMatchObject({id,state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
  await expect(two.handle({kind:'submit',requestId:'after',text:'no replay'})).rejects.toThrow('SESSION_MUST_RECONCILE')
  expect(await b.call('counts')).toEqual({started:0,aborted:0})
  await b.panel({kind:'reconcile',id})
  const ready=await two.handle({kind:'health'})
  expect(ready).toMatchObject({canSendNow:true})
  expect(ready).not.toHaveProperty('sessionState','review-required')
  const next=await two.handle({kind:'submit',requestId:'after',text:'no replay'}) as {id:string}
  await expect(two.handle({kind:'wait',id:next.id,until:'terminal',timeoutMs:2000})).resolves.toMatchObject({job:{state:'completed'}})
  await b.panel({kind:'disconnect'})
  expect(loadDevice(dir)).toBeUndefined()
  await expect(two.handle({kind:'submit',requestId:'withdrawn',text:'no'})).rejects.toThrow()
})

it('a delayed stop survives an external writer spanning both the cancellation and SQLite deadlines',async()=>{
  enrollDevice(dir,sid,true)
  const host=await start(),c=client()
  await host.call('slowCancel')
  const {id}=await c.handle({kind:'submit',requestId:'waiting-for-stop',text:'offline hold'}) as {id:string}
  await expect.poll(()=>host.call('counts')).toEqual({started:1,aborted:0})
  await expect(c.handle({kind:'cancel',id})).resolves.toMatchObject({state:'cancelling'})
  const lock=new DatabaseSync(file)
  let ms=0
  try{
    lock.exec('BEGIN IMMEDIATE')
    await delay(4200)
    const t=performance.now()
    const during=await c.handle({kind:'status',id})
    ms=performance.now()-t
    expect(during).toMatchObject({state:'cancelling'})
    await delay(Math.max(0,5000-ms))
  }finally{lock.close();await host.call('stopConfirmed')}
  const terminal=await c.handle({kind:'wait',id,until:'terminal',timeoutMs:2400})
  expect(terminal).toMatchObject({job:{state:'uncertain',error:'CANCEL_NOT_CONFIRMED'}})
  expect(ms).toBeLessThan(1000)
  await expect(c.handle({kind:'health'})).resolves.toMatchObject({canSendNow:false,sessionState:'review-required'})
  await expect(c.handle({kind:'submit',requestId:'second',text:'must not run'})).rejects.toThrow('SESSION_MUST_RECONCILE')
  expect(await host.call('counts')).toEqual({started:1,aborted:1})
  console.info('cancel timeouts held: 9200 ms, status:',Math.round(ms),'ms, next blocked pending original review')
},20000)

it('under a real writer the production cancel RPC returns its mixed batch before the 5 s deadline',async()=>{
  enrollDevice(dir,sid,true)
  const db=store(),scope='live:'+sid
  const done=db.create(scope,'finished','offline').job.id
  db.transition(scope,done,['queued'],'running',{sessionId:sid})
  db.transition(scope,done,['running'],'completed',{result:'kept'})
  const foreign=db.create(scope+'-other','outside','offline').job.id
  const a=await start(),c=client(),id=await active(a,c)
  const before=db.get(scope,id),ids=[id,done,foreign]
  const lock=new DatabaseSync(file)
  let ms=0,result:unknown
  try{
    lock.exec('BEGIN IMMEDIATE')
    const t=performance.now()
    result=await c.handle({kind:'cancel',ids}).catch(e=>({error:e.code}))
    ms=Math.round(performance.now()-t)
    console.info('locked batch RPC:',ms,'ms',result && typeof result==='object' && 'error' in result ? result.error : 'reply')
    // Keep the writer until the host event loop has actually handled the cancel,
    // even if the old client deadline has already expired.
    expect(await a.call('counts')).toEqual({started:1,aborted:0})
    expect(db.get(scope,id)).toEqual(before)
  }finally{lock.close()}
  expect({result,ms},'actual cancel RPC and elapsed ms').toMatchObject({result:{items:[
    {id,ok:false,error:'ITEM_FAILED'},{id:done,ok:true,value:{state:'completed',result:'kept'}},
    {id:foreign,ok:false,error:'UNKNOWN_JOB'},
  ]}})
  expect(ms).toBeLessThan(5000)
  await expect(c.handle({kind:'cancel',id})).resolves.toMatchObject({state:'cancelling'})
  await expect(c.handle({kind:'wait',id,until:'terminal',timeoutMs:2000})).resolves.toMatchObject({job:{state:'cancelled'}})
})
