/**
 * Harness Bridge · the bridge's second capability provider: read-only facts
 * about the DSH host that do not come from Smart Flash, so the bridge can still
 * say what it runs on when Flash is disabled, withdrawn or never installed.
 *
 * Sources are DSH's own, read the way its startup diagnostics read them:
 * - a native service is available while `ctx.get(name)` finds a provider whose
 *   fiber is active (the strict lookup; nothing is injected or held);
 * - a plugin is loaded while a Loader entry for its package has an active
 *   fiber (`ctx.get('loader')`, else the entries tagged on registered fibers);
 * - a version is what `ctx.get('pluginPackages').packageOf()` reads from the
 *   installed package manifest of the entry that provides it, and only when it
 *   is a plain semantic version.
 *
 * Only the allowlisted capability ids below are ever reported, as
 * `{ id, available, version? }`. Module specifiers, entry ids, package
 * directories, manifests, base URLs, plugin configuration, service values and
 * settings never leave this module: specifiers are compared, never copied, and
 * nothing here reads `config`, `options.config`, settings or credentials. No
 * probe writes, polls, imports a plugin or calls a service method.
 */
import type { Context } from '@deepseek-ai/cordis'

/** One reported host capability. `version` is a validated semantic version, only when known. */
export type HostCapability = { id: string; available: boolean; version?: string }

type ServiceProbe = { readonly id: string; readonly service: string }
type PluginProbe = { readonly id: string; readonly plugin: string }
type NativeProbe = ServiceProbe | PluginProbe

/**
 * The allowlist, in report order. Services: what the live host runs on (agent
 * runtime, sessions, models, file confinement, the owner's panel channel).
 * Plugins: the bridge's own installed package and DSH's native model-provider
 * plugin, which is not Smart Flash.
 */
export const NATIVE_PROBES: readonly NativeProbe[] = [
  { id: 'bridge.plugin', plugin: '@personal/harness-bridge' },
  { id: 'dsh.llm-pi-ai', plugin: '@deepseek-ai/dsh-llm-pi-ai' },
  { id: 'dsh.agents', service: 'agents' },
  { id: 'dsh.sessions', service: 'sessions' },
  { id: 'dsh.llm', service: 'llm' },
  { id: 'dsh.sandbox-policy', service: 'sandboxPolicy' },
  { id: 'dsh.remote', service: 'typertGateway' },
  { id: 'dsh.connection', service: 'connection' },
  { id: 'dsh.plugin-packages', service: 'pluginPackages' },
  { id: 'dsh.computer-use', service: 'computerUse' },
  { id: 'dsh.working-directory', service: 'workingDirectory' },
]

/** Every native capability id, in report order. */
export const NATIVE_CAPABILITY_IDS: readonly string[] = NATIVE_PROBES.map(probe => probe.id)
const NATIVE_PLUGINS = NATIVE_PROBES.flatMap(probe => 'plugin' in probe ? [probe.plugin] : [])

/** A plain semantic version, at most 64 characters. Anything else is not reported. */
const SEMVER = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const MAX_VERSION = 64
/** `FiberState.ACTIVE` in @deepseek-ai/cordis 4.2 (a const enum, so not importable at runtime). */
const ACTIVE = 2
/** Bound on the entries walked per report. */
const MAX_ENTRIES = 1024
const ISOLATE = Symbol.for('cordis.isolate')

/**
 * @param value - a candidate version.
 * @returns `value` when it is a plain semantic version, else `undefined`.
 */
export function safeVersion(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= MAX_VERSION && SEMVER.test(value) ? value : undefined
}

type Loose = Record<PropertyKey, unknown>

