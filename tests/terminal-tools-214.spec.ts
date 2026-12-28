/** What init prints, writes, removes and checks for the terminal tools, against their own pages and sources of 2026-12-28. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { clientDisplayName, type McpClient } from '../src/client-catalog.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import { generateClientConfig, planClientInit } from '../src/client-config-gen.ts'
import { movedBy } from '../src/client-config-moves.ts'
import { createClientConfigController } from '../src/client-config-panel.ts'
import { buildClientDetectReport, findClientMarkers } from '../src/client-detect.ts'
import { clientLocations } from '../src/client-locations.ts'
import { suggestClients } from '../src/client-search.ts'
import { clientReport } from '../src/doctor-clients.ts'

const win = process.platform === 'win32'
const SECRET = 'synthetic-secret-214'
/** Everything these tools' locations can start from. The real ones are never read. */
const VARS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'GOOSE_PATH_ROOT', 'VIBE_HOME',
  'PI_CODING_AGENT_DIR', 'GEMINI_CLI_HOME', 'QWEN_HOME', 'COPILOT_HOME', 'KIMI_CODE_HOME']
let root = '', home = '', cwd = '', back = '', saved: Record<string, string | undefined> = {}

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hb214-'))
  home = join(root, 'home'); cwd = join(root, 'project'); back = process.cwd()
  saved = Object.fromEntries(VARS.map(key => [key, process.env[key]]))
  for (const key of VARS) delete process.env[key]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') })
  for (const dir of [cwd, process.env.APPDATA!, process.env.LOCALAPPDATA!]) mkdirSync(dir, { recursive: true })
  process.chdir(cwd)
})
afterEach(() => {
  process.chdir(back)
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

const t = (_: string, en: string) => en
const defaults = (dir = win ? 'C:\\now' : '/now') => ({
  runtime: { command: join(dir, 'node.exe'), runAsNode: false }, entryPath: join(dir, 'dsh-bridge.mjs'),
  dshHome: join(dir, 'dsh'), customHome: true, windows: win, language: 'en',
})
const init = (client: string, lang = 'en', platform = win ? 'win32' : 'posix') =>
  generateClientConfig(['--client', client, '--lang', lang, '--platform', platform], defaults())
const block = (client: string) => init(client).split('\n\n', 1)[0]!
function edit(client: string, path: string, mode: '--write' | '--remove') {
  const plan = planClientInit(['--client', client, '--config', path, mode], defaults())
  assert.ok(typeof plan !== 'string')
  return applyClientFile(plan)
}
function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}
const look = (client: McpClient, lang: 'en' | 'zh' = 'en') => clientReport(lang, [client]).clients[0]!

// The four that --write supports, with the file, and the field their entries lacked through 0.6.4.
const writable = [
  ['gemini-cli', '.gemini/settings.json', 'timeout'], ['qwen-code', '.qwen/settings.json', 'timeout'],
  ['copilot-cli', '.copilot/mcp-config.json', 'timeout'], ['kimi-cli', '.kimi-code/mcp.json', 'toolTimeoutMs'],
] as const
/** The entry as earlier versions wrote it. */
function oldEntry(client: string, dir?: string) {
  const entry = JSON.parse(generateClientConfig(['--client', client], defaults(dir)).split('\n\n', 1)[0]!).mcpServers['dsh-bridge']
  delete entry.timeout
  delete entry.toolTimeoutMs
  return entry
}
const file = (servers: object) => JSON.stringify({ theme: SECRET, mcpServers: servers }, null, 2) + '\n'

it.each(writable)('%s: an entry from before the limit can be removed exactly, and never gets a second one beside it', (client, _, field) => {
  const path = join(root, client + '.json'), other = { other: { command: 'x' } }
  const original = file(other)
  writeFileSync(path, original)
  edit(client, path, '--write')
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).mcpServers['dsh-bridge'][field], 620_000)
  edit(client, path, '--remove')
  assert.equal(readFileSync(path, 'utf8'), original)

  const old = file({ ...other, 'dsh-bridge': oldEntry(client) })
  writeFileSync(path, old)
  assert.throws(() => edit(client, path, '--write'), /An earlier version added this entry without \w+: 620000\. File unchanged/)
  assert.equal(readFileSync(path, 'utf8'), old)
  edit(client, path, '--remove')
  assert.equal(readFileSync(path, 'utf8'), original)

  // Nothing but the missing field is excused.
  for (const change of [{ [field]: 5000 }, { args: ['/elsewhere/dsh-bridge.mjs'] }, { cwd: '/x' }]) {
    const own = file({ ...other, 'dsh-bridge': { ...oldEntry(client), ...change } })
    writeFileSync(path, own)
    assert.throws(() => edit(client, path, '--remove'), /does not exactly match/)
    assert.equal(readFileSync(path, 'utf8'), own)
  }
})

