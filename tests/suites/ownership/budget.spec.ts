import {afterEach,expect,it} from 'vitest'
import {MAX_BATCH} from '../../../src/protocol.ts'
import {OwnerProcess,cleanup,journalFile,reopen,rows} from '../recovery/kit.ts'
import {OWNER,batch,settle} from '../recovery/manual.ts'

afterEach(cleanup)

it('the full batch has a single zero-wait policy, including acquiring and queued work on the default SQLite settings',async()=>{
  const file=journalFile(),{db,runner,backend}=reopen(file,{maxActive:2,slow:['slow']})
  const ids=Array.from({length:MAX_BATCH},(_,i)=>runner.submit('request-'+i,'obey.'+i,i===1?'slow':'one').id)
  await settle()
  expect(backend.log).toEqual(['acquire:one','acquire:slow','run:obey.0'])
  const writer=await OwnerProcess.start(file,{scopes:[]})
  await writer.call('lock')
  const before=rows(db,'A',ids),calls=[...backend.log],t=performance.now()
  const reply=await batch(runner,'cancel',ids,OWNER)
  expect(performance.now()-t).toBeLessThan(5000)
  expect(reply.items).toEqual(ids.map(id=>({id,ok:false,error:'ITEM_FAILED'})))
  expect(rows(db,'A',ids)).toEqual(before)
  expect(backend.log).toEqual(calls)
  await writer.call('unlock')
  const retried=await batch(runner,'cancel',ids,OWNER)
  expect(retried.items.map(x=>x.ok&&x.value.state)).toEqual(ids.map((_,i)=>i===0?'cancelling':'cancelled'))
  backend.grant('slow');await settle()
  expect(backend.sent()).toEqual(['run:obey.0'])
  expect(ids.every(id=>runner.status(id).state==='cancelled')).toBe(true)
})
