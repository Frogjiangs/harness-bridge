import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIENT_CONNECT_CATALOG, resolveClientId } from '../src/client-catalog.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import { FILE_CLIENTS, generateClientConfig, planClientInit, type InitDefaults } from '../src/client-config-gen.ts'
import type { clientReport } from '../src/doctor-clients.ts'

const test: (name: string, body: () => void) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test

const han = /\p{Script=Han}/u
const langs = ['zh', 'en'] as const
const retired = { iflow: '2026-04-17', 'roo-code': '2026-05-15' }
// No longer maintained, but what is installed still works. See client-audit-216.spec.ts and terminal-tools-214.spec.ts.
const dated = { ...retired, continue: '2026-06-19', 'amazon-q': '2025-12-08' }
const file = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const read = (path: string) => readFileSync(path, 'utf8')
const base: InitDefaults = {
  runtime: { command: '/opt/node', runAsNode: false }, entryPath: '/opt/dsh-bridge.mjs',
  dshHome: '/data/bridge', customHome: true, windows: false,
}
const init = (...args: string[]) => generateClientConfig(args, base)
const refusal = (body: () => unknown) => {
  try { body() } catch (error) { return (error as Error).message }
  assert.fail('expected a refusal')
}

function fixture(name: string, body: (dir: string, run: (...args: string[]) => string) => void) {
  test(name, () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hb-parity-122-'))
    const defaults: InitDefaults = {
      runtime: { command: process.execPath, runAsNode: false }, windows: process.platform === 'win32',
      entryPath: join(dir, 'dsh-bridge.mjs'), dshHome: join(dir, 'data'), customHome: true, language: 'en',
    }
    try {
      body(dir, (...args) => {
        const plan = planClientInit(args, defaults)
        return typeof plan === 'string' ? plan : applyClientFile(plan)
      })
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
  })
}

test('retired clients keep their IDs, aliases, template and file support', () => {
  assert.equal(CLIENT_CONNECT_CATALOG.length, 55)
  const guided = ['aider', 'plandex', 'gptel', 'emacs-gptel']
  const names = CLIENT_CONNECT_CATALOG.flatMap(c => [c.id, ...c.aliases])
  assert.equal(new Set([...names, ...guided]).size, 113)
  assert.equal(resolveClientId('iflow-cli'), 'iflow')
  assert.equal(resolveClientId('roo'), 'roo-code')
  const current = JSON.parse(init('--client', 'warp').split('\n\n')[0])
  for (const id of Object.keys(retired)) {
    assert.ok(FILE_CLIENTS.some(c => c === id))
    assert.deepEqual(JSON.parse(init('--client', id).split('\n\n')[0]), current)
  }
})

test('only retired clients carry a dated notice with the cleanup command, in both languages', () => {
  for (const { id } of CLIENT_CONNECT_CATALOG) {
    const date = retired[id as keyof typeof retired]
    for (const lang of langs) {
      const [, guide] = init('--client', id, '--lang', lang).split('\n\n')
      if (!date) {
        assert.doesNotMatch(guide, /停止服务|shut down/, id)
        continue
      }
      const note = guide.split('\n').find(line => line.includes(date))
      assert.ok(note, id + ' ' + lang)
      assert.match(note, lang === 'zh' ? /停止服务.*已安装/ : /shut down.*existing install/)
      assert.ok(note.includes('node dsh-bridge.mjs init --client ' + id + ' --config "<abs-path>" --remove'))
      assert.match(note, lang === 'zh' ? /未改动的条目.*--remove.*已改动的请手工核对/ : /unchanged entry.*--remove.*changed entries manually/)
      assert.equal(han.test(note), lang === 'zh')
      assert.equal(note.includes('Zoo Code'), id === 'roo-code')
    }
  }
})

fixture('writing for a retired client shows the notice, and removal still restores the original bytes', (dir, run) => {
  for (const [id, date] of Object.entries(retired)) {
    const path = join(dir, id + '.json')
    const original = '{\n  "mcpServers": { "other": { "command": "task" } }\n}\n'
    writeFileSync(path, original)
    const args = ['--client', id, '--config', path]
    assert.ok(run(...args, '--dry-run').includes(date))
    assert.equal(read(path), original)
    const added = run(...args, '--write')
    assert.match(added, /^Added/)
    assert.ok(added.includes(date))
    const again = run(...args, '--write', '--lang', 'zh')
    assert.match(again, /已匹配，未修改/)
    assert.match(again, new RegExp(date + ' 停止服务'))
    const removed = run(...args, '--remove')
    assert.match(removed, /^Removed/)
    assert.ok(!removed.includes(date))
    assert.equal(read(path), original)
  }
})

