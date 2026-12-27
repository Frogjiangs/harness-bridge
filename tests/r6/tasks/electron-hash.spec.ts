/**
 * R6 · A04 受理：Electron 自带的 BoringSSL 没有 blake2s256。模拟宿主在那里也必须能受理、去重和拒绝改参，
 * 不能因摘要算法直接抛错。这里用模块替身让 createHash('blake2s256') 像 Electron 一样失败，其余算法照常。
 */
import {afterEach,expect,it,vi} from 'vitest'
import {createHash} from 'node:crypto'
import {JobStoreError} from '../../../src/store.ts'
import {closeAll,harness,settle} from './kit.ts'

vi.mock('node:crypto',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:crypto')>()
  const createHash=((algorithm:string,...rest:unknown[])=>{
    if(algorithm.toLowerCase()==='blake2s256')throw new Error('Digest method not supported')
    return (actual.createHash as (...args:unknown[])=>ReturnType<typeof actual.createHash>)(algorithm,...rest)
  }) as typeof actual.createHash
  return {...actual,default:{...actual,createHash},createHash}
})

afterEach(closeAll)

it('accepts, dedupes and refuses a changed input where blake2s256 is unavailable',async()=>{
  expect(()=>createHash('blake2s256')).toThrow('Digest method not supported')
  const h=harness({simulation:true})
  const ack=h.runner.submit('e-1','work','sess-e')
  expect(ack).toMatchObject({state:'queued',simulation:true})
  expect(h.runner.submit('e-1','work','sess-e').id).toBe(ack.id)
  let code:string|undefined
  try{h.runner.submit('e-1','other work','sess-e')}catch(e){code=e instanceof JobStoreError?e.code:String(e)}
  expect(code).toBe('conflict')
  await settle()
  h.turn(0).finish('end_turn','ok')
  await settle()
  expect(h.runner.status(ack.id).state).toBe('completed')
  expect(h.runs()).toEqual(['sess-e'])
  // The live host never used blake2s256 and is unaffected.
  const live=harness({simulation:false,store:h.store,scope:'live'})
  expect(live.runner.submit('e-1','work','sess-e')).toMatchObject({state:'queued',simulation:false})
})
