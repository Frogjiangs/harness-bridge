/**
 * A05 stdio fixture: the real serveMcp() over this process's stdin/stdout, served by jobs() on
 * a real Runner and an in-memory JobStore. The backend never reaches a model: one turn ends with
 * a fixed answer, the others stay in flight until the process ends. Seeded ids go to stderr as
 * `fixture:ready {json}`. `--read-only` serves a connection without send permission.
 */
import {Runner,type Backend} from '../../../../src/runner.ts'
import {JobStore} from '../../../../src/store.ts'
import {jobs} from '../../../../src/job-api.ts'
import {serveMcp} from '../../../../src/mcp.ts'

const store=new JobStore(':memory:')
let fresh=0
const ends:Array<(stopReason:string,text:string)=>void>=[]
const backend:Backend={
  async acquire(session){return session??`s-${++fresh}`},
  run(_session,_text,signal){
    return new Promise(resolve=>{
      ends.push((stopReason,text)=>resolve({stopReason,text}))
      signal.addEventListener('abort',()=>resolve({stopReason:'cancelled',text:''}),{once:true})
    })
  },
}
const a=new Runner(store,'stdio-a',backend,{maxActive:1,timeoutMs:60_000})
const b=new Runner(store,'stdio-b',backend,{maxActive:1,timeoutMs:60_000})
const settle=()=>new Promise<void>(resolve=>setImmediate(resolve))

const done=a.submit('done','work')
await settle()
ends.shift()!('end_turn','stdio fixture answer')
await settle()
const running=a.submit('running','work')
await settle()
const queued=a.submit('queued','work')
const other=b.submit('other','work')
await settle()

const canWrite=!process.argv.includes('--read-only')
process.stderr.write(`fixture:ready ${JSON.stringify({done:done.id,running:running.id,queued:queued.id,other:other.id})}\n`)
await serveMcp(command=>jobs(a,command,{canWrite,desktop:false,route:async()=>({})}),async()=>{
  await a.stop();await b.stop();store.close()
  process.stderr.write('fixture:closed\n')
})
