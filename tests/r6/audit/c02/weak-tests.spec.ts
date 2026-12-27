/**
 * C02 · assertions that cannot fail. Each case runs the exact assertion of an existing
 * test against a reply where the guarded behaviour is plainly broken, and shows it still passes.
 * Green here = the original test is a fake guard.
 */
import {fileURLToPath} from 'node:url'
import {afterEach,describe,expect,it} from 'vitest'
import {Client,type CallToolResult} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'

const h10=fileURLToPath(new URL('../h10/fixtures/server.ts',import.meta.url))
const open:Client[]=[]
afterEach(async()=>{for(const c of open.splice(0))await c.close()})

describe('C02 · fake guards',()=>{
  it('H10 F2 (reason toBeDefined) passes when the reason is swallowed into UNKNOWN_ERROR',async()=>{
    const transport=new StdioClientTransport({command:process.execPath,args:['--experimental-transform-types','--no-warnings',h10,'--fail=submit:quota-low'],stderr:'pipe'})
    const client=new Client({name:'c02',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}})
    await client.connect(transport,{timeout:15_000});open.push(client)
    const r=await client.callTool({name:'bridge_submit',arguments:{requestId:'q-1',text:'任务'}},{timeout:20_000}) as CallToolResult
    const json=JSON.parse((r.content[0] as {text:string}).text)
    expect(json.error.reason).toBe('UNKNOWN_ERROR')   // the cause is gone ...
    expect(json.error.reason).toBeDefined()           // ... and H10 F2's only assertion still holds
  },30_000)
})
