import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, it } from 'vitest'
import { unknownClient } from '../src/cli-display.ts'
import { planClientInit } from '../src/client-config-gen.ts'
import { suggestClients } from '../src/client-search.ts'
import { clientLocations } from '../src/client-locations.ts'

const root = mkdtempSync(join(realpathSync(tmpdir()), 'hb138-'))
const home = join(root, 'PrivateUser'), cwd = join(root, 'project'), out = join(root, 'My Tools')
const entry = join(out, 'dsh-bridge.mjs'), doctor = join(out, 'doctor.mjs')
const secret = 'SYNTHETIC_PRIVATE_VALUE'
const env = {
  SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, APPDATA: join(home, 'app'),
  LOCALAPPDATA: join(home, 'local'), DSH_HOME: join(home, '.dsh'), XDG_CONFIG_HOME: join(home, '.config'),
  TEMP: root, TMP: root, TMPDIR: root,
}
let warning: string
beforeAll(() => {
  mkdirSync(home)
  mkdirSync(cwd)
  const build = fileURLToPath(new URL('../scripts/build-connector.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [build, '--out', out], { cwd, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, result.stderr)
  warning = result.stderr
}, 60_000)
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))

function run(args: string[], code = 0, old = false, options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  const inject = old ? ['--import', 'data:text/javascript,Object.defineProperty(process.versions,"node",{value:"20.11.0"})'] : []
  const result = spawnSync(process.execPath, [...inject, ...args], { env, cwd, ...options, encoding: 'utf8', windowsHide: true, timeout: 10_000 })
  assert.ifError(result.error)
  assert.equal(result.status, code, result.stderr || result.stdout)
  const text = (result.stdout + result.stderr).trimEnd()
  assert.ok(!text.includes(secret) && !text.includes('a7B'.repeat(4)))
  if (code || args[0] === doctor) assert.ok(!text.includes('PrivateUser') && !text.includes(root))
  return text
}

it('F02 explicitly declines all three optional install scripts', () => {
  const yaml = readFileSync(new URL('../pnpm-workspace.yaml', import.meta.url), 'utf8')
  for (const name of ['esbuild', 'koffi', 'protobufjs']) assert.ok(yaml.includes('  ' + name + ': false\n'))
})

it('F14 explains development builds in both languages with the version identifier', () => {
  assert.match(warning, /DEV_VERSION.*开发.*development/i)
})

it('F14 current Zed has a string command, older versions a nested command', () => {
  for (const lang of ['en', 'zh']) {
    const [now, , old] = run([entry, 'init', '--client', 'zed', '--lang', lang]).split('\n\n')
    const server = (s: string) => JSON.parse(s).context_servers['dsh-bridge']
    assert.equal(server(now).command, process.execPath)
    assert.equal(server(old).command.path, process.execPath)
  }
})

it('F08 below Node 24 still has help, version, list and an explicit runtime', () => {
  assert.match(run([entry, '--version'], 0, true), /0\.0\.0-dev/)
  for (const args of [['--help'], ['init', '--help'], ['init', '--list']]) {
    assert.match(run([entry, ...args], 0, true), /--client|55/)
  }
  assert.match(run([entry, 'init', '--client', 'cursor', '--node=' + process.execPath], 0, true), /mcpServers/)
})

