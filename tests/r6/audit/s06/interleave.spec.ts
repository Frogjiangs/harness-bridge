/**
 * S06 · 0.2.19 多会话随机交错（model.ts）。默认 300 个种子分三段；放大：S06_SEEDS=起点:个数 S06_STEPS=步数。
 * 失败时把种子缩到最短步骤并打印（S06_SHRINK=0 关掉缩短，S06_ALL=1 收集所有失败种子）。
 */
import {describe,expect,it} from 'vitest'
import {ops,play,shrink,stats} from './model.ts'

const [from,count]=(process.env.S06_SEEDS??'1:300').split(':').map(Number) as [number,number]
const STEPS=Number(process.env.S06_STEPS??70)
const PARTS=3

describe('S06 多会话随机交错',()=>{
  for(let part=0;part<PARTS;part++){
    const start=from+Math.floor(count*part/PARTS),end=from+Math.floor(count*(part+1)/PARTS)
    it(`种子 ${start}–${end-1}：每个不变量都守住`,async()=>{
      const found:string[]=[]
      for(let seed=start;seed<end;seed++){
        const steps=ops(seed,STEPS)
        const out=await play(steps)
        if(!out)continue
        const code=out.slice(0,out.indexOf(' '))
        const min=process.env.S06_SHRINK==='0'?steps:await shrink(steps,code)
        const trace:string[]=[]
        const again=await play(min,trace)
        found.push(`seed ${seed}: ${out}\n  最短 ${min.length} 步 → ${again}\n  steps=${JSON.stringify(min)}\n  ${trace.join('\n  ')}`)
        if(process.env.S06_ALL!=='1')break
      }
      expect(found.join('\n')).toBe('')
      // 步骤确实走到了发送、新建工作会话与重启。
      expect(stats.runs??0).toBeGreaterThan(0)
      expect(stats.workers??0).toBeGreaterThan(0)
    },Number(process.env.S06_TIMEOUT_MS??600_000))
  }
})