function objectLike(value: unknown): value is Loose {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

/** `obj[key]`, or `undefined` when `obj` is not an object or reading it throws. */
function at(value: unknown, key: PropertyKey): unknown {
  if (!objectLike(value)) return undefined
  try {
    return value[key]
  } catch {
    return undefined
  }
}

/** The structural part of a Loader `Entry` this module reads. */
type EntryLike = { options?: { name?: unknown }; fiber?: unknown; parent?: unknown }

function moduleOf(entry: unknown): string | undefined {
  const name = at(at(entry, 'options'), 'name')
  return typeof name === 'string' ? name : undefined
}

function baseOf(entry: unknown): string | undefined {
  const base = at(at(at(at(entry, 'parent'), 'tree'), 'ctx'), 'baseUrl')
  return typeof base === 'string' ? base : undefined
}

function activeEntry(entry: unknown): boolean {
  return at(at(entry, 'fiber'), 'state') === ACTIVE
}

/** The installed version of `entry`'s package, from DSH's package metadata. */
function entryVersion(ctx: Context, entry: unknown): string | undefined {
  const specifier = moduleOf(entry)
  const base = baseOf(entry)
  if (specifier === undefined || base === undefined) return undefined
  let packages: unknown
  try {
    packages = ctx.get('pluginPackages')
  } catch {
    return undefined
  }
  const packageOf = at(packages, 'packageOf')
  if (typeof packageOf !== 'function') return undefined
  try {
    return safeVersion(at(packageOf.call(packages, specifier, base), 'version'))
  } catch {
    return undefined
  }
}

/** One bounded walk for the requested package names, active entries first within each package. */
function entriesOf(ctx: Context, plugins: readonly string[]): Map<string, EntryLike[]> {
  const found = new Map<string, EntryLike[]>(plugins.map(name => [name, []]))
  const seen = new Set<unknown>()
  const consider = (entry: unknown) => {
    if (seen.has(entry)) return
    const name = moduleOf(entry)
    const matches = name === undefined ? undefined : found.get(name)
    if (!matches) return
    seen.add(entry)
    matches.push(entry as EntryLike)
  }
  let loader: unknown
  try {
    loader = ctx.get('loader')
  } catch {
    loader = undefined
  }
  const entries = at(loader, 'entries')
  let walked = 0
  try {
    if (typeof entries === 'function') {
      for (const entry of entries.call(loader) as Iterable<unknown>) {
        if (++walked > MAX_ENTRIES) break
        consider(entry)
      }
    } else {
      // No Loader service: entries are still tagged on the fibers they started.
      for (const runtime of ctx.registry.values()) {
        for (const fiber of runtime.fibers) {
          if (++walked > MAX_ENTRIES) break
          const entry = at(fiber, 'entry')
          if (entry !== undefined) consider(entry)
        }
      }
    }
  } catch {
    // A damaged entry tree reports what was read so far.
  }
  for (const matches of found.values()) matches.sort((a, b) => Number(activeEntry(b)) - Number(activeEntry(a)))
  return found
}

/**
 * The installed version of a plugin package as DSH's Loader resolves it.
 * @param ctx - any context of the host.
 * @param plugin - exact package name, as configured.
 * @returns the version, or `undefined` when the package is not configured or the metadata is unavailable.
 */
export function pluginVersion(ctx: Context, plugin: string): string | undefined {
  for (const entry of entriesOf(ctx, [plugin]).get(plugin) ?? []) {
    const version = entryVersion(ctx, entry)
    if (version !== undefined) return version
  }
  return undefined
}

function pluginState(ctx: Context, entries: EntryLike[]): Omit<HostCapability, 'id'> {
  const available = entries.some(activeEntry)
  for (const entry of entries) {
    const version = entryVersion(ctx, entry)
    if (version !== undefined) return { available, version }
  }
  return { available }
}

/** The Loader entry of the plugin that provides `service`, through Cordis' service store. */
function providerEntry(ctx: Context, service: string): unknown {
  const label = at(at(ctx, ISOLATE), service)
  if (typeof label !== 'symbol') return undefined
  const impl = at(at(at(ctx, 'reflect'), 'store'), label)
  let fiber = at(at(impl, 'ctx'), 'fiber')
  for (let depth = 0; depth < 32 && objectLike(fiber); depth++) {
    const entry = at(fiber, 'entry')
    if (entry !== undefined) return entry
    const parent = at(at(fiber, 'parent'), 'fiber')
    if (parent === fiber) break
    fiber = parent
  }
  return undefined
}

function serviceState(ctx: Context, service: string): Omit<HostCapability, 'id'> {
  let value: unknown
  try {
    value = ctx.get(service)
  } catch {
    return { available: false }
  }
  if (value === undefined || value === null) return { available: false }
  const version = entryVersion(ctx, providerEntry(ctx, service))
  return version === undefined ? { available: true } : { available: true, version }
}

/** Create once per synchronous report. Service-only queries never walk the Loader. */
export function createNativeReader(ctx: Context) {
  let plugins: Map<string, EntryLike[]> | undefined
  return (probe: NativeProbe): HostCapability => {
    let state: Omit<HostCapability, 'id'>
    try {
      if ('service' in probe) state = serviceState(ctx, probe.service)
      else {
        plugins ??= entriesOf(ctx, NATIVE_PLUGINS)
        state = pluginState(ctx, plugins.get(probe.plugin) ?? [])
      }
    } catch {
      state = { available: false }
    }
    return state.version === undefined
      ? { id: probe.id, available: state.available }
      : { id: probe.id, available: state.available, version: state.version }
  }
}

/**
 * Read the allowlisted native capabilities now. Never throws; an unreadable
 * source reports `available: false` without a version.
 * @param ctx - any context of the host.
 * @param ids - a subset of {@link NATIVE_CAPABILITY_IDS}; unknown ids are ignored. Default: all.
 * @returns one capability per known id, in allowlist order.
 */
export function inspectNative(ctx: Context, ids: readonly string[] = NATIVE_CAPABILITY_IDS): HostCapability[] {
  const probes = ids === NATIVE_CAPABILITY_IDS ? NATIVE_PROBES : NATIVE_PROBES.filter(probe => ids.includes(probe.id))
  return probes.map(createNativeReader(ctx))
}