it.each(writable)('%s: the panel replaces an old entry of a moved connector by one with the limit', (client, name, field) => {
  const now = defaults(join(root, 'now')), sid = 's214'
  const path = put(join(home, name), file({ 'dsh-bridge': oldEntry(client, join(root, 'old')) }))
  const { handle } = createClientConfigController({ markKey: randomBytes(32),
    resolveRuntime: () => ({ connectorCliPath: now.entryPath, connectorNodePath: now.runtime.command, dshHome: now.dshHome, customHome: true }) })
  const shown = handle(sid, { kind: 'client-config', op: 'preview', client })
  assert.ok(shown.status === 'preview' && shown.mode === 'update', JSON.stringify(shown))
  assert.equal(handle(sid, { kind: 'client-config', op: 'write', client, token: shown.token }).status, 'written')
  const { mcpServers } = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(Object.keys(mcpServers), ['dsh-bridge'])
  assert.deepEqual(mcpServers['dsh-bridge'], { ...oldEntry(client, join(root, 'now')), [field]: 620_000 })
})

it('doctor asks for the limit under its own name and unit, only when it is missing or too short', () => {
  const json = (id: string, path: string, field: string) => {
    const { mcpServers = JSON.parse(block(id)) } = JSON.parse(block(id))
    return [id, path, `${field}: 620000`, /milliseconds/, /毫秒/, (value?: number) => JSON.stringify({
      mcpServers: { 'dsh-bridge': { ...mcpServers['dsh-bridge'], [field]: value } } })] as const
  }
  const text = (id: string, path: string, line: string) => [id, path, line.trim(), /\(seconds\)/, /（秒）/,
    (value?: number) => block(id).replace('\n' + line, value === undefined ? '' : '\n' + line.replace('620', String(value)))] as const
  const cases = [
    ...writable.map(([id, path, field]) => json(id, '~/' + path, field)), json('droid', '~/.factory/mcp.json', 'timeout'),
    text('goose', win ? '%APPDATA%\\Block\\goose\\config\\config.yaml' : '~/.config/goose/config.yaml', '    timeout: 620'),
  ]
  for (const [id, token, setting, unit, zhUnit, make] of cases) {
    const path = token.replace(/^~/, home).replace('%APPDATA%', process.env.APPDATA!), scale = /620000/.test(setting) ? 1000 : 1
    for (const seconds of [undefined, 60, 600]) {
      put(path, make(seconds && seconds * scale))
      const found = look(id as McpClient)
      assert.deepEqual([found.status, found.visibleAt, found.advice.length], ['config_visible', [token], 1], `${id} ${seconds}`)
      assert.ok(found.advice[0]!.startsWith(token + ' · ') && found.advice[0]!.includes(setting), found.advice[0])
      assert.match(found.advice[0]!, unit)
      const zh = look(id as McpClient, 'zh').advice[0]!
      assert.ok(zh.includes(setting) && zhUnit.test(zh), zh)
      // The scan of the panel and of init --detect goes by the same words.
      const [row] = buildClientDetectReport({ clients: [found] }, { remembered: false, locale: 'en', windows: win, explicitPlatform: false }).clients
      assert.deepEqual([row!.status, row!.advice], ['attention', found.advice], id)
    }
    for (const seconds of [620, 3600]) {
      put(path, make(seconds * scale))
      assert.deepEqual(look(id as McpClient).advice, [], `${id} ${seconds}`)
    }
  }
})

