/**
 * C02 stdio server: the real serveMcp() in desktop mode. Every submit fails with the very error
 * the connector receives from a DSH host whose ensureAvailable() refused (desktop.ts:184-191):
 * Error('SESSION_NOT_READY') carrying code=<specific>, sent over the link as {message, code}
 * and rebuilt by fromWireError() as LocalLinkError('E_LINK_REMOTE', message, {remoteCode}).
 * Flag: --remote=<code> (default SUBSCRIPTION_EXHAUSTED).
 */
import {serveMcp} from '../../../../../src/mcp.ts'
import {LocalLinkError} from '../../../../../src/local-link.ts'

const remote=process.argv.find(a=>a.startsWith('--remote='))?.slice(9)??'SUBSCRIPTION_EXHAUSTED'
await serveMcp(async command=>{
  if(command.kind==='submit')throw new LocalLinkError('E_LINK_REMOTE','SESSION_NOT_READY',{remoteCode:remote})
  if(command.kind==='health')return {simulation:false,ready:true,target:'desktop',write:true,mode:'subscription'}
  return []
},async()=>{},true)
