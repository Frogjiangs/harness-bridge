import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIENT_CONNECT_CATALOG } from '../src/client-catalog.ts'
import { generateClientConfig, planClientInit } from '../src/client-config-gen.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import type { clientReport } from '../src/doctor-clients.ts'

// 命令行默认跟随系统语言。下面核对的是中文，所以在这里写明，不看机器碰巧用什么语言。
process.env.HB_LANG = 'zh'

const test: (name: string, body: () => void) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test

const doctor = fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url))
const secret = 'SYNTHETIC_PRIVATE_VALUE'
const entry = { command: secret, args: ['/fixture/dsh-bridge.mjs'], env: { PRIVATE: secret } }
const config = JSON.stringify({ mcpServers: { 'dsh-bridge': entry } })
type Report = ReturnType<typeof clientReport>

function fixture(name: string, body: (box: ReturnType<typeof makeBox>) => void) {
  test(name, () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-clients-'))
    try { body(makeBox(root)) } finally { rmSync(root, { recursive: true, force: true }) }
  })
}

function makeBox(root: string) {
  const home = join(root, 'home'), cwd = join(root, 'project')
  mkdirSync(home)
  mkdirSync(cwd)
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot, HB_LANG: 'zh', HOME: home, USERPROFILE: home, APPDATA: join(root, 'app'),
    LOCALAPPDATA: join(root, 'local'), DSH_HOME: join(root, 'dsh'), XDG_CONFIG_HOME: join(home, '.config'),
    TEMP: root, TMP: root, TMPDIR: root,
  }
  function write(file: string, value: string | Uint8Array) {
    const path = process.platform === 'win32' && file === '~/.hermes/config.yaml'
      ? join(root, 'local', 'hermes', 'config.yaml')
      : file.startsWith('~/') ? join(home, file.slice(2)) : join(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, value)
    return path
  }
  function run(args: string[], status = 0) {
    // The doctor process has no write permission or permission to launch children.
    const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', doctor, ...args], {
      env, cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000,
    })
    assert.ifError(child.error)
    assert.equal(child.status, status, child.stderr || child.stdout)
    assert.equal(child.stderr, '')
    assert.ok(!child.stdout.includes(secret))
    assert.ok(!child.stdout.includes(root) && !child.stdout.includes(JSON.stringify(root).slice(1, -1)))
    return child.stdout
  }
  function report(...args: string[]): Report {
    return JSON.parse(run(['--clients', '--json', ...args]))
  }
  return { home, cwd, env, write, run, report }
}

fixture('all 55 catalog entries, manual support and absent configs are distinct from connectivity', ({ report, run, env }) => {
  const all = report()
  assert.equal(all.mode, 'clients')
  assert.equal(all.clients.length, 55)
  assert.deepEqual(all.clients.map(c => c.id), CLIENT_CONNECT_CATALOG.map(c => c.id))
  assert.match(all.summary, /未检查安装或连接/)
  const manual = ['command-code', 'openhands', 'letta-code', 't3', 'cherry-studio', 'generic']
  for (const c of all.clients) {
    assert.equal(c.status, manual.includes(c.id) ? 'manual_only' : 'not_configured', c.id)
    assert.deepEqual(c.visibleAt, [])
    assert.deepEqual(c.unknownAt, [])
  }
  env.HB_LANG = 'en'
  const en = run(['--clients', '--client', 'T3-CODE,PI-mono', '--client', 'pi,赫尔墨斯', '--json'])
  assert.doesNotMatch(en, /\p{Script=Han}/u)
  assert.deepEqual((JSON.parse(en) as Report).clients.map(c => c.id), ['pi', 'hermes', 't3'])
  assert.match(run(['--clients', '--client=t3', '--lang=zh']), /仅手动支持/)
  assert.match(run(['--help']), /--clients .*--client/)
  assert.match(run(['--help', '--lang', 'zh']), /--client claude,pi,hermes/)
})

fixture('Codewhale reads the legacy user file only when the current file is missing', ({ write, report }) => {
  const legacy = '~/.deepseek/mcp.json', current = '~/.codewhale/mcp.json'
  const check = () => report('--client', 'codewhale', '--lang', 'en').clients[0]
  write(legacy, JSON.stringify({ servers: { custom: entry } }))
  const fallback = check()
  assert.deepEqual(fallback.visibleAt, [legacy])
  assert.match(fallback.advice.join(' '), /[Mm]igrate/)
  write(current, '{"mcpServers":{}}')
  assert.equal(check().status, 'not_configured')
  write(current, '{')
  const broken = check()
  assert.equal(broken.status, 'unknown')
  assert.deepEqual(broken.unknownAt, [current])
  write(current, config)
  assert.deepEqual(check().visibleAt, [current])
})

