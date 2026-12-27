/**
 * R6 · H02 任务状态机与账本的随机交错性质测试。默认跑固定的小规模种子（10 秒内）；
 * 放大：H02_SEEDS=起点:个数 H02_STEPS=步数。失败时把种子缩到最短步骤并打印。
 */
import {describe,expect,it} from 'vitest'
import {ops,play,shrink} from './model.ts'

const [from,count]=(process.env.H02_SEEDS??'1:12').split(':').map(Number) as [number,number]
const STEPS=Number(process.env.H02_STEPS??80)

describe('H02 random interleavings',()=>{
  it('keeps every invariant on the fixed seeds',async()=>{
    const found:string[]=[]
    for(let seed=from;seed<from+count;seed++){
      const steps=ops(seed,STEPS)
      const out=await play(steps)
      if(!out)continue
      const code=out.slice(0,out.indexOf(' '))
      const min=process.env.H02_SHRINK==='0'?steps:await shrink(steps,code)
      const trace:string[]=[]
      const again=await play(min,trace)
      found.push(`seed ${seed}: ${out}\n  最短 ${min.length} 步 → ${again}\n  steps=${JSON.stringify(min)}\n  ${trace.join('\n  ')}`)
      if(process.env.H02_ALL!=='1')break
    }
    expect(found.join('\n')).toBe('')
  },Number(process.env.H02_TIMEOUT_MS??60_000))
})
