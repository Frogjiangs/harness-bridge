import type { StreamChunk,TokenUsage } from '@deepseek-ai/dsh-llm'
import { MODEL,ROUTES,SIM_PROVIDER,SMART_MODEL,SMART_PROVIDER,type Intent,type Lane,type Route,type SimScenario,type TaskKey,type Work } from './contracts.ts'
import { createSmartControl,type OwnerCommand } from './control.ts'
import { demoSnapshot,parseMeter,peak,quote,quoteMicro } from './meters.ts'
import { choose } from './dispatch.ts'
import { transfer } from './transfer.ts'
import { HealthBoard } from './health.ts'
import type { BudgetPort } from './bench-ledger.ts'
import type { ProjectPreferences, PreferencesValue, AutoMode } from './preferences-store.ts'
import { failure,simulatedResponse } from './mock.ts'
import { names,fixtures,modes,type AttemptView,type Command,type View } from './view.ts'

type Invocation=(r:Route,signal?:AbortSignal,license?:()=>boolean)=>AsyncIterable<StreamChunk>
/** Proven upper bounds of the real request; null = cannot be bounded, so never paid. */
export type Bounds={inputUpper:number|null;maxOutput:number}
const whole=(n:unknown):n is number=>Number.isSafeInteger(n)&&(n as number)>=0
type Bare<T>=T extends OwnerCommand? Omit<T,'generation'|'taskId'|'commandId'> : never
const poolId='official:CNY'
async function* one(c:StreamChunk):AsyncGenerator<StreamChunk>{yield c}
export interface ProjectPort {
  read():ProjectPreferences
  save(revision:number,value:PreferencesValue):ProjectPreferences
  modeAt(value:ProjectPreferences,at:number):AutoMode
}
export interface StatePort {
  read(sessionId:string): {revision:number;payload:string}|undefined
  write(sessionId:string,revision:number,payload:string):number
}
const supported=(r:unknown):r is Route=>ROUTES.includes(r as Route)
const units=(n:bigint)=>Number(n)/1e6
const fmt:Record<SimScenario,string>={
  normal:'订阅内按当前费率、额度与缓存选择。',busy:'Go 的并发位被占用，未耗尽订阅。',quota:'Go 周额度已用尽，不动用额外余额。',
  refusal:'Go 明确拒绝首个请求，允许一次安全接替。',interrupted:'流中断时若已有输出，不自动重发。',
  stale:'Go 上次快照已过期，不作为可用额度。',drift:'Go 目录不再映射 1214，已从候选中排除。',offline:'两个订阅入口均不可用，未授权不走官方。'
}

/** The host shares this object across sessions. No real service or account is referenced. */
export class SharedPool {
  readonly health = new HealthBoard()
  private pending=new Set<()=>void>()
  wake(){ for(const callback of [...this.pending])callback() }
  wait(signal:AbortSignal|undefined,ms:number){
    if(this.pending.size>=256)throw Error('模拟队列已达 256 项，请减少新工作。')
    signal?.throwIfAborted()
    return new Promise<void>((resolve,reject)=>{
      const done=()=>{
        clearTimeout(timer);this.pending.delete(done);signal?.removeEventListener('abort',done)
        if(signal?.aborted)reject(signal.reason);else resolve()
      }
      const timer=setTimeout(done,Math.max(1,ms))
      this.pending.add(done);signal?.addEventListener('abort',done,{once:true})
    })
  }
  flights:Record<Route,number>={go:0,ollama:0,official:0}
  holds:Record<Route,bigint>={go:0n,ollama:0n,official:0n}
  spent:Record<Route,bigint>={go:0n,ollama:0n,official:0n}
  capacity:Record<Route,number>={go:2,ollama:3,official:1}
  constructor(){
    for(const r of ROUTES)this.health.configure(r,{accountRef:'demo-'+r,initial:this.capacity[r],limit:this.capacity[r]})
  }
}