fixture('doctor --clients gives the same notice whether or not the retired client is configured', dir => {
  const home = join(dir, 'home'), cwd = join(dir, 'project')
  mkdirSync(home)
  mkdirSync(join(cwd, '.roo'), { recursive: true })
  writeFileSync(join(cwd, '.roo', 'mcp.json'), init('--client', 'roo').split('\n\n')[0])
  for (const lang of langs) {
    const run = (...args: string[]) => {
      const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', file('../scripts/doctor.mjs'),
        '--clients', '--lang', lang, ...args], {
        cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000,
        env: { SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, DSH_HOME: join(dir, 'dsh'), TEMP: dir, TMP: dir },
      })
      assert.equal(child.status, 0, child.stderr || child.stdout)
      return child.stdout
    }
    const { clients }: ReturnType<typeof clientReport> = JSON.parse(run('--json'))
    assert.equal(clients.length, 55)
    assert.equal(clients.find(c => c.id === 'iflow')!.status, 'not_configured')
    assert.equal(clients.find(c => c.id === 'roo-code')!.status, 'config_visible')
    for (const { id, advice } of clients) {
      const date = dated[id as keyof typeof dated]
      assert.equal(advice.length, date || id === 'command-code' ? 1 : 0, id)
      if (id === 'amazon-q') assert.match(advice[0], /2025-12-08.*Kiro CLI/)
      if (!date) continue
      assert.ok(advice[0].includes(date) && advice[0].includes('--remove'))
      assert.equal(han.test(advice[0]), lang === 'zh')
      assert.ok(run('--client', id).includes('  ' + advice[0]))
    }
  }
})

fixture('a disabled entry of a retired client is reported without advice to enable it, and stays protected', (dir, run) => {
  const home = join(dir, 'home'), cwd = join(dir, 'project')
  const paths = { iflow: join(home, '.iflow', 'settings.json'), 'roo-code': join(cwd, '.roo', 'mcp.json'), cursor: join(cwd, '.cursor', 'mcp.json') }
  mkdirSync(home)
  for (const [id, path] of Object.entries(paths)) {
    mkdirSync(join(path, '..'), { recursive: true })
    run('--client', id, '--config', path, '--write')
    const config = JSON.parse(read(path))
    config.mcpServers['dsh-bridge'].disabled = true
    writeFileSync(path, JSON.stringify(config, null, 2))
  }
  for (const lang of langs) {
    const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', file('../scripts/doctor.mjs'),
      '--clients', '--lang', lang, '--json'], {
      cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000,
      env: { SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, DSH_HOME: join(dir, 'dsh'), TEMP: dir, TMP: dir },
    })
    assert.equal(child.status, 0, child.stderr || child.stdout)
    const { clients }: ReturnType<typeof clientReport> = JSON.parse(child.stdout)
    const enable = lang === 'zh' ? /请在客户端启用/ : /Enable it/
    const disabled = lang === 'zh' ? /已停用/ : /disabled Bridge entry/
    for (const [id, date] of Object.entries(retired)) {
      const { advice } = clients.find(c => c.id === id)!
      assert.equal(advice.length, 2, id)
      assert.match(advice[0], disabled)
      assert.match(advice[0], lang === 'zh' ? /也算改动/ : /counts as a change/)
      assert.ok(!enable.test(advice.join('\n')), advice.join('\n'))
      assert.ok(advice[1].includes(date) && advice[1].includes('--client ' + id) && advice[1].includes('--remove'))
      assert.match(advice[1], lang === 'zh' ? /未改动的条目.*已改动的请手工核对/ : /unchanged entry.*changed entries manually/)
      assert.equal(han.test(advice.join('')), lang === 'zh')
    }
    // Clients still in service keep the original advice.
    const { advice } = clients.find(c => c.id === 'cursor')!
    assert.equal(advice.length, 1)
    assert.match(advice[0], disabled)
    assert.match(advice[0], enable)
  }
  for (const id of Object.keys(retired) as (keyof typeof retired)[]) {
    const before = read(paths[id])
    assert.match(refusal(() => run('--client', id, '--config', paths[id], '--remove')), /does not exactly match/)
    assert.equal(read(paths[id]), before)
  }
})

