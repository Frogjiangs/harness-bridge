/**
 * Which tools this computer has, as the owner's panel learns it: an id and a state each, never a path, a name or a setting.
 * Shared by the host and the panel. No runtime, host or filesystem dependencies.
 */
import { CLIENT_CONNECT_CATALOG, MCP_CLIENTS, isDeviceProfileName, resolveClientId, type McpClient } from './client-catalog.ts'
import { COMMON_CLIENTS } from './client-search.ts'

/**
 * `installed`: here, without a bridge entry. `configured`: its entry starts the current connector. `outdated`: the panel can
 * replace its entry, which starts a connector somewhere else or lacks the time limit, or write the second of its two files. `check`: it has an entry that may not work, such as a disabled one.
 */
export type InstalledState = 'installed' | 'configured' | 'outdated' | 'check'
export type InstalledClient = { id: McpClient; state: InstalledState }

const STATES: ReadonlySet<unknown> = new Set<InstalledState>(['installed', 'configured', 'outdated', 'check'])

/** What a reply says, rebuilt from the ids and states this panel knows. A newer host may know more of either. */
export function parseInstalledClients(value: unknown): readonly InstalledClient[] | undefined {
  if (!Array.isArray(value)) return
  const found = new Map<McpClient, InstalledState>()
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const own = (key: string): unknown => Object.getOwnPropertyDescriptor(item, key)?.value
    const id = own('id'), state = own('state')
    if (typeof id !== 'string' || !Object.hasOwn(MCP_CLIENTS, id) || !STATES.has(state) || found.has(id as McpClient)) continue
    found.set(id as McpClient, state as InstalledState)
  }
  return [...found].map(([id, state]) => ({ id, state }))
}

/** The tools found here, the common ones first and the rest in catalog order. */
export function installedOrder(installed: readonly InstalledClient[]): McpClient[] {
  const here = new Set(installed.map(c => c.id))
  return [...new Set([...COMMON_CLIENTS, ...CLIENT_CONNECT_CATALOG.map(c => c.id)])].filter(id => here.has(id))
}

export function installedState(installed: readonly InstalledClient[], id: McpClient | undefined): InstalledState | undefined {
  return installed.find(c => c.id === id)?.state
}

/** Offered in the panel's form for a new tool before anyone types. */
export const COMMON_NAMES: readonly string[] = ['claude-code', 'codex', 'cursor', 'hermes', 'pi']

/**
 * As many names as `COMMON_NAMES`, those of the tools found here first. A name is not always the tool's id: one that already
 * has access as "claude" is offered by that name, not a second time as "claude-code". `keep` is the name in use, and stays.
 */
export function quickNames(installed: readonly InstalledClient[], saved: readonly string[], keep?: string): readonly string[] {
  if (!installed.length) return COMMON_NAMES
  const nameOf = (id: string) => saved.includes(id) ? id : saved.find(name => resolveClientId(name) === id) ?? id
  // T3 has its own saved access, so its id is no name here.
  const found = installedOrder(installed).filter(isDeviceProfileName)
  const names = [...new Set([...COMMON_NAMES.filter(id => (found as string[]).includes(id)), ...found, ...COMMON_NAMES].map(nameOf))]
    .slice(0, COMMON_NAMES.length)
  return keep === undefined || names.includes(keep) ? names : [...names.slice(0, -1), keep]
}
