/**
 * H02 · 检查器自检：给 Runner 植入一个已知错误（恢复时把可能已发出的任务标成未发送），性质测试必须报出来；
 * 并打印默认种子实际走到的结局分布，证明步骤真的到达发送、各种结局与重启。
 */
import {describe,expect,it,vi} from 'vitest'
import {Runner} from '../../../../src/runner.ts'
import {ops,play,stats} from './model.ts'

describe('H02 checker self-test',()=>{
  it('reaches sends, every outcome and restarts on the default seeds',async()=>{
    for(const k of Object.keys(stats))delete stats[k]
    for(let seed=1;seed<=12;seed++)await play(ops(seed,80))
    console.log('[H02] 默认种子结局分布',JSON.stringify(stats))
    expect(stats.runs).toBeGreaterThan(10)
    expect(stats.restarts).toBeGreaterThan(0)
    expect(Object.keys(stats).filter(k=>k.startsWith('uncertain/')).length).toBeGreaterThan(1)
    expect(stats['completed/']??0).toBeGreaterThan(0)
  })
  it('catches a planted defect: recovery that marks a sent job NOT_SENT',async()=>{
    const real=Object.getOwnPropertyDescriptor(Runner.prototype,'recover')!.value as (this:Runner)=>void
    const spy=vi.spyOn(Runner.prototype,'recover').mockImplementation(function(this:Runner){
      const db=(this as unknown as {db:{listActive(n:number,s:string):Array<{id:string}>;transition(...a:unknown[]):unknown}}).db
      for(const j of db.listActive(1000,this.scope))db.transition(this.scope,j.id,['running','cancelling'],'cancelled',{error:'NOT_SENT'})
      real.call(this)
    })
    let hit:string|undefined
    for(let seed=1;seed<=60&&!hit;seed++)hit=await play(ops(seed,80))
    spy.mockRestore()
    expect(hit).toMatch(/^R2-/)
  },60_000)
})
