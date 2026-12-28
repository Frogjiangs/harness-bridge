/**
 * B01 · the bridge's second, non-Flash capability provider.
 *
 * Real @deepseek-ai/cordis 4.2 (DSH 0.3.0-rc.2) contexts in memory. DSH's
 * Loader tags every plugin fiber it starts with its entry (`fiber.entry`) and
 * DSH's `pluginPackages` service reads installed manifests; both are given here
 * in their structural shape, reading the real manifests installed under this
 * project's node_modules. No network, no DSH home, no model.
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { NATIVE_CAPABILITY_IDS, NATIVE_PROBES, inspectNative, pluginVersion, safeVersion } from '../../../src/native-inspection.ts'
import { FLASH_CAPABILITY, FLASH_PACKAGES, HOST_CAPABILITIES, inspectHost } from '../../../src/live-service.ts'

const projectRoot = fileURLToPath(new URL('../../../', import.meta.url))
const baseUrl = pathToFileURL(join(projectRoot, 'package.json')).href
const installed = (name: string) => JSON.parse(readFileSync(join(projectRoot, 'node_modules', name, 'package.json'), 'utf8')).version as string

/** DSH's `pluginPackages.packageOf`, structurally: the package that owns a bare specifier, read from disk. */
function pluginPackages(overrides: Record<string, unknown> = {}) {
  const reads: string[] = []
  return {
    reads,
    service: {
      packageOf(specifier: string, parentURL: string) {
        reads.push(specifier)
        if (Object.hasOwn(overrides, specifier)) {
          const value = overrides[specifier]
          if (value instanceof Error) throw value
          return value
        }
        const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
        for (const dir of createRequire(parentURL).resolve.paths(name) ?? []) {
          const manifestPath = join(dir, name, 'package.json')
          if (!existsSync(manifestPath)) continue
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
          return { name, version: manifest.version, dir: join(dir, name), manifestPath, manifest }
        }
        return undefined
      },
    },
  }
}

/** A Loader entry in the shape DSH's Loader gives it; `config` must never be read. */
function entry(name: string, fiber?: Fiber) {
  return {
    id: 'x9k2',
    options: { id: 'x9k2', name, config: { apiKey: 'sk-live-should-never-leak', baseURL: 'https://private.invalid' } },
    fiber,
    parent: { tree: { ctx: { baseUrl } } },
  }
}

/** Load a plugin that provides `services`, tagged as the Loader would tag it when `module` is set. */
async function provider(root: Context, services: Record<string, unknown>, module?: string): Promise<Fiber> {
  const fiber = await root.plugin({
    name: `provider:${Object.keys(services).join(',') || module}`,
    apply(ctx: Context) {
      for (const [name, value] of Object.entries(services)) ctx.provide(name, value)
    },
  })
  if (module !== undefined) (fiber as Fiber & { entry?: unknown }).entry = entry(module, fiber)
  return fiber
}

function byId(list: { id: string }[], id: string) {
  return list.find(item => item.id === id)
}

