/** One owner-enrolled local device, scoped to a single previously used live
 * session. No wire command creates a grant. The private pairing record stays
 * in the OS user's DSH state, never in the project, receipts, or a prompt. */
import {randomBytes, timingSafeEqual} from 'node:crypto'
import {
  chmodSync, closeSync, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import {join} from 'node:path'
import {assertDeviceProfile,defaultDshHome,profileDirectory} from './dsh-home.ts'

export type Device = Readonly<{
  id:string
  sessionId:string
  write:boolean
  key:Buffer
  rememberedAt?:number
}>

/** Secret-free view of the remembered device, safe to expose in the local owner's panel. */
export type DeviceSummary = Readonly<{
  sessionId:string
  write:boolean
  rememberedAt?:number
}>

/** One separately remembered Desktop client for the owner's panel. No id, key or path. */
export type ProfileSummary = Readonly<DeviceSummary & {profile:string;unreadable?:true}>

export const RECORD_FILE = 'paired-device.v1.json'
const TEMP_PREFIX = '.paired-device.v1.json.'
const TEMP_SUFFIX = '.tmp'
const STALE_TEMP_MS = 60_000
export const deviceDirectory = (profile?:string) => profileDirectory(join(defaultDshHome(),'state','harness-bridge'),profile)
export const deviceRecordPath = (dir:string,profile?:string) => join(profileDirectory(dir,profile), RECORD_FILE)
export const devicePipe = (d:Device) => 'hb-device-'+d.id
export const sessionPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/

export function summarizeDevice(d:Device):DeviceSummary {
  return Object.freeze({
    sessionId:d.sessionId,
    write:d.write,
    ...(d.rememberedAt!==undefined?{rememberedAt:d.rememberedAt}:{}),
  })
}

function tightenPermissions(path:string, mode:number):void {
  if(process.platform==='win32') return
  try{
    const current=statSync(path).mode & 0o777
    if((current & 0o077)!==0) chmodSync(path, mode)
  }catch{/* best-effort */}
}

/** Inspect each added component before descending. A redirected parent must
 * never turn a profile read, replacement or revocation into another grant's. */
function checkProfileDirs(base:string,dir?:string,create=false):boolean {
  const paths=[base,join(base,'profiles')]
  if(dir!==undefined)paths.push(dir)
  for(const path of paths){
    let st=lstatSync(path,{throwIfNoEntry:false})
    if(!st){
      if(!create)return false
      // Only the base can need missing ancestors. A concurrent creator still has to pass lstat.
      try{mkdirSync(path,{recursive:path===base,mode:0o700})}
      catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
      st=lstatSync(path)
    }
    if(st.isSymbolicLink()||!st.isDirectory())throw Error('DEVICE_DIR_LINK')
    if(path!==base&&process.platform!=='win32'&&(st.mode&0o777)!==0o700){
      if(!create)throw Error('DEVICE_DIR_PERMISSIONS')
      chmodSync(path,0o700)
    }
  }
  return true
}

/** Read only the names. Each record still needs the full per-component and file checks. */
export function deviceProfileNames(base:string):string[] {
  if(!checkProfileDirs(base))return []
  return readdirSync(join(base,'profiles')).filter(name=>{
    try{assertDeviceProfile(name);return true}catch{return false}
  }).sort()
}

/** undefined: no record. false: the directory is a link/junction, or the record is not a plain,
 * single-linked file (or, on POSIX, is readable by others). true: a plain record. */
function recordShape(dir:string):boolean|undefined {
  try{if(lstatSync(dir).isSymbolicLink())return false}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;return false}
  let st:ReturnType<typeof lstatSync>
  try{st=lstatSync(deviceRecordPath(dir))}
  catch(e){return (e as NodeJS.ErrnoException).code==='ENOENT'?undefined:false}
  if(!st.isFile()||st.nlink!==1)return false
  if(process.platform!=='win32'&&(st.mode&0o077)!==0)return false
  return true
}

/** Whose a plain record that loadDevice refused is. One that names a target, even cut short, is not a Desktop grant. */
function recordOwner(dir:string):'desktop'|'acp'|'unknown' {
  const body=readFileSync(deviceRecordPath(dir),'utf8')
  let record
  try{record=JSON.parse(body)}catch{
    return /"target"\s*:\s*"acp"/.test(body)?'acp':/"target"\s*:/.test(body)?'unknown':'desktop'
  }
  return record?.target===undefined?'desktop':record.target==='acp'?'acp':'unknown'
}

