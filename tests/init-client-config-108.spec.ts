import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { generateClientConfig, type InitDefaults } from '../src/client-config-gen.ts'
import { buildRememberedT3Config } from '../src/device-maintenance.ts'
import { saveDevice } from '../src/remembered-device.ts'

// Keep the same cases and timeouts under the native Node runner and Vitest.
const runner = process.env.VITEST ? await import('vitest') : await import('node:test')
const describe: (name: string, body: () => void) => void = runner.describe
const it: (name: string, body: () => void | Promise<void>, timeout?: number) => void =
  'beforeAll' in runner ? runner.it : (name, body, timeout) => runner.it(name, { timeout }, body)
const beforeAll: (body: () => Promise<void>, timeout: number) => void =
  'beforeAll' in runner ? runner.beforeAll : (body, timeout) => runner.before(body, { timeout })
const afterAll: (body: () => void) => void = 'afterAll' in runner ? runner.afterAll : runner.after

const windows: InitDefaults = {
  runtime: { command: String.raw`C:\Program Files\node.exe`, runAsNode: false },
  entryPath: String.raw`C:\Users\示例 用户\My Tools\dsh-bridge.mjs`,
  dshHome: String.raw`C:\Users\示例 用户\DSH`,
  customHome: false, windows: true,
}
const workspace = String.raw`D:\中文 项目\project`
const clients = ['t3', 'claude-code', 'codex', 'cursor', 'windsurf', 'opencode', 'antigravity', 'generic']
const flags = ['--remembered', '--workspace', workspace]
const generate = (client: string, ...args: string[]) => generateClientConfig(['--client', client, ...args], windows)
const snippet = (out: string) => out.split('\n\n')[0]
const json = (out: string) => JSON.parse(snippet(out))
const env = { DSH_HOME: windows.dshHome }

