/** The Desktop contract, checked once per provision. Never call a model, open a
 * session or inspect a grant to find out whether a method is still present. */
import type { Context } from '@deepseek-ai/cordis'

const methods = {
  llm: ['listProviders'],
  sessions: ['get'],
  agents: ['get', 'list', 'create', 'turnBoundaryOf', 'currentInitiator'],
  // Persistence backing the work session and its durable prefix.
  sessionPersistence: ['stat', 'open', 'create'],
  typert: ['register'],
  // The RPC entry point. Prompt introspection and live-client checks are optional.
  typertGateway: ['invoke'],
  connection: [],
} as const
const adapterMethods = ['registerAdapter', 'prepareCall'] as const
export const nativeServices = Object.keys(methods) as Array<keyof typeof methods>

function field(object: object, name: string): unknown {
  try { return Reflect.get(object, name) } catch { return undefined }
}

function objectLike(value: unknown): value is object {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

export function missingHostCapabilities(ctx: Context, simulation = false): string[] {
  const missing: string[] = []
  for (const name of nativeServices) {
    let service: unknown
    try { service = ctx.get(name) } catch { /* a withdrawn proxy is unavailable */ }
    if (!objectLike(service)) {
      missing.push(name)
      continue
    }
    for (const key of methods[name]) {
      if (typeof field(service, key) !== 'function') missing.push(name + '.' + key)
    }
    if (name === 'llm' && simulation) {
      for (const key of adapterMethods) if (typeof field(service, key) !== 'function') missing.push('llm.' + key)
    }
    if (name === 'connection') {
      if (typeof field(service, 'allowsRemoteAuthorities') !== 'boolean') missing.push('connection.allowsRemoteAuthorities')
      const peer = field(service, 'browserPeer')
      const principal = objectLike(peer) && field(peer, 'principal')
      const signal = objectLike(peer) && field(peer, 'signal')
      if (!objectLike(principal) || typeof field(principal, 'kind') !== 'string'
        || !objectLike(signal) || typeof field(signal, 'aborted') !== 'boolean') missing.push('connection.browserPeer')
    }
  }
  return missing
}

// Do not reflect arbitrary prerelease text, build metadata or provider errors.
export function hostVersion(value: unknown): string {
  return typeof value === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:rc|beta|alpha)\.\d{1,6})?$/.test(value)
    ? value : 'unknown'
}

const names = new Set<string>([
  ...nativeServices, ...nativeServices.flatMap(name => methods[name].map(key => name + '.' + key)),
  ...adapterMethods.map(key => 'llm.' + key), 'connection.allowsRemoteAuthorities', 'connection.browserPeer',
])

export type HostMismatch = { hostVersion: string; missingCapabilities: string[] }

/** Rebuild only the bridge's fixed names. Both activation readers use this contract. */
export function parseMismatch(version: unknown, missing: unknown): HostMismatch | undefined {
  if (typeof version !== 'string' || hostVersion(version) !== version || !Array.isArray(missing)
    || !missing.length || missing.length > names.size) return
  for (const key of missing) if (typeof key !== 'string' || !names.has(key)) return
  if (new Set(missing).size !== missing.length) return
  return { hostVersion: version, missingCapabilities: [...missing] }
}
