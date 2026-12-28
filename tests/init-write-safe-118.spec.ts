import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FILE_CLIENTS, generateClientConfig, planClientInit, type InitDefaults } from '../src/client-config-gen.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import { editSettings } from '../src/client-config-edit.ts'

const test: (name: string, body: () => void) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test

function fixture(body: (dir: string, run: (...args: string[]) => string) => void) {
  const base = realpathSync(tmpdir())
  const dir = mkdtempSync(join(base, 'hb-init-118-'))
  const defaults: InitDefaults = {
    runtime: { command: process.execPath, runAsNode: false }, windows: process.platform === 'win32',
    entryPath: join(dir, '工具 #1', 'dsh-bridge.mjs'), dshHome: join(dir, 'data'), customHome: true, language: 'en',
  }
  try {
    body(dir, (...args) => {
      const plan = planClientInit(args, defaults)
      return typeof plan === 'string' ? plan : applyClientFile(plan)
    })
  } finally {
    assert.equal(dirname(realpathSync(dir)), base)
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

const backups = (dir: string) => readdirSync(dir).filter(x => x.endsWith('.bak'))
const read = (path: string) => readFileSync(path, 'utf8')

function enrollment(lang: string) {
  return lang === 'zh'
    ? /T3 在桌面面板.*记住本机.*--remembered --profile <name>.*owner-device\.mjs remember --profile <name>.*自动连回.*不共用 T3 授权.*未登记.*手动配对/
    : /T3.*Remember this device.*desktop panel.*--remembered --profile <name>.*owner-device\.mjs remember --profile <name>.*reconnect automatically.*never share T3 authorization.*Unregistered profiles fall back to manual pairing/i
}

test('explicit action, client and local path only. Legacy and bilingual previews remain read-only', () => fixture((dir, run) => {
  const path = join(dir, 'mcp.json')
  const cli = ['--client', 'cursor']
  const file = [...cli, '--config', path]
  assert.equal(run(...cli), run(...cli, '--dry-run'))
  assert.equal(run(...file), run(...file, '--dry-run'))
  assert.match(run(...file), /Would add/)
  assert.match(run(...file, '--remove'), /absent/)
  for (const lang of ['zh', 'en']) {
    const help = run('--help', '--lang', lang)
    for (const opt of ['--dry-run', '--write', '--remove', '--config']) assert.ok(help.includes(opt))
    assert.match(help, lang === 'zh' ? /经由桥派给 DSH 的任务只用订阅额度，不扣官方余额/ : /through the bridge use subscription quota only; official balance is not billed/)
    assert.match(help, enrollment(lang))
    assert.equal(/\p{Script=Han}/u.test(help), lang === 'zh')
  }
  for (const args of [
    [...cli, '--write'], [...cli, '--remove'], ['--config', path, '--write'],
    [...cli, '--config', 'relative.json', '--write'], [...file, '--config', path, '--write'],
    [...file, '--entry', join(dir, 'someone-else.mjs'), '--remove'],
    [...file, '--write', '--remove'], [...file, '--dry-run', '--remove'], [...file, '--dry-run', '--write'],
    [...file, '--write', '--write'], [...file, '--write=false'], [...file, '--list', '--write'],
    ['--client', 'hermes', '--config', path, '--write'],
    ...['generic', 'goose', 'claude', 'zed', 'picoclaw'].map(id => ['--client', id, '--config', path, '--write']),
  ]) assert.throws(() => run(...args))
  assert.deepEqual(readdirSync(dir), [])
}))

test('strict JSON splices only the named member and backs up exact prior bytes on each real change', () => fixture((dir, run) => {
  const path = join(dir, '原文件.json')
  const file = ['--client', 'cursor', '--config', path, '--name', 'mine', '--remembered', '--workspace', dir]
  const original = '\uFEFF{\r\n  "id" : 9007199254740993123, "mcpServers":{"a":{"args":["}{","a\\u0062"],"private":"fixture-only"}}\r\n}\r\n'
  writeFileSync(path, original)
  assert.doesNotMatch(run(...file), /fixture-only/)
  assert.equal(read(path), original)
  assert.deepEqual(backups(dir), [])
  const saved = run(...file, '--write')
  const withBridge = read(path)
  assert.doesNotMatch(saved, /fixture-only/)
  assert.match(withBridge, /9007199254740993123/)
  assert.ok(withBridge.includes('a\\u0062'))
  assert.doesNotMatch(withBridge, /(?<!\r)\n/)
  assert.equal(JSON.parse(withBridge.slice(1)).mcpServers.mine.args.at(-1), dir)
  const [first] = backups(dir)
  assert.ok(saved.includes(first))
  assert.equal(read(join(dir, first)), original)
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, first)).mode & 0o077, 0)
  assert.match(run(...file, '--write'), /Already configured/)
  assert.throws(() => run(...file, '--profile', 'different', '--remove'), /same-name/)
  assert.equal(backups(dir).length, 1)
  assert.equal(read(path), withBridge)
  run(...file, '--remove')
  assert.equal(read(path), original)
  assert.match(run(...file, '--remove'), /absent/)
  assert.equal(backups(dir).length, 2)
  assert.equal(read(join(dir, backups(dir).find(x => x !== first)!)), withBridge)
  assert.ok(!readdirSync(dir).some(x => x.endsWith('.tmp')))
}))

