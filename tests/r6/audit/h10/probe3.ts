/** H10 probe 3 (after the fixes): tool list size and the replies that changed. */
import fs from 'node:fs'
import {fileURLToPath} from 'node:url'
import {Client} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
const fixture=fileURLToPath(new URL('./fixtures/server.ts',import.meta.url))
const outDir=fileURLToPath(new URL('../../../../../bridge-probes/',import.meta.url))
async function start(...flags:string[]){
  const transport=new StdioClientTransport({command:process.execPath,args:['--experimental-transform-types','--no-warnings',fixture,...flags],stderr:'pipe'})
  const client=new Client({name:'h10-probe',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
  await client.connect(transport,{timeout:15_000})
  return {client,call:async(name:string,args:Record<string,unknown>)=>((await client.callTool({name,arguments:args},{timeout:20_000})) as any).content[0].text as string}
}
const est=(s:string)=>{const cjk=(s.match(/[\u3000-\u9fff\uff00-\uffef]/g)||[]).length;return Math.round(cjk*1.2+(s.length-cjk)/3.5)}
const a=await start()
const tools=(await a.client.listTools()).tools
fs.writeFileSync(outDir+'tools-after.json',JSON.stringify(tools,null,2))
const before=JSON.parse(fs.readFileSync(outDir+'tools.json','utf8'))
process.stdout.write(`tools/list est tokens before=${est(JSON.stringify(before))} after=${est(JSON.stringify(tools))}\n`)
for(const t of tools)process.stdout.write(`${t.name} ${est(JSON.stringify(t))} props=${Object.keys((t.inputSchema as any).properties??{}).join(',')}\n`)
process.stdout.write('long text: '+(await a.call('bridge_submit',{requestId:'t',text:'x'.repeat(8001)}))+'\n')
process.stdout.write('ok submit: '+(await a.call('bridge_submit',{requestId:'t2',text:'算一下'}))+'\n')
await a.client.close()
for(const [flag,tool,args] of [['--fail=submit:QUOTA_EXHAUSTED','bridge_submit',{requestId:'e',text:'x'}],['--fail=submit:connect ENOENT pipe AKIAIOSFODNN7EXAMPLE','bridge_submit',{requestId:'e',text:'x'}],
  ['--fail=submit:AKIAIOSFODNN7EXAMPLE','bridge_submit',{requestId:'e',text:'x'}],['--fail=status:E_LINK_UNAVAILABLE','bridge_status',{id:'j'}],['--fail=health:E_LINK_UNAVAILABLE','bridge_health',{}],
  ['--fail=submit:subscription-exhausted','bridge_submit',{requestId:'e',text:'x'}],['--fail=submit:conflict','bridge_submit',{requestId:'e',text:'x'}]] as const){
  const c=await start(flag);process.stdout.write(`${flag} -> ${await c.call(tool,args as any)}\n`);await c.client.close()
}
