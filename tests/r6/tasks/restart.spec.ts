/**
 * R6 · A04 重启不重发：一个真实的 Node 进程持有任务、被强杀（不走 stop，不清理），下一个进程打开同一个
 * SQLite 文件接手。只用本机进程与临时目录；不联网、无模型、无账号、不碰日用库。
 */
import {afterEach,expect,it} from 'vitest'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {JobStore} from '../../../src/store.ts'
import type {JobTrace} from '../../../src/runner.ts'
import {closeAll,journal,onDisk} from './kit.ts'

afterEach(closeAll)

const OWNER=fileURLToPath(new URL('./fixtures/owner.ts',import.meta.url))
const SCOPE='a04-restart'

/** One owner process; resolves its single JSON report line. */
function owner(mode:'crash'|'restart',file:string){
  const child=spawn(process.execPath,['--experimental-transform-types','--no-warnings',OWNER,mode,file],
    {stdio:['ignore','pipe','pipe'],windowsHide:true})
  let out='',err=''
  child.stderr.setEncoding('utf8').on('data',(chunk:string)=>{err+=chunk})
  const exited=new Promise<{code:number|null;signal:NodeJS.Signals|null}>(resolve=>{
    child.once('exit',(code,signal)=>resolve({code,signal}))
  })
  const report=new Promise<unknown>((resolve,reject)=>{
    child.stdout.setEncoding('utf8').on('data',(chunk:string)=>{
      out+=chunk
      const end=out.indexOf('\n')
      if(end>=0)resolve(JSON.parse(out.slice(0,end)))
    })
    void exited.then(({code})=>reject(Error(`owner ${mode} exited (${code}) without a report: ${err.slice(0,2_000)}`)))
  })
  return {child,report,exited}
}

type View={id:string;state:string;error?:string;result?:string}
type Seen={
  replay:{done:View;hang:View;queued:View}
  changed:string;blocked:View;sendsBeforeReview:number;after:View;sends:number
  traces:{done:JobTrace;hang:JobTrace;queued:JobTrace}
}
const phases=(t:JobTrace)=>t.steps.map(s=>s.phase)
const ordered=(t:JobTrace)=>t.steps.every((s,i)=>i===0||s.at>=t.steps[i-1]!.at)

it('after a hard kill the next owner resends nothing: sent is uncertain and holds its session, queued is NOT_SENT, replays dedupe, timelines persist',async()=>{
  const file=journal()
  const first=owner('crash',file)
  const ids=await first.report as {done:string;hang:string;queued:string;sends:number}
  expect(ids.sends).toBe(2)
  first.child.kill('SIGKILL')
  await first.exited

  // What the killed process left behind: committed, still active, nobody to finish it.
  const left=new JobStore(file)
  try{
    expect(left.get(SCOPE,ids.done)?.state).toBe('completed')
    expect(left.get(SCOPE,ids.hang)).toMatchObject({state:'running',sessionId:'sess-a'})
    expect(left.get(SCOPE,ids.queued)?.state).toBe('queued')
  }finally{left.close()}

  const second=owner('restart',file)
  const seen=await second.report as Seen
  expect((await second.exited).code).toBe(0)
  expect(seen.replay.done).toMatchObject({id:ids.done,state:'completed',result:'answer for done'})
  expect(seen.replay.hang).toEqual({id:ids.hang,state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
  expect(seen.replay.queued).toEqual({id:ids.queued,state:'cancelled',error:'NOT_SENT'})
  expect(seen.changed).toBe('conflict')
  expect(seen.blocked).toMatchObject({state:'failed',error:'SESSION_MUST_RECONCILE'})
  // Nothing at all was sent before the owner's review: no replay, no recovery resend, no blocked job.
  expect(seen.sendsBeforeReview).toBe(0)
  expect(seen.after).toMatchObject({state:'completed',result:'answer for next'})
  expect(seen.sends).toBe(1)

  // Send and first output were stored by the killed process; the end by the next owner.
  const {done,hang,queued}=seen.traces
  expect(phases(done)).toEqual(['queued','running','first-output','completed'])
  expect(hang).toMatchObject({id:ids.hang,state:'uncertain',error:'PREVIOUS_OWNER_LOST'})
  expect(phases(hang)).toEqual(['queued','running','first-output','uncertain'])
  expect(queued).toMatchObject({id:ids.queued,state:'cancelled',error:'NOT_SENT'})
  expect(phases(queued)).toEqual(['queued','cancelled'])
  for(const t of [done,hang,queued]){expect(t.gap).toBeUndefined();expect(ordered(t)).toBe(true)}

  // The request text never reached the journal in either process.
  expect(onDisk(file)).not.toMatch(/INPUT-(?:ONE|TWO|THREE|FOUR|FIVE|EDITED)/)
},45_000)
