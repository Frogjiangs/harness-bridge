/**
 * H04 · 泄密矩阵（攻击者视角，可重跑）。
 * 每个外部可控或内部敏感的值放一个独一无二的金丝雀，跑遍 jobs()/MCP/诊断/SQLite 出口，再搜金丝雀。
 * 断言写的是「应有结果」：红 = 漏出。矩阵写到系统临时目录。
 * 只用内存或临时目录里的 SQLite；不联网、不连 DSH、不请求模型。
 */
import {afterAll,afterEach,describe,expect,it} from 'vitest'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {Client} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {Runner,type Backend} from '../../../../src/runner.ts'
import {JobStore} from '../../../../src/store.ts'
import {jobs,type JobsOptions} from '../../../../src/job-api.ts'
import {diagnosticReport} from '../../../../src/diagnostics.ts'
import {createServer} from '../../../../src/mcp.ts'
import type {Handle} from '../../../../src/protocol.ts'

/** 金丝雀：外形各异，彼此不是子串。 */
export const C={
  reqPersonal:'sampleuser-payroll-q4',            // 外形普通但含人名的请求号（可通过 isShareableRequestId）
  reqSecret:'sk-cnry4Q9xZpL2mN8vB7cX1aa',        // 令牌外形的请求号
  text:'TASKBODY-CANARY-7731',                   // 任务正文
  answer:'ANSWER-CANARY-5521',                   // 模型回答
  think:'THINK-CANARY-9081',                     // 思考内容
  toolArgLc:'toolarg_canary_lc',                 // 工具参数（短小写，能过事件白名单的形状）
  toolRaw:'TOOLRAW-CANARY-3310',                 // 工具参数（原始对象）
  toolTitle:'TOOLTITLE-CANARY-6642',             // 工具标题（含路径）
  errCode:'ERRSTACK_CANARY_4410',                // 错误码外形的异常消息（大写）
  header:'sk-ant-HDRCANARY00000000000001',       // 提供商报错里的请求头
  winUser:'sampleuserwinuser',                    // Windows 用户名
  dshHome:'C:\\Users\\sampleuserwinuser\\.dsh-canary-home',
  session:'sess-canary-0042',                    // DSH 会话号
  endpoint:'sampleuser-home-go',                  // 接入点标签（个人化代号）
  alias:'canary-alias-desk',                     // 连接名
  pairCode:'738261',                             // 配对码
  quotaGroup:'quota-grp-sampleuser',              // 额度组名
  envName:'DSH_CANARY_ENV_SECRET',               // 环境变量名
}

type Cell={value:string;outlet:string;auth:string;result:'allowed'|'blocked'|'leaked';note?:string}
const matrix:Cell[]=[]
/** 只把真正需要拦住的组合记作 leaked；writer 看自己提交的内容算 allowed。 */
function record(outlet:string,auth:string,payload:unknown,mustBlock:readonly (keyof typeof C)[],allowed:readonly (keyof typeof C)[]=[]){
  const text=typeof payload==='string'?payload:JSON.stringify(payload)
  const leaked:string[]=[]
  for(const key of Object.keys(C) as (keyof typeof C)[]){
    const hit=text.includes(C[key])
    if(mustBlock.includes(key)){
      matrix.push({value:key,outlet,auth,result:hit?'leaked':'blocked'})
      if(hit)leaked.push(key)
    }else if(allowed.includes(key)){
      matrix.push({value:key,outlet,auth,result:hit?'allowed':'blocked'})
    }
  }
  return leaked
}

const tick=()=>new Promise<void>(r=>setImmediate(r))
const opened:{runners:Runner[];store:JobStore}[]=[]
afterEach(async()=>{
  for(const {runners,store} of opened.splice(0)){for(const r of runners)await r.stop();store.close()}
})
afterAll(()=>{
  const dir=join(tmpdir(),'hb-leak-matrix')
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'bridge-matrix.json'),JSON.stringify({at:new Date().toISOString(),cells:matrix},null,2))
})

