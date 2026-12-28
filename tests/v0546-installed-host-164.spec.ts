/** v0.5.46, host side: which tools this computer has, who may ask, what the answer holds, and what switching the bridge off revokes. */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLIENT_CONNECT_CATALOG, type McpClient } from '../src/client-catalog.ts'
import { planClientInit } from '../src/client-config-gen.ts'
import { createClientConfigController } from '../src/client-config-panel.ts'
import { parseInstalledClients } from '../src/client-installed.ts'
import { clientLocations } from '../src/client-locations.ts'
import { USER_WRITABLE_CLIENTS } from '../src/client-write-support.ts'
import { disableReach } from '../src/client/panel-jobs.ts'
import { disableActionPlan } from '../src/client/panel/panelActionPlans.ts'
import { parseAction, parseView, type BridgeView } from '../src/client/remote.ts'
import { assertCommand } from '../src/commands.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { LIVE_JOBS_SQLITE } from '../src/device-maintenance.ts'
import { clientReport, scanInstalledClients, type ClientLook } from '../src/doctor-clients.ts'
import { loadDevice, saveDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'

const broken = vi.hoisted(() => ({ on: false }))
vi.mock('../src/doctor-clients.ts', async original => {
  const real = await original<typeof import('../src/doctor-clients.ts')>()
  return { ...real, scanInstalledClients: async (look: ClientLook) => {
    if (broken.on) throw Error('EACCES: C:\\Users\\someone\\.cursor')
    return real.scanInstalledClients(look)
  } }
})

const SID = 'main-164', OTHER = 'other-164', WORKER = 'work-164', SECRET = 'SYNTHETIC_SECRET_164', win = process.platform === 'win32'
// Everything a client location can start from. The real ones are never read.
const VARS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'DSH_HOME', 'CODEX_HOME', 'HERMES_HOME', 'KIMI_CODE_HOME',
  'COPILOT_HOME', 'CONTINUE_GLOBAL_DIR', 'MIMOCODE_HOME', 'MIMOCODE_CONFIG_DIR', 'GROK_HOME', 'CODEWHALE_MCP_CONFIG', 'DEEPSEEK_MCP_CONFIG', 'NANOCODER_CONFIG_DIR',
  'CLAUDE_CONFIG_DIR', 'GOOSE_PATH_ROOT', 'VIBE_HOME', 'PI_CODING_AGENT_DIR', 'PICOCLAW_HOME', 'PICOCLAW_CONFIG']