/** One named record the owner's panel may act on. `tag` tells it from any other that takes the name. Both `tag` and
 * `device` stay inside the host. */
export type ProfileRecord = Readonly<{summary:ProfileSummary;tag:string;device?:Device}>

/** undefined: no record, or not the panel's to remove. ACP grants never are. A damaged record is only when clearDevice
 * would remove it: not a link, a shared file or one that names another target. */
export function readProfileRecord(base:string,profile:string):ProfileRecord|undefined {
  const device=loadDevice(base,profile)
  if(device)return {summary:{profile,...summarizeDevice(device)},tag:deviceTag(device),device}
  try{
    const dir=profileDirectory(base,profile)
    if(checkProfileDirs(base,dir)&&recordShape(dir)&&recordOwner(dir)==='desktop'){
      return {summary:{profile,sessionId:'',write:false,unreadable:true},tag:deviceStateTag(base,profile)}
    }
  }catch{/* an unsafe folder, or a file that is gone or in use */}
}

/** Every named Desktop grant, for the owner's panel. */
export function listProfileRecords(base:string):ProfileRecord[] {
  return deviceProfileNames(base).flatMap(profile=>readProfileRecord(base,profile)??[])
}

/** An ACP grant under a profile name. Nothing here loads, lists or removes it. */
export function isAcpRecord(base:string,profile:string):boolean {
  try{
    const dir=profileDirectory(base,profile)
    return checkProfileDirs(base,dir)&&recordShape(dir)===true&&recordOwner(dir)==='acp'
  }catch{return false}
}

/** True when paired-device.v1.json exists (or dir/file has unsafe link/mode shape) and cannot be loaded as a valid v1 grant. */
export function hasUnreadableDeviceRecord(base:string,profile?:string):boolean {
  const dir=profileDirectory(base,profile)
  if(profile!==undefined)try{checkProfileDirs(base,dir)}catch{return true}
  const shape=recordShape(dir)
  if(shape===undefined) return false
  if(shape===false) return true
  return loadDevice(base,profile)===undefined
}

/** Verify the device directory is not a link and has no unreadable existing record before opening a replacement listener. */
export function assertDeviceDirWritable(base:string,profile?:string):void {
  const dir=profileDirectory(base,profile)
  if(profile!==undefined)checkProfileDirs(base,dir)
  try{if(lstatSync(dir).isSymbolicLink())throw Error('DEVICE_DIR_LINK')}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
  if(hasUnreadableDeviceRecord(base,profile))throw Error('DEVICE_RECORD_UNREADABLE')
}

/** The tag of a readable grant. A new enrollment always has its own id. */
export const deviceTag = (d:Device) => `valid:${d.id}:${d.sessionId}:${d.write?1:0}:${d.rememberedAt??0}`

/** Host-internal disk state tag for detecting external record changes (never exposed to any view or client). */
export function deviceStateTag(base:string,profile?:string):string {
  const dir=profileDirectory(base,profile)
  if(profile!==undefined)try{checkProfileDirs(base,dir)}catch{return 'unreadable:dir'}
  const shape=recordShape(dir)
  if(shape===undefined) return 'none'
  if(shape===true){
    const d=loadDevice(base,profile)
    if(d) return deviceTag(d)
  }
  try{
    const st=lstatSync(deviceRecordPath(dir))
    return `unreadable:${Math.trunc(st.mtimeMs)}:${st.size}:${st.nlink}`
  }catch{
    return 'unreadable:dir'
  }
}

/** Generate a fresh in-memory Device record without touching disk. */
export function createDeviceRecord(sessionId:string, write:boolean, now=Date.now):Device {
  if(!sessionPattern.test(sessionId)||typeof write!=='boolean') throw Error('INVALID_DEVICE_SCOPE')
  const at=Math.trunc(now())
  if(!Number.isSafeInteger(at)||at<=0) throw Error('INVALID_DEVICE_TIMESTAMP')
  return Object.freeze({id:randomBytes(16).toString('hex'),sessionId,write,key:randomBytes(32),rememberedAt:at})
}

