/** One owner-enrolled local device, scoped to a single previously used live
 * session. No wire command creates a grant. The private pairing record stays
 * in the OS user's DSH state, never in the project, receipts, or a prompt. */
import {randomBytes, timingSafeEqual} from 'node:crypto'
import {
  chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import {join} from 'node:path'
import {defaultDshHome} from './dsh-home.ts'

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

export const RECORD_FILE = 'paired-device.v1.json'
const TEMP_PREFIX = '.paired-device.v1.json.'
const TEMP_SUFFIX = '.tmp'
const STALE_TEMP_MS = 60_000
export const deviceDirectory = () => join(defaultDshHome(),'state','harness-bridge')
export const deviceRecordPath = (dir:string) => join(dir, RECORD_FILE)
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

/** True when paired-device.v1.json exists (or dir/file has unsafe link/mode shape) and cannot be loaded as a valid v1 grant. */
export function hasUnreadableDeviceRecord(dir:string):boolean {
  const shape=recordShape(dir)
  if(shape===undefined) return false
  if(shape===false) return true
  return loadDevice(dir)===undefined
}

/** Verify the device directory is not a link and has no unreadable existing record before opening a replacement listener. */
export function assertDeviceDirWritable(dir:string):void {
  try{if(lstatSync(dir).isSymbolicLink())throw Error('DEVICE_DIR_LINK')}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
  if(hasUnreadableDeviceRecord(dir))throw Error('DEVICE_RECORD_UNREADABLE')
}

/** Host-internal disk state tag for detecting external record changes (never exposed to any view or client). */
export function deviceStateTag(dir:string):string {
  const shape=recordShape(dir)
  if(shape===undefined) return 'none'
  if(shape===true){
    const d=loadDevice(dir)
    if(d) return `valid:${d.id}:${d.sessionId}:${d.write?1:0}:${d.rememberedAt??0}`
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
export function writeDeviceRecord(dir:string, device:Device, options:SaveDeviceOptions={}):Device {
  if(!sessionPattern.test(device.sessionId)||typeof device.write!=='boolean') throw Error('INVALID_DEVICE_SCOPE')
  const now=options.now??Date.now
  mkdirSync(dir,{recursive:true,mode:0o700})
  if(lstatSync(dir).isSymbolicLink())throw Error('DEVICE_DIR_LINK')
  if(options.replace===true){
    const shape=recordShape(dir)
    if(shape===false||(shape===true&&!loadDevice(dir)))throw Error('DEVICE_RECORD_UNREADABLE')
  }
  tightenPermissions(dir,0o700)
  cleanupStaleDeviceTemps(dir,now)

  const record=options.replace===true&&device.rememberedAt!==undefined
    ? {format:1,id:device.id,sessionId:device.sessionId,write:device.write,key:device.key.toString('base64url'),rememberedAt:device.rememberedAt}
    : {format:1,id:device.id,sessionId:device.sessionId,write:device.write,key:device.key.toString('base64url')}
  const body=JSON.stringify(record)
  const dest=deviceRecordPath(dir)
  const tmp=join(dir,`${TEMP_PREFIX}${process.pid}.${randomBytes(6).toString('hex')}${TEMP_SUFFIX}`)

  let staged=false
  try{
    const fd=openSync(tmp,'wx',0o600)
    staged=true
    try{
      writeFileSync(fd,body,'utf8')
      fsyncSync(fd)
    }finally{
      closeSync(fd)
    }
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
        if(code==='EXDEV'||code==='ENOSYS'){
          writeFileSync(dest,body,{flag:'wx',mode:0o600})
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
  /** false: fail with EEXIST if any record already exists (CLI exclusive enroll). true: atomic replace. */
  replace?:boolean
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
  const device=createDeviceRecord(sessionId,write,options.now??Date.now)
  return writeDeviceRecord(dir,device,options)
}

/** Installer maintenance command: exclusive create, never overwrite an existing or damaged decision. */
export function enrollDevice(dir:string, sessionId:string, write:boolean, now=Date.now):Device {
  return saveDevice(dir,sessionId,write,{replace:false,now})
}

export function loadDevice(dir:string):Device|undefined {
  if(recordShape(dir)!==true)return
  try{
    const d=JSON.parse(readFileSync(deviceRecordPath(dir),'utf8'))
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

export function stillEnrolled(dir:string, grant:Device):boolean {
  const now=loadDevice(dir)
  return !!now && now.id===grant.id && now.sessionId===grant.sessionId &&
    now.write===grant.write && timingSafeEqual(now.key,grant.key)
}

export function forgetDevice(dir:string, grant:Device):boolean {
  if(!stillEnrolled(dir,grant)) return false
  try{
    unlinkSync(deviceRecordPath(dir))
    return true
  }catch(e){
    if((e as NodeJS.ErrnoException).code==='ENOENT') return false
    throw e
  }
}

/** Explicit owner maintenance removes the record, including a malformed one.
 * A running host uses forgetDevice instead when revoking a specific grant. */
export function clearDevice(dir:string):void {
  try{if(lstatSync(dir).isSymbolicLink())throw Error('DEVICE_DIR_LINK')}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e}
  try{unlinkSync(deviceRecordPath(dir))}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
  cleanupStaleDeviceTemps(dir,()=>Date.now()+STALE_TEMP_MS+1)
}
