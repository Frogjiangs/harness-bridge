/**
 * bridge_route by sessionId, against the real built ACP host (lib/acp-host.js) in throwaway
 * directories. A named pick stays on its own session, a busy session refuses a change while the
 * others still switch, unknown or foreign sessions are never started or reopened, and a restart
 * reopens a session only when this workspace's job log names it, without claiming its old pick.
 */
import {afterEach,expect,it} from 'vitest'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {Independent} from '../src/independent.ts'
import {createBroker} from '../src/broker.ts'
import {JobStore} from '../src/store.ts'
import {TERMINAL,type Handle} from '../src/protocol.ts'

/** The real, already built ACP host: the file T3 starts. */
const HOST=fileURLToPath(new URL('../lib/acp-host.js',import.meta.url))
const dirs:string[]=[]
function space(){
 const base=realpathSync.native(mkdtempSync(join(tmpdir(),'hb-routing-')));dirs.push(base)
 const root=join(base,'work'),state=join(base,'state'),other=join(base,'other')
 for(const dir of [root,state,other])mkdirSync(dir)
 return {root,state,other,acp:join(state,'acp')}
}
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true,maxRetries:3})})
/** The broker's job-log scope for a workspace. */
const scopeOf=(root:string)=>'isolated:'+createHash('blake2s256').update(root).digest('hex')
const adapter=(root:string,state:string,ownsSession?:(id:string)=>boolean)=>
 new Independent({root,state,hostPath:HOST,onExit:()=>{},ownsSession})
/** One prompt straight on the adapter, as the runner sends it. */
async function ask(ind:Independent,id:string,text:string){
 const events:[string,unknown][]=[]
 const done=await ind.run(id,text,new AbortController().signal,(type,data)=>{events.push([type,data])})
 return {...done,events}
}
/** Model work in the host's own session journal: turns, steps, model requests and messages. */
function modelWork(acp:string){
 const dir=join(acp,'sessions'),out:Record<string,number>={}
 for(const file of readdirSync(dir,{recursive:true}) as string[]){
   if(!file.endsWith('.jsonl'))continue
   const rows=readFileSync(join(dir,file),'utf8').trim().split('\n').map(line=>JSON.parse(line) as {id?:string;type:string})
   out[rows[0]!.id!]=rows.filter(row=>/^(?:turn\/start|step\/start|request\/header|user\/message|assistant\/message)$/.test(row.type)).length
 }
 return out
}
type Job={id:string;state:string;sessionId:string;result:string}
async function finish(call:Handle,id:string){
 for(let after=0,i=0;i<60;i++){
   const reply=await call({kind:'wait',id,after,timeoutMs:1000}) as {job:Job;cursor:number}
   if(TERMINAL.has(reply.job.state)){expect(reply.job).toMatchObject({state:'completed'});return reply.job}
   after=reply.cursor
 }
 throw Error('JOB_DID_NOT_FINISH')
}
const submit=async(call:Handle,requestId:string,text:string,sessionId?:string)=>
 finish(call,(await call({kind:'submit',requestId,text,...sessionId?{sessionId}:{}}) as Job).id)