let root = '', home = '', dshHome = '', connector = '', saved: Record<string, string | undefined> = {}
const closing: (() => Promise<unknown>)[] = []

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hb164-'))
  home = join(root, 'Users', 'alice-private')
  dshHome = join(root, 'dsh')
  connector = join(dshHome, 'connector', 'current', 'dsh-bridge.mjs')
  saved = Object.fromEntries(VARS.map(key => [key, process.env[key]]))
  for (const key of VARS) delete process.env[key]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), DSH_HOME: dshHome })
  for (const dir of [process.env.APPDATA!, process.env.LOCALAPPDATA!, dirname(connector), join(dshHome, 'state', 'harness-bridge')]) mkdirSync(dir, { recursive: true })
})
afterEach(async () => {
  broken.on = false
  for (const close of closing.splice(0)) await close()
  vi.restoreAllMocks()
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
/** What `init` prints for this tool, for a connector at `entry`. */
function entryFor(client: McpClient, entry = connector, more: string[] = []) {
  const plan = planClientInit(['--client', client, ...more], {
    runtime: { command: win ? 'C:\\node\\node.exe' : '/n/node', runAsNode: false }, entryPath: entry, dshHome, customHome: false, windows: win,
  })
  return (typeof plan === 'string' ? plan : plan.preview).split('\n\n', 1)[0]!
}
const oldConnector = win ? 'C:\\Old Bridge\\dsh-bridge.mjs' : '/opt/old-bridge/dsh-bridge.mjs'
/** What 「写入配置」 answers before it changes anything. */
const preview = (client: McpClient) => createClientConfigController({
  markKey: randomBytes(32),
  resolveRuntime: () => ({ connectorCliPath: connector, connectorNodePath: win ? 'C:\\node\\node.exe' : '/n/node', dshHome, customHome: true }),
}).handle(SID, { kind: 'client-config', op: 'preview', client })
const updates = (client: McpClient) => { const found = preview(client); return found.status === 'preview' && found.mode === 'update' }
const states = async (look: ClientLook = {}) =>
  Object.fromEntries((await scanInstalledClients({ connector, canUpdate: updates, ...look })).map(c => [c.id, c.state]))
const link = (to: string, at: string) => symlinkSync(to, at, win ? 'junction' : 'dir')
const hermesDir = () => win ? join(process.env.LOCALAPPDATA!, 'hermes') : join(home, '.hermes')

describe('what is found', () => {
  it('nothing on a computer without any of the tools', async () => {
    expect(await scanInstalledClients({ connector })).toEqual([])
  })

  it('nothing either by a linked folder, a network path or a broken file that belongs to another tool', async () => {
    mkdirSync(join(root, 'elsewhere', 'opencode'), { recursive: true })
    link(join(root, 'elsewhere'), join(home, '.config'))
    process.env.CODEX_HOME = '\\\\no-such-server\\share\\codex'
    process.env.HERMES_HOME = '\\\\no-such-server\\share\\hermes'
    expect(await states()).toEqual({})
    // JetBrains AI has no place of its own: it uses Junie's file.
    put(join(home, '.junie', 'mcp', 'mcp.json'), '{ broken')
    expect(await states()).toEqual({ 'junie-cli': 'check' })
  })

  it('one tool, by its own folder', async () => {
    mkdirSync(join(home, '.cursor'), { recursive: true })
    expect(await scanInstalledClients({ connector })).toEqual([{ id: 'cursor', state: 'installed' }])
  })

  it('whether its bridge entry is there, points elsewhere or may not work', async () => {
    put(join(home, '.cursor', 'mcp.json'), entryFor('cursor'))
    put(join(home, '.codex', 'config.toml'), entryFor('codex', oldConnector))
    put(join(hermesDir(), 'config.yaml'), entryFor('hermes', oldConnector))
    put(join(home, '.qwen', 'settings.json'), JSON.stringify({ mcpServers: { 'dsh-bridge': { command: 'node', args: [connector], disabled: true } } }))
    put(join(home, '.kiro', 'settings', 'mcp.json'), '{ not json')
    mkdirSync(join(home, '.claude'), { recursive: true })
    expect(await states()).toEqual({
      cursor: 'configured', codex: 'outdated', hermes: 'outdated', 'qwen-code': 'check', kiro: 'check', 'claude-code': 'installed',
    })
    put(join(home, '.codex', 'config.toml'), entryFor('codex'))
    put(join(hermesDir(), 'config.yaml'), entryFor('hermes'))
    expect(await states()).toMatchObject({ codex: 'configured', hermes: 'configured' })
  })

  it('OpenCode updates the existing flat entry even when a sibling already uses V2', async () => {
    const file = join(home, '.config', 'opencode', 'opencode.json')
    const servers = { other: { type: 'local', command: ['other'] } }
    const original = JSON.stringify({ mcp: { ...JSON.parse(entryFor('opencode', oldConnector)).mcp, servers } })
    put(file, original)
    expect(await states()).toEqual({ opencode: 'outdated' })
    const { handle } = createClientConfigController({
      markKey: randomBytes(32),
      resolveRuntime: () => ({ connectorCliPath: connector, connectorNodePath: win ? 'C:\\node\\node.exe' : '/n/node', dshHome, customHome: true }),
    })
    const req = { kind: 'client-config', client: 'opencode' } as const
    const next = handle(SID, { ...req, op: 'preview' })
    if (next.status !== 'preview') throw Error(next.status)
    expect(JSON.parse(next.snippet)).toEqual(JSON.parse(entryFor('opencode')))
    const saved = handle(SID, { ...req, op: 'write', token: next.token })
    if (saved.status !== 'written') throw Error(saved.status)
    expect(JSON.parse(readFileSync(file, 'utf8')).mcp).toEqual({ ...JSON.parse(next.snippet).mcp, servers })
    expect(await states()).toEqual({ opencode: 'configured' })
    expect(handle(SID, { ...req, op: 'undo', token: saved.undoToken }).status).toBe('undone')
    expect(readFileSync(file, 'utf8')).toBe(original)
  })

  it('OpenCode checks the effective entry, including its type and timeout', async () => {
    const file = join(home, '.config', 'opencode', 'opencode.json')
    const local = (script: string) => ({ type: 'local', command: ['node', script] })
    const flat = { ...local(oldConnector), enabled: true, timeout: 620_000 }
    const native = { ...local(connector), timeout: { execution: 620_000 } }
    put(file, JSON.stringify({ mcp: { 'dsh-bridge': flat, servers: { 'dsh-bridge': native } } }))
    expect(await states()).toEqual({ opencode: 'configured' })
    put(file, JSON.stringify({ mcp: { servers: { 'dsh-bridge': { ...native, timeout: { execution: 1000 } } } } }))
    expect(await states()).toEqual({ opencode: 'check' })
    expect(clientReport('en', ['opencode']).clients[0]!.advice.join(' ')).toContain('timeout.execution')
    put(file, JSON.stringify({ mcp: { 'dsh-bridge': { ...flat, ...local(connector), timeout: 1000 } } }))
    expect(await states()).toEqual({ opencode: 'check' })
    put(file, JSON.stringify({ mcp: { 'dsh-bridge': local(connector), timeout: { execution: 620_000 } } }))
    expect(await states()).toEqual({ opencode: 'check' })
    put(file, JSON.stringify({ mcp: { 'dsh-bridge': { ...flat, ...local(connector), type: undefined } } }))
    expect(await states()).toEqual({ opencode: 'check' })
  })

  it('goes by the script an entry starts, not by what else the file mentions', async () => {
    const servers = (script: string, more = {}) => ({ 'dsh-bridge': { command: 'node', args: [script], ...more } })
    const cursor = join(home, '.cursor', 'mcp.json'), claude = join(home, '.claude.json')
    put(cursor, JSON.stringify({ mcpServers: servers(connector + '.old') }))
    put(join(home, '.config', 'opencode', 'opencode.jsonc'), `// TODO: ${connector}\n${JSON.stringify({ mcp: { 'dsh-bridge': { type: 'local', command: ['node', oldConnector] } } })}`)
    put(claude, JSON.stringify({ projects: { '/other': { mcpServers: { note: { command: 'echo', args: [connector] } } } }, mcpServers: servers(oldConnector) }))
    expect(await states()).toEqual({ cursor: 'check', opencode: 'check', 'claude-code': 'check' })
    // Two entries, only one of them current. Two current ones are as good as one.
    for (const [second, state] of [[oldConnector, 'check'], [connector, 'configured']] as const) {
      put(cursor, JSON.stringify({ mcpServers: { ...servers(connector), again: { command: 'node', args: [second] } } }))
      expect((await states()).cursor, second).toBe(state)
    }
  })

  it('WorkBuddy Code reads two files: with one current and one old, the panel can update the old one', async () => {
    put(join(home, '.codebuddy', '.mcp.json'), entryFor('codebuddy', oldConnector))
    put(join(home, '.codebuddy', 'mcp.json'), entryFor('codebuddy'))
    expect(await states()).toEqual({ codebuddy: 'outdated' })
  })

  it('Continue: every file of its folder counts, and an unrelated one hides nothing', async () => {
    const at = (name: string, servers: object) => put(join(home, '.continue', 'mcpServers', name), JSON.stringify({ mcpServers: servers }))
    at('z-other.json', { other: { command: 'node', args: ['/other.mjs'] } })
    at('a-bridge.json', { 'dsh-bridge': { command: 'node', args: [connector], disabled: true } })
    expect(await states()).toEqual({ continue: 'check' })
    at('a-bridge.json', { 'dsh-bridge': { command: 'node', args: [connector] } })
    expect(await states()).toEqual({ continue: 'configured' })
    at('b-bridge.json', { mine: { command: 'node', args: [oldConnector] } })
    expect(await states()).toEqual({ continue: 'check' })
  })

  it('Claude Code: neither the settings of a project nor an entry it ignores is set up', async () => {
    const cwd = join(root, 'started-here'), entry = { 'dsh-bridge': { command: 'node', args: [connector] } }
    vi.spyOn(process, 'cwd').mockReturnValue(cwd)
    put(join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { mcpServers: entry } } }))
    expect(await states()).toEqual({ 'claude-code': 'installed' })
    expect(clientReport('en', ['claude-code']).clients[0]!.status).toBe('config_visible')
    put(join(home, '.claude.json'), JSON.stringify({ mcpServers: entry, projects: { [cwd]: { mcpServers: entry } } }))
    expect(await states()).toEqual({ 'claude-code': 'configured' })
    put(join(home, '.claude', 'settings.json'), JSON.stringify({ mcpServers: entry }))
    expect(await states()).toEqual({ 'claude-code': 'check' })
    rmSync(join(home, '.claude.json'))
    expect(await states()).toEqual({ 'claude-code': 'check' })
  })

  it('says "outdated" only where 「写入配置」 can put it right, and never "set up" without a connector to compare with', async () => {
    put(join(home, '.cursor', 'mcp.json'), entryFor('cursor', oldConnector))
    put(join(home, '.codex', 'config.toml'), entryFor('codex', oldConnector, ['--remembered', '--profile', 'codex']))
    put(join(home, '.qwen', 'settings.json'), JSON.stringify({ mcpServers: { 'dsh-bridge': { command: 'node', args: [oldConnector], disabled: true } } }))
    expect([updates('cursor'), updates('codex'), updates('qwen-code')]).toEqual([true, false, false])
    expect(await states()).toEqual({ cursor: 'outdated', codex: 'check', 'qwen-code': 'check' })
    put(join(home, '.qwen', 'settings.json'), entryFor('qwen-code'))
    for (const unknown of [undefined, 'dsh-bridge.mjs']) {
      expect(await states({ connector: unknown, canUpdate: () => false })).toEqual({ cursor: 'check', codex: 'check', 'qwen-code': 'check' })
    }
  })

  it('knows the current connector by its real place too', async () => {
    const real = join(dshHome, 'connector', '0.5.46', 'dsh-bridge.mjs')
    put(real, '')
    rmSync(dirname(connector), { recursive: true })
    link(dirname(real), dirname(connector))
    for (const script of [connector, real]) {
      put(join(home, '.cursor', 'mcp.json'), entryFor('cursor', script))
      expect(await states(), script).toEqual({ cursor: 'configured' })
    }
  })

  it('knows the current connector however the file spells its path', async () => {
    const file = join(home, '.cursor', 'mcp.json')
    connector = join(root, '用户', 'connector', 'dsh-bridge.mjs')
    const escaped = JSON.stringify({ mcpServers: { 'dsh-bridge': { command: 'node', args: [connector] } } })
      .replace(/[^\x00-\x7f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
    for (const text of [entryFor('cursor'), escaped, ...(win ? [escaped.replaceAll('\\\\', '/').toUpperCase().replace(/MCPSERVERS|DSH-BRIDGE(?=")|COMMAND|ARGS|NODE/g, s => s === 'MCPSERVERS' ? 'mcpServers' : s.toLowerCase()).replaceAll('\\U', '\\u')] : [])]) {
      put(file, text)
      expect(await states(), text).toEqual({ cursor: 'configured' })
    }
    rmSync(file)
    // In single quotes TOML and YAML take every backslash as it stands, "\u" included.
    connector = join(root, 'u1234', 'dsh-bridge.mjs')
    put(join(home, '.codex', 'config.toml'), `[mcp_servers.dsh-bridge]\ncommand = 'node'\nargs = ['${connector}']\n`)
    put(join(hermesDir(), 'config.yaml'), entryFor('hermes').replace(JSON.stringify(connector), `'${connector}'`))
    expect(await states()).toMatchObject({ codex: 'configured', hermes: 'configured' })
  })

  it('many tools at once, each once and in catalog order, letting other work in between', async () => {
    const files = clientLocations(win, zh => zh, { darwin: process.platform === 'darwin', env: process.env })
    for (const id of USER_WRITABLE_CLIENTS) {
      const token = files[id].files.find(f => /^[~$%]/.test(f))!
      const path = token.replace(/^~/, home).replace(/^%(\w+)%/, (_, key) => process.env[key]!).replace(/^\$CODEX_HOME/, join(home, '.codex')).split(/[\\/]/).join(win ? '\\' : '/')
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, /\.jsonc?$/.test(path) ? '{}' : '')
    }
    let turns = 0, on = true
    const other = () => { turns++; if (on) setImmediate(other) }
    setImmediate(other)
    const found = await scanInstalledClients({ connector })
    on = false
    expect(turns).toBeGreaterThan(50)
    const ids = found.map(c => c.id)
    // JetBrains AI keeps its settings in Junie's file and VS Code in Copilot CLI's, so a file says nothing about them, here as in `init --detect`.
    const shared = ['jetbrains-ai', 'vscode-copilot']
    expect(ids).toEqual(expect.arrayContaining(USER_WRITABLE_CLIENTS.filter(id => !shared.includes(id))))
    for (const id of shared) expect(ids).not.toContain(id)
    expect(ids).toEqual(CLIENT_CONNECT_CATALOG.map(c => c.id).filter(id => ids.includes(id)))
  })

  it('goes by the user\'s own files, not by the project this process happens to be in', async () => {
    const project = join(root, 'project')
    put(join(project, '.cursor', 'mcp.json'), entryFor('cursor'))
    mkdirSync(join(project, '.trae'))
    vi.spyOn(process, 'cwd').mockReturnValue(project)
    expect(await scanInstalledClients({ connector })).toEqual([])
    // The command line looks at both, as before.
    expect(clientReport('en', ['cursor'], { detectedOnly: true }).clients.map(c => c.id)).toEqual(['cursor'])
  })

  it('reads only: no file changes, and nothing here can start a program or use the network', async () => {
    put(join(home, '.cursor', 'mcp.json'), entryFor('cursor', oldConnector))
    const list = () => readdirSync(home, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => {
      const path = join(e.parentPath, e.name), s = statSync(path)
      return [path, s.mtimeMs, s.size, readFileSync(path, 'utf8')]
    })
    const before = list()
    await states()
    expect(list()).toEqual(before)
    for (const file of ['doctor-clients.ts', 'client-detect.ts', 'client-installed.ts']) {
      expect(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8')).not.toMatch(/child_process|node:(?:net|http|https|dns)|\bfetch\(|writeFile|unlink/)
    }
  })
})

async function desktop(over: { live?: boolean; remote?: boolean; connector?: null; reason?: string } = {}) {
  const ctx = new Context()
  const provide = (name: string, value: unknown) => (ctx as unknown as { provide(n: string, v: unknown): void }).provide(name, value)
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  provide('connection', { allowsRemoteAuthorities: over.remote ?? false, browserPeer: owner })
  provide('typert', { register() {} })
  provide('typertGateway', { registerService() {}, register() {} })
  const live = new Set([SID, OTHER, WORKER])
  provide('sessions', { get: (id: string) => live.has(id) ? { id, header: { title: id } } : undefined })
  provide('agents', { get: (id: string) => live.has(id) ? { id } : undefined, list: () => [] })
  const port: DesktopPort = {
    live: over.live ?? true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
    workerHost: () => ({ modeOf: () => 'workspace-write', cwdOf: () => root, setMode() {}, async create() { throw Error('Unexpected worker') } }),
    agent: { inspect: () => ({ available: !over.reason, busy: false, provider: 'smart-flash-live', model: 'flash-1214', reason: over.reason }), async run() { return { stopReason: 'end_turn', text: 'ok' } } },
  }
  const deviceDir = join(dshHome, 'state', 'harness-bridge'), db = new JobStore(join(deviceDir, LIVE_JOBS_SQLITE))
  const host = createDesktopHost(ctx, port, db, Date.now, deviceDir, {
    connectorDir: dirname(connector), connectorCliPath: over.connector === null ? () => null : connector, connectorNodePath: win ? 'C:\\node\\node.exe' : '/n/node',
  })
  await host.restored
  let closed: Promise<void> | undefined
  const close = () => closed ??= (async () => { try { await host.close(); await ctx.fiber.dispose() } finally { db.close() } })()
  closing.push(close)
  const control = async (action: unknown, id = SID, peer: unknown = owner): Promise<BridgeView> =>
    parseView(JSON.parse(JSON.stringify(await host.control(id, action, peer as never))), id)
  return { control, deviceDir, close }
}

describe('who may ask, and what the answer holds', () => {
  it('answers the owner with ids and states only, and no refresh ever looks', async () => {
    put(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { [SECRET]: { command: SECRET, env: { KEY: SECRET } }, ...JSON.parse(entryFor('cursor')).mcpServers } }))
    put(join(home, '.codex', 'config.toml'), entryFor('codex', oldConnector))
    const { control } = await desktop()
    for (const action of [{ kind: 'read' }, { kind: 'read', refresh: true }]) {
      const view = await control(action)
      expect(view.canScanClients).toBe(true)
      expect(view.installedClients).toBeUndefined()
    }
    const { installedClients } = await control({ kind: 'client-scan' })
    expect(installedClients).toEqual([{ id: 'codex', state: 'outdated' }, { id: 'cursor', state: 'configured' }])
    expect(JSON.stringify(installedClients)).not.toMatch(/alice|[\\/]|SYNTHETIC/)
    expect((await control({ kind: 'read' })).installedClients).toBeUndefined()
  })

  it('calls an entry outdated that was written under the tool\'s own name, as the panel writes it', async () => {
    put(join(home, '.codex', 'config.toml'), entryFor('codex', oldConnector, ['--remembered', '--profile', 'codex']))
    put(join(home, '.cursor', 'mcp.json'), entryFor('cursor', oldConnector, ['--remembered', '--profile', 'my-own']))
    const { control } = await desktop()
    // Under a name of the owner's own, 「写入配置」 for the tool would not replace it.
    expect((await control({ kind: 'client-scan' })).installedClients).toEqual([{ id: 'codex', state: 'outdated' }, { id: 'cursor', state: 'check' }])
  })

  it('refuses everyone else, and does not offer it to them', async () => {
    const { control } = await desktop()
    await expect(control({ kind: 'client-scan' }, SID, { principal: { kind: 'guest' }, signal: new AbortController().signal })).rejects.toThrow('ACTION_NOT_ALLOWED')
    for (const over of [{ live: false }, { remote: true }]) {
      const h = await desktop(over)
      expect((await h.control({ kind: 'read' })).canScanClients).toBeUndefined()
      await expect(h.control({ kind: 'client-scan' })).rejects.toThrow('ACTION_NOT_ALLOWED')
    }
  })

  it('refuses a work session', async () => {
    const deviceDir = join(dshHome, 'state', 'harness-bridge')
    saveDevice(deviceDir, SID, true)
    const db = new JobStore(join(deviceDir, LIVE_JOBS_SQLITE))
    db.addWorker('live:' + SID, WORKER, Date.now())
    db.close()
    const { control } = await desktop()
    expect((await control({ kind: 'read' }, WORKER)).canScanClients).toBeUndefined()
    await expect(control({ kind: 'client-scan' }, WORKER)).rejects.toThrow('ACTION_NOT_ALLOWED')
    expect((await control({ kind: 'client-scan' })).installedClients).toEqual([])
  })

  it('refuses a session that is gone or a subagent\'s, as writing the settings does', async () => {
    for (const reason of ['session-not-live', 'session-closed', 'not-root-session', 'not-ordinary-session']) {
      const { control, close } = await desktop({ reason })
      expect((await control({ kind: 'read' })).canScanClients, reason).toBeUndefined()
      await expect(control({ kind: 'client-scan' })).rejects.toThrow('ACTION_NOT_ALLOWED')
      await expect(control({ kind: 'client-config', op: 'preview', client: 'cursor' })).rejects.toThrow()
      await close()
    }
    expect((await (await desktop({ reason: 'busy' })).control({ kind: 'read' })).canScanClients).toBe(true)
  })

  it('stops looking when the bridge shuts down, and leaves its closed database alone', async () => {
    let asked = 0
    expect(await scanInstalledClients({ connector, stopped: () => ++asked === 3 })).toEqual([])
    expect(asked).toBe(3)
    const { control, close } = await desktop()
    const look = control({ kind: 'client-scan' })
    await new Promise(next => setImmediate(next))
    await close()
    await expect(look).rejects.toThrow(/^CLOSED$/)
  })

  it('without a usable connector nothing is set up or outdated', async () => {
    put(join(home, '.cursor', 'mcp.json'), entryFor('cursor', oldConnector))
    const view = await (await desktop({ connector: null })).control({ kind: 'client-scan' })
    expect([view.connectorTooOld, view.installedClients]).toEqual([true, [{ id: 'cursor', state: 'check' }]])
  })

  it('is no command for T3 or any connected tool, and takes no extra field', () => {
    expect(() => assertCommand({ kind: 'client-scan' })).toThrow('BAD_COMMAND')
    expect(parseAction({ kind: 'client-scan' })).toEqual({ kind: 'client-scan' })
    expect(() => parseAction({ kind: 'client-scan', path: home })).toThrow('INVALID_PAYLOAD')
  })

  it('a failed look is an ordinary answer without the list, and names no path', async () => {
    const { control } = await desktop()
    broken.on = true
    const view = await control({ kind: 'client-scan' })
    expect(view.installedClients).toBeUndefined()
    expect(view.canScanClients).toBe(true)
    expect(JSON.stringify(view)).not.toMatch(/EACCES|someone/)
  })

  it('the panel keeps what it knows of a newer or damaged answer', () => {
    const getter = Object.defineProperty({ state: 'installed' }, 'id', { enumerable: true, get() { throw Error('read') } })
    expect(parseInstalledClients([
      { id: 'cursor', state: 'configured', path: home }, { id: 'cursor', state: 'installed' }, { id: 'tool-of-2027', state: 'installed' },
      { id: 'codex', state: 'someday' }, null, 'pi', { id: '__proto__', state: 'installed' }, getter, { id: 'pi', state: 'installed' },
    ])).toEqual([{ id: 'cursor', state: 'configured' }, { id: 'pi', state: 'installed' }])
    for (const bad of [undefined, null, {}, 'cursor']) expect(parseInstalledClients(bad)).toBeUndefined()
  })
})

describe('what switching the bridge off revokes', () => {
  it('leaves T3 its saved access while this session\'s bridge is not using it, and the panel says so', async () => {
    const { control, deviceDir } = await desktop()
    await control({ kind: 'enable', alias: 'here' })
    saveDevice(deviceDir, SID, true)
    const view = await control({ kind: 'read' })
    expect([view.remembered, view.remember?.grant?.isCurrentSession]).toEqual([undefined, true])
    expect(disableReach(view)).toMatchObject({ t3: false, t3Kept: true })
    const after = await control({ kind: 'disable' })
    expect(loadDevice(deviceDir)?.sessionId).toBe(SID)
    expect((disableActionPlan(disableReach(view), SID).done as (v: BridgeView) => string)(after)).toBe('已停用本会话的桥接。T3 的授权保留，要去掉请用「撤销记住本机」。')
  })

  it('every named tool on this computer, but neither T3 nor a manual pairing of another session', async () => {
    const { control, deviceDir } = await desktop()
    await control({ kind: 'enable', alias: 'here' })
    await control({ kind: 'enable', alias: 'there' }, OTHER)
    for (const [profile, id] of [['cursor', SID], ['codex', OTHER]] as const) await control({ kind: 'enroll-profile', profile, allowSend: true }, id)
    const after = await control({ kind: 'disable' })
    expect([after.enabled, after.rememberedProfiles]).toEqual([false, undefined])
    expect([loadDevice(deviceDir, 'cursor'), loadDevice(deviceDir, 'codex')]).toEqual([undefined, undefined])
    const other = await control({ kind: 'read' }, OTHER)
    expect([other.enabled, other.alias.startsWith('there')]).toEqual([true, true])
  })

  it.each([[SID, false], [OTHER, true]] as const)('T3\'s saved access for %s: kept %s', async (owner, kept) => {
    saveDevice(join(dshHome, 'state', 'harness-bridge'), owner, true)
    const { control, deviceDir } = await desktop()
    await control({ kind: 'enroll-profile', profile: 'cursor', allowSend: true })
    await control({ kind: 'disable' })
    expect(loadDevice(deviceDir, 'cursor')).toBeUndefined()
    expect(loadDevice(deviceDir)?.sessionId).toBe(kept ? OTHER : undefined)
  })
})
