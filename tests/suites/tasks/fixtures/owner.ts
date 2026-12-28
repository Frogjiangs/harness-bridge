/**
 * A04 restart fixture: one bridge owner in its own Node process on a real SQLite journal.
 *
 *   crash <file>    completes one job, leaves one sent (with output) and one queued behind the single slot,
 *                   prints their ids, then idles until the test kills the process hard (no stop, no cleanup).
 *   restart <file>  the next owner: recover(), replays of all three requests, a changed replay, new work on
 *                   the held session before and after the owner's review; prints what it saw and exits.
 *
 * The backend only counts sends and answers locally: no network, model, account or desktop.
 * Run with: node --experimental-transform-types owner.ts <mode> <file>
 */
import {Runner,type Backend} from '../../../../src/runner.ts'
import {JobStore} from '../../../../src/store.ts'

const [mode,file]=process.argv.slice(2)
if((mode!=='crash'&&mode!=='restart')||!file)throw Error('usage: owner.ts crash|restart <file>')
const scope='a04-restart'
const store=new JobStore(file)
let sends=0
const backend:Backend={
  async acquire(session){return session??'s-fresh'},
  run(_session,text,_signal,emit){
    sends++
    emit('answer',{characters:text.length})
    if(text.startsWith('hang'))return new Promise(()=>{})
    return Promise.resolve({stopReason:'end_turn',text:`answer for ${text.split(' ')[0]}`})
  },
}
const runner=new Runner(store,scope,backend,{maxActive:1})
runner.recover()
const settled=new Set(['completed','failed','cancelled','uncertain'])
async function until(check:()=>boolean){
  for(let i=0;i<2_000&&!check();i++)await new Promise(resolve=>setTimeout(resolve,5))
  if(!check())throw Error('FIXTURE_TIMEOUT')
}
const view=(id:string)=>{const s=runner.status(id);return {id:s.id,state:s.state,error:s.error,result:s.result}}

if(mode==='crash'){
  const done=runner.submit('done-1','done INPUT-ONE','sess-a')
  await until(()=>runner.status(done.id).state==='completed')
  const hang=runner.submit('hang-1','hang INPUT-TWO','sess-a')
  const queued=runner.submit('queued-1','queued INPUT-THREE','sess-b')
  await until(()=>runner.status(hang.id).state==='running'&&runner.status(hang.id).lastSeq>=2)
  process.stdout.write(JSON.stringify({done:done.id,hang:hang.id,queued:queued.id,sends,pid:process.pid})+'\n')
  setInterval(()=>{},60_000)
}else{
  const replay={
    done:runner.submit('done-1','done INPUT-ONE','sess-a'),
    hang:runner.submit('hang-1','hang INPUT-TWO','sess-a'),
    queued:runner.submit('queued-1','queued INPUT-THREE','sess-b'),
  }
  let changed='accepted'
  try{runner.submit('hang-1','hang INPUT-EDITED','sess-a')}catch(e){changed=(e as {code?:string}).code??'error'}
  const blocked=runner.submit('next-1','next INPUT-FOUR','sess-a')
  await until(()=>settled.has(runner.status(blocked.id).state))
  const sendsBeforeReview=sends
  runner.acknowledge(replay.hang.id)
  const after=runner.submit('next-2','next INPUT-FIVE','sess-a')
  await until(()=>settled.has(runner.status(after.id).state))
  process.stdout.write(JSON.stringify({
    replay:{done:view(replay.done.id),hang:view(replay.hang.id),queued:view(replay.queued.id)},
    changed,blocked:view(blocked.id),sendsBeforeReview,after:view(after.id),sends,
    traces:{done:runner.trace(replay.done.id),hang:runner.trace(replay.hang.id),queued:runner.trace(replay.queued.id)},
  })+'\n')
  await runner.stop()
  store.close()
}