for (const lang of ['en', 'zh']) {
  const en = lang === 'en'
  const init = (client: string, ...args: string[]) => run([entry, 'init', '--client', client, '--lang', lang, ...args], 2)
  const report = (...args: string[]) => run([doctor, '--clients', '--lang', lang, ...args])

  it('F08 refuses an old implicit runtime before writing · ' + lang, () => {
    const file = join(cwd, 'old-node.json')
    const msg = run([entry, 'init', '--client', 'cursor', '--lang', lang, '--config', file, '--write'], 2, true)
    assert.ok(msg.includes(run([doctor, '--clients', '--lang', lang], 1, true)))
    assert.match(msg, /20\.11\.0.*Node 24.*DSH.*primary-runtime/)
    assert.ok(!existsSync(file))
  })

  it('F03 identifies a missing directory without creating or exposing it · ' + lang, () => {
    const folder = join(home, '.cursor-missing')
    for (const action of ['--write', '--dry-run']) {
      const msg = init('cursor', '--config', join(folder, 'mcp.json'), action)
      assert.match(msg, /--config.*mkdir "<[^>]+>"/s)
      assert.doesNotMatch(msg, /cursor-missing|<HOME>|~\//)
      assert.doesNotMatch(msg, /权限|permission|temporary/i)
    }
    assert.ok(!existsSync(folder))
  })

  it('F05 diagnoses only valid JSONC extensions and preserves every byte · ' + lang, () => {
    const file = join(home, lang + '.jsonc')
    for (const [body, jsonc] of [
      ['\uFEFF{ /* ' + secret + ' */ "mcp":{} }', true], ['{"mcp":{},}', true],
      ['{// ' + secret + '\r\n"mcp":{},\r\n}', true], ['{"mcp":, /* oops */}', false],
      ['{"url":"https://test/","x":}', false], ['{"x":"/* */","x":2}', false],
    ] as const) {
      writeFileSync(file, body)
      for (const action of ['--dry-run', '--write', '--remove']) {
        const msg = init('opencode', '--config', file, action)
        if (jsonc) {
          assert.match(msg, en ? /comments.*trailing comma.*(lose|discard|remove).*manually/i : /注释.*尾逗号.*丢.*手工/)
          assert.ok(msg.includes('--config'))
        } else {
          assert.match(msg, en ? /syntax/ : /格式|语法/)
          assert.doesNotMatch(msg, /comments|trailing comma|注释|尾逗号/)
        }
        assert.deepEqual(readFileSync(file), Buffer.from(body))
      }
    }
    assert.ok(!readdirSync(home).some(name => name.endsWith('.bak') || name.endsWith('.tmp')))
  })

  it('F09 explains file mode and which config to edit · ' + lang, () => {
    const claude = init('claude-code', '--config', join(cwd, '.mcp.json'), '--write')
    for (const word of ['--project', '--config', '--write', '.mcp.json']) assert.ok(claude.includes(word))
    for (const path of [join(home, 'config.yaml'), 'config.yml']) {
      const yaml = init('continue', '--config', path, '--dry-run')
      for (const word of ['.json', 'config.yaml', 'IDE', en ? 'manually' : '手工']) assert.ok(yaml.includes(word))
    }
    assert.ok(init('claude-code', '--config', join(cwd, '.mcp.json'), '--remove').includes('--remove'))
  })

  it('F11 suggests IDs without echoing misspellings in init or doctor · ' + lang, () => {
    for (const [input, suggestion] of [['herms', 'hermes'], ['Curser', 'cursor'], ['trea', 'trae'],
      ['cursor ide', 'cursor'], ['Zed editor', 'zed'], ['千问', 'qwen-code']]) {
      const messages = [init(input), run([doctor, '--clients', '--client', 'codex,' + input, '--lang', lang], 2)]
      for (const msg of messages) {
        assert.ok(msg.includes(suggestion), msg)
        assert.ok(!msg.includes(input), msg)
      }
    }
    const common = init('code')
    assert.ok(common.includes('codex') && !common.includes('qwen-code') && !common.includes('generic'))
    assert.match(init('cur\nser\u001b\u202e'), /cursor/)
    assert.doesNotMatch(init('curser' + 'x'.repeat(300)), /[\n\r\u001b\u202e]|curser|x{20}/)
    assert.match(init('unrelated'), /init --list/)
    init(secret)
    init('sk-' + 'a7B'.repeat(12))
    init('token=' + secret)
  })

  it('F07 a path with spaces gets a localized placeholder for every next step · ' + lang, () => {
    const msg = report('--client', 'opencode')
    assert.match(msg, en ? /project root/i : /项目根目录/)
    assert.ok(!report('--client', 'hermes').includes(en ? 'project root' : '项目根目录'))
    const next = msg.split('\n').at(-1)!
    const placeholder = en ? '<connector directory>' : '<连接器目录>'
    assert.ok(next.includes('doctor.mjs') && next.includes('node "' + placeholder + '/dsh-bridge.mjs" init --client opencode --lang ' + lang))
    assert.equal(JSON.parse(report('--client', 'opencode', '--json')).next, next)
    assert.ok(!report().includes('<ID>'))
    assert.ok(report('--client', 'opencode', '--detected').includes(placeholder))
    const usage = run([doctor, '--clients', '--client', 'curser', '--lang', lang, '--json'], 2)
    assert.ok(JSON.parse(usage).next.includes(placeholder))
  })
}

it('F07 Cursor reports both scopes in order and keeps its project template', () => {
  const paths = ['.cursor/mcp.json', '~/.cursor/mcp.json']
  assert.deepEqual(clientLocations(false, (_, en) => en).cursor.files, paths)
  const report = () => JSON.parse(run([doctor, '--clients', '--client', 'cursor', '--json'])).clients[0]
  const preview = run([entry, 'init', '--client', 'cursor', '--lang', 'en'])
  assert.match(preview, /Merge into \.cursor\/mcp\.json or ~\/\.cursor\/mcp\.json/)
  for (const folder of [home, cwd]) {
    const file = join(folder, '.cursor', 'mcp.json')
    mkdirSync(dirname(file))
    writeFileSync(file, preview.split('\n\n')[0])
    assert.deepEqual(report().visibleAt, folder === home ? paths.slice(1) : paths)
  }
})

const privateHome = join(root, 'Users', 'Zhao Bowen'), physical = join(root, 'data', 'RealAccount')
const keys = ['hf_' + 'AbCdEfGh'.repeat(4), 'npm_' + 'abcdefgh'.repeat(4), 'x9k2m4n7p3q8r5t1w6y0z2b4c8d1']
const linkedEnv = {
  ...env, HOME: privateHome, USERPROFILE: privateHome, USERNAME: 'Zhao Bowen', USER: 'Zhao Bowen', LOGNAME: 'PlainAccount',
  APPDATA: join(privateHome, 'roaming'), LOCALAPPDATA: join(privateHome, 'local'),
  DSH_HOME: join(privateHome, '.dsh'), XDG_CONFIG_HOME: join(privateHome, '.config'),
}
beforeAll(() => {
  mkdirSync(dirname(privateHome), { recursive: true })
  mkdirSync(physical, { recursive: true })
  symlinkSync(physical, privateHome, process.platform === 'win32' ? 'junction' : 'dir')
})

function privateOutput(args: string[], code = 2, where = cwd, dsh = linkedEnv.DSH_HOME) {
  const result = run(args, code, false, { env: { ...linkedEnv, DSH_HOME: dsh }, cwd: where })
  assert.doesNotMatch(result, /zhao|bowen|realaccount|plainaccount/i)
  for (const key of keys) assert.ok(!result.includes(key))
  return result
}

it('F11 suggestions exclude short inputs, unrelated secrets, and retired clients', () => {
  for (const s of ['c', 'ro', 'ai', 'cl', '千', 'foo', 'zzzz', ...keys]) {
    assert.deepEqual(suggestClients(s), [], s)
    assert.doesNotMatch(unknownClient(s, true), /“|Did you mean/)
  }
  for (const s of ['roo-cod', 'roocode', 'roo code', 'rooo', 'iflo', 'iflwo', 'i-flow', '心流', 'cli', 'code']) {
    const choices = suggestClients(s)
    assert.ok(choices.length <= 3 && !choices.some(id => id === 'iflow' || id === 'roo-code'))
  }
  for (const sample of ['qwertyuiopasdfghjklzxcvbnm', 'ABCD1234EFGH5678IJKL', '483920',
    'sk-' + '0'.repeat(32), 'npm_abcdefghijkl', 'hf_abcdefghijklmnop', 'tskey-auth-kabc123',
    'tvly-dev-abcdefghijk', 'gsk_abcdefghijklmnop', 'dGhpcyBpcyBhIHNlY3JldA==', 'r8_abcdefghijklmnop',
    'dop_v1_abc', 'shpat_abcdef1234', 'hunter2!pass', 'correct-horse-battery', 'x'.repeat(5000)]) {
    assert.ok(!unknownClient(sample, true).includes(sample))
  }
  for (const id of ['iflow', 'roo-code']) assert.match(run([entry, 'init', '--client', id, '--lang', 'en']), /shut down/)
})

for (const lang of ['en', 'zh']) {
  it('F11 split name in a path is never printed, including doctor --report --out · ' + lang, () => {
    const head = 'C:\\Users\\Zhao'
    const extra = 'Bowen\\.cursor\\mcp.json'
    for (const argv of [
      [entry, 'init', '--client', 'cursor', '--config', head, extra, '--dry-run'],
      [entry, 'init', '--detect', extra], [entry, '--remembered', '--workspace', head, extra],
      [doctor, '--clients', extra], [doctor, '--report', '--out', head, 'Bowen\\Desktop\\r.txt'],
      [doctor, '--report', '--out=' + head, extra],
    ]) {
      const result = privateOutput([...argv, '--lang', lang])
      assert.doesNotMatch(result, /#[0-9]|第\s*\d+|My Project/)
      assert.match(result, lang === 'en' ? /argument.*quote.*spaces/i : /参数.*空格.*引号/)
    }
  })

  it('F03 all missing directories give the same path-free instructions · ' + lang, () => {
    const messages = ['boli', 'Li-work', 'bowen-cfg', 'zhao', 'my-documents', '.cursor', ...keys].map(name =>
      privateOutput([entry, 'init', '--client', 'cursor', '--config', join(privateHome, name, 'mcp.json'), '--write', '--lang', lang]))
    messages.push(privateOutput([entry, 'init', '--client', 'cursor', '--config', join(root, 'outside', 'mcp.json'), '--lang', lang]))
    assert.equal(new Set(messages).size, 1)
    assert.match(messages[0], /--config.*mkdir "<[^>]+>"/s)
  })

  it('F11 private names, credentials and a junction stay out of init and doctor diagnostics · ' + lang, () => {
    const safeDoctor = join(physical, 'tools', 'doctor.mjs')
    mkdirSync(dirname(safeDoctor), { recursive: true })
    copyFileSync(doctor, safeDoctor)
    const hostile = join(privateHome, 'tools', 'doctor.mjs')
    for (const key of keys) {
      const value = join(privateHome, key, 'mcp.json')
      for (const args of [
        [entry, 'init', '--client', key], [entry, 'init', '--client', 'cursor', key],
        [entry, 'init', '--client', 'cursor', '--config', value, '--write'],
        [entry, 'init', '--detect', key], [hostile, '--clients', '--client', 'cursor,' + key],
        [hostile, '--report', '--client', key, '--json'], [hostile, '--report', '--out', value, key],
        [hostile, '--clients', key, '--json'],
      ]) privateOutput([...args, '--lang', lang])
    }
    for (const args of [
      [entry, 'init', '--client', 'cursor', '--config', join(physical, 'Zhao', 'mcp.json')],
      [entry, 'init', '--client', 'cursor', '--node', join(privateHome, 'missing-node'), '--config', join(cwd, 'invalid.json'), '--write'],
      [entry, 'init', '--client', 'claude-code', '--config', join(privateHome, '.mcp.json')],
      [entry, 'init', '--client', 'continue', '--config', join(privateHome, 'config.yaml')],
      [entry, 'init', '--client', 'cursor', '--Bowen'], [entry, 'init', '--detect', '--Zhao'],
      [hostile, '--clients', '--client', 'curser'], [hostile, '--client', 'Bowen'],
    ]) privateOutput([...args, '--lang', lang])
  }, 35_000)
}

it('F07 same directory gets the bare script, every other directory gets a placeholder', () => {
  const args = ['--clients', '--client', 'cursor', '--lang', 'en']
  const tail = ' init --client cursor --lang en'
  for (const dir of [join(root, 'zhao', 'hb'), join(root, 'kit'), join(privateHome, 'tools')]) {
    mkdirSync(dir, { recursive: true })
    const script = join(dir, 'doctor.mjs')
    copyFileSync(doctor, script)
    for (const where of [cwd, realpathSync(dir)]) {
      const last = privateOutput([script, ...args], 0, where).split('\n').at(-1)!
      assert.equal(JSON.parse(privateOutput([script, ...args, '--json'], 0, where)).next, last)
      if (where === cwd) assert.ok(last.includes('doctor.mjs') && last.endsWith('node "<connector directory>/dsh-bridge.mjs"' + tail))
      else assert.ok(last.endsWith('node dsh-bridge.mjs' + tail))
    }
  }
})

it('errors and shared reports never print names or credentials from any CLI input or local directory', () => {
  for (const key of keys) {
    const project = join(root, 'projects', 'bowen-' + key)
    const kit = join(root, 'zhao', key, 'hb')
    const dsh = join(privateHome, 'bowen-dsh', key)
    const config = join(privateHome, 'zhao', key, 'mcp.json')
    const cmd = join(kit, 'dsh-bridge.mjs'), doc = join(kit, 'doctor.mjs')
    for (const folder of [project, kit, dsh]) mkdirSync(folder, { recursive: true })
    copyFileSync(entry, cmd)
    copyFileSync(doctor, doc)
    const input = 'zhao-' + key
    for (const argv of [
      [cmd, 'init', '--client', input], [doc, '--clients', '--client', input], [doc, '--report', '--client', input],
      [cmd, 'init', '--client', 'cursor', '--config', config, '--write'], [doc, '--report', '--out', config, input],
    ]) privateOutput(argv, 2, project, dsh)
    for (const args of [['--clients', '--client', 'cursor'], ['--report'], ['--report', '--include-profile-names']]) {
      privateOutput([doc, ...args], 0, project, dsh)
      const report = JSON.parse(privateOutput([doc, ...args, '--json', '--lang', 'en'], 0, project, dsh))
      if (args[0] === '--report') assert.equal(report.environment.dshHome, '<DSH_HOME>')
    }
  }
}, 30_000)

it('F08 an explicit runtime is only probed for a local write', () => {
  const remote = process.platform === 'win32' ? 'posix' : 'win32'
  const foreignNode = remote === 'posix' ? '/usr/local/bin/node' : 'D:\\apps\\node.exe'
  const foreignEntry = remote === 'posix' ? '/opt/hb/dsh-bridge.mjs' : 'D:\\hb\\dsh-bridge.mjs'
  const localFile = join(cwd, 'foreign.json')
  const selected = join(cwd, 'not-installed')
  const base = ['--client', 'cursor', '--node', selected]
  const target = ['--client', 'cursor', '--platform', remote, '--node', foreignNode, '--entry', foreignEntry]
  const checked: string[] = []
  const defaults = {
    runtime: { command: process.execPath, runAsNode: false }, entryPath: entry, dshHome: env.DSH_HOME,
    customHome: true, windows: process.platform === 'win32', checkRuntime: (command: string) => checked.push(command),
  }
  const file = ['--config', localFile]
  for (const args of [base, [...base, '--dry-run'], [...base, ...file, '--dry-run'], [...base, ...file, '--remove'],
    target, [...target, ...file, '--write']]) planClientInit(args, defaults)
  assert.deepEqual(checked, [])
  planClientInit([...base, ...file, '--write'], defaults)
  assert.deepEqual(checked, [selected])
  assert.match(run([entry, 'init', ...base]), /not-installed/)
  assert.match(run([entry, 'init', ...base, ...file, '--dry-run']), /not-installed/)
  assert.ok(!existsSync(localFile))
  for (const platform of ['win32', 'posix']) {
    const path = platform === 'win32' ? 'D:\\apps\\node.exe' : '/usr/local/bin/node'
    const preview = run([entry, 'init', '--client', 'cursor', '--platform', platform, '--node', path])
    assert.equal(JSON.parse(preview.split('\n\n')[0]).mcpServers['dsh-bridge'].command, path)
  }
  for (const action of ['--dry-run', '--write']) {
    const message = run([entry, 'init', ...target, ...file, action], 0, true)
    assert.match(message, /Node 24/)
  }
  assert.equal(JSON.parse(readFileSync(localFile, 'utf8')).mcpServers['dsh-bridge'].command, foreignNode)
  run([entry, 'init', ...target, ...file, '--remove'])
  assert.ok(!readFileSync(localFile, 'utf8').includes('dsh-bridge'))
})

it('F08 an old host may select a modern bundled Node, but a missing override cannot write', () => {
  const resources = join(root, 'resources')
  const bin = join(resources, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin')
  mkdirSync(bin, { recursive: true })
  const bundled = join(bin, process.platform === 'win32' ? 'node.exe' : 'node')
  copyFileSync(process.execPath, bundled)
  const setup = 'process.resourcesPath=' + JSON.stringify(resources)
  const result = run(['--import', 'data:text/javascript,' + encodeURIComponent(setup), entry, 'init', '--client', 'cursor'], 0, true)
  assert.equal(JSON.parse(result.split('\n\n')[0]).mcpServers['dsh-bridge'].command, bundled)
  const file = join(cwd, 'missing-runtime.json')
  const failure = run([entry, 'init', '--client', 'cursor', '--node', join(home, 'absent'), '--config', file, '--write'], 2)
  assert.ok(failure.includes('--node') && !existsSync(file))
})

it('F08 removing a matching old entry never runs or requires the old Node', () => {
  const file = join(cwd, 'legacy.json')
  const args = [entry, 'init', '--client', 'cursor', '--config', file]
  run([...args, '--write'])
  const original = readFileSync(file)
  run([...args, '--remove'], 0, true)
  assert.ok(!readFileSync(file, 'utf8').includes('dsh-bridge'))
  assert.ok(readdirSync(cwd).some(f => f.startsWith('legacy.json.') && readFileSync(join(cwd, f)).equals(original)))
})

for (const lang of ['zh', 'en']) {
  it('F08 every line below a pasted TOML, YAML or shell entry stays a comment · ' + lang, () => {
    for (const client of ['codex', 'grok-build', 'zeroclaw', 'mistral-vibe', 'hermes', 'goose', 'claude-code', 'command-code']) {
      for (const platform of ['win32', 'posix']) {
        const text = run([entry, 'init', '--client', client, '--platform', platform, '--node', '/opt/node', '--entry', '/opt/dsh-bridge.mjs', '--lang', lang])
        const notes = text.slice(text.indexOf('\n\n') + 2).trimEnd().split('\n')
        assert.ok(notes.length > 1 && notes.every(line => line.startsWith('# ')), client + '\n' + text)
      }
    }
    // JSON has no comments, so its notes stay plain.
    const other = process.platform === 'win32' ? 'posix' : 'win32'
    assert.match(run([entry, 'init', '--client', 'cursor', '--platform', other, '--lang', lang]), /\n\n[^#\n]*Node 24/)
  })

  it('F08 a missing --node file is named as the cause, and a moved runtime as a conflict · ' + lang, () => {
    const file = join(cwd, 'moved.json')
    const init = [entry, 'init', '--client', 'cursor', '--config', file, '--lang', lang]
    assert.match(run([...init, '--node', join(cwd, 'absent'), '--write'], 2), lang === 'zh' ? /不存在/ : /missing/)
    writeFileSync(file, JSON.stringify({ mcpServers: { 'dsh-bridge': { command: 'old', args: [] } } }))
    assert.match(run([...init, '--write'], 2), lang === 'zh' ? /Node 或连接器的位置/ : /Node or the connector has moved/)
  })
}

it('F08 --platform cannot write this machine\'s old Node without a check', () => {
  const other = process.platform === 'win32' ? 'posix' : 'win32'
  const file = join(cwd, 'old-local-node.json')
  const args = [entry, 'init', '--client', 'cursor', '--platform', other, '--config', file]
  run([...args, '--dry-run'], 0, true)
  run([...args, '--write'], 2, true)
  assert.ok(!existsSync(file))
  run([...args, '--write'])
})

it('F11 four-letter words are only matched one edit or one swap away', () => {
  assert.deepEqual(suggestClients('trea'), ['trae'])
  for (const word of ['node', 'home', 'wire']) assert.deepEqual(suggestClients(word), [], word)
})
