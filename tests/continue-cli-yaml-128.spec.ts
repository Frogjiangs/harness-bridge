import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateClientConfig, planClientInit } from '../src/client-config-gen.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import type { clientReport } from '../src/doctor-clients.ts'

const test: (name: string, body: () => void) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test

const defaults = {
  runtime: { command: '/opt/node', runAsNode: false }, entryPath: '/opt/dsh-bridge.mjs',
  windows: false, dshHome: '/data', customHome: false,
}
const langs = ['en', 'zh'] as const
const han = /\p{Script=Han}/u
const ide = '.continue/mcpServers/dsh-bridge.json'
const cli = '~/.continue/config.yaml'
const override = '$CONTINUE_GLOBAL_DIR/config.yaml'
const secret = 'PRIVATE_FICTITIOUS_128'
const json = JSON.stringify({ mcpServers: { 'dsh-bridge': { command: 'node', args: [defaults.entryPath] } } })
const base = 'name: Local\nversion: 1.0.0\nschema: v1\n'
const yaml = base + 'mcpServers:\n  - name: dsh-bridge\n    type: stdio\n    command: node\n    args: ["/opt/dsh-bridge.mjs"]\n'
const preview = (lang: string, ...args: string[]) => generateClientConfig(['--client', 'continue', '--lang', lang, ...args], defaults)

test('Continue keeps the original IDE JSON first and gives cn a standalone YAML document in both languages', () => {
  const expected = JSON.stringify({ mcpServers: { 'dsh-bridge': {
    command: '/opt/node', args: ['/opt/dsh-bridge.mjs'], env: { DSH_HOME: '/data' },
  } } }, null, 2)
  for (const lang of langs) {
    const list = generateClientConfig(['--list', '--lang', lang], defaults)
    const row = list.split('\n').find(line => line.startsWith('  continue | '))!
    assert.equal(han.test(list), lang === 'zh')
    assert.ok(row.includes('JSON mcpServers / YAML mcpServers (cn)'))
    const text = preview(lang)
    const [first, guide, standalone] = text.split('\n\n')
    assert.equal(first, expected)
    assert.equal(han.test(text), lang === 'zh')
    for (const token of ['IDE', ide, 'cn', cli, override]) {
      assert.ok(row.includes(token), token)
      assert.ok(guide.includes(token), token)
    }
    for (const token of ['VS Code', 'JetBrains', '--write', 'cn --mcp ./dsh-bridge.yaml', 'Smart Flash', '2.0.0', 'bridge_wait']) {
      assert.ok(guide.includes(token), token)
    }
    assert.match(guide, lang === 'en' ? /load.*twice/i : /重复加载/)
    assert.match(guide, lang === 'en' ? /do not create.*mcpServers.*default model/i : /不要.*新建.*mcpServers.*默认模型/)
    assert.match(guide, lang === 'en' ? /60 seconds.*55 seconds.*bridge_wait.*original job ID.*do not resubmit/i
      : /60 秒.*55 秒.*原任务号.*bridge_wait.*不要重发/)
    assert.match(standalone, /^name: .+\nversion: .+\nschema: v1\nmcpServers:\n  - name: dsh-bridge\n    type: stdio\n/)
    assert.ok(standalone.includes('    env:\n      DSH_HOME: "/data"'))
  }
})

test('YAML strings round-trip quotes, backslashes, scalar-like names, profile, workspace and Electron flags', () => {
  for (const windows of [false, true]) {
    const dir = windows ? "D:\\User's apps #1\\" : "/opt/it's \"a # b\"\\here/"
    const runtime = { command: dir + 'Host', runAsNode: true }
    const dshHome = dir + 'data'
    const entryPath = dir + 'dsh-bridge.mjs'
    const flags = ['--remembered', '--profile', 'team_01', '--workspace', dir + 'work dir']
    for (const lang of langs) {
      const [first, , standalone] = generateClientConfig(['--client', 'continue', '--lang', lang, '--name', 'true', ...flags],
        { runtime, entryPath, dshHome, windows, customHome: true }).split('\n\n')
      const args = [entryPath, ...flags]
      assert.deepEqual(JSON.parse(first).mcpServers.true, { command: runtime.command, args, env: { DSH_HOME: dshHome, ELECTRON_RUN_AS_NODE: '1' } })
      assert.ok(standalone)
      assert.deepEqual(standalone.slice(standalone.indexOf('mcpServers:')).split('\n'), [
        'mcpServers:', '  - name: "true"', '    type: stdio', '    command: ' + JSON.stringify(runtime.command),
        '    args:', ...args.map(arg => '      - ' + JSON.stringify(arg)), '    env:',
        '      DSH_HOME: ' + JSON.stringify(dshHome), '      ELECTRON_RUN_AS_NODE: "1"',
      ])
    }
  }
})

