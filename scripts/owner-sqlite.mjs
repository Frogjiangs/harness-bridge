// Peer help and the owner CLI's Node version check must work without SQLite.
let NativeDatabaseSync
export function DatabaseSync(...args) {
  NativeDatabaseSync ??= process.getBuiltinModule?.('node:sqlite')?.DatabaseSync
  if (!NativeDatabaseSync) {
    throw Object.assign(Error('node:sqlite requires Node 24+'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' })
  }
  return new NativeDatabaseSync(...args)
}
