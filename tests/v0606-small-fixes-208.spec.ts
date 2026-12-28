// @vitest-environment node
/** v0.6.6: tools whose settings cannot be located, network paths, Claude Desktop on Linux. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpClient } from '../src/client-catalog.ts'
import { planClientInit } from '../src/client-config-gen.ts'
import { maxBytes, movedBy, settingsFiles } from '../src/client-config-moves.ts'
import { createClientConfigController } from '../src/client-config-panel.ts'
import { USER_WRITABLE_CLIENTS } from '../src/client-write-support.ts'
import { clientReport, scanInstalledClients } from '../src/doctor-clients.ts'
import { doctorReport } from '../src/doctor-report.ts'

const seen = vi.hoisted(() => ({ network: [] as string[] }))
vi.mock('node:fs', async original => {
  const real = await original<typeof import('node:fs')>()
  /** Notes a network path and answers at once, as if nothing were there. */
  const watched = Object.fromEntries((['existsSync', 'statSync', 'lstatSync', 'readFileSync', 'accessSync', 'opendirSync', 'readdirSync', 'realpathSync'] as const)
    .map(name => [name, (path: unknown, ...rest: { throwIfNoEntry?: boolean }[]) => {
      if (typeof path !== 'string' || !/^[\\/]{2}/.test(path)) return (real[name] as (...args: unknown[]) => unknown)(path, ...rest)
      seen.network.push(`${name} ${path}`)
      if (name === 'existsSync') return false
      if (rest[0]?.throwIfNoEntry === false) return undefined
      throw Object.assign(Error('ENOENT'), { code: 'ENOENT' })
    }]))
  return { ...real, ...watched }
})

const WIN = process.platform === 'win32', NODE = WIN ? 'C:\\node\\node.exe' : '/n/node'
let root: string, home: string, connector: string, saved: NodeJS.ProcessEnv

