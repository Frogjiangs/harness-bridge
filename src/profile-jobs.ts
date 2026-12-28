import {isProfileName} from './client-catalog.ts'
import type {Runner} from './runner.ts'
import type {JobStore} from './store.ts'

/** Tasks that separately remembered tools (`--profile`) sent to one session, for its owner's panel alone: never on a
 * client link. Each grant's tasks are read from its own journal scope by its own runner. Of a sender only `profile`
 * may reach a view: the scope holds the grant's id. */
export type Sender={id:string;runner:Runner;profile?:string;closed:boolean}
type Row=ReturnType<Runner['list']>[number]

/** A tool works in the one session it was granted, as its own link checks too. */
export const inSession=(sender:Sender,job:{sessionId?:string})=>job.sessionId===undefined||job.sessionId===sender.id

/** Two lists, each in the journal's order, as one by when a task was registered. Neither is reordered, not even where
 * the clock was set back in between. */
export function inOrder<T extends {startedAt:number}>(a:readonly T[],b:readonly T[],newest=false):T[]{
  const out:T[]=[]
  let i=0,j=0
  while(i<a.length&&j<b.length){
    const later=b[j]!.startedAt-a[i]!.startedAt
    out.push((newest?later>0:later<0)?b[j++]!:a[i++]!)
  }
  return [...out,...a.slice(i),...b.slice(j)]
}

/** How many tasks a grant ever sent. Counting reads its whole index, and rows are only ever added: the last count
 * holds until there is a newer task. */
const counted=new WeakMap<Runner,{newest:string|undefined;count:number}>()
function countOf(db:JobStore,runner:Runner,newest:string|undefined):number{
  let last=counted.get(runner)
  if(!last||last.newest!==newest)counted.set(runner,last={newest,count:db.countJobs(runner.scope)})
  return last.count
}

/** Open tasks, then the latest others, without those already `held` for review: they keep the row made from their hold.
 * A closed grant shows only what it left open. A grant that cannot be read hides only itself, and one whose history
 * cannot be read still shows what it has open. */
export function toolJobs<S extends Sender>(db:JobStore,senders:readonly S[],held:readonly {id:string;scope:string}[],limit=20){
  const skip=new Set(held.map(row=>row.id)),from=new Map<string,S>()
  let open:Row[]=[],others:Row[]=[],total=0
  for(const sender of senders)try{
    const {runner,closed}=sender,{scope}=runner
    const mine=(job:Row)=>!skip.has(job.id)&&inSession(sender,job)
    const now=runner.listOpen().filter(mine),seen=new Set(now.map(job=>job.id))
    for(const job of now)from.set(job.id,sender)
    open=inOrder(open,now)
    if(closed){total+=now.length;continue}
    const latest=runner.list(limit),rest=latest.filter(job=>mine(job)&&!seen.has(job.id))
    total+=countOf(db,runner,latest[0]?.id)-held.filter(row=>row.scope===scope).length
    for(const job of rest)from.set(job.id,sender)
    others=inOrder(others,rest,true)
  }catch{/* see above */}
  return {open,others,total,from}
}

/** The name a grant was given, also after it was revoked: its scope remembers it. Nothing for T3's own. */
export function toolName(db:JobStore,scope:string):string|undefined{
  if(!scope.startsWith('v2/'))return
  try{const name=db.setting(scope,'desktop-profile');return isProfileName(name)?name:undefined}catch{return}
}
