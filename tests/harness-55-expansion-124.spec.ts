import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIENT_CONNECT_CATALOG, resolveClientId } from '../src/client-catalog.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import { FILE_CLIENTS, generateClientConfig, planClientInit } from '../src/client-config-gen.ts'
import { clientLocations } from '../src/client-locations.ts'
import { searchClients } from '../src/client-search.ts'
import type { clientReport } from '../src/doctor-clients.ts'

const test: (name: string, body: () => void) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test
const defaults = {
  runtime: { command: '/bin/node', runAsNode: false }, entryPath: '/opt/dsh-bridge.mjs', windows: false,
  dshHome: '/data', customHome: false, language: 'en',
}
const init = (...args: string[]) => generateClientConfig(args, defaults)
const first = (text: string) => JSON.parse(text.split('\n\n')[0])
const read = (path: string) => readFileSync(path, 'utf8')
const han = /\p{Script=Han}/u
const ids = ['junie-cli', 'command-code', 'mimo-code', 'grok-build', 'codewhale', 'nanocoder'] as const

function fixture(title: string, body: (dir: string, run: (...args: string[]) => string) => void) {
  test(title, () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hb124-'))
    try {
      body(dir, (...args) => {
        const plan = planClientInit(args, { ...defaults, windows: process.platform === 'win32' })
        return typeof plan === 'string' ? plan : applyClientFile(plan)
      })
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
  })
}

test('55 clients and three gateway guides accept 113 unique ASCII names', () => {
  const guided = ['aider', 'plandex', 'gptel', 'emacs-gptel']
  const names = CLIENT_CONNECT_CATALOG.flatMap(c => [c.id, ...c.aliases]).concat(guided)
  assert.equal(CLIENT_CONNECT_CATALOG.length, 55)
  assert.equal(names.length, 113)
  assert.equal(new Set(names).size, 113)
  for (const name of guided) assert.throws(() => init('--client', name), /Smart Flash.*gateway/)
  for (const id of ids) {
    assert.equal(resolveClientId(id), id)
    assert.equal(searchClients(id)?.[0], id)
    assert.equal(FILE_CLIENTS.includes(id), id !== 'command-code')
    for (const lang of ['zh', 'en']) {
      const preview = init('--client', id, '--lang', lang)
      assert.equal(han.test(preview), lang === 'zh')
      assert.equal(preview, init('--client', id, '--lang', lang, '--dry-run'))
    }
  }
  assert.equal(resolveClientId('junie'), 'junie-cli')
  assert.equal(searchClients('junie')?.[0], 'junie-cli')
  assert.equal(resolveClientId('jetbrains'), 'jetbrains-ai')
})

test('Junie, MiMo and Nanocoder allow the full 600-second bridge_wait plus 20 seconds', () => {
  const server = { command: '/bin/node', args: ['/opt/dsh-bridge.mjs'], env: { DSH_HOME: '/data' } }
  for (const id of ['junie', 'jetbrains']) {
    const preview = init('--client', id)
    assert.deepEqual(first(preview).mcpServers['dsh-bridge'], { ...server, timeout: 620_000 })
    assert.match(preview, /~\/\.junie\/mcp\/mcp.json.*\.junie\/mcp\/mcp.json/)
    assert.equal(/share the same.*only Junie reads/.test(preview), id === 'jetbrains')
  }
  assert.deepEqual(first(init('--client', 'mimo-code')).mcp['dsh-bridge'], {
    type: 'local', command: [server.command, ...server.args], environment: server.env, timeout: 620_000,
  })
  assert.deepEqual(first(init('--client', 'nanocoder')).mcpServers['dsh-bridge'], {
    ...server, transport: 'stdio', toolTimeout: 620_000,
  })
  const t = (_zh: string, en: string) => en
  assert.deepEqual(clientLocations(true, t).nanocoder.files, ['%APPDATA%\\nanocoder\\.mcp.json', '.mcp.json'])
  assert.deepEqual(clientLocations(false, t, { darwin: true }).nanocoder.files, ['~/Library/Preferences/nanocoder/.mcp.json', '.mcp.json'])
  assert.deepEqual(clientLocations(false, t, { darwin: false }).nanocoder.files, ['~/.config/nanocoder/.mcp.json', '.mcp.json'])
  for (const [windows, darwin, expected] of [
    [true, false, '%APPDATA%\\nanocoder\\.mcp.json'],
    [false, true, '~/Library/Preferences/nanocoder/.mcp.json'],
    [false, false, '~/.config/nanocoder/.mcp.json'],
  ] as const) {
    const preview = (env: NodeJS.ProcessEnv = {}) => generateClientConfig(['--client', 'nanocoder'], {
      ...defaults, windows, locationOptions: { darwin, env },
    })
    assert.ok(preview().includes(expected + ' or .mcp.json'))
    assert.ok(!preview().includes(darwin ? '~/.config/nanocoder/' : '~/Library/Preferences/nanocoder/'))
    const custom = preview({ NANOCODER_CONFIG_DIR: 'private-directory' })
    assert.ok(custom.includes('$NANOCODER_CONFIG_DIR/.mcp.json or .mcp.json'))
    assert.ok(!custom.includes('private-directory') && !custom.includes(expected))
  }
})

