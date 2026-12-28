import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyClientFile } from '../src/client-config-file.ts'
import { planClientInit } from '../src/client-config-gen.ts'
import { clientLocations } from '../src/client-locations.ts'
import { parseJsonc } from '../src/jsonc-read.ts'
import type { ClientDetectReport } from '../src/client-detect.ts'
import type { clientReport } from '../src/doctor-clients.ts'

const test: (name: string, body: () => void) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test
const doctor = fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url))
const cli = fileURLToPath(new URL('../src/subscription-cli.ts', import.meta.url))
const secret = 'SYNTHETIC_PRIVATE_134'
const entry = '"dsh-bridge": {"type":"local","command":["node","/opt/dsh-bridge.mjs",],"timeout":620000,}'
const openCode = '{ // enabled\n "mcp": {"servers": { /* local */ ' + entry + ', }, }, }'

function fixture(name: string, body: (box: ReturnType<typeof sandbox>) => void) {
  test(name, () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'hb134-'))
    try { body(sandbox(root)) } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
  })
}

function sandbox(root: string) {
  const home = join(root, 'home'), cwd = join(root, 'unrelated project')
  mkdirSync(home)
  mkdirSync(cwd)
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, DSH_HOME: join(root, 'dsh'),
    APPDATA: join(root, 'app'), LOCALAPPDATA: join(root, 'local'), TEMP: root, TMP: root, TMPDIR: root,
  }
  function put(file: string, text: string) {
    const path = file.startsWith('~/') ? join(home, file.slice(2)) : join(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    return path
  }
  function run(...args: string[]) {
    const child = spawnSync(process.execPath, [
      '--permission', '--allow-fs-read=*', '--experimental-transform-types', '--disable-warning=ExperimentalWarning',
      ...args, '--json', '--lang', 'en',
    ], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    assert.ifError(child.error)
    assert.ok(!(child.stdout + child.stderr).includes(secret))
    assert.equal(child.status, 0, child.stderr)
    assert.ok(!child.stdout.includes(JSON.stringify(root).slice(1, -1)))
    return JSON.parse(child.stdout)
  }
  const report = (...args: string[]): ReturnType<typeof clientReport>['clients'] =>
    run(doctor, '--clients', ...args).clients
  const detect = (): ClientDetectReport['clients'] => run(cli, 'init', '--detect').clients
  return { put, report, detect, env, home, cwd }
}

test('JSONC preserves string contents, escapes and nested trailing delimiters', () => {
  const strings = ['https://example.com/a', '/* not a comment */', 'escaped " // still quoted', '\\', '\\"', ',] }', '中文']
  const input = '\uFEFF/* header */ {"list":[' + strings.map(s => JSON.stringify(s)).join(', // item\r') +
    ', /* last */ ], "nested": [true, null, -3.1e+2, {"a":1,},],} // end'
  assert.deepEqual(parseJsonc(input), { list: strings, nested: [true, null, -310, { a: 1 }] })
})

test('JSONC refuses bad syntax, split tokens and excess nesting without parser excerpts', () => {
  for (const input of [
    '[1,,2]', '[,1]', '[,]', '[1, /* missing */ ,]', '{,}', '{"x":,}', '{"x":1,,}', '{"x":1},',
    '[true false]', '[1/**/2]', 'tr/* gap */ue', '[1, // missing end', '"unfinished', '"\\q"', '{bad: 1}',
    '{"x": 1} /* unterminated', '{"x": 1} /', '{"x": 1} garbage', '[1,\u00a0]', '['.repeat(1000) + ']'.repeat(1000), secret,
  ]) {
    assert.throws(() => parseJsonc(input), (e: Error) => e.message === '', input.slice(0, 40))
  }
})

test('JSONC reads object-like key names exactly as JSON.parse does, without touching any prototype', () => {
  for (const input of ['{"a": {"__proto__": {"mcpServers": 1}}}', '[{"constructor":{}}]', '{"prot\\u006ftype":1}']) {
    assert.deepEqual(parseJsonc(input), JSON.parse(input))
  }
  const value = parseJsonc('{"__proto__": {"mcpServers": 1}, /* own key */ }') as Record<string, unknown>
  assert.equal(value.mcpServers, undefined)
  assert.equal(Object.getPrototypeOf(value), Object.prototype)
})

fixture('a Zed theme override named constructor does not hide the Bridge entry', ({ put, report, detect }) => {
  // "constructor" is a syntax name in Zed's own themes, and theme_overrides takes the same names.
  for (const comment of ['', '// my colours\n']) {
    put('.zed/settings.json', '{' + comment + '"theme_overrides":{"One Dark":{"syntax":{"constructor":{"color":"#73ade9"}}}},'
      + '"context_servers":{"dsh-bridge":{"command":"node","args":["/opt/dsh-bridge.mjs"],"timeout":600}}}')
    assert.equal(report('--client', 'zed')[0].status, 'config_visible')
    assert.equal(detect().find(c => c.id === 'zed')?.status, 'configured')
  }
})

fixture('native JSONC clients accept comments and trailing commas even in .json files', ({ put, report, detect }) => {
  const clients = [
    ['opencode', 'opencode.json', 'mcp'], ['zed', '.zed/settings.json', 'context_servers'],
    ['kilo-code', '.kilo/kilo.json', 'mcp'], ['mimo-code', '.mimocode/mimocode.json', 'mcp'],
    ['vscode-copilot', '.vscode/mcp.json', 'servers'],
  ] as const
  for (const [, path, key] of clients) {
    put(path, '\uFEFF{ // ' + secret + '\r\n"' + key + '": { /* before */ ' + entry + ', /* after */ }, }')
  }
  const rows = report(), detected = detect()
  for (const [id, file] of clients) {
    const row = rows.find(c => c.id === id)!
    assert.equal(row.status, 'config_visible', id)
    assert.deepEqual(row.visibleAt, [file])
    assert.deepEqual(row.unknownAt, [])
    // The entry is seen in every one. VS Code's is in the old place.
    assert.equal(detected.find(c => c.id === id)?.status, id === 'vscode-copilot' ? 'attention' : 'configured', id)
  }
})

fixture('commented-out entries are absent, including a line comment at EOF', ({ put, report, detect }) => {
  put('.zed/settings.json', '{"context_servers":{// "dsh-bridge": {}\r\n}} // end')
  put('opencode.json', '{"mcp":{"servers":{ /* "dsh-bridge": {} */ }}}')
  const rows = report('--client', 'zed,opencode')
  assert.deepEqual(rows.map(c => c.status), ['not_configured', 'not_configured'])
  assert.deepEqual(detect().map(c => c.status), ['detected', 'detected'])
})

fixture('strict clients still reject commented JSON, but an explicit .jsonc file opts in', ({ env, put, report }) => {
  const text = '{// comment\n"mcpServers":{"dsh-bridge":{}}}'
  for (const file of ['.mcp.json', '.cursor/mcp.json', '.gemini/settings.json', '.qwen/settings.json']) put(file, text)
  const rows = report('--client', 'claude-code,cursor,gemini-cli,qwen-code')
  assert.equal(rows.length, 4)
  for (const row of rows) assert.equal(row.status, 'unknown', row.id)
  env.CODEWHALE_MCP_CONFIG = put('~/selected.jsonc', text)
  assert.deepEqual(report('--client', 'codewhale')[0].visibleAt, ['$CODEWHALE_MCP_CONFIG'])
})

fixture('diagnostics reject unsafe or malformed JSONC even beside a valid entry', ({ put, report, detect }) => {
  put('.zed/settings.json', '{"context_servers":{"dsh-bridge":{}}} /* ' + secret)
  put('.vscode/mcp.json', '{"servers":{"dsh-bridge":{}},"extra":{"a" "b"}}')
  put('opencode.json', '{"mcp":{"dsh-bridge":{}},"extra":' + '['.repeat(1000) + ']'.repeat(1000) + '}')
  put('.kilo/kilo.json', '{"mcp":{"dsh-bridge":{}},"bad":[1,,]}')
  put('.mimocode/mimocode.jsonc', '{"mcp":{}}' + ' '.repeat(1024 * 1024))
  const rows = report('--client', 'zed,vscode-copilot,opencode,kilo-code,mimo-code')
  assert.equal(rows.length, 5)
  for (const row of rows) {
    assert.equal(row.status, 'unknown', row.id)
    assert.deepEqual(row.visibleAt, [])
  }
  assert.equal(detect().filter(c => c.status === 'attention').length, 5)
})

fixture('OpenCode detects global V2 config from an unrelated cwd and project JSONC alongside it', ({ put, report, detect }) => {
  const global = '~/.config/opencode/opencode.json'
  put(global, openCode)
  function verify(files: string[]) {
    const [row] = report('--client', 'opencode')
    assert.equal(row.status, 'config_visible')
    assert.deepEqual(row.visibleAt, files)
    const found = detect().find(c => c.id === 'opencode')!
    assert.equal(found.status, 'configured')
    assert.deepEqual(found.matchedPaths, files)
  }
  verify([global])
  put('opencode.jsonc', '{"mcp":{' + entry + ',}}')
  put(global + 'c', openCode)
  verify(['opencode.jsonc', global, global + 'c'])
  assert.equal(clientLocations(false, (_, en) => en).opencode.files[0], 'opencode.json')
})

fixture('OpenCode uses only the selected XDG directory for global files and markers', ({ put, env, home, report, detect }) => {
  put('~/.config/opencode/opencode.json', '{broken')
  env.XDG_CONFIG_HOME = join(home, 'custom config')
  assert.equal(detect().find(c => c.id === 'opencode'), undefined)
  for (const ext of ['json', 'jsonc']) put('~/custom config/opencode/opencode.' + ext, openCode)
  const files = ['$XDG_CONFIG_HOME/opencode/opencode.json', '$XDG_CONFIG_HOME/opencode/opencode.jsonc']
  const [row] = report('--client', 'opencode')
  assert.deepEqual(row.visibleAt, files)
  assert.deepEqual(row.unknownAt, [])
  assert.deepEqual(detect().find(c => c.id === 'opencode')?.matchedPaths, files)
})

fixture('broken generic MCP file does not identify Pi, but explicit diagnosis and Pi markers still work',
  ({ put, report, detect, home }) => {
    const global = '~/.config/mcp/mcp.json'
    put(global, '{"token":"' + secret + '"')
    assert.deepEqual(report('--client', 'pi')[0].unknownAt, [global])
    const pi = () => detect().find(c => c.id === 'pi')
    const detected = () => report('--detected').find(c => c.id === 'pi')
    assert.equal(pi(), undefined)
    assert.equal(detected(), undefined)
    put('.mcp.json', '{"mcpServers":{"dsh-bridge":{}}}')
    assert.equal(pi(), undefined)
    mkdirSync(join(home, '.pi'))
    assert.equal(pi()?.status, 'attention')
    assert.deepEqual(detected()?.unknownAt, [global])
  })

fixture('visible or disabled Bridge in the generic user file still identifies Pi', ({ put, report, detect }) => {
  const global = '~/.config/mcp/mcp.json'
  for (const disabled of [false, true]) {
    put(global, JSON.stringify({ mcpServers: { 'dsh-bridge': { lifecycle: 'keep-alive', disabled } } }))
    assert.equal(detect().find(c => c.id === 'pi')?.status, disabled ? 'attention' : 'configured')
    assert.deepEqual(report('--detected').find(c => c.id === 'pi')?.visibleAt, [global])
  }
})

fixture('init --write refuses commented OpenCode JSONC without modifying it or creating a backup', ({ put, cwd }) => {
  const original = '{ /* keep my comment */ "mcp": {"servers": {}} }'
  const file = put('opencode.jsonc', original)
  const plan = planClientInit(['--client', 'opencode', '--config', file, '--write'], {
    runtime: { command: process.execPath, runAsNode: false }, entryPath: join(cwd, 'dsh-bridge.mjs'),
    windows: process.platform === 'win32', dshHome: join(cwd, 'dsh'), customHome: false, language: 'en',
  })
  assert.ok(typeof plan !== 'string')
  assert.throws(() => applyClientFile(plan), /JSONC comments or trailing commas.*manually/)
  assert.equal(readFileSync(file, 'utf8'), original)
  assert.deepEqual(readdirSync(cwd), ['opencode.jsonc'])
})