const reserved = ['__proto__', 'constructor', 'prototype']
const mixedCase = ['__PROTO__', '__Proto__', 'Constructor', 'CONSTRUCTOR', 'cOnStruCtor', 'Prototype', 'PROTOTYPE', 'ProToTypE']

test('prototype keys are refused in any ASCII case for every client in both languages', () => {
  for (const { id } of CLIENT_CONNECT_CATALOG) {
    for (const name of [...reserved, ...mixedCase]) {
      for (const lang of langs) {
        const message = refusal(() => init('--client', id, '--name', name, '--lang', lang))
        // The names in the rule itself are fixed. What was typed is never repeated.
        assert.ok(message.includes('--name') && (reserved.includes(name) || !message.includes(name)), id + ' ' + message)
        assert.match(message, lang === 'zh' ? /桥接的命名保护规则.*不分大小写.*保留键名.*换/ : /bridge naming rule.*reserved.*any letter case.*another name/)
        assert.equal(han.test(message), lang === 'zh')
      }
    }
    // Inherited member names which Smart Flash accepts stay available, as do names that only contain a reserved one.
    // T3 takes no capitals at all.
    for (const name of [...(id === 't3' ? [] : ['toString']), 'constructor1', 'my-prototype']) {
      assert.ok(init('--client', id, '--name', name).includes(name))
    }
  }
})

fixture('a refusal suggests --remove only where that command can work', (dir, run) => {
  const files = new Set<string>(FILE_CLIENTS)
  const command = (id: string, project = '') =>
    `node dsh-bridge.mjs init --client ${id}${project} --name "<NAME>" --config "<abs-path>" --remove`
  const check = (args: string[], name: string, expected: string | undefined) => {
    for (const lang of langs) {
      const message = refusal(() => run(...args, '--name', name, '--lang', lang))
      if (expected) assert.ok(message.includes(expected.replace('<NAME>', lang === 'zh' ? '<原名称>' : '<original-name>')), message)
      else {
        assert.ok(!message.includes('--remove'), message)
        assert.match(message, lang === 'zh' ? /手工核对/ : /manually/)
      }
      assert.equal(han.test(message), lang === 'zh')
    }
  }
  for (const { id } of CLIENT_CONNECT_CATALOG) {
    const automatic = files.has(id) && id !== 'claude-code'
    for (const name of ['constructor', 'Prototype']) check(['--client', id], name, automatic ? command(id) : undefined)
    // The first character was never valid, so no version could write or remove it.
    for (const name of ['__proto__', '__Proto__']) check(['--client', id], name, undefined)
  }
  check(['--client', 'claude-code', '--project'], 'constructor', command('claude-code', ' --project'))
  check(['--client', 'claude-code', '--project'], '__proto__', undefined)
  check(['--client', 'hermes'], 'true', command('hermes'))
  // File operations only run on the current platform.
  const other = process.platform === 'win32' ? 'posix' : 'win32'
  check(['--client', 'cursor', '--platform', other], 'constructor', undefined)
  check(['--client', 'hermes', '--platform', other], 'null', undefined)

  // Every suggested command is accepted once the placeholders are a real path and name.
  for (const id of files) {
    const ext = id === 'hermes' ? 'yaml' : id === 'codex' || id === 'grok-build' || id === 'zeroclaw' ? 'toml' : 'json'
    const args = ['--client', id, ...(id === 'claude-code' ? ['--project'] : [])]
    const message = refusal(() => run(...args, '--name', 'Constructor'))
    const suggested = message.match(/dsh-bridge\.mjs init (.*? --remove)/)![1].replace('"<abs-path>"', join(dir, 'absent.' + ext)).replace(/"<[^>]+>"/, 'Constructor')
    assert.match(run(...suggested.split(' ')), /^Entry absent/, id)
  }
})

