/**
 * R6 · B03 · Another OS process holds the journal's write lock, as a second writer would. A batch cancel still
 * answers every id on its own: an entry whose cancel could not be written fails alone and changes nothing
 * anywhere (journal, queue, abort signal), reads go on, and the same batch succeeds once the lock is gone.
 */
import {randomUUID} from 'node:crypto'
import {afterEach,expect,it} from 'vitest'
import {OWNER,batch,labelsOf,settle,single,summary} from './manual.ts'
import {OwnerProcess,cleanup,journalFile,reopen,rows} from './kit.ts'

afterEach(cleanup)

it('under another process’s write lock a batch cancel fails only the entries it could not write, reports no cancel it did not record, and retries cleanly',async()=>{
  const file=journalFile()
  const {db,backend,runner:A}=reopen(file,{maxActive:2,slow:['s-slow'],store:{busyTimeoutMs:50}})
  const id:Record<string,string>={}
  id['obey.done']=A.submit('rq-done','obey.done','s-a').id
  await settle();backend.finish('obey.done');await settle()
  id['obey.run']=A.submit('rq-run','obey.run','s-b').id
  id['obey.acq']=A.submit('rq-acq','obey.acq','s-slow').id
  id['obey.q1']=A.submit('rq-q1','obey.q1','s-c').id
  id.ghost=randomUUID()
  await settle()
  const labels=labelsOf(id),list=['obey.run','obey.done','ghost','obey.acq','obey.q1'].map(label=>id[label]!)
  const live=[['obey.run','running'],['obey.done','completed'],['ghost','UNKNOWN_JOB'],['obey.acq','queued'],['obey.q1','queued']]
  expect(summary(await batch(A,'status',list,OWNER),labels)).toEqual(live)
  const writer=await OwnerProcess.start(file,{scopes:[]})
  await writer.call('lock')
  const before=rows(db,'A',list)
  expect(summary(await batch(A,'cancel',list,OWNER),labels)).toEqual([
    ['obey.run','ITEM_FAILED'],['obey.done','completed'],['ghost','UNKNOWN_JOB'],['obey.acq','ITEM_FAILED'],['obey.q1','ITEM_FAILED'],
  ])
  // Unwritten is undone: the same rows, no abort, the acquisition and the queue as they were.
  expect(rows(db,'A',list)).toEqual(before)
  expect(backend.log.filter(line=>line.startsWith('abort:'))).toEqual([])
  expect(backend.aborted('obey.run')).toBe(false)
  // The single form fails the same way, with the journal's own error, which a batch entry withholds.
  expect(await single(A,'cancel',id['obey.run']!,OWNER)).toMatchObject({ok:false,cause:{name:'JobStoreError',code:'unavailable'}})
  // Reads are not blocked by the writer.
  expect(summary(await batch(A,'status',list,OWNER),labels)).toEqual(live)
  await writer.call('unlock')
  expect(summary(await batch(A,'cancel',list,OWNER),labels)).toEqual([
    ['obey.run','cancelling'],['obey.done','completed'],['ghost','UNKNOWN_JOB'],['obey.acq','cancelled:NOT_SENT'],['obey.q1','cancelled:NOT_SENT'],
  ])
  await settle();backend.grant('s-slow');await settle()
  expect(summary(await batch(A,'status',list,OWNER),labels)).toEqual([
    ['obey.run','cancelled'],['obey.done','completed'],['ghost','UNKNOWN_JOB'],['obey.acq','cancelled:NOT_SENT'],['obey.q1','cancelled:NOT_SENT'],
  ])
  expect(backend.sent()).toEqual(['run:obey.done','run:obey.run'])
  await writer.kill()
})
