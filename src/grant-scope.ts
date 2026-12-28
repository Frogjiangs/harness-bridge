import {hasWindowsAlias} from './dsh-home.ts'

/** Only the host constructs this from a verified pairing. No peer or request fields. */
export type GrantBinding=Readonly<{hostId:string;direction:string;grantId:string;bindingId:string}>

const segment=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
function validParts(parts:string[]){
  return parts.length===4&&parts.every(p=>typeof p==='string'&&segment.test(p)&&!hasWindowsAlias(p))
}
function validV2(scope:string){
  return scope.length<=256&&validParts(scope.slice(3).split('/'))
}
export function grantScope({hostId,direction,grantId,bindingId}:GrantBinding):string{
  const parts=[hostId,direction,grantId,bindingId]
  if(!validParts(parts))throw Error('INVALID_GRANT_SCOPE')
  const scope='v2/'+parts.join('/')
  if(scope.length>256)throw Error('INVALID_GRANT_SCOPE') // JobStore key limit
  return scope
}

/** The journal prefix and the runtime grant come from the same validated local key.
 * Include the final delimiter so "client" and "client-b" never block one another. */
export function resolveScope(scope:string):{uniquePrefix?:string;grantId?:string}{
  if(scope.startsWith('live:'))return {uniquePrefix:'live:'}
  if(!scope.startsWith('v2/'))return {}
  const parts=scope.slice(3).split('/')
  if(scope.length>256||!validParts(parts))throw Error('INVALID_GRANT_SCOPE')
  return {uniquePrefix:scope.slice(0,scope.lastIndexOf('/')+1),grantId:parts[2]}
}

/** The runner's scope was validated when bound. A legacy caller can never inherit a v2 binding. */
export function canAccess(scope:string,authorized?:string):boolean{
  if(scope?.startsWith('v2/'))return scope===authorized&&validV2(scope)
  return authorized===undefined||scope===authorized
}

type Access={
  desktop:boolean;live?:boolean;sessionId?:string;grantScope?:string
  workers?:{owns(sessionId:string):boolean}
}

/** A job already selected by the runner's exact journal scope still needs the
 * connection's session check, including queued jobs without a worker yet. */
export function belongs(scope:string,target:string|undefined,access:Access,separatesWorkers:boolean):boolean{
  if(!canAccess(scope,access.grantScope))return false
  if((!access.desktop&&access.grantScope===undefined)||access.sessionId===undefined)return true
  if(target!==undefined)return target===access.sessionId||access.workers?.owns(target)===true
  if(!access.workers&&separatesWorkers)return false
  return access.grantScope!==undefined||scope===(access.live?'live:':'desktop:')+access.sessionId
}