/** One owner-scoped simulation. Hosts must authenticate all command inputs before execute(). */
export class SessionRouter {
  private core:ReturnType<typeof createSmartControl>
  private key:TaskKey
  private serial?:boolean
  private scenario:SimScenario='normal'
  private rev=0
  private stepNo=0
  private message=fmt.normal
  private allowed:Route[]=[...ROUTES]
  private at=Date.parse('2026-12-15T14:00:00Z')
  private share=.5
  private ask=false
  private manual=false
  private active?:Route
  private readonly live=new Set<string>()
  private get running(){return this.live.size>0}
  get tasks(){return this.core.tasks}
  private log:AttemptView[]=[]
  private ids=new Set<string>()
  private announced=false
  private consumed=new Set<string>()
  private kept=false      // approved while idle: the next user turn continues this task
  private touched=false   // preference chosen while idle: applies to the next task
  private payable=true    // false for a turn no user (or own child) opened
  private project?:ProjectPreferences
  private override=false
  private approvedVersion=0
  private stateRev=0
  private ended=false
  private restored=false
  constructor(readonly sessionId:string,private ledger:BudgetPort,readonly pool:SharedPool=new SharedPool(),private prefs?:ProjectPort,private store?:StatePort){
    this.core=createSmartControl({rail:'sim',now:()=>this.at,
      auth:{principal:()=>({id:this.sessionId,role:'owner',channel:'owner-control'}),owns:(_,id)=>id===this.key.taskId},
      notify:c=>{if(c.kind==='start')this.announced=true},
      ledger:{
        grant:g=>{ if(g.state==='active')this.approvedVersion=this.ledger.grant(g.taskId,g.cap.micro,g.commandId) },
        reserve:(a,q)=>{
          const s=this.ledger.snapshot(a.taskId)
          if(!s.active||s.frozen||this.approvedVersion!==s.version||q.reserve?.currency!=='CNY'||a.route!=='official')return 'denied'
          return this.ledger.reserve(a.taskId,this.approvedVersion,a.id,q.reserve.micro)?'held':'denied'
        },
        finish:(id,r,m)=>this.ledger.finish(id,r,m),
        revoke:k=>{if(this.ledger.snapshot(k.taskId).active)this.ledger.revoke(k.taskId)}
      }})
    const saved=store?.read(sessionId)
    if(!saved){
      this.key=this.core.tasks.begin(sessionId)
      this.loadPreferences()
      this.persist()
    }else{
      const data=JSON.parse(saved.payload)
      if(data.version!==1||data.root!==sessionId)throw Error('不匹配的模拟会话记录')
      this.core.tasks.load(data.tasks)
      this.core.grants.load(data.grants)
      this.core.control.load(data.control)
      const key=this.core.tasks.current(sessionId)
      if(!key||key.taskId!==data.taskId)throw Error('不能确认上次任务归属')
      this.key=key;this.stateRev=saved.revision;this.restored=true
      this.rev=data.rev+1;this.stepNo=data.stepNo;this.serial=data.serial
      this.project=prefs?.read()
      this.share=this.project?.share??.5
      this.allowed=this.project?.allowed??[...ROUTES]
      // Recover money and identity, never a blanket authorization after restart.
      this.owner({kind:'revoke',poolId},crypto.randomUUID())
      this.message='已恢复上次任务与未结占用。重新批准前不使用官方。'
      this.persist()
    }
  }
  private persist(){
    if(!this.store||this.ended)return
    const state={version:1,root:this.sessionId,taskId:this.key.taskId,rev:this.rev,stepNo:this.stepNo,serial:this.serial,
      tasks:this.tasks.dump(),grants:this.core.grants.dump(),control:this.core.control.dump()}
    this.stateRev=this.store.write(this.sessionId,this.stateRev,JSON.stringify(state))
  }
  private loadPreferences(){
    this.project=this.prefs?.read()
    this.override=false
    if(!this.project||!this.prefs)return
    this.allowed=[...this.project.allowed]
    this.share=this.project.share
    const mode=this.prefs.modeAt(this.project,this.at)
    if(mode!=='balanced')this.prefer(mode)
  }
  private intent():Intent{return this.core.tasks.info(this.key.taskId)?.intent??{mode:'balanced'}}
  private owner(action:Bare<OwnerCommand>,id:string) {
    const status=this.core.control.applyCommand({...action,...this.key,commandId:id})
    if(status!=='applied')throw Error('指令已过期或权限不足，请重新打开任务。')
    this.key=this.core.tasks.current(this.sessionId)??this.key
    if(!this.live.has(this.sessionId)){if(action.kind==='approve')this.kept=true;if(action.kind==='prefer')this.touched=true;if(action.kind==='revoke')this.kept=false}
  }
  private prefer(mode:Intent['mode'],fixed?:Route){
    this.owner({kind:'prefer',intent:{mode,...(fixed?{fixed}:{}),...(this.serial===true?{parallelism:1}:{})}},crypto.randomUUID())
  }
  private snapshot(r:Route) {
    const s=demoSnapshot(r,this.at)
    s.allowanceHolds=[{seq:1,micro:this.pool.holds[r]+this.pool.spent[r]}]
    if(r==='go'){
      if(this.scenario==='quota'){
        const raw=s.raw as {usage:{weekly:{percent:number;status:string}}}
        raw.usage.weekly={...raw.usage.weekly,percent:100,status:'rate-limited'}
      }
      if(this.scenario==='stale')s.asOfMs-=180_000
      if(this.scenario==='drift')s.canonicalId='deepseek/deepseek-v4.1-flash-1017'
    }
    return s
  }
  private budget(){
    const b=this.ledger.snapshot(this.key.taskId)
    return {active:b.active&&!b.frozen,cap:units(b.cap),settled:units(b.settled),held:units(b.held),unknown:units(b.unknown),available:units(b.available)}
  }
  view():View{
    const meter=(r:Route)=>parseMeter(r,this.snapshot(r).raw)
    return {taskId:this.key.taskId,rev:this.rev,project:this.project,scenario:this.scenario,serial:this.serial,intent:this.intent(),share:this.share,
      at:this.at,allowed:[...this.allowed],message:this.message,requestOfficial:this.ask,budget:this.budget(),
      active:this.active,running:this.running,log:this.log.slice(-20).map(a=>({...a})),
      lanes:ROUTES.map(route=>{
        const h=this.pool.health.status(route,'demo-'+route,Date.now())
        const limit=Math.min(h.capacity??this.pool.capacity[route],this.project?.slots[route]??Infinity)
        const inFlight=route==='go'&&this.scenario==='busy'?limit:this.pool.flights[route]
        const problem=this.scenario==='offline'&&route!=='official'?'暂停':
          route==='go'&&this.scenario==='quota'?'周额已满':
          route==='go'&&this.scenario==='drift'?'版本待核':
          route==='go'&&this.scenario==='stale'?'读数过期':undefined
        const state=!this.allowed.includes(route)||limit===0?'禁用':problem??(
          route==='official'&&!this.budget().active?'未授权':
          h.phase==='cooldown'?'冷却':h.phase==='trial'?'试用':h.phase==='locked'?'停用':inFlight>=limit?'并发满':'可用')
        return {route,limit,inFlight,state}
      }),
      meters:{go:meter('go'),ollama:meter('ollama'),official:meter('official')},
      proposal:this.announced?'当前未指定快慢时，按已有订阅继续。':'偏好可随时调整，不会自动批准费用。'}
  }
  private askForBudget(manual:boolean){
    this.manual=manual
    if(manual&&['rejected','revoked'].includes(this.core.control.pool(this.key.taskId,poolId)))this.owner({kind:'reopen',poolId},crypto.randomUUID())
    const outcome=this.core.control.askApproval(this.key,poolId,{reason:'需要本任务人民币上限'})
    this.ask=manual||outcome!=='suppressed'||this.budget().active
  }
  end(){
    this.persist()
    this.core.guard.revoke(this.key)
    this.core.tasks.cancel(this.key)
    this.ended=true
  }
  /** Once per host turn, before its first dispatch. Only host-made sources decide; text never does. */
  enter(opener:'user'|'child'|'other',first:boolean){
    this.payable=opener!=='other'
    if(opener==='user'&&(!first||this.restored)&&!this.kept&&!this.tasks.outstanding(this.key).length){
      const i=this.intent(),serial=this.serial,keep=this.touched
      this.next()
      if(keep){this.serial=serial;if(i.fixed==='official')this.prefer('balanced');else this.prefer(i.mode,i.fixed)}
    }
    if(opener==='user')this.kept=this.touched=this.restored=false
    this.persist()
  }
  next(){
    if(this.live.has(this.sessionId))throw Error('上一个请求仍在收尾。')
    // A long tail (children, queued work) keeps its task open; only its paid permission ends here.
    if(this.core.tasks.outstanding(this.key).length>0)this.core.guard.revoke(this.key);else this.end()
    this.key=this.core.tasks.begin(this.sessionId)
    this.ended=false;this.kept=false;this.restored=false
    this.approvedVersion=0;this.loadPreferences()
    this.manual=this.ask=this.announced=false;this.active=undefined;this.serial=undefined;this.stepNo=0
    this.log=[];this.consumed.clear();this.ids.clear()
    this.rev++;this.message='已开始新任务，未继承固定线路或授权。'
    this.persist()
  }
  async execute(input:unknown):Promise<View>{
    if(!input || typeof input!=='object')throw Error('无效命令')
    const c=input as Command
    if(c.kind==='read')return this.view()
    if(c.taskId!==this.key.taskId||(c.kind==='revoke'?!(whole(c.rev)&&c.rev<=this.rev):c.rev!==this.rev)||typeof c.commandId!=='string'||!c.commandId||c.commandId.length>150||this.ids.has(c.commandId))
      throw Error('任务已变化，请刷新后重试。')
    const commandId=c.commandId
    this.ids.add(commandId)
    if(this.running&&c.kind!=='revoke'&&c.kind!=='serial'&&c.kind!=='pick'&&c.kind!=='mode')throw Error('请求尚未收尾。')
    const intent=this.intent()
    switch(c.kind){
      case 'reset':this.next();return this.view()
      case 'mode':
        if(!Object.hasOwn(modes,c.value)||c.value==='fixed')throw Error('无效策略')
        this.override=true;this.prefer(c.value);this.ask=this.manual=false;this.message='后续安全步骤：'+modes[c.value];break
      case 'serial':
        if(c.value!==null&&typeof c.value!=='boolean')throw Error('无效偏好')
        this.serial=c.value??undefined;this.prefer(intent.mode,intent.fixed)
        this.message=c.value===null?'已恢复按需分配。':c.value?'等待在途工作收尾，之后串行。':'已允许有用的并行，未更改预算。';break
      case 'pick':
        if(c.value!=='auto'&&!supported(c.value))throw Error('无效线路')
        if(c.value!=='auto'&&!this.allowed.includes(c.value))throw Error('此项目未允许该线路。')
        if(c.value==='official'&&!this.budget().active){this.askForBudget(true);this.message='请先明确本任务的模拟上限。';break}
        if(c.value==='auto')this.prefer('balanced');else this.prefer('fixed',c.value)
        this.ask=this.manual=false
        this.message=c.value==='auto'?'恢复自动，已有请求继续。':'本任务下一安全步骤固定到 '+names[c.value]+'。';break
      case 'dismiss':
        if(this.ask)this.owner({kind:'reject',poolId},commandId)
        this.ask=this.manual=false;this.message='未新增授权，继续使用现有许可。';break
      case 'grant':{
        if(!this.ask||typeof c.cny!=='number'||!Number.isFinite(c.cny)||c.cny<=0||c.cny>1e6||Math.abs(Math.round(c.cny*100)-c.cny*100)>1e-6)throw Error('请填写有效上限，最多两位小数。')
        const cap=BigInt(Math.round(c.cny*100))*10000n
        const b=this.ledger.snapshot(this.key.taskId)
        if(b.frozen||cap<b.settled+b.unknown+b.held)throw Error('不能低于已有承诺。')
        this.owner({kind:'approve',allowed:['official'],poolId,cap:{currency:'CNY',micro:cap}},commandId)
        const updated=this.ledger.snapshot(this.key.taskId)
        if(!updated.active||updated.cap!==cap){this.core.guard.revoke(this.key);throw Error('预算未生效。')}
        if(this.manual)this.prefer('fixed','official')
        this.ask=this.manual=false;this.message='已批准本任务模拟总额。只有发生请求才记账。';break
      }
      case 'revoke':
        this.owner({kind:'revoke',poolId},commandId);this.ask=this.manual=false
        if(intent.fixed==='official')this.prefer('balanced')
        this.message='已撤回后续模拟授权，保留已结和待核记录。';break
      case 'scenario':
        if(!Object.hasOwn(fixtures,c.value))throw Error('场景不可用')
        this.scenario=c.value;this.message=fmt[c.value];this.active=undefined;break
      case 'hour':
        if(!Number.isInteger(c.hour)||c.hour<0||c.hour>23)throw Error('小时超出范围')
        this.at=Date.UTC(2026,11,15,c.hour,0)
        if(this.prefs&&this.project&&!this.override&&intent.mode!=='fixed')this.prefer(this.prefs.modeAt(this.project,this.at))
        this.message='已切换模拟时钟；下一请求重新报价。';break
      case 'share':
        if(!Number.isFinite(c.value)||c.value<0||c.value>1)throw Error('无效比例')
        this.override=true;this.share=c.value;this.prefer('share');this.message='已更新订阅目标比例。';break
      case 'saveProject':
        if(!this.prefs||!this.project||this.project.revision!==c.revision)throw Error('项目配置已更改，请重读后再保存。')
        this.project=this.prefs.save(c.revision,{mode:intent.mode==='fixed'?this.project.mode:intent.mode,
          share:this.share,allowed:this.allowed,slots:c.slots,rules:c.rules})
        this.override=false
        if(intent.mode!=='fixed')this.prefer(this.prefs.modeAt(this.project,this.at))
        this.message='已保存模拟项目偏好。任务授权和固定路线不会继承。';break
      case 'allowed':
        if(!Array.isArray(c.routes)||!c.routes.every(supported))throw Error('未知线路')
        this.allowed=[...new Set(c.routes)];this.message='项目许可已更新，不扩大费用上限。';break
      case 'run':
        for await(const _ of this.dispatch((r,s,license)=>license&&!license()?one(failure('INVALID_REQUEST','授权已变化，未发送')):simulatedResponse(r,this.scenario,s))){/* drain one simulated step */}
        return this.view()
      default:throw Error('不支持的命令')
    }
    this.rev++
    this.persist();this.pool.wake()
    return this.view()
  }

