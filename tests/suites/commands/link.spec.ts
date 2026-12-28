/**
 * A05 · batches across the real local link (encrypted named pipe, one private throwaway channel
 * per test; the default channel is never opened). The listener serves jobs() as a desktop
 * pairing does; the reply of a full batch must fit one frame, and a refused rule must reach the
 * far side as its code.
 */
import {randomBytes} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {afterEach,describe,expect,it} from 'vitest'
import {connectLocal,listenLocal,LocalLinkError,LOCAL_LINK_LIMITS,type LocalConnection} from '../../../src/local-link.ts'
import {jobs} from '../../../src/job-api.ts'
import {MAX_BATCH} from '../../../src/protocol.ts'
import type {Runner} from '../../../src/runner.ts'
import {closeAll,desk,kit,tick,type Item} from './kit.ts'

const cleanups:Array<()=>unknown>=[]
afterEach(async()=>{
  while(cleanups.length)await cleanups.pop()!()
  await closeAll()
})

async function link(runner:Runner,canWrite=true):Promise<LocalConnection>{
  const name=`a05-${process.pid}-${randomBytes(5).toString('hex')}`
  const listener=await listenLocal({name,onPair:async()=>true,
    handle:(_peer,body)=>jobs(runner,body,desk('bound',canWrite))})
  cleanups.push(()=>listener.close())
  const conn=await connectLocal({name,onCode:()=>undefined,timeoutMs:10_000})
  cleanups.push(()=>conn.close())
  return conn
}
async function complete(k:ReturnType<typeof kit>,runner:Runner,requestId:string,answer:string){
  const job=runner.submit(requestId,'work')
  await tick()
  k.turns.at(-1)!.finish('end_turn',answer)
  await tick()
  return job
}

describe('batches over the local link',()=>{
  it('carries the single-id replies unchanged and a mixed batch item by item',async()=>{
    const k=kit({maxActive:1})
    const a=k.runner('desktop:bound','bound')
    const done=await complete(k,a,'done','link answer')
    const running=a.submit('running','work')
    await tick()
    const queued=a.submit('queued','work')
    const conn=await link(a)
    expect(await conn.request({kind:'status',id:done.id})).toEqual(a.status(done.id))
    const reply=await conn.request({kind:'cancel',ids:[queued.id,'no-such-job',running.id,done.id]}) as {items:Item[]}
    expect(reply.items.map(item=>item.ok?item.value!.state:item.error)).toEqual(['cancelled','UNKNOWN_JOB','cancelling','completed'])
    const status=await conn.request({kind:'status',ids:[running.id,done.id]}) as {items:Item[]}
    expect(status.items.map(item=>item.value!.state)).toEqual(['cancelling','completed'])
  })

  it(`answers a full batch of ${MAX_BATCH} long answers within one frame, marking what it left out`,async()=>{
    const k=kit({maxActive:4})
    const a=k.runner('desktop:bound','bound')
    const answer='答'.repeat(15_000)
    const ids:string[]=[]
    for(let i=0;i<MAX_BATCH;i++)ids.push((await complete(k,a,`long-${i}`,answer)).id)
    // Every answer at once would not fit: this is what the budget is for.
    expect(Buffer.byteLength(JSON.stringify(ids.map(id=>a.status(id).result)))).toBeGreaterThan(LOCAL_LINK_LIMITS.maxFrameBytes)
    const conn=await link(a)
    const reply=await conn.request({kind:'status',ids}) as {items:Item[]}
    expect(reply.items.map(item=>item.id)).toEqual(ids)
    const full=reply.items.filter(item=>item.value!.result===answer)
    const omitted=reply.items.filter(item=>item.value!.resultOmitted===true)
    expect(full.length).toBeGreaterThan(0)
    expect(full.length+omitted.length).toBe(MAX_BATCH)
    for(const item of omitted)expect(item.value).not.toHaveProperty('result')
    expect((await conn.request({kind:'status',id:omitted.at(-1)!.id}) as {result:string}).result).toBe(answer)
  })

  it('refuses a broken rule on the far side with BAD_COMMAND and the rule as remoteCode; read-only cannot cancel',async()=>{
    const k=kit({maxActive:1})
    const a=k.runner('desktop:bound','bound')
    const running=a.submit('running','work')
    await tick()
    const conn=await link(a,false)
    for(const [body,rule] of [
      [{kind:'status',ids:[running.id,running.id]},'BATCH_DUPLICATE'],[{kind:'status',id:running.id,ids:[running.id]},'ID_OR_IDS'],
      [{kind:'cancel',ids:[]},'BATCH_SIZE'],[{kind:'status',ids:[running.id],trace:true},'TRACE_SINGLE_ONLY'],
    ] as const){
      const error=await conn.request(body).then(()=>{throw Error('accepted')},(e:unknown)=>e)
      expect(error).toBeInstanceOf(LocalLinkError)
      expect(error).toMatchObject({code:'E_LINK_REMOTE',message:'BAD_COMMAND',remoteCode:rule})
    }
    await expect(conn.request({kind:'cancel',ids:[running.id]})).rejects.toMatchObject({message:'READ_ONLY'})
    expect(a.status(running.id).state).toBe('running')
    const reply=await conn.request({kind:'status',ids:[running.id]}) as {items:Item[]}
    expect(reply.items[0]!.value!.state).toBe('running')
  })

  it('keeps every batch cancellation receipt when already completed jobs have large UTF-8 results',async()=>{
    const k=kit({maxActive:1,cancelMs:20})
    const a=k.runner('desktop:bound','bound')
    const answer='答'.repeat(15_000)
    const ids:string[]=[]
    for(let i=0;i<24;i++)ids.push((await complete(k,a,`finished-${i}`,answer)).id)
    const pending=a.submit('still-in-flight','work')
    await tick()
    a.cancel(pending.id)
    await a.wait(pending.id,0,1000,'terminal')
    expect(a.status(pending.id).state).toBe('uncertain')
    ids.push(pending.id,'no-such-job')
    const conn=await link(a)
    const reply=await conn.request({kind:'cancel',ids}) as {items:Item[]}
    expect(reply.items.map(item=>item.id)).toEqual(ids)
    const completed=reply.items.slice(0,24)
    expect(completed.every(item=>item.ok&&item.value?.state==='completed')).toBe(true)
    const omitted=completed.filter(item=>item.value?.resultOmitted)
    expect(omitted.length).toBeGreaterThan(0)
    expect(omitted.every(item=>!Object.hasOwn(item.value!,'result'))).toBe(true)
    expect((await conn.request({kind:'status',id:omitted[0]!.id}) as {result:string}).result).toBe(answer)
    expect(reply.items[24]).toMatchObject({ok:true,value:{state:'uncertain',error:'CANCEL_NOT_CONFIRMED'}})
    expect(reply.items[25]).toMatchObject({ok:false,error:'UNKNOWN_JOB'})
    k.turns.at(-1)!.finish('cancelled')
  })

  it('never embeds full POSIX socket or directory paths in LocalLinkError messages (T3-4)',()=>{
    const src=readFileSync(fileURLToPath(new URL('../../../src/local-link.ts',import.meta.url)),'utf8')
    expect(src).not.toMatch(/LocalLinkError\([^)]*\$\{(?:path|folder|dir|base)\}/)
  })
})