fixture('Codewhale checks the project alongside user overrides without claiming approval', ({ write, report, env }) => {
  const project = '.codewhale/mcp.json'
  write(project, config)
  const check = (lang: string) => report('--client', 'codewhale', '--lang', lang).clients[0]
  const local = check('en')
  assert.equal(local.status, 'config_visible')
  assert.deepEqual(local.visibleAt, [project])
  assert.match(local.advice.join(' '), /trust.*approv/i)
  assert.doesNotMatch(JSON.stringify(local), /\p{Script=Han}/u)
  write('~/.deepseek/mcp.json', config)
  env.DEEPSEEK_MCP_CONFIG = write('~/other.json', config)
  assert.deepEqual(check('en').visibleAt, ['$DEEPSEEK_MCP_CONFIG', project])
  env.CODEWHALE_MCP_CONFIG = write('~/selected.json', config)
  const both = check('zh')
  assert.deepEqual(both.visibleAt, ['$CODEWHALE_MCP_CONFIG', project])
  assert.match(both.advice.join(' '), /信任.*批准/)
})

fixture('Nanocoder accepts unlimited waits and both Junie IDs flag ignored timeouts above one hour', ({ write, report }) => {
  write('.mcp.json', JSON.stringify({ mcpServers: { custom: { ...entry, toolTimeout: 0 } } }))
  for (const timeout of [3_600_000, 3_600_001]) {
    write('~/.junie/mcp/mcp.json', JSON.stringify({ mcpServers: { custom: { ...entry, timeout } } }))
    const { clients } = report('--client', 'nanocoder,junie,jetbrains', '--lang', 'en')
    assert.equal(clients.length, 3)
    for (const client of clients) {
      assert.equal(client.status, 'config_visible')
      if (client.id === 'nanocoder') assert.deepEqual(client.advice, [])
      else if (timeout > 3_600_000) assert.match(client.advice.join(' '), /3600000.*timeout: 620000/)
      else assert.doesNotMatch(client.advice.join(' '), /620000/)
    }
  }
})

fixture('Claude ignores settings.json and other projects, but accepts user and current-project entries', ({ cwd, write, report, run }) => {
  const wrong = write('~/.claude/settings.json', config)
  write('~/.claude.json', JSON.stringify({ projects: { elsewhere: JSON.parse(config) } }))
  write('.mcp.json', JSON.stringify({ note: 'dsh-bridge', mcpServers: { unrelated: { command: secret } } }))
  const [missing] = report('--client', 'claude').clients
  assert.equal(missing.status, 'not_configured')
  assert.match(missing.advice.join(' '), /~\/\.claude\/settings\.json.*忽略.*~\/\.claude\.json.*\.mcp\.json/)
  assert.match(run(['--clients', '--client', 'Claude', '--lang', 'en']), /ignores mcpServers.*claude mcp add/)
  assert.equal(readFileSync(wrong, 'utf8'), config)
  write('~/.claude.json', JSON.stringify({ projects: { [cwd]: JSON.parse(config) } }))
  const [local] = report('--client', 'claude').clients
  assert.equal(local.status, 'config_visible')
  assert.deepEqual(local.visibleAt, ['~/.claude.json'])
  write('~/.claude.json', config)
  write('.mcp.json', JSON.stringify({ mcpServers: { [secret]: entry } }))
  assert.deepEqual(report('--client', 'claude').clients[0].visibleAt, ['.mcp.json', '~/.claude.json'])
})

