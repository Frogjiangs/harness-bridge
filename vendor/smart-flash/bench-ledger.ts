import type { Outcome } from './contracts.ts'
import type { Ledger } from './ledger-store.ts'
export type BudgetPort = Pick<Ledger,'snapshot'|'grant'|'revoke'|'reserve'|'finish'>

/** Volatile surrogate only for the disconnected HTML exhibit. No payment methods. */
export class PreviewLedger implements BudgetPort {
  private tasks = new Map<string, ReturnType<Ledger['snapshot']>>()
  private attempts = new Map<string, {taskId:string; amount:bigint; unknown:boolean}>()
  private seen = new Set<string>()
  private commands = new Map<string,number>()
  private row(id:string) {
    let s=this.tasks.get(id)
    if(!s){
      s={cap:0n,settled:0n,unknown:0n,held:0n,available:0n,version:0,active:false,frozen:false}
      this.tasks.set(id,s)
    }
    return s
  }
  snapshot(id:string) {
    const s=this.row(id)
    const remaining=s.cap-s.settled-s.held-s.unknown
    return {...s,available:s.active&&!s.frozen&&remaining>0n?remaining:0n}
  }
  grant(id:string,cap:bigint,commandId:string) {
    const s=this.row(id)
    const key=JSON.stringify([id,commandId])
    const prior=this.commands.get(key)
    if(prior!==undefined)return prior
    if(s.frozen || cap<=0n || cap < s.settled+s.held+s.unknown)throw Error('总额低于已有承诺')
    s.cap=cap;s.active=true
    this.commands.set(key,++s.version)
    return s.version
  }
  revoke(id:string){const s=this.row(id);s.active=false}
  reserve(id:string,v:number,key:string,amount:bigint) {
    const s=this.row(id)
    if(s.version!==v||amount<=0n||amount>this.snapshot(id).available||this.seen.has(key))return false
    this.seen.add(key);this.attempts.set(key,{taskId:id,amount,unknown:false});s.held+=amount
    return true
  }
  finish(key:string,result:Outcome,actual?:bigint){
    const a=this.attempts.get(key);if(!a)return
    const s=this.row(a.taskId)
    if(result==='settled'&&(actual===undefined||actual<0n))throw Error('没有有效实耗')
    if(a.unknown)s.unknown-=a.amount;else s.held-=a.amount
    if(result==='unknown'){a.unknown=true;s.unknown+=a.amount;return}
    this.attempts.delete(key)
    if(result==='settled'&&actual!==undefined){
      s.settled+=actual
      if(actual>a.amount){s.active=false;s.frozen=true}
    }
  }
}
