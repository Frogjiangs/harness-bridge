// @vitest-environment node
/** 216: 28 tools checked against their official pages on 2026-12-28. Where each reads its settings now, and how long it lets a call run. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clientDisplayName, resolveClientId, type McpClient } from '../src/client-catalog.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import { planClientInit, type InitDefaults } from '../src/client-config-gen.ts'
import { createClientConfigController } from '../src/client-config-panel.ts'
import { classifyDetectedClient, isActionableAdvice } from '../src/client-detect.ts'
import { clientLocations } from '../src/client-locations.ts'
import { suggestClients } from '../src/client-search.ts'
import { clientReport } from '../src/doctor-clients.ts'
import { doctorReport } from '../src/doctor-report.ts'

const WIN = process.platform === 'win32'
const node = WIN ? 'C:\\node\\node.exe' : '/n/node'
const en = (_: string, text: string) => text
let root: string, home: string, project: string, connector: string, saved: NodeJS.ProcessEnv, cwd: string

beforeEach(() => {
  saved = { ...process.env }
  cwd = process.cwd()
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hb216-'))
  home = join(root, 'home')
  project = join(root, 'project')
  connector = join(home, '.dsh', 'connector', 'dsh-bridge.mjs')
  // Nothing of this computer can move a tool's settings.
  for (const name of Object.keys(process.env)) if (!/^(?:PATH|PATHEXT|SYSTEMROOT|TEMP|TMP|TMPDIR|VITEST.*|NODE_ENV)$/i.test(name)) delete process.env[name]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') })
  put(connector, '// synthetic\n')
  mkdirSync(project)
  process.chdir(project)
})
afterEach(() => {
  process.chdir(cwd)
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
  Object.assign(process.env, saved)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function put(path: string, data: string | object) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n')
  return path
}
const defaults = (more: Partial<InitDefaults> = {}): InitDefaults => ({
  runtime: { command: node, runAsNode: false }, entryPath: connector, dshHome: join(home, '.dsh'), customHome: true, windows: WIN, ...more,
})
/** `init`: prints, or edits the file named by --config. */
function init(client: string, ...args: string[]) {
  const plan = planClientInit(['--client', client, '--lang', 'en', ...args], defaults())
  return typeof plan === 'string' ? plan : applyClientFile(plan)
}
const block = (text: string) => text.split('\n\n', 1)[0]!
const entryOf = (text: string) => JSON.parse(block(text)) as Record<string, any>
const row = (client: McpClient, lang: 'zh' | 'en' = 'en') => clientReport(lang, [client]).clients[0]!
const read = (path: string) => readFileSync(path, 'utf8')
const base = () => ({ command: node, args: [connector], env: { DSH_HOME: join(home, '.dsh') } })
const appData = () => WIN ? process.env.APPDATA! : join(home, '.config')