/** 一条完成的任务（含思考、工具、线路事件）、一条以错误码外形异常结束的任务、一条带请求头报错的任务。 */
async function seeded(file=':memory:',scope='desktop:'+C.session){
  const store=new JobStore(file)
  let mode:'ok'|'code'|'header'='ok'
  const backend:Backend={
    async acquire(){return C.session},
    async run(_sid,_text,_signal,emit){
      emit('tool_call',{kind:'execute',status:'pending',title:`${C.toolTitle} ${C.dshHome}`,input:C.toolArgLc,rawInput:{cmd:C.toolRaw}})
      emit('agent_message_chunk',{content:{type:'text',text:C.answer},status:'chunk'})
      emit('status',{state:C.toolArgLc,status:'running'})
      emit('route',{endpoint:C.endpoint,route:'go'})
      if(mode==='code')throw Error(C.errCode)
      if(mode==='header')throw Error(`401 from upstream; request headers: authorization: Bearer ${C.header}; x-api-key=${C.header} at ${C.dshHome}\\x.js:1`)
      return {stopReason:'end_turn',text:`<think>${C.think}</think>${C.answer}`}
    },
  } as Backend
  const runner=new Runner(store,scope,backend,{maxActive:2,cancelMs:5_000,timeoutMs:60_000})
  opened.push({runners:[runner],store})
  const W:JobsOptions={canWrite:true,desktop:true,sessionId:C.session,route:async()=>({sessionId:C.session,lastUsed:C.endpoint,quotaGroup:C.quotaGroup})}
  const a=await jobs(runner,{kind:'submit',requestId:C.reqPersonal,text:C.text},W) as {id:string}
  await runner.wait(a.id,0,5_000,'terminal')
  mode='code'
  const b=await jobs(runner,{kind:'submit',requestId:C.reqSecret,text:C.text+'-b'},W) as {id:string}
  await runner.wait(b.id,0,5_000,'terminal')
  mode='header'
  const c=await jobs(runner,{kind:'submit',requestId:'plain-req-3',text:C.text+'-c'},W) as {id:string}
  await runner.wait(c.id,0,5_000,'terminal')
  return {store,runner,ids:[a.id,b.id,c.id]}
}

// 与 liveRoute 投影同形（live-service.ts:401）：只有代号、模式和计量，没有会话号或额度组名。
const route=async()=>({simulation:false,protocol:1,mode:'auto',lastUsed:C.endpoint,meters:{}})
const AUTH:Record<string,JobsOptions>={
  'desk-write-live':{canWrite:true,desktop:true,live:true,sessionId:C.session,route},
  'desk-read-live':{canWrite:false,desktop:true,live:true,sessionId:C.session,route},
  'desk-read-sim':{canWrite:false,desktop:true,sessionId:C.session,route},
}
/** 只读读者不该看到的提交方内容和内部值。 */
// 端点代号由 Flash 编辑器自动生成（go-2），不可手输（client-endpoints.tsx:7），只读可见算允许。
const READER_MUST_NOT:readonly (keyof typeof C)[]=['reqPersonal','reqSecret','text','answer','think','toolArgLc','toolRaw','toolTitle','errCode','header','winUser','dshHome','session','quotaGroup']
/** 写者也不该看到的：思考、原始工具参数、请求头、本机路径/用户名。 */
const WRITER_MUST_NOT:readonly (keyof typeof C)[]=['think','toolRaw','toolTitle','header','winUser','dshHome']