type Language = typeof langs[number]
type Report = ReturnType<typeof clientReport>
function fixture(title: string, body: (box: ReturnType<typeof boxFor>) => void) {
  test(title, () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'hb128cn-'))
    try { body(boxFor(root)) } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
  })
}

function boxFor(root: string) {
  const home = join(root, 'home'), cwd = join(root, 'project')
  mkdirSync(home)
  mkdirSync(cwd)
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, DSH_HOME: join(root, 'dsh'),
    TEMP: root, TMP: root, TMPDIR: root,
  }
  function put(file: string, data: string | Buffer) {
    const path = file.startsWith('~/') ? join(home, file.slice(2)) : join(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
    return path
  }
  function run(lang: Language, asJson: boolean) {
    const doctor = fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url))
    const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', doctor, '--clients',
      '--client', 'continue', '--lang', lang, ...(asJson ? ['--json'] : [])],
    { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.doesNotMatch(result.stdout, /hb128cn-|PRIVATE_FICTITIOUS_128|ANTHROPIC_API_KEY|unrelated-line/)
    assert.equal(han.test(result.stdout), lang === 'zh')
    return result.stdout
  }
  function report(lang: Language = 'en') {
    const result: Report = JSON.parse(run(lang, true))
    assert.deepEqual(result.clients.map(c => c.id), ['continue'])
    const [client] = result.clients
    // Every report says that Continue is no longer maintained. The tests below are about the rest.
    const notice = client.advice.findIndex(text => (lang === 'en' ? /no longer maintained.*2\.0\.0/ : /已停止维护.*2\.0\.0/).test(text))
    assert.notEqual(notice, -1)
    client.advice.splice(notice, 1)
    return client
  }
  return { put, env, report, text: (lang: Language) => run(lang, false) }
}

function healthy(client: Report['clients'][number], path = cli) {
  assert.equal(client.status, 'config_visible')
  assert.deepEqual(client.visibleAt, [path])
  assert.deepEqual(client.unknownAt, [])
  assert.deepEqual(client.advice, [])
}

fixture('cn reads only the global YAML and recognizes a copied preview without exposing model settings', ({ put, report, text }) => {
  put('.continue/config.yaml', yaml)
  assert.equal(report().status, 'not_configured')
  const standalone = preview('en', '--name', 'other', '--remembered').split('\n\n')[2]
  const source = standalone + '\nmodels:\n  - name: unrelated-line\n    apiKey: ' + secret + '\n'
  const file = put(cli, source)
  for (const lang of langs) healthy(report(lang))
  assert.ok(text('en').includes(cli))
  assert.equal(readFileSync(file, 'utf8'), source)
})

fixture('CONTINUE_GLOBAL_DIR overrides the home YAML, including when the override file is missing', ({ put, env, report }) => {
  put(cli, yaml)
  env.CONTINUE_GLOBAL_DIR = dirname(put('~/custom dir/config.yaml', 'mcpServers: []\n'))
  assert.equal(report().status, 'not_configured')
  put('~/custom dir/config.yaml', yaml)
  healthy(report(), override)
  env.CONTINUE_GLOBAL_DIR = join(env.CONTINUE_GLOBAL_DIR, 'missing')
  assert.equal(report().status, 'not_configured')
})

for (const file of [ide, '~/' + ide]) fixture('IDE only at ' + file + ' gives one specific cn hint', ({ put, report, text }) => {
  put(file, json)
  for (const lang of langs) {
    const client = report(lang)
    assert.equal(client.status, 'config_visible')
    assert.deepEqual(client.visibleAt, [file])
    assert.equal(client.advice.length, 1)
    const note = client.advice[0]
    assert.match(note, lang === 'en' ? /IDE.*cn.*does not read/i : /IDE.*cn.*不读取/)
    assert.ok(note.includes(cli) && note.includes('cn --mcp ./dsh-bridge.yaml'))
    assert.ok(text(lang).includes(note))
  }
})