it('the shared report files these limits under "timeout" and Amazon Q under "retired", without the advice itself', () => {
  put(join(home, '.kimi-code', 'mcp.json'), file({ 'dsh-bridge': oldEntry('kimi-cli') }))
  put(join(home, '.vibe', 'config.toml'), block('mistral-vibe').replace('tool_timeout_sec = 620', 'tool_timeout_sec = 30'))
  put(join(home, '.aws', 'amazonq', 'mcp.json'), block('amazon-q'))
  const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url)),
    '--report', '--json', '--client', 'kimi,vibe,amazon-q'], { cwd, encoding: 'utf8', windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, APPDATA: process.env.APPDATA, TEMP: root, TMP: root } })
  assert.equal(child.status, 0, child.stderr)
  const { clients } = JSON.parse(child.stdout)
  assert.deepEqual(Object.fromEntries(clients.listed.map((c: { id: string; reasons: string[] }) => [c.id, c.reasons])),
    { 'mistral-vibe': ['timeout'], 'kimi-cli': ['timeout'], 'amazon-q': ['retired'] })
  assert.ok(!child.stdout.includes(SECRET))
})

it('Mistral Vibe ends every program after 60 seconds, so only a limit below that is worth a word', () => {
  for (const [line, count] of [['', 0], ['tool_timeout_sec = 60\n', 0], ['tool_timeout_sec = 620\n', 0], ['tool_timeout_sec = 30\n', 1]] as const) {
    put(join(home, '.vibe', 'config.toml'), block('mistral-vibe').replace(/tool_timeout_sec = 620\n?/, line))
    for (const [locale, words] of [['en', /Set tool_timeout_sec = 60 or remove the setting.*default of 55 seconds/],
      ['zh', /改回 tool_timeout_sec = 60 或删掉这项.*默认的 55 秒/]] as const) {
      const { status, advice } = look('mistral-vibe', locale)
      assert.deepEqual([status, advice.length], ['config_visible', count], line)
      if (count) assert.match(advice[0]!, words)
    }
  }
})

it('Amazon Q has no limit on calls to a local server, so its entry stays as it was', () => {
  assert.deepEqual(Object.keys(JSON.parse(block('amazon-q')).mcpServers['dsh-bridge']), ['command', 'args', 'env'])
})

it('Amazon Q is marked as no longer maintained, not as shut down, and points to Kiro CLI', () => {
  assert.equal(clientDisplayName('amazon-q', 'en'), 'Amazon Q CLI (no longer maintained since 2025-12-08)')
  assert.equal(clientDisplayName('amazon-q', 'zh'), 'Amazon Q CLI（2025-12-08 起停止维护）')
  assert.match(init('amazon-q'), /not been actively maintained since 2025-12-08.*--client amazon-q --config "<abs-path>" --remove.*--client kiro/)
  assert.match(init('amazon-q', 'zh'), /自 2025-12-08 起官方不再积极维护.*--remove.*--client kiro/)
  assert.doesNotMatch(init('amazon-q') + init('amazon-q', 'zh'), /shut down|停止服务/)
  assert.ok(!suggestClients('amazonq').includes('amazon-q'))
  put(join(home, '.aws', 'amazonq', 'mcp.json'), block('amazon-q'))
  for (const locale of ['en', 'zh'] as const) {
    const found = look('amazon-q', locale)
    assert.equal(found.advice.length, 1)
    // Nothing to fix, so a working installation still counts as set up.
    const [row] = buildClientDetectReport({ clients: [found] }, { remembered: false, locale, windows: win, explicitPlatform: false }).clients
    assert.deepEqual([row!.status, row!.advice], ['configured', []])
  }
})

it('the panel is told that Amazon Q is unmaintained and iFlow is retired', () => {
  const now = defaults(join(root, 'now'))
  const { handle } = createClientConfigController({ markKey: randomBytes(32),
    resolveRuntime: () => ({ connectorCliPath: now.entryPath, connectorNodePath: now.runtime.command, dshHome: now.dshHome, customHome: true }) })
  for (const [client, folder, notice] of [['amazon-q', '.aws/amazonq', 'unmaintained'], ['iflow', '.iflow', 'retired']] as const) {
    mkdirSync(join(home, folder), { recursive: true })
    const shown = handle('s214', { kind: 'client-config', op: 'preview', client })
    assert.ok(shown.status === 'preview', JSON.stringify(shown))
    assert.deepEqual(shown.notices, [notice])
  }
})

