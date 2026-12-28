import type {Context} from '@deepseek-ai/cordis'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {dshPath} from '@deepseek-ai/dsh-home-paths'
import {installSimulation} from '../vendor/smart-flash/host.ts'
import {Ledger} from '../vendor/smart-flash/ledger-store.ts'
import {JobStore} from './store.ts'
import {installDesktop} from './desktop.ts'
import {PROVIDER} from './protocol.ts'
import {guardedDesktop} from './activation.ts'

export const name='harness-bridge'
export const inject:string[]=[]
/** Isolated edition owns its synthetic adapter in the same plugin lifetime. Loading on
 * top of an unknown adapter with the same public label must never grant it authority. */
export function apply(ctx:Context):void{
  guardedDesktop(ctx,startSimulation,true)
}
function startSimulation(ctx:Context):void{
  if(ctx.llm.listProviders().some(p=>p.id===PROVIDER||p.id.startsWith('sf-mock-')))
    throw Error('检测到同名模拟线路。请在独立测试配置中单独加载 Harness Bridge，不能覆盖原来的提供商。')
  const dir=dshPath('state','harness-bridge')
  mkdirSync(dir,{recursive:true,mode:0o700})
  const ledger=new Ledger(join(dir,'simulation.sqlite'))
  ctx.effect(()=>()=>ledger.close(),'bridge: release simulated wallet')
  const jobs=new JobStore(join(dir,'desktop-jobs.sqlite'))
  ctx.effect(()=>()=>jobs.close(),'bridge: close local jobs')
  const studio=installSimulation(ctx,ledger)
  installDesktop(ctx,studio,jobs)
}