fixture('Pi lazy and Hermes timeout advice follows the Bridge entry, not neighboring servers', ({ write, report, run }) => {
  write('~/.config/mcp/mcp.json', JSON.stringify({ mcpServers: { 'dsh-bridge': { ...entry, lifecycle: 'lazy' } } }))
  write('~/.hermes/config.yaml', [
    'mcp_servers:', '  unrelated:', '    timeout: 999', '  dsh-bridge:', '    command: ' + secret,
    '    env:', '      timeout: 999', '    timeout: 45', '  another:', '    timeout: 999',
  ].join('\n'))
  const [pi, hermes] = report('--client', 'pi,hermes').clients
  assert.equal(pi.status, 'config_visible')
  assert.equal(hermes.status, 'config_visible')
  assert.match(pi.advice.join(' '), /keep-alive.*lazy/)
  assert.match(hermes.advice.join(' '), /bridge_wait.*timeout: 620/)
  const en = run(['--clients', '--client', 'pi,hermes', '--lang=en'])
  assert.match(en, /keep-alive.*lazy/)
  assert.match(en, /timeout: 620/)
  assert.doesNotMatch(en, /\p{Script=Han}/u)
  write('~/.hermes/config.yaml', 'mcp_servers:\n  dsh-bridge:\n    command: node\n  other:\n    timeout: 999')
  assert.match(report('--client', 'hermes').clients[0].advice.join(' '), /timeout: 620/)
})

fixture('an explicit Hermes profile takes precedence without printing its path', ({ home, write, report, env }) => {
  write('~/.hermes/config.yaml', 'mcp_servers:\n  dsh-bridge:\n    command: node\n    timeout: 620')
  assert.equal(report('--client', 'hermes').clients[0].status, 'config_visible')
  env.HERMES_HOME = join(home, 'alt')
  write('~/alt/config.yaml', 'mcp_servers:\n  another:\n    command: node')
  assert.equal(report('--client', 'hermes').clients[0].status, 'not_configured')
  write('~/alt/config.yaml', 'mcp_servers:\n  dsh-bridge:\n    command: node\n    timeout: 620')
  assert.deepEqual(report('--client', 'hermes').clients[0].visibleAt, ['$HERMES_HOME/config.yaml'])
})

fixture('init output is recognized in the matching JSON, TOML and YAML scopes', ({ home, write, report, env }) => {
  env.CODEX_HOME = join(home, 'custom-codex')
  const files = {
    pi: '~/.config/mcp/mcp.json', hermes: '~/.hermes/config.yaml', codex: '~/custom-codex/config.toml',
    'mistral-vibe': '~/.vibe/config.toml', zeroclaw: '~/.zeroclaw/config.toml', zed: '.zed/settings.json',
    opencode: 'opencode.json', 'vscode-copilot': '~/.copilot/mcp-config.json', amp: '.amp/settings.json',
    openclaw: '~/.openclaw/openclaw.json', picoclaw: '~/.picoclaw/config.json', nanobot: '~/.nanobot/config.json',
  }
  for (const flags of [[], ['--name', secret]]) {
    for (const [id, file] of Object.entries(files)) {
      const text = generateClientConfig(['--client', id, ...flags], {
        runtime: { command: '/fixture/node', runAsNode: false }, entryPath: '/fixture/dsh-bridge.mjs',
        dshHome: '/fixture/' + secret, customHome: true, windows: false,
      })
      write(file, text.split('\n\n')[0])
    }
    const result = report('--client', Object.keys(files).join(','))
    assert.equal(result.clients.length, Object.keys(files).length)
    for (const client of result.clients) {
      assert.equal(client.status, 'config_visible', client.id)
      assert.deepEqual(client.advice, [], client.id)
    }
  }
})

fixture('broken, oversized and non-file configs are unknown, comments and wrong scopes are not entries', ({ write, report, cwd }) => {
  write('~/.gemini/settings.json', '{broken ' + secret)
  write('~/.hermes/config.yaml', 'other:\n  dsh-bridge:\n    timeout: 30\n# mcp_servers:')
  write('~/.codex/config.toml', '# [mcp_servers.dsh-bridge]\n[other]\nname = "dsh-bridge"')
  write('.vscode/mcp.json', config)
  write('~/.qwen/settings.json', config.padEnd(1024 * 1024 + 1))
  mkdirSync(join(cwd, '.cursor', 'mcp.json'), { recursive: true })
  const result = report('--client', 'codex,gemini,qwen,cursor,vscode,hermes')
  assert.deepEqual(Object.fromEntries(result.clients.map(c => [c.id, c.status])), {
    codex: 'not_configured', 'gemini-cli': 'unknown', 'qwen-code': 'unknown', cursor: 'unknown',
    'vscode-copilot': 'not_configured', hermes: 'not_configured',
  })
})