/** Atomically commit an already-generated Device record to disk (used after opening its listener so listener failure leaves old state untouched). */
export function writeDeviceRecord(base:string, device:Device, options:SaveDeviceOptions={}):Device {
  if(!sessionPattern.test(device.sessionId)||typeof device.write!=='boolean') throw Error('INVALID_DEVICE_SCOPE')
  if(options.profile!==undefined)assertDeviceProfile(options.profile)
  const now=options.now??Date.now
  const dir=profileDirectory(base,options.profile)
  if(options.profile!==undefined)checkProfileDirs(base,dir,true)
  else mkdirSync(dir,{recursive:true,mode:0o700})
  if(lstatSync(dir).isSymbolicLink())throw Error('DEVICE_DIR_LINK')
  if(options.replace===true){
    const shape=recordShape(dir)
    if(shape===false||(shape===true&&!loadDevice(base,options.profile)))throw Error('DEVICE_RECORD_UNREADABLE')
  }
  tightenPermissions(dir,0o700)
  cleanupStaleDeviceTemps(dir,now)

  const record=options.replace===true&&device.rememberedAt!==undefined
    ? {format:1,id:device.id,sessionId:device.sessionId,write:device.write,key:device.key.toString('base64url'),rememberedAt:device.rememberedAt}
    : {format:1,id:device.id,sessionId:device.sessionId,write:device.write,key:device.key.toString('base64url')}
  // Bind Desktop records to their enrollment name. A copied T3 file must not
  // connect to T3's pipe when the connector was launched for another profile.
  const body=JSON.stringify({...record,profile:options.profile})
  const dest=deviceRecordPath(dir)
  const tmp=join(dir,`${TEMP_PREFIX}${process.pid}.${randomBytes(6).toString('hex')}${TEMP_SUFFIX}`)

  let staged=false
  const writePrivate=(file:string)=>{
    const fd=openSync(file,'wx',0o600)
    if(file===tmp)staged=true
    try{
      if(options.profile!==undefined&&process.platform!=='win32')fchmodSync(fd,0o600)
      writeFileSync(fd,body,'utf8')
      fsyncSync(fd)
    }finally{
      closeSync(fd)
    }
  }
  try{
    writePrivate(tmp)
    tightenPermissions(tmp,0o600)
    options.onStage?.(tmp)
    if(options.replace===true){
      renameSync(tmp,dest)
      staged=false
    }else{
      try{
        linkSync(tmp,dest)
      }catch(e){
        const code=(e as NodeJS.ErrnoException)?.code
        if(!options.strictAtomic&&(code==='EXDEV'||code==='ENOSYS')){
          if(options.profile!==undefined)writePrivate(dest)
          else writeFileSync(dest,body,{flag:'wx',mode:0o600})
        }else{
          throw e
        }
      }
    }
  }finally{
    if(staged){
      try{unlinkSync(tmp)}catch{/* already moved or removed */}
    }
  }
  return Object.freeze({
    id:device.id,sessionId:device.sessionId,write:device.write,key:device.key,
    ...(options.replace===true&&device.rememberedAt!==undefined?{rememberedAt:device.rememberedAt}:{}),
  })
}

/** Sweep orphaned temp files left behind by an abrupt power cut without touching active writers. */
export function cleanupStaleDeviceTemps(dir:string, now=Date.now):void {
  try{
    const cutoff=now()-STALE_TEMP_MS
    for(const entry of readdirSync(dir)){
      if(!entry.startsWith(TEMP_PREFIX)||!entry.endsWith(TEMP_SUFFIX))continue
      const full=join(dir,entry)
      try{
        const st=statSync(full)
        if(st.isFile()&&st.mtimeMs<=cutoff)unlinkSync(full)
      }catch{/* concurrent writer or already removed */}
    }
  }catch{/* directory may not exist yet */}
}

export type SaveDeviceOptions = {
  profile?:string
  /** false: fail with EEXIST if any record already exists (CLI exclusive enroll). true: atomic replace. */
  replace?:boolean
  /** true: refuse non-atomic fallback if hard-link commit fails with EXDEV/ENOSYS. */
  strictAtomic?:boolean
  now?:()=>number
  /** Test seam invoked after the staged temp file is fsynced and closed, right before commit. */
  onStage?:(tempPath:string)=>void
}

/**
 * Atomically write paired-device.v1.json with owner-only permissions (0700 dir / 0600 file).
 * Writes to a unique temp file in `dir`, fsyncs and closes it, then commits atomically:
 * - replace=false: linkSync (fails EEXIST if target already exists or is damaged), then unlink temp.
 * - replace=true: renameSync (power-cut safe replacement; target is always either complete old or complete new).
 */