describe('init templates', () => {
  it('lists all eight clients, honors HB_LANG and allows a CLI override', () => {
    const help = generateClientConfig([], windows)
    assert.ok(help.includes('用法'))
    for (const client of clients) assert.ok(help.includes(client))
    const english = { ...windows, language: 'en' }
    assert.ok(generateClientConfig([], english).includes('Usage'))
    assert.equal(generateClientConfig(['--lang=zh'], english), help)
  })

  for (const client of clients) it(client + ' has bilingual instructions, manual pairing by default and no grants', () => {
    const en = generate(client, '--lang', 'en')
    const zh = generate(client, '--lang=zh')
    assert.equal(snippet(zh), snippet(en))
    assert.ok(zh.includes('移除'))
    assert.ok(en.includes('To remove'))
    assert.doesNotMatch(en.split('\n\n')[1], /[\u4e00-\u9fff]/)
    assert.doesNotMatch(en, /--remembered|api[_-]?key|token|secret|password|auto[_-]?approve|allowedTools|sessionId|paired-device|grantId/i)
    assert.ok(!en.includes('--profile'))
  })

  for (const [client, where] of [
    ['t3', 'T3'], ['cursor', '.cursor/mcp.json'], ['windsurf', '%APPDATA%\\devin\\mcp_config.json'],
    ['antigravity', 'mcp_config.json'], ['claude-code', '.mcp.json'],
  ]) it(client + ' emits a strict mcpServers block and exact argument boundaries', () => {
    const project = client === 'claude-code' ? ['--project'] : []
    const output = generate(client, ...project, ...flags, '--name', 'my-bridge', '--profile', 'work_1')
    assert.ok(output.includes(where))
    assert.deepEqual(json(output), { mcpServers: { 'my-bridge': {
      command: windows.runtime.command, args: [windows.entryPath, '--remembered', '--profile', 'work_1', '--workspace', workspace], env,
      ...(client === 'antigravity' ? { timeoutSeconds: 620 } : {}),
    } } })
  })

  it('OpenCode defaults to a shared V1/V2 entry and keeps a native V2 alternative', () => {
    const output = generate('opencode', ...flags)
    assert.ok(output.includes('opencode.json'))
    const local = {
      type: 'local', command: [windows.runtime.command, windows.entryPath, '--remembered', '--profile', 'opencode', '--workspace', workspace],
      environment: env,
    }
    assert.deepEqual(json(output), { mcp: { 'dsh-bridge': { ...local, enabled: true, timeout: 620_000 } } })
    assert.deepEqual(JSON.parse(output.split('\n\n')[2]), { mcp: { servers: {
      'dsh-bridge': { ...local, timeout: { execution: 620_000 } },
    } } })
  })

  it('generic emits only the launch structure, with explicit node and entry overrides', () => {
    const output = generate('generic', '--node', '/opt/My Tools/node', '--entry', '/应用/dsh-bridge.mjs', '--remembered')
    assert.deepEqual(json(output), {
      command: '/opt/My Tools/node', args: ['/应用/dsh-bridge.mjs', '--remembered', '--profile', 'generic'], env,
    })
  })

  it('Codex TOML matches a literal valid document, with separate startup and tool limits', () => {
    const output = generate('codex', ...flags)
    assert.ok(output.includes('$CODEX_HOME/config.toml'))
    assert.equal(snippet(output), String.raw`[mcp_servers.dsh-bridge]
command = "C:\\Program Files\\node.exe"
args = ["C:\\Users\\示例 用户\\My Tools\\dsh-bridge.mjs","--remembered","--profile","codex","--workspace","D:\\中文 项目\\project"]
startup_timeout_sec = 15
tool_timeout_sec = 620
[mcp_servers.dsh-bridge.env]
DSH_HOME = "C:\\Users\\示例 用户\\DSH"`)
    assert.equal(output.split('\n\n')[1].split('\n').every(line => line.startsWith('# ')), true)
    const quoted = generateClientConfig(['--client', 'codex', '--entry', '/tmp/"quoted"/bridge.mjs', '--name', 'local-test'],
      { ...windows, windows: false })
    assert.ok(quoted.includes('[mcp_servers.local-test]'))
    assert.ok(quoted.includes('[mcp_servers.local-test.env]'))
    assert.ok(quoted.includes(String.raw`args = ["/tmp/\"quoted\"/bridge.mjs"`))
  })

  it('Claude separates client flags from server flags and quotes for PowerShell and sh', () => {
    const output = generate('claude-code', ...flags)
    assert.equal(snippet(output), String.raw`claude mcp add --transport stdio --scope local dsh-bridge '--' 'C:\Program Files\node.exe' 'C:\Users\示例 用户\My Tools\dsh-bridge.mjs' --remembered --profile 'claude-code' --workspace 'D:\中文 项目\project'`)
    assert.ok(output.includes('claude mcp remove --scope local dsh-bridge'))
    const args = ['--client', 'claude-code', '--entry', "/tools/O'Brien/$sample.mjs"]
    assert.ok(generateClientConfig(args, windows).includes("'/tools/O''Brien/$sample.mjs'"))
    const custom = generateClientConfig(args, { ...windows, windows: false, customHome: true })
    assert.ok(custom.includes(String.raw`'/tools/O'\''Brien/$sample.mjs'`))
    assert.ok(custom.includes("--env 'DSH_HOME=" + windows.dshHome + "' --transport stdio"))
  })

  it('protects every Windows native argument and keeps shell-sensitive paths intact in project JSON', () => {
    const claude = ['--client', 'claude-code', '--remembered']
    for (const bad of ['"', '<', '>', '|', '\0', '\t', '\r', '\n', '\x7f', '\x85', '\x9b', '\u2028', '\u2029', '\ud800']) {
      const path = 'C:\\示例' + bad + ' user\\entry'
      for (const option of ['--entry', '--node', '--workspace']) {
        assert.throws(() => generateClientConfig([...claude, option, path], windows), new RegExp(option))
      }
      assert.throws(() => generateClientConfig(claude, { ...windows, dshHome: path, customHome: true }), /DSH_HOME/)
    }
    for (const path of ['C:\\R&D', 'C:\\100%work', 'C:\\%TEMP%', 'C:\\a^b', 'C:\\a!b', 'C:\\(x)', 'C:\\示例 用户\\']) {
      for (const option of ['--entry', '--node', '--workspace']) {
        assert.throws(() => generateClientConfig([...claude, option, path], windows), /--project/)
      }
      const custom = { ...windows, dshHome: path, customHome: true }
      assert.throws(() => generateClientConfig(claude, custom), /\.mcp\.json/)
      const project = json(generateClientConfig([...claude, '--project', '--workspace', path], custom))
      assert.equal(project.mcpServers['dsh-bridge'].env.DSH_HOME, path)
      assert.equal(project.mcpServers['dsh-bridge'].args.at(-1), path)
    }
    const posix = { ...windows, windows: false }
    const path = '/tmp/中文 "x" & $v %USER%/entry'
    assert.ok(snippet(generateClientConfig([...claude, '--entry', path], posix)).includes("'" + path + "'"))
    assert.throws(() => generateClientConfig([...claude, '--entry', '/tmp/a\u2028b'], posix), /--entry/)
  })

  if (platform() === 'win32') it('round-trips argv through Windows PowerShell 5.1 and the .cmd and .ps1 shims that npm installs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-ps51-'))
    try {
      // No Claude installation, network or profile. The local script only prints its own argv.
      writeFileSync(join(dir, 'mcp'), "console.log(Buffer.from(JSON.stringify(process.argv.slice(2))).toString('base64'))")
      writeFileSync(join(dir, 'claude.cmd'), '@"%HB_TEST_NODE%" %*\r\n')
      writeFileSync(join(dir, 'claude.ps1'), '& $env:HB_TEST_NODE $args\r\nexit $LASTEXITCODE\r\n')
      const entry = "C:\\中文 O'Brien\\$sample.mjs"
      const line = snippet(generateClientConfig(['--client', 'claude-code', ...flags, '--entry', entry],
        { ...windows, customHome: true }))
      const ps = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      for (const target of [process.execPath, join(dir, 'claude.cmd'), join(dir, 'claude.ps1')]) {
        const code = "$ErrorActionPreference='Stop'\nSet-Alias -Name claude -Value $env:HB_TEST_TARGET\n" + line
        const child = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')],
          { cwd: dir, windowsHide: true, encoding: 'utf8', env: { ...process.env, HB_TEST_TARGET: target, HB_TEST_NODE: process.execPath } })
        assert.equal(child.status, 0, child.stderr)
        assert.deepEqual(JSON.parse(Buffer.from(child.stdout.trim(), 'base64').toString('utf8')), [
          'add', '--env', 'DSH_HOME=' + windows.dshHome, '--transport', 'stdio', '--scope', 'local', 'dsh-bridge', '--',
          windows.runtime.command, entry, '--remembered', '--profile', 'claude-code', '--workspace', workspace,
        ])
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }, 20_000)

  for (const id of ['', '..', 'a..b', 'a.', 'a b', '../t3', 'a\\b', 'a:b', 'a\n', '-t3', 'x'.repeat(33)]) it('rejects profile ' + JSON.stringify(id), () => {
    assert.throws(() => generate('cursor', '--remembered', '--profile', id), /--profile/)
  })

  it('rejects malformed options, names and paths before serialization', () => {
    for (const extra of [
      ['--node', 'node'], ['--entry', 'C:relative'], ['--entry', '/tmp/x\nfoo'], ['--workspace', workspace],
      ['--name', 'x]\n[more'], ['--client', 'cursor'], ['--lang', 'fr'], ['--profile'], ['--unknown'], ['extra'],
    ]) assert.throws(() => generate('codex', ...extra))
  })
})