it('keeps each named pick on its own session while sessions run in parallel; busy refuses only itself',async()=>{
 const {root,acp}=space()
 const ind=adapter(root,acp,()=>false)
 try{
   const [a,b,c]=[await ind.acquire(),await ind.acquire(),await ind.acquire()]
   expect(await ind.route('ollama',a)).toMatchObject({sessionId:a,fixed:'ollama',sessionPick:'ollama',nextPick:'ollama',defaultPick:'auto',pickRetention:'process'})
   expect(await ind.route('go',b)).toMatchObject({sessionId:b,fixed:'go',sessionPick:'go',nextPick:'go',defaultPick:'auto'})
   const plain=await ind.route(undefined,c)
   expect(plain).toMatchObject({sessionId:c,mode:'balanced',sessionPick:null,nextPick:'auto',attempts:[]})
   expect(plain.fixed).toBeUndefined()

   const runA=ask(ind,a,'甲：并行隔离模拟。'),runB=ask(ind,b,'乙：并行隔离模拟。')
   await expect(ind.route('go',a)).rejects.toThrow('SESSION_BUSY')
   await expect(ind.route('ollama',b)).rejects.toThrow('SESSION_BUSY')
   // An idle session still switches, and a busy one can still be read.
   expect(await ind.route('ollama',c)).toMatchObject({sessionId:c,fixed:'ollama',sessionPick:'ollama'})
   expect(await ind.route(undefined,a)).toMatchObject({sessionId:a,sessionPick:'ollama'})
   const [doneA,doneB]=await Promise.all([runA,runB])
   expect(doneA.text).toContain('Ollama');expect(doneA.text).not.toContain('OpenCode Go')
   expect(doneB.text).toContain('OpenCode Go');expect(doneB.text).not.toContain('Ollama')
   expect(doneA.events).toContainEqual(['route',expect.objectContaining({active:'ollama'})])
   expect(doneB.events).toContainEqual(['route',expect.objectContaining({active:'go'})])
   expect(doneA.events).not.toContainEqual(['route',expect.objectContaining({active:'go'})])
   // Each session's attempt log holds only its own turn; reading or setting c sent no prompt.
   expect((await ind.route(undefined,a)).attempts.map(x=>[x.route,x.state])).toEqual([['ollama','ok']])
   expect((await ind.route(undefined,b)).attempts.map(x=>[x.route,x.state])).toEqual([['go','ok']])
   expect((await ind.route(undefined,c)).attempts).toEqual([])
   // The bridge default never moved; a session without a pick of its own still runs on it.
   expect(await ind.route()).toMatchObject({defaultPick:'auto'})
   expect((await ask(ind,await ind.acquire(),'丙：默认线路。')).text).toContain('OpenCode Go')
 }finally{await ind.dispose()}
},30_000)

it('orders a named pick and a prompt on one session: sent first lands first, arriving late is refused',async()=>{
 const {root,acp}=space()
 const ind=adapter(root,acp,()=>false)
 try{
   const [a,b]=[await ind.acquire(),await ind.acquire()]
   const landing=ind.route('ollama',a)
   await new Promise(resolve=>setImmediate(resolve))
   const first=ask(ind,a,'先改后问。')
   expect(await landing).toMatchObject({sessionId:a,fixed:'ollama',sessionPick:'ollama'})
   expect((await first).text).toContain('Ollama')
   // This pick passes the first check, but the prompt takes the session before the pick is sent.
   const late=ind.route('go',b)
   const second=ask(ind,b,'先问后改。')
   await expect(late).rejects.toThrow('SESSION_BUSY')
   expect((await second).text).toContain('OpenCode Go')
   expect(await ind.route(undefined,b)).toMatchObject({sessionPick:null,nextPick:'auto'})
 }finally{await ind.dispose()}
},30_000)