const moved = [
  ['claude-code', 'CLAUDE_CONFIG_DIR', '.claude.json', '~/.claude.json'],
  ['goose', 'GOOSE_PATH_ROOT', 'config/config.yaml', win ? '%APPDATA%\\Block\\goose\\config\\config.yaml' : '~/.config/goose/config.yaml'],
  ['mistral-vibe', 'VIBE_HOME', 'config.toml', '~/.vibe/config.toml'],
  ['pi', 'PI_CODING_AGENT_DIR', 'mcp.json', '~/.pi/agent/mcp.json'],
] as const

it.each(moved)('%s: %s moves the user file that is shown and checked', (client, variable, name, usual) => {
  const token = `$${variable}/${name}`, env = { [variable]: '/set' }
  for (const windows of [true, false]) {
    const plain = clientLocations(windows, t)[client], set = clientLocations(windows, t, { env })[client]
    assert.ok(!plain.files.includes(token) && set.files.includes(token) && set.label.includes(token))
    assert.equal(set.files.length, plain.files.length)
  }
  const at = join(root, SECRET, 'set')
  const entry = client === 'claude-code' ? JSON.stringify({ projects: { [cwd]: JSON.parse(block('warp')) } }) : block(client)
  put(usual.replace(/^~/, home).replace('%APPDATA%', process.env.APPDATA!), entry)
  assert.deepEqual(look(client).visibleAt, [usual])
  process.env[variable] = at
  assert.deepEqual(look(client).visibleAt, [])
  put(join(at, name), entry)
  const found = look(client)
  assert.deepEqual([found.visibleAt, found.advice], [[token], []])
  assert.ok(!JSON.stringify(found).includes(SECRET))
  // Where a relative value leads depends on the folder the tool starts in.
  process.env[variable] = SECRET
  put(join(cwd, SECRET, name), entry)
  const unsure = JSON.stringify(look(client))
  assert.match(unsure, /Check which settings file it really uses/)
  assert.doesNotMatch(unsure, /Check the file format and read permissions/)
  assert.ok(!unsure.includes(SECRET))
})

it.each([['claude-code', 'CLAUDE_CONFIG_DIR'], ['mistral-vibe', 'VIBE_HOME']] as const)('%s: the folder in %s alone shows that the tool is here', (client, variable) => {
  mkdirSync(join(root, 'set'))
  process.env[variable] = join(root, 'set')
  assert.deepEqual(findClientMarkers(client, clientLocations(win, t, { env: process.env })[client]), ['$' + variable])
})

it('Goose follows XDG_CONFIG_HOME except on Windows, and its own variable wins', () => {
  const files = (windows: boolean, env: Record<string, string>) => clientLocations(windows, t, { env }).goose.files
  assert.deepEqual(files(false, { XDG_CONFIG_HOME: '/x' }), ['$XDG_CONFIG_HOME/goose/config.yaml'])
  assert.deepEqual(files(true, { XDG_CONFIG_HOME: 'C:\\x' }), ['%APPDATA%\\Block\\goose\\config\\config.yaml'])
  assert.deepEqual(files(false, { XDG_CONFIG_HOME: '/x', GOOSE_PATH_ROOT: '/g' }), ['$GOOSE_PATH_ROOT/config/config.yaml'])
})

it('Pi keeps its shared file where it is when the variable moves the other one', () => {
  assert.deepEqual(clientLocations(win, t, { env: { PI_CODING_AGENT_DIR: '/p' } }).pi.files,
    ['~/.config/mcp/mcp.json', '$PI_CODING_AGENT_DIR/mcp.json', '.mcp.json', '.pi/mcp.json'])
  // Built-in MCP reads the moved file, where an entry needs no lifecycle.
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent')
  const entry = JSON.parse(block('pi')).mcpServers['dsh-bridge']
  delete entry.lifecycle
  put(join(root, 'agent', 'mcp.json'), file({ 'dsh-bridge': entry }))
  assert.deepEqual(look('pi').advice, [])
})

