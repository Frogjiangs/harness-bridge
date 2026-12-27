import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Route, SimScenario } from './contracts.ts'
import { names } from './view.ts'

/** The fixed metering sample every completed in-process request reports: 10,000 uncached
 * plus 40,000 cache-read input (the 50k input example) and 3,000 output. It prices the
 * simulated receipt (off-peak official ¥0.0228). It is not the size of any conversation,
 * so the native host only receives a projection of it (see host-usage.ts). */
export const SIM_USAGE: Readonly<TokenUsage> = Object.freeze({inputTokens:10000,cacheReadTokens:40000,outputTokens:3000})

export function failure(code:string, message:string, status?:number):StreamChunk {
  return {type:'finish',reason:{kind:'error',failure:{code,message,...(status===undefined?{}:{status})}}}
}

/** No connection options, headers or user messages can reach an endpoint. */
export async function* simulatedResponse(route: Route, scenario:SimScenario, signal?:AbortSignal):AsyncGenerator<StreamChunk> {
  signal?.throwIfAborted()
  if (scenario==='refusal' && route==='go'){
    yield failure('RATE_LIMIT','模拟上游拒绝：尚未受理',429)
    return
  }
  const text='[隔离模拟 · '+names[route]+'] 本次只验证线路选择、流和计量，未向外部服务发送消息。'
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text:text.slice(0,12)}
  if (scenario==='interrupted'){
    yield failure('TRANSPORT','模拟中断：已有输出，不自动重放')
    return
  }
  signal?.throwIfAborted()
  yield {type:'text-delta',index:0,text:text.slice(12)}
  yield {type:'block-end',index:0,block:{type:'text',text}}
  yield {type:'usage',usage:{...SIM_USAGE}}
  yield {type:'finish',reason:{kind:'stop'}}
}
