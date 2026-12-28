import { CWD_MAX } from './protocol.ts'

/** Preview paths are local. Use the same path syntax when choosing shell quoting and when displaying a host path. */
function localPath(value: unknown): 'windows' | 'posix' | undefined {
  if (typeof value !== 'string' || value.length > CWD_MAX || !value.isWellFormed()
    || /[\x00-\x1f\x7f-\x9f\u2028\u2029"<>|]|[\\/]\.{1,2}[\\/]/.test(value)) return
  if (/^[A-Za-z]:[\\/]/.test(value)) return 'windows'
  if (/^\/[^/\\]/.test(value) && !value.includes('\\')) return 'posix'
}

export function localScriptPath(value: unknown): 'windows' | 'posix' | undefined {
  if (typeof value === 'string' && /[\\/][^\\/]+\.mjs$/.test(value)) return localPath(value)
}

/** Only a matching local Node executable may accompany an absolute connector path. */
export function isSafeConnectorNodePath(value: unknown, script: unknown): value is string {
  const platform = localScriptPath(script)
  if (!platform || typeof value !== 'string' || localPath(value) !== platform) return false
  return platform === 'windows' ? /[\\/]node\.exe$/i.test(value) && !/[:*?]/.test(value.slice(2)) : value.endsWith('/node')
}

export function isSafeConnectorCliPath(value: unknown): value is string {
  return value === 'dsh-bridge.mjs' || (typeof value === 'string'
    && /[\\/]dsh-bridge\.mjs$/.test(value) && localScriptPath(value) !== undefined)
}