it('Claude Code: an entry in the settings.json of the moved folder is pointed out with the file to use instead', () => {
  process.env.CLAUDE_CONFIG_DIR = join(root, SECRET)
  put(join(root, SECRET, 'settings.json'), block('warp'))
  for (const locale of ['en', 'zh'] as const) {
    const { status, advice } = look('claude-code', locale)
    assert.equal(status, 'not_configured')
    assert.equal(advice.length, 1)
    assert.match(advice[0]!, /^\$CLAUDE_CONFIG_DIR\/settings\.json · .*\$CLAUDE_CONFIG_DIR\/\.claude\.json/)
    assert.ok(!advice[0]!.includes(SECRET) && !advice[0]!.includes('~/'))
  }
  assert.equal(movedBy('claude-code', false), undefined)
})

it.each([
  ['forgecode', /tool_timeout_secs in \.forge\.toml, 300 seconds.*620/, /\.forge\.toml 的 tool_timeout_secs.*300 秒.*620/],
  ['command-code', /no time limit to set\..*80 seconds without a message.*every 15 seconds/, /不用另外设置时限。80 秒收不到消息.*每 15 秒/],
  ['mistral-vibe', /tool_timeout_sec = 620[^]*ends each program after 60 seconds, whatever tool_timeout_sec says.*55 seconds.*original job ID/,
    /tool_timeout_sec = 620[^]*每段程序最多跑 60 秒，tool_timeout_sec 改不了这个上限.*55 秒.*原任务号/],
  ['amp', /300 seconds, which cannot be changed\. The default bridge_wait of 55 seconds is unaffected.*original job ID/, /300 秒，无法修改。bridge_wait 默认等 55 秒.*原任务号/],
  ['letta-code', /60 seconds, which cannot be changed\. The default.*original job ID/, /60 秒，无法修改。.*原任务号/],
  ['letta-code', /V1 API server that you still run\. Letta retired that server on 2026-08-16/, /Letta V1 API 服务器使用，这款服务器官方已于 2026-08-16 退役/],
  ['openhands', /Customize → MCP Servers → Add custom server and choose STDIO/, /Customize → MCP Servers → Add custom server，类型选 STDIO/],
  ['openhands', /300 seconds.*original job ID/, /300 秒.*原任务号/],
  ['openhands', /CLI is no longer actively maintained.*~\/\.openhands\/mcp\.json/, /CLI 官方已不再积极维护.*~\/\.openhands\/mcp\.json/],
  ['warp', /Settings → Agents → MCP servers/, /Settings → Agents → MCP servers/],
  ['kimi-cli', /run \/mcp-config inside Kimi Code/, /在 Kimi Code 中运行 \/mcp-config/],
  ['claude-code', /~\/\.claude\.json for user settings \(inside CLAUDE_CONFIG_DIR if that is set\)/, /~\/\.claude\.json（设置 CLAUDE_CONFIG_DIR 时改在该目录下）/],
  ['pi', /~\/\.pi\/agent\/mcp\.json \(inside PI_CODING_AGENT_DIR if that is set\)/, /设置 PI_CODING_AGENT_DIR 时改在该目录下/],
] as const)('%s: the note says how it works today, in both languages', (client, en, zh) => {
  for (const platform of ['win32', 'posix']) {
    expect(init(client, 'en', platform)).toMatch(en)
    expect(init(client, 'zh', platform)).toMatch(zh)
    expect(init(client, 'en', platform)).not.toMatch(/\p{Script=Han}/u)
  }
})

it('what no longer exists is not printed any more', () => {
  expect(init('kimi-cli') + init('kimi-cli', 'zh')).not.toMatch(/kimi mcp add/)
  const list = generateClientConfig(['--list', '--lang', 'en'], defaults())
  expect(init('warp') + init('openhands') + list.replace(/^.*Cherry Studio.*$/m, '')).not.toMatch(/Settings → (?:AI|MCP)/)
  expect(list).toMatch(/openhands \|.*Customize → MCP Servers → Add custom server/)
})
