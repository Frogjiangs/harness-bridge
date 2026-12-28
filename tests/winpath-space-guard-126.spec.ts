/** Windows paths with spaces: what init writes, warns about and suggests, and what doctor reports. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildClientQuickCommand, CLIENT_CONNECT_CATALOG, type McpClient } from '../src/client-catalog.ts'
import { FILE_CLIENTS, generateClientConfig, type InitDefaults } from '../src/client-config-gen.ts'
import type { clientReport } from '../src/doctor-clients.ts'

const test: (name: string, body: () => void, timeout?: number) => void = process.env.VITEST
  ? (await import('vitest')).it
  : await import('node:test').then(m => (name: string, body: () => void) => { void m.test(name, body) })

const node = { spaced: String.raw`C:\Program Files\nodejs\node.exe`, plain: String.raw`C:\nodejs\node.exe` }
const entry = { spaced: String.raw`C:\Users\Jo Doe\My Tools\dsh-bridge.mjs`, plain: String.raw`C:\tools\dsh-bridge.mjs` }
const base: InitDefaults = {
  runtime: { command: node.spaced, runAsNode: false }, entryPath: entry.spaced,
  dshHome: String.raw`C:\Users\Jo Doe\.dsh`, customHome: false, windows: true, language: 'zh',
}
const ids = CLIENT_CONNECT_CATALOG.map(c => c.id)
const han = /\p{Script=Han}/u
const warned = { zh: /会在空格处截断启动命令/, en: /cuts the launch command at spaces/ }
const snippet = (text: string) => text.split('\n\n', 1)[0]
const init = (id: string, flags: string[] = [], defaults: Partial<InitDefaults> = {}) =>
  generateClientConfig(['--client', id, ...flags], { ...base, ...defaults })
const dirnameWin = (path: string) => path.slice(0, path.lastIndexOf('\\'))
const psQuote = (value: string) => "'" + value.replaceAll("'", "''") + "'"

test('all 55 clients keep spaced paths whole, and only launchers that split them get a warning', () => {
  assert.equal(ids.length, 55)
  for (const lang of ['zh', 'en'] as const) for (const n of ['spaced', 'plain'] as const) for (const e of ['spaced', 'plain'] as const) {
    for (const id of ids) {
      const flags = ['--lang', lang], label = [id, lang, 'node ' + n, 'entry ' + e].join(', ')
      const text = init(id, flags, { runtime: { command: node[n], runAsNode: false }, entryPath: entry[e] })
      const quoted = id === 'claude-code' || id === 'command-code' ? psQuote : JSON.stringify
      for (const path of [node[n], entry[e]]) assert.ok(snippet(text).includes(quoted(path)), label)
      const expected = id === 'trae' ? n === 'spaced' : id === 'cline' ? n === 'spaced' || e === 'spaced' : id === 'roo-code' && n === 'spaced' && e === 'spaced'
      assert.equal(warned[lang].test(text), expected, label)
      assert.equal(han.test(text), lang === 'zh', label)
      if (expected) {
        // The warning follows the exact snippet and never changes it.
        assert.ok(warned[lang].test(text.split('\n')[snippet(text).split('\n').length + 1]), label)
        assert.equal(JSON.parse(snippet(text)).mcpServers['dsh-bridge'].command, node[n], label)
      }
    }
  }
})

test('POSIX paths with spaces never get the Windows warning', () => {
  for (const id of ids) {
    const text = init(id, [], { windows: false, runtime: { command: '/opt/node 24/bin/node', runAsNode: false }, entryPath: '/srv/my tools/dsh-bridge.mjs' })
    assert.doesNotMatch(text, warned.zh, id)
  }
})

test('the suggested command keeps the original options and replaces only paths that break', () => {
  const lines = (text: string) => text.split('\n').filter(line => line.startsWith('node '))
  const all = lines(init('cline', ['--name', 'mine', '--remembered', '--workspace', String.raw`D:\Jo's Work`]))
  assert.equal(all.length, 1)
  assert.ok(all[0].startsWith(`node ${psQuote(entry.spaced)} init --client cline --name mine --remembered --node (`), all[0])
  for (const part of [`.GetFile(${psQuote(node.spaced)}).ShortPath`, `.GetFolder(${psQuote(dirnameWin(entry.spaced))}).ShortPath + '\\dsh-bridge.mjs'`,
    String.raw`.GetFolder('D:\Jo''s Work').ShortPath`]) assert.ok(all[0].includes(part), part)

  const onlyNode = lines(init('cline', [], { entryPath: entry.plain }))[0]
  assert.match(onlyNode, / --node \(/)
  assert.doesNotMatch(onlyNode, / --entry| --workspace/)
  const onlyEntry = lines(init('cline', ['--node', node.plain]))[0]
  assert.match(onlyEntry, / --node 'C:\\nodejs\\node\.exe' --entry \(/)
  // cmd /c keeps one quoted path, so Roo Code only needs a space-free Node path.
  assert.doesNotMatch(lines(init('roo-code'))[0], / --entry/)
  // Electron needs ELECTRON_RUN_AS_NODE, which --node would drop. Do not suggest a command that opens a window.
  const electron = init('cline', [], { runtime: { command: String.raw`C:\Program Files\DSH\DSH.exe`, runAsNode: true } })
  assert.match(electron, warned.zh)
  assert.equal(lines(electron).length, 0)
})

test('a bare node is still refused and never suggested: cmd.exe would run node.cmd from the project first', () => {
  for (const id of ids) assert.throws(() => init(id, ['--node', 'node']), /--node/, id)
  for (const lang of ['zh', 'en']) assert.doesNotMatch(init('cline', ['--lang', lang]), /--node node(?!\S)/)
})

// ---- doctor ----

const doctorHref = new URL('../src/doctor-clients.ts', import.meta.url).href
function inHome(body: (put: (file: string, server: object, name?: string) => void, advice: (id: McpClient, lang?: 'zh' | 'en') => string[]) => void, platform = 'win32') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-winpath-')))
  try {
    body((file, server, name = 'custom') => {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), JSON.stringify({ mcpServers: { [name]: server } }))
    }, (id, lang = 'zh') => {
      const script = `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });` +
        `const { clientReport, formatClientReport } = await import(${JSON.stringify(doctorHref)});` +
        `const report = clientReport(${JSON.stringify(lang)}, [${JSON.stringify(id)}]);` +
        `console.log(JSON.stringify({ report, text: formatClientReport(report) }))`
      const child = spawnSync(process.execPath, ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], {
        cwd: root, windowsHide: true, encoding: 'utf8',
        env: { ...process.env, HOME: root, USERPROFILE: root },
      })
      assert.equal(child.status, 0, child.stderr || child.stdout)
      const { report, text } = JSON.parse(child.stdout) as { report: ReturnType<typeof clientReport>; text: string }
      assert.equal(report.clients[0].status, 'config_visible')
      for (const secret of ['Program Files', 'Jo Doe', 'PRIVATE']) assert.ok(!text.includes(secret) && !JSON.stringify(report).includes(secret))
      assert.equal(han.test(text), lang === 'zh')
      return report.clients[0].advice
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
const clineFile = '.cline/data/settings/cline_mcp_settings.json'
// Elsewhere the test home is no Windows path, and doctor rightly calls every location in it uncertain.
const onWindows: typeof test = process.platform === 'win32' ? test : () => {}

onWindows('doctor explains a spaced Cline entry without printing its values', () => inHome((put, advice) => {
  const env = { TOKEN: 'PRIVATE' }
  for (const [command, args] of [
    [node.spaced, [entry.plain]], [node.plain, [entry.spaced]], [node.spaced, [entry.spaced, '--remembered']],
    [node.plain, [entry.plain, '--remembered', '--workspace', String.raw`D:\PRIVATE dir`]],
  ] as const) {
    put(clineFile, { command, args, env })
    for (const lang of ['zh', 'en'] as const) {
      const notes = advice('cline', lang)
      assert.equal(notes.length, 1)
      assert.match(notes[0], warned[lang])
      assert.ok(notes[0].startsWith('~/' + clineFile) && notes[0].includes('init --client cline'))
    }
  }
}))

onWindows('doctor stays quiet for space-free, already quoted, disabled and unaffected entries', () => inHome((put, advice) => {
  const quiet = (server: object) => { put(clineFile, server, 'dsh-bridge'); assert.deepEqual(advice('cline'), []) }
  quiet({ command: node.plain, args: [entry.plain], timeout: 620 })
  quiet({ command: String.raw`C:\PROGRA~1\nodejs\node.exe`, args: [String.raw`C:\Users\JODOE~1\MYTOOL~1\dsh-bridge.mjs`], timeout: 620 })
  quiet({ command: 'node', args: [entry.plain], timeout: 620 })
  quiet({ command: `"${node.spaced}"`, args: [`"${entry.spaced}"`], timeout: 620 })
  put(clineFile, { command: node.spaced, args: [entry.spaced], disabled: true })
  assert.equal(advice('cline').length, 1)
  assert.doesNotMatch(advice('cline')[0], warned.zh)

  put('.cursor/mcp.json', { command: node.spaced, args: [entry.spaced] })
  assert.deepEqual(advice('cursor'), [])
  for (const [e, count] of [[entry.plain, 0], [entry.spaced, 1]] as const) {
    put('.roo/mcp.json', { command: node.spaced, args: [e] })
    assert.equal(advice('roo-code').filter(note => warned.zh.test(note)).length, count)
  }
}))

test('doctor only reports the Windows problem on Windows', () => inHome((put, advice) => {
  put(clineFile, { command: '/opt/node 24/bin/node', args: ['/srv/my tools/dsh-bridge.mjs'], timeout: 620 })
  assert.deepEqual(advice('cline'), [])
}, 'linux'))

// ---- Real cmd.exe and Windows PowerShell 5.1. No client, network or user profile. ----

if (process.platform === 'win32') {
  const powershell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const run = (code: string, env: NodeJS.ProcessEnv, cwd: string) => {
    const child = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from("$ErrorActionPreference='Stop'\n$ProgressPreference='SilentlyContinue'\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" + code, 'utf16le').toString('base64')],
    { cwd, windowsHide: true, encoding: 'utf8', env: { ...process.env, ...env } })
    assert.equal(child.status, 0, child.stderr || child.stdout)
    return child.stdout
  }
  /** A Node folder and a bridge folder whose names contain spaces. The bridge prints its argv, or runs the real init. */
  const sandbox = (body: (box: { root: string; node: string; bridge: string; env: NodeJS.ProcessEnv }) => void) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hb-winpath-')))
    const link = join(root, 'Node JS'), tools = join(root, "Jo's My Tools")
    try {
      symlinkSync(dirname(process.execPath), link, 'junction')
      mkdirSync(tools)
      const src = (name: string) => JSON.stringify(new URL('../src/' + name, import.meta.url).href)
      writeFileSync(join(tools, 'dsh-bridge.mjs'), `import { fileURLToPath } from 'node:url'
const args = process.argv.slice(2)
if (args[0] !== 'init') console.log('ARGV ' + Buffer.from(JSON.stringify(args)).toString('base64'))
else {
  const { planClientInit } = await import(${src('client-config-gen.ts')})
  const { applyClientFile } = await import(${src('client-config-file.ts')})
  const plan = planClientInit(args.slice(1), { runtime: { command: process.env.HB_NODE, runAsNode: false },
    entryPath: fileURLToPath(import.meta.url), dshHome: 'C:\\\\dsh', customHome: false, windows: true })
  console.log(typeof plan === 'string' ? plan : applyClientFile(plan))
}
`)
      const nodeExe = join(link, 'node.exe')
      body({ root, node: nodeExe, bridge: join(tools, 'dsh-bridge.mjs'), env: {
        HB_NODE: nodeExe, HB_LANG: 'zh', NODE_OPTIONS: '--experimental-transform-types --disable-warning=ExperimentalWarning',
        Path: dirname(process.execPath) + ';' + process.env.Path,
      } })
    } finally {
      rmdirSync(link)
      rmSync(root, { recursive: true, force: true })
    }
  }
  const argvOf = (stdout: string) => {
    const found = stdout.match(/^ARGV (\S+)/m)
    return found ? JSON.parse(Buffer.from(found[1], 'base64').toString('utf8')) as string[] : undefined
  }
  type Server = { command: string; args: string[] }
  // Cline CLI 3.0.77 (@cline/core 0.2.3): spawn(command, args, { windowsHide: true, shell: true }).
  const asCline = ({ command, args }: Server) => argvOf(spawnSync(command, args, { shell: true, windowsHide: true, encoding: 'utf8' }).stdout)
  // Roo Code McpHub: cmd.exe /c <command> <args> through the MCP SDK, without a shell.
  const asRoo = ({ command, args }: Server) => argvOf(spawnSync('cmd.exe', ['/c', command, ...args], { windowsHide: true, encoding: 'utf8' }).stdout)
  const clients = { cline: asCline, 'roo-code': asRoo }

  for (const [id, launch] of Object.entries(clients)) {
    test(`${id}: the default entry really fails, and the two printed commands repair it`, () => sandbox(({ root, node: exe, bridge, env }) => {
      const config = join(root, 'mcp settings.json')
      const read = (): Server => JSON.parse(readFileSync(config, 'utf8')).mcpServers['dsh-bridge']
      const saved = run(`& ${psQuote(exe)} ${psQuote(bridge)} init --client ${id} --remembered --config ${psQuote(config)} --write`, env, root)
      assert.match(saved, warned.zh)
      assert.deepEqual([read().command, read().args[0]], [exe, bridge])
      assert.equal(launch(read()), undefined, 'the spaced entry must fail, otherwise the warning is obsolete')

      const commands = saved.split(/\r?\n/).filter(line => line.startsWith('node '))
      assert.equal(commands.length, 2, saved)
      assert.match(commands[0], / --remove$/)
      const fixed = run(commands.join('\n'), env, root)
      if (/\s/.test(read().command)) return assert.match(fixed, warned.zh) // This volume has no short names.
      assert.doesNotMatch(fixed, warned.zh)
      assert.deepEqual(launch(read()), read().args.slice(1))
      assert.ok(read().args.includes('--remembered'))
    }), 60_000)
  }

  test('one spaced path still works through cmd /c, so Roo Code is not warned about it', () => sandbox(({ root, node: exe, bridge }) => {
    const plain = join(root, 'dsh-bridge.mjs')
    writeFileSync(plain, readFileSync(bridge))
    assert.deepEqual(asRoo({ command: exe, args: [plain, 'x'] }), ['x'])
  }), 60_000)

  test('one-line commands pass spaced paths intact through PowerShell 5.1 to an .exe and an npm .cmd shim', () => sandbox(({ root, node: exe, bridge, env }) => {
    writeFileSync(join(root, 'mcp'), readFileSync(bridge))
    writeFileSync(join(root, 'shim.cmd'), `@"${exe}" %*\r\n`)
    const workspace = join(root, 'My Work')
    const defaults = { runtime: { command: exe, runAsNode: false }, entryPath: bridge, dshHome: join(root, 'dsh home'), customHome: true }
    const code: string[] = []
    for (const [id, cli] of [['claude-code', 'claude'], ['command-code', 'cmdc']]) {
      const line = snippet(init(id, ['--remembered', '--workspace', workspace], defaults))
      for (const target of [exe, join(root, 'shim.cmd')]) code.push(`Set-Alias -Name ${cli} -Value ${psQuote(target)}`, line)
    }
    code.push(buildClientQuickCommand('cline', { connectorCliPath: bridge }).replace(' init ', ' echo '))
    const seen = run(code.join('\n'), env, root).split(/\r?\n/).map(argvOf).filter(args => args !== undefined)
    assert.equal(seen.length, 5)
    for (const args of seen.slice(0, 4)) {
      assert.deepEqual(args.slice(args.indexOf('--') + 1).slice(0, 3), [exe, bridge, '--remembered'])
      assert.equal(args.at(-1), workspace)
      assert.ok(args.includes('DSH_HOME=' + defaults.dshHome))
    }
    assert.deepEqual(seen[4], ['echo', '--client', 'cline'])
  }), 60_000)
}

test('both warned clients support the file commands that the warning prints', () => {
  for (const id of ['cline', 'roo-code'] as const) assert.ok(FILE_CLIENTS.includes(id))
})