fixture('Command Code is a manual CLI guide and never edits a file', (dir, run) => {
  const path = join(dir, 'mcp.json')
  const original = '{"mcpServers":{"keep":{}}}'
  writeFileSync(path, original)
  const args = ['--client', 'command-code', '--name', 'example']
  assert.match(init(...args), /^cmd mcp add example -- '\/bin\/node' '\/opt\/dsh-bridge\.mjs'\n\n.*Read-only[\s\S]*cmd mcp remove example/)
  assert.match(init(...args, '--platform', 'win32'), /^cmdc mcp add example '--' /)
  assert.match(init(...args), /project directory.*--scope user.*before the server name/)
  assert.match(init(...args, '--platform', 'win32', '--lang', 'zh'), /项目目录.*服务名前.*--scope user/)
  for (const action of ['--dry-run', '--write', '--remove']) {
    assert.throws(() => run(...args, '--config', path, action), /read-only.*mcp add.*mcp remove/)
  }
  assert.equal(read(path), original)
  assert.deepEqual(readdirSync(dir), ['mcp.json'])
})

test('Codewhale previews explain migration before creating a new user file and project approval', () => {
  const en = init('--client', 'codewhale')
  assert.match(en, /~\/\.deepseek\/mcp\.json/)
  assert.match(en, /[Mm]igrate.*before.*~\/\.codewhale\/mcp\.json/)
  assert.match(en, /\.codewhale\/mcp\.json.*approv/)
  assert.match(init('--client', 'codewhale', '--lang', 'zh'), /先迁移.*批准/s)
})

