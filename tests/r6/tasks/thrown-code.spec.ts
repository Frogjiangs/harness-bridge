/**
 * R6 · H04 — a message thrown by the backend is journalled as job.error only
 * when it is shaped like an error code; a bare number or word never reaches a
 * read-only link.
 */
import {afterEach,describe,expect,it} from 'vitest'
import {closeAll,harness,settle} from './kit.ts'

afterEach(async()=>{await closeAll()})

describe('a thrown backend message as job.error',()=>{
  it('keeps a code such as TRANSPORT_LOST and folds anything else into BACKEND_ERROR',async()=>{
    const h=harness()
    const cases:Array<[string,string]>=[
      ['TRANSPORT_LOST','TRANSPORT_LOST'],['123456','BACKEND_ERROR'],['TIMEOUT','BACKEND_ERROR'],
      ['_LEADING','BACKEND_ERROR'],['9_LIVES','BACKEND_ERROR'],[`A_${'B'.repeat(60)}`,'BACKEND_ERROR'],['token sk-123','BACKEND_ERROR'],
    ]
    for(const [i,[message,code]] of cases.entries()){
      const job=h.runner.submit(`r${i}`,'x',`sess-${i}`)
      await settle()
      h.turn(i).fail(Error(message))
      await settle()
      expect(h.runner.status(job.id).error,message).toBe(code)
    }
  })
})