beforeEach(() => {
  saved = { ...process.env }
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hb208-'))
  home = join(root, 'home')
  connector = join(home, '.dsh', 'connector', 'current', 'dsh-bridge.mjs')
  // Nothing of this computer can move a tool's settings.
  for (const name of Object.keys(process.env)) if (!/^(?:PATH|PATHEXT|SYSTEMROOT|TEMP|TMP|TMPDIR|VITEST.*|NODE_ENV)$/i.test(name)) delete process.env[name]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') })
  put(connector, '// synthetic\n')
  vi.spyOn(process, 'cwd').mockReturnValue(root)
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
  Object.assign(process.env, saved)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function put(path: string, text = '{}\n') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}
/** The tool is here, with the bridge in its usual settings. */
function configure(client: McpClient, path = settingsFiles(client).files[0]!.path) {
  const plan = planClientInit(['--client', client], {
    runtime: { command: NODE, runAsNode: false }, entryPath: connector, dshHome: join(home, '.dsh'), customHome: false, windows: WIN,
  })
  return put(path, (typeof plan === 'string' ? plan : plan.preview).split('\n\n', 1)[0]!)
}
const preview = (client: McpClient) => createClientConfigController({ markKey: Buffer.alloc(32, 7),
  resolveRuntime: () => ({ connectorCliPath: connector, connectorNodePath: NODE, dshHome: join(home, '.dsh'), customHome: false }),
}).handle('s1', { kind: 'client-config', op: 'preview', client })
/** What each list says of this tool, undefined where it is left out. */
async function shown(client: McpClient) {
  const report = doctorReport({ home: join(home, '.dsh'), detected: [], locale: 'en', view: () => ({ state: '', next: '' }) })
  return {
    panel: (await scanInstalledClients({ connector })).find(c => c.id === client)?.state,
    detected: clientReport('en', undefined, { detectedOnly: true }).clients.find(c => c.id === client)?.advice.filter(a => a.includes('Check which settings file it really uses')),
    report: report.clients.listed.find(c => c.id === client)?.reasons.includes('moved_location'),
  }
}
const nowhere = { panel: undefined, detected: undefined, report: undefined }
const hermes = () => WIN ? join(process.env.LOCALAPPDATA!, 'hermes') : join(home, '.hermes')

describe('a tool that 「写入配置」 cannot locate is shown as one to check', () => {
  it.each<[McpClient, variable: string, value: string]>([
    ['amp', 'XDG_CONFIG_HOME', '*'], ['oh-my-pi', 'OMP_PROFILE', 'work'], ['oh-my-pi', 'PI_PROFILE', 'work'], ['oh-my-pi', 'PI_CONFIG_DIR', '.other'],
    ['junie-cli', 'JUNIE_MCP_DEFAULT_LOCATIONS', 'false'], ['jetbrains-ai', 'JUNIE_HOME', '*'], ['codewhale', 'CODEWHALE_CONFIG_PATH', '*'],
    ['kiro', 'KIRO_HOME', '*'], ['qoder', 'QODER_CLI_HOME', '*'], ['codebuddy', 'CODEBUDDY_CONFIG_DIR', '*'], ['openclaw', 'OPENCLAW_PROFILE', 'work'],
    ['zeroclaw', 'ZEROCLAW_WORKSPACE', '*'],
  ])('%s, by %s. The variable alone does not make the tool appear', async (client, variable, value) => {
    const moved = () => { process.env[variable] = value === '*' ? join(root, 'elsewhere') : value }
    moved()
    expect(await shown(client)).toEqual(nowhere)
    delete process.env[variable]
    configure(client)
    expect(await shown(client)).toEqual({ panel: 'configured', detected: [], report: false })
    moved()
    expect(preview(client)).toMatchObject({ status: 'refused', code: 'moved', by: variable })
    const { panel, detected, report } = await shown(client)
    expect([panel, report]).toEqual(['check', true])
    expect(detected).toEqual([expect.stringMatching(new RegExp(`^${variable} · This moves where .+ keeps its settings\\.`))])
  })

  it.each<[McpClient, by: string, file: () => string, other: string, usual: string]>([
    ['hermes', 'active_profile', () => join(hermes(), 'active_profile'), 'work', 'default'],
    ['rovo-dev', 'config.yml', () => join(home, '.rovodev', 'config.yml'), 'mcpConfigPath: /secret-place/mcp.json', 'mcpConfigPath: ~/.rovodev/mcp.json'],
    ['codewhale', 'config.toml', () => join(home, '.codewhale', 'config.toml'), 'mcp_config_path = "/secret-place/mcp.json"', 'mcp_config_path = "~/.codewhale/mcp.json"'],
    ['qwen-code', 'QWEN_HOME (.env)', () => join(home, '.qwen', '.env'), 'QWEN_HOME=/secret-place', 'QWEN_HOME=~/.qwen'],
    ['qwen-code', 'QWEN_HOME (.env)', () => join(home, '.env'), 'QWEN_HOME=/secret-place', '# QWEN_HOME=/secret-place'],
  ])('%s, by its own %s, which also shows that the tool is here', async (client, by, file, other, usual) => {
    const settings = configure(client)
    put(file(), usual + '\n')
    expect(await shown(client)).toEqual({ panel: 'configured', detected: [], report: false })
    writeFileSync(file(), other + '\n')
    for (const here of [true, false]) {
      if (!here) rmSync(settings)
      expect(preview(client)).toMatchObject({ status: 'refused', code: 'moved', by })
      const { panel, detected, report } = await shown(client)
      expect([panel, report, detected?.length]).toEqual(['check', true, 1])
      expect(detected![0]).toContain(by.replace(/.*\((.*)\)/, '$1') + ' · ')
      expect(detected![0]).not.toContain('secret-place')
    }
  })

  it('Codewhale: naming the older file is no move while that file is the one in use', async () => {
    configure('codewhale', join(home, '.deepseek', 'mcp.json'))
    put(join(home, '.deepseek', 'config.toml'), 'mcp_config_path = "~/.deepseek/mcp.json"\n')
    expect(await shown('codewhale')).toMatchObject({ panel: 'configured', detected: [] })
    configure('codewhale', join(home, '.codewhale', 'mcp.json'))
    expect(await shown('codewhale')).toMatchObject({ panel: 'check' })
  })

  it('a file beside the settings that is too large is not read, and shows no tool by itself', async () => {
    const big = put(join(home, '.env'), 'QWEN_HOME=/x\n'.padEnd(maxBytes + 1, '#'))
    expect(await shown('qwen-code')).toEqual(nowhere)
    configure('qwen-code')
    expect(preview('qwen-code')).toMatchObject({ status: 'refused', code: 'moved', by: '.env (> 1 MiB)' })
    expect(await shown('qwen-code')).toMatchObject({ panel: 'check' })
    rmSync(big)
    expect(await shown('qwen-code')).toMatchObject({ panel: 'configured' })
  })
})

describe.runIf(WIN)('a location on a network path', () => {
  it.each(['\\\\no-such-server\\share', '//no-such-server/share', '\\\\?\\UNC\\no-such-server\\share', '\\\\.\\UNC\\no-such-server\\share'])(
    '%s is never touched, and the variable is named', async share => {
      const usual = { ...process.env }
      for (const [variable, client] of [
        ['LOCALAPPDATA', 'claude-desktop'], ['APPDATA', 'void'], ['USERPROFILE', 'cursor'], ['HERMES_HOME', 'hermes'], ['XDG_CONFIG_HOME', 'crush'],
        ['AMP_SETTINGS_FILE', 'amp'], ['MIMOCODE_CONFIG_DIR', 'mimo-code'],
      ] as const) {
        seen.network = []
        process.env[variable] = share
        expect(preview(client)).toEqual({ status: 'refused', client, op: 'preview', code: 'moved', by: `${variable} (network)` })
        for (const id of USER_WRITABLE_CLIENTS) preview(id)
        await scanInstalledClients({ connector })
        clientReport('en')
        expect(seen.network, variable).toEqual([])
        if (usual[variable] === undefined) delete process.env[variable]
        else process.env[variable] = usual[variable]
      }
    })

  it('is said where the tool is listed', async () => {
    configure('claude-desktop')
    process.env.LOCALAPPDATA = '\\\\no-such-server\\share'
    expect(await shown('claude-desktop')).toMatchObject({ panel: 'check', report: true,
      detected: [expect.stringMatching(/^LOCALAPPDATA · This puts the settings of Claude Desktop on a network path, which was not opened\./)] })
  })
})

it('Claude Desktop on Linux uses ~/.config, and a Mac its Library folder', async () => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!
  const on = async (platform: string) => {
    Object.defineProperty(process, 'platform', { ...real, value: platform })
    vi.resetModules()
    return await import('../src/client-config-moves.ts')
  }
  try {
    for (const [platform, folder] of [['linux', '.config'], ['darwin', 'Library/Application Support']] as const) {
      const { settingsFiles, movedBy } = await on(platform), data = join(home, ...folder.split('/'))
      expect(settingsFiles('claude-desktop').files.map(file => file.path)).toEqual([join(data, 'Claude', 'claude_desktop_config.json')])
      process.env.XDG_CONFIG_HOME = join(root, 'xdg')
      expect(movedBy('claude-desktop', false)).toEqual(platform === 'linux' ? { variable: 'XDG_CONFIG_HOME' } : undefined)
      process.env.XDG_CONFIG_HOME = join(home, '.config')
      expect(movedBy('claude-desktop', false)).toBeUndefined()
      put(join(data, 'Claude-3p', 'ant-did'))
      expect(movedBy('claude-desktop', false)).toEqual({ at: `~/${folder}/Claude-3p` })
    }
  } finally {
    Object.defineProperty(process, 'platform', real)
    vi.resetModules()
  }
})