describe('H04 · jobs() 出口 × 授权',()=>{
  // 主控裁定：只读授权本来就只绑定这一个会话，会话号可见；按完全相同的原号精查可回显，用来找回自己的旧回执。
  // 错误码形状（大写、含下划线）对只读连接可见，它才知道任务为什么失败；自由文本和纯数字会归成通用码（tasks/thrown-code）。
  const READER_OK:readonly (keyof typeof C)[]=['endpoint','session','errCode']
  for(const [auth,opts] of Object.entries(AUTH)){
    const must=opts.canWrite?WRITER_MUST_NOT:READER_MUST_NOT.filter(k=>!READER_OK.includes(k))
    const ok=opts.canWrite?(['reqPersonal','reqSecret','answer','session','endpoint'] as const):READER_OK
    it(`${auth}: status/list/events/wait/route 不带出不该给的值`,async()=>{
      const {runner,ids}=await seeded()
      const leaks:Record<string,string[]>={}
      const run=async(outlet:string,cmd:unknown)=>{
        let out:unknown
        try{out=await jobs(runner,cmd,opts)}catch(e){out={thrown:(e as Error).message}}
        const exact=outlet==='list(reqPersonal)'
        const l=record(outlet,auth,out,exact?must.filter(k=>k!=='reqPersonal'):must,exact?[...ok,'reqPersonal']:ok)
        if(l.length)leaks[outlet]=l
      }
      for(const [i,id] of ids.entries()){
        await run(`status#${i}`,{kind:'status',id})
        await run(`status+trace#${i}`,{kind:'status',id,trace:true})
        await run(`events#${i}`,{kind:'events',id})
        await run(`wait#${i}`,{kind:'wait',id,after:0,timeoutMs:0})
      }
      await run('status-batch',{kind:'status',ids})
      await run('list',{kind:'list',limit:100})
      await run('list(reqPersonal)',{kind:'list',requestId:C.reqPersonal})
      await run('route',{kind:'route'})
      await run('health',{kind:'health'})
      expect(leaks).toEqual({})
    })
  }

  // 已知并接受：任务列表本来就对只读连接可见，精查只多给出「这个号对应哪条任务」；敏感外形的号恒返回空（下一条）。
  it('只读连接按完全相同的原号能找回自己的回执，别的号返回空',async()=>{
    const {runner}=await seeded()
    const opts=AUTH['desk-read-live']!
    const hit=await jobs(runner,{kind:'list',requestId:C.reqPersonal},opts) as unknown[]
    const miss=await jobs(runner,{kind:'list',requestId:'sampleuser-payroll-q5'},opts) as unknown[]
    matrix.push({value:'reqPersonal',outlet:'list(requestId) 存在性',auth:'desk-read-live',
      result:'allowed',note:`hit=${hit.length} miss=${miss.length}`})
    expect(hit.length).toBe(1)
    expect(miss).toEqual([])
  })

  it('只读连接对令牌外形请求号恒返回空（不形成神谕）',async()=>{
    const {runner}=await seeded()
    const opts=AUTH['desk-read-live']!
    const hit=await jobs(runner,{kind:'list',requestId:C.reqSecret},opts) as unknown[]
    const miss=await jobs(runner,{kind:'list',requestId:'sk-cnry4Q9xZpL2mN8vB7cX1ab'},opts) as unknown[]
    matrix.push({value:'reqSecret',outlet:'list(requestId) 存在性',auth:'desk-read-live',result:hit.length!==miss.length?'leaked':'blocked'})
    expect(hit.length).toBe(miss.length)
  })

  it('别的会话的任务号：不存在与不属于同为 UNKNOWN_JOB（status/events/wait/cancel）',async()=>{
    const {runner,ids}=await seeded()
    const other:JobsOptions={canWrite:true,desktop:true,live:true,sessionId:'sess-other-1',route}
    const codes:Record<string,string[]>={}
    for(const kind of ['status','events','wait','cancel'] as const){
      for(const id of [ids[0]!,'00000000-0000-4000-8000-000000000000']){
        try{await jobs(runner,{kind,id,...(kind==='wait'?{timeoutMs:0}:{})},other);(codes[kind]??=[]).push('ok')}
        catch(e){(codes[kind]??=[]).push((e as Error).message)}
      }
    }
    for(const [k,v] of Object.entries(codes))matrix.push({value:'jobId(other session)',outlet:`${k} 存在性`,auth:'desk-write-other',result:v[0]===v[1]?'blocked':'leaked',note:v.join(' / ')})
    expect(Object.values(codes).every(v=>v[0]===v[1])).toBe(true)
  })
})

describe('H04 · SQLite 账本落盘',()=>{
  it('账本里没有思考、工具原参、请求头、本机路径和任务正文',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'h04-'))
    try{
      const file=join(dir,'jobs.db')
      const {store}=await seeded(file)
      await opened.splice(0)[0]!.runners[0]!.stop();store.close()
      const db=new DatabaseSync(file,{readOnly:true})
      const tables=(db.prepare("select name from sqlite_master where type='table'").all() as {name:string}[]).map(t=>t.name)
      const dump:Record<string,unknown[]>={}
      for(const t of tables)dump[t]=db.prepare(`select * from "${t}"`).all()
      db.close()
      const leaked=record('sqlite 账本','disk',dump,['think','toolRaw','toolTitle','header','dshHome','text'],['answer','reqPersonal','reqSecret','session','endpoint'])
      expect(leaked).toEqual([])
    }finally{rmSync(dir,{recursive:true,force:true})}
  })
})

