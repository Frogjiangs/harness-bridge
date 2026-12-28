import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import {platform,tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {generateClientConfig} from '../src/client-config-gen.ts'
import {assertProfile} from '../src/dsh-home.ts'
import {canAccess,grantScope,resolveScope} from '../src/grant-scope.ts'
import {jobs,type JobsOptions} from '../src/job-api.ts'
import {listenLocal} from '../src/local-link.ts'
import {RememberedClient} from '../src/remembered-client.ts'
import {DeviceBinding} from '../src/remembered-host.ts'
import {
  clearDevice,deviceDirectory,deviceRecordPath,forgetDevice,loadDevice,saveDevice,
} from '../src/remembered-device.ts'
import {Runner,type Backend} from '../src/runner.ts'
import {JobStore} from '../src/store.ts'
import {parseSubscriptionArgs} from '../src/subscription-cli.ts'

const scope=(grantId:string,bindingId='main')=>grantScope({hostId:'local',direction:'in',grantId,bindingId})
const A=scope('client'),B=scope('client-b')
const opts=(grantScope:string,sessionId:string):JobsOptions=>({
  grantScope,sessionId,desktop:false,canWrite:true,route:async()=>{throw Error('UNEXPECTED_ROUTE')},
})
/** A host's `health` as today's plugin adds to it: tasks stay on subscription quota. */
const quotaOnly=(body:unknown,reply:unknown)=>(body as {kind?:string}).kind==='health'?{...reply as object,subscriptionOnly:true}:reply
const request={kind:'submit',requestId:'same-number',text:'same text'} as const
const cleanup:Array<()=>void|Promise<void>>=[]
afterEach(async()=>{
  for(const close of cleanup.splice(0).reverse())await close()
  vi.unstubAllEnvs()
})

function tempDir(){
  const dir=mkdtempSync(join(tmpdir(),'hb-scope-'))
  cleanup.push(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

function fixture(){
  const db=new JobStore(':memory:')
  cleanup.push(()=>db.close())
  const resume=Promise.withResolvers<void>()
  const sent=new Map<string,AbortSignal>()
  const run=vi.fn<Backend['run']>(async (sessionId,_text,signal,emit)=>{
    sent.set(sessionId,signal)
    emit('route',{route:'go',endpoint:'go-1'})
    await resume.promise
    return {stopReason:'end_turn',text:'answer-'+sessionId}
  })
  function bind(scope:string,session:string){
    const runner=new Runner(db,scope,{acquire:async sid=>sid??session+'-worker',run},
      {session,workers:{slots:()=>1,maxQueued:8}})
    cleanup.push(()=>runner.stop())
    return runner
  }
  cleanup.push(()=>resume.resolve())
  return {db,bind,sent,run,resume:()=>resume.resolve()}
}

describe('one journal, separate authorizations',()=>{
  it('deduplicates inside a delimited grant, never by socket, grant-name prefix or legacy scope',()=>{
    expect(A).toBe('v2/local/in/client/main')
    expect(resolveScope(A).uniquePrefix).toBe('v2/local/in/client/')
    expect(resolveScope('live:original').uniquePrefix).toBe('live:')
    expect(resolveScope('isolated:original').uniquePrefix).toBeUndefined()
    expect(canAccess(A,A)).toBe(true)
    expect(canAccess(A,undefined)).toBe(false)
    expect(canAccess(A,scope('client','other'))).toBe(false)
    expect(canAccess('v2/local/in','v2/local/in')).toBe(false)
    expect(canAccess('live:original',A)).toBe(false)
    for(const id of ['', '..','x/y','x\\y','x y','x\n','x'.repeat(101)]){
      expect(()=>scope(id)).toThrow('INVALID_GRANT_SCOPE')
      expect(()=>scope('client',id)).toThrow('INVALID_GRANT_SCOPE')
    }
    expect(()=>grantScope({hostId:'a'.repeat(100),direction:'in',grantId:'b'.repeat(100),bindingId:'c'.repeat(100)})).toThrow('INVALID_GRANT_SCOPE')
    expect(()=>resolveScope('v2/local/in/client/main/extra')).toThrow('INVALID_GRANT_SCOPE')
  })

  it('runs both identical requests once, recovers after reconnect and rejects a changed input or binding',async()=>{
    const f=fixture(),a=f.bind(A,'root-a'),b=f.bind(B,'root-b')
    const oa=opts(A,'root-a'),ob=opts(B,'root-b')
    const [ja,jb]=await Promise.all([jobs(a,request,oa),jobs(b,request,ob)]) as {id:string}[]
    expect(ja.id).not.toBe(jb.id)
    await vi.waitFor(()=>expect(f.sent.size).toBe(2))
    for(const [runner,o,id] of [[a,oa,ja.id],[b,ob,jb.id]] as const){
      expect(await jobs(runner,{kind:'list',requestId:request.requestId},o)).toEqual([expect.objectContaining({id})])
      expect(await jobs(runner,{kind:'list',open:true,limit:1},o)).toEqual([expect.objectContaining({id})])
    }
    f.resume()
    for(const [runner,o,id] of [[a,oa,ja.id],[b,ob,jb.id]] as const){
      expect(await jobs(runner,{kind:'wait',id,until:'terminal'},o))
        .toMatchObject({job:{id,state:'completed',result:'answer-'+o.sessionId}})
    }
    await a.stop()
    const again=f.bind(A,'root-a'),reconnected={...oa,from:'another-socket'}
    expect(await jobs(again,request,reconnected)).toMatchObject({id:ja.id,state:'completed'})
    expect(await jobs(again,{kind:'status',id:ja.id},reconnected)).toMatchObject({result:'answer-root-a'})
    expect(await jobs(again,{kind:'status',id:ja.id,trace:true},oa)).toMatchObject({trace:{endpoint:'go-1'}})
    for(const command of [{kind:'status',trace:true},{kind:'events'},{kind:'wait'}]){
      const reply=await jobs(again,{...command,id:ja.id},{...oa,canWrite:false})
      expect(JSON.stringify(reply)).not.toMatch(/go-1|answer-root-a/)
    }
    await expect(jobs(again,{...request,text:'changed'},reconnected)).rejects.toMatchObject({code:'conflict'})
    const moved=scope('client','other')
    await expect(jobs(f.bind(moved,'other'),request,opts(moved,'other'))).rejects.toThrow('REQUEST_USED_ELSEWHERE')
    expect(f.db.countJobs(A)).toBe(1)
    expect(f.db.countJobs(B)).toBe(1)
    expect(f.run).toHaveBeenCalledTimes(2)
    const old=f.bind('live:one','one')
    const legacy=old.submit(request.requestId,request.text,'one')
    expect(()=>f.bind('live:two','two').submit(request.requestId,request.text,'two')).toThrow('REQUEST_USED_ELSEWHERE')
    expect(old.submit(request.requestId,request.text,'one').id).toBe(legacy.id)
    expect((await old.wait(legacy.id,0,1000,'terminal')).job.state).toBe('completed')
  })

  it('checks the actual worker target and directory on replay on a non-desktop host',async()=>{
    const f=fixture(),a=f.bind(A,'root-a')
    const o={...opts(A,'root-a'),workers:{owns:(sid:string)=>sid==='root-a-worker',target:(sid:string)=>sid==='new'?undefined:sid}}
    const submit={...request,sessionId:'new',cwd:'/project/a'}
    const {id}=await jobs(a,submit,o) as {id:string}
    expect(await jobs(a,submit,{...o,from:'new-link'})).toMatchObject({id})
    await expect(jobs(a,{...submit,cwd:'/project/b'},o)).rejects.toMatchObject({code:'conflict'})
    await expect(jobs(a,request,o)).rejects.toMatchObject({code:'conflict'})
    await vi.waitFor(()=>expect(f.sent.has('root-a-worker')).toBe(true))
    f.resume()
    expect(await jobs(a,{kind:'wait',id,until:'terminal'},o)).toMatchObject({job:{state:'completed'}})
    expect(f.run).toHaveBeenCalledTimes(1)
  })

  it('hides IDs, cursors, events and waits before lookup, including a client routed to the wrong runner',async()=>{
    const f=fixture(),a=f.bind(A,'root-a'),b=f.bind(B,'root-b')
    const oa=opts(A,'root-a'),ob=opts(B,'root-b')
    const {id}=await jobs(a,request,oa) as {id:string}
    await vi.waitFor(()=>expect(f.sent.has('root-a')).toBe(true))
    for(const [runner,o] of [[b,ob],[a,ob],[a,{...oa,grantScope:B,desktop:true}],[a,{...oa,grantScope:undefined}]] as const){
      for(const command of [
        {kind:'status',id,trace:true},{kind:'events',id,after:0},{kind:'wait',id,timeoutMs:0},
        {kind:'cancel',id},{kind:'list',beforeId:id},{kind:'list',open:true,afterId:id},
      ])await expect(jobs(runner,command,o)).rejects.toThrow('UNKNOWN_JOB')
      expect(await jobs(runner,{kind:'list',requestId:request.requestId},o)).toEqual([])
    }
    for(const kind of ['status','cancel']){
      expect(await jobs(b,{kind,ids:[id]},ob)).toEqual({items:[{id,ok:false,error:'UNKNOWN_JOB'}]})
      expect(await jobs(a,{kind,ids:[id]},ob)).toEqual({items:[{id,ok:false,error:'UNKNOWN_JOB'}]})
    }
    for(const runner of [a,b])expect(await jobs(runner,{kind:'wait',ids:[id]},ob)).toEqual({running:[],done:[],errors:[{id,error:'UNKNOWN_JOB'}]})
    await expect(jobs(a,request,ob)).rejects.toThrow('UNKNOWN_JOB')
    await expect(jobs(b,{...request,sessionId:'root-a'},ob)).rejects.toThrow('BOUND_SESSION_ONLY')
    await expect(jobs(b,{kind:'route',sessionId:'root-a'},ob)).rejects.toThrow('BOUND_SESSION_ONLY')
    await expect(jobs(b,{...request,grantScope:A},ob)).rejects.toThrow('BAD_COMMAND')
    expect(f.sent.get('root-a')?.aborted).toBe(false)
    f.resume()
    expect(await jobs(a,{kind:'wait',id,until:'terminal'},oa)).toMatchObject({job:{state:'completed',result:'answer-root-a'}})
    expect(f.run).toHaveBeenCalledTimes(1)
  })

  it('revoking one profile stops only its grant and leaves the other turn running',async()=>{
    const dir=tempDir(),f=fixture()
    async function connect(profile:string,session:string){
      const device=saveDevice(dir,session,true,{profile})
      const binding=new DeviceBinding(dir,device,profile)
      const runner=f.bind(binding.scopeFor('local','in'),session)
      expect(runner.scope).toBe(scope(device.id,session))
      const host=await listenLocal({
        name:binding.name,deviceKey:binding.key,onPair:async peer=>binding.accept(peer.id),
        handle:async (peer,body)=>quotaOnly(body,await jobs(runner,body,{
          ...opts(runner.scope,session),from:peer,desktop:true,live:true,
          canWrite:binding.authorize(peer),mayDispatch:()=>binding.current()&&binding.write,
        })),
      })
      const client=new RememberedClient(dir,profile)
      cleanup.push(()=>host.close(),()=>client.close())
      return {client,runner,binding,device}
    }
    const a=await connect('codex','root-a'),b=await connect('claude-code','root-b')
    const [ja,jb]=await Promise.all([a.client.handle(request),b.client.handle(request)]) as {id:string}[]
    await vi.waitFor(()=>expect(f.sent.size).toBe(2))
    expect(forgetDevice(dir,a.device,'claude-code')).toBe(false)
    a.binding.revoke()
    a.runner.interruptDenied()
    b.runner.interruptDenied()
    expect(f.sent.get('root-a')?.aborted).toBe(true)
    expect(a.runner.status(ja.id)).toMatchObject({state:'uncertain',error:'PAIR_REVOKED'})
    expect(loadDevice(dir,'codex')).toBeUndefined()
    await expect(a.client.handle({kind:'status',id:ja.id})).rejects.toThrow('PAIR_REQUIRED')
    expect(loadDevice(dir,'claude-code')).toEqual(b.device)
    expect(f.sent.get('root-b')?.aborted).toBe(false)
    expect(await b.client.handle({kind:'status',id:jb.id})).toMatchObject({state:'running'})
    f.resume()
    expect(await b.client.handle({kind:'wait',id:jb.id,until:'terminal'})).toMatchObject({job:{state:'completed',result:'answer-root-b'}})
  })
})

describe('profile records',()=>{
  it('rejects Windows aliases in every profile selector and in each v2 scope segment on all platforms',()=>{
    const dir=tempDir()
    const devices=['con','prn','aux','nul',...Array.from({length:9},(_,i)=>['com'+(i+1),'lpt'+(i+1)]).flat()]
    const defaults={runtime:{command:process.execPath,runAsNode:false},entryPath:join(dir,'entry'),dshHome:dir,customHome:true,windows:false}
    const binding={hostId:'local',direction:'in',grantId:'codex',bindingId:'main'}
    for(const name of [...devices,...devices.map(d=>d+'.txt'),'NuL.TXT','COM1','work.','work ']){
      expect(()=>assertProfile(name)).toThrow('INVALID_PROFILE')
      expect(()=>saveDevice(dir,'root',true,{profile:name})).toThrow('INVALID_PROFILE')
      expect(()=>parseSubscriptionArgs(['--remembered','--profile',name])).toThrow('INVALID_PROFILE')
      expect(()=>generateClientConfig(['--client','codex','--remembered','--profile',name],defaults)).toThrow('--profile')
      for(const part of Object.keys(binding)){
        expect(()=>grantScope({...binding,[part]:name})).toThrow('INVALID_GRANT_SCOPE')
      }
      const forged='v2/local/in/'+name+'/main'
      expect(canAccess(forged,forged)).toBe(false)
      expect(()=>resolveScope(forged)).toThrow('INVALID_GRANT_SCOPE')
    }
    expect(existsSync(join(dir,'profiles'))).toBe(false)
    for(const name of ['console','com0','lpt10','work.nul','con-team']){
      expect(()=>assertProfile(name)).not.toThrow()
      expect(canAccess(scope(name),scope(name))).toBe(true)
    }
  })

  it.each(['base','profiles','profile'])('checks %s before creating any child directories',level=>{
    for(const kind of ['file','link','dangling']){
      const root=tempDir(),base=join(root,'base'),profiles=join(base,'profiles'),leaf=join(profiles,'codex')
      const bad=level==='base'?base:level==='profiles'?profiles:leaf
      const target=join(root,'other')
      if(level!=='base')mkdirSync(base,{mode:0o700})
      if(level==='profile')mkdirSync(profiles,{mode:0o700})
      if(kind==='file')writeFileSync(bad,'unchanged')
      else{
        if(kind==='link')mkdirSync(target,{mode:0o700})
        symlinkSync(target,bad,'junction')
      }
      expect(()=>saveDevice(base,'root',true,{profile:'codex'})).toThrow('DEVICE_DIR_LINK')
      if(kind==='file')expect(readFileSync(bad,'utf8')).toBe('unchanged')
      if(kind==='dangling')expect(existsSync(target)).toBe(false)
      for(const child of ['profiles','codex','paired-device.v1.json'])expect(existsSync(join(target,child))).toBe(false)
    }
  })

  it('keeps the original T3 file byte for byte and never falls back to it',async()=>{
    const home=tempDir()
    vi.stubEnv('DSH_HOME',home)
    const dir=join(home,'state','harness-bridge'),legacy=join(dir,'paired-device.v1.json')
    const original=saveDevice(dir,'legacy',true)
    expect(new DeviceBinding(dir,original).scopeFor('local','in')).toBe('live:legacy')
    const bytes=readFileSync(legacy)
    expect(deviceDirectory()).toBe(dir)
    expect(deviceDirectory('codex')).toBe(join(dir,'profiles','codex'))
    expect(loadDevice(dir,'codex')).toBeUndefined()
    const client=new RememberedClient(dir,'codex')
    cleanup.push(()=>client.close())
    expect(await client.handle({kind:'connection'})).toMatchObject({paired:false,remembered:false})
    await expect(client.handle(request)).rejects.toThrow('PAIR_REQUIRED')
    const device=saveDevice(dir,'root-a',true,{profile:'codex'})
    expect(loadDevice(dir,'codex')).toEqual(device)
    expect(loadDevice(dir,'cursor')).toBeUndefined()
    expect(deviceRecordPath(dir,'codex')).toBe(join(dir,'profiles','codex','paired-device.v1.json'))
    if(platform()!=='win32'){
      for(const p of [join(dir,'profiles'),deviceDirectory('codex')])expect(statSync(p).mode&0o777).toBe(0o700)
      expect(statSync(deviceRecordPath(dir,'codex')).mode&0o777).toBe(0o600)
    }
    clearDevice(dir,'codex')
    expect(loadDevice(dir,'codex')).toBeUndefined()
    expect(loadDevice(dir)).toEqual(original)
    expect(readFileSync(legacy)).toEqual(bytes)
  })

  it('validates the CLI and file selector before resolving a path',()=>{
    const dir=tempDir()
    expect(parseSubscriptionArgs(['--remembered'])).toEqual({remembered:true})
    expect(parseSubscriptionArgs(['--profile','claude-code','--remembered'])).toEqual({remembered:true,profile:'claude-code'})
    expect(()=>parseSubscriptionArgs(['--profile','codex'])).toThrow()
    expect(()=>parseSubscriptionArgs(['--remembered','--profile','codex','--profile','cursor'])).toThrow()
    for(const profile of ['','..','../x','x..x','a/b','a\\b','A',' x','x\n','x'.repeat(33)]){
      expect(()=>parseSubscriptionArgs(['--remembered','--profile',profile])).toThrow()
      expect(()=>new RememberedClient(dir,profile)).toThrow('INVALID_PROFILE')
      expect(()=>saveDevice(dir,'root',true,{profile})).toThrow('INVALID_PROFILE')
      expect(()=>loadDevice(dir,profile)).toThrow('INVALID_PROFILE')
      expect(()=>clearDevice(dir,profile)).toThrow('INVALID_PROFILE')
    }
  })

  it('does not follow a redirected profiles directory for reads, replacement or removal',()=>{
    const dir=tempDir(),other=tempDir()
    mkdirSync(join(other,'codex'))
    const original=saveDevice(join(other,'codex'),'unrelated',true)
    symlinkSync(other,join(dir,'profiles'),'junction')
    expect(loadDevice(dir,'codex')).toBeUndefined()
    expect(()=>saveDevice(dir,'root',true,{profile:'codex',replace:true})).toThrow('DEVICE_DIR_LINK')
    expect(()=>clearDevice(dir,'codex')).toThrow('DEVICE_DIR_LINK')
    expect(loadDevice(join(other,'codex'))).toEqual(original)
  })
})
