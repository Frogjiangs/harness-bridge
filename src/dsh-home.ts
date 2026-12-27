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