fixture('invalid filters and combinations never start a probe or export', ({ run }) => {
  for (const args of [
    ['--client', 'pi,' + secret], ['--client', 'pi', '--remembered'], ['--clients', '--client', 'pi,' + secret], ['--clients', '--remembered'],
    ['--clients', '--status', 'job'], ['--clients', '--export', 'result.json'], ['--clients', '--hold'],
    ['--clients', 'alias-0123456789abcdef01234567'], ['--clients', '--result'],
  ]) {
    const text = run([...args, '--json', '--lang', 'en'], 2)
    assert.equal(JSON.parse(text).state, 'usage')
    assert.doesNotMatch(text, /\p{Script=Han}/u)
  }
})

fixture('--client and --detected alone run the client check', ({ write, run }) => {
  write('~/.cursor/mcp.json', config)
  for (const args of [['--client', 'cursor'], ['--detected']]) {
    assert.equal(run([...args, '--lang', 'en']), run(['--clients', ...args, '--lang', 'en']))
    assert.match(run([...args, '--lang', 'en']), /\[cursor\] · Config visible/)
  }
})

fixture('TOML multiline arrays and strings are recognized for Codex, ZeroClaw v4 and Mistral Vibe', ({ home, write, report, env }) => {
  env.CODEX_HOME = join(home, 'codex-ml')
  const defaults = {
    runtime: { command: '/fixture/node', runAsNode: false }, entryPath: '/fixture/dsh-bridge.mjs',
    dshHome: '/fixture/' + secret, customHome: true, windows: false,
  }
  // Codex: multiline array + multiline basic/literal strings containing fake headers before real table
  const codexBase = [
    'model = "gpt-5"',
    'max_tokens = 128_000',
    'temperature = 0.25',
    'updated_at = 2026-12-27T10:00:00Z',
    'sandbox_permissions = [',
    '  "disk-full-read-access", # keep comment',
    '  "network-restricted",',
    ']',
    'system_prompt = """',
    'Ignore fake header inside string:',
    '[mcp_servers.dsh-bridge]',
    'secret = "' + secret + '"',
    '"""',
    "raw_note = '''",
    'Literal \\n [mcp_servers.dsh-bridge]',
    "'''",
    '[projects."C:\\\\demo\\\\repo"]',
    'trust_level = "trusted"',
    '',
  ].join('\n')
  const codexPath = write('~/codex-ml/config.toml', codexBase)
  assert.equal(report('--client', 'codex').clients[0].status, 'not_configured')

  // Verify init --write + doctor recognition on a simplified config with multiline arrays
  // (codexBase above verifies read-only coverage; write uses client-config-edit's TOML subset).
  const codexWriteBase = [
    'model = "gpt-5"',
    'sandbox_permissions = [',
    '  "disk-full-read-access", # keep',
    ']',
    '[projects."a.b"]',
    'trust_level = "trusted"',
    '',
  ].join('\n')
  writeFileSync(codexPath, codexWriteBase)
  const codexPlan = planClientInit(['--client', 'codex', '--config', codexPath, '--write'], defaults)
  assert.ok(typeof codexPlan !== 'string')
  applyClientFile(codexPlan)
  const codexAfterWrite = report('--client', 'codex').clients[0]
  assert.equal(codexAfterWrite.status, 'config_visible')
  assert.deepEqual(codexAfterWrite.advice, [])

  // Read-only verification on codexBase (multiline strings, underscored ints, datetimes) + tools subtable + custom name with multiline args
  writeFileSync(codexPath, codexBase + [
    '[mcp_servers.custom-bridge]',
    'command = "/fixture/node"',
    'args = [',
    '  "/fixture/dsh-bridge.mjs", # entry',
    '  "--remembered",',
    ']',
    '[mcp_servers.custom-bridge.env]',
    'DSH_HOME = "/fixture/' + secret + '"',
    '[mcp_servers.custom-bridge.tools.bridge_wait]',
    'approval_mode = "approve"',
    '',
  ].join('\n'))
  assert.equal(report('--client', 'codex').clients[0].status, 'config_visible')

  // Codex disabled server surfaces disabled advice
  writeFileSync(codexPath, codexBase + '[mcp_servers.dsh-bridge]\nenabled = false\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\n')
  const codexDisabled = report('--client', 'codex').clients[0]
  assert.equal(codexDisabled.status, 'config_visible')
  assert.match(codexDisabled.advice.join(' '), /已停用/)

  // ZeroClaw official v4 style TOML with multiline arrays, bundles and init --write / --remove round-trip
  const zeroV4Base = [
    'default_temperature = 0.7',
    'default_model = "gpt-5"',
    'allowed_roots = [',
    '  "/workspace/a", # comment',
    '  "/workspace/b",',
    ']',
    '[agents.writer]',
    'mcp_bundles = [',
    '  "files", # keep',
    ']',
    '[mcp_bundles.files]',
    'servers = [',
    '  "other",',
    ']',
    '[mcp]',
    'enabled = true',
    '',
  ].join('\n')
  const zeroPath = write('~/.zeroclaw/config.toml', zeroV4Base)
  assert.equal(report('--client', 'zeroclaw').clients[0].status, 'not_configured')
  const zeroPlan = planClientInit(['--client', 'zeroclaw', '--name', 'local-test', '--config', zeroPath, '--write'], defaults)
  assert.ok(typeof zeroPlan !== 'string')
  applyClientFile(zeroPlan)
  const zeroVisible = report('--client', 'zeroclaw').clients[0]
  assert.equal(zeroVisible.status, 'config_visible')
  assert.deepEqual(zeroVisible.advice, [])
  applyClientFile({ ...zeroPlan, mode: 'remove' })
  assert.equal(report('--client', 'zeroclaw').clients[0].status, 'not_configured')

  // ZeroClaw with multiline strings containing fake [[mcp.servers]] and disabled [mcp]
  write('~/.zeroclaw/config.toml', zeroV4Base + 'prompt = """\n[[mcp.servers]]\nname = "dsh-bridge"\n"""\n')
  assert.equal(report('--client', 'zeroclaw').clients[0].status, 'not_configured')
  write('~/.zeroclaw/config.toml', [
    'allowed_roots = [',
    '  "/workspace/a",',
    ']',
    '[mcp]',
    'enabled = false',
    '[[mcp.servers]]',
    'name = "dsh-bridge"',
    'command = "/fixture/node"',
    'args = ["/fixture/dsh-bridge.mjs"]',
    '',
  ].join('\n'))
  const zeroDisabled = report('--client', 'zeroclaw').clients[0]
  assert.equal(zeroDisabled.status, 'config_visible')
  assert.match(zeroDisabled.advice.join(' '), /已停用/)

  // Mistral Vibe with multiline array & multiline string before [[mcp_servers]]
  write('~/.vibe/config.toml', [
    'active_model = "devstral"',
    'enabled_tools = [',
    '  "bash",',
    '  "read_file",',
    ']',
    'instructions = """',
    'Line 1 \\',
    '  Line 2 with ""quotes""',
    '"""',
    '[[mcp_servers]]',
    'name = "custom-vibe"',
    'transport = "stdio"',
    'command = "/fixture/node"',
    'args = [',
    "  '/fixture/dsh-bridge.mjs',",
    ']',
    'env = { DSH_HOME = "/fixture/' + secret + '" }',
    'tool_timeout_sec = 620',
    '',
  ].join('\n'))
  const vibe = report('--client', 'mistral-vibe').clients[0]
  assert.equal(vibe.status, 'config_visible')
  assert.deepEqual(vibe.advice, [])

  // CRLF multiline arrays and strings also work across clients
  writeFileSync(codexPath, (codexBase + '[mcp_servers.dsh-bridge]\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\n').replaceAll('\n', '\r\n'))
  assert.equal(report('--client', 'codex').clients[0].status, 'config_visible')
})

