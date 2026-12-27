/**
 * C02 · H10 rewrote the lost-receipt guidance: "bridge_list({requestId}) 返回 [] 表示没有登记，
 * 可用同一 requestId 和相同文本再提交一次，同号只登记一次，不会重复执行". The journal keys a
 * requestId per desktop session (scope live:<session>, job-api belongs()), so after T3 is
 * re-paired to another session the lookup is [] and the "safe" resubmission runs the task again.
 * Red = finding open.
 */
import {describe,expect,it} from 'vitest'
import {Runner,type Backend} from '../../../../src/runner.ts'
import {JobStore} from '../../../../src/store.ts'
import {jobs} from '../../../../src/job-api.ts'

describe('C02 · lost receipt, then a re-pair to another session',()=>{
  it('following the [] guidance does not run the same requestId twice',async()=>{
    const store=new JobStore(':memory:')
    const runs:string[]=[]
    const backend:Backend={async acquire(s){return s!},run:async(s,text)=>{runs.push(`${s}:${text}`);return {stopReason:'end_turn',text:'done'}}}
    const a=new Runner(store,'live:s-a',backend,{maxActive:1,timeoutMs:60_000,session:'s-a'})
    const b=new Runner(store,'live:s-b',backend,{maxActive:1,timeoutMs:60_000,session:'s-b'})
    const opts=(sessionId:string)=>({canWrite:true,desktop:true,live:true,sessionId,route:async()=>({})})
    // T3 submitted on session A; the reply was lost (E_LINK_CLOSED) but the task ran.
    await jobs(a,{kind:'submit',requestId:'fix-login',text:'修好登录'},opts('s-a'))
    await new Promise(r=>setTimeout(r,50))
    // The owner re-paired T3 from session B. Cross-session resubmission with the same requestId is refused.
    const found=await jobs(b,{kind:'list',requestId:'fix-login'},opts('s-b'))
    expect(found).toEqual([])
    await expect(jobs(b,{kind:'submit',requestId:'fix-login',text:'修好登录'},opts('s-b'))).rejects.toThrow('REQUEST_USED_ELSEWHERE')
    await new Promise(r=>setTimeout(r,50))
    await a.stop();await b.stop();store.close()
    expect(runs,'the same requestId and text ran once per session').toHaveLength(1)
  })
})