describe('packaged dsh-bridge.mjs', () => {
  let root: string, home: string, entry: string
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'hb-init-108-'))
    home = mkdtempSync(join(root, '示例 用户 '))
    const out = join(root, 'My Tools')
    const { buildConnector } = await import(/* @vite-ignore */ new URL('../scripts/build-connector.mjs', import.meta.url).href)
    const built = await buildConnector({ version: '0.4.108', out })
    const mcp = built.entries.find((e: { file: string }) => e.file === 'dsh-bridge.mjs')
    assert.ok(mcp.inputs.includes('src/client-config-gen.ts'))
    assert.ok(!mcp.inputs.join('\n').includes('@deepseek-ai/'))
    entry = join(out, 'dsh-bridge.mjs')
  }, 60_000)
  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 4 }) })

  function run(...args: string[]) {
    return spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', entry, ...args], {
      cwd: home, windowsHide: true, timeout: 10_000, encoding: 'utf8',
      env: { HOME: home, USERPROFILE: home, DSH_HOME: home, HB_LANG: 'en', API_KEY: 'private-fixture-108' },
    })
  }

  it('uses the original remembered T3 contract, with the Electron fallback only when needed', () => {
    const result = run('init', '--client', 't3', '--remembered')
    const original = buildRememberedT3Config({ connectorDir: join(root, 'My Tools'), dshHome: home })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(snippet(result.stdout), original.snippet)
    assert.deepEqual(json(result.stdout), original.config)
    assert.ok(result.stdout.includes('To remove'))
    const electron = { ...windows, runtime: { command: '/apps/Host', runAsNode: true } }
    assert.deepEqual(json(generateClientConfig(['--client', 't3', '--remembered'], electron)).mcpServers['dsh-bridge'].env, { ...env, ELECTRON_RUN_AS_NODE: '1' })
    assert.deepEqual(json(generateClientConfig(['--client', 't3', '--node', '/bin/node'], electron)).mcpServers['dsh-bridge'].env, env)
  })

  it('init needs no write permission, leaves existing config intact and never prints private state', () => {
    const existing = join(home, '.mcp.json')
    writeFileSync(existing, 'existing settings')
    const before = readdirSync(home, { recursive: true })
    for (const client of clients) {
      const child = run('init', '--client', client, '--remembered', '--lang', 'zh')
      assert.equal(child.status, 0, child.stderr)
      assert.equal(child.stderr, '')
      assert.ok(child.stdout.includes('移除'))
      assert.doesNotMatch(child.stdout, /private-fixture-108|paired-device|autoApprove|allowedTools|api[_-]?key/i)
    }
    assert.deepEqual(readdirSync(home, { recursive: true }), before)
    assert.equal(readFileSync(existing, 'utf8'), 'existing settings')
  })

  it('reports invalid input on stderr only and preserves legacy argument rejection', () => {
    for (const [args, reason] of [
      [['init', '--client', 'other'], '--client'],
      [['init', '--client', 'generic', '--remembered', '--profile', '../t3'], '--profile'],
      [['init', '--client', 't3', '--remembered', '--workspace', './relative'], '--workspace'],
      [['--profile', 'cursor.../t3', '--remembered'], '--profile'],
      [['--remembered', '--remembered', '--lang', 'zh'], '参数'], [['--workspace', home], '--workspace'], [['--unknown', '--lang', 'zh'], '参数'],
    ] as const) {
      const child = run(...args)
      assert.equal(child.status, 2)
      assert.equal(child.stdout, '')
      assert.ok(child.stderr.includes(reason))
    }
  })

  async function connection(args: string[]) {
    const transport = new StdioClientTransport({
      command: process.execPath, args, cwd: home, env: { DSH_HOME: home, HOME: home, USERPROFILE: home }, stderr: 'pipe',
    })
    const client = new Client({ name: 'init-test', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
    try {
      await client.connect(transport, { timeout: 10_000 })
      const reply = await client.callTool({ name: 'bridge_connection', arguments: {} }) as { content: { text: string }[] }
      return JSON.parse(reply.content[0].text)
    } finally {
      await client.close()
    }
  }

  it('separates legacy, client and project records and falls back to manual pairing when absent', async () => {
    const devices = join(home, 'state', 'harness-bridge')
    saveDevice(devices, 'legacy-fixture', false)
    const config = (client: string, ...args: string[]) =>
      json(run('init', '--client', client, '--remembered', ...args).stdout).mcpServers['dsh-bridge'].args
    assert.ok(!Object.hasOwn(await connection([entry]), 'remembered'))
    assert.partialDeepStrictEqual(await connection(config('t3')), { remembered: true, paired: false })
    const cursorArgs = config('cursor', '--profile', 'work')
    assert.ok(!Object.hasOwn(await connection(cursorArgs), 'remembered'))
    saveDevice(devices, 'cursor-fixture', false, { profile: 'work' })
    assert.partialDeepStrictEqual(await connection(cursorArgs), { remembered: true, paired: false })
    assert.ok(!Object.hasOwn(await connection(config('cursor')), 'remembered'))
    assert.ok(!Object.hasOwn(await connection(config('windsurf')), 'remembered'))
    assert.ok(!Object.hasOwn(await connection(config('cursor', '--profile', 'work', '--workspace', join(root, 'elsewhere'))), 'remembered'))
  }, 60_000)
})
