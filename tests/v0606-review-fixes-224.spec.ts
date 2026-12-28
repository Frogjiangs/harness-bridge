/** 0.6.6 second review: names in more errors, Windows folders without a drive, Copilot's old key, search by new names, Mistral Vibe's short limits. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CLIENT_CONNECT_CATALOG, clientDisplayName, resolveClientId, type McpClient } from '../src/client-catalog.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import { planClientInit, type ClientFilePlan, type InitDefaults } from '../src/client-config-gen.ts'
import { movedBy, settingsFiles } from '../src/client-config-moves.ts'
import { createClientConfigController } from '../src/client-config-panel.ts'
import { hasClientIssue } from '../src/client-detect.ts'
import { searchClients, suggestClients } from '../src/client-search.ts'
import { USER_WRITABLE_CLIENTS } from '../src/client-write-support.ts'
import { clientReport, scanInstalledClients } from '../src/doctor-clients.ts'
import { doctorReport } from '../src/doctor-report.ts'

const WIN = process.platform === 'win32', HAN = /\p{Script=Han}/u
let root: string, home: string, cwd: string, saved: NodeJS.ProcessEnv
let runtime: { connectorCliPath: string; connectorNodePath: string; dshHome: string; customHome: boolean }

beforeEach(() => {
  saved = { ...process.env }
  cwd = process.cwd()
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hb224-'))
  home = join(root, 'home')
  // Nothing of this computer can move a tool's settings.
  for (const name of Object.keys(process.env)) if (!/^(?:PATH|PATHEXT|SYSTEMROOT|TEMP|TMP|TMPDIR|VITEST.*|NODE_ENV)$/i.test(name)) delete process.env[name]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') })
  for (const dir of [process.env.APPDATA!, process.env.LOCALAPPDATA!, join(root, 'project')]) mkdirSync(dir, { recursive: true })
  runtime = { connectorCliPath: join(root, 'now', 'dsh-bridge.mjs'), connectorNodePath: join(root, 'now', 'node.exe'), dshHome: join(root, 'dsh'), customHome: true }
  put(runtime.connectorCliPath, '')
  process.chdir(join(root, 'project'))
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
const read = (path: string) => readFileSync(path, 'utf8')
const defaults = (): InitDefaults => ({ runtime: { command: runtime.connectorNodePath, runAsNode: false }, entryPath: runtime.connectorCliPath,
  dshHome: runtime.dshHome, customHome: true, windows: WIN })
function init(client: string, ...args: string[]) {
  const plan = planClientInit(['--client', client, ...args], defaults())
  return typeof plan === 'string' ? plan : applyClientFile(plan as ClientFilePlan)
}
const block = (client: string, ...args: string[]) => init(client, ...args).split('\n\n', 1)[0]! + '\n'
const older = (text: string) => text.replaceAll(JSON.stringify(runtime.connectorCliPath), JSON.stringify(join(root, 'old', 'dsh-bridge.mjs')))
const refusal = (...args: Parameters<typeof init>) => { try { init(...args) } catch (err) { return (err as Error).message } throw Error('accepted') }
const row = (client: McpClient, lang: 'zh' | 'en' = 'en') => clientReport(lang, [client]).clients[0]!
const report = (client: McpClient) => doctorReport({ home: runtime.dshHome, ids: [client], locale: 'en', detected: [], view: () => ({ state: '', next: '' }) }).clients.listed[0]!

function panel() {
  const { handle, canUpdate } = createClientConfigController({ markKey: Buffer.alloc(32, 7), resolveRuntime: () => runtime })
  const preview = (client: McpClient) => handle('s1', { kind: 'client-config', op: 'preview', client }) as any
  const state = async (client: McpClient) => (await scanInstalledClients({ connector: runtime.connectorCliPath, canUpdate })).find(c => c.id === client)?.state
  return { preview, state }
}

describe('an error about an entry never repeats its --name', () => {
  const name = 'MyPrivateProject42'
  const file = (client: McpClient) => join(root, client === 'codex' ? 'config.toml' : 'settings.json')

  it.each([['zh', '<原名称>'], ['en', '<original-name>']] as const)('--remove with other options, or with tool approvals (%s)', (lang, shown) => {
    const args = ['--lang', lang, '--name', name]
    for (const client of ['codebuddy', 'vscode-copilot', 'hermes', 'codex'] as const) {
      const path = client === 'hermes' ? join(root, 'config.yaml') : file(client), before = older(block(client, ...args))
      put(path, before)
      const text = refusal(client, ...args, '--config', path, '--remove')
      expect([client, text.includes(name), text.includes(shown), read(path) === before]).toEqual([client, false, true, true])
      if (lang === 'en') expect(text).not.toMatch(HAN)
    }
    const own = block('codex', ...args) + `\n[mcp_servers.${name}.tools.work]\napproval_mode = "prompt"\n`, path = put(file('codex'), own)
    const text = refusal('codex', ...args, '--config', path, '--remove')
    expect(text).not.toContain(name)
    expect(text).toContain(`codex mcp remove ${shown}`)
    expect(text).toContain(`[mcp_servers.${shown}]`)
    expect(read(path)).toBe(own)
    // What was asked for may be shown.
    expect(init('codex', ...args)).toContain(`codex mcp remove ${name}`)
    expect(init('codex', ...args, '--config', path, '--dry-run')).toContain(name)
  })

  it('the bridge’s own default name is still spelled out', () => {
    for (const [client, text] of [['codebuddy', 'delete dsh-bridge from the file'], ['codex', 'codex mcp remove dsh-bridge']] as const) {
      const path = put(file(client), older(block(client)))
      expect(refusal(client, '--lang', 'en', '--config', path, '--remove')).toContain(text)
    }
  })
})

describe.runIf(WIN)('a folder variable on Windows needs a drive and a slash', () => {
  const variables = [['pi', 'PI_CODING_AGENT_DIR'], ['copilot-cli', 'COPILOT_HOME'], ['vscode-copilot', 'COPILOT_HOME'], ['mistral-vibe', 'VIBE_HOME'],
    ['codex', 'CODEX_HOME'], ['claude-code', 'CLAUDE_CONFIG_DIR'], ['goose', 'GOOSE_PATH_ROOT'], ['picoclaw', 'PICOCLAW_HOME'], ['picoclaw', 'PICOCLAW_CONFIG'],
    ['mimo-code', 'MIMOCODE_HOME'], ['mimo-code', 'MIMOCODE_CONFIG_DIR'], ['opencode', 'XDG_CONFIG_HOME'], ['claude-desktop', 'APPDATA']] as const

  it.each(variables)('%s: without them, %s moves the settings elsewhere for the scan, the report and the panel alike', (client, variable) => {
    for (const value of ['\\my-private-folder', '/my-private-folder', '\\', 'C:', 'C:my-private-folder', ' c: ']) {
      process.env[variable] = value
      expect(movedBy(client, false), value).toEqual({ variable })
      for (const [lang, moved] of [['en', 'Check which settings file it really uses.'], ['zh', '请核对它实际用的是哪份配置。']] as const) {
        const { advice } = row(client, lang)
        expect(advice.filter(text => text.startsWith(variable + ' · ') && text.endsWith(moved)), value).toHaveLength(1)
        expect(advice.join()).not.toMatch(/file format|文件格式|my-private-folder/)
      }
      expect(report(client).reasons, value).toEqual(['moved_location'])
      if (USER_WRITABLE_CLIENTS.includes(client)) expect(panel().preview(client), value).toMatchObject({ status: 'refused', code: 'moved', by: variable })
    }
  })

  it.each(variables)('%s: a full path in %s is followed, a blank one is not set, and a network path stays refused', (client, variable) => {
    const usual = process.env[variable]
    if (usual === undefined) {
      const files = settingsFiles(client).files
      process.env[variable] = '  '
      expect([movedBy(client, false), settingsFiles(client).files]).toEqual([undefined, files])
    }
    for (const value of [join(root, 'full'), join(root, 'full').replaceAll('\\', '/')]) {
      process.env[variable] = value
      expect(movedBy(client, false)).toBeUndefined()
      expect(settingsFiles(client).files.some(file => file.path.startsWith(join(root, 'full')))).toBe(true)
    }
    process.env[variable] = '\\\\no-such-server\\share'
    expect(movedBy(client, false)).toEqual({ variable, network: true })
  })

  it('an entry in a folder named without its drive is not called set up', async () => {
    const file = put(join(root, 'copilot', 'mcp-config.json'), block('copilot-cli')), { preview, state } = panel()
    process.env.COPILOT_HOME = dirname(file)
    expect([row('copilot-cli').status, await state('copilot-cli')]).toEqual(['config_visible', 'configured'])
    // Nor looked for on the current drive.
    process.env.COPILOT_HOME = dirname(file).slice(2)
    expect([row('copilot-cli').status, await state('copilot-cli')]).toEqual(['unknown', undefined])
    expect(preview('copilot-cli')).toMatchObject({ code: 'moved', by: 'COPILOT_HOME' })
  })

  it('ZeroClaw’s folders on a Mac do not get in the way', () => {
    expect(movedBy('zeroclaw', false)).toBeUndefined()
    expect(settingsFiles('zeroclaw').files.map(file => file.path)).toEqual([join(home, '.zeroclaw', 'config.toml')])
  })
})

describe('an old servers entry in the new Copilot files', () => {
  const run = (path: string, mode: string) => init('vscode-copilot', '--lang', 'en', '--config', path, mode)
  const files = () => [join(home, '.copilot', 'mcp-config.json'), join(root, 'project', '.mcp.json')]
  const legacy = () => {
    const { tools: _, timeout: __, ...entry } = JSON.parse(block('vscode-copilot')).mcpServers['dsh-bridge']
    return entry
  }

  it('still goes after the new entry was written and removed', () => {
    for (const path of files()) {
      put(path, { servers: { other: { command: 'x' }, 'dsh-bridge': legacy() } })
      run(path, '--write')
      expect(Object.keys(JSON.parse(read(path)).mcpServers)).toEqual(['dsh-bridge'])
      for (const left of [{ servers: { other: { command: 'x' }, 'dsh-bridge': legacy() }, mcpServers: {} }, { servers: { other: { command: 'x' } }, mcpServers: {} }]) {
        expect(run(path, '--remove')).toMatch(/^Removed/)
        expect(JSON.parse(read(path))).toEqual(left)
      }
      expect(run(path, '--remove')).toMatch(/^Entry absent/)
    }
  })

  it('goes beside another server’s new entry, and only if it matches exactly', () => {
    for (const path of files()) {
      const others = { mcpServers: { other: { command: 'x' } } }
      put(path, { servers: { 'dsh-bridge': legacy() }, ...others })
      run(path, '--remove')
      expect(JSON.parse(read(path))).toEqual({ servers: {}, ...others })
      const own = read(put(path, { servers: { 'dsh-bridge': { ...legacy(), mine: true } }, ...others }))
      expect(() => run(path, '--remove')).toThrow(/does not exactly match/)
      expect(read(path)).toBe(own)
    }
  })
})

describe('search by the name a tool has now', () => {
  it.each([['Devin Desktop', 'windsurf'], ['Grok Build 桌面版', 'cursor'], ['Grok Build desktop', 'cursor'], ['WorkBuddy Code', 'codebuddy']] as const)('%s', (query, id) => {
    for (const text of [query, query.toUpperCase(), query.replaceAll(' ', '')]) expect(searchClients(text)?.[0], text).toBe(id)
    expect(suggestClients(query)[0]).toBe(id)
  })

  it('every new name in the list is found, and the words around it are not', () => {
    const now = CLIENT_CONNECT_CATALOG.flatMap(({ id }) => (['zh', 'en'] as const).flatMap(locale => {
      const name = /(?:现名 |\(now )(.+)[）)]$/.exec(clientDisplayName(id, locale))?.[1]
      return name ? [[name, id] as const] : []
    }))
    expect(now).toHaveLength(6)
    for (const [name, id] of now) expect(searchClients(name)?.[0], name).toBe(id)
    for (const word of ['现名', 'now', 'maintained', '停运']) expect(searchClients(word), word).toEqual([])
    // Search words are not --client aliases.
    for (const [name] of now) expect(resolveClientId(name), name).toBeUndefined()
  })
})

it.each([
  ['en', 'A tool_timeout_sec below 60 seconds cuts off the default bridge_wait. Set tool_timeout_sec = 60 or remove the setting. ' +
    'Keep bridge_wait at its default of 55 seconds. If the job is not done, wait again with the original job ID.'],
  ['zh', 'tool_timeout_sec 短于 60 秒会截断 bridge_wait 默认的等待。改回 tool_timeout_sec = 60 或删掉这项即可。bridge_wait 用默认的 55 秒就好，没完成就按原任务号再等一次。'],
] as const)('Mistral Vibe with a limit below 60 seconds is told to go back to 60 (%s)', (lang, text) => {
  const path = join(home, '.vibe', 'config.toml'), entry = (line: string) => put(path, block('mistral-vibe').replace(/tool_timeout_sec = 620\n?/, line))
  for (const seconds of [30, 55, 59]) {
    entry(`tool_timeout_sec = ${seconds}\n`)
    expect(row('mistral-vibe', lang).advice).toEqual(['~/.vibe/config.toml · ' + text])
    expect([hasClientIssue(row('mistral-vibe', lang)), report('mistral-vibe').reasons]).toEqual([true, ['timeout']])
  }
  // Doing either settles it.
  for (const line of ['tool_timeout_sec = 60\n', '']) {
    entry(line)
    expect(row('mistral-vibe', lang).advice).toEqual([])
  }
})