fixture('IDE JSON and cn YAML together warn about loading twice, without recommending a second entry', ({ put, report }) => {
  put(ide, json)
  put(cli, yaml)
  for (const lang of langs) {
    const client = report(lang)
    assert.equal(client.status, 'config_visible')
    assert.deepEqual(client.visibleAt, [ide, cli])
    assert.equal(client.advice.length, 1)
    assert.match(client.advice[0], lang === 'en' ? /twice.*keep.*one/i : /重复加载.*只保留一处/)
  }
})

fixture('a mapping in config.yaml is unknown and gets the cn list fix with or without IDE evidence', ({ put, report }) => {
  for (const block of ['mcpServers:\n  dsh-bridge:\n    command: node', 'mcpServers: {dsh-bridge: {command: node}}', 'mcpServers: {}']) {
    put(cli, base + block)
    for (const lang of langs) {
      const client = report(lang)
      assert.equal(client.status, 'unknown')
      assert.deepEqual(client.visibleAt, [])
      assert.deepEqual(client.unknownAt, [cli])
      assert.match(client.advice.join(' '), lang === 'en' ? /cn.*mcpServers.*list.*- name:/i : /cn.*mcpServers.*列表.*- name:/)
    }
  }
  put(ide, json)
  const both = report()
  assert.equal(both.status, 'config_visible')
  assert.deepEqual(both.visibleAt, [ide])
  assert.deepEqual(both.unknownAt, [cli])
  assert.match(both.advice.join(' '), /list.*- name:/)
})

fixture('cn finds the middle or final server across YAML layouts, quoted keys, CRLF and comments', ({ put, report }) => {
  const sources = [
    [`'mcpServers': # ${secret}`, '    - name: first', '      command: other', '    - name: "dsh-bridge" # chosen',
      '      command: "node"', '      args: ["/opt/dsh-bridge.mjs"]', '      env:', '        ANTHROPIC_API_KEY: ' + secret,
      '    - name: third', '      command: other'].join('\n'),
    ['mcpServers:', '- name: first', '  command: other', '- # second', "  name: 'alias # 2'", '  command: node',
      '  args:', "    - 'D:\\user''s tools\\dsh-bridge.mjs' # entry", '    - --remembered'].join('\n'),
    'mcpServers: [{name: first, command: other}, {command: node, args: [\'/a # b/dsh-bridge.mjs\'], name: last}]',
    'mcpServers:\n  - {name: dsh-bridge, command: node, args: [dsh-bridge.mjs]}',
    'mcpServers:\n  - name: dsh-bridge\n    command: node\n  - uses: org/tool@1\n  - type: sse\n    url: https://example.org/mcp',
    'mcpServers: [\n  {uses: org/tool}, # sibling\n  {name: alias, command: node,\n    args: [D:\\Apps\\DSH-BRIDGE.MJS, --remembered]}\n]',
    'mcpServers:\n- name: alias\n  command: node\n  args:\n  - /opt/dsh-bridge.mjs\n  - --remembered\nmodels: []',
  ]
  for (const source of sources) {
    put(cli, '\ufeff' + (base + source).replaceAll('\n', '\r\n'))
    healthy(report())
  }
})

fixture('an enabled match wins over disabled entries at the exact 1 MiB limit', ({ put, report }) => {
  const disabled = yaml + '    enabled: false\n'
  put(cli, disabled)
  assert.match(report().advice.join(' '), /disabled Bridge entry/)
  const active = '  - name: extra\n    command: node\n    args: [dsh-bridge.mjs]\n    env: {NOTE: "& * !! #"}\n'
  put(cli, (disabled + active).padEnd(1024 * 1024))
  healthy(report())
})

fixture('names in comments, models, prompts, env and later arguments are never Bridge evidence', ({ put, report, text }) => {
  put(cli, base + [
    '# mcpServers: [{name: dsh-bridge}]', 'models:', '  - name: dsh-bridge', '    apiKey: ' + secret,
    'prompt: |', '  mcpServers:', '    - name: dsh-bridge', 'mcpServers:', '  - name: other',
    '    command: node', '    args: ["other.mjs", "dsh-bridge.mjs"]', '    env:', '      name: dsh-bridge',
    '      ANTHROPIC_API_KEY: ' + secret, '      note: unrelated-line',
  ].join('\n'))
  assert.equal(report().status, 'not_configured')
  assert.doesNotMatch(text('zh'), /配置可见/)
})