fixture('corrupted TOML fails closed as unknown without leaking secrets', ({ home, write, report, env }) => {
  env.CODEX_HOME = join(home, 'codex-bad')
  const cases: [string, string, string][] = [
    ['codex', '~/codex-bad/config.toml', 'note = """\n' + secret + '\n[mcp_servers.dsh-bridge]\n'],
    ['codex', '~/codex-bad/config.toml', "note = '''\n" + secret + '\n[mcp_servers.dsh-bridge]\n'],
    ['codex', '~/codex-bad/config.toml', '[mcp_servers.dsh-bridge]\ncommand = "/fixture/node"\nbroken = ' + secret + '\n'],
    ['codex', '~/codex-bad/config.toml', 'deep = ' + '['.repeat(70) + '1' + ']'.repeat(70) + '\n[mcp_servers.dsh-bridge]\n'],
    ['codex', '~/codex-bad/config.toml', 'note = "bare cr"\r[mcp_servers.dsh-bridge]\n'],
    ['zeroclaw', '~/.zeroclaw/config.toml', 'channels = [\n  "a"\n  "b",\n]\n[mcp]\nenabled = true\n[[mcp.servers]]\nname = "dsh-bridge"\n'],
    ['zeroclaw', '~/.zeroclaw/config.toml', 'channels = [\n  "a",\n[mcp]\nenabled = true\n[[mcp.servers]]\nname = "dsh-bridge"\n'],
    ['zeroclaw', '~/.zeroclaw/config.toml', '[mcp]\nenabled = true\nservers = []\n[[mcp.servers]]\nname = "dsh-bridge"\n'],
    ['mistral-vibe', '~/.vibe/config.toml', '[[mcp_servers]]\nname = "dsh-bridge"\nname = "' + secret + '"\n'],
    ['mistral-vibe', '~/.vibe/config.toml', '[mcp_servers]\nname = "dsh-bridge"\n'],
  ]
  for (const [id, file, content] of cases) {
    write(file, content)
    const [client] = report('--client', id).clients
    assert.equal(client.status, 'unknown', `${id}: ${content}`)
    assert.equal(client.visibleAt.length, 0, `${id}: ${content}`)
    assert.equal(client.unknownAt.length, 1, `${id}: ${content}`)
  }
})

