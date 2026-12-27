// 连接器：bridge_submit 的 cwd 原样送到、各种拒绝说人话、旧插件怎么说、health 带上 folders。
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {InMemoryTransport} from '@modelcontextprotocol/server'
import {createServer} from '../../../src/mcp.ts'
import {createDesktopHealth} from '../../../src/health-report.ts'
import type {Command,Handle} from '../../../src/protocol.ts'

const clients:Client[]=[]
afterEach(async()=>{for(const c of clients.splice(0))await c.close()})
async function connect(handle:Handle,desktop=true){
  const [a,b]=InMemoryTransport.createLinkedPair()
  await createServer(handle,desktop).connect(b)
  const client=new Client({name:'folders',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  clients.push(client)
  await client.connect(a)
  return {client,submit:async(args:object)=>{
    const r=await client.callTool({name:'bridge_submit',arguments:{requestId:'a',text:'t',...args}}) as CallToolResult
    const block=r.content[0]
    return JSON.parse(block?.type==='text'?block.text:'null') as {error?:{reason:string;message:string}}
  }}
}
describe('连接器 · 指定文件夹',()=>{
  it('cwd 原样送到；只在桌面连接上有这个参数，说明里写了什么时候能用',async()=>{
    const got:Command[]=[],{client,submit}=await connect(async c=>{got.push(c);return {id:'j'}})
    await submit({sessionId:'new',cwd:'E:\\项目\\网站'})
    expect(got).toEqual([{kind:'submit',requestId:'a',text:'t',sessionId:'new',cwd:'E:\\项目\\网站'}])
    const tool=(await client.listTools()).tools.find(t=>t.name==='bridge_submit')!
    const props=tool.inputSchema.properties as Record<string,{description?:string}>
    expect(Object.keys(props)).toContain('cwd')
    expect(props.cwd?.description).toContain('parallel.folders:true')
    const other=(await (await connect(async()=>({}),false)).client.listTools()).tools.find(t=>t.name==='bridge_submit')!
    expect(Object.keys(other.inputSchema.properties!)).not.toContain('cwd')
  })
  it('写法不对在连接器里就拦下；宿主的拒绝各有一句能照做的话',async()=>{
    let calls=0
    const local=await connect(async()=>{calls++;return {}})
    expect((await local.submit({cwd:'E:\\a'})).error).toMatchObject({reason:'CWD_NEW_ONLY'})
    expect((await local.submit({sessionId:'s-1',cwd:'E:\\a'})).error).toMatchObject({reason:'CWD_NEW_ONLY'})
    expect((await local.submit({sessionId:'new',cwd:''})).error).toMatchObject({reason:'CWD_INVALID'})
    expect(calls).toBe(0)
    for(const [code,words] of [['FOLDERS_OFF','只需一次'],['FOLDER_NOT_FOUND','写完整路径'],['FOLDER_NOT_ALLOWED','具体的项目文件夹']] as const){
      const {submit}=await connect(async()=>{throw Object.assign(Error('remote'),{code:'E_LINK_REMOTE',remoteCode:code})})
      const {error}=await submit({sessionId:'new',cwd:'E:\\a'})
      expect(error).toMatchObject({reason:code})
      expect(error!.message).toContain(words)
    }
  })
  it('旧插件不认识 cwd：说插件版本旧，不说别的；没带 cwd 时照旧',async()=>{
    const {submit}=await connect(async()=>{throw Object.assign(Error('remote'),{code:'E_LINK_REMOTE',remoteCode:'BAD_COMMAND'})})
    expect((await submit({sessionId:'new',cwd:'E:\\a'})).error!.message).toContain('还不支持指定文件夹')
    expect((await submit({sessionId:'new'})).error!.message).not.toContain('文件夹')
  })
  it('health 里的 parallel.folders：宿主给了才有',async()=>{
    const health=(parallel:object)=>createDesktopHealth({handle:async()=>({ready:true,target:'desktop',mode:'subscription',paired:true,write:true,parallel})},
      {home:()=>join(tmpdir(),'hb-no-such-home'),probes:{alive:()=>false,bootedAt:()=>0,read:()=>undefined}})()
    expect((await health({enabled:true,max:4,running:0,queued:0,folders:true})).parallel).toMatchObject({folders:true})
    expect((await health({enabled:true,max:4,running:0,queued:0})).parallel).not.toHaveProperty('folders')
  })
})