fixture('renamed IDE JSON is checked without disclosing its filename or content', ({ put, report }) => {
  put('.continue/mcpServers/' + secret + '.json', json)
  const client = report()
  assert.equal(client.status, 'config_visible')
  assert.deepEqual(client.visibleAt, ['.continue/mcpServers/*.json'])
  assert.match(client.advice.join(' '), /IDE.*cn.*does not read/i)
})

fixture('renamed JSON links are unknown and disclose only the IDE wildcard', ({ put, report }) => {
  const target = put('~/linked/server.json', json)
  const folder = dirname(put('.continue/mcpServers/ignored.txt', ''))
  const link = join(folder, secret + '.json')
  try { symlinkSync(target, link, 'file') } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    symlinkSync(dirname(target), link, 'junction')
  }
  const client = report()
  assert.equal(client.status, 'unknown')
  assert.deepEqual(client.unknownAt, ['.continue/mcpServers/*.json'])
  assert.deepEqual(client.visibleAt, [])
})

fixture('YAML parser debug options cannot print model keys or lines', ({ put, report, env }) => {
  put(cli, yaml + 'models: [{name: unrelated-line, apiKey: ' + secret + '}]\n')
  env.LOG_TOKENS = env.LOG_STREAM = '1'
  healthy(report())
})

fixture('unsupported YAML anywhere invalidates otherwise visible evidence without leaking keys', ({ put, report }) => {
  for (const suffix of [
    'models: &anchor []', 'models: [*missing]', 'models: !!seq []', '---\nother: true',
    '__proto__: {}', 'models: [{constructor: {}}]', '  - name: sibling\n    env:\n      "prototype": value',
    '  - {name: other, args: [--port, 5432]}', 'models: {name: a, name: b}', 'models: [a,,b]',
    'models: ' + '['.repeat(500) + ']'.repeat(500),
  ]) {
    put(cli, yaml + suffix + '\nANTHROPIC_API_KEY: ' + secret)
    const client = report()
    assert.equal(client.status, 'unknown', suffix)
    assert.deepEqual(client.visibleAt, [])
    assert.deepEqual(client.unknownAt, [cli])
  }
})

fixture('invalid YAML, invalid UTF-8, and oversized files fail closed without echoing private lines', ({ put, report }) => {
  for (const data of [
    yaml + 'apiKey: "' + secret, yaml + 'models: [', yaml + 'mcpServers: []', yaml + '  - broken',
    base + 'mcpServers: false', base + 'mcpServers:\n  - name: dsh-bridge\n    args: broken',
    Buffer.concat([Buffer.from(yaml + '# ' + secret), Buffer.from([0xff])]), yaml.padEnd(1024 * 1024 + 1),
  ]) {
    put(cli, data)
    const client = report()
    assert.equal(client.status, 'unknown')
    assert.deepEqual(client.visibleAt, [])
    assert.deepEqual(client.unknownAt, [cli])
    assert.doesNotMatch(client.advice.join(' '), /- name:/)
  }
})

fixture('Continue file actions still write and remove only the JSON snippet and refuse config.yaml', ({ put }) => {
  const path = put(ide, '{"mcpServers":{}}')
  const yml = put(cli, yaml + 'models: []\n')
  const plan = planClientInit(['--client', 'continue', '--config', path, '--write', '--lang', 'en'], defaults)
  assert.ok(typeof plan !== 'string')
  assert.throws(() => applyClientFile({ ...plan, path: yml }), /IDE.*\.json.*config\.yaml.*manually/)
  assert.match(applyClientFile(plan), /^Added/)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), JSON.parse(plan.preview.split('\n\n')[0]))
  assert.match(applyClientFile({ ...plan, mode: 'remove' }), /^Removed/)
  assert.equal(readFileSync(path, 'utf8'), '{"mcpServers":{}}')
  assert.equal(readFileSync(yml, 'utf8'), yaml + 'models: []\n')
})