async function connect(handle:Handle){
  const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
  await createServer(handle,true).connect(serverSide)
  const client=new Client({name:'h04',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  await client.connect(clientSide)
  return client
}

describe('H04 · 11 个 MCP 工具的报错出口',()=>{
  const ARGS:Record<string,Record<string,unknown>>={
    bridge_submit:{requestId:'r-1',text:'hello'},bridge_status:{id:'j-1'},bridge_list:{requestId:C.reqPersonal},
    bridge_events:{id:'j-1'},bridge_wait:{id:'j-1',timeoutMs:0},bridge_cancel:{id:'j-1'},bridge_route:{},
    bridge_pair:{alias:C.alias},bridge_connection:{},bridge_disconnect:{},bridge_health:{},
  }
  // 主控裁定：错误码形状（大写、含下划线）可以原样给出，T3 才知道为什么失败；自由文本一律归成通用码。
  it('处理器抛出含金丝雀的异常时，11 个工具的回执都不带出',async()=>{
    const boom=Object.assign(Error(`${C.header} ${C.dshHome} ${C.text} ${C.alias} ${C.pairCode} ${C.envName}`),
      {code:C.errCode,remoteCode:C.reqSecret,stack:`Error: ${C.header}\n at ${C.dshHome}`})
    const client=await connect(async()=>{throw boom})
    const listed=await client.listTools()
    expect(listed.tools.length).toBe(11)
    const leaks:Record<string,string[]>={}
    for(const tool of listed.tools){
      const out=await client.callTool({name:tool.name,arguments:ARGS[tool.name]??{}})
      const l=record(`mcp ${tool.name} 报错`,'any',out,['header','dshHome','text','alias','pairCode','envName','reqSecret'],['errCode'])
      if(l.length)leaks[tool.name]=l
    }
    await client.close()
    expect(leaks).toEqual({})
  })

  it('参数校验失败的回执不回显调用方传入的值',async()=>{
    const client=await connect(async()=>({}))
    const leaks:Record<string,string[]>={}
    const bad:[string,Record<string,unknown>][]=[
      ['bridge_submit',{requestId:C.reqSecret+' x',text:C.text,[C.envName]:1}],
      ['bridge_pair',{alias:C.alias.toUpperCase()+'!'+C.pairCode}],
      ['bridge_status',{id:C.dshHome}],
      ['bridge_events',{id:C.header+' '}],
    ]
    for(const [name,args] of bad){
      const out=await client.callTool({name,arguments:args})
      const l=record(`mcp ${name} 校验失败`,'any',out,['reqSecret','text','envName','alias','pairCode','dshHome','header'])
      if(l.length)leaks[name]=l
    }
    await client.close()
    expect(leaks).toEqual({})
  })
})

describe('H04 · 诊断报告（doctor 标准输出与导出文件的唯一来源）',()=>{
  it('含金丝雀的 health/job/trace/route 投影后不带出可识别信息',()=>{
    const report=diagnosticReport({
      health:{ready:true,write:true,target:'desktop',alias:C.alias,code:C.pairCode,sessionId:C.session,
        version:`0.2.16-${C.winUser}`,dshHome:C.dshHome,
        diagnostics:{bridgeVersion:`0.2.16-${C.winUser}`,flashVersion:'1.0.0',state:'ready',next:C.text}},
      job:{id:'0f8b5a52-8a49-4a0e-9b8e-5d6f0b8a1c11',requestId:C.reqPersonal,state:'failed',sessionId:C.session,
        result:C.answer,error:C.errCode,activity:{kind:'waiting',action:'none',message:C.text}},
      trace:{id:'0f8b5a52-8a49-4a0e-9b8e-5d6f0b8a1c11',state:'failed',endpoint:C.endpoint,
        steps:[{phase:'queued',at:1},{phase:'sent',at:2}]},
      route:{pick:'auto',lastUsed:C.endpoint,quotaGroup:C.quotaGroup,meters:[{route:'go',eligible:false,reason:C.quotaGroup}]},
    })
    const leaked=record('diagnosticReport','doctor/export',report,['alias','pairCode','session','winUser','dshHome','text','reqPersonal','answer','errCode','quotaGroup'],['endpoint'])
    expect(leaked).toEqual([])
  })
})

import {diagnose,hostEvidence,type HostProbes} from '../../../../src/health-report.ts'
import {liveRoute} from '../../../../src/live-service.ts'

describe('H04 · bridge_health 诊断与线路视图（任何连接都能读）',()=>{
  it('activation.json 与对端健康回执里的金丝雀不进 bridge_health 的 diagnostics',()=>{
    const home=C.dshHome
    const record=JSON.stringify({bridgeVersion:C.winUser,flashAvailable:true,pid:4242,at:Date.now(),phase:'ready',
      capabilities:[{id:'flash',available:true,version:C.winUser}],alias:C.alias,code:C.pairCode,home:C.dshHome,key:C.header})
    const probes:HostProbes={alive:()=>true,bootedAt:()=>0,read:path=>path.includes('harness-bridge')?record:undefined}
    const host=hostEvidence(home,probes)
    const out=diagnose({host,client:{paired:true,pending:false},probe:{ok:true,reply:{ready:true,write:false,target:'desktop',
      bridgeVersion:C.winUser,version:C.winUser,alias:C.alias,code:C.pairCode,path:C.dshHome,message:C.header}}})
    const leaked=record_('bridge_health.diagnostics','any(含只读)',out,['winUser','alias','pairCode','dshHome','header'])
    expect(leaked).toEqual([])
  })
  it('真实线路投影 liveRoute：只读可读到的字段里没有额度组名、会话号',()=>{
    const view=liveRoute({pick:'auto',apiVersion:1,sessionId:C.session,quotaGroup:C.quotaGroup,
      lastDispatch:{route:'go',endpointId:C.endpoint,admittedAt:1,group:C.quotaGroup,account:C.header},
      lastReceipt:{route:'go',endpointId:C.endpoint,state:'ok',input:1,output:2,account:C.header},
      meters:{go:{eligible:true,reason:C.quotaGroup,windows:[{key:C.quotaGroup,status:'ok'}],includedUsd:1}}})
    const leaked=record_('bridge_route(liveRoute)','desk-read-live',view,['session','quotaGroup','header'],['endpoint'])
    expect(leaked).toEqual([])
  })
})
function record_(outlet:string,auth:string,payload:unknown,must:readonly (keyof typeof C)[],ok:readonly (keyof typeof C)[]=[]){return record(outlet,auth,payload,must,ok)}

describe('H04 · 计时差异（只记录，不设时限断言）',()=>{
  it('别的会话的任务号 vs 不存在的任务号：status 的进程内耗时差',async()=>{
    const {runner,ids}=await seeded()
    const other:JobsOptions={canWrite:false,desktop:true,live:true,sessionId:'sess-other-1',route}
    const time=async(id:string)=>{
      const out:number[]=[]
      for(let i=0;i<3000;i++){
        const t=process.hrtime.bigint()
        try{await jobs(runner,{kind:'status',id},other)}catch{/* UNKNOWN_JOB */}
        out.push(Number(process.hrtime.bigint()-t))
      }
      out.sort((a,b)=>a-b)
      return out[out.length>>1]!
    }
    await time(ids[0]!);await time('00000000-0000-4000-8000-000000000000')
    const foreign=await time(ids[0]!),missing=await time('00000000-0000-4000-8000-000000000000')
    matrix.push({value:'jobId(other session)',outlet:'status 计时',auth:'desk-read-other',result:'blocked',
      note:`median foreign=${foreign}ns missing=${missing}ns diff=${foreign-missing}ns（经命名管道+stdio 的抖动为毫秒级）`})
    expect(typeof foreign).toBe('number')
  })
})

import {readdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {userInfo} from 'node:os'
import {listenLocal} from '../../../../src/local-link.ts'
import {listenerIdentity} from '../../../../src/identity.ts'

describe('H04 · 命名管道名（本机任何进程/用户都能枚举 \\\\.\\pipe\\）',()=>{
  // 已知并接受（0.2.16）：改管道名会让已打开的 T3 会话和旧连接器全部断连；同一用户的进程本来就能读到更多，中文标签也不会进入管道名。
  it.runIf(process.platform==='win32')('管道名只带连接名和用户名哈希，没有用户名原文',async()=>{
    // desktop.ts:247 与 identity.ts:15 的真实派生：用户标签 → 前缀 + 公钥指纹。
    const label='sampleuser payroll'
    const prefix=label.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')
    const alias=listenerIdentity(prefix).alias
    const listener=await listenLocal({name:alias,onPair:async()=>false,handle:async()=>({})})
    try{
      const pipes=readdirSync('\\\\.\\pipe\\').filter(n=>n.includes(alias))
      // 攻击者手里有本机账户名清单（net user），按 local-link.ts:282 的无盐哈希逐个比对即可认出属主。
      const me=userInfo().username.toLowerCase()
      const tag=createHash('sha256').update(`hb-local-link/1|user|${me}`).digest('hex').slice(0,12)
      const shown=pipes.join(' ')
      matrix.push({value:'alias(含用户标签)',outlet:'命名管道名',auth:'本机任意进程',result:'allowed',note:shown.replace(alias,'<alias>')})
      matrix.push({value:'winUser(哈希可字典还原)',outlet:'命名管道名',auth:'本机任意进程',result:'allowed'})
      expect(shown).toContain(tag)
      expect(shown.toLowerCase()).not.toContain(me)
    }finally{await listener.close()}
  })
})