describe('native host capabilities', () => {
  it('lists exactly the allowlist, unavailable and unversioned on a bare host', () => {
    const root = new Context()
    const list = inspectNative(root)
    expect(list.map(item => item.id)).toEqual(NATIVE_CAPABILITY_IDS)
    for (const item of list) expect(item).toEqual({ id: item.id, available: false })
    expect(inspectNative(root, ['dsh.agents', 'unknown.id'])).toEqual([{ id: 'dsh.agents', available: false }])
  })

  it('reports native services while their provider is active, with the providing package version', async () => {
    const root = new Context()
    const packages = pluginPackages()
    await provider(root, { pluginPackages: packages.service })
    const agents = await provider(root, { agents: { get() {} } }, '@deepseek-ai/dsh-agent')
    const sessions = await provider(root, { sessions: { get() {} } })
    const list = inspectNative(root)
    expect(byId(list, 'dsh.agents')).toEqual({ id: 'dsh.agents', available: true, version: installed('@deepseek-ai/dsh-agent') })
    expect(byId(list, 'dsh.sessions')).toEqual({ id: 'dsh.sessions', available: true })
    expect(byId(list, 'dsh.plugin-packages')).toEqual({ id: 'dsh.plugin-packages', available: true })
    expect(byId(list, 'dsh.llm')).toEqual({ id: 'dsh.llm', available: false })

    await agents.dispose()
    await sessions.dispose()
    expect(byId(inspectNative(root), 'dsh.agents')).toEqual({ id: 'dsh.agents', available: false })
    expect(byId(inspectNative(root), 'dsh.sessions')).toEqual({ id: 'dsh.sessions', available: false })
  })

  it('reports an installed non-Flash plugin as loaded with its version, through the Loader or tagged fibers', async () => {
    const root = new Context()
    const packages = pluginPackages()
    await provider(root, { pluginPackages: packages.service })
    const version = installed('@deepseek-ai/dsh-llm-pi-ai')

    // Without a Loader service: the entry tagged on the plugin's own fiber.
    const piAi = await provider(root, {}, '@deepseek-ai/dsh-llm-pi-ai')
    expect(byId(inspectNative(root), 'dsh.llm-pi-ai')).toEqual({ id: 'dsh.llm-pi-ai', available: true, version })
    await piAi.dispose()
    expect(byId(inspectNative(root), 'dsh.llm-pi-ai')).toEqual({ id: 'dsh.llm-pi-ai', available: false })

    // With the Loader: a configured but disabled entry is installed, not loaded.
    const loaded = await provider(root, {})
    const entries = [entry('@deepseek-ai/dsh-llm-pi-ai'), entry('@personal/harness-bridge', loaded)]
    const loader = await provider(root, { loader: { *entries() { yield* entries } } })
    const list = inspectNative(root)
    expect(byId(list, 'dsh.llm-pi-ai')).toEqual({ id: 'dsh.llm-pi-ai', available: false, version })
    // The bridge's own package resolves from this project's own manifest location.
    expect(byId(list, 'bridge.plugin')).toMatchObject({ id: 'bridge.plugin', available: true })
    entries[0] = entry('@deepseek-ai/dsh-llm-pi-ai', loaded)
    expect(byId(inspectNative(root), 'dsh.llm-pi-ai')).toEqual({ id: 'dsh.llm-pi-ai', available: true, version })
    await loader.dispose()
  })

  it.each(FLASH_PACKAGES)('still reports allowed versions with Smart Flash absent, and the installed Flash version while it is disabled (%s)', async name => {
    const root = new Context()
    const packages = pluginPackages({ [name]: { name, version: '0.2.1', dir: 'C:/private/flash', manifest: {} } })
    await provider(root, { pluginPackages: packages.service })
    await provider(root, { agents: {} }, '@deepseek-ai/dsh-agent')
    await provider(root, { loader: { *entries() { yield entry(name) } } })
    expect(root.get('smartFlashSubscriptions')).toBeUndefined()

    const host = inspectHost(root)
    expect(host.flashAvailable).toBe(false)
    expect(host.capabilities.map(item => item.id)).toEqual(HOST_CAPABILITIES)
    expect(byId(host.capabilities, FLASH_CAPABILITY)).toEqual({ id: FLASH_CAPABILITY, available: false, version: '0.2.1' })
    expect(byId(host.capabilities, 'dsh.agents')).toEqual({ id: 'dsh.agents', available: true, version: installed('@deepseek-ai/dsh-agent') })
    expect(pluginVersion(root, name)).toBe('0.2.1')
  })

  it('never exposes configuration, paths, specifiers or anything but validated versions', async () => {
    const root = new Context()
    const packages = pluginPackages({
      '@deepseek-ai/dsh-agent': { name: '@deepseek-ai/dsh-agent', version: 'C:\\Users\\someone\\.dsh\\plugins', manifest: { token: 'x' } },
      '@deepseek-ai/dsh-llm-pi-ai': new Error('manifest unreadable at C:\\Users\\someone'),
      '@deepseek-ai/dsh-session': { version: '0.3.0-rc.2', dir: 'C:\\Users\\someone\\secret' },
    })
    await provider(root, { pluginPackages: packages.service })
    await provider(root, { agents: {} }, '@deepseek-ai/dsh-agent')
    await provider(root, {}, '@deepseek-ai/dsh-llm-pi-ai')
    await provider(root, { sessions: {} }, '@deepseek-ai/dsh-session')
    const list = inspectNative(root)
    expect(byId(list, 'dsh.agents')).toEqual({ id: 'dsh.agents', available: true })
    expect(byId(list, 'dsh.llm-pi-ai')).toEqual({ id: 'dsh.llm-pi-ai', available: true })
    expect(byId(list, 'dsh.sessions')).toEqual({ id: 'dsh.sessions', available: true, version: '0.3.0-rc.2' })
    const text = JSON.stringify(inspectHost(root))
    for (const leak of ['sk-live', 'private.invalid', 'someone', 'secret', '@deepseek-ai', '@personal', 'x9k2', 'file:', projectRoot]) {
      expect(text, leak).not.toContain(leak)
    }
    for (const item of list) expect(Object.keys(item).every(key => ['id', 'available', 'version'].includes(key))).toBe(true)
  })

  it('survives damaged sources without throwing', async () => {
    const root = new Context()
    await provider(root, {
      pluginPackages: { get packageOf() { throw new Error('getter exploded') } },
      loader: { entries() { throw new Error('tree damaged') } },
      agents: {},
    }, '@deepseek-ai/dsh-agent')
    const list = inspectNative(root)
    expect(list.map(item => item.id)).toEqual(NATIVE_CAPABILITY_IDS)
    expect(byId(list, 'dsh.agents')).toEqual({ id: 'dsh.agents', available: true })
    expect(byId(list, 'dsh.llm-pi-ai')).toEqual({ id: 'dsh.llm-pi-ai', available: false })
  })

  it('allowlists services and plugins only, never Smart Flash itself', () => {
    expect(NATIVE_PROBES.some(probe => 'plugin' in probe && (FLASH_PACKAGES as readonly string[]).includes(probe.plugin))).toBe(false)
    expect(NATIVE_PROBES.some(probe => 'service' in probe && probe.service === 'smartFlashSubscriptions')).toBe(false)
    expect(new Set(NATIVE_CAPABILITY_IDS).size).toBe(NATIVE_CAPABILITY_IDS.length)
  })

  it('accepts plain semantic versions only', () => {
    for (const ok of ['0.3.0-rc.2', '1.0.0', '10.20.30+build.1', '0.2.1-alpha.1+x']) expect(safeVersion(ok), ok).toBe(ok)
    for (const bad of ['', 'dev', '1.0', '01.0.0', 'v1.0.0', '1.0.0 ', '/1.0.0', 'C:\\1.0.0', `1.0.0-${'a'.repeat(70)}`, 1, null]) {
      expect(safeVersion(bad), String(bad)).toBeUndefined()
    }
  })
})