it('keeps the unnamed route as the bridge-wide default and never lets it override a named pick',async()=>{
 const {root,acp}=space()
 const ind=adapter(root,acp,()=>false)
 try{
   // As before: first use opens one session for the view and sends no prompt.
   const first=await ind.route()
   expect(first).toMatchObject({simulation:true,mode:'balanced',defaultPick:'auto',sessionPick:null,nextPick:'auto',attempts:[]})
   const s=first.sessionId
   expect(await ind.route('go')).toMatchObject({sessionId:s,fixed:'go',defaultPick:'go',nextPick:'go'})
   const own=await ind.acquire()
   expect(await ind.route('go',own)).toMatchObject({sessionId:own,fixed:'go',sessionPick:'go',defaultPick:'go'})
   // `own` is now the latest session: the new default is recorded, its own pick is left alone.
   expect(await ind.route('ollama')).toMatchObject({sessionId:own,fixed:'go',sessionPick:'go',nextPick:'go',defaultPick:'ollama'})
   // s has no pick of its own: its host view still shows go until its next prompt applies the default.
   expect(await ind.route(undefined,s)).toMatchObject({sessionId:s,fixed:'go',sessionPick:null,nextPick:'ollama'})
   const fresh=await ind.acquire()
   const runs=[ask(ind,s,'默认线路。'),ask(ind,own,'自选线路。'),ask(ind,fresh,'新会话。')]
   // As before, the default does not change while any turn runs; reading it still works.
   await expect(ind.route('auto')).rejects.toThrow('SESSION_BUSY')
   expect(await ind.route()).toMatchObject({sessionId:fresh,defaultPick:'ollama'})
   const [rs,ro,rf]=await Promise.all(runs)
   expect(rs.text).toContain('Ollama');expect(ro.text).toContain('OpenCode Go');expect(rf.text).toContain('Ollama')
 }finally{await ind.dispose()}
},30_000)

it('refuses unknown, malformed or unowned session names before starting or reopening anything',async()=>{
 const {root,acp}=space()
 const ind=adapter(root,acp,()=>false)
 try{
   for(const id of ['unknown-session','../escape','a/b','x'.repeat(101),'']){
     await expect(ind.route('go',id)).rejects.toThrow('UNKNOWN_SESSION')
     await expect(ind.route(undefined,id)).rejects.toThrow('UNKNOWN_SESSION')
   }
   await expect(ind.route('official' as never,'unknown-session')).rejects.toThrow('INVALID_ROUTE')
   expect(ind.health()).toMatchObject({connected:false,openSessions:0})
   const s=await ind.acquire()
   await expect(ind.route('official' as never,s)).rejects.toThrow('INVALID_ROUTE')
   expect(await ind.route(undefined,s)).toMatchObject({sessionId:s,sessionPick:null,mode:'balanced'})
   expect(ind.health().openSessions).toBe(1)
 }finally{await ind.dispose()}
 // With no ownership journal at all, a name reopens nothing.
 const bare=adapter(root,acp)
 try{
   await expect(bare.route('go','some-session')).rejects.toThrow('UNKNOWN_SESSION')
   expect(bare.health()).toMatchObject({connected:false,openSessions:0})
 }finally{await bare.dispose()}
},30_000)