test('Hermes refuses the YAML keys that Smart Flash rejects, and only those', () => {
  for (const name of ['true', 'false', 'null']) {
    for (const lang of langs) {
      const message = refusal(() => init('--client', 'hermes', '--name', name, '--lang', lang))
      assert.ok(message.includes('--name') && message.includes('Hermes'))
      assert.equal(han.test(message), lang === 'zh')
    }
    // Smart Flash never reads this Goose file, and TOML keys are always strings.
    assert.ok(init('--client', 'goose', '--name', name).startsWith(`extensions:\n  "${name}":\n    name: "${name}"\n`))
    assert.ok(init('--client', 'codex', '--name', name).startsWith(`[mcp_servers.${name}]\n`))
  }
  for (const name of ['yes', 'no', 'on', 'off', 'True', 'NULL', '01']) {
    assert.ok(init('--client', 'hermes', '--name', name).startsWith(`mcp_servers:\n  "${name}":\n`))
  }
})

fixture('refused names never touch the file, but an entry from an older version can still be removed', (dir, run) => {
  for (const [client, ext, name] of [
    ['cursor', 'json', 'constructor'], ['opencode', 'json', 'prototype'], ['codex', 'toml', 'constructor'],
    ['hermes', 'yaml', 'prototype'], ['hermes', 'yaml', 'true'], ['hermes', 'yaml', 'null'],
    ['cursor', 'json', 'Constructor'], ['roo-code', 'json', 'CONSTRUCTOR'], ['codex', 'toml', 'ProToTypE'],
    ['zeroclaw', 'toml', 'cOnStruCtor'], ['hermes', 'yaml', 'PROTOTYPE'],
  ]) {
    // Names differing only in case share one path on Windows.
    const path = join(dir, client + '-' + name + '-' + readdirSync(dir).length + '.' + ext)
    const args = ['--client', client, '--config', path]
    run(...args, '--write')
    // The template differs only in the server name, as written by 0.5.8 and earlier.
    const old = client === 'hermes' ? read(path).replace('  dsh-bridge:', `  "${name}":`)
      : client === 'codex' ? read(path).replaceAll('mcp_servers.dsh-bridge', 'mcp_servers.' + name)
        : read(path).replace('"dsh-bridge"', `"${name}"`)
    assert.notEqual(old, read(path))
    writeFileSync(path, old)
    const before = readdirSync(dir).length
    for (const action of ['--dry-run', '--write']) refusal(() => run(...args, '--name', name, action))
    assert.equal(read(path), old)
    assert.equal(readdirSync(dir).length, before)
    // Removal matches the exact name. Another letter case is a different entry.
    if (/[A-Z]/.test(name)) {
      assert.match(run(...args, '--name', name.toLowerCase(), '--remove'), /^Entry absent/)
      assert.equal(read(path), old)
    }
    assert.match(run(...args, '--name', name, '--remove'), /^Removed/)
    assert.ok(!read(path).includes('dsh-bridge.mjs'))
  }
  refusal(() => run('--client', 'cursor', '--config', join(dir, 'x.json'), '--name', '__proto__', '--remove'))
})

fixture('the CLI exits 2 with the reason on stderr and leaves no file behind', dir => {
  for (const [client, name] of [
    ['hermes', 'constructor'], ['hermes', 'true'], ['hermes', 'PROTOTYPE'], ['cursor', 'Constructor'], ['codex', 'ProToTypE'],
  ]) {
    const path = join(dir, 'config.' + (client === 'hermes' ? 'yaml' : client === 'codex' ? 'toml' : 'json'))
    for (const lang of langs) {
      const child = spawnSync(process.execPath, ['--experimental-transform-types', '--disable-warning=ExperimentalWarning',
        file('../src/subscription-cli.ts'), 'init', '--client', client, '--config', path, '--name', name, '--write', '--lang', lang], {
        cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 10_000,
        env: { SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, DSH_HOME: dir, TEMP: dir, TMP: dir },
      })
      assert.equal(child.status, 2, child.stderr)
      assert.equal(child.stdout, '')
      assert.ok(child.stderr.includes('--name') && (!/[A-Z]/.test(name) || !child.stderr.includes(name)))
      assert.equal(han.test(child.stderr), lang === 'zh')
      assert.deepEqual(readdirSync(dir), [])
    }
  }
})

test('the public matrix check does not name a private cluster', () => {
  const script = file('../scripts/check-harness-matrix.mjs')
  assert.doesNotMatch(read(script), new RegExp(['Expl', 'orer'].join(''), 'i'))
})