  private lanes(work:Work, excluded?:Route):Lane[]{
    return ROUTES.map(route=>{
      const snapshot=this.snapshot(route)
      const q=quote(route,snapshot,route==='official'?work:{...work,inputUpper:50000,maxOutput:16000})
      const down=this.scenario==='offline'&&route!=='official'
      const busy=this.scenario==='busy'&&route==='go'
      const capacity=Math.min(this.pool.capacity[route],this.project?.slots[route]??Infinity)
      const budget=this.ledger.snapshot(work.taskId)
      const unapproved=route==='official'&&(!this.payable||!budget.active||budget.frozen||!q.reserve||budget.available<q.reserve.micro)
      const blocked=route===excluded||down||unapproved||!q.eligible
      return this.pool.health.project({route,accountRef:snapshot.accountRef,quote:q,capacity,inFlight:busy?capacity:this.pool.flights[route],pendingSlots:0,
        state:blocked?'locked':busy?'busy':'healthy',rateReady:!blocked,quotaReady:!blocked},Date.now())
    })
  }
  private select(w:Work,excluded?:Route):Route|undefined{
    const lanes=this.lanes(w,excluded)
    // The paid pool is never silently used to bypass an occupied subscription.
    const allowPay=w.intent.fixed==='official'||this.scenario==='offline'
    const available=lanes.filter(l=>l.rateReady&&l.quotaReady&&l.state!=='cooldown'&&l.state!=='locked'&&l.inFlight+l.pendingSlots<l.capacity&&
      (l.route!=='official'||allowPay)&&(!w.intent.fixed||l.route===w.intent.fixed))
    const go=available.find(l=>l.route==='go')
    if(go&&['refusal','interrupted'].includes(this.scenario))return 'go'
    if(w.intent.mode==='share'&&go&&available.some(l=>l.route==='ollama')){
      const a=Number(this.pool.spent.go)/100,b=Number(this.pool.spent.ollama)/60
      if(this.share===0)return 'ollama'
      if(this.share===1)return 'go'
      if(a+b>0)return a/(a+b)<this.share?'go':'ollama'
    }
    const decision=choose(w,available,this.at,{
      paidAllowed:this.budget().active?['official']:[],
      sticky:this.active==='official'?undefined:this.active,
      share:{target:{go:this.share,ollama:1-this.share},
        normalized:{go:units(this.pool.spent.go)/100,ollama:units(this.pool.spent.ollama)/60}},
      runEstimateMs:{go:1300,ollama:950,official:880},
      reliability:{go:.995,ollama:.985,official:.998},
    })
    if(decision.kind==='dispatch')return decision.route
    return undefined
  }
  async *dispatch(invoke:Invocation,signal?:AbortSignal,stepId?:string,canTransfer=true,sourceId=this.sessionId,bounds?:Bounds):AsyncIterable<StreamChunk>{
    if(this.live.has(sourceId)){yield failure('RATE_LIMIT','当前会话仍有在途工作。');return}
    const id=stepId??this.key.taskId+':sim:'+(++this.stepNo)
    if(this.consumed.has(id)){yield failure('INVALID_REQUEST','同一步骤不得重放');return}
    const owner=this.key.taskId
    while(this.intent().parallelism===1&&this.live.size>0){
      await this.pool.wait(signal,30000)
      if(this.key.taskId!==owner||this.ended){yield failure('INVALID_REQUEST','任务已结束');return}
    }
    signal?.throwIfAborted()
    const step=this.core.tasks.step(sourceId,id)
    if(!step){yield failure('INVALID_REQUEST','未绑定的任务');return}
    this.consumed.add(id)
    this.core.control.preflight(this.key)
    const input:Work={...step,allowed:this.allowed,snapshot:'1214',ready:true,conflictKeys:[],needs:['text'],inputUpper:bounds?bounds.inputUpper===null?null:Math.max(50000,bounds.inputUpper):50000,
      maxOutput:Math.max(16000,bounds?.maxOutput??0),inputEstimate:50000,outputEstimate:3000,cacheHitEstimate:this.active?{[this.active]:.8}:{}}
    let first=this.select(input)
    while(!first&&!signal?.aborted){
      const now=Date.now()
      const lanes=this.lanes(input).filter(l=>l.quote.eligible&&l.state!=='locked'&&
        (!input.intent.fixed||l.route===input.intent.fixed)&&l.capacity>0)
      if(!lanes.some(l=>l.inFlight>0&&l.state!=='busy'||(l.retryAtMs??0)>now))break
      const wake=Math.min(1000,...lanes.map(l=>(l.retryAtMs??now+1000)-now).filter(t=>t>0))
      this.message='合格线路正在忙，空位释放后自动继续。'
      await this.pool.wait(signal,wake)
      if(!this.tasks.verify(step)||this.ended){yield failure('INVALID_REQUEST','工作已取消或策略已更新');return}
      first=this.select(input)
    }
    if(!first){
      const manual=step.intent.fixed==='official'
      if((manual||this.scenario==='offline'&&!step.intent.fixed)&&this.allowed.includes('official')){
        this.askForBudget(manual)
        this.message='订阅无法接手。官方没有可用授权，或上限不足以覆盖本次预留。'
      }else this.message=step.intent.fixed?'固定线路不可用，未切换。可恢复自动或继续等待。':'没有符合条件的线路，未发送请求。'
      this.rev++;yield failure('QUOTA',this.message);return
    }
    this.live.add(sourceId);this.rev++
    const run=(r:Route,s?:AbortSignal)=>this.attempt(input,r,invoke,s??signal)
    const fallback=(r:Route)=>canTransfer&&!step.intent.fixed&&this.core.tasks.verify(step)?this.select(input,r):undefined
    try{
      this.persist()
      yield* transfer({first,invoke:run,fallback,signal})
    }finally{this.live.delete(sourceId);this.rev++;this.pool.wake();this.persist()}
  }