it('after a restart reopens a named session only when this workspace job log owns it, and restores no pick',async()=>{
 const {root,state,other,acp}=space()
 // A real broker writes the job log (which session each job ran in) and the host journal.
 const before=createBroker({root,state,hostPath:HOST})
 let a='',b=''
 try{
   const done=await Promise.all(['alpha','beta'].map(requestId=>submit(before.handle,requestId,'记录会话 '+requestId)))
   ;[a,b]=done.map(job=>job.sessionId)
   expect(a).not.toBe(b)
   expect(await before.handle({kind:'route',sessionId:a,pick:'ollama'})).toMatchObject({sessionId:a,fixed:'ollama',sessionPick:'ollama'})
 }finally{await before.close()}
 const oneTurn=modelWork(acp)
 expect(oneTurn[a]).toBeGreaterThan(0)

 const store=new JobStore(join(state,'tasks.sqlite'))
 const ind=adapter(root,acp,id=>store.ownsSession(scopeOf(root),id))
 try{
   await expect(ind.route('go','never-journaled')).rejects.toThrow('UNKNOWN_SESSION')
   expect(ind.health().connected).toBe(false)
   // The job log names a: it is reopened for the read and closed again. Its old pick is not claimed.
   expect(await ind.route(undefined,a)).toMatchObject({sessionId:a,mode:'balanced',sessionPick:null,nextPick:'auto',defaultPick:'auto',pickRetention:'process',attempts:[]})
   expect(ind.health()).toMatchObject({connected:true,openSessions:0})
   expect(await ind.route('ollama',a)).toMatchObject({sessionId:a,fixed:'ollama',sessionPick:'ollama',nextPick:'ollama'})
   expect(await ind.route(undefined,b)).toMatchObject({sessionId:b,sessionPick:null,nextPick:'auto'})
   expect(ind.health().openSessions).toBe(0)
   // A job arriving during a reopen-to-read keeps its session open.
   const [read,taken]=await Promise.all([ind.route(undefined,b),ind.acquire(b)])
   expect(read).toMatchObject({sessionId:b,sessionPick:null})
   expect(taken).toBe(b)
   expect(ind.health().openSessions).toBe(1)
   // The pick still reaches a's next turn although its reopened session was closed in between.
   const [ra,rb]=await Promise.all([ask(ind,await ind.acquire(a),'接续甲。'),ask(ind,taken,'接续乙。')])
   expect(ra.text).toContain('Ollama');expect(rb.text).toContain('OpenCode Go')
 }finally{await ind.dispose();store.close()}
 // Exactly one more turn each: reading, setting and reopening never prompted the model.
 const twoTurns=modelWork(acp)
 expect(twoTurns).toEqual({[a]:2*oneTurn[a]!,[b]:2*oneTurn[b]!})

 // Another workspace sharing this state never reopens them: its job log does not name them,
 // and even a journal that wrongly claimed them meets the host's own workspace check.
 const otherStore=new JobStore(join(state,'tasks.sqlite'))
 const foreign=adapter(other,acp,id=>otherStore.ownsSession(scopeOf(other),id))
 const lying=adapter(other,acp,()=>true)
 try{
   await expect(foreign.route('go',a)).rejects.toThrow('UNKNOWN_SESSION')
   expect(foreign.health().connected).toBe(false)
   await expect(lying.route('go',a)).rejects.toThrow('UNKNOWN_SESSION')
   expect(lying.health().openSessions).toBe(0)
 }finally{await foreign.dispose();await lying.dispose();otherStore.close()}
 expect(modelWork(acp)).toEqual(twoTurns)
},45_000)

it('broker: bridge_route names a session over the command surface; the unnamed default flow is unchanged',async()=>{
 const {root,state}=space()
 const broker=createBroker({root,state,hostPath:HOST})
 const call=broker.handle
 try{
   const [a,b]=await Promise.all(['alice','bob'].map(requestId=>submit(call,requestId,'隔离会话 '+requestId)))
   await expect(call({kind:'route',sessionId:'unknown-session',pick:'ollama'})).rejects.toThrow('UNKNOWN_SESSION')
   expect(await call({kind:'route',sessionId:a!.sessionId,pick:'ollama'})).toMatchObject({sessionId:a!.sessionId,fixed:'ollama'})
   expect(await call({kind:'route',sessionId:b!.sessionId,pick:'go'})).toMatchObject({sessionId:b!.sessionId,fixed:'go'})
   const ends=await Promise.all([a!,b!].map((s,i)=>submit(call,'next-'+i,'分会话接续',s.sessionId)))
   expect(ends.map(job=>job.sessionId)).toEqual([a!.sessionId,b!.sessionId])
   expect(ends[0]!.result).toContain('Ollama');expect(ends[1]!.result).toContain('OpenCode Go')
   expect(await call({kind:'route'})).toMatchObject({defaultPick:'auto',simulation:true})
   // The demo's unnamed switch still sets the default for sessions without a pick of their own.
   expect(await call({kind:'route',pick:'ollama'})).toMatchObject({defaultPick:'ollama',simulation:true})
   expect((await submit(call,'switch','只验证模拟线路切换。')).result).toContain('Ollama')
   expect((await submit(call,'kept','仍用自选。',b!.sessionId)).result).toContain('OpenCode Go')
 }finally{await broker.close()}
},45_000)