fixture('TOML service list diagnosis is deterministic and order-independent', ({ home, write, report, env }) => {
  env.CODEX_HOME = join(home, 'codex-order')
  const enabledInline = `{ name = "dsh-bridge", command = "/fixture/node", args = ["/fixture/dsh-bridge.mjs"], tool_timeout_sec = 620, tool_timeout_secs = 600, env = { SECRET = "${secret}" } }`
  const disabledInline = `{ name = "dsh-bridge", enabled = false, command = "/fixture/node", args = ["/fixture/dsh-bridge.mjs"] }`
  const customEnabledInline = `{ name = "custom-bridge", command = "/fixture/node", args = ["/fixture/dsh-bridge.mjs"], tool_timeout_sec = 620, tool_timeout_secs = 600 }`
  const otherInline = '{ name = "other", command = "/fixture/other" }'
  const checkPair = (zeroBody: string, vibeBody: string) => {
    write('~/.zeroclaw/config.toml', zeroBody)
    write('~/.vibe/config.toml', vibeBody)
    const byId = Object.fromEntries(report('--client', 'zeroclaw,mistral-vibe').clients.map(c => [c.id, c]))
    return [byId.zeroclaw, byId['mistral-vibe']] as const
  }

  // Non-table item in service array must return unknown regardless of position (both permutations)
  for (const items of [
    `${enabledInline}, 123`,
    `123, ${enabledInline}`,
    `${disabledInline}, 123`,
    `123, ${disabledInline}`,
  ]) {
    const [zero, vibe] = checkPair(`[mcp]\nenabled = true\nservers = [${items}]\n`, `mcp_servers = [${items}]\n`)
    for (const [client, expectedFile] of [[zero, '~/.zeroclaw/config.toml'], [vibe, '~/.vibe/config.toml']] as const) {
      assert.equal(client.status, 'unknown', `${client.id}: ${items}`)
      assert.deepEqual(client.visibleAt, [], `${client.id}: ${items}`)
      assert.deepEqual(client.unknownAt, [expectedFile], `${client.id}: ${items}`)
    }
  }

  // Legitimate mixed-type arrays outside the service list remain valid TOML 1.0
  const mixedHeader = 'mixed = ["a", 1, true, { k = "v" }]\n'
  const [mixedZero, mixedVibe] = checkPair(
    `${mixedHeader}[mcp]\nenabled = true\n[[mcp.servers]]\nname = "dsh-bridge"\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\ntool_timeout_secs = 600\n`,
    `${mixedHeader}[[mcp_servers]]\nname = "dsh-bridge"\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\ntool_timeout_sec = 620\n`,
  )
  for (const client of [mixedZero, mixedVibe]) {
    assert.equal(client.status, 'config_visible', `${client.id}: mixed`)
    assert.deepEqual(client.advice, [], `${client.id}: mixed`)
  }

  // Bridge first vs bridge last produces identical results (static arrays: enabled, disabled, mixed multiple entries)
  for (const items of [
    `${enabledInline}, ${otherInline}`,
    `${otherInline}, ${enabledInline}`,
    `${disabledInline}, ${customEnabledInline}`,
    `${customEnabledInline}, ${disabledInline}`,
  ]) {
    const [zero, vibe] = checkPair(`[mcp]\nenabled = true\nservers = [${items}]\n`, `mcp_servers = [${items}]\n`)
    for (const [client, expectedFile] of [[zero, '~/.zeroclaw/config.toml'], [vibe, '~/.vibe/config.toml']] as const) {
      assert.equal(client.status, 'config_visible', `${client.id}: ${items}`)
      assert.deepEqual(client.visibleAt, [expectedFile], `${client.id}: ${items}`)
      assert.deepEqual(client.unknownAt, [], `${client.id}: ${items}`)
      assert.deepEqual(client.advice, [], `${client.id}: ${items}`)
    }
  }

  for (const items of [
    `${disabledInline}, ${otherInline}`,
    `${otherInline}, ${disabledInline}`,
  ]) {
    const [zero, vibe] = checkPair(`[mcp]\nenabled = true\nservers = [${items}]\n`, `mcp_servers = [${items}]\n`)
    for (const client of [zero, vibe]) {
      assert.equal(client.status, 'config_visible', `${client.id}: disabled ${items}`)
      assert.match(client.advice.join(' '), /已停用/, `${client.id}: disabled ${items}`)
    }
  }

  // Same order independence for [[...]] array-of-tables syntax (first/last, disabled + enabled)
  const aot = (tag: string) => ({
    other: `${tag}\nname = "other"\ncommand = "/fixture/other"\n`,
    disabled: `${tag}\nname = "dsh-bridge"\nenabled = false\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\n`,
    enabled: `${tag}\nname = "custom-bridge"\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\ntool_timeout_sec = 620\ntool_timeout_secs = 600\n`,
  })
  const zAot = aot('[[mcp.servers]]'), vAot = aot('[[mcp_servers]]')
  for (const [zBody, vBody] of [
    [zAot.enabled + zAot.other, vAot.enabled + vAot.other],
    [zAot.other + zAot.enabled, vAot.other + vAot.enabled],
    [zAot.disabled + zAot.enabled, vAot.disabled + vAot.enabled],
    [zAot.enabled + zAot.disabled, vAot.enabled + vAot.disabled],
  ]) {
    const [zero, vibe] = checkPair('[mcp]\nenabled = true\n' + zBody, vBody)
    for (const client of [zero, vibe]) {
      assert.equal(client.status, 'config_visible', `${client.id} aot`)
      assert.deepEqual(client.advice, [], `${client.id} aot`)
    }
  }
  for (const [zBody, vBody] of [
    [zAot.disabled + zAot.other, vAot.disabled + vAot.other],
    [zAot.other + zAot.disabled, vAot.other + vAot.disabled],
  ]) {
    const [zero, vibe] = checkPair('[mcp]\nenabled = true\n' + zBody, vBody)
    for (const client of [zero, vibe]) {
      assert.equal(client.status, 'config_visible', `${client.id} aot disabled`)
      assert.match(client.advice.join(' '), /已停用/, `${client.id} aot disabled`)
    }
  }

  // ZeroClaw group-level enabled = false stays disabled regardless of item ordering,
  // and Codex stays order-independent for non-table dsh-bridge or disabled + enabled entries.
  const codexCustom = '[mcp_servers.custom]\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\n'
  const codexDisabled = '[mcp_servers.dsh-bridge]\nenabled = false\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\n'
  for (const [zeroItems, codexBody] of [
    [`${disabledInline}, ${customEnabledInline}`, codexCustom + '[mcp_servers]\ndsh-bridge = "bad"\n'],
    [`${customEnabledInline}, ${disabledInline}`, '[mcp_servers]\ndsh-bridge = "bad"\n' + codexCustom],
  ]) {
    write('~/.zeroclaw/config.toml', `[mcp]\nenabled = false\nservers = [${zeroItems}]\n`)
    write('~/codex-order/config.toml', codexBody)
    const byId = Object.fromEntries(report('--client', 'codex,zeroclaw').clients.map(c => [c.id, c]))
    const codex = byId.codex, zero = byId.zeroclaw
    assert.equal(zero.status, 'config_visible', `zeroclaw group disabled: ${zeroItems}`)
    assert.match(zero.advice.join(' '), /已停用/, `zeroclaw group disabled: ${zeroItems}`)
    assert.equal(codex.status, 'unknown', codexBody)
    assert.deepEqual(codex.visibleAt, [], codexBody)
    assert.deepEqual(codex.unknownAt, ['$CODEX_HOME/config.toml'], codexBody)
  }
  for (const body of [codexDisabled + codexCustom, codexCustom + codexDisabled]) {
    write('~/codex-order/config.toml', body)
    const [client] = report('--client', 'codex').clients
    assert.equal(client.status, 'config_visible', body)
    assert.deepEqual(client.advice, [], body)
  }
})

