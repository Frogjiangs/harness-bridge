/**
 * N21 真机 · 异常 2：DSH 把自己注入的运行上下文（system-reminder）也记成 user/message（没有 source）。
 * 判断「用户在工作会话里说过话」只能数 source 为 user 的消息，否则续派第 2 笔必误报 OWNER_JOINED。
 */
import {describe,expect,it} from 'vitest'
import type {Context} from '@deepseek-ai/cordis'
import {dshWorkerHost} from '../../../src/workers.ts'

function ctxWith(events:unknown[]):Context{
  return {get:(name:string)=>name==='agents'?{get:()=>({session:{readEvents:async()=>events}})}:undefined} as unknown as Context
}

describe('工作会话里的用户消息只数真正由用户（或以用户身份由桥）发出的',()=>{
  it('跑过 1 笔的会话：1 条桥的消息 + 2 条 DSH 注入的上下文 → 1',async()=>{
    const host=dshWorkerHost(ctxWith([
      {type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'任务'}]}},
      {type:'user/message',data:{content:[{type:'text',text:'<system-reminder>…'}]}},
      {type:'user/message',data:{content:[{type:'text',text:'<system-reminder>…'}]}},
      {type:'assistant/message',data:{}},
    ]))
    expect(await host.userMessages!('t3-x')).toBe(1)
  })
  it('用户又说了一句 → 2（大于桥发过的 1 条，记为接管）',async()=>{
    const host=dshWorkerHost(ctxWith([
      {type:'user/message',data:{source:{kind:'user'}}},
      {type:'user/message',data:{}},
      {type:'user/message',data:{source:{kind:'user'}}},
    ]))
    expect(await host.userMessages!('t3-x')).toBe(2)
  })
})
