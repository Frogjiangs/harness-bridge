import { readFileSync, writeFileSync } from 'node:fs'
import { deviceRecordPath, saveDevice } from '../../src/remembered-device.ts'

/** The record a separate ACP host once kept under a profile name. This version must leave it alone. */
export function saveAcpRecord(dir: string, sessionId: string, profile: string, options: { replace?: boolean } = {}): string {
  saveDevice(dir, sessionId, true, { ...options, profile })
  const path = deviceRecordPath(dir, profile)
  const { profile: _, ...record } = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...record, target: 'acp' }))
  return path
}