test('writable client IDs round-trip their real templates with no access from the template API', () => fixture((dir, run) => {
  const defaults = {
    runtime: { command: process.execPath, runAsNode: false }, windows: process.platform === 'win32',
    entryPath: join(dir, 'dsh-bridge.mjs'), dshHome: dir, customHome: true,
  }
  assert.ok(run('--help').includes(FILE_CLIENTS.join(', ')))
  assert.ok(FILE_CLIENTS.includes('t3') && FILE_CLIENTS.includes('vscode-copilot') && FILE_CLIENTS.includes('codex'))
  for (const id of FILE_CLIENTS) {
    const args = ['--client', id, '--config', join(dir, 'x.json'), '--write', '--remembered']
    if (id === 'claude-code') args.push('--project')
    const plan = planClientInit(args, defaults)
    assert.ok(typeof plan !== 'string')
    const created = editSettings(plan, '')
    const plain = generateClientConfig(args, defaults)
    assert.equal(plain, plan.preview)
    assert.equal(editSettings(plan, created), created, id)
    const removed = editSettings({ ...plan, mode: 'remove' }, created)
    assert.ok(!removed.includes('dsh-bridge'), id)
    if (!['hermes', 'codex', 'grok-build', 'zeroclaw'].includes(id)) {
      assert.deepEqual(JSON.parse(created), JSON.parse(plain.split('\n\n')[0]))
    }
  }
  assert.deepEqual(readdirSync(dir), [])
}))

for (const [client, ext, before, marker] of [
  ['hermes-agent', 'yaml', '# header\nmodel: "a # b"\nmcp_servers: # keep\n  other:\n    command: task\n    args: ["arg"]\n# heading\nmemory: true\n', '  "yes":'],
  ['hermes', 'yml', 'model: test\nmcp_servers: {} # empty\n', '  "yes":'],
  ['赫尔墨斯', 'yaml', '# keep\nmodel: gpt\n', '  "yes":'],
  ['codex-cli', 'toml', '# header\nmodel = "a # b"\n[projects."a.b"]\ntrust_level = "trusted"\n[mcp_servers.other]\ncommand = "task" # keep\n', '[mcp_servers.true]'],
  ['zeroclaw', 'toml', "[mcp] # keep\nenabled = true\n[[mcp.servers]]\nname = 'other'\ncommand = 'task'\n# keep\n[other]\nx = 1", 'name = "true"'],
  ['zeroclaw', 'toml', '# no MCP yet\n[other]\nx = 1\n', 'name = "true"'],
]) test(client + ' preserves comments, quoted values, siblings, CRLF and original MCP state ' + before.length, () => fixture((dir, run) => {
  const path = join(dir, 'config.' + ext)
  const name = marker.includes('yes') ? 'yes' : 'true'
  const args = ['--client', client, '--config', path, '--name', name, '--remembered']
  const source = before.replaceAll('\n', '\r\n')
  writeFileSync(path, source)
  run(...args, '--write')
  const saved = read(path)
  assert.ok(saved.includes(marker))
  assert.doesNotMatch(saved, /(?<!\r)\n/)
  assert.match(run(...args, '--write'), /Already configured/)
  assert.equal(backups(dir).length, 1)
  const edited = saved.replace('dsh-bridge.mjs', 'different.mjs')
  writeFileSync(path, edited)
  for (const action of ['--write', '--remove']) assert.throws(() => run(...args, action), /same-name/)
  assert.equal(read(path), edited)
  writeFileSync(path, saved)
  run(...args, '--remove')
  assert.equal(read(path), source)
  run(...args, '--remove')
  assert.equal(backups(dir).length, 2)
}))