it('an entry in the project counts as set up, wherever the user settings were moved', () => {
  const file = configure('amp', join(root, '.amp', 'settings.json'))
  process.env.XDG_CONFIG_HOME = join(root, 'xdg')
  const amp = () => clientReport('en').clients.find(c => c.id === 'amp')!
  expect(amp()).toMatchObject({ status: 'config_visible', visibleAt: ['.amp/settings.json'] })
  expect(amp().advice.join()).not.toContain('XDG_CONFIG_HOME')
  rmSync(file)
  put(join(home, '.config', 'amp', 'settings.json'))
  expect(amp().advice.join()).toContain('XDG_CONFIG_HOME')
})

it('a settings file here that cannot be read is still named beside a network path', () => {
  process.env.XDG_CONFIG_HOME = '\\\\no-such-server\\share'
  put(join(root, 'opencode.json'), '{broken')
  const { unknownAt, advice } = clientReport('en').clients.find(c => c.id === 'opencode')!
  expect(unknownAt).toEqual(expect.arrayContaining(['opencode.json', expect.stringContaining('XDG_CONFIG_HOME')]))
  expect(advice).toEqual(expect.arrayContaining([expect.stringContaining('network path'), expect.stringMatching(/^opencode\.json · Check the file format/)]))
  rmSync(join(root, 'opencode.json'))
  expect(clientReport('en').clients.find(c => c.id === 'opencode')!.advice.join()).not.toContain('Check the file format')
  expect(seen.network).toEqual([])
})

if (WIN) it('a relative folder variable is named, never its value', () => {
  process.env.LOCALAPPDATA = 'private-folder'
  expect(movedBy('claude-desktop', false)).toEqual({ variable: 'LOCALAPPDATA' })
  process.env.USERPROFILE = 'private-folder'
  for (const client of ['forgecode', 'void'] as const) expect(movedBy(client, false), client).toEqual({ variable: 'USERPROFILE' })
})
