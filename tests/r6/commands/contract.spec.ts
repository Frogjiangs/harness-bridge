/**
 * A05 · status/cancel addressing at the shared boundary (assertCommand): the original single
 * `id` form is untouched, `ids` is a bounded distinct batch, the two never mix, and every
 * refusal keeps the code BAD_COMMAND while naming the broken rule.
 */
import {describe,expect,it} from 'vitest'
import {assertCommand} from '../../../src/commands.ts'
import {MAX_BATCH} from '../../../src/protocol.ts'

const ids=(n:number,prefix='job-')=>Array.from({length:n},(_,i)=>`${prefix}${i}`)
function refusal(value:unknown){
  try{assertCommand(value)}catch(error){return {message:(error as Error).message,code:(error as {code?:string}).code}}
  throw Error(`accepted ${JSON.stringify(value)}`)
}

describe('original single-id contract',()=>{
  it('accepts the same single forms as before and does not touch them',()=>{
    for(const c of [{kind:'status',id:'task:1'},{kind:'cancel',id:'a.b_c-d'},{kind:'status',id:'x'.repeat(100)}]){
      const v=Object.freeze({...c})
      assertCommand(v)
      expect(v).toEqual(c)
    }
  })

  it('refuses what it refused before with the same code',()=>{
    for(const value of [{kind:'status',id:'../wrong'},{kind:'status',id:''},{kind:'cancel',id:'x'.repeat(101)},
      {kind:'status',id:7},{kind:'cancel',id:'job',url:'http://x.invalid'},{kind:'status',id:'job',cwd:'C:\\'}]){
      expect(refusal(value).message).toBe('BAD_COMMAND')
    }
  })

  it('names the rule when neither form is given, keeping BAD_COMMAND',()=>{
    for(const value of [{kind:'status'},{kind:'cancel'},{kind:'status',id:undefined,ids:undefined}]){
      expect(refusal(value)).toEqual({message:'BAD_COMMAND',code:'ID_OR_IDS'})
    }
  })
})

describe('batch addressing',()=>{
  it(`accepts 1–${MAX_BATCH} distinct ids for status and cancel, and trace only on a single status`,()=>{
    for(const kind of ['status','cancel']){
      for(const n of [1,2,MAX_BATCH])expect(()=>assertCommand({kind,ids:ids(n)})).not.toThrow()
    }
    for(const trace of [true,false])expect(()=>assertCommand({kind:'status',id:'job-1',trace})).not.toThrow()
    const frozen=Object.freeze({kind:'status',ids:Object.freeze(ids(3))})
    assertCommand(frozen)
    expect(frozen).toEqual({kind:'status',ids:ids(3)})
  })

  it('refuses every illegal combination with BAD_COMMAND and the rule that was broken',()=>{
    const cases:Array<[unknown,string|undefined]>=[
      [{kind:'status',id:'job-1',ids:['job-2']},'ID_OR_IDS'],
      [{kind:'cancel',id:'job-1',ids:['job-1']},'ID_OR_IDS'],
      [{kind:'status',ids:[]},'BATCH_SIZE'],
      [{kind:'cancel',ids:ids(MAX_BATCH+1)},'BATCH_SIZE'],
      [{kind:'status',ids:'job-1'},'BATCH_SIZE'],
      [{kind:'status',ids:{0:'job-1',length:1}},'BATCH_SIZE'],
      [{kind:'status',ids:null},'BATCH_SIZE'],
      [{kind:'status',ids:['job-1','../other']},'BATCH_BAD_ID'],
      [{kind:'cancel',ids:['job-1',7]},'BATCH_BAD_ID'],
      [{kind:'status',ids:['ok','']},'BATCH_BAD_ID'],
      [{kind:'status',ids:['x'.repeat(101)]},'BATCH_BAD_ID'],
      [{kind:'status',ids:['job-1',,'job-2']},'BATCH_BAD_ID'],
      [{kind:'status',ids:['job-1','job-2','job-1']},'BATCH_DUPLICATE'],
      [{kind:'cancel',ids:['a','a']},'BATCH_DUPLICATE'],
      [{kind:'status',ids:['job-1'],trace:true},'TRACE_SINGLE_ONLY'],
      [{kind:'status',ids:['job-1'],trace:false},'TRACE_SINGLE_ONLY'],
      // Fields no form of status/cancel declares stay plain BAD_COMMAND, as before.
      [{kind:'cancel',id:'job-1',trace:true},undefined],
      [{kind:'status',id:'job-1',trace:'yes'},undefined],
      [{kind:'status',ids:['job-1'],requestId:'r'},undefined],
      [{kind:'cancel',ids:['job-1'],sessionId:'s-1'},undefined],
    ]
    for(const [value,code] of cases)expect(refusal(value),JSON.stringify(value)).toEqual({message:'BAD_COMMAND',code})
  })

  it('offers no other command a batch, and gives pairing no extended, remembered or send grant',()=>{
    for(const value of [{kind:'events',ids:['a']},{kind:'wait',ids:['a'],after:1},{kind:'wait',ids:['a'],until:'terminal'},
      {kind:'wait',id:'a',until:'any'},{kind:'list',ids:['a']},
      {kind:'submit',requestId:'r',text:'x',ids:['a']},{kind:'pair',alias:'local-1',extended:true},
      {kind:'pair',alias:'local-1',remembered:true},{kind:'pair',alias:'local-1',allowSend:true}]){
      expect(refusal(value).message,JSON.stringify(value)).toBe('BAD_COMMAND')
    }
  })
})