test('Hermes installer toolsets round-trip byte for byte without accepting arbitrary YAML', () => {
  const plan = planClientInit(['--client', 'hermes', '--config', '/fixture/config.yaml', '--write'], {
    runtime: { command: '/bin/node', runAsNode: false }, windows: false,
    entryPath: '/fixture/dsh-bridge.mjs', dshHome: '/fixture/data', customHome: true,
  })
  assert.ok(typeof plan !== 'string')
  // Active platform_toolsets from NousResearch/hermes-agent v1.1.1 cli-config.yaml.example.
  const toolsets = [
    'platform_toolsets:', '  cli: [hermes-cli]', '  telegram: [hermes-telegram]',
    '  discord: [hermes-discord]', '  whatsapp: [hermes-whatsapp]', '  slack: [hermes-slack]',
    '  signal: [hermes-signal]', '  # keep this comment',
  ].join('\n')
  for (const source of [
    toolsets + '\n',
    '\uFEFF' + (toolsets + '\n  custom: [web, terminal, file, todo]  # keep\n' +
      'title: 我的助手\nprovider: ${PROVIDER_NAME}\nmcp_servers: {}  # keep').replaceAll('\n', '\r\n'),
  ]) {
    const saved = editSettings(plan, source)
    assert.match(saved, /  dsh-bridge:/)
    assert.equal(editSettings(plan, saved), saved)
    assert.deepEqual(Buffer.from(editSettings({ ...plan, mode: 'remove' }, saved)), Buffer.from(source))
  }
  for (const bad of ['[a, *alias]', '[&a b]', '[!tag value]', '[key: value]', '[a, {b: c}]',
    '[a,,b]', '[[hermes-cli]]', '[hermes-cli', '[a,\n  b]', '${A:-{b}}', '中文: 值']) {
    assert.throws(() => editSettings(plan, 'cli: ' + bad + '\n'), bad)
  }
})

test('ZeroClaw keeps bundle grants separate from adding a server, including on repeat writes', () => fixture((dir, run) => {
  const path = join(dir, 'config.toml')
  const args = ['--client', 'zeroclaw', '--name', 'local-test', '--config', path]
  const original = '[agents.writer]\nmcp_bundles = [\n  "files", # keep\n]\n' +
    '[mcp_bundles.files]\nservers = [\n  "other"\n]\n[mcp]\nenabled = true\n'
  writeFileSync(path, original)
  for (const lang of ['en', 'zh']) {
    for (const action of ['--dry-run', '--write']) {
      const result = run(...args, '--lang', lang, action)
      assert.match(result, /mcp_bundles/)
      assert.match(result, /local-test/)
      assert.match(result, lang === 'en' ? /agent/i : /助手/)
      if (lang === 'en' && action === '--dry-run') assert.equal(read(path), original)
    }
  }
  assert.ok(read(path).startsWith(original))
  assert.equal(read(path).match(/mcp_bundles/g)?.length, 2)
  assert.equal(backups(dir).length, 1)
  assert.doesNotMatch(run(...args, '--remove'), /grant access|授权给/i)
  assert.equal(read(path), original)
  const unconfirmed = original.replace('enabled = true\n', '')
  writeFileSync(path, unconfirmed)
  assert.throws(() => run(...args, '--write'), /enabled = true/)
  assert.equal(read(path), unconfirmed)
}))