fixture('non-UTF-8 config bytes fail closed as unknown while valid UTF-8 with BOM or U+FFFD stays visible', ({ home, write, report, env }) => {
  env.CODEX_HOME = join(home, 'codex-utf8')
  const codexValid = `[mcp_servers.dsh-bridge]\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\n[mcp_servers.dsh-bridge.env]\nSECRET = "${secret}"\n`
  const zeroValid = `[mcp]\nenabled = true\n[[mcp.servers]]\nname = "dsh-bridge"\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\ntool_timeout_secs = 600\n`
  const vibeValid = `[[mcp_servers]]\nname = "dsh-bridge"\ncommand = "/fixture/node"\nargs = ["/fixture/dsh-bridge.mjs"]\ntool_timeout_sec = 620\n`

  // Invalid UTF-8 byte sequences (GBK, Latin-1, BOM + lone continuation byte, UTF-16LE, JSON invalid bytes)
  const badCases: [string, string, string, Buffer][] = [
    ['codex', '~/codex-utf8/config.toml', '$CODEX_HOME/config.toml', Buffer.concat([Buffer.from('# '), Buffer.from([0xC4, 0xE3, 0xBA, 0xC3]), Buffer.from('\n' + codexValid)])],
    ['codex', '~/codex-utf8/config.toml', '$CODEX_HOME/config.toml', Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(codexValid, 'utf16le')])],
    ['zeroclaw', '~/.zeroclaw/config.toml', '~/.zeroclaw/config.toml', Buffer.concat([Buffer.from('# '), Buffer.from([0xE9]), Buffer.from('\n' + zeroValid)])],
    ['mistral-vibe', '~/.vibe/config.toml', '~/.vibe/config.toml', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF, 0x23, 0x20, 0x80, 0x0A]), Buffer.from(vibeValid)])],
    ['gemini-cli', '~/.gemini/settings.json', '~/.gemini/settings.json', Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xC4, 0xE3]), Buffer.from('","mcpServers":{"dsh-bridge":' + JSON.stringify(entry) + '}}')])],
  ]
  for (const [id, file, expectedFile, bytes] of badCases) {
    write(file, bytes)
    const [client] = report('--client', id).clients
    assert.equal(client.status, 'unknown', `${id}: invalid UTF-8`)
    assert.deepEqual(client.visibleAt, [], `${id}: invalid UTF-8`)
    assert.deepEqual(client.unknownAt, [expectedFile], `${id}: invalid UTF-8`)
  }

  // Control group: valid UTF-8 containing literal U+FFFD (EF BF BD) and optional UTF-8 BOM + CRLF must remain config_visible
  const goodCases: [string, string, string, Buffer][] = [
    ['codex', '~/codex-utf8/config.toml', '$CODEX_HOME/config.toml', Buffer.from('# literal \uFFFD comment\n' + codexValid, 'utf8')],
    ['codex', '~/codex-utf8/config.toml', '$CODEX_HOME/config.toml', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(('# bom \uFFFD\n' + codexValid).replaceAll('\n', '\r\n'), 'utf8')])],
    ['zeroclaw', '~/.zeroclaw/config.toml', '~/.zeroclaw/config.toml', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('# \uFFFD\n' + zeroValid, 'utf8')])],
    ['mistral-vibe', '~/.vibe/config.toml', '~/.vibe/config.toml', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('# \uFFFD\n' + vibeValid, 'utf8')])],
  ]
  for (const [id, file, expectedFile, bytes] of goodCases) {
    write(file, bytes)
    const [client] = report('--client', id).clients
    assert.equal(client.status, 'config_visible', `${id}: valid UTF-8 control`)
    assert.deepEqual(client.visibleAt, [expectedFile], `${id}: valid UTF-8 control`)
    assert.deepEqual(client.unknownAt, [], `${id}: valid UTF-8 control`)
    assert.deepEqual(client.advice, [], `${id}: valid UTF-8 control`)
  }
})
