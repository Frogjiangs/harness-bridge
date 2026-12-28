/**
 * S05 · agent cost of handing work to DSH. waitMs lets one bridge_wait cover a long task with
 * ordinary <=15 s host waits (no host change); bridge_health sends the capability list once.
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import {afterEach,describe,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {createServer} from '../../../../src/mcp.ts'
import {createDesktopHealth} from '../../../../src/health-report.ts'
import type {Command} from '../../../../src/protocol.ts'

const open:Client[]=[]
afterEach(async()=>{for(const c of open.splice(0))await c.close()})
async function serve(handle:(c:Command)=>Promise<unknown>){
  const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
  await createServer(handle,true).connect(serverSide)
  const client=new Client({name:'s05',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  open.push(client);await client.connect(clientSide)
  return async(args:Record<string,unknown>)=>{
    const r=await client.callTool({name:'bridge_wait',arguments:args}) as CallToolResult
    const text=(r.content[0] as {text:string}).text
    // An out-of-range argument is the SDK's plain-text schema error, as for timeoutMs.
    return {isError:r.isError===true,json:(()=>{try{return JSON.parse(text)}catch{return text}})()}
  }
}
const job=(state:string,lastSeq:number)=>({id:'j1',state,lastSeq})

describe('S05 agent cost',()=>{
  it('W1 terminal past 15 s: one call runs host waits back to back from the last cursor, replies without events',async()=>{
    const seen:Command[]=[]
    const call=await serve(async c=>{
      seen.push(c)
      const n=seen.length
      return n<3?{job:job('running',n),events:[{seq:n,type:'text',data:{}}],cursor:n,more:true}:{job:{...job('completed',3),result:'ok'},events:[{seq:3,type:'status'}],cursor:3}
    })
    const r=await call({id:'j1',until:'terminal',timeoutMs:55_000})
    expect(r.isError).toBe(false)
    expect(r.json).toEqual({job:{id:'j1',state:'completed',lastSeq:3,result:'ok'},events:[],cursor:3})
    // Every host wait stays within what a 0.2.15 host accepts.
    expect(seen.map(c=>({...c}))).toEqual([
      {kind:'wait',id:'j1',until:'terminal',timeoutMs:15_000},
      {kind:'wait',id:'j1',until:'terminal',timeoutMs:15_000,after:1},
      {kind:'wait',id:'j1',until:'terminal',timeoutMs:15_000,after:2},
    ])
  })

  it('W2 budget and old calls: terminal stops at timeoutMs; an event wait within 15 s is the unchanged single call; > max refused',async()=>{
    const seen:Command[]=[]
    const call=await serve(async c=>{seen.push(c);return {job:job('running',1),events:[{seq:1,type:'progress',data:{}}],cursor:1}})
    expect((await call({id:'j1',until:'terminal',timeoutMs:10_000})).json).toEqual({job:{id:'j1',state:'running'}})
    expect(seen).toEqual([{kind:'wait',id:'j1',until:'terminal',timeoutMs:10_000}])
    seen.length=0
    expect((await call({id:'j1',after:4,timeoutMs:15_000})).json).toEqual({job:job('running',1),events:[{seq:1,type:'progress',data:{}}],cursor:1})
    expect(seen).toEqual([{kind:'wait',id:'j1',after:4,timeoutMs:15_000}])
    seen.length=0
    expect((await call({id:'j1',until:'event'})).json.events).toHaveLength(1)
    expect(seen).toEqual([{kind:'wait',id:'j1',until:'event'}])
    seen.length=0
    // An event wait past 15 s hands back the host reply as soon as there is news.
    expect((await call({id:'j1',until:'event',timeoutMs:40_000})).json.events).toHaveLength(1)
    expect(seen).toEqual([{kind:'wait',id:'j1',until:'event',timeoutMs:15_000}])
    seen.length=0
    expect((await call({id:'j1',timeoutMs:600_001})).isError).toBe(true)
    expect(seen).toEqual([])
  })

  it('W3 never spins: a host that answers at once with nothing new ends the call',async()=>{
    const seen:Command[]=[]
    const call=await serve(async c=>{seen.push(c);return {job:job('running',0),events:[],cursor:0}})
    expect((await call({id:'j1',until:'terminal',timeoutMs:600_000})).json).toEqual({job:{id:'j1',state:'running'}})
    expect(await call({id:'j1',until:'event',timeoutMs:600_000})).toMatchObject({json:{events:[],cursor:0}})
    expect(seen).toHaveLength(2)
  })

  it('W4 a caller that asks for progress gets one notification per extra round (keeps long client timeouts alive)',async()=>{
    let n=0
    const [clientSide,serverSide]=InMemoryTransport.createLinkedPair()
    await createServer(async()=>(++n<3?{job:job('running',n),events:[{seq:n}],cursor:n}:{job:job('completed',3),events:[],cursor:3}),true).connect(serverSide)
    const client=new Client({name:'s05p',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
    open.push(client);await client.connect(clientSide)
    const progress:unknown[]=[]
    const r=await client.callTool({name:'bridge_wait',arguments:{id:'j1',until:'terminal',timeoutMs:120_000}},{onprogress:(p:unknown)=>progress.push(p)} as never) as CallToolResult
    expect(JSON.parse((r.content[0] as {text:string}).text)).toMatchObject({job:{state:'completed'},events:[],cursor:3})
    expect(progress).toHaveLength(2)
    expect(progress[1]).toMatchObject({progress:2})
  })

  it('H1 bridge_health lists capabilities once (diagnostics), the rest of the host reply unchanged',async()=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'s05-home-'))
    try{
      const capabilities=[{id:'smart-flash.subscriptions',available:true,version:'0.2.1'},{id:'dsh.sessions',available:true}]
      const health=createDesktopHealth({handle:async()=>({simulation:false,ready:true,target:'desktop',write:true,mode:'subscription',
        bridgeVersion:'0.2.16',flashAvailable:true,capabilities})} as never,{home:()=>home,probes:{alive:()=>undefined,bootedAt:()=>0,read:()=>undefined}})
      const r=await health() as Record<string,unknown>&{diagnostics:{capabilities?:unknown}}
      expect(r.diagnostics.capabilities).toEqual(capabilities)
      expect(r).not.toHaveProperty('capabilities')
      expect(r).toMatchObject({simulation:false,ready:true,target:'desktop',write:true,mode:'subscription',bridgeVersion:'0.2.16',flashAvailable:true})
      expect(JSON.stringify(r).match(/smart-flash\.subscriptions/g)).toHaveLength(1)
    }finally{fs.rmSync(home,{recursive:true,force:true})}
  })
})
