/** R6 B03: a session binding applies to the whole job API, including queued work. */
import {afterEach,expect,it} from 'vitest'
import {jobs} from '../../../src/job-api.ts'
import {batch,desk,settle,single} from './manual.ts'
import {cleanup,journalFile,reopen} from './kit.ts'

afterEach(cleanup)
const PAIRED=desk('s-mine')

/** A job of session s-theirs, confirmed with an answer, on a runner a pairing bound to s-mine also uses. */
async function theirsAnswered(){
  const {runner,backend}=reopen(journalFile())
  const job=runner.submit('t-1','obey.t-1','s-theirs')
  await settle();backend.output('obey.t-1');backend.finish('obey.t-1');await settle()
  expect(runner.status(job.id)).toMatchObject({state:'completed',sessionId:'s-theirs',result:expect.stringContaining('answer')})
  return {runner,job}
}

it('(the promise) status and cancel, single and batch, answer UNKNOWN_JOB for another session’s recorded job on a desktop pairing',async()=>{
  const {runner,job}=await theirsAnswered()
  for(const kind of ['status','cancel'] as const){
    expect(await single(runner,kind,job.id,PAIRED)).toMatchObject({ok:false,error:'UNKNOWN_JOB'})
    expect((await batch(runner,kind,[job.id],PAIRED)).items).toEqual([{id:job.id,ok:false,error:'UNKNOWN_JOB'}])
  }
})

it('B03-D1 · another session’s queued task cannot be cancelled',async()=>{
  const {runner}=reopen(journalFile())
  const busy=runner.submit('t-busy','obey.t-busy','s-theirs'),next=runner.submit('t-next','obey.t-next','s-theirs')
  await settle()
  expect((await batch(runner,'cancel',[busy.id,next.id],PAIRED)).items).toEqual([
    {id:busy.id,ok:false,error:'UNKNOWN_JOB'},{id:next.id,ok:false,error:'UNKNOWN_JOB'},
  ])
})

it('B03-D2 · wait does not return another session’s job or answer',async()=>{
  const {runner,job}=await theirsAnswered()
  await expect(jobs(runner,{kind:'wait',id:job.id,timeoutMs:0},PAIRED)).rejects.toThrow('UNKNOWN_JOB')
})

it('B03-D2 · events does not return another session’s journal',async()=>{
  const {runner,job}=await theirsAnswered()
  await expect(jobs(runner,{kind:'events',id:job.id},PAIRED)).rejects.toThrow('UNKNOWN_JOB')
})

it('B03-D3 · list hides jobs owned by another session',async()=>{
  const {runner,job}=await theirsAnswered()
  const listed=await jobs(runner,{kind:'list'},PAIRED) as {id:string}[]
  expect(listed.map(entry=>entry.id)).not.toContain(job.id)
})