for (const [id, file, original] of [
  ['junie-cli', 'mcp.json', '{"mcpServers":{"keep":{"command":"other"}}}'],
  ['mimo-code', 'mimocode.jsonc', '{"provider":{"smart_flash":{"baseURL":"http://localhost"}},"mcp":{"keep":{}}}'],
  ['grok-build', 'config.toml', '# keep\n[model.smart-flash]\nname = "Smart Flash"\n[mcp_servers.keep]\ncommand = "other"\n'],
  ['codewhale', 'mcp.json', '{"servers":{"keep":{}}}'],
  ['codewhale', 'mcp.json', '{"mcpServers":{"keep":{}}}'],
  ['nanocoder', '.mcp.json', '{"mcpServers":{"keep":{}}}'],
]) fixture(id + ' only adds and removes its own entry in ' + file + (original.startsWith('{"servers"') ? ' (servers)' : ''), (dir, run) => {
  const path = join(dir, file)
  writeFileSync(path, original)
  const args = ['--client', id, '--config', path, '--remembered', '--name', 'bridge2']
  if (id === 'codewhale') args.push('--entry', join(dir, 'mcpServers.bridge2', 'dsh-bridge.mjs'))
  const dry = run(...args, '--dry-run')
  assert.match(dry, /Would add/)
  assert.equal(read(path), original)
  assert.match(run(...args, '--write'), /Added/)
  const saved = read(path)
  assert.match(saved, /bridge2/)
  assert.equal(read(join(dir, readdirSync(dir).find(f => f.endsWith('.bak'))!)), original)
  if (id === 'codewhale') {
    const key = Object.keys(JSON.parse(original))[0]
    assert.deepEqual(Object.keys(JSON.parse(saved)), [key])
    assert.deepEqual(first(dry)[key].bridge2, JSON.parse(saved)[key].bridge2)
    assert.ok(first(dry)[key].bridge2.args[0].includes('mcpServers.bridge2'))
    assert.ok(dry.includes('delete ' + key + '.bridge2'))
  }
  if (id === 'grok-build') {
    assert.ok(saved.startsWith(original))
    assert.match(saved, /\[mcp_servers\.bridge2\.env\]\nDSH_HOME = "\/data"/)
    assert.doesNotMatch(saved, /codex|env = \{/i)
  }
  assert.match(run(...args, '--write'), /Already configured/)
  assert.throws(() => run(...args, '--profile', 'wrong', '--remove'), /same-name/)
  assert.equal(read(path), saved)
  assert.match(run(...args, '--remove'), /Removed/)
  assert.equal(read(path), original)
  assert.match(run(...args, '--remove'), /absent/)
})

fixture('legacy Junie removal requires the old ID and a complete match except the missing timeout', (dir, run) => {
  const path = join(dir, 'mcp.json')
  const config = ['--config', path, '--remembered']
  const old = first(init('--client', 'jetbrains', '--remembered'))
  const entry = old.mcpServers['dsh-bridge']
  delete entry.timeout
  assert.equal(entry.args.at(-1), 'jetbrains-ai')
  writeFileSync(path, JSON.stringify(old))
  const current = first(init('--client', 'junie', '--remembered')).mcpServers['dsh-bridge']
  assert.equal(current.args.at(-1), 'junie-cli')
  // How to move an old entry is only for those who still use the old name, or have such an entry.
  for (const [id, told] of [['junie', true], ['Junie', true], ['junie-cli', false], ['jetbrains-ai', false]] as const) {
    assert.equal(init('--client', id, '--remembered').includes('--profile jetbrains-ai'), told, id)
  }
  for (const lang of ['zh', 'en']) {
    assert.throws(() => run('--client', 'junie', ...config, '--write', '--lang', lang), /--client jetbrains-ai --remove.*--profile jetbrains-ai/)
  }
  for (const mode of ['--dry-run', '--write']) {
    assert.throws(() => run('--client', 'jetbrains-ai', ...config, mode), /same-name.*timeout.*--remove.*--write.*620000/)
  }
  assert.throws(() => run('--client', 'jetbrains-ai', ...config, '--write', '--lang', 'zh'), /缺少 timeout.*--remove.*--write.*620000/)
  assert.throws(() => run('--client', 'jetbrains-ai', ...config, '--profile', 'different', '--write'),
    /same-name entry does not exactly match/)
  assert.equal(read(path), JSON.stringify(old))
  assert.deepEqual(readdirSync(dir), ['mcp.json'])
  assert.match(run('--client', 'jetbrains-ai', ...config, '--remove'), /Removed/)
  run('--client', 'junie', ...config, '--profile', 'jetbrains-ai', '--write')
  assert.deepEqual(JSON.parse(read(path)).mcpServers['dsh-bridge'], { ...entry, timeout: 620_000 })
  for (const extra of [{ timeout: 1 }, { enabled: true }]) {
    writeFileSync(path, JSON.stringify({ mcpServers: { 'dsh-bridge': { ...entry, ...extra } } }))
    assert.throws(() => run('--client', 'jetbrains-ai', ...config, '--remove'), /same-name/)
  }
})

fixture('a Junie CLI conflict explains how to remove a remembered entry with its original options', (dir, run) => {
  const path = join(dir, 'mcp.json')
  const base = ['--client', 'junie-cli', '--config', path]
  run(...base, '--remembered', '--write')
  const original = read(path)
  for (const lang of ['en', 'zh']) {
    assert.throws(() => run(...base, '--remove', '--lang', lang), /--client junie-cli --remove.*--remembered/)
  }
  assert.equal(read(path), original)
  assert.match(run(...base, '--remembered', '--remove'), /Removed/)
})

fixture('MiMo resolves both standard names in the selected folder without creating a second file', (dir, run) => {
  for (const existing of ['none', 'mimocode.json', 'mimocode.jsonc', 'both']) {
    const folder = join(dir, existing)
    mkdirSync(folder)
    const json = join(folder, 'mimocode.json'), jsonc = json + 'c'
    const original = '{"provider":{"keep":{}}}\n'
    for (const name of ['mimocode.json', 'mimocode.jsonc']) {
      if (existing === name || existing === 'both') writeFileSync(join(folder, name), original)
    }
    const init = (path: string, ...args: string[]) => run('--client', 'mimo-code', '--config', path, ...args)
    if (existing === 'both') {
      for (const path of [json, jsonc]) for (const mode of ['--dry-run', '--write', '--remove']) {
        assert.throws(() => init(path, mode), /Both mimocode\.json and mimocode\.jsonc/)
        assert.throws(() => init(path, mode, '--lang', 'zh'), /同时存在 mimocode\.json 和 mimocode\.jsonc/)
        assert.equal(read(path), original)
      }
      assert.deepEqual(readdirSync(folder).sort(), ['mimocode.json', 'mimocode.jsonc'])
      continue
    }
    const target = existing === 'mimocode.json' ? json : jsonc
    const other = target === json ? jsonc : json
    assert.ok(init(other, '--dry-run').endsWith(target))
    assert.equal(readdirSync(folder).length, existing === 'none' ? 0 : 1)
    assert.ok(init(other, '--write').includes(target))
    assert.ok(JSON.parse(read(target)).mcp['dsh-bridge'])
    assert.match(init(target, '--write'), /Already configured/)
    assert.match(init(other, '--remove'), /Removed/)
    // Removal owns the entry, not its enclosing map. The adjacent backup has the exact original.
    assert.deepEqual(JSON.parse(read(target)), existing === 'none' ? { mcp: {} } : { provider: { keep: {} }, mcp: {} })
    if (existing !== 'none') assert.ok(readdirSync(folder).some(name => name.endsWith('.bak') && read(join(folder, name)) === original))
    assert.deepEqual(readdirSync(folder).filter(name => !name.endsWith('.bak')), [target === json ? 'mimocode.json' : 'mimocode.jsonc'])
  }
})

fixture('ambiguous Codewhale, commented MiMo and reserved names leave no backup or change', (dir, run) => {
  for (const [id, file, original, reason] of [
    ['codewhale', 'mcp.json', '{"servers":{},"mcpServers":{}}', /servers.*mcpServers/],
    ['mimo-code', 'mimocode.jsonc', '{\n// keep this\n"mcp":{}\n}', /JSONC/],
  ] as const) {
    const path = join(dir, file)
    writeFileSync(path, original)
    for (const mode of ['--dry-run', '--write', '--remove']) {
      assert.throws(() => run('--client', id, '--config', path, mode), reason)
    }
    assert.equal(read(path), original)
  }
  for (const id of ['mimo-code', 'grok-build']) for (const name of ['__proto__', 'prototype', 'constructor']) {
    assert.throws(() => run('--client', id, '--name', name), /Smart Flash/)
  }
  assert.throws(() => run('--client', 'codewhale', '--name', 'codewhale-account'), /codewhale-account/)
  assert.deepEqual(readdirSync(dir).sort(), ['mcp.json', 'mimocode.jsonc'])
})

fixture('retired clients remain removable and are clearly marked in both lists', (dir, run) => {
  for (const id of ['iflow', 'roo-code']) {
    const args = ['--client', id, '--config', join(dir, id + '.json')]
    for (const lang of ['zh', 'en']) {
      const line = init('--list', '--lang', lang).split('\n').find(s => s.startsWith('  ' + id + ' '))!
      assert.match(line, lang === 'zh' ? /已停运/ : /discontinued/)
    }
    run(...args, '--write')
    assert.match(run(...args, '--remove'), /Removed/)
  }
})

fixture('doctor --clients reads project and user files, honors overrides and keeps their values private', (dir, run) => {
  const home = join(dir, 'home'), cwd = join(dir, 'project')
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot, USERPROFILE: home, HOME: home, APPDATA: join(dir, 'app'),
    TEMP: dir, TMP: dir, TMPDIR: dir, DSH_HOME: join(dir, 'dsh'),
  }
  const report = (lang = 'en') => {
    const doctor = fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url))
    const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', doctor, '--clients',
      '--client', 'junie,jetbrains,command-code,mimo-code,grok-build,codewhale,nanocoder', '--json', '--lang', lang],
    { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    assert.ifError(child.error)
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stderr, '')
    assert.doesNotMatch(child.stdout, /hb124-|private-value/)
    assert.equal(han.test(child.stdout), lang === 'zh')
    const data: ReturnType<typeof clientReport> = JSON.parse(child.stdout)
    assert.equal(data.clients.length, 7)
    return Object.fromEntries(data.clients.map(c => [c.id, c]))
  }
  const put = (id: string, path: string, source?: string) => {
    mkdirSync(dirname(path), { recursive: true })
    if (source) writeFileSync(path, source)
    run('--client', id, '--config', path, '--name', 'custom', '--write')
  }
  const junie = join(home, '.junie/mcp/mcp.json')
  put('junie', junie)
  put('mimo-code', join(cwd, '.mimocode/mimocode.json'))
  const grok = join(cwd, '.grok/config.toml')
  put('grok-build', grok)
  writeFileSync(grok, '[mcp_servers."my.bridge"]\ncommand = "node"\nargs = [\n  "/opt/dsh-bridge.mjs", # bridge\n  "--remembered",\n]\n')
  put('codewhale', join(home, '.codewhale/mcp.json'), '{"servers":{"other":{"command":"private-value"}}}')
  put('nanocoder', join(cwd, '.mcp.json'))
  for (const lang of ['en', 'zh']) {
    const result = report(lang)
    assert.deepEqual(result['grok-build'].unknownAt, [])
    assert.deepEqual(result['grok-build'].visibleAt, ['.grok/config.toml'])
    for (const id of ids) assert.equal(result[id].status, id === 'command-code' ? 'manual_only' : 'config_visible', id)
    assert.match(result['command-code'].advice.join(' '), /mcp list/)
    assert.deepEqual(result['junie-cli'].visibleAt, result['jetbrains-ai'].visibleAt)
    assert.deepEqual(result['junie-cli'].advice, [])
    assert.equal(result['jetbrains-ai'].advice.length, 1)
    assert.match(result['jetbrains-ai'].advice[0], lang === 'zh' ? /共用/ : /share the same/)
  }
  writeFileSync(grok, read(grok) + 'enabled = false\n')
  const disabled = report()['grok-build']
  assert.equal(disabled.status, 'config_visible')
  assert.match(disabled.advice.join(' '), /disabled Bridge entry/)
  env.MIMOCODE_HOME = join(home, 'm')
  env.MIMOCODE_CONFIG_DIR = join(home, 'more')
  env.GROK_HOME = join(home, 'g')
  env.CODEWHALE_MCP_CONFIG = join(home, 'whale.json')
  env.NANOCODER_CONFIG_DIR = join(home, 'n')
  put('mimo-code', join(env.MIMOCODE_HOME, 'config/mimocode.json'), '{}')
  const extra = join(env.MIMOCODE_CONFIG_DIR, 'mimocode.jsonc')
  put('mimo-code', extra)
  put('grok-build', join(env.GROK_HOME, 'config.toml'))
  put('codewhale', env.CODEWHALE_MCP_CONFIG)
  const nano = join(env.NANOCODER_CONFIG_DIR, '.mcp.json')
  put('nanocoder', nano)
  const custom = report()
  assert.deepEqual(custom['mimo-code'].visibleAt, [
    '$MIMOCODE_HOME/config/mimocode.json', '$MIMOCODE_CONFIG_DIR/mimocode.jsonc', '.mimocode/mimocode.jsonc',
  ])
  assert.deepEqual(custom['grok-build'].visibleAt, ['$GROK_HOME/config.toml', '.grok/config.toml'])
  assert.deepEqual(custom.codewhale.visibleAt, ['$CODEWHALE_MCP_CONFIG'])
  assert.deepEqual(custom.nanocoder.visibleAt, ['$NANOCODER_CONFIG_DIR/.mcp.json', '.mcp.json'])
  for (const path of [extra, nano, junie]) writeFileSync(path, read(path).replace('620000', '5000'))
  writeFileSync(env.CODEWHALE_MCP_CONFIG, '{"mcpServers":{},"servers":{}}')
  const short = report()
  for (const id of ['junie-cli', 'jetbrains-ai', 'mimo-code', 'nanocoder']) {
    assert.match(short[id].advice.join(' '), id === 'nanocoder' ? /toolTimeout: 620000/ : /timeout: 620000/)
  }
  assert.equal(short.codewhale.status, 'unknown')
  assert.match(short.codewhale.advice.join(' '), /servers.*mcpServers/)
  writeFileSync(join(cwd, '.mimocode/mimocode.json'), '{}')
  assert.match(report()['mimo-code'].advice.join(' '), /Both mimocode\.json and mimocode\.jsonc/)
})