  private async *attempt(w:Work,r:Route,invoke:Invocation,signal?:AbortSignal):AsyncIterable<StreamChunk>{
    signal?.throwIfAborted()
    const lane=this.lanes(w).find(l=>l.route===r)!
    const q=lane.quote
    if(!q.eligible||!q.reserve||!lane.quotaReady||!lane.rateReady||lane.state==='cooldown'||lane.state==='locked'||lane.inFlight+lane.pendingSlots>=lane.capacity){
      yield failure('QUOTA','线路资格或余量已变化');return
    }
    const paid=r==='official'
    const provider=SIM_PROVIDER(r)
    const id=crypto.randomUUID()
    // A USD inclusion hold is a quota reservation, never a cash reservation.
    const cashQuote=paid?q:{...q,reserve:q.cash}
    const permit=this.core.guard.admit({step:w,attemptId:id,route:r,provider,model:MODEL[r],quote:cashQuote,
      origin:{provider:SMART_PROVIDER,model:SMART_MODEL}})
    if(!permit.ok){
      this.message='派发已阻止：'+permit.reason
      yield failure('INVALID_REQUEST',this.message);return
    }
    const previous=this.log.at(-1)
    const why=previous?.step===w.stepId?'首包前明确拒绝，安全接替':
      w.intent.fixed?'本任务固定':this.scenario==='normal'?'订阅额度与当前价格':fmt[this.scenario]
    const rec:AttemptView={id,step:w.stepId,route:r,reason:why,state:'pending',input:0,hit:0,output:0,listMicro:0,at:this.at,elapsed:0}
    this.log.push(rec);if(this.log.length>100)this.log.shift()
    this.pool.flights[r]++;this.pool.holds[r]+=q.reserve.micro
    this.pool.health.dispatched(r,lane.accountRef,Date.now())
    let actual:bigint|undefined,usage:TokenUsage|undefined,finished=false,wired=false,seen=false
    const license=()=>{
      if(wired||signal?.aborted)return false
      if(paid){
        const current=this.ledger.snapshot(w.taskId)
        if(!current.active||current.frozen||current.version!==this.approvedVersion)return false
      }
      wired=this.core.guard.wire(id,provider)
      if(wired&&w.taskId===this.key.taskId)this.active=r
      return wired
    }
    const started=performance.now()
    // Settle before exposing a terminal chunk: the outer layer may close this iterator immediately.
    const settle=()=>{
      if(finished)return
      finished=true
      rec.elapsed=Math.max(0,Math.round(performance.now()-started))
      if(rec.state==='pending')rec.state=signal?.aborted?'cancelled':'unknown'
      this.pool.flights[r]--
      this.pool.wake()
      this.pool.health.observe(r,{accountRef:lane.accountRef,atMs:Date.now(),latencyMs:rec.elapsed,
        outcome:!wired&&!seen?'client':rec.state==='ok'?'ok':rec.state==='refused'?'rate-limited':rec.state==='cancelled'?'cancelled':'interrupted'})
      const total=usage&&usage.inputTokens+(usage.cacheReadTokens??0)+(usage.cacheWriteTokens??0)+usage.outputTokens
      const complete=usage&&whole(usage.inputTokens)&&whole(usage.outputTokens)&&whole(usage.cacheReadTokens??(paid?undefined:0))&&whole(usage.cacheWriteTokens??0)&&(usage.totalTokens===undefined||usage.totalTokens===total)
      const unsent=!wired&&!seen
      if(unsent)rec.state='unsent'
      if(!complete&&rec.state==='ok')rec.state='unknown'
      if(rec.state==='ok'&&usage&&complete){
        rec.input=usage.inputTokens
        rec.hit=usage.cacheReadTokens??0
        rec.output=usage.outputTokens
        actual=quoteMicro(r,peak(r,rec.at),rec.input+(usage.cacheWriteTokens??0),rec.hit,rec.output)
        rec.listMicro=Number(actual)
      }
      if(actual!==undefined||rec.state==='refused'||unsent){
        this.pool.holds[r]-=q.reserve!.micro
        this.pool.spent[r]+=actual??0n
      }
      const result=actual===undefined?(unsent||rec.state==='refused'&&!paid?'not-sent':'unknown'):'settled'
      const receipt=this.core.guard.finish(id,result,actual)
      if(paid&&receipt?.outcome==='unknown')rec.state='unknown'
      this.message=unsent?'准备阶段已拦截，未发出请求。':rec.state==='ok'?names[r]+' · '+why+'。':rec.state==='refused'?'请求被明确拒绝。':'结果待核，未静默重放。'
    }
    try{
      for await(const part of invoke(r,signal,license)){
        if(part.type!=='finish')seen=true
        if(part.type==='usage')usage=part.usage
        if(part.type==='finish'){
          const processed=usage&&((usage.totalTokens??0)>0||usage.inputTokens>0||usage.outputTokens>0||(usage.cacheReadTokens??0)>0||(usage.cacheWriteTokens??0)>0)
          rec.state=part.reason.kind==='error'?(part.reason.failure.status===429&&!processed?'refused':'unknown'):
            part.reason.kind==='aborted'?'cancelled':'ok'
          settle()
        }
        yield part
        if(part.type==='finish')return
      }
    }finally{settle()}
  }
}