test('Codex keeps tool approvals and directs removal to the correct local config', () => fixture((dir, run) => {
  const path = join(dir, 'custom.toml')
  const cli = ['--client', 'codex', '--name', 'my-local']
  const args = [...cli, '--config', path]
  run(...args, '--write')
  const generated = read(path)
  assert.match(generated, /\[mcp_servers\.my-local\.env\]\nDSH_HOME = /)
  assert.doesNotMatch(generated, /^env = \{/m)
  const approved = generated + '\n[mcp_servers.my-local.tools.bridge_wait]\napproval_mode = "approve" # private-value\n'
  writeFileSync(path, approved)
  assert.match(run(...args, '--write'), /Already configured/)
  assert.match(run(...args, '--dry-run'), /Already configured/)
  for (const lang of ['en', 'zh']) {
    const check = (message: string, name: string) => {
      assert.ok(message.includes('codex mcp remove ' + name), message)
      assert.match(message, /\$CODEX_HOME\/config\.toml/)
      assert.match(message, /\.tools/)
      assert.match(message, lang === 'en' ? /manually/ : /手工/)
      assert.doesNotMatch(message, /private-value/)
    }
    check(run(...cli, '--lang', lang), 'my-local')
    assert.throws(() => run(...args, '--lang', lang, '--remove'), (error: Error) => {
      check(error.message, lang === 'en' ? '<original-name>' : '<原名称>')
      assert.doesNotMatch(error.message, /my-local/)
      return true
    })
  }
  assert.equal(read(path), approved)
  assert.deepEqual(backups(dir), [])
  const other = approved.replace('dsh-bridge.mjs', 'unrelated.mjs')
  writeFileSync(path, other)
  for (const action of ['--write', '--remove']) assert.throws(() => run(...args, action), /same-name/)
  assert.equal(read(path), other)
  const orphan = '[mcp_servers.my-local.tools.bridge_wait]\napproval_mode = "approve"\n'
  writeFileSync(path, orphan)
  assert.throws(() => run(...args, '--write'))
  assert.equal(read(path), orphan)
}))

test('switching from manual pairing needs removal with the original options before --write --remembered', () => fixture((dir, run) => {
  for (const client of ['codex', 'cursor', 'hermes', 'zeroclaw', 'vscode', 'claude-code']) {
    const ext = client === 'hermes' ? 'yaml' : ['codex', 'zeroclaw'].includes(client) ? 'toml' : 'json'
    const path = join(dir, client + '.' + ext)
    const args = ['--client', client, '--name', 'local-test', '--config', path]
    if (client === 'claude-code') args.push('--project')
    run(...args, '--write')
    const manual = read(path)
    for (const lang of ['en', 'zh']) {
      const guide = lang === 'en' ? /original options.*--remove.*--write --remembered/ : /原参数.*--remove.*--write --remembered/
      const help = run('--help', '--lang', lang)
      assert.match(help, guide)
      assert.match(help, enrollment(lang))
      assert.throws(() => run(...args, '--write', '--remembered', '--lang', lang), (error: Error) => {
        assert.match(error.message, guide)
        assert.match(error.message, enrollment(lang))
        assert.equal(/\p{Script=Han}/u.test(error.message), lang === 'zh')
        return true
      })
    }
    assert.equal(read(path), manual)
    run(...args, '--remove')
    run(...args, '--write', '--remembered')
    assert.match(read(path), /--remembered/)
    run(...args, '--remembered', '--remove')
    assert.doesNotMatch(read(path), /local-test/)
  }
}))

test('OpenCode keeps the file layout, preview, exact match and original bytes together', () => fixture((dir, run) => {
  const path = join(dir, 'opencode.json')
  const args = ['--client', 'opencode', '--name', 'mine', '--remembered', '--config', path]
  const other = '"other":{"type":"remote","url":"https://example.org/mcp"}'
  for (const nested of [false, true]) {
    const mcp = nested ? other + ',"servers":{"local":{"type":"local","command":["keep"]}}' : other
    const source = '\uFEFF{\r\n  "id":9007199254740993123,"mcp":{' + mcp + '}\r\n}\r\n'
    writeFileSync(path, source)
    const preview = JSON.parse(run(...args, '--dry-run').split('\n\n')[0]).mcp
    assert.equal(Object.hasOwn(preview, 'servers'), nested)
    const entry = nested ? preview.servers.mine : preview.mine
    assert.deepEqual(entry.timeout, nested ? { execution: 620_000 } : 620_000)
    run(...args, '--write')
    const saved = read(path)
    const map = JSON.parse(saved.slice(1)).mcp
    assert.deepEqual(nested ? map.servers.mine : map.mine, entry)
    assert.equal(nested ? map.mine : map.servers, undefined)
    assert.match(run(...args, '--write'), /Already configured/)
    assert.equal(read(path), saved)
    const changed = saved.replace('620000', '619999')
    writeFileSync(path, changed)
    for (const action of ['--write', '--remove']) assert.throws(() => run(...args, action), /does not exactly match/)
    assert.equal(read(path), changed)
    writeFileSync(path, saved)
    run(...args, '--remove')
    assert.equal(read(path), source)
  }
}))

test('OpenCode does not shadow a flat entry when another server later uses V2', () => fixture((dir, run) => {
  const path = join(dir, 'opencode.json')
  const args = ['--client', 'opencode', '--config', path]
  run(...args, '--write')
  const config = JSON.parse(read(path))
  config.mcp.servers = { other: { type: 'local', command: ['keep'] } }
  writeFileSync(path, JSON.stringify(config))
  assert.match(run(...args, '--write'), /Already configured/)
  run(...args, '--remove')
  assert.deepEqual(JSON.parse(read(path)), { mcp: { servers: config.mcp.servers } })
}))

test('unsafe forms and foreign entries fail without echoing private data or creating backups', () => fixture((dir, run) => {
  const invalid: [string, string, string | Buffer][] = [
    ['cursor', 'json', '{"mcpServers":{"dsh-bridge":{"command":"private-value"}}}'],
    ['cursor', 'json', '{"mcpServers":{},"mcp\\u0053ervers":{"x":"private-value"}}'],
    ['cursor', 'json', '{"mcpServers":[]}'], ['cursor', 'json', '[]'], ['cursor', 'json', '{'],
    ['cursor', 'jsonc', '{// private-value\n"mcpServers":{}}'], ['cursor', 'json', Buffer.from([255, 254])],
    ['opencode', 'json', '{"mcp":{"v1":{"command":["x"]}}}'],
    ['opencode', 'json', '{"mcp":{"servers":{"type":"local","command":["x"]}}}'],
    ['hermes', 'yaml', 'mcp_servers:\n  "dsh-bridge":\n    command: private-value\n'],
    ['hermes', 'yaml', 'mcp_servers: &servers\n  one: {}\n'], ['hermes', 'yaml', 'memo: |\n  mcp_servers:\n'],
    ['hermes', 'yaml', 'mcp_servers: {}\nmcp_servers: {}\n'], ['hermes', 'yaml', '---\na: 1\n---\nb: 2'],
    ['codex', 'toml', '[ "mcp_servers" . "dsh-bridge" ]\ncommand = "private-value"\n'],
    ['codex', 'toml', 'mcp_servers.dsh-bridge.command = "private-value"'],
    ['codex', 'toml', '[mcp_servers.dsh-bridge.env]\nX = "private-value"'],
    ['codex', 'toml', 'note = """\n[mcp_servers.dsh-bridge]\n"""\n'],
    ['zeroclaw', 'toml', '[mcp]\nenabled = true\n[[mcp.servers]]\nname = "dsh-bridge"\ncommand = "private-value"'],
    ['zeroclaw', 'toml', '[mcp]\nenabled = true\nservers = []'],
    ['zeroclaw', 'toml', 'channels = [\n  "a"\n  "b",\n]\n'],
    ['zeroclaw', 'toml', 'channels = [\n  "a",\n[mcp]\nenabled = true\n'],
  ]
  for (const [id, ext, input] of invalid) {
    const path = join(dir, 'config.' + ext)
    writeFileSync(path, input)
    for (const action of ['--write', '--remove']) {
      assert.throws(() => run('--client', id, '--config', path, action), (error: Error) => {
        assert.match(error.message, /manually/)
        assert.doesNotMatch(error.message, /private-value/)
        return true
      }, id + ' ' + input)
      assert.deepEqual(readFileSync(path), typeof input === 'string' ? Buffer.from(input) : input)
    }
  }
  const disabled = join(dir, 'disabled.toml')
  writeFileSync(disabled, '[mcp]\nenabled = false\n')
  assert.throws(() => run('--client', 'zeroclaw', '--config', disabled, '--write'), /enable MCP/)
  assert.equal(read(disabled), '[mcp]\nenabled = false\n')
  assert.deepEqual(backups(dir), [])
}))

test('remove preserves later additions and refuses extra settings inside the bridge entry', () => fixture((dir, run) => {
  const file = join(dir, 'mcp.json')
  const args = ['--client', 'cursor', '--config', file]
  run(...args, '--write')
  const data = JSON.parse(read(file))
  data.mcpServers.later = { command: 'local', args: ['x'] }
  data.mcpServers['dsh-bridge'].custom = true
  const modified = JSON.stringify(data)
  writeFileSync(file, modified)
  assert.throws(() => run(...args, '--remove'), /same-name/)
  assert.equal(read(file), modified)
  delete data.mcpServers['dsh-bridge'].custom
  writeFileSync(file, JSON.stringify(data))
  run(...args, '--remove')
  assert.deepEqual(JSON.parse(read(file)), { mcpServers: { later: data.mcpServers.later } })
  for (const [client, ext, sibling] of [
    ['hermes', 'yaml', '  later:\n    command: task # preserve\n'],
    ['codex', 'toml', '[mcp_servers.later]\ncommand = "task" # preserve\n'],
    ['zeroclaw', 'toml', '[[mcp.servers]]\nname = "later"\ncommand = "task" # preserve\n'],
  ]) {
    const path = join(dir, client + '.' + ext)
    const cli = ['--client', client, '--config', path]
    run(...cli, '--write')
    writeFileSync(path, read(path) + sibling)
    run(...cli, '--remove')
    assert.ok(read(path).endsWith(sibling))
    assert.doesNotMatch(read(path), /dsh-bridge\.mjs/)
    if (client === 'zeroclaw') assert.match(read(path), /enabled = true/)
    if (client === 'hermes') assert.match(read(path), /^mcp_servers:/)
  }
}))

test('refuses redirected files or folders and keeps a prior staging file intact', () => fixture((dir, run) => {
  const original = join(dir, 'config.json')
  const file = join(dir, 'linked.json')
  const sub = join(dir, 'sub')
  const alias = join(dir, 'alias')
  writeFileSync(original, '{}')
  linkSync(original, file)
  mkdirSync(sub)
  symlinkSync(sub, alias, 'junction')
  const stage = join(sub, 'mcp.json.dsh-bridge.tmp')
  writeFileSync(stage, 'busy')
  for (const path of [file, join(alias, 'new.json'), join(sub, 'mcp.json')]) {
    assert.throws(() => run('--client', 'cursor', '--config', path, '--write'))
  }
  assert.equal(read(original), '{}')
  assert.equal(read(stage), 'busy')
  assert.equal(readdirSync(sub).length, 1)
  assert.deepEqual(backups(dir), [])
}))

test('source CLI routes init before serving MCP, rejects conflicts on stderr and never auto-selects HOME', () => fixture((dir) => {
  const path = join(dir, 'mcp.json')
  const entry = fileURLToPath(new URL('../src/subscription-cli.ts', import.meta.url))
  const run = (...args: string[]) => spawnSync(process.execPath, [
    '--experimental-transform-types', '--disable-warning=ExperimentalWarning', entry, 'init', '--client', 'vscode', '--config', path, ...args,
  ], {
    cwd: dir, timeout: 10000, windowsHide: true, encoding: 'utf8',
    env: { HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, DSH_HOME: dir, HB_LANG: 'en' },
  })
  const result = run('--write')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Added/)
  assert.equal(JSON.parse(read(path)).servers['dsh-bridge'].args[0], entry)
  assert.deepEqual(readdirSync(dir), ['mcp.json'])
  writeFileSync(path, '{"servers":{"dsh-bridge":{"command":"private-value"}}}')
  const conflict = run('--remove', '--lang', 'zh')
  assert.equal(conflict.status, 2)
  assert.equal(conflict.stdout, '')
  assert.match(conflict.stderr, /同名.*手工/)
  assert.doesNotMatch(conflict.stderr, /private-value/)
  assert.deepEqual(readdirSync(dir), ['mcp.json'])
}))
