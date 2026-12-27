/**
 * The folder T3 names for a new work session (`cwd` of a `sessionId:"new"` submit): its real path, or a refusal.
 * DSH confines a "workspace-write" session to its folder, so the folder must not hold the owner's whole profile,
 * a whole drive, DSH itself or its data, Windows, or the settings other programs start from (what is written there
 * would run outside the folder later). Everything else the owner's switch allows.
 */
import {realpathSync,statSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {basename,dirname,isAbsolute,join,parse,relative,sep} from 'node:path'
import {defaultDshHome} from './dsh-home.ts'

/** Canonical path: resolves symlinks even when trailing segments (e.g. an uncreated DSH_HOME) do not exist yet. */
const real=(path:string):string=>{
  try{return realpathSync.native(path)}catch{/* walk up to nearest existing ancestor */}
  const tail:string[]=[]
  let cur=path
  for(;;){
    const parent=dirname(cur)
    if(parent===cur)return path
    tail.push(basename(cur))
    cur=parent
    try{return join(realpathSync.native(cur),...tail.reverse())}catch{/* keep walking up */}
  }
}
/** `path` is `parent` or lies under it. */
const within=(path:string,parent:string)=>{
  const rel=relative(parent,path)
  return rel===''||!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith(`..${sep}`)
}
/** A network or device path (`\\server\share`, `\\?\…`): opening one may send the owner's Windows sign-in elsewhere. */
const remote=(path:string)=>/^[\\/]{2}/u.test(path)

/** Where the running DSH is installed: the folder that holds `resources` (its own Node lies deep inside), else this program's. */
const program=()=>{
  const at=dirname(process.execPath),cut=at.search(/[\\/]resources(?:[\\/]|$)/iu)
  return cut>0?at.slice(0,cut):at
}
const sameSegment=(part:string|undefined,expected:string)=>
  part!==undefined&&(process.platform==='win32'?part.toLowerCase()===expected:part===expected)
/** `~/.claude`, `~/.agents`, `~/.ssh`…; a worktree (`~/.…/worktrees/<project>`) or T3 scratch project (`~/.t3/scratch/<project>`) is an ordinary project. */
const settings=(folder:string,home:string)=>{
  if(!within(folder,home))return false
  const parts=relative(home,folder).split(sep)
  if(!parts[0]!.startsWith('.'))return false
  if(sameSegment(parts[1],'worktrees')&&parts.length>=3)return false
  return !(sameSegment(parts[0],'.t3')&&sameSegment(parts[1],'scratch')&&parts.length>=3)
}
const POSIX_SYSTEM_DIRS:readonly string[]=process.platform==='linux'
  ?['/etc','/proc','/sys','/dev','/boot','/bin','/sbin','/lib','/lib64','/usr']
  :process.platform==='darwin'
    ?['/System','/Library','/Applications','/etc','/private/etc','/usr','/bin','/sbin','/dev']
    :[]

export function workFolder(input:string,user=homedir()):string{
  const env=process.env
  // Judged by its spelling first: a network path is refused before anything opens it.
  if(remote(input))throw Error('FOLDER_NOT_ALLOWED')
  // T3 and DSH do not share a current directory: a relative path names nothing here.
  if(!isAbsolute(input)||process.platform==='win32'&&!/^[A-Za-z]:[\\/]/u.test(input))throw Error('FOLDER_NOT_FOUND')
  let folder:string
  try{
    folder=realpathSync.native(input)
    if(!statSync(folder).isDirectory())throw Error('not a directory')
  }catch{throw Error('FOLDER_NOT_FOUND')}
  const home=real(user),tmp=real(tmpdir())
  const closed=[defaultDshHome(env,home),program(),env.APPDATA,env.SystemRoot,env.ProgramFiles,env['ProgramFiles(x86)'],env.ProgramData]
    .filter((p):p is string=>!!p).map(real)
  const sys=POSIX_SYSTEM_DIRS.map(real)
  if(remote(folder)||folder===parse(folder).root
    ||[home,tmp,...closed,...sys].some(p=>within(p,folder))
    ||closed.some(p=>within(folder,p))
    ||sys.some(p=>within(folder,p)&&!within(folder,tmp)&&!within(folder,home))
    ||settings(folder,home))throw Error('FOLDER_NOT_ALLOWED')
  return folder
}
