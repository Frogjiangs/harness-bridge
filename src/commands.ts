import {CWD_MAX,DESKTOP_TEXT_MAX,MAX_BATCH,NEW_SESSION,isValidPick,type Command} from './protocol.ts'
/**
 * Which rule of the status/cancel addressing a refusal broke. The error stays `BAD_COMMAND`
 * as before; the rule travels as its `code` (and over the local link as `remoteCode`), so a
 * caller can be told what to change.
 */
export type CommandRule = 'ID_OR_IDS'|'BATCH_SIZE'|'BATCH_BAD_ID'|'BATCH_DUPLICATE'|'TRACE_SINGLE_ONLY'|'WAIT_ANY_ONLY'|'CWD_NEW_ONLY'|'CWD_INVALID'
function fail(rule?:CommandRule):never{
  const error=new Error('BAD_COMMAND')
  throw rule===undefined?error:Object.assign(error,{code:rule})
}
const safeId=/^[\w.:-]{1,100}$/
// DSH 0.4 scans bare URIs too. Match the link destination, independent of escaped brackets in its title.
const sessionReference=/dsh-session:[A-Za-z0-9_-]|\]\(\s*dsh-session:/i
function visibleReferenceText(text:string):string{
  // Decode escaped runs separately so unrelated '%' signs cannot hide a reference.
  return text.replace(/(?:%[\da-f]{2})+/gi,run=>Buffer.from(run.replaceAll('%',''),'hex').toString('utf8'))
    .replace(/\p{Cf}/gu,'')
}
export function assertNoSessionReference(text:string):void{
  // Check the original first. Only fold URL escapes, invisible separators and spacing for detection.
  if(sessionReference.test(text))throw Error('SESSION_REFERENCE_NOT_ALLOWED')
  const visible=visibleReferenceText(text)
    .replace(/dsh\s*-\s*session\s*:(?:\s*\/\/\s*)?/gi,'dsh-session:')
  if(sessionReference.test(visible))throw Error('SESSION_REFERENCE_NOT_ALLOWED')
  // A space after the colon also occurs in prose. DSH IDs encode a JSON string, including its quotes.
  for(const [,token] of visible.matchAll(/dsh-session:\s+([A-Za-z0-9_-]+)/g)){
    const id=Buffer.from(token,'base64url').toString('utf8')
    if(id.startsWith('"')&&id.endsWith('"'))throw Error('SESSION_REFERENCE_NOT_ALLOWED')
  }
}
export function assertNoPluginReference(text:string):void{
  // The host expands plugin mentions to local install paths before the next model step.
  if(/dsh-plugin:/i.test(visibleReferenceText(text).replace(/\s+/gu,'')))throw Error('PLUGIN_REFERENCE_NOT_ALLOWED')
}
export function assertNoHostReference(text:string):void{
  assertNoSessionReference(text)
  assertNoPluginReference(text)
}
export function validAlias(s:unknown):s is string {
  return typeof s==='string'&&/^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$/.test(s)
}
export function assertCommand(value:unknown):asserts value is Command{
  if(!value||typeof value!=='object'||Array.isArray(value))fail()
  const v=value as Record<string,unknown>
  const fields=(...allow:string[])=>{
    if(Object.keys(v).some(key=>key!=='kind'&&!allow.includes(key)))fail()
  }
  const number=(name:string,max:number,min=0)=>{
    const n=v[name]
    if(n!==undefined&&(typeof n!=='number'||!Number.isSafeInteger(n)||n<min||n>max))fail()
  }
  const id=(s:unknown)=>{if(typeof s!=='string'||!safeId.test(s))fail()}
  /** 1–MAX_BATCH task ids, each a valid id, no two alike. */
  const batch=(list:unknown)=>{
    if(!Array.isArray(list)||list.length<1||list.length>MAX_BATCH)fail('BATCH_SIZE')
    for(const s of list)if(typeof s!=='string'||!safeId.test(s))fail('BATCH_BAD_ID')
    if(new Set(list).size!==list.length)fail('BATCH_DUPLICATE')
  }
  switch(v.kind){
    case 'submit':
      fields('requestId','text','sessionId','cwd')
      id(v.requestId);if(v.sessionId!==undefined)id(v.sessionId)
      if(typeof v.text!=='string'||!v.text.trim()||v.text.includes('\x00'))fail()
      if(v.text.length>DESKTOP_TEXT_MAX)throw Object.assign(new Error('TEXT_TOO_LONG'),{code:'TEXT_TOO_LONG'})
      if(v.cwd!==undefined){
        if(typeof v.cwd!=='string'||!v.cwd.trim()||v.cwd.length>CWD_MAX||/\p{Cc}/u.test(v.cwd))fail('CWD_INVALID')
        // A session keeps the folder it was opened in; naming one again could only disagree with it.
        if(v.sessionId!==NEW_SESSION)fail('CWD_NEW_ONLY')
      }
      break
    case 'events':fields('id','after','limit');id(v.id);number('after',Number.MAX_SAFE_INTEGER);number('limit',100,1);break
    case 'wait':
      fields('id','ids','after','timeoutMs','until');number('timeoutMs',15000)
      if((v.id===undefined)===(v.ids===undefined))fail('ID_OR_IDS')
      if(v.ids===undefined){
        id(v.id);number('after',Number.MAX_SAFE_INTEGER)
        if(v.until!==undefined&&v.until!=='event'&&v.until!=='terminal')fail()
      }else{
        // A cursor belongs to one job; several jobs are waited for until one of them ends.
        if(v.after!==undefined||v.until!==undefined&&v.until!=='any')fail('WAIT_ANY_ONLY')
        batch(v.ids)
      }
      break
    case 'list':
      fields('limit','requestId','open','afterId','beforeId');number('limit',100,1)
      if(v.open!==undefined&&typeof v.open!=='boolean')fail()
      if(v.open===true&&v.requestId!==undefined)fail()
      if(v.afterId!==undefined){if(v.open!==true)fail();id(v.afterId)}
      if(v.beforeId!==undefined){if(v.open===true||v.requestId!==undefined)fail();id(v.beforeId)}
      if(v.requestId!==undefined)id(v.requestId)
      break
    case 'cancel':case 'status':
      // Exactly one of `id` (the original single form) and `ids` (a batch); `trace` is for a single status.
      if(v.kind==='status')fields('id','ids','trace');else fields('id','ids')
      if((v.id===undefined)===(v.ids===undefined))fail('ID_OR_IDS')
      if(v.ids===undefined){
        id(v.id)
        if(v.trace!==undefined&&typeof v.trace!=='boolean')fail()
      }else{
        if(v.trace!==undefined)fail('TRACE_SINGLE_ONLY')
        batch(v.ids)
      }
      break
    case 'route':
      // sessionId only names a session; it carries no model, budget or path.
      fields('pick','sessionId');if(v.sessionId!==undefined)id(v.sessionId)
      if(v.pick!==undefined&&!isValidPick(v.pick))fail()
      break
    case 'pair':fields('alias');if(!validAlias(v.alias))fail();break
    case 'disconnect':case 'connection':case 'health':fields();break
    default:fail()
  }
}
