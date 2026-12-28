/** Where DSH keeps its data, by DSH's own rule. Kept here so that neither the connector nor the core needs a DSH package for it. */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** `$DSH_HOME`, or `~/.dsh` while that is unset or blank. A leading `~` is the user's home. The value is used as written, never
 * trimmed: DSH does not trim it either, and the two sides must look for the grant in the same folder. */
export function defaultDshHome(env: NodeJS.ProcessEnv = process.env, user = homedir()): string {
  const raw = env.DSH_HOME?.trim() ? env.DSH_HOME : join(user, '.dsh')
  if (raw === '~') return resolve(user)
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return resolve(join(user, raw.slice(2)))
  return resolve(raw)
}

/** Keep Windows aliases out of portable profile names and grant segments on every OS. */
export function hasWindowsAlias(name: string): boolean {
  return /[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
}

export function assertProfile(profile: string): void {
  if (typeof profile !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(profile) ||
      profile.includes('..') || hasWindowsAlias(profile)) throw Error('INVALID_PROFILE')
}

/** The implicit T3 grant has no profile name. Peer IDs have their own namespace. */
export function assertDeviceProfile(profile: string): void {
  assertProfile(profile)
  if (profile === 't3' || profile === 'default') throw Error('INVALID_PROFILE')
}

export function profileDirectory(dir: string, profile?: string): string {
  if (profile === undefined) return dir
  assertProfile(profile)
  return join(dir, 'profiles', profile)
}