export function saveDevice(dir:string, sessionId:string, write:boolean, options:SaveDeviceOptions={}):Device {
  return writeDeviceRecord(dir,createDeviceRecord(sessionId,write,options.now??Date.now),options)
}

/** Installer maintenance command: exclusive create, never overwrite an existing or damaged decision. */
export function enrollDevice(dir:string, sessionId:string, write:boolean, now=Date.now,profile?:string):Device {
  return saveDevice(dir,sessionId,write,{replace:false,now,profile})
}

export function loadDevice(base:string,profile?:string):Device|undefined {
  const dir=profileDirectory(base,profile)
  if(profile!==undefined)try{checkProfileDirs(base,dir)}catch{return}
  if(recordShape(dir)!==true)return
  try{
    const d=JSON.parse(readFileSync(deviceRecordPath(dir),'utf8'))
    if(d.target!==undefined)return
    if(profile!==undefined)assertDeviceProfile(profile)
    if(d.profile!==profile)return
    if(d?.format!==1 || typeof d.sessionId!=='string' || !sessionPattern.test(d.sessionId) ||
       typeof d.id!=='string'||!/^[0-9a-f]{32}$/.test(d.id)||typeof d.write!=='boolean' ||
       typeof d.key!=='string'||!/^[\w-]{43}$/.test(d.key)) return
    let rememberedAt:number|undefined
    if(d.rememberedAt!==undefined){
      if(typeof d.rememberedAt!=='number'||!Number.isSafeInteger(d.rememberedAt)||d.rememberedAt<=0) return
      rememberedAt=d.rememberedAt
    }
    const key=Buffer.from(d.key,'base64url')
    if(key.length!==32 || key.toString('base64url')!==d.key) return
    return Object.freeze({id:d.id,sessionId:d.sessionId,write:d.write,key,...(rememberedAt!==undefined?{rememberedAt}:{})})
  }catch{return}
}

export function stillEnrolled(dir:string, grant:Device,profile?:string):boolean {
  const now=loadDevice(dir,profile)
  return !!now && now.id===grant.id && now.sessionId===grant.sessionId &&
    now.write===grant.write && timingSafeEqual(now.key,grant.key)
}

export function forgetDevice(dir:string, grant:Device,profile?:string):boolean {
  if(!stillEnrolled(dir,grant,profile)) return false
  try{
    unlinkSync(deviceRecordPath(dir,profile))
    return true
  }catch(e){
    if((e as NodeJS.ErrnoException).code==='ENOENT') return false
    throw e
  }
}

/** Explicit owner maintenance removes the record, including a malformed one.
 * A running host uses forgetDevice instead when revoking a specific grant. */
export function clearDevice(base:string,profile?:string,{skipAcp=false,damagedOnly=false}={}):void {
  const dir=profileDirectory(base,profile)
  if(profile!==undefined){
    assertDeviceProfile(profile)
    if(!checkProfileDirs(base,dir))return
    const shape=recordShape(dir)
    if(shape===undefined)return
    if(!shape)throw Error('DEVICE_RECORD_UNREADABLE')
    // Explicit owner cleanup can remove a valid Desktop grant, but only by
    // identity. A repair of a previously unreadable record must never do so.
    if(!damagedOnly&&!skipAcp){
      const grant=loadDevice(base,profile)
      if(grant){
        if(!forgetDevice(base,grant,profile))throw Error('DEVICE_RECORD_UNREADABLE')
        return
      }
    }
    const owner=recordOwner(dir)
    if(skipAcp&&owner==='acp')return
    if(owner!=='desktop'||loadDevice(base,profile))throw Error('DEVICE_RECORD_UNREADABLE')
  }else if(damagedOnly){
    const shape=recordShape(dir)
    if(shape===undefined)return
    if(!shape)throw Error('DEVICE_RECORD_UNREADABLE')
    const owner=recordOwner(dir)
    if(skipAcp&&owner==='acp')return
    if(owner!=='desktop'||loadDevice(base))throw Error('DEVICE_RECORD_UNREADABLE')
  }
  try{if(lstatSync(dir).isSymbolicLink())throw Error('DEVICE_DIR_LINK')}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e}
  try{unlinkSync(deviceRecordPath(dir))}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
  cleanupStaleDeviceTemps(dir,()=>Date.now()+STALE_TEMP_MS+1)
}