type Limit = { client: McpClient; file: () => string; wrap: (entry: object) => object; limit: object; says: string }
const mcp = (entry: object) => ({ mcpServers: { 'dsh-bridge': entry } })
/** Tools that stop a call after 30 to 180 seconds and take no notice of progress, or of too little. */
const limits: Limit[] = [
  { client: 'cline', file: () => join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'), wrap: mcp, limit: { timeout: 620 }, says: 'Set timeout: 620 (seconds)' },
  { client: 'openclaw', file: () => join(home, '.openclaw', 'openclaw.json'), wrap: entry => ({ mcp: { servers: { 'dsh-bridge': entry } } }),
    limit: { requestTimeoutMs: 620_000 }, says: 'Set requestTimeoutMs: 620000 (milliseconds)' },
  { client: 'vscode-copilot', file: () => join(home, '.copilot', 'mcp-config.json'), wrap: entry => mcp({ type: 'stdio', tools: ['*'], ...entry }),
    limit: { timeout: 620_000 }, says: 'Set timeout: 620000 (milliseconds)' },
]

describe('calls long enough for a 600-second bridge_wait', () => {
  for (const { client, file, wrap, limit, says } of limits) it(`${client}: written, asked for when missing, and an entry without it can still go`, () => {
    expect(entryOf(init(client))).toEqual(wrap({ ...base(), ...limit }))

    const path = put(file(), wrap(base())), old = read(path)
    expect(row(client).status).toBe('config_visible')
    expect(row(client).advice).toEqual([expect.stringContaining(says)])
    expect(row(client).advice.every(isActionableAdvice)).toBe(true)
    expect(doctorReport({ home: join(home, '.dsh'), ids: [client], locale: 'en', detected: [], view: () => ({ state: '', next: '' }) }).clients.listed[0]!.reasons).toEqual(['timeout'])

    // Adding again must not leave two entries, and must not touch the one that is there.
    expect(() => init(client, '--config', path, '--write')).toThrow()
    expect(read(path)).toBe(old)
    init(client, '--config', path, '--remove')
    expect(read(path)).not.toContain('dsh-bridge')
    init(client, '--config', path, '--write')
    expect(row(client).advice).toEqual([])
    init(client, '--config', path, '--remove')
    expect(read(path)).not.toContain('dsh-bridge')

    // Any other difference still makes it someone else's entry.
    put(path, wrap({ ...base(), args: [connector, '--extra'] }))
    expect(() => init(client, '--config', path, '--remove')).toThrow()
  })

  it('trae: the limit sits in the entry environment, in milliseconds', () => {
    const env = { ...base().env, RUN_MCP_TIMEOUT_MS: '620000' }, path = join(project, '.trae', 'mcp.json')
    expect(entryOf(init('trae'))).toEqual(mcp({ ...base(), env }))
    put(path, mcp(base()))
    expect(row('trae').advice).toEqual([expect.stringContaining('Set env.RUN_MCP_TIMEOUT_MS: "620000" (milliseconds)')])
    expect(row('trae').advice.every(isActionableAdvice)).toBe(true)
    init('trae', '--config', path, '--remove')
    expect(read(path)).not.toContain('dsh-bridge')
    init('trae', '--config', path, '--write')
    expect(row('trae').advice).toEqual([])
  })

  it('zed: 600 seconds at most, taken from the entry or from the whole-app setting', () => {
    expect(entryOf(init('zed'))).toEqual({ context_servers: { 'dsh-bridge': { ...base(), timeout: 600 } } })
    expect(init('zed')).toContain('keep bridge_wait at 590 seconds or less')
    const path = join(project, '.zed', 'settings.json'), servers = (entry: object) => ({ context_servers: { 'dsh-bridge': entry } })
    for (const [settings, quiet] of [
      [servers(base()), false], [servers({ ...base(), timeout: 60 }), false], [servers({ ...base(), timeout: 600 }), true],
      [{ context_server_timeout: 600, ...servers(base()) }, true], [{ context_server_timeout: 600, ...servers({ ...base(), timeout: 90 }) }, false],
    ] as const) {
      put(path, settings)
      expect(row('zed').status).toBe('config_visible')
      expect(row('zed').advice).toEqual(quiet ? [] : [expect.stringMatching(/Set timeout: 600 \(seconds\).*590 seconds or less/)])
    }
  })

  it('zeroclaw: 600 seconds at most, and an entry from before still goes whole', () => {
    const text = block(init('zeroclaw')), old = text.replace('\ntool_timeout_secs = 600', '')
    expect(text.split('\n').at(-1)).toBe('tool_timeout_secs = 600')
    const path = put(join(home, '.zeroclaw', 'config.toml'), old + '\n')
    expect(row('zeroclaw').advice).toEqual([expect.stringMatching(/Set tool_timeout_secs = 600 \(seconds\).*590 seconds or less/)])
    expect(row('zeroclaw').advice.every(isActionableAdvice)).toBe(true)
    expect(() => init('zeroclaw', '--config', path, '--write')).toThrow()
    expect(read(path)).toBe(old + '\n')
    init('zeroclaw', '--config', path, '--remove')
    expect(read(path)).toBe('[mcp]\nenabled = true\n')
    put(path, text + '\n')
    expect(row('zeroclaw').advice).toEqual([])
    put(path, text.replace('= 600', '= 180') + '\n')
    expect(row('zeroclaw').advice).toHaveLength(1)
  })

  it('cherry-studio in its JSON, mcphub.nvim in the Neovim setup it is read from', () => {
    expect(entryOf(init('cherry-studio')).mcpServers['dsh-bridge']).toEqual({ type: 'stdio', ...base(), timeout: 620 })
    expect(entryOf(init('mcphub-nvim'))).toEqual(mcp(base()))
    expect(init('mcphub-nvim')).toContain('mcp_request_timeout = 620000 (milliseconds) to require("mcphub").setup')
  })
})

describe('VS Code: ~/.copilot/mcp-config.json or .mcp.json in place of .vscode/mcp.json', () => {
  it('prints the new files, and follows COPILOT_HOME', () => {
    const files = (env = {}) => clientLocations(WIN, en, { env })['vscode-copilot'].files
    expect(files()).toEqual(['~/.copilot/mcp-config.json', '.mcp.json', '.vscode/mcp.json'])
    expect(files({ COPILOT_HOME: '/c' })[0]).toBe('$COPILOT_HOME/mcp-config.json')
    expect(init('vscode-copilot')).toMatch(/Merge into ~\/\.copilot\/mcp-config\.json or \.mcp\.json \(legacy \.vscode\/mcp\.json\)/)
  })

  it('keeps the shape of the file it is given, so an old entry is recognised, removed and never doubled', () => {
    const old = { servers: { 'dsh-bridge': { type: 'stdio', ...base() } } }
    for (const path of [join(project, '.vscode', 'mcp.json'), join(appData(), 'Code', 'User', 'mcp.json')]) {
      const before = '{\n  "servers": {\n    "other": {\n      "command": "x"\n    }\n  }\n}\n'
      put(path, before)
      init('vscode-copilot', '--config', path, '--write')
      expect(JSON.parse(read(path))).toEqual({ servers: { other: { command: 'x' }, ...old.servers } })
      init('vscode-copilot', '--config', path, '--write')
      expect(Object.keys(JSON.parse(read(path)))).toEqual(['servers'])
      init('vscode-copilot', '--config', path, '--remove')
      expect(read(path)).toBe(before)
    }
    const shared = put(join(project, '.mcp.json'), {})
    init('vscode-copilot', '--config', shared, '--write')
    expect(Object.keys(JSON.parse(read(shared)))).toEqual(['mcpServers'])
  })

  it('doctor sees all three files and asks to move the old one', () => {
    put(join(project, '.vscode', 'mcp.json'), { servers: { 'dsh-bridge': { type: 'stdio', ...base() } } })
    expect(row('vscode-copilot').visibleAt).toEqual(['.vscode/mcp.json'])
    expect(row('vscode-copilot').advice).toEqual([expect.stringMatching(/^\.vscode\/mcp\.json · .*old location.*--remove.*~\/\.copilot\/mcp-config\.json/)])
    expect(row('vscode-copilot', 'zh').advice.every(isActionableAdvice)).toBe(true)
    // The old key means nothing in the new files.
    put(join(project, '.mcp.json'), { servers: { 'dsh-bridge': base() } })
    expect(row('vscode-copilot').visibleAt).toEqual(['.vscode/mcp.json'])
    put(join(project, '.mcp.json'), block(init('vscode-copilot')))
    expect(row('vscode-copilot').visibleAt).toEqual(['.mcp.json', '.vscode/mcp.json'])
  })

  it('the folder shared with Copilot CLI does not make VS Code appear', () => {
    const status = () => classifyDetectedClient(row('vscode-copilot'), clientLocations(WIN, en, { env: process.env })['vscode-copilot'])?.status
    put(join(home, '.copilot', 'mcp-config.json'), { mcpServers: {} })
    expect(status()).toBeUndefined()
    put(join(project, '.vscode', 'mcp.json'), { servers: {} })
    expect(status()).toBe('detected')
  })
})

describe('tools that changed their name or their place', () => {
  it('Windsurf is Devin Desktop, with a file of its own', () => {
    const files = (windows: boolean, env = {}) => clientLocations(windows, en, { env }).windsurf.files
    expect(files(true)).toEqual(['%APPDATA%\\devin\\mcp_config.json', '.devin/mcp_config.json'])
    expect(files(false)).toEqual(['~/.config/devin/mcp_config.json', '.devin/mcp_config.json'])
    expect(files(false, { XDG_CONFIG_HOME: '/x' })[0]).toBe('$XDG_CONFIG_HOME/devin/mcp_config.json')
    expect(files(true, { XDG_CONFIG_HOME: '/x' })[0]).toBe('%APPDATA%\\devin\\mcp_config.json')

    const old = put(join(home, '.codeium', 'windsurf', 'mcp_config.json'), mcp(base()))
    expect(row('windsurf')).toMatchObject({ status: 'not_configured', visibleAt: [] })
    expect(row('windsurf').advice).toEqual([expect.stringMatching(/^~\/\.codeium\/windsurf\/mcp_config\.json · Devin Desktop.*does not read this old file/)])
    expect(row('windsurf', 'zh').advice.every(isActionableAdvice)).toBe(true)
    init('windsurf', '--config', old, '--remove')
    expect(row('windsurf').advice).toEqual([])
    put(join(appData(), 'devin', 'mcp_config.json'), mcp(base()))
    expect(row('windsurf')).toMatchObject({ status: 'config_visible', advice: [] })
  })

  it('names say which app they mean', () => {
    expect([resolveClientId('devin'), resolveClientId('workbuddy'), resolveClientId('grok-build-desktop'), resolveClientId('grok-build')])
      .toEqual(['windsurf', 'codebuddy', 'cursor', 'grok-build'])
    expect(suggestClients('grok build')).toEqual(expect.arrayContaining(['cursor', 'grok-build']))
    expect(init('cursor')).toContain('Cursor is now the Grok Build desktop app')
    expect(init('grok-build')).toContain('Use --client cursor for it.')
    expect(clientDisplayName('codebuddy', 'en')).toContain('WorkBuddy Code')
  })

  it('WorkBuddy Code: the editor reads mcp.json, the CLI prefers .mcp.json', () => {
    const shared = join(home, '.codebuddy', 'mcp.json'), cli = join(home, '.codebuddy', '.mcp.json')
    expect(clientLocations(WIN, en).codebuddy.files).toEqual(['~/.codebuddy/mcp.json', '~/.codebuddy/.mcp.json'])
    put(shared, '{ // comments are allowed\n' + JSON.stringify(mcp(base())).slice(1))
    expect(row('codebuddy')).toMatchObject({ status: 'config_visible', visibleAt: ['~/.codebuddy/mcp.json'], advice: [] })
    put(cli, { mcpServers: {} })
    expect(row('codebuddy').advice).toEqual([expect.stringMatching(/^~\/\.codebuddy\/mcp\.json · The CLI prefers ~\/\.codebuddy\/\.mcp\.json/)])
    put(cli, mcp(base()))
    expect(row('codebuddy').advice).toEqual([])
    rmSync(shared)
    expect(row('codebuddy').advice).toEqual([expect.stringMatching(/^~\/\.codebuddy\/\.mcp\.json · Only the CLI reads this file/)])
    // Good to know, but nothing is wrong with it.
    expect(row('codebuddy', 'zh').advice.some(isActionableAdvice)).toBe(false)
  })

  it('Continue: its last release still works, and it is no longer suggested', () => {
    expect(clientDisplayName('continue', 'en')).toBe('Continue (no longer maintained since 2026-06-19)')
    expect(clientDisplayName('continue', 'zh')).toBe('Continue（2026-06-19 起停止维护）')
    expect(suggestClients('continue')).toEqual([])
    const guide = init('continue')
    expect(guide).toMatch(/Version 2\.0\.0 of 2026-06-19 is its last release, and existing installations still work/)
    expect(guide).not.toMatch(/shut down/)
    expect(row('continue').advice).toEqual([expect.stringMatching(/no longer maintained/)])
    expect(row('continue').advice.some(isActionableAdvice)).toBe(false)
  })
})

describe('settings that a variable moves', () => {
  it('Zed on Linux only, PicoClaw everywhere', () => {
    const files = (id: McpClient, windows: boolean, darwin: boolean, env: object) =>
      clientLocations(windows, en, { darwin, env: env as Record<string, string> })[id].files[0]
    const xdg = { XDG_CONFIG_HOME: '/x' }
    expect(files('zed', false, false, xdg)).toBe('$XDG_CONFIG_HOME/zed/settings.json')
    expect(files('zed', false, true, xdg)).toBe('~/.config/zed/settings.json')
    expect(files('zed', true, false, xdg)).toBe('%APPDATA%\\Zed\\settings.json')
    expect(files('picoclaw', WIN, false, { PICOCLAW_HOME: '/p' })).toBe('$PICOCLAW_HOME/config.json')
    expect(files('picoclaw', WIN, false, { PICOCLAW_HOME: '/p', PICOCLAW_CONFIG: '/q/c.json' })).toBe('$PICOCLAW_CONFIG')
    put(join(root, 'pico', 'config.json'), block(init('picoclaw')))
    expect(row('picoclaw').status).toBe('not_configured')
    process.env.PICOCLAW_HOME = join(root, 'pico')
    expect(row('picoclaw')).toMatchObject({ status: 'config_visible', visibleAt: ['$PICOCLAW_HOME/config.json'] })
  })
})

describe('steps that only the tool itself can take', () => {
  it('Trae: turn project MCP on, and no spaces in the command', () => {
    expect(init('trae')).toMatch(/turn on Enable Project MCP under Settings > MCP.*must not contain spaces/)
    const spaced = (client: string) => planClientInit(['--client', client, '--lang', 'en'], defaults({
      windows: true, runtime: { command: 'C:\\Program Files\\nodejs\\node.exe', runAsNode: false }, entryPath: 'C:\\hb\\dsh-bridge.mjs' })) as string
    expect(spaced('trae')).toMatch(/On Windows, Trae cuts the launch command at spaces/)
    expect(spaced('kiro')).not.toMatch(/at spaces/)
  })

  it('T3 refuses names it could not read back, and can still remove one', () => {
    expect(init('t3')).toMatch(/Settings → Tools.*userdata\/settings\.json.*Restart agent session/)
    for (const name of ['Bridge', '1bridge', 't3-code', 't3-code-direct', 'b'.repeat(49)]) {
      expect(() => init('t3', '--name', name), name).toThrow(/For T3, use 1–48 lowercase letters/)
    }
    for (const name of ['bridge', 't3-code-2', 'b'.repeat(48)]) expect(entryOf(init('t3', '--name', name)).mcpServers).toHaveProperty(name)
    const path = put(join(home, 'settings.json'), { mcpServers: { Bridge: base() } })
    init('t3', '--name', 'Bridge', '--config', path, '--remove')
    expect(JSON.parse(read(path))).toEqual({ mcpServers: {} })
  })

  it('Antigravity settings with comments are read', () => {
    put(join(home, '.gemini', 'config', 'mcp_config.json'), '{ // mine\n' + block(init('antigravity')).slice(1))
    expect(row('antigravity')).toMatchObject({ status: 'config_visible', unknownAt: [], advice: [] })
  })

  it('JetBrains AI Assistant, Augment and the new Void are set up in their own settings', () => {
    for (const [client, says, zh, file] of [
      ['jetbrains-ai', /only Junie reads.*Settings \| Tools \| AI Assistant \| Model Context Protocol \(MCP\)/, /只供 Junie 使用.*Settings \| Tools \| AI Assistant/, join(home, '.junie', 'mcp', 'mcp.json')],
      ['augment', /Auggie CLI configuration.*Import from JSON/, /是 Auggie CLI 的配置.*Import from JSON/, join(home, '.augment', 'settings.json')],
      ['void', /new Void does not read this file.*Settings → Plugins → In your other apps/, /新版 Void 不读这个文件.*Settings → Plugins/, join(home, '.void-editor', 'mcp.json')],
    ] as const) {
      expect(init(client), client).toMatch(says)
      put(file, block(init(client)))
      expect(row(client).advice, client).toEqual([expect.stringMatching(says)])
      expect(row(client, 'zh').advice, client).toEqual([expect.stringMatching(zh)])
      // The entry itself is fine, so this must not mark the tool as broken.
      expect(row(client, 'zh').advice.some(isActionableAdvice), client).toBe(false)
    }
  })

  it('the panel says so before it writes', () => {
    const { handle } = createClientConfigController({ markKey: Buffer.alloc(32, 7),
      resolveRuntime: () => ({ connectorCliPath: connector, connectorNodePath: node, dshHome: join(home, '.dsh'), customHome: false }) })
    const notices = (client: McpClient) => (handle('s1', { kind: 'client-config', op: 'preview', client }) as { notices?: string[] }).notices
    mkdirSync(join(home, '.augment'))
    mkdirSync(join(home, '.void-editor'))
    mkdirSync(join(home, '.codebuddy'))
    expect(notices('augment')).toEqual(['augment-panel'])
    expect(notices('void')).toEqual(['void-legacy'])
    expect(handle('s1', { kind: 'client-config', op: 'preview', client: 'codebuddy' })).toMatchObject({ status: 'preview', path: join(home, '.codebuddy', 'mcp.json') })
  })
})
